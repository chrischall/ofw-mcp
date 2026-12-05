# ofw-mcp

MCP server for OurFamilyWizard (OFW). Reads/writes messages, calendar, expenses, and journal; backs message tools with a local SQLite cache. stdio transport.

## Commands

```bash
npm run build        # tsc → dist/, then mcp-utils-bundle → dist/bundle.js
npm test             # tsc typecheck (src + tests, tsconfig.test.json) + vitest run
npm run test:watch   # vitest in watch mode
npm run dev          # node --env-file=.env dist/index.js (requires built dist)
```

`tsconfig.json` / `tsconfig.test.json` / `vitest.config.ts` are the mcp-utils presets (`tsconfig/base.json`, `tsconfig/test.json`, `defineFleetConfig`). The bundle passes `--no-zod-alias`: this repo imports `zod` (ESM) and the SDK's `zod/v4` resolves to the same ESM copy, so aliasing `zod/v4` to the CommonJS build would inline a SECOND zod (~1 MB, 2.29 → 3.30 MB) for nothing. Without the alias the output is byte-identical to the old esbuild one-liner.

`dist/` is gitignored — it is produced at build/release time and shipped in the npm package (`package.json` `files`).

## Session cache

`src/session-cache.ts` caches the bearer token at
`$MCP_DATA_DIR/.ofw-mcp/session.json` (0600, `OFW_SESSION_FILE` overrides) via
`createEnvSessionCache` (`@chrischall/mcp-utils/session`; `OFW_SESSION_CACHE` /
`OFW_SESSION_FILE`), with the shared `reportCacheWriteFailure` as `onPersistError`.

OFW has no refresh grant — renewing IS logging in — so `mint()` serves as both
`initial` and `refresh` on the `TokenManager`, and `isRefreshRevoked: () => false`
turns off the library's re-mint-after-a-failed-refresh recovery, which here would
just repeat the call that failed. The token lasts six hours, so on a scale-to-zero
host the cache turns most cold starts into zero-cost ones.

Because nothing in the `TokenManager` remembers a failed mint, `loginWithPassword`
latches a **definitive** credential rejection (OFW re-rendering its HTML login page):
it keeps a SHA-256 of the rejected username+password pair in memory and refuses that
pair locally with `CredentialsRejectedError` until the env values change or the
process restarts. OFW counts failed sign-ins against the account, so a stale
password must not be re-POSTed on every tool call. Transient failures (5xx,
timeouts) do not latch. `tests/_setup.ts` resets the latch between tests.

The cache is **disabled** in three cases, each deliberate: `OFW_SESSION_CACHE=false`;
an injected `resolveAuth` (the per-user hosted path — this registration declares no
`identity.perUserChild`, so one process can serve several people and a shared file
would hand one user's session to the next); and no env credentials (the fetchproxy
path authenticates from a browser tab, with nothing stable to bind a record to).

The record is `boundTo` a salted digest of `credentialBinding('password', username, password)`, so rotating either
discards it; neither value is written. A failed write is reported to stderr and is
NOT fatal — OFW tokens are re-mintable from the environment.

`tests/_setup.ts` forces the cache off and pins its path into a temp dir (`isolateStateDir`), watches the real `~/.ofw-mcp` with `installHomeLeakGuard`, and points
`HOME` at a per-process sandbox, so no test can reach the developer's real
`~/.ofw-mcp`. Its leak tripwire deletes only inside that sandbox; the real
`~/.ofw-mcp` is fingerprinted and compared, never removed — it may hold the
developer's live session (#390).

## Architecture

```
src/
  index.ts          MCP server entry — SQLite-warning shim, then runMcp() from @chrischall/mcp-utils (builds McpServer, applies registrars with client as deps, prints banner, wires shutdown + stdio transport)
  protocol.ts       Wire-level constants (BASE_URL, OFW_PROTOCOL_HEADERS, token TTL) + assertOfwUrl() egress allowlist + RECEIPT_HOST_SUFFIX (the receipt-download host, also in mint.yaml egress). Leaf module to break the client→auth→auth-password import cycle
  client.ts         OFWClient (Bearer token, 401/429 retry, JSON + binary; a CDN/WAF refusal page throws EdgeBlockedError, never a re-login or 429 replay). Delegates auth to ./auth.ts
  auth.ts           resolveAuth(): three-path priority (env vars → fetchproxy fallback → error). Template for sibling MCPs
  auth-password.ts  loginWithPassword(): legacy OFW Spring Security form login (kept as own module so auth.ts can mock it cleanly)
  config.ts         env-driven cache dir + sha256(OFW_CACHE_IDENTITY|OFW_USERNAME|"_default") DB path + attachments dir
  cache.ts          node:sqlite cache (messages, drafts, draft_lineage, attachments, sync_state, meta) with typed CRUD + findLatestReplyTip
  sync.ts           resolveFolderIds + syncMessageFolder/syncDrafts/syncAll + attachment-meta fetch
  extract/          format-agnostic content extraction (no deps, runtime-portable)
    zip.ts          minimal ZIP reader (DecompressionStream, not node:zlib)
    xml.ts          scanning XML reader (entity decode, full-tag-name matching)
    ooxml.ts        shared part-path + relationship resolution
    spreadsheet.ts  .xlsx/.xlsm → per-sheet CSV; .csv/.tsv
    document.ts     .docx → text with headings/lists/tables
    presentation.ts .pptx → per-slide text + speaker notes
    pdf.ts          .pdf → text layer (or an explicit "needs OCR" verdict)
    index.ts        extractAttachment(): format detection, part selection, char budget
  tools/
    _shared.ts      recipient mapping, response helpers, path expansion
    plain-text.ts   markdownToPlainText()/prepareBody(): the write tools' Markdown → plain-text body conversion (`bodyFormat`)
    _confirm.ts     confirmWrite(): the mcp-utils 2.6 confirm gate (requireConfirmationWithFallback + confirmationFromEnv) every co-parent-visible write goes through; CONFIRM_NOTE, stateRevision
    delivery.ts     the attachment delivery ladder (image → extracted → raw bytes)
    uploads.ts      upload sources a remote caller can use: inline base64, blob-store upload slots (mint → caller PUT → consume), the My Files POST, and the one-step attachment plan for save_draft/send. Filename/MIME/base64/slot-key rules are delegated to @chrischall/mcp-utils/export (≥3.6, lifted from here); only the 25 MiB cap, the tool-named key error and the offset-bearing expiresAt are local
    held-attachments.ts  file ids HELD per draft (meta `draft_held_files:<id>`) because OFW drafts cannot store attachments
    reply-source.ts whether a cached draft's reply target is OFW's echo or this server's record of it (meta `draft_reply_source:<id>`), surfaced as `replyToSource`
    freshness.ts    buildFreshness() — the `freshness` block every read tool returns (source/asOf/ageSeconds/staleness/warning)
    pagination.ts   paging state that survives a lossy reader: pageState/offsetState/readUpstreamPaging/withPaginationFirst
    project.ts      the `view` projection — compactMessage/compactDraft/viewMessages/viewDrafts/viewOne, MESSAGE_VIEWS
    lifecycle.ts    "is this entity still what I think it is?" — classifyState/probeIds/resolveDraftKey/newDraftKey
    hints.ts        familyMeta = mintMeta('family') (`@chrischall/mcp-utils/mint`) and the OFW `briefDate` (the full ISO instant, not the library's date-only slot); the brief lines, notes and envelope are the library's briefLine/briefNote/briefResult
    user.ts         ofw_get_profile, ofw_get_notifications
    messages.ts     folders, list, get, send, drafts, get_unread_sent, upload/download_attachment, sync_messages, check_freshness, status
    calendar.ts     list/create/update/delete events; ofw_list_events `types`/`timeZone`/`format:"ics"`, ofw_save_calendar_ics
    calendar-ics.ts the OFW calendar → RFC 5545 builder + the `types` filter (custody periods from TRANSITION rows)
    expenses.ts     totals, list, create
    expense-reimbursement.ts  ofw_mark_expense_reimbursed — confirm-gated status PUT recording a reimbursement already settled outside OFW (never moves money); registered only in write mode all, not on the upload-only surface
    journal.ts      list, create entries
    folder-messages.ts  ofw_list_messages for any folder the cache does not hold (user folders, Archived, Action Items): resolve by id/name against /pub/v1/messageFolders, then ONE live list page — never a body, never cached. Each listed message leaves a SIGHTING in meta (`folder_sighting:<id>`: subject/from/sentAt/OFW's list `read`) that `ofw_get_message` turns into a never-stored gate row (`sightingGateRow`, inbox-shaped so only `read:true` counts as read) for its mark-read/confirm/no-read-day gates; a live-fetched message whose detail folder is neither inbox nor sent (both ids known) is returned as `folder:"other"` with no `read` key (as on the drafts route — received vs sent cannot be told), and NOT cached
tests/              mirrors src/; mocks OFWClient.request via vi.spyOn; cache tests use OFW_CACHE_DIR + tmp dir
```

Tool files use `server.registerTool(name, schema, handler)` and export `registerXTools(server: McpServer, client: OFWClient)`. `index.ts` passes those registrars to `runMcp({ tools: [...], deps: client })`, which calls each as `registerXTools(server, client)`.

## Environment

```
OFW_USERNAME              Optional. OFW login email (legacy env-var auth path; also serves as cache key)
OFW_PASSWORD              Optional. OFW password (legacy env-var auth path)
OFW_DISABLE_FETCHPROXY    Optional. "1|true|yes|on" → skip the fetchproxy fallback (missing creds become a hard error)
OFW_CACHE_IDENTITY        Optional. Explicit cache-key label; overrides OFW_USERNAME for fetchproxy-only multi-account setups
OFW_CACHE_DIR             Optional. Overrides cache dir (default ~/.cache/ofw-mcp)
OFW_SESSION_CACHE         Optional. "0|false|no|off" → do not cache the session between runs (default: cached). A restart then re-authenticates every time
OFW_SESSION_FILE          Optional. Where that session cache lives (0600 file, default $MCP_DATA_DIR/.ofw-mcp/session.json)
OFW_ATTACHMENTS_DIR       Optional. Where ofw_download_attachment writes (default ~/Downloads/ofw-mcp). Every disk write is confined to it: a saveTo outside it (after resolving symlinks) is refused, and an existing file is replaced only with force:true
OFW_UPLOAD_DIR            Optional. The only directory ofw_upload_attachment `path` may read from (default: OFW_ATTACHMENTS_DIR; created 0700 on first use). Paths outside it after resolving symlinks, hidden files/dirs, and files over 25 MiB are refused — an upload discloses the file to OFW, so an injected "upload ~/.ssh/…" must be impossible. `path` is refused outright on a hosted deployment (MCP_DATA_DIR or MCP_BLOB_BASE_URL set)
OFW_INLINE_ATTACHMENTS    Optional. "1|true|yes|on" → return attachments as MCP content blocks by default
OFW_DEBUG_LOG             Optional. "1|true|yes|on" → log every OFW request/response to stderr (Authorization redacted; bodies elided to their size when MCP_DATA_DIR is set, i.e. hosted). Diagnostic only.
OFW_FRESHNESS_TTL_SECONDS Optional. How long a verified-against-OFW folder stays labelled `fresh` in read tools' `freshness` block (default 300). Unusable values fall back to the default — a typo must never widen the window in which stale data reads as current.
OFW_WRITE_MODE            Optional. "none" = no write tools registered; "drafts" = draft-level writes only (ofw_save_draft, ofw_delete_draft, ofw_upload_attachment with shareClass PRIVATE only, since SHARED is co-parent-visible at once — never send or calendar/expense/journal writes); "all" = everything (default). Unrecognized values fail closed to "none". Structural gate: gated tools are not registered at all, so no host setting or injected instruction can invoke them.
OFW_EXPENSE_ONLY          Optional. true = register only healthcheck + expense tools; profile/dashboard, message, calendar, and journal registrars are omitted entirely. Invalid non-empty values fail closed to true.
OFW_EXPENSE_UPLOAD_ONLY   Optional. true = strict reimbursement surface: only healthcheck + ofw_upload_expense_pdf + ofw_create_expense + ofw_update_expense. Implies OFW_EXPENSE_ONLY and removes expense reads too. Invalid non-empty values fail closed to true.
OFW_ALLOW_MARK_READ       Optional. Default true (= the long-standing behaviour). "0|false|no|off" makes it a deployment-wide CEILING on reads that stamp the record: ofw_get_message refuses a fetch that would mark an unread inbox message read, ofw_check_freshness ignores allowMarkRead:true, ofw_sync_messages ignores fetchUnreadBodies:true. Unrecognized values fail closed to false (a typo must never keep stamping the record while looking configured)
OFW_READ_DAYS             Optional. Allow list of days message CONTENT may be read ("mon,thu", "2026-12-25", "2026-12-24..2026-12-31"; weekday names any case, 3+ letters). Evaluated in DISPLAY_TZ. Unset = every day. See src/read-days.ts
OFW_NO_READ_DAYS          Optional. Deny list, same format; wins over OFW_READ_DAYS. A day is readable iff (no allow list OR on it) AND not on the deny list. Any unparseable token in either fails closed: content withheld EVERY day, with a stderr warning
OFW_CONFIRM_MARK_READ     Optional. "1|true|yes|on" → ofw_get_message confirms (confirmWrite: elicitation or confirmToken) before fetching an unread inbox body, previewing subject/from/sentAt(+Display); an uncached id refuses as MARK_READ_CONFIRMATION_UNAVAILABLE. ofw_sync_messages with fetchUnreadBodies (arg or OFW_FETCH_UNREAD_BODIES) syncs WITHOUT stamping, then confirms opening the cached unread inbox messages (body null, !deriveRead) newest-first, at most MAX_SYNC_OPEN_UNREAD (25) per call, the approval bound to that id set (a changed set refuses). The id-blind allowMarkRead probes stay forced off via markReadPermitted(). The ceilings (OFW_ALLOW_MARK_READ=false, a no-read day) refuse before any prompt, and sync reports which one in `unreadBodies.gate`, never silently. Default false; unrecognized values fail closed to true. OFW_ALLOW_MARK_READ=false still wins
OFW_FETCH_UNREAD_BODIES   Optional. "1|true|yes|on" → ofw_sync_messages fetches unread inbox bodies by default (default false). Capped by OFW_ALLOW_MARK_READ
OFW_AUTO_REFRESH          Optional. "1|true|yes|on" → when a cached read comes back EMPTY from a non-fresh cache, the read tools sync the backing folders and answer from the refreshed cache instead of refusing with UNVERIFIED_EMPTY (default false, i.e. refuse). Per-call `autoRefresh` overrides it. A refresh that does not make the read verifiable still refuses
OFW_CALENDAR_WRITES       Optional. "1|true|yes|on" → in mode "drafts", additionally register the calendar write tools (ofw_create_event, ofw_update_event, ofw_delete_event). Rationale: calendar events have no draft stage but are reversible (editable/deletable), unlike a sent message. Redundant in "all"; never overrides "none" (including the unrecognized-mode fail-closed path)
DISPLAY_TZ                Optional. IANA zone (e.g. America/New_York, the default) for every `<field>Display` value, and the zone a NAIVE source timestamp is assumed to be wall-clock in. OFW's API reports naive local times in the account's own zone, so this must match it. Unrecognized values fall back to the default rather than throwing — a typo degrades a label instead of breaking every tool. Never a fixed offset: DST comes from the IANA database, so a hardcoded -04:00 would be an hour wrong from November through March
```

## Response shape (`view`)

Every read tool that returns cached records takes `view: 'compact' | 'full'`,
**defaulting to `compact`** — the fleet vocabulary from
`@chrischall/mcp-utils` (`viewParam`/`resolveView`/`projectOrRaw`). The
projection lives in `src/tools/project.ts`.

Measured against a real 1,335-row cache, a default `ofw_list_messages()` (50
messages) weighed **135 KB — about 34,000 tokens for one call**. `listData` was
58% of that, and **78% of `listData` duplicated fields the same object already
emitted at the top level**:

- `listData.date` is 421 bytes per message: ELEVEN pre-formatted renderings of
  one timestamp, beside the `sentAt` + `sentAtDisplay` that `timestamps.ts`
  derives — and `normalizeTimestampsInValue` then adds a twelfth *inside it*.
- `listData.recipients[].user` carries eight fields per person (`color`,
  `displayInitials`, …) next to the three-field recipients the row normalised.
- `listData.read`/`.showNeverViewed` are FORCED to agree with the derived
  `read` before they are emitted (`withReadState`), so the copy cannot even
  disagree usefully.
- `listData.preview` is a truncation of the body in the same object.

Compact drops that blob, keeps everything a caller acts on, and **promotes the
sender to `from`**. That promotion is load-bearing, not cosmetic: `fromUser` is
the empty string on all 1,335 rows — inbox AND sent — because OFW names the
sender only in the list payload's `author`. Deleting `listData` without it
would have taken the sender off every message; compact is where a field that
never worked starts working.

`files` and `replied` are kept (nothing else carries them); `files` is
normalised from the number-or-empty-array OFW sends, and is **omitted entirely
when OFW reported nothing** rather than defaulting to `0` — "we did not see a
count" and "there are none" are different facts, and the second reads as
verified. `canReply` (true on 1,330 of 1,335), `draft` (answered by `folder`),
`archived` and `firstView` (absent on 1,326) are dropped.

**There is no `raw` rung**, deliberately. A message here is ASSEMBLED — the
list endpoint supplies `listData`, the detail GET supplies `body` and the real
`viewedAt`, `timestamps.ts` rewrites both — so there is no single upstream
payload to hand back. And a `raw` that skipped normalisation would put naive
local times back beside UTC ones on the one rung a caller reaches for when
something already looks wrong. `ofw_get_unread_sent` has no `view` either: it
emits a verdict list (`{id, subject, sentAt, unreadBy}`), already narrower than
the projection.

**One tool names the sender the same way on every path.** `ofw_get_message`'s
draft-routing branch emits `from: null` on compact (a draft is unsent, so there
is no sender — and `''` would read as one we failed to find), not the
`fromUser: ''` the `full` rung keeps. A tool whose compact rung used two
different sender keys depending on whether the id happened to be a draft would
be worse than either name.

**A projection that trips returns the rows WHOLE** (`projectOrRaw`), warns on
stderr, and does so for the entire array rather than per row — a hole in the
middle of a 50-message page is worse than a fat page and is indistinguishable
from a message with no content. The projection is applied at the LAST moment,
after `returned`/`complete`/the notes are computed, so it can never change what
the response claims about its own contents.

**The two write tools are compact by default too** (`compactWrittenDraft` /
`compactSentMessage` in `project.ts`). Their echo is what the caller just
wrote, so compact drops `listData` and replaces the body with `bodyDigest` —
`bodyLength` + `bodySha256` (a 16-hex SHA-256 prefix) — rather than repeating
it; the sent echo also drops `fromUser` (the account holder) and
`fetchedBodyAt` (the moment of the call). `view: "full"` keeps both.

**All responses are minified.** `jsonResponse` uses `minifiedResult`, not
`JSON.stringify(data, null, 2)`: indentation was 23% of that 135 KB page,
roughly 8,000 tokens a call, and nothing downstream reads it. Whitespace
*inside* a value is content and is untouched — a message body's blank lines
survive byte-for-byte, which `JSON.stringify` gives for free and a text-level
minifier would destroy. Tests pin it here and in mcp-utils.

Together: **135.1 KB → 41.1 KB, −70%.**

## Message bodies are plain text (`tools/plain-text.ts`)

OFW never renders Markdown or HTML. Verified in the web app 2026-11-11: the read view HTML-escapes the body (`&` arrives as `&amp;`), wraps https URLs, emails and phone numbers in links, and shows it in a `white-space: pre-wrap` span — so newlines, blank lines and leading spaces survive and nothing else formats. The compose box is a plain `<textarea>`.

So `ofw_save_draft` and `ofw_send_message` convert Markdown to plain text before posting (`bodyFormat`, default `"markdown"`; `"plain"` posts byte-for-byte): emphasis markers and `#` heading markers dropped, `[text](url)` → `text (url)`, lists normalized to `-` / renumbered `1.` (Markdown's `1. 1. 1.` means 1, 2, 3; a non-1 start is kept), the second level lettered `a.`, 4 spaces per level, markers right-padded so text aligns past 9. Code spans, fences, URLs and `~~strike~~` (stripping would invert its meaning) are left alone. Rules that matter:

- **Convert before the confirm gate.** The preview and the bound payload carry the converted text, so the human approves the bytes that are sent. `verifyWriteLanded` compares against the converted text too, or every conversion would warn "did not land".
- **Only a caller-supplied body.** A draft sent by id goes out exactly as it is on OFW.
- **Idempotent** — re-saving a converted draft changes nothing — and **unchanged input is returned byte-for-byte**, CRLF included. Tests pin both.
- **Conservative.** A numbered list may start after a prose line only at `1.`; letters are list markers only when nested; word-internal `_`/`*` and spaced `*` are not emphasis.
- **Padding is ASCII spaces, deliberately.** In OFW's font (Open Sans 14px) a digit is 8px and a space 3.64px, so `9.␣␣` is ~4px short of `10.␣`. A figure space (U+2007) aligns exactly but would put an invisible non-ASCII character into the court record.

## Timestamps

Every structured response goes through `jsonResponse` (`src/tools/_shared.ts`), which routes the payload through `normalizeTimestampsInValue` (`src/timestamps.ts`). That is the single seam — normalizing there rather than at each call site is what makes it impossible for a tool to reintroduce a naive value.

Each allowlisted timestamp becomes ISO-8601 **with an explicit offset**, paired with a `<field>Display` sibling carrying the weekday:

```json
"sentAt": "2026-07-27T23:31:09-04:00",
"sentAtDisplay": "Mon, Jul 27, 2026, 11:31 PM EDT"
```

Why: `sentAt`/`viewedAt`/`modifiedAt` arrived from OFW as naive local while `fetchedBodyAt`/`freshness.asOf` were stamped UTC with a `Z`, so one object mixed two zones with nothing to tell them apart. A reader assumed one zone for both and was wrong by the offset on half the fields — enough to move a 10:38 PM send onto the next calendar day, which changes which custody day it belongs to.

A field is rewritten only when the key is allowlisted **and** the value matches a timestamp shape, so user content (a message body quoting a date) is never touched. The payload is cloned first: responses carry live cache rows, and rewriting them in place would corrupt the cache.

The allowlist covers the freshness/sync bookkeeping fields (`lastServerSyncAt`, `checkedAt`, `lastVerifiedAt`, `oldestVerifiedAt`, `lastSyncAt`) as well as the message fields — they share an object with `asOf`, so omitting them put two zones back in one payload. Derive additions from a sweep of emitted field names, not from whichever field a bug report happens to name. `startDate`/`endDate` (YYYY-MM-DD) and `startTime`/`endTime` (HH:mm) are deliberately excluded: a date and a wall time are not instants.

`jsonErrorResponse` routes through `jsonResponse`, so a refusal payload carries the same normalized freshness block as the success path.

**`DISPLAY_TZ` is deployment-wide, not per-tenant.** OFW reports naive times in the *account's* zone, so a tenant outside `DISPLAY_TZ` gets the wrong offset on those values. OFW exposes no account zone to read instead (`/pub/v2/profiles` carries only `languageLocale`), so the calendar tools take a per-call `timeZone` (`resolveTimeZoneArg`), threaded through `jsonResponse(data, tz)`. Unlike `DISPLAY_TZ` an unusable per-call value THROWS — the caller named that zone, and answering in another would look right while being wrong — and a fixed offset is refused.

**Calendar export (`.ics`).** `ofw_list_events format:"ics"` returns the text inline (a `text/calendar` resource would be rejected by the hosted client); `ofw_save_calendar_ics` is a separate tool so `ofw_list_events` stays `readOnlyHint: true`. Delivery: `blobStoreFromEnv()` set (mcp-host) → PUT `calendar/<uuid>/<name>.ics` and return a signed GET link (default 1h, max 24h) — the runner's disk is unreachable, so the link is the deliverable; else disk via `writeDownload`, never overwriting; else inline (`forcedInline`). Live shape (2026-10-28): TRANSITION rows all have `id: 1`, a start only, and window-edge sentinels with a null start/end parent, so a custody period is the gap between consecutive handoffs and its UID is derived — from its real start, or its real END when the start is a sentinel. Times are written in UTC.

`auth.ts` ignores blank values, the strings `"undefined"`/`"null"`, and unsubstituted `${VAR}` placeholders — defensive against MCP hosts passing the env block through unexpanded.

`.env` (project root) is loaded by `client.ts` via dynamic `dotenv` import (silently skipped if unavailable, e.g. inside the mcpb bundle). Real env vars take precedence (`override: false`).

## Auth resolution (Pattern A, on the shared resolver)

`src/auth.ts` used to BE the canonical "browser-bootstrap + Node-direct" shape, and this section told six sibling MCPs to model their auth on it. That shape now lives in **`resolveAuthPattern`** (`@chrischall/mcp-utils`), which owns the one thing every copy had to agree on — the priority order `token → oauth → sessionScrape → fetchproxy` — and nothing else. `resolveAuth()` declares which paths are *configured* and the shared resolver runs the first one; the precedence is no longer an if/else here.

What stays local is what is genuinely OFW's: how each path obtains a token, and what to say when none can. In particular the "nothing configured" error is raised here rather than letting the shared resolver throw its generic one, because OFW's names both fixes side by side.

The migration waited on somewhere to put the expiry: the shared result carried `{ credential, source }` only, so adopting it meant discarding the `tokenExpiry` this file reads from the browser tab — which is the whole reason it reads it. `PatternResult.expiresAt` closed that gap (mcp-utils#148). If you migrate a sibling MCP, that field is why it is now lossless.

Three paths in priority order:

1. **Env-var credentials** (`OFW_USERNAME` + `OFW_PASSWORD`) → `src/auth-password.ts` does the legacy Spring Security form login. Unchanged from pre-fetchproxy behavior.
2. **fetchproxy fallback** → `@fetchproxy/bootstrap` snapshots `localStorage["auth"]` + `localStorage["tokenExpiry"]` from a signed-in `ourfamilywizard.com` tab in ~one round-trip, then closes the bridge. All subsequent OFW API calls go out via direct Node fetch — fetchproxy is NOT in the hot path.
3. **Error** → tells the user how to fix it (set creds, OR install the extension and sign in).

The split into `auth.ts` + `auth-password.ts` is deliberate: tests mock `auth-password.js` and `@fetchproxy/bootstrap` at the module boundary, so path-selection logic in `resolveAuth()` stays independent of either implementation. Sibling MCPs should copy this split — and take the ordering from `resolveAuthPattern` rather than re-deriving it.

## Confirmation gate (`tools/_confirm.ts`)

Every write that reaches the co-parent or the court-visible record calls `confirmWrite(ctx, …)` before its request: `ofw_send_message`, `ofw_create_expense` / `ofw_update_expense`, `ofw_create_event` (unless `privateEvent`), `ofw_update_event` / `ofw_delete_event` (when the event is shared before or after), `ofw_upload_attachment` with `shareClass: SHARED`, and `ofw_upload_expense_pdf` (always SHARED — the share class an expense's `fileIds` accepts — so the receipt is co-parent-visible in My Files even when the expense is private), and `ofw_mark_expense_reimbursed` (irreversible: binds `stateRevision` of the whole expense detail, re-reads before the status PUT, and refuses a stale approval). It is `requireConfirmationWithFallback` + `confirmationFromEnv` from `@chrischall/mcp-utils` — a real elicitation where the client supports it (unless `MCP_CONFIRM_ELICITATION=off`), otherwise the two-phase `confirmToken` flow governed by `MCP_CONFIRM_MODE` / `_TTL_SECONDS` / `_SECRET`. Do not hand-roll a `confirm` boolean.

Rules for a new gated write:
- Call it on EVERY invocation, after all reads and validation and before the write, with the freshly built payload. Pass `confirmToken: confirmTokenParam` in the input schema and end the description with `CONFIRM_NOTE`.
- The `preview` is what a human approves: names, subjects, bodies, amounts, dates — never only numeric ids. An id with no known name is reported as `name: null`, never guessed.
- Bind `revision` wherever a re-read exists (the draft's `draftRevision`, `stateRevision(detailToWriteArgs(event))`, `stateRevision(readExpenseState(expense))`, a SHA-256 of an upload's bytes), so a token minted before the target changed on OFW is refused as `DRAFT_CHANGED`.
- Tests drive both phases with `callPreview` / `callConfirmed` from `tests/tools/_confirm-helpers.ts`; a phase-2 call re-runs every read, so mocks need the read queued twice.

**`ofw_update_expense` reads, merges, then writes — and never rounds "unknown" to "empty".** OFW's expense PUT is a full replace: a field left out is erased, so the old "pass every current field" contract turned a caller who only meant to publish into one who deleted the description and receipts. The tool GETs `/pub/v2/expense/expenses/{id}` on every call, reads it with `readExpenseState`, overlays only the fields the caller passed, and binds `stateRevision` of what it read. The detail shape was not verified live (no account with an expense was available), so the reader accepts the flat write vocabulary and OFW's nested read shapes and leaves anything else UNKNOWN. An unknown field the caller did not pass refuses the call as `EXPENSE_FIELDS_UNREADABLE`, naming it; a failed GET makes every omitted field unknown, so it never becomes a blind write. `null` on `description`/`receiptFileId` is the explicit "send none". After the PUT it reads the expense back and reports any field OFW now holds differently as a `warnings[]` entry.

Writes to the shared record that are not messages go through `requestWrite()` (`tools/_shared.ts`): a definitive 4xx is rethrown, anything else becomes `UnconfirmedWriteError`, which the tool turns into `EXPENSE_/EVENT_/JOURNAL_UNCONFIRMED` via `unconfirmedWriteResponse()` — "may have landed, check before retrying".

`writeDownload` creates attachment directories `0700` (the `<fileId>-<filename>` listing is itself sensitive) and re-tightens the default `~/Downloads/ofw-mcp`; a user-configured `OFW_ATTACHMENTS_DIR` that already exists keeps its mode.

## Message Cache

- SQLite at `~/.cache/ofw-mcp/<sha256(OFW_USERNAME).slice(0,16)>.db`. Requires Node ≥22.5 for `node:sqlite` (an `ExperimentalWarning` for SQLite is suppressed in `src/index.ts`)
- All message reads (`ofw_list_messages`, `ofw_get_message`, `ofw_list_drafts`, `ofw_get_unread_sent`) are served from the cache. `ofw_sync_messages` is the only path that walks OFW for new content
- `ofw_send_message` and `ofw_save_draft` resolve `replyToId` to the latest sent reply in the same chain via the cache (transparency note included in the response when rewritten); after the OFW POST succeeds they immediately `GET /pub/v3/messages/{id}` to repopulate the cache from authoritative state. (OFW's POST response is minimal — typically `{entityId: X}` — so we use the detail GET as the source of truth.) The re-fetched detail is compared to the posted subject/body (`verifyWriteLanded` in `tools/_shared.ts`, containment not equality — replies get the original appended); a `WARNING` is included in the response when the write can't be confirmed. If the POST response carries no id, `ofw_send_message` does NOT delete the source draft (the send is unconfirmed). A POST that fails WITHOUT a definitive answer (timeout, dropped connection, 5xx, 408), or one OFW accepted whose confirming GET then failed, surfaces from `postMessageAndRefetch` as `UnconfirmedWriteError`; `ofw_send_message` turns it into a `SEND_UNCONFIRMED` result that says the message may have gone out and not to retry blindly, and keeps the draft. Only a definitive 4xx rejection (or a repeated 429) still fails as a plain error, because then nothing was sent.
- **Send-by-draft sends the SERVER's draft, guarded like a write.** `ofw_send_message(draftId)` (or `messageId` — synonyms) runs the same stale-overwrite guard as `ofw_save_draft` (`expectedRevision` honored, cache-vs-server compare when omitted, `force:true` the only bypass), then defaults subject/body/replyToId from the **server copy the guard just read** — the artifact sent is the artifact on OFW, not what the session remembers. A draft that changed since it was read, or that is gone (it may already have been SENT — refusing prevents a double-send), refuses with the server content echoed back. The guard is skipped only when every content field is overridden AND `deleteDraftOnSuccess:false` (nothing is trusted or destroyed). Draft cleanup is automatic but strictly conditional: the draft is deleted only after a CONFIRMED send (new id returned, `verifyWriteLanded` clean, and any non-empty recipient echo covers the requested ids); on any failure/ambiguity — or `deleteDraftOnSuccess:false` — the response carries `draftRetained: true` with the reason. The response leads with `sentMessageId`, `draftKey`, `threaded`, `draftDeleted`. Attachments carry over from the server draft's `files` automatically (an explicit `myFileIDs` overrides); recipients usually must still be supplied at send time (see the draft-recipients note below).
- **A draft's reply target has ONE rule, on every path** (`draftReplyTarget` in `tools/_shared.ts`). The save echo, `syncDrafts`, the freshness snapshot (`ofw_check_freshness`, `ofw_status`) and the destructive-draft guard all take the target from the first payload that names one (`server`), else keep the cached/posted target (`cache`) — unless a payload POSITIVELY reports the draft unthreaded, which stands. Before this, `syncDrafts` built `replyToId` and `recipients` from the drafts LIST item, which carries no `replyToId`/`inReplyTo`/`showContext` key at all (verified live 2026-11-08), so one unedited draft read `r1:02f3…` + `replyToId: 574607114` from the save and `r1:dc34…` + `replyToId: null` from `ofw_list_drafts`, and `ofw_check_freshness` called it "edited on OurFamilyWizard". The sync now reads both from the detail it already fetches. Which source won is kept in meta (`reply-source.ts`) and surfaced as `replyToSource`. `ofw_save_draft(messageId)` without `replyToId` carries the server draft's target over, as it already did recipients; posting none turned an edit of a reply into a new top-level conversation. An explicit `replyToId: null` is the way to make it top-level on purpose.
- **The threading echo has two spellings; read both** (`threadedReplyTo`/`reportsThreaded` in `tools/_shared.ts`). OFW reports a message's reply target as top-level `replyToId` on some payloads and as `inReplyTo` (+`showContext: true`) on others — observed live: threaded draft saves came back `replyToId: null` while the same payload carried `inReplyTo`. Reading only `replyToId` fired a false "OurFamilyWizard did not thread this draft" warning on nearly every threaded save, which trains callers to skim warnings. Every reader of the echo — `ofw_save_draft`'s audit, `ofw_send_message`'s `threaded` verdict, `syncDrafts`' row mapping, `fetchMessageSnapshot` — derives one value through `threadedReplyTo`, so top-level `replyToId`/`inReplyTo` always agree with `listData` and the revision hashed from a save matches the one the next sync computes. Threading warnings fire only on POSITIVE evidence of a drop (`reportsUnthreaded`): `inReplyTo`/`showContext` present and negative. A bare `replyToId: null` is NOT evidence — OFW emits that on items that ARE threaded — and total absence of the echo fields is "not echoed", never "dropped".
- **OFW has not reliably persisted recipients on drafts.** Draft saves have come back with `recipients: []` whatever was posted — though a live save on 2026-11-06 DID keep a passed recipient, so treat it as unreliable rather than impossible. An empty echo is expected behavior, surfaced once per save as a `recipientsNote` (NOT a per-call warning — it fired on every single save and desensitized the caller); a PARTIAL echo that differs from the request still warns. Consequence: `ofw_send_message(draftId)` requires `recipientIds` whenever neither the server draft nor the cached row carries a non-empty set — it never defaults to `[]`, which would "send" to nobody. The upside is a structural accidental-send guard: a draft alone cannot name a recipient.
- **Stale-overwrite guard on destructive draft ops** (`src/tools/draft-freshness.ts`): `ofw_save_draft` (with `messageId`), `ofw_delete_draft` and `ofw_send_message` (with `draftId`) re-read the draft from OFW *before* touching anything and refuse unless the caller is provably current with it. Refusals are `isError` payloads (`STALE_DRAFT` / `MISSING_DRAFT` / `FRESHNESS_CHECK_FAILED`) that always carry `serverBody`, so the content we declined to destroy is recoverable from the tool result. `force: true` is the only bypass; it logs to stderr and echoes the discarded server version. A freshness check that *fails* aborts — never falls back to a blind overwrite.
  - **The token is a content revision, NOT a timestamp.** OFW's draft `date.dateTime` is not a modification time — editing a draft in the web app does not bump it (this is why `syncDrafts` fetches every draft's detail unconditionally, and why commit 8295e72 removed the old modifiedAt check). An `expectedModifiedAt` precondition would compare *equal* across exactly the edit it exists to catch. `draftRevision()` hashes subject + body + replyToId + the sorted recipient-id set instead; reads expose it as `revision`, writes accept it as `expectedRevision`. Omitting it never means "force" — the tool falls back to comparing the server against the cached base.
  - **The conflict decision turns on SUBSTANTIVE fields, not on any revision delta.** `checkDraftFreshness` (via `SUBSTANTIVE_FIELDS` = subject/body/recipients) refuses only when the *content* diverged. OFW normalizes `replyToId` server-side *after* a draft is saved (dropping it, or re-targeting it to the thread tip) — that is our own post-save mutation resurfacing on a later read, not third-party interference, so a `replyToId`-only drift is FRESH with `metadataOnly: true` (the guard adds a NOTE, and the write proceeds). Treating that delta as `STALE` was a false positive that fired even when `serverBody === cachedBody`, and it trains callers to distrust — or `force:true` past — a guard that has prevented real data loss. The fail-safe direction is untouched: the instant subject/body/recipients differ, it still refuses. This applies on BOTH the `expectedRevision` and the no-token (cache-vs-server) paths.
  - **A successful save returns the post-normalization `revision`.** The stored `replyToId` (and the returned `revision`) come from the re-fetched detail truthfully (`detail.replyToId ?? null`) — NOT the old `?? resolvedReplyTo`, which masked OFW's drop with the value we *intended* to post, producing a `revision` that was stale on arrival (a self-inflicted `STALE_DRAFT` on the caller's very next edit) and hiding a dropped reply link. So `revision` from `ofw_save_draft` matches what a following `ofw_get_message` / `ofw_check_freshness` observes.
  - **No silent field drops on save/replace (Defect 3).** After the POST + detail GET, `ofw_save_draft` audits every field the caller supplied against what actually landed: a requested `replyToId`, `recipientIds`, or `myFileIDs` that OFW did not carry over becomes a `warnings[]` entry (and a visible `WARNING` line), never a silent null. The response echoes the effective threading as `replyToId` + `inReplyTo`. Recipients/attachments are only audited when the detail actually *reported* them (an omitted array is "not echoed", not "dropped" — crying wolf there would desensitize the caller). The replace-path `NOTE` lists which fields were carried over to the new id and points at the warnings when any were lost.
- **`ofw_save_draft` replace path**: when the caller passes `messageId`, the tool does NOT call OFW's update-in-place endpoint (POST `/pub/v3/messages` with `messageId` in the payload). That endpoint silently no-ops on subsequent updates while echoing the posted body in the immediate GET — there's no honest way to detect the no-op from the API. Instead `ofw_save_draft` always POSTs without `messageId` (creating a fresh draft), then DELETEs the old draft afterward. The response's `id` is the NEW id; a transparency `NOTE` explains the swap. If the old-draft delete fails, the response carries a `WARNING` and the new draft is still committed.
- **Draft routing in `ofw_get_message`**: drafts and messages share an ID space and the same `/pub/v3/messages/{id}` endpoint. When a caller asks for an id that exists in the drafts cache, `ofw_get_message` returns a synthesized `MessageRow` with `folder: 'drafts'` (alongside the usual `inbox`/`sent`), `fromUser: ''`, and `sentAt`/`fetchedBodyAt` mirroring the draft's `modifiedAt`. The drafts table is the source of truth for that id; any stale row in the messages table is evicted on the next sync (`syncDrafts` calls `deleteMessage` after `upsertDraft`).
- Drafts folder ID is resolved dynamically via `/pub/v1/messageFolders` and persisted in the `meta` table
- `syncDrafts` walks every page of the drafts folder (50/page until a short page). This matters because its reconciliation step deletes any cached draft not seen in the listing — a partial walk would evict real drafts
- **Every read announces its own freshness** (`src/tools/freshness.ts`). `ofw_list_messages`, `ofw_list_drafts`, `ofw_get_message`, `ofw_list_message_folders` and `ofw_sync_messages` all return a `freshness` block (`source`, `asOf`, `ageSeconds`, `staleness`, `lastServerSyncAt`, `syncComplete`, `historyComplete`, `warning`). This exists because an assistant asserted "both drafts are still sitting unsent" from its own session memory, never re-reading — cached data that *looks* authoritative with nothing marking its age. `staleness` is `fresh` only when fetched live or verified inside `getFreshnessTtlSeconds()`; non-`fresh` always carries a `warning` naming the age and reason. Downgrade-only on uncertainty: a false `unverified` costs a call, a false `fresh` reproduces the bug.
  - **Two clocks, not one.** `sync_state.last_sync_at` is written on every call *including a paused one*, so it means "we tried", never "we're current". The `folder_verified_at:<folder>` meta key (`markFolderVerified`/`getFolderVerifiedAt`) advances only when the folder was actually diffed: for inbox/sent when the FORWARD pass completed, for drafts when the full walk + reconciliation ran. `buildFreshness` compares them — `lastSyncAt > verifiedAt` means a sync ran and skipped this folder, which downgrades to `unverified` no matter how recent the older stamp is.
  - **A parked backfill does NOT downgrade staleness.** It sets `historyComplete: false` and adds a warning line, but leaves `staleness` alone. The forward pass runs from page 1 on every call, so the present is current even mid-backfill — and letting a months-long backfill mark every read `unverified` would train the caller to ignore the warning entirely, reproducing the bug by another route.
  - **`serverConfirmed` is the draft-specific answer.** True only when a completed drafts walk verified inside the TTL. `ofw_list_drafts`/`ofw_get_message` reconcile the reported `cacheStatus` with `freshness.staleness` (downgrade-only, `draftsFreshness` in `tools/messages.ts`) so one payload can never contradict itself — the same rule `withReadState` applies to read flags.
  - **`ofw_list_drafts` auto-verifies by default** (`verify: true`): when the drafts cache is not verified-fresh, it runs the (cheap — one list page + one detail per draft) drafts sync first and answers server-confirmed in one call. `autoVerified: true` is derived from the POST-sync cache status — a budget-paused walk never claims it — and a sync that cannot reach OFW degrades to the labelled cache answer with a `verifyNote` instead of erroring the read. Drafts change rarely but INVISIBLY (a web-app edit bumps no timestamp), so the old behavior — a 12-minute-old cache answering "unverified, don't state a count" — forced a second call on every ordinary read. `verify:false` restores the pure cache read; a sync the budget pauses leaves the response honestly unverified.
  - **`ofw_check_freshness`** is the cheap re-verification primitive: one request for folder counts + one per id, no bodies, no sync, decoupled from the attachment path. Ids are compared by `draftRevision()` content hash, NOT `modifiedAt` — OFW's draft timestamp doesn't move on a web-app edit, so a timestamp precondition would compare equal across exactly the edit it exists to catch. It probes only ids present in the drafts cache unless `allowMarkRead: true`: any other id means a detail GET, which marks an unread inbox message read on OFW. Folder verdicts stay `inSync: null` while `historyComplete` is false or OFW reports no count — a partially backfilled folder legitimately holds fewer rows, and crying wolf for the whole backfill would desensitize the caller.
- **Paging state is emitted BEFORE the data array** (`src/tools/pagination.ts`). A correct response is not the same as a response that survives being read. Three wide date-range reads returned `complete:false` with a `note` AND a `completeNote` spelling out "60 of 391, increase page" — every signal working — and the caller still reported a month as unreachable, because the responses were big enough that the client spilled them to a JSON file and a script pulled out only `total` and `messages`, discarding every field that said "slice". So:
  - **Key order is load-bearing, not cosmetic.** `ofw_list_messages`, `ofw_list_drafts` and `ofw_get_unread_sent` emit `complete`/`hasMore`/`nextPage`/`total`/`page`/`size`, then the notes, then `freshness`, and the data array (`messages`/`drafts`/`unread`) LAST. A `head`, a truncated preview or a first-N-keys read then reaches "this is a slice" before it reaches the first message body. An object literal's insertion order is what `JSON.stringify` emits, so this costs nothing — and `tests/tools/messages.test.ts` asserts it on the serialized text, because rebuilding one of those literals undoes it silently.
  - **`nextPage` states the remedy; `complete:false` only implies one.** Null when nothing remains. It is derived from the OFFSET (`page * size < total`), never from `returned < total` — on a page past the end those disagree, and the naive form advertises a next page that returns nothing forever.
  - **`returned` is the record count, as a scalar beside `total`.** A consumer never has to reach the data array to learn how many records came back. The arrays hold records and nothing else — no marker elements, so `messages.length` is always the message count.
  - **`ofw_list_journal_entries` gets the same treatment through `withPaginationFirst`**, with `nextStart` rather than `nextPage` because it is a `start`/`max` offset tool — it is always the literal value to pass back. **`ofw_list_expenses` pages by 1-based `page`/`size` and returns `nextPage`**: OFW ignores `start`/`max` on the expenses endpoint and serves page 1 every time, so an offset `nextStart` there advertised pages that never arrived. It emits `hasMore`/`nextPage`/`page`/`size`/`returned`/`total`/`paginationNote` ahead of the upstream keys, with the same `last` → total → full-page precedence. Both endpoints return `{data: [...], metadata: {...}}` (verified live), and the metadata carries a **`last`** boolean, so "is there another page" is ANSWERED by OFW rather than inferred; `offsetState` uses it first, falls back to a reported total, and only then to "a full page probably means more" (one-directional on purpose — a wasted call beats a hidden page). `metadata.totalElements` is the total on journal; expenses reports none. **`metadata.count` is NOT a total** — a live expenses response carried `count: 20` next to `data: []`, so it tracks page size; reading it would report 20 expenses for an empty page. A payload that is not a plain object cannot carry the paging keys at all and is passed through untouched rather than relocated: adding a field is never worth changing a response's top-level shape. `ofw_list_events` is a date-range read with no paging at all and is untouched.

- **Freshness answers "how old?"; it never answered "is this still what I think it is?"** (the sent-draft failure). An assistant tracked three draft ids across many turns and recited them as current; one had been SENT the night before. Every existing signal was working — it just was not re-read. Three closures, all of them structural:
  - **`state` in the cheap check** (`src/tools/lifecycle.ts`). `ofw_check_freshness` and `ofw_status` return a LIVE `state` per id — `draft` | `sent` | `received` | `deleted` | `unknown` — derived from the folder id in OFW's own detail payload (mapped through `inbox_folder_id`/`sent_folder_id`/`drafts_folder_id` in `meta`, which `resolveFolderIds` persists; `ensureFolderIdMap` resolves them live for one request when the cache has never held them). When the id is unreported or unmapped, the folder NAME OFW itself put on the payload ("Drafts"/"Sent"/"Sent Messages"/"Inbox", case-insensitive) is a fallback with the same authority — every live probe once answered `unknown` while echoing `it reported "Drafts"`, a refusal to read OFW's own answer. Only a folder unmappable by BOTH id and name is `unknown`. **`existsOnServer` cannot answer this and never could**: a draft that was sent still exists, as a sent message, so `existsOnServer: true` came back for exactly the id the whole question was about. For the same reason a cached draft whose state is no longer `draft` reports `inSync: false` even when its subject and body are byte-identical — a revision-only comparison votes "in sync" on precisely the case that matters. `inSync: null` means NOT COMPARED (no cached draft, or content matches but OFW reported no mappable folder) — never `false`, which claims a drift was detected. `unknown` is a refusal to answer, not a synonym for "fine".
  - **Probing is gated exactly like a body read, and plans its skips first.** A probe is `GET /pub/v3/messages/{id}`, which stamps an unread INBOX message. `probeWouldStamp` waves through what cannot stamp — a cached draft (no read state), a cached SENT message (view times belong to the recipient), an already-read inbox message (`deriveRead` is monotonic) — and refuses an id with no cached row, because whether it would stamp is what cannot be known without making the request that stamps it. `probeIds` decides every skip BEFORE fetching anything, so a call whose ids are all refused spends zero requests, including the folder-map resolve.
  - **No read reports an absence it cannot verify** (`guardedCacheRead` / `unverifiedEmptyResponse`). `ofw_list_messages`, `ofw_list_drafts` and `ofw_get_unread_sent` refuse an EMPTY result whenever the backing cache is not `fresh`, returning `result: "UNVERIFIED_EMPTY"` with a `remedy` instead of `[]`. An empty list carrying a 207-minute-old freshness warning is shaped identically to a verified "nothing there", and the natural next sentence off one is a false negative stated as fact. A false negative is worse than a refusal precisely because it reads as definitive. Non-empty results are never touched — a stale cache that DID find something is evidence of presence. `autoRefresh: true` (or `OFW_AUTO_REFRESH`) turns the refusal into sync-then-retry. That refresh never fetches unread inbox bodies, whatever `OFW_FETCH_UNREAD_BODIES` says, so the three tools stay truthfully `readOnlyHint: true`. A refresh that does not make the read verifiable still refuses. An invalid `folderId` is likewise an `INVALID_FOLDER` error with NO `messages` key, not an empty list with a note.
  - **`complete` describes the RESULT SET, not the sync.** `syncComplete`/`historyComplete` live in `freshness` and describe the walk that filled the cache; neither answers "have I now seen all of them?". `complete: true` means "this payload holds every matching item on OFW as of `asOf`" — full slice AND verified AND no parked backfill — so a caller has ONE boolean to check before saying "you have N drafts". `completeNote` names which condition failed.
- **A draft's identity is `draftKey`, not its id** (`draft_lineage` table, schema v3). `ofw_save_draft` replaces by create-then-delete, so every edit mints a new OFW id — one real session burned ten ids on one message, with nothing linking them. A `draftKey` is minted on first save, carried across every replacement, retroactively adopted for a draft that predates the mechanism, and extended onto the SENT message by `ofw_send_message`. Without that last step the chain would dead-end at the final draft id and `ofw_status` would answer `deleted` — true of that id, and the exact wrong impression. `resolveDraftKey` returns the chain tip (ordered `recorded_at, id` — same-millisecond links tie-break on id, and OFW mints ids monotonically, so the replacement always sorts last).
- **`ofw_status` is the call that backs a status summary.** One round trip: bare `ofw_status()` returns the full server-verified draft inventory; `ids`/`draftKeys` return live lifecycle states (deduped — a key and a bare id naming the same message are probed once). Top-level `complete` is true only when EVERY part was verified live, and `incompleteReasons` says what wasn't. The design goal is that verification is cheaper than recollection: if confirming a summary costs one call and returns an unambiguous answer, there is no incentive to narrate remembered state.
- **Drafts sync FIRST, and its count never lies.** `syncAll` reorders the requested folders to put `drafts` ahead of inbox/sent. Drafts are the only folder a destructive tool reads as its base, and they're cheap (one list page + one detail each); running them last meant a bounded call (`OFW_SYNC_MAX_REQUESTS`) spent its whole budget backfilling history and deferred drafts on *every* call. A deferred walk now reports **no** `drafts` key at all rather than `drafts: 0` — reporting 0 reads as "verified, no changes", and that lie is what let a web-app draft edit be silently overwritten. `drafts: 0` is emitted only after a complete walk actually diffed against OFW. The `drafts_cache_status` meta key (`fresh` | `unverified`, via `getDraftsCacheStatus`) records which happened; `ofw_list_drafts` / `ofw_get_message` surface it per draft as `cacheStatus`.
  - **That rule now covers every folder, not just drafts.** `syncAll` reports `refreshed` / `notRefreshed` / `syncComplete`, and omits the `synced` key for any folder it didn't diff — `inbox: 0` was the same lie as `drafts: 0`, just less noticed. A folder is "refreshed" when its FORWARD pass completed (`MessageSyncResult.verified`), which is distinct from `done`: a call can verify the present while still owing old history

## Response validation (issue #83)

Every JSON response is validated with zod at the call site via `parseLenient(schema, raw, { label, context, mode })` from `@chrischall/mcp-utils` (the fleet helper that consolidated ofw's old `parseOFW`). Schemas are `z.looseObject(...)` covering ONLY the fields the code reads — unknown keys pass through (and survive into cached `listData`/`metadata`). Pass `label: 'ofw-mcp'` and a per-call `context` string. Two modes:

- **lenient** (default) — all read/sync paths. Mismatch → structured stderr warning (`[ofw-mcp] WARNING: unexpected <context> shape …`) naming the endpoint and fields, then the RAW response flows on through the existing `??` fallbacks. An OFW backend change degrades gracefully but never silently.
- **strict** (`mode: 'strict'`) — write boundaries (`postMessageAndRefetch`'s POST + detail GET, `ofw_upload_attachment`). Mismatch → throw an `McpToolError`: proceeding on an unverifiable response risks deleting a draft, mis-reporting a send, or caching an unusable fileId. Absence of optional fields stays legal (handled by `verifyWriteLanded` WARNINGs); a present-but-mistyped field throws.

When adding a new endpoint call, define a loose schema next to the call site and wrap the `client.request` in `parseLenient`. Sibling MCPs copy this pattern.

## OFW API Notes

- **Recipient view status has two sources that disagree** (verified against live payloads): the LIST endpoint (`/pub/v3/messages?folders=...`) carries the read booleans (`showNeverViewed` for SENT, `read` for INBOX; see the inbox read-evidence note below) but only an **epoch-zero placeholder** (`recipients[].viewed.dateTime === "1970-01-01T00:00:00"`) for the timestamp — even on read messages. The **DETAIL endpoint** (`/pub/v3/messages/{id}`) carries the **real "First Viewed" timestamp** in `recipients[].viewed.dateTime` (plus top-level `read` / `firstView`). Use the list boolean for read/unread (`showNeverViewed` on sent, `read` on inbox), and the DETAIL endpoint for the actual view time. `mapRecipients` maps the epoch placeholder → `null`; `syncMessageFolder` and `ofw_get_message` re-fetch detail to fill in the real timestamp once a sent message flips to read (older code trusted the list `viewed` field, so sent messages were stuck reporting "never viewed"). For the same reason `syncMessageFolder`'s **new-message** path takes `recipients` from the detail response it already fetches for the body, falling back to the list item only when detail omits them — a message that was already read by the time we first cached it would otherwise be stored `viewedAt: null` and report "never viewed" until a later sync's refresh healed it. The recipient id lives at `recipients[].user.userId` (verified live, e.g. `2000001`) — NOT `user.id`, which is absent; `mapRecipients` reads `userId` (with `id` as a legacy fallback), so a "find my own recipient entry" match resolves instead of collapsing every recipient to `userId: 0`.
- **Every recipient view time says where it came from** (issue #448, evidence integrity). `mapRecipients(items, { source, checkedAt })` stores `viewedAtSource` (`detail` | `list`), `viewedAtCheckedAt` (when the detail was read) and `viewedPlaceholder` (OFW's raw `1970-01-01T00:00:00`, kept verbatim and deliberately NOT in the timestamp allowlist, so it is never rendered as a time). A `detail` null means "not viewed as of checkedAt"; a `list` null means UNKNOWN. Every path that re-reads a detail goes through `mergeRecipients(cached, detailRecipients(...))`: a detail that omits recipients (or a recipient's view time) never erases a recorded First Viewed — it is carried forward with its ORIGINAL provenance — and the list's placeholder recipients are never a fallback for a missing detail echo. `ofw_get_message`/`ofw_list_messages` add `viewedAtOrigin` per recipient (`detail-this-call` | `detail-cached` | `list` | `unrecorded`) via `withViewOrigin`, comparing `viewedAtCheckedAt` with the call's start. Rows cached before this are `unrecorded`, never guessed.
- **Reading is a WRITE to the record, and it is gated separately from `OFW_WRITE_MODE`** (issue #192). Fetching a message body marks it read on OFW and stamps a "First Viewed" timestamp the co-parent can see — court-visible, irreversible, and produced as a side effect of an ordinary read, so nothing about the caller's intent signals it. `OFW_WRITE_MODE` does not model this: `ofw_get_message`, `ofw_sync_messages` and `ofw_check_freshness` are registered in every mode including `none`, so even the strictest write setting permits stamping. `markReadVerdict` (`tools/messages.ts`) gates the ONE path that stamps — the live body fetch for an unread INBOX message — and waves through everything that cannot: a cached body (the cache already served it), a SENT message (its view times belong to the recipient), and an already-read message (`deriveRead` is monotonic, so the stamp exists and cannot be added twice). An id with no cached row is refused rather than guessed at: whether it would stamp is exactly what cannot be known without making the request that stamps it, and `ofw_sync_messages` walks list pages, not bodies, so syncing first resolves it without cost. Defaults are unchanged in every direction — `allowMarkRead` defaults to true and `OFW_ALLOW_MARK_READ` unset means true — so this adds a gate without moving anyone through it. `OFW_ALLOW_MARK_READ=false` is a CEILING, not a default: a per-call `allowMarkRead:true` (or an instruction injected into one) cannot raise it, the same structural posture `OFW_WRITE_MODE` takes for writes.
- **No-read days (`OFW_READ_DAYS` / `OFW_NO_READ_DAYS`, `src/read-days.ts`).** Some parenting plans limit which days OFW messages are read. A no-read day exists for ONE reason: to keep an **unread inbox message** from being marked read (the irreversible, co-parent-visible "First Viewed" stamp). It protects that and nothing else — every sent message, every inbox message already read (`deriveRead`), and drafts read, search and sync exactly as on a reading day. (An earlier version withheld everything, including sent bodies "because OFW appends the original to a reply"; but a reply can only quote a message already opened, so that protected nothing and broke `q` on the account holder's own sent mail.) `readingBlockedToday()` is null on a reading day, otherwise a `READING_BLOCKED` block (today, weekday, zone, reason, `nextReadableDay`). Withholding is **per message**: `isUnreadInbox` (`folder === 'inbox' && !deriveRead`) rows get `body: null, bodyWithheld: true, withheldReason: "UNREAD_ON_NO_READ_DAY"` with `listData.preview`/`.body` stripped (so `view:"full"` cannot leak the first lines), and `readingBlocked` (plus a `withheld` count) is emitted ahead of `messages` ONLY when something was withheld. `ofw_list_messages` `q` uses `qBodyReadOnly`: subject OR (body AND (`folder <> 'inbox'` OR `fetched_body_at IS NOT NULL`)) — an inbox body is only ever cached by the fetch that marks it read, so that predicate never searches a body the response would withhold — and reports `bodySearchSkipped` (+ note) for in-scope unread inbox rows matched on subject only. `ofw_get_message` withholds an unread inbox row from the cache with NO request, refuses an uncached id (whether it would stamp is unknowable without the GET), and serves everything else normally (including a live fetch of an already-read inbox message with no cached body). `ofw_download_attachment` releases a file only when the cache places it and every linked message is a draft, sent, or already read. **Sync is NOT restricted beyond `fetchUnreadBodies`**: `syncAll` checks the day itself (so the tool, a read's `autoRefresh` and `ofw_status` are all covered) and forces `fetchUnreadBodies` off; sent/read bodies, the sent view-status refresh and the `body: null` heal all run. `markReadPermitted()` folds the day into the `allowMarkRead`/`fetchUnreadBodies` ceilings of `ofw_check_freshness` and `ofw_status`. **`overrideNoReadDay`** (`ofw_get_message`, `ofw_list_messages`, `ofw_sync_messages`) is the one per-call way past it, for an explicit user ask to open an unread message: it lifts only the day, so every mark-read gate still applies (and a sync under it ignores `OFW_FETCH_UNREAD_BODIES`, needing the call's own `fetchUnreadBodies:true`). The confirm payload binds it, so a token minted for an override read cannot be spent on another. Only a use that releases an UNREAD message sets `readOverride`/`readOverrideNote` and writes an `[ofw-mcp] AUDIT` JSON line to stderr (`auditReadOverride`; ids only) — a read/sent message needs no override and is never audited; sync claims `readOverride`/`readOverrideMessageIds` only when it opened an unread inbox message (the confirmed-open path in the tool adds its own opens), and they list only those ids. Attachments of unread messages are not covered, and `ofw_check_freshness`/`ofw_status` do not take it because they return no bodies. Writes are not gated.
- **Inbox read evidence on the LIST is `read === true`, and nothing else** (`scrapeSaysRead` in `tools/_shared.ts`). On the inbox list, `showNeverViewed` is NOT our read state: it is the sender-side "recipient never viewed" badge, and it came back `false` on a brand-new message the account holder had never opened (live shape: `read: false` beside `showNeverViewed: false`). The original cache plan assumed `showNeverViewed: true` meant "unread inbox" and never verified it. Two leaks followed: `walkPages` fetched that message's body during an ordinary `ofw_sync_messages()` (stamping "First Viewed" in the same second as `fetchedBodyAt`) and reported it nowhere, and `deriveRead` read the same flag as "already read", so `markReadVerdict` waved `ofw_get_message` past `OFW_CONFIRM_MARK_READ` and the `OFW_ALLOW_MARK_READ=false` ceiling. A missing or non-boolean inbox `read` is UNREAD: a false "unread" costs a confirmation, a false "read" stamps the record. Sent semantics are unchanged (`showNeverViewed: false` = a recipient viewed it). Every consumer goes through `scrapeSaysRead`/`deriveRead`: the sync walk (new messages, the body heal, the deep backfill, and so `autoRefresh`), `markReadVerdict`/`confirmMarkRead`, `probeWouldStamp` (`ofw_check_freshness`, `ofw_status`), and the confirmed-sync candidate set (`unreadCandidates`).
- **A sync reports what it cached and what it stamped.** `ofw_sync_messages` always returns `newMessages` (every message first cached by THIS call, inbox and sent, newest first: `{id, folder, from, subject, sentAt, read, bodyFetched}`, `read` being the pre-sync list state). It is capped at `NEW_MESSAGES_CAP` (50) so a first sync of thousands of rows does not become the payload, with `newMessagesTotal` and `newMessagesTruncated` emitted before it and the array emitted LAST. `unreadInbox` keeps its pre-sync meaning: a new inbox message unread per the list stays listed even when `fetchUnreadBodies` then opened it (`bodyFetched: true`). Belt and braces: every inbox detail GET in the walk compares the detail's real recipient `viewedAt` with the request start (`stampedByFetch`, `STAMP_TOLERANCE_MS` = 2 s for second-truncated, differently-clocked view times; the naive value is read in `DISPLAY_TZ`, so a wrong zone shifts it). A stamp there, or any deliberate opening (`fetchUnreadBodies`, including the confirmed open), lands in `markedRead: [{id, subject, from, sentAt, viewedAt, reason: 'fetchUnreadBodies' | 'unexpected'}]`. When it is non-empty the response leads with a `warning` and a `MARKED READ` note line; when empty `markedRead` and `warning` are OMITTED and `markedReadCount: 0` is always present. `refreshReadReporting` recomputes all of that after the confirmed open, so one payload carries one count.
- **Read state is derived, never trusted from the frozen list flags.** The list-endpoint `read` / `showNeverViewed` flags are captured once, when a message is first scraped, and go stale the moment it's read afterward — most often when a body fetch (`ofw_get_message`) marks an inbox message read on OFW, populating `fetchedBodyAt` and the recipient's `viewedAt` but leaving `read: false` behind. `deriveRead` / `withReadState` (`tools/_shared.ts`) recompute an authoritative `read` at read time from the record's own signals and force the returned `listData.read` / `showNeverViewed` to agree, so a single response can't contradict itself. The derivation is **monotonic** (every signal only turns read ON), so a resync that re-scrapes the stale flags can never flip a read message back to unread. It is folder-aware: for INBOX any recipient's `viewedAt` counts (co-parent threads are 1:1, so the sole inbox recipient is the account holder), `fetchedBodyAt` counts as read, and so does the list's `read === true` (never `showNeverViewed`, see above); for SENT "read" means a *recipient* viewed it (via their `viewedAt`) — our own body fetch, always set for sent, never counts. It deliberately does not match the account holder's own `userId`: no non-mutating endpoint exposes it (`/pub/v2/profiles` has no numeric id; `useraccountstatus` updates last-seen as a side effect), and rows cached before the `user.userId` parse fix hold `userId: 0`, so an id match would silently fail on historical data. See the `deriveRead` docstring before reintroducing one. `ofw_list_messages` and `ofw_get_message` surface the reconciled `read`.
- **Calendar event writes live at `/pub/v3/events`** (verified live 2026-07-10; the old guessed `/pub/v1/calendar/events` path 404s). POST creates (201 + full event object), `GET|PUT|DELETE /pub/v3/events/{eventRecurrenceId}` — the URL id is `eventRecurrenceId` (what listings expose as `id`), NOT the response's `eventId`. Payload is form-shaped: `startDate`/`endDate` as `YYYY-MM-DD` plus `startTime`/`endTime` as 24h `HH:mm` (all-day events still send `01:00`/`02:00` placeholders like the web form); privacy is `publicFlag` (true = shared); `reminderMinutes` and parent ids are strings; parent ids must be OMITTED when unset — sending the web form's `"0"` placeholder draws `409 {"validationErrors":[{"field":"...","text":"Must be a parent"}]}`. PUT is full-payload (no partial update) — `ofw_update_event` GETs the detail, merges changes, PUTs, then re-GETs as authoritative state. Exception: `children` behaves patch-like (verified live 2026-07-13) — omitting it from a PUT PRESERVES existing child tags, while an explicit `children: []` CLEARS them (POST also accepts `[]`); `buildEventPayload` therefore sends `children` whenever it's defined, including empty. DELETE takes `?includeFuture=<bool>` for repeating events.
- `ofw-version: 1.0.0` header is required on all API requests — this is the OFW protocol version, not our package version
- Auth: `GET /ofw/login.form` to capture SESSION cookie, then `POST /ofw/login` (form-urlencoded) returns `{ auth: "<bearer>" }`. Tokens cached for 6h; 401 triggers one re-auth+replay, 429 waits 2s and replays once

## Testing

```bash
npm test           # tsc typecheck + vitest run — a green suite is not a
                   #   green typecheck on its own (vitest transpiles with
                   #   esbuild and never invokes tsc)
```

`vitest.config.ts` enforces 100% line/branch/function/statement coverage on `src/**` (excluding `src/index.ts`, the stdio entry point). Failing coverage fails CI. No real API calls — `OFWClient.request` is mocked via `vi.spyOn`.

## Publishing constraints

The MCP Registry's [server.schema.json](https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json) caps `server.json`'s `description` at **100 characters**. Values over that fail `mcp-publisher publish` with HTTP 422 (`validation failed: expected length <= 100, location: body.description`). The other description fields (`manifest.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`) have no published length constraint and can stay longer.

Sanity-check before committing a description change:

```bash
jq -r '.description | length' server.json
```

**Both skills publish, and the directory name is the slug.** This repo ships TWO skills (`skills/ofw` + `skills/ofw-fpx`) and no root `SKILL.md`, so `release-please.yml` passes no `skill-path` and `mcp-publish` packages both — each under its directory name, as `ofw` and `ofw-fpx`. The resolution rules are fleet-wide; `chrischall/workflows`' `docs/fleet-conventions.md` is their canonical statement and they are not restated here. What matters locally: **renaming a skill directory renames its published slug** and strands the old ClawHub listing. The `ofw-mcp` slug is already such an orphan — it is what the old `skill-path: skills/ofw/SKILL.md` pin published under, before the pin was dropped to let `ofw-fpx` ship.

This bit once: v2.6.0/2.6.1/2.6.2 were all tagged and had GitHub Releases created, but their publish jobs failed, so **npm sat at 2.5.0 while three releases looked done**. The release-please job and the publish job are separate — a green tag does not mean a green publish. After any release, confirm with `npm view ofw-mcp version`.

## Versioning

Driven by **release-please** (`googleapis/release-please-action@v4`). Authoritative state lives in `.release-please-manifest.json`; release-please bumps every file registered in `release-please-config.json`'s `extra-files`:

- `package.json` / `package-lock.json` — handled by `release-type: node`
- `src/version.ts` — the `VERSION` literal on the line marked `// x-release-please-version` (imported by `index.ts` and `auth.ts`; never import `package.json` from `src/`, which inlines the whole manifest into `dist/bundle.js`)
- `manifest.json` — `$.version`
- `server.json` — `$.version` and `$.packages[*].version`
- `.claude-plugin/plugin.json` — `$.version`
- `.claude-plugin/marketplace.json` — `$.plugins[*].version` and `$.metadata.version`

If you add a new file with a `version` field, register it in `release-please-config.json`. Otherwise it silently drifts — release-please trusts its own bump logic, and there's no in-workflow guard.

### Important

Do NOT manually bump versions or create tags. Conventional-commit PR titles tell release-please what to do: `fix:` → patch, `feat:` → minor, `feat!:` / `BREAKING CHANGE` → major. `chore:`, `docs:`, `ci:`, `test:`, `build:`, `refactor:` don't trigger a release on their own.

### Release workflow

Main is always at the latest released version (not "one ahead" — that was the old `tag-and-bump` model). The whole loop lives in `.github/workflows/release-please.yml`:

1. **release-please-action runs** on every push to main. When it sees commits since the last release that warrant a bump, it opens (or updates) a release PR titled `chore: release v<NEXT>`, bumps every file in `extra-files`, and writes the new entry into `CHANGELOG.md`.
2. **The release PR sits open as the owner's review gate** — the proposed CHANGELOG is reviewed there. Shipping it is the owner's call (fleet policy below); agents don't merge or label it. CI gates the merge either way.
3. When the release PR merges, **release-please-action runs again** on the new push, creates the `v<NEXT>` tag, and creates a GitHub Release with the CHANGELOG section as the body. Its `release_created` output flips to `true`.
4. **The `publish` job** in the same workflow runs (gated on `needs.release-please.outputs.release_created == 'true'`): checks out the tag, builds and packages the `.mcpb` bundle and `.skill` archive, publishes to npm (provenance, idempotent), the MCP Registry (OIDC), and ClawHub (gated on `secrets.CLAWHUB_TOKEN`), then attaches the `.mcpb` and `.skill` to the existing release via `gh release upload --clobber`.

To skip a release temporarily, close release-please's PR — it'll re-open with more content the next time something warrants a bump. To force a release for content release-please thinks doesn't warrant one, see release-please's `release-as` / `--release-as` options.

Recovery from a flaky publish step: re-run the failed `release-please.yml` workflow run from the GitHub Actions UI. The publish job's npm step is idempotent (skips if already published); MCP Registry publish is idempotent in practice; `gh release upload --clobber` overwrites any prior uploads.

The branch-and-PR shape is still required because `main` is protected by **two** rulesets: *Block force-push and deletion on main* and *main protection (PR + ci)* — the latter requires every change to go through a PR and `ci` to pass (strict mode: the branch must be up to date with `main`). No bypass actors; admins are not exempt. Inspect with `gh api /repos/chrischall/ofw-mcp/rulesets`.

<!-- pr-workflow:v3 -->
## Pull requests & release notes

Fleet policy — Conventional-Commit PR titles, labels, the auto-review /
auto-merge ladder, auto-review follow-up issues, PR timing, and release PRs —
lives in `~/.claude/CLAUDE.md`. Don't restate it here; the copies drifted.

Shared technical conventions (publishing, bundling, versioning guards,
write-verification, transport archetypes, testing traps) live in
[`chrischall/workflows`](https://github.com/chrischall/workflows):
`docs/fleet-conventions.md`, plus `README.md` for the CI pipeline contract.

Repo-specific: PR handling here is **source-aware**.

| PR author | `auto-review` | Auto-merge |
|---|---|---|
| You / same-repo collaborators | Yes | Yes on `pass` OR `warn` + green CI |
| External fork PRs | No — the workflow skips them (fork PRs can't see secrets). Comment `@claude review this` to trigger `claude.yml`. | No — merge manually after review |
| Dependabot / bots | No (skipped to keep noise down) | Yes, armed immediately; merges on green CI |

The fork gap is structural: the workflow uses `pull_request`, not
`pull_request_target`, because Anthropic's GitHub App OIDC backend rejects
`pull_request_target` ([claude-code-action#713](https://github.com/anthropics/claude-code-action/issues/713)).

## Plugin / Distribution

```
.claude-plugin/
  plugin.json       Claude Code plugin manifest (points at .mcp.json and skills/)
  marketplace.json  Marketplace catalog entry
.mcp.json           Claude Code MCP server config (npx -y ofw-mcp)
manifest.json       mcpb manifest (server.entry_point=dist/bundle.js, user_config for credentials)
server.json         MCP Registry manifest (npm package, env var schema)
skills/ofw/SKILL.md Claude Code skill describing when/how to use the tools
```

## Gotchas

- **ESM + NodeNext**: imports must use `.js` extensions even for `.ts` sources (e.g. `import { client } from './client.js'`)
- **Node ≥22.5 required**: `node:sqlite` is the cache backend. The startup `ExperimentalWarning` for SQLite is suppressed by a `process.emit` shim at the top of `src/index.ts`
- **stdio transport**: stdout is reserved for JSON-RPC. All logging goes to **stderr** (`console.error`). `dotenv` is loaded inside a try/catch and the entry point shim filters warnings
- **Cache refresh from GET**: `ofw_send_message` and `ofw_save_draft` GET `/pub/v3/messages/{id}` after the POST returns and populate the cache from the detail response — OFW's POST response is minimal (typically `{entityId: X}`). `ofw_delete_draft` updates the cache directly after the OFW DELETE succeeds (no GET needed)
- **`ofw_save_draft` with `messageId` is create-then-delete, not update-in-place**: OFW's POST `/pub/v3/messages` with `messageId` in the payload silently no-ops while echoing the body in the immediate GET. The tool sidesteps the broken endpoint by always POSTing without `messageId` (fresh draft) and DELETEing the old one. Response carries a `NOTE`; the new `id` is different from the input `messageId`
- **replyToId rewriting**: send/save_draft transparently re-target stale `replyToId`s to the latest sent reply in the chain (via `findLatestReplyTip`) and include a transparency note in the response
- **Attachment download paths**: in sandboxed MCP hosts (Claude Desktop) the model often can't read files written under `~/.cache`. Default download dir is `~/Downloads/ofw-mcp/`; set `OFW_INLINE_ATTACHMENTS=true` (or per-call `inline: true`) to return bytes as MCP content blocks instead
- **Attachment MIME is always normalized to a bare media type** (`src/tools/attachments.ts`: `normalizeMimeType` / `sniffImageMime` / `resolveDownloadMime`). OFW returns `image/png;charset=UTF-8` on binary attachments, and a host's image renderer rejects any `;`-parameter suffix (`Image format 'image/png;charset=UTF-8' is not currently supported`). `ofw_download_attachment` resolves the type in priority order — magic-number sniff (PNG/JPEG/GIF/WEBP; bytes never lie) → parameter-stripped `Content-Type` header → filename extension — so no returned `mimeType` ever carries a parameter.
- **A successful fetch always produces readable content — the delivery ladder** (`src/tools/delivery.ts`, `src/extract/`). Rendering is a DISPLAY concern; content is a DATA concern, and the first must never decide the second. Inline delivery returns the first rung that works: (1) host-renderable image → `ImageContent`; (2) extractable file → its TEXT (`extracted`, see below); (3) anything else → an `EmbeddedResource` blob of the raw bytes. `deliveredVia` names the rung; when it falls to (3), `deliveryAttempts` says why by name. The bug this closes: a host renders four image types and rejects every other embedded resource outright (`Resources of type 'application/vnd.…spreadsheetml.sheet' are not currently supported`), so a 10 KB custody-schedule .xlsx was fetched successfully and was unreadable by any route — rung (3) had existed all along and was never the problem.
  - **Extraction is dependency-free and runtime-portable** (`src/extract/`): a ZIP reader over `DecompressionStream` (NOT `node:zlib`, so the extractors stay runtime-portable), a scanning XML reader, then per-format extractors — `.xlsx/.xlsm` (per-sheet CSV, shared strings, cached formula values, ISO dates from serials + styles), `.csv/.tsv`, `.docx` (headings/lists/tables), `.pptx` (per-slide text + speaker notes via the slide's rels, NOT by matching file numbers), `.pdf` (text layer from content-stream operators), and text formats.
  - **Decompression is capped on the bytes that ARRIVE, not on the size the file declares** (`src/extract/inflate.ts`, 32 MiB). Attachments are co-parent-supplied, and both container formats let the file describe itself: a ZIP central directory can claim 1 KB in front of a member that expands to a gigabyte, and a PDF stream dictionary declares no inflated length at all. The declared size is still pre-checked — it rejects an HONEST oversized member without inflating anything — but it is an optimization, and a comment claiming it was the guarantee was the actual defect (#186). `DecompressionLimitError` is distinct from a decode failure on purpose: `pdf.ts` swallows a corrupt stream (that page just has no text) and RETHROWS a cap breach, because quietly returning a document with pages missing is the worse answer for a hostile file.
  - **A `<tag …/>` must not swallow its sibling.** `elements()`' attribute run is LAZY and stops short of the closing `/`. A greedy `[^>]*` eats that slash, the `>` arm then matches, and the scan runs on to the NEXT element's closing tag — merging two siblings into one. Every `<xf/>` style index in a real workbook shifted by one, and a General-formatted `2026` printed as `1905-07-18`. Fixture tests missed it (a self-closing tag with NO attributes backtracks correctly); the real attachment caught it.
  - **A truncated extraction always says so.** `maxChars` (default 50k) clips on a row/line boundary, sets `truncated`, and lists whatever was dropped whole in `extracted.omitted`; `parts` (`"1-3,5"`, or a sheet name — a bare number matches EITHER a position or a name, because spreadsheet tabs are routinely named for a year) filters BEFORE a part is decompressed, so a ranged request over a large file is cheap. Silence about a partial custody schedule reads as the whole schedule.
  - Extraction and raw bytes are mutually exclusive by design: when content is extracted the blob is NOT also attached (it is the payload the host rejects, at double the response size). `extract:false` gets the bytes back; in disk mode `extract:true` returns the saved path AND the content.
  - **Inline bytes are capped at 10 MiB raw** (`MAX_INLINE_BYTES` in `src/tools/delivery.ts`) — rungs (1) and (3) only; extracted text is bounded by `maxChars` instead, so an over-cap document still extracts. Over the cap the tool throws a tool error naming the size and what to do (omit `extract:false`; `inline:false` when disk exists; open it in OFW) rather than falling back to disk, because the hosted runtime the cap protects has no disk. Why 10 MiB: mcp-host caps one child result at 14 MiB of serialized JSON-RPC (`CHILD_RESULT_MAX_BYTES`, chrischall/mcp-host#952) and swaps anything larger for a generic "result too large" error; 10 MiB raw is ~13.3 MiB base64, so our own message fires first. Real traffic has peaked at ~3 MB.
- **Where there is no disk, inline is the ONLY channel** and must never dead-end. `AttachmentIO.supportsDisk` is `true` on `NodeAttachmentIO`; a filesystem-free implementation reports `false`. `ofw_download_attachment` computes `inline = requestedInline || !supportsDisk`: an explicit `inline:false` on a no-disk deployment is *forced* to inline (bytes still returned) rather than erroring on a disk write, and the response's meta block carries `forcedInline: true` so the override is honest rather than silently ignored. The old failure — reject disk AND fail inline (bad MIME) → attachment unreadable by any route — is now structurally impossible. A `saveTo` on a no-disk deployment therefore never costs the caller the content: it is forced inline and still walks the delivery ladder (subject to the 10 MiB inline cap above — the one case with no route to the bytes on a no-disk host, and it says so).
- **Uploads from a caller with no shared filesystem** (`src/tools/uploads.ts`). On mcp-host the caller is a claude.ai session elsewhere, so `path` cannot name anything this process can read. It is refused with an explanation (`hostedPathRefusal`) instead of the raw `lstat … ENOENT` it used to produce. The real path is the blob store: `uploadSlots` mints a signed PUT URL under `uploads/<uuid>/<base64url(filename)>`, the caller `curl`s the file there, and `blobKeys` reads it back through `BlobStore.consume` (mcp-utils ≥ 3.5). That deletes the object only after the My Files POST succeeds, keeps it when the POST fails, and reports a failed delete as `blobDeleted:false` rather than an error that would invite a duplicate upload. Only keys of that exact shape are accepted, so `blobKeys` cannot be aimed at a calendar export or another object in the store. `inline` base64 is the fallback for small files and clients with no shell: mcp-host caps a request at about 9.9 MiB of JSON, and a model has to emit the base64 as tool-call text. Base64 is decoded strictly (`Buffer.from` silently drops bad characters) and size-checked from the encoded length before allocating.
  - `ofw_send_message` binds each new file's SHA-256 into the confirm payload and uploads only after approval, so a preview never puts a file on OFW and a blob re-PUT between preview and approval refuses as `DRAFT_CHANGED`. `ofw_save_draft` uploads after the stale-draft guard, so a refused replace uploads nothing. A mid-batch upload failure saves or sends nothing and names the fileIds already uploaded.
  - **OFW drafts cannot hold attachments — they are HELD here until send** (`src/tools/held-attachments.ts`). Verified live 2026-11-06, four ways: a draft saved with PRIVATE or SHARED fileIds, with or without a recipient, by create-then-delete OR by the web app's own in-place update (`messageId` in the POST), always came back `files: []` (detail and list). The web app's compose screen agrees: its attachment list starts empty, is never loaded from a draft, and goes out with the final send. So `ofw_save_draft` keeps the draft's file ids in `meta` (`draft_held_files:<draftId>`), moves them to the new id on every replace (union of held + reported + `myFileIDs` + new uploads, minus `removeFileIDs`), and reports `attachments: {onDraft, held}` plus a NOTE counting "N on the draft, M held for send" — from what it re-fetched, never from what was requested (the old NOTE said "attachments (4)" beside a warning that all four were missing). `draftRevision(d, heldFiles)` hashes held ids only when there are some, so a draft with none hashes as before and outstanding tokens stay valid; the guard accepts a token with OR without the held files, because it protects server content and the held set is local bookkeeping. `ofw_delete_draft` and a confirmed send clear the set.
  - **Message attachments are attached as they are — PRIVATE included.** Verified live 2026-11-06: a send with four PRIVATE fileIds came back with all four on the sent record. (#420 briefly re-uploaded PRIVATE files as SHARED before sending, copying the web app, which uploads every compose attachment SHARED; that left an extra co-parent-visible copy in My Files per file and was removed.) `ofw_send_message` attaches the held files (or explicit `myFileIDs`) unchanged, uploads new `inlineAttachments`/`blobKeys` PRIVATE after approval, then compares the sent detail's `files` with what was posted and reports `attachments: {onMessage, verified, missing}`; a missing file is a loud WARNING, since a sent message cannot be edited.
  - **Lineage survives a replace made elsewhere** (`inferReplacedDraftLineage` in `sync.ts`). The `draftKey` chain and held files live in THIS cache, so a replace done by another session/deployment or the web app used to drop both (a draft came back `draftKey: null` with its attachments gone). When a drafts sync sees a cached draft vanish and exactly one new draft appear with the identical subject, body and reply target, the key and held files move to it and reads mark it `draftKeyInferred: true`. Two candidates, changed content, or a new draft that already has a lineage: left unlinked. A draft with no lineage returns `draftKey: null` plus `draftKeyReason` from `ofw_get_message`, never a bare null.
  - **A replace that names no `recipientIds` keeps the draft's own** (from the server copy the guard read), instead of posting `[]` and dropping them.
  - A SHARED upload is one file per call, so each gets its own confirmation. From inside `consume`, the preview is thrown as `GateHalt`, so the blob survives until the confirmed call.
  - On a hosted deployment `ofw_download_attachment` never writes to the runner's disk: `inline:false` (or `link:true`) PUTs the bytes to `attachments/<uuid>/…` and returns a signed GET link, and an inline image over the 10 MiB cap falls back to one.
- **AI-maintained**: README warns this codebase is built and maintained by Claude; `src/index.ts` prints the same notice to stderr on startup
