# fpx setup (shared reference)

This is the canonical setup text for every skill that drives `fpx`
(`@fetchproxy/cli`). It ships inside the npm package at
`@fetchproxy/cli/skill-reference/SETUP.md`. Copy it into your skill's
`references/` folder when you publish the skill, so the `.skill` stays
self-contained, and keep your `SKILL.md` to the service-specific parts: the
profile name, its `profile add` / `profile declare` lines and any exit-code
hints that only apply to that service. Don't edit the copy by hand. Take a
fresh copy from the CLI version you depend on.

## 1. Install the CLI

```sh
npm install -g @fetchproxy/cli    # provides `fpx`
```

Or run it without installing: `npx @fetchproxy/cli <verb> …`.

## 2. Install the browser extension: ContextMint Bridge

`fpx` runs every request through your own signed-in browser tab. The browser
half is the **ContextMint Bridge** extension. "fetchproxy" is the name of the
protocol and the npm packages. You won't find it in a store under that name.

- **Chrome:** the extension is **ContextMint Bridge**. Its Chrome Web Store
  listing isn't public yet. Until it is, install a build from
  <https://github.com/nullnet-app/contextmint-bridge/releases> (the bridge
  repo's README has the sideload steps).
- **Safari (macOS):** the **ContextMint Bridge** app, which will ship through
  the App Store. Until that listing is public, use the same releases page.
  Open the app once, then turn the extension on in Safari's Extensions
  settings and allow it on the sites the skill uses. The app tells you where
  that setting is and whether Safari has it on.

**Reload the extension after you update it.** Chrome keeps running the old
bundle until you click Reload on `chrome://extensions`. If the bundle speaks
an older protocol than `fpx`, every call fails with
`protocol version mismatch`, and retrying won't fix it.

**Safari can't serve everything.** Safari has no `chrome.downloads`, so
`fpx download` doesn't work there. Run that verb with Chrome.

## 3. Create the profile, declare its scope, then pair

A profile names one service: the domains it covers and what it may read.
Each profile connects as its own identity, `fpx-<profile>`, with keys in
`~/.fetchproxy/identity/fpx-<profile>.json`. To the extension, every profile
looks like a separate MCP.

```sh
fpx profile add <profile> --domain <apex>              # once
fpx profile declare <profile> --cookie <k> …           # only if the skill reads storage, headers, etc.
fpx pair -p <profile> [--subdomain www]                # prints an 8-digit pair code
```

**Declare before you pair.** The extension's trust covers the identity *and*
the declared scope. Any later `profile declare` that changes the scope sends
you through pairing again (it shows a scope diff).

**Pairing.** The first command under a profile that actually reaches the
bridge (`pair`, or any fetch/read verb; `health`, `trust` and `profile`
don't) prints a pair code to stderr:

```
fetchproxy pair code: 4829-1374 — approve in the ContextMint Bridge extension popup
```

The code has **8 digits**, shown as `XXXX-XXXX`, and it changes on every
attempt. Open the ContextMint Bridge popup, check that the code there matches,
and click Approve. Approve only a code you just caused yourself. If a request
appears in the popup that you didn't start, deny it.

The command waits for your approval. If it gives up first, it exits `2` with
`Approve pair code XXXX-XXXX in the ContextMint Bridge extension popup and
retry`. Approve that code and run the command again.

`fpx pair` checks the connection end to end. It sends `HEAD /` through a tab
on the domain, and **any** HTTP status means you're paired. If you see
`no tab open on <apex>` and your signed-in tab is on `www.<apex>`, run it again
with `--subdomain www`.

After you approve, every verb on that profile reuses the trust record. Later
calls don't prompt again.

## 4. Exit codes

stdout carries data only. Pair codes, status lines and errors go to stderr.

| Code | Name | Meaning |
|---|---|---|
| `0` | `OK` | Success. |
| `1` | `USAGE` | Usage error: a bad flag, an unknown verb or profile, a scope the profile hasn't declared, or a malformed body. Fix the command. Retrying won't help. |
| `2` | `BRIDGE` | The bridge couldn't deliver an answer: the browser or extension isn't connected, pairing is still pending, no tab matches, there's a protocol version mismatch, or another bridge-level failure. stderr names the cause. For `capture` / `capture-redirect`, `2` usually just means the page made no matching request before the window closed. |
| `3` | `BOTWALL` | A bot-wall page came back (Akamai, Cloudflare-style interstitial). Open the URL in the browser, pass the check, then retry. |
| `4` | `HTTP` | The site answered with a non-2xx status. stderr shows `HTTP <status> <url>`. |

Only the fetch verbs (`get`, `post-json`, `request`) return `3` and `4`.
The other verbs exit `0`, `1` or `2`. For `read`, `dom`, `session` and
`capture`, `0` means the bridge round trip worked, whatever status the site
returned. For `graphql` and `download`, the extension decides whether a
non-2xx answer comes back as a result (`0`) or as an error (`2`), so check
the output as well as the exit code.

## 5. What `fpx health` can and cannot tell you

`fpx health -p <profile>` **never connects to the bridge.** It loads the
profile's identity and prints a snapshot of its own new, unconnected
process. It sends no request, shows no pair code and doesn't elect a role.
So the output always shows `role: null`, `session.state: "not_listening"`,
`extensionConnected: false` and empty counters, even when a bridge and the
extension are up and working.

- **It can show:** the configured port and host (`37149` on `127.0.0.1`
  unless `FETCHPROXY_WS_PORT` / `FETCHPROXY_WS_HOST` change them), the
  `fpx` (`@fetchproxy/cli`) version as `serverVersion` (the label `fpx`
  sends to the extension, not the version of the `@fetchproxy/server`
  package it runs on), and the timeouts in effect (`fetchTimeoutMs` is the
  fetch verbs' limit: 30000 unless `--timeout <seconds>` or `FPX_TIMEOUT_MS`
  changes it, `0` for none). In other words, it shows that `fpx` runs and that the
  profile exists.
- **It cannot show:** whether the extension is connected, whether this
  profile is paired, whether a tab is open, or anything about another
  process's bridge. Another MCP or a separate `fpx` run may hold the port,
  and that bridge's role, session and failure counters live only in that
  process.

**When a call fails, do this instead:**

1. Run `fpx pair -p <profile>`. It makes a real round trip, and its exit
   code and stderr say which part is missing.
2. Check who holds the bridge port:
   `lsof -nP -iTCP:37149 -sTCP:LISTEN`. Nothing listening is normal between
   calls, because `fpx` opens the port only for the length of one command.
   A long-lived process that is listening is an MCP acting as the host, and
   `fpx` dials into it as a peer. That MCP's own healthcheck tool shows the
   real bridge state.

## 6. Reinstalled the extension? Clear the pin

Each identity pins the extension it first paired with. A reinstalled
extension has a new identity, so the old pin refuses it. To see and drop
pins:

```sh
fpx trust list
fpx trust clear fpx-<profile>     # one profile
fpx trust clear --all             # everything (what a reinstall needs)
```

The next connection pairs again from scratch. Removing a profile
(`fpx profile remove <profile>`) cleans up only the CLI side. You still
need to revoke `fpx-<profile>` in the ContextMint Bridge popup.
