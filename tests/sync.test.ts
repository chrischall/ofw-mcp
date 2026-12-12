import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OFWClient } from '../src/client.js';
import { OFWCache } from '../src/cache/node.js';
import type {
  CacheStore, MessageRow, DraftRow, SyncState, ListMessagesOptions, AttachmentRow,
} from '../src/cache/store.js';
import {
  resolveFolderIds, syncMessageFolder, syncDrafts, syncAll, makeBudget, getDraftsCacheStatus,
  stampedByFetch, STAMP_TOLERANCE_MS, NEW_MESSAGES_CAP, unreadInboxNote, markedReadNote, markedReadWarning,
} from '../src/sync.js';
import type { MarkedReadHint } from '../src/sync.js';
import { nowNaiveWallClock } from '../src/timestamps.js';

// The sync functions now take an injected async CacheStore. Tests back it with
// an in-memory `:memory:` OFWCache passed as `store`, and seed/assert through
// the synchronous core (`cache.core`) so the test bodies stay synchronous.
let cache: OFWCache;
const store = (): CacheStore => cache;

const getMeta = (key: string): string | null => cache.core.getMeta(key);
const getMessage = (id: number): MessageRow | null => cache.core.getMessage(id);
const listMessages = (opts: ListMessagesOptions): MessageRow[] => cache.core.listMessages(opts);
const getSyncState = (folder: 'inbox' | 'sent' | 'drafts'): SyncState | null => cache.core.getSyncState(folder);
const newestOf = (folder: 'inbox' | 'sent' | 'drafts'): number | null => cache.core.getSyncState(folder)?.newestId ?? null;
const upsertMessage = (row: MessageRow): void => cache.core.upsertMessage(row);
const getDraft = (id: number): DraftRow | null => cache.core.getDraft(id);
const listDraftIds = (): number[] => cache.core.listDraftIds();
const upsertDraft = (row: DraftRow): void => cache.core.upsertDraft(row);
const listAttachmentsForMessage = (messageId: number): AttachmentRow[] => cache.core.listAttachmentsForMessage(messageId);

beforeEach(() => {
  cache = OFWCache.open(':memory:');
});

afterEach(() => {
  cache.close();
  vi.restoreAllMocks();
});

describe('resolveFolderIds', () => {
  it('queries OFW once and returns inbox/sent/drafts IDs', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({
      systemFolders: [
        { id: '111', folderType: 'INBOX', name: 'Inbox' },
        { id: '222', folderType: 'SENT_MESSAGES', name: 'Sent' },
        { id: '333', folderType: 'DRAFTS', name: 'Drafts' },
        { id: '444', folderType: 'ARCHIVE', name: 'Archive' },
      ],
      userFolders: [],
    });

    const ids = await resolveFolderIds(client, store());

    expect(ids).toEqual({ inbox: '111', sent: '222', drafts: '333' });
    expect(spy).toHaveBeenCalledWith('GET', '/pub/v1/messageFolders?includeFolderCounts=true');
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('accepts the NUMERIC ids OFW actually sends, returns them as strings, and warns about nothing', async () => {
    // Live shape (verified 2026-11-19): ids are numbers. The schema used to
    // demand strings, so every sync logged an "unexpected shape" warning and
    // handed back numbers typed as strings — which then never matched the
    // String(detail.folder.id) comparisons in lifecycle.ts.
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      systemFolders: [
        { id: 111, folderType: 'INBOX', name: 'Inbox' },
        { id: 222, folderType: 'SENT_MESSAGES', name: 'Sent' },
        { id: 333, folderType: 'DRAFTS', name: 'Drafts' },
      ],
      userFolders: [],
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});

    const ids = await resolveFolderIds(client, store());

    expect(ids).toEqual({ inbox: '111', sent: '222', drafts: '333' });
    expect(err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('WARNING'))).toEqual([]);
  });

  it('persists the drafts folder id into meta', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      systemFolders: [
        { id: '111', folderType: 'INBOX', name: 'Inbox' },
        { id: '222', folderType: 'SENT_MESSAGES', name: 'Sent' },
        { id: '333', folderType: 'DRAFTS', name: 'Drafts' },
      ],
    });

    await resolveFolderIds(client, store());
    expect(getMeta('drafts_folder_id')).toBe('333');
    expect(getMeta('sent_folder_id')).toBe('222');
  });

  it('throws if a required system folder is missing', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      systemFolders: [{ id: '111', folderType: 'INBOX', name: 'Inbox' }],
    });

    await expect(resolveFolderIds(client, store())).rejects.toThrow(/SENT_MESSAGES|DRAFTS/);
  });
});

// `read` mirrors the inbox list's own flag (the ONLY inbox read evidence —
// see scrapeSaysRead); it defaults to !unread, and `read: null` omits it.
// `showNeverViewed` defaults to `unread`, the sent-side meaning, and can be
// overridden to reproduce the live inbox shape (read:false beside
// showNeverViewed:false on a message we have never opened).
function listResponse(items: Array<{
  id: number; subject?: string; from?: string; sentAt?: string; unread?: boolean;
  read?: boolean | null; showNeverViewed?: boolean;
}>): unknown {
  return {
    data: items.map((it) => ({
      id: it.id,
      subject: it.subject ?? `Subject ${it.id}`,
      from: { name: it.from ?? 'Alice' },
      date: { dateTime: it.sentAt ?? '2026-05-04T12:00:00Z' },
      showNeverViewed: it.showNeverViewed ?? it.unread ?? false,
      ...(it.read === null ? {} : { read: it.read ?? !(it.unread ?? false) }),
      recipients: [{ user: { id: 1, name: 'Bob' }, viewed: it.unread ? null : { dateTime: '2026-05-04T13:00:00Z' } }],
    })),
  };
}

// Seed an already-cached, already-viewed sent message — the shape a prior sync
// would have left behind. `viewedAt` is set so the sent view-status refresh has
// nothing to do and the row is skipped cleanly on a re-walk.
function seedCachedSent(id: number, sentAt = '2026-05-04T12:00:00Z'): void {
  upsertMessage({
    id, folder: 'sent', subject: `Subject ${id}`, fromUser: 'Me',
    sentAt,
    recipients: [{ userId: 1, name: 'Bob', viewedAt: '2026-05-04T13:00:00Z' }],
    body: `body-${id}`, fetchedBodyAt: '2026-05-04T12:01:00Z',
    replyToId: null, chainRootId: null, listData: {},
  });
}

describe('syncMessageFolder', () => {
  it('initial sync of sent folder fetches bodies eagerly', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1 }, { id: 2 }]))
      .mockResolvedValueOnce({ body: 'body-1' })
      .mockResolvedValueOnce({ body: 'body-2' })
      .mockResolvedValueOnce(listResponse([])); // page 2 empty

    const result = await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false }, store());

    expect(result.synced).toBe(2);
    expect(getMessage(1)?.body).toBe('body-1');
    expect(getMessage(2)?.body).toBe('body-2');
    // Loose-match on the query string — exact order/format isn't a contract
    // we want to lock down in tests; only the meaningful params are.
    expect(spy).toHaveBeenCalledWith('GET', expect.stringMatching(/^\/pub\/v3\/messages\?.*folders=222.*page=1.*size=50/));
  });

  it('initial sync of inbox fetches bodies for read but not unread', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([
        { id: 1, unread: false },
        { id: 2, unread: true },
      ]))
      .mockResolvedValueOnce({ body: 'body-1' })
      .mockResolvedValueOnce(listResponse([])); // page 2 empty

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false }, store());

    expect(result.synced).toBe(2);
    expect(result.unread).toEqual([
      { id: 2, subject: 'Subject 2', from: 'Alice', sentAt: '2026-05-04T12:00:00Z', bodyFetched: false },
    ]);
    expect(getMessage(1)?.body).toBe('body-1');
    expect(getMessage(2)?.body).toBeNull();
    const detailCalls = spy.mock.calls.filter((c) => /\/pub\/v3\/messages\/[0-9]+$/.test(c[1] as string));
    expect(detailCalls).toHaveLength(1);
    expect(detailCalls[0][1]).toBe('/pub/v3/messages/1');
  });

  it('fetchUnreadBodies=true also fetches unread bodies', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1, unread: true }, { id: 2, unread: true }]))
      .mockResolvedValueOnce({ body: 'body-1' })
      .mockResolvedValueOnce({ body: 'body-2' })
      .mockResolvedValueOnce(listResponse([]));

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: true }, store());

    // Still listed — unread is the state BEFORE this sync — but marked opened,
    // and every opening is reported in markedRead.
    expect(result.unread.map((u) => [u.id, u.bodyFetched])).toEqual([[1, true], [2, true]]);
    expect(result.markedRead.map((m) => [m.id, m.reason])).toEqual([[1, 'fetchUnreadBodies'], [2, 'fetchUnreadBodies']]);
    expect(getMessage(1)?.body).toBe('body-1');
    expect(getMessage(2)?.body).toBe('body-2');
  });

  it('incremental sync stops on first page with zero new ids', async () => {
    // Cache has the most-recent N items already.
    upsertMessage({
      id: 5, folder: 'inbox', subject: 'old5', fromUser: 'A', sentAt: '2026-05-05T00:00:00Z',
      recipients: [], body: 'b5', fetchedBodyAt: '2026-05-05T00:00:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 4, folder: 'inbox', subject: 'old4', fromUser: 'A', sentAt: '2026-05-04T00:00:00Z',
      recipients: [], body: 'b4', fetchedBodyAt: '2026-05-04T00:00:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      // page 1: one new + one cached
      .mockResolvedValueOnce(listResponse([{ id: 6, unread: false, sentAt: '2026-05-06T00:00:00Z' }, { id: 5, unread: false }]))
      .mockResolvedValueOnce({ body: 'body-6' })
      // page 2: only the other cached item — zero new → stop
      .mockResolvedValueOnce(listResponse([{ id: 4, unread: false }]));

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false }, store());

    expect(result.synced).toBe(1);
    expect(getMessage(6)?.body).toBe('body-6');
    const detailCalls = spy.mock.calls.filter((c) => /\/pub\/v3\/messages\/[0-9]+$/.test(c[1] as string));
    expect(detailCalls.map((c) => c[1])).toEqual(['/pub/v3/messages/6']);
    // Walked exactly two list pages: stopped on page 2 because it had no new items.
    const listCalls = spy.mock.calls.filter((c) => /\/pub\/v3\/messages\?/.test(c[1] as string));
    expect(listCalls).toHaveLength(2);
  });

  it('walks past pages with cached items mixed in (gap recovery)', async () => {
    // Simulates an ad-hoc cached old item creating a "gap" between recent
    // history and that one cached item. The sync should walk past it and
    // continue until a page has no new items.
    upsertMessage({
      id: 50, folder: 'inbox', subject: 'old', fromUser: 'A', sentAt: '2026-03-01T00:00:00Z',
      recipients: [], body: 'cached', fetchedBodyAt: null,
      replyToId: null, chainRootId: null, listData: {},
    });

    const client = new OFWClient();
    vi.spyOn(client, 'request')
      // page 1: new + the cached old item interleaved
      .mockResolvedValueOnce(listResponse([{ id: 100, unread: false }, { id: 50, unread: false }]))
      .mockResolvedValueOnce({ body: 'body-100' })
      // page 2: another new item below — would be MISSED by old early-stop logic
      .mockResolvedValueOnce(listResponse([{ id: 49, unread: false }]))
      .mockResolvedValueOnce({ body: 'body-49' })
      // page 3: empty
      .mockResolvedValueOnce(listResponse([]));

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false }, store());

    expect(result.synced).toBe(2);
    expect(getMessage(100)?.body).toBe('body-100');
    expect(getMessage(49)?.body).toBe('body-49');
  });

  it('deep:true walks every page even when no new items appear', async () => {
    upsertMessage({
      id: 1, folder: 'inbox', subject: 'cached', fromUser: 'A', sentAt: '2026-05-01T00:00:00Z',
      recipients: [], body: 'b', fetchedBodyAt: null,
      replyToId: null, chainRootId: null, listData: {},
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1, unread: false }]))
      .mockResolvedValueOnce(listResponse([{ id: 2, unread: false, sentAt: '2026-04-30T00:00:00Z' }]))
      .mockResolvedValueOnce({ body: 'body-2' })
      .mockResolvedValueOnce(listResponse([])); // empty

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false, deep: true }, store());

    expect(result.synced).toBe(1);
    expect(getMessage(2)?.body).toBe('body-2');
    // With deep:true, walked all the way to the empty page (3 list calls).
    const listCalls = spy.mock.calls.filter((c) => /\/pub\/v3\/messages\?/.test(c[1] as string));
    expect(listCalls).toHaveLength(3);
  });

  it('walks forward when page 1 has all-new ids', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 3 }, { id: 2 }]))
      .mockResolvedValueOnce({ body: 'body-3' })
      .mockResolvedValueOnce({ body: 'body-2' })
      .mockResolvedValueOnce(listResponse([{ id: 1 }]))
      .mockResolvedValueOnce({ body: 'body-1' })
      .mockResolvedValueOnce(listResponse([])); // empty page 3

    const result = await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false }, store());

    expect(result.synced).toBe(3);
    expect(listMessages({ folder: 'sent', page: 1, size: 50 }).map((m) => m.id)).toEqual([3, 2, 1]);
  });

  it('fetches attachment metadata for messages with files', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      // page 1: one message with files
      .mockResolvedValueOnce({
        data: [{
          id: 100, subject: 'with attachment',
          from: { name: 'Alice' }, date: { dateTime: '2026-05-13T12:00:00Z' },
          read: true, showNeverViewed: false, recipients: [],
        }],
      })
      // body fetch — includes files array
      .mockResolvedValueOnce({ body: 'see attached', files: [55] })
      // per-file metadata fetch
      .mockResolvedValueOnce({
        fileId: 55, fileName: 'doc.pdf', label: 'doc',
        fileType: 'application/pdf', fileSize: 1024,
      })
      // page 2: empty
      .mockResolvedValueOnce({ data: [] });

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false }, store());
    expect(result.synced).toBe(1);

    const atts = listAttachmentsForMessage(100);
    expect(atts).toHaveLength(1);
    expect(atts[0].fileId).toBe(55);
    expect(atts[0].fileName).toBe('doc.pdf');
    expect(atts[0].mimeType).toBe('application/pdf');
    expect(atts[0].sizeBytes).toBe(1024);
  });

  it('handles messages where OFW omits date.dateTime (regression)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        data: [{
          id: 99,
          subject: 'missing date',
          from: { name: 'Alice' },
          // NOTE: date is missing
          showNeverViewed: false,
          recipients: [],
        }],
      })
      .mockResolvedValueOnce({ body: 'body-99' })
      .mockResolvedValueOnce(listResponse([]));

    const result = await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false }, store());
    expect(result.synced).toBe(1);
    expect(getMessage(99)?.sentAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('updates sync_state with newest id and timestamp', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 5 }, { id: 4 }]))
      .mockResolvedValueOnce({ body: 'body-5' })
      .mockResolvedValueOnce({ body: 'body-4' })
      .mockResolvedValueOnce(listResponse([]));

    await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false }, store());
    const state = getSyncState('sent');
    expect(state?.newestId).toBe(5);
    expect(state?.lastSyncAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

function draftListResponse(items: Array<{ id: number; subject?: string; modifiedAt?: string; replyToId?: number | null }>): unknown {
  return {
    data: items.map((it) => ({
      id: it.id,
      subject: it.subject ?? `Draft ${it.id}`,
      date: { dateTime: it.modifiedAt ?? '2026-05-04T12:00:00Z' },
      replyToId: it.replyToId ?? null,
      recipients: [],
    })),
  };
}

describe('syncDrafts', () => {
  it('inserts new drafts with bodies', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 1 }, { id: 2 }]))
      .mockResolvedValueOnce({ body: 'draft-1', subject: 'Draft 1', recipientIds: [] })
      .mockResolvedValueOnce({ body: 'draft-2', subject: 'Draft 2', recipientIds: [] });

    const result = await syncDrafts(client, '333', store());

    expect(result.synced).toBe(2);
    expect(getDraft(1)?.body).toBe('draft-1');
    expect(getDraft(2)?.body).toBe('draft-2');
  });

  it('deletes cached drafts no longer present in OFW', async () => {
    upsertDraft({
      id: 99, subject: 'Stale', body: 'gone',
      recipients: [], replyToId: null,
      modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });

    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 1 }]))
      .mockResolvedValueOnce({ body: 'draft-1', subject: 'Draft 1', recipientIds: [] });

    await syncDrafts(client, '333', store());

    expect(getDraft(99)).toBeNull();
    expect(listDraftIds()).toEqual([1]);
  });

  it('paginates past a full first page so later-page drafts are synced, not evicted', async () => {
    // A cached draft that OFW reports on page 2 — the old single-page sync
    // would have treated it as "not seen" and deleted it.
    upsertDraft({
      id: 51, subject: 'Page-2 draft', body: 'stale-body',
      recipients: [], replyToId: null,
      modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });

    const page1 = Array.from({ length: 50 }, (_, i) => ({ id: i + 1 }));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_method, path) => {
      const p = String(path);
      if (p.includes('page=1&')) return draftListResponse(page1);
      if (p.includes('page=2&')) return draftListResponse([{ id: 51 }]);
      // detail fetch for every draft id
      return { body: 'b', subject: 's', recipientIds: [] };
    });

    await syncDrafts(client, '333', store());

    expect(getDraft(51)).not.toBeNull();
    expect(listDraftIds()).toHaveLength(51);
    const listCalls = spy.mock.calls.filter((c) => String(c[1]).includes('folders='));
    expect(listCalls).toHaveLength(2); // page 1 (full) + page 2 (short → stop)
  });

  it('updates a changed draft (different modifiedAt)', async () => {
    upsertDraft({
      id: 1, subject: 'Old', body: 'old-body',
      recipients: [], replyToId: null,
      modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });

    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 1, subject: 'New', modifiedAt: '2026-05-04T00:00:00Z' }]))
      .mockResolvedValueOnce({ body: 'new-body', subject: 'New', recipientIds: [] });

    await syncDrafts(client, '333', store());

    const got = getDraft(1);
    expect(got?.subject).toBe('New');
    expect(got?.body).toBe('new-body');
    expect(got?.modifiedAt).toBe('2026-05-04T00:00:00Z');
  });

  it('handles drafts where OFW omits replyToId (regression for SQLite param-5 bind error)', async () => {
    // OFW occasionally returns drafts without a replyToId field at all.
    // upsertDraft must accept that (treat as null) — previously this raised
    // "Provided value cannot be bound to SQLite parameter 5".
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        data: [{
          id: 1,
          subject: 'Draft no replyToId',
          date: { dateTime: '2026-05-06T00:00:00Z' },
          // NOTE: no replyToId field
          recipients: [],
        }],
      })
      .mockResolvedValueOnce({ body: 'body', subject: 'Draft no replyToId', recipientIds: [] });

    const result = await syncDrafts(client, '333', store());
    expect(result.synced).toBe(1);
    expect(getDraft(1)?.replyToId).toBeNull();
  });

  it('stores the reply target from inReplyTo when the list item\'s replyToId is null', async () => {
    // OFW reports the threading echo inconsistently: list payloads have been
    // observed carrying inReplyTo (with showContext) while replyToId is null.
    // The cached row must derive the same value ofw_save_draft derives from
    // the detail echo, or the content revision drifts between a save and the
    // next sync — a self-inflicted STALE.
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        data: [{
          id: 1,
          subject: 'Threaded draft',
          date: { dateTime: '2026-07-29T00:00:00Z' },
          replyToId: null,
          inReplyTo: 538672434,
          showContext: true,
          recipients: [],
        }],
      })
      .mockResolvedValueOnce({ body: 'body', subject: 'Threaded draft', recipientIds: [] });

    await syncDrafts(client, '333', store());
    expect(getDraft(1)?.replyToId).toBe(538672434);
  });

  it('handles drafts where OFW omits the date field entirely', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        data: [{ id: 1, subject: 'no date', replyToId: null, recipients: [] }],
      })
      .mockResolvedValueOnce({ body: 'b', subject: 'no date', recipientIds: [] });

    const result = await syncDrafts(client, '333', store());
    expect(result.synced).toBe(1);
    expect(getDraft(1)?.modifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('always refetches detail even when the list modifiedAt is unchanged (OFW list date.dateTime does not reflect UI edits)', async () => {
    upsertDraft({
      id: 1, subject: 'Same', body: 'stale-body',
      recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T00:00:00Z', listData: {},
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 1, subject: 'Same', modifiedAt: '2026-05-04T00:00:00Z' }]))
      .mockResolvedValueOnce({ body: 'fresh-body', subject: 'Same', recipientIds: [] });

    const result = await syncDrafts(client, '333', store());

    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1]).toEqual(['GET', '/pub/v3/messages/1']);
    expect(getDraft(1)?.body).toBe('fresh-body');
    // synced counts as 1 because the body actually changed
    expect(result.synced).toBe(1);
  });

  it('does not count unchanged drafts toward synced even though it refetches them', async () => {
    upsertDraft({
      id: 1, subject: 'Same', body: 'same-body',
      recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T00:00:00Z', listData: {},
    });

    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 1, subject: 'Same', modifiedAt: '2026-05-04T00:00:00Z' }]))
      .mockResolvedValueOnce({ body: 'same-body', subject: 'Same', recipientIds: [] });

    const result = await syncDrafts(client, '333', store());
    expect(result.synced).toBe(0);
  });

  it('evicts a stale messages-table row when a draft with the same id is synced', async () => {
    // Bug 2 cleanup: an earlier ofw_get_message call may have cached this
    // draft id as a `folder: 'inbox'` row. Once the drafts table owns the
    // id (sync wrote it), the messages-table copy is stale and should
    // be evicted so the drafts-routing path in ofw_get_message wins
    // unambiguously.
    upsertMessage({
      id: 1, folder: 'inbox', subject: 'Stale (cached as message)', fromUser: '',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'STALE',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });

    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 1, subject: 'Fresh', modifiedAt: '2026-05-04T00:00:00Z' }]))
      .mockResolvedValueOnce({ body: 'fresh-body', subject: 'Fresh', recipientIds: [] });

    await syncDrafts(client, '333', store());

    expect(getMessage(1)).toBeNull();        // evicted
    expect(getDraft(1)?.body).toBe('fresh-body');
  });
});

function foldersResponse() {
  return {
    systemFolders: [
      { id: '111', folderType: 'INBOX', name: 'Inbox' },
      { id: '222', folderType: 'SENT_MESSAGES', name: 'Sent' },
      { id: '333', folderType: 'DRAFTS', name: 'Drafts' },
    ],
  };
}

describe('syncAll', () => {
  it('runs all three folders by default and aggregates counts', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      // resolveFolderIds
      .mockResolvedValueOnce(foldersResponse())
      // drafts run FIRST (they gate the destructive draft tools): 1 item + body
      .mockResolvedValueOnce(draftListResponse([{ id: 30 }]))
      .mockResolvedValueOnce({ body: 'draft-30', subject: 'Draft 30', recipientIds: [] })
      // inbox: page 1 with 1 read item, body, then empty
      .mockResolvedValueOnce(listResponse([{ id: 10, unread: false }]))
      .mockResolvedValueOnce({ body: 'inbox-10' })
      .mockResolvedValueOnce(listResponse([]))
      // sent: page 1 with 1 item, body, then empty
      .mockResolvedValueOnce(listResponse([{ id: 20 }]))
      .mockResolvedValueOnce({ body: 'sent-20' })
      .mockResolvedValueOnce(listResponse([]));

    const result = await syncAll(client, {}, store());

    expect(result.synced).toEqual({ inbox: 1, sent: 1, drafts: 1 });
    expect(result.newUnreadInbox).toEqual([]);
  });

  it('returns unreadInbox when fetchUnreadBodies is false (default)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(foldersResponse())
      .mockResolvedValueOnce(draftListResponse([]))
      .mockResolvedValueOnce(listResponse([{ id: 10, unread: true }]))
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(listResponse([]));

    const result = await syncAll(client, {}, store());

    expect(result.newUnreadInbox).toEqual([
      { id: 10, subject: 'Subject 10', from: 'Alice', sentAt: '2026-05-04T12:00:00Z', bodyFetched: false },
    ]);
    expect(result.note).toMatch(/unread inbox/);
  });

  it('silently skips a folder outside the known set (defensive no-op)', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValueOnce(foldersResponse());
    // The tool layer constrains folders via a zod enum; at this layer an
    // unknown folder matches none of the branches and is skipped.
    const result = await syncAll(client, { folders: ['bogus' as never] }, store());
    expect(result.synced).toEqual({});
    expect(spy).toHaveBeenCalledTimes(1); // only resolveFolderIds
  });

  it('threads deep:true through to the inbox and sent folder walks', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(foldersResponse())
      .mockResolvedValueOnce(draftListResponse([])) // drafts run first, empty
      // inbox: one read item, body, then empty (deep walks to the empty page)
      .mockResolvedValueOnce(listResponse([{ id: 10, unread: false }]))
      .mockResolvedValueOnce({ body: 'inbox-10' })
      .mockResolvedValueOnce(listResponse([]))
      // sent: one item, body, then empty
      .mockResolvedValueOnce(listResponse([{ id: 20 }]))
      .mockResolvedValueOnce({ body: 'sent-20' })
      .mockResolvedValueOnce(listResponse([]));

    const result = await syncAll(client, { deep: true }, store()); // sync.ts:290 opts.deep present

    expect(result.synced).toEqual({ inbox: 1, sent: 1, drafts: 0 });
  });

  it('respects an explicit folders subset', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(foldersResponse())
      .mockResolvedValueOnce(draftListResponse([]));

    const result = await syncAll(client, { folders: ['drafts'] }, store());

    expect(result.synced).toEqual({ drafts: 0 });
    const inboxCalls = spy.mock.calls.filter((c) => (c[1] as string).includes('folders=111'));
    const sentCalls = spy.mock.calls.filter((c) => (c[1] as string).includes('folders=222'));
    expect(inboxCalls).toHaveLength(0);
    expect(sentCalls).toHaveLength(0);
  });
});

describe('sync — missing-optional-field fallbacks', () => {
  it('syncMessageFolder fills defaults for bare items, empty body, and a bare attachment meta', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ data: [
        { id: 10, read: true, showNeverViewed: false, recipients: [] },                        // read, no subject/from/date
        { id: 11, showNeverViewed: true, date: { dateTime: '2026-05-04T12:00:00Z' }, recipients: [] }, // unread, no from
      ] })
      .mockResolvedValueOnce({ files: [777] })  // detail for 10: no body, has a file attachment
      .mockResolvedValueOnce({})                // /myfiles/777: bare meta → all ?? fallbacks
      .mockResolvedValueOnce({ data: [] });     // page 2 empty → break

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false }, store());
    expect(result.synced).toBe(2);
    expect(getMessage(10)?.subject).toBe('(no subject)');
    expect(getMessage(10)?.fromUser).toBe('');
    expect(getMessage(10)?.body).toBe('');
    expect(result.unread).toEqual([{ id: 11, subject: undefined, from: '', sentAt: '2026-05-04T12:00:00Z', bodyFetched: false }]);
    const atts = listAttachmentsForMessage(10);
    expect(atts[0]?.fileName).toBe('file-777');
  });

  it('resolveFolderIds throws when the response has no systemFolders array', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({} as never); // no systemFolders → `?? []`
    await expect(resolveFolderIds(client, store())).rejects.toThrow();
  });

  it('syncDrafts fills defaults for a bare draft (no date/subject/body)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ data: [{ id: 50, recipients: [] }] }) // no date/subject
      .mockResolvedValueOnce({}); // detail: no subject/body
    const result = await syncDrafts(client, '333', store());
    expect(result.synced).toBe(1);
    expect(getDraft(50)?.subject).toBe('(no subject)');
    expect(getDraft(50)?.body).toBe('');
  });
});

describe('sync — empty/missing data arrays', () => {
  it('syncMessageFolder treats a missing data array as an empty page', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({} as never); // no `data` → `?? []` → break
    expect((await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false }, store())).synced).toBe(0);
  });
  it('syncDrafts treats a missing data array as no drafts', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({} as never);
    expect((await syncDrafts(client, '333', store())).synced).toBe(0);
  });
});

describe('sync — response validation (issue #83)', () => {
  it('warns to stderr but completes the sync when a list item has a mistyped field', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ data: [{
        id: 90, subject: 'S', date: { dateTime: '2026-05-01T00:00:00Z' },
        showNeverViewed: 'nope', // mistyped: boolean expected
        read: true,
        recipients: [],
      }] })
      .mockResolvedValueOnce({ body: 'B' })     // detail
      .mockResolvedValueOnce({ data: [] });     // page 2 → break

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false }, store());
    expect(result.synced).toBe(1);              // sync still lands the message
    expect(getMessage(90)?.body).toBe('B');
    const warning = err.mock.calls.map((c) => c[0]).find((m) => typeof m === 'string' && m.includes('proceeding with the raw response'));
    expect(warning).toContain('GET /pub/v3/messages?folders={inbox}');
    expect(warning).toContain('showNeverViewed');
  });
});

describe('syncMessageFolder — view-status refresh (read receipts)', () => {
  it('re-fetches detail to capture the real viewed timestamp when a cached sent message flips to read', async () => {
    // First cached while unread — recipient has no real view time.
    upsertMessage({
      id: 5, folder: 'sent', subject: 'Subject 5', fromUser: 'Me',
      sentAt: '2026-05-04T12:00:00Z',
      recipients: [{ userId: 1, name: 'Bob', viewedAt: null }],
      body: 'body-5', fetchedBodyAt: '2026-05-04T12:01:00Z',
      replyToId: null, chainRootId: null, listData: { showNeverViewed: true },
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 5, unread: false }]))   // list now shows read
      .mockResolvedValueOnce({                                            // detail carries the REAL time
        recipients: [{ user: { id: 1, name: 'Bob' }, viewed: { dateTime: '2026-06-16T15:49:20' } }],
      });

    const result = await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false }, store());

    expect(getMessage(5)?.recipients[0].viewedAt).toBe('2026-06-16T15:49:20');
    expect(result.synced).toBe(1);
    expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/5');
  });
});

describe('syncMessageFolder — self-heals a stale epoch-placeholder row', () => {
  it('re-fetches detail when a cached sent row holds the 1970 placeholder (pre-fix data)', async () => {
    upsertMessage({
      id: 9, folder: 'sent', subject: 'Subject 9', fromUser: 'Me',
      sentAt: '2026-05-04T12:00:00Z',
      recipients: [{ userId: 1, name: 'Bob', viewedAt: '1970-01-01T00:00:00' }],
      body: 'body-9', fetchedBodyAt: '2026-05-04T12:01:00Z',
      replyToId: null, chainRootId: null, listData: { showNeverViewed: false },
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 9, unread: false }]))
      .mockResolvedValueOnce({
        recipients: [{ user: { id: 1, name: 'Bob' }, viewed: { dateTime: '2026-06-16T15:49:20' } }],
      });

    await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false }, store());

    expect(getMessage(9)?.recipients[0].viewedAt).toBe('2026-06-16T15:49:20');
  });
});

describe('makeBudget', () => {
  it('an infinite budget never exhausts; a finite one exhausts after N takes', () => {
    const inf = makeBudget(Number.POSITIVE_INFINITY);
    for (let i = 0; i < 1000; i++) expect(inf.take()).toBe(true);

    const two = makeBudget(2);
    expect(two.take()).toBe(true);
    expect(two.take()).toBe(true);
    expect(two.take()).toBe(false);
    expect(two.take()).toBe(false);
  });
});

describe('syncMessageFolder — bounded + resumable (budget)', () => {
  it('an explicit infinite budget is byte-for-byte the unbounded walk (done:true, resumePage null)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1 }, { id: 2 }]))
      .mockResolvedValueOnce({ body: 'body-1' })
      .mockResolvedValueOnce({ body: 'body-2' })
      .mockResolvedValueOnce(listResponse([]));

    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, budget: makeBudget(Number.POSITIVE_INFINITY) },
      store(),
    );

    expect(result.synced).toBe(2);
    expect(result.done).toBe(true);
    expect(getMessage(1)?.body).toBe('body-1');
    expect(getSyncState('sent')?.resumePage).toBeNull();
  });

  it('pauses at the top of a page when the budget is spent, saving resumePage; a later call resumes and completes', async () => {
    // First (bounded) call: budget funds list page 1 + both details, then runs
    // out before fetching page 2.
    const c1 = new OFWClient();
    vi.spyOn(c1, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1 }, { id: 2 }])) // page 1
      .mockResolvedValueOnce({ body: 'body-1' })
      .mockResolvedValueOnce({ body: 'body-2' });

    const r1 = await syncMessageFolder(
      c1, 'sent', '222',
      { fetchUnreadBodies: false, deep: true, budget: makeBudget(3) },
      store(),
    );

    expect(r1.done).toBe(false);
    expect(r1.synced).toBe(2);
    expect(getMessage(1)?.body).toBe('body-1');
    expect(getMessage(2)?.body).toBe('body-2');
    const paused = getSyncState('sent');
    expect(paused?.resumePage).toBe(2);
    expect(paused?.newestId).toBe(2);

    // Resume call (unbounded, deep). The forward pass re-checks page 1 (all
    // cached → one request, stops), THEN the backfill resumes at the saved
    // page 2. Path-based mock so request ORDER is free to change.
    const c2 = new OFWClient();
    const spy2 = vi.spyOn(c2, 'request').mockImplementation(async (_method, path) => {
      const p = String(path);
      if (/\/pub\/v3\/messages\?/.test(p)) {
        if (/[?&]page=1\b/.test(p)) return listResponse([{ id: 1 }, { id: 2 }]);
        if (/[?&]page=2\b/.test(p)) return listResponse([{ id: 3 }]);
        return listResponse([]); // page 3+ empty
      }
      if (/\/pub\/v3\/messages\/3$/.test(p)) return { body: 'body-3' };
      return {};
    });

    const r2 = await syncMessageFolder(
      c2, 'sent', '222',
      { fetchUnreadBodies: false, deep: true, budget: makeBudget(Number.POSITIVE_INFINITY) },
      store(),
    );

    expect(r2.done).toBe(true);
    expect(r2.synced).toBe(1);
    expect(getMessage(3)?.body).toBe('body-3');
    expect(getSyncState('sent')?.resumePage).toBeNull();
    // Page 1 is re-checked first (the forward pass), then the backfill picks up
    // the saved page 2 — the resume cursor is honoured, not restarted.
    const listPages = spy2.mock.calls
      .filter((c) => /\/pub\/v3\/messages\?/.test(c[1] as string))
      .map((c) => /[?&]page=([0-9]+)\b/.exec(c[1] as string)?.[1]);
    expect(listPages).toEqual(['1', '2', '3']);
  });

  it('writes nothing for an all-cached page, so a deep re-walk spends no cache RPC', async () => {
    // On the Worker every store call is a Durable-Object RPC, counted against
    // the same subrequest budget as an OFW fetch. A deep re-walk crosses page
    // after page of already-cached messages; an unconditional "empty array is a
    // no-op" write spends that budget to store nothing.
    seedCachedSent(1);
    seedCachedSent(2);
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1 }, { id: 2 }])) // page 1: all cached
      .mockResolvedValueOnce(listResponse([]));                    // page 2: empty
    const upsertSpy = vi.spyOn(cache, 'upsertMessages');

    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, deep: true, budget: makeBudget(Number.POSITIVE_INFINITY) },
      store(),
    );

    expect(result.done).toBe(true);
    expect(result.synced).toBe(0);
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('pauses MID-page and resumes the same page, skipping the rows it already cached', async () => {
    // Budget funds list page 1 + one detail, then runs out on the second item.
    const c1 = new OFWClient();
    vi.spyOn(c1, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1 }, { id: 2 }])) // page 1
      .mockResolvedValueOnce({ body: 'body-1' });

    const r1 = await syncMessageFolder(
      c1, 'sent', '222',
      { fetchUnreadBodies: false, deep: true, budget: makeBudget(2) },
      store(),
    );

    expect(r1.done).toBe(false);
    expect(r1.synced).toBe(1);
    expect(getMessage(1)?.body).toBe('body-1');
    expect(getMessage(2)).toBeNull();
    expect(getSyncState('sent')?.resumePage).toBe(1); // resume the SAME page

    // Resume (unbounded): re-fetches page 1; id 1 is cached so getMessages skips
    // it (no detail re-fetch), only id 2 gets a detail fetch.
    const c2 = new OFWClient();
    const spy2 = vi.spyOn(c2, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1 }, { id: 2 }])) // page 1 again
      .mockResolvedValueOnce({ body: 'body-2' })
      .mockResolvedValueOnce(listResponse([]));                    // page 2 empty

    const r2 = await syncMessageFolder(
      c2, 'sent', '222',
      { fetchUnreadBodies: false, deep: true, budget: makeBudget(Number.POSITIVE_INFINITY) },
      store(),
    );

    expect(r2.done).toBe(true);
    expect(getMessage(2)?.body).toBe('body-2');
    const detailCalls = spy2.mock.calls.filter((c) => /\/pub\/v3\/messages\/[0-9]+$/.test(c[1] as string));
    expect(detailCalls.map((c) => c[1])).toEqual(['/pub/v3/messages/2']); // id 1 NOT re-fetched
  });

  it('pauses when the budget is spent before a sent view-status refresh (no eviction, no wrong data)', async () => {
    // Cached sent message with no real view time — the list now says read, so a
    // refresh detail fetch is due, but the budget is exhausted first.
    upsertMessage({
      id: 5, folder: 'sent', subject: 'Subject 5', fromUser: 'Me',
      sentAt: '2026-05-04T12:00:00Z',
      recipients: [{ userId: 1, name: 'Bob', viewedAt: null }],
      body: 'body-5', fetchedBodyAt: '2026-05-04T12:01:00Z',
      replyToId: null, chainRootId: null, listData: { showNeverViewed: true },
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 5, unread: false }])); // only the list page is affordable

    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, budget: makeBudget(1) },
      store(),
    );

    expect(result.done).toBe(false);
    expect(result.synced).toBe(0);
    // The cached row is untouched (still viewedAt null) — no refresh happened.
    expect(getMessage(5)?.recipients[0].viewedAt).toBeNull();
    const detailCalls = spy.mock.calls.filter((c) => /\/pub\/v3\/messages\/[0-9]+$/.test(c[1] as string));
    expect(detailCalls).toHaveLength(0);
    expect(getSyncState('sent')?.resumePage).toBe(1);
  });

  it('fetches only the attachments the budget can afford, skipping the rest (file ids stay in listData)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ data: [{
        id: 100, subject: 'two files', from: { name: 'Alice' },
        date: { dateTime: '2026-05-13T12:00:00Z' }, read: true, showNeverViewed: false, recipients: [],
      }] })
      .mockResolvedValueOnce({ body: 'see attached', files: [55, 66] })
      .mockResolvedValueOnce({ fileId: 55, fileName: 'a.pdf', label: 'a', fileType: 'application/pdf', fileSize: 1 });

    // budget = 3: list page (1) + detail (1) + exactly ONE attachment (1); the
    // second file id can't be afforded, and page 2 is never fetched.
    const result = await syncMessageFolder(
      client, 'inbox', '111',
      { fetchUnreadBodies: false, deep: true, budget: makeBudget(3) },
      store(),
    );

    expect(result.done).toBe(false);
    const atts = listAttachmentsForMessage(100);
    expect(atts.map((a) => a.fileId)).toEqual([55]); // 66 skipped
  });

  it('skips attachment fetches entirely when the budget is spent by the body detail (zero affordable)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ data: [{
        id: 100, subject: 'a file', from: { name: 'Alice' },
        date: { dateTime: '2026-05-13T12:00:00Z' }, read: true, showNeverViewed: false, recipients: [],
      }] })
      .mockResolvedValueOnce({ body: 'see attached', files: [55] });

    // budget = 2: list page (1) + detail (1); nothing left for attachment meta.
    const result = await syncMessageFolder(
      client, 'inbox', '111',
      { fetchUnreadBodies: false, deep: true, budget: makeBudget(2) },
      store(),
    );

    expect(result.done).toBe(false);
    expect(getMessage(100)?.body).toBe('see attached');
    expect(listAttachmentsForMessage(100)).toHaveLength(0); // file id stays in listData
  });

  it('a bounded NON-deep sync resumes at the saved page instead of restarting at page 1 and falsely reporting done (regression)', async () => {
    // Repro of the hosted-connector bug: a bounded, non-deep backfill of a
    // sparse folder pauses after page 1, then on the NEXT call must resume at
    // page 2 to reach an older message. The pre-fix code gated resume on
    // `deep`, so a non-deep call restarted at page 1, saw it fully cached, and
    // broke with done:true — orphaning the gap message on page 2 forever.
    const c1 = new OFWClient();
    vi.spyOn(c1, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 100, unread: false }])) // page 1
      .mockResolvedValueOnce({ body: 'body-100' });

    // budget = 2: list page 1 + its one detail, then out — pauses before page 2.
    // NOTE: no `deep` flag — this is the plain incremental path.
    const r1 = await syncMessageFolder(
      c1, 'inbox', '111',
      { fetchUnreadBodies: false, budget: makeBudget(2) },
      store(),
    );

    expect(r1.done).toBe(false);
    expect(getMessage(100)?.body).toBe('body-100');
    expect(getMessage(50)).toBeNull();               // the gap is not yet cached
    expect(getSyncState('inbox')?.resumePage).toBe(2); // saved the resume cursor

    // Resume (unbounded). The mock answers by PAGE NUMBER, so it faithfully
    // models reality: if the walk wrongly restarts at page 1 it sees only the
    // already-cached id 100 and stops; only a correct resume at page 2 reaches
    // id 50 and then the empty page 3 that proves the folder is exhausted.
    const c2 = new OFWClient();
    const spy2 = vi.spyOn(c2, 'request').mockImplementation(async (_method, path) => {
      const p = String(path);
      if (/\/pub\/v3\/messages\?/.test(p)) {
        if (/[?&]page=1\b/.test(p)) return listResponse([{ id: 100, unread: false }]);
        if (/[?&]page=2\b/.test(p)) return listResponse([{ id: 50, unread: false, sentAt: '2026-01-01T00:00:00Z' }]);
        return listResponse([]); // page 3+ empty
      }
      if (/\/pub\/v3\/messages\/50$/.test(p)) return { body: 'body-50' };
      if (/\/pub\/v3\/messages\/100$/.test(p)) return { body: 'body-100' };
      return {};
    });

    const r2 = await syncMessageFolder(
      c2, 'inbox', '111',
      { fetchUnreadBodies: false, budget: makeBudget(Number.POSITIVE_INFINITY) },
      store(),
    );

    // done:true is now trustworthy — it only fired after the empty page 3.
    expect(r2.done).toBe(true);
    expect(getMessage(50)?.body).toBe('body-50'); // the older gap message is backfilled
    expect(getSyncState('inbox')?.resumePage).toBeNull();
    // The forward pass re-checks page 1 and stops (all cached), then the
    // backfill honours the saved cursor and reaches page 2. What must never
    // happen is the walk *ending* at page 1 and reporting done — which is what
    // the assertion on id 50 above pins down.
    const listPages = spy2.mock.calls
      .filter((c) => /\/pub\/v3\/messages\?/.test(c[1] as string))
      .map((c) => /[?&]page=([0-9]+)\b/.exec(c[1] as string)?.[1]);
    expect(listPages).toEqual(['1', '2', '3']);
  });

  it('a normal sync ingests a NEW head message while a backfill is parked deep in old history (regression)', async () => {
    // The starvation bug: one shared cursor meant every call resumed the parked
    // backfill and never re-fetched page 1, so a message sent after the backfill
    // began stayed invisible until the ENTIRE backfill finished — potentially
    // days. Here the backfill is parked at page 5 with pages 5+ still unwalked,
    // and a brand-new id 999 has landed at the head of page 1.
    seedCachedSent(100);
    seedCachedSent(90);
    cache.core.setSyncState('sent', {
      lastSyncAt: '2026-05-04T12:00:00Z', newestId: 100, resumePage: 5,
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_method, path) => {
      const p = String(path);
      if (/\/pub\/v3\/messages\?/.test(p)) {
        // Page 1: the new head message, above the already-cached id 100.
        if (/[?&]page=1\b/.test(p)) {
          return listResponse([
            { id: 999, subject: 'Off-week message', sentAt: '2026-05-04T19:30:00Z' },
            { id: 100 },
          ]);
        }
        // Page 2: cached history — where the forward pass should stop.
        if (/[?&]page=2\b/.test(p)) return listResponse([{ id: 90 }]);
        // Page 5: where the backfill is parked, still holding old history.
        if (/[?&]page=5\b/.test(p)) return listResponse([{ id: 7, sentAt: '2025-01-01T00:00:00Z' }]);
        return listResponse([]); // page 6+ empty
      }
      if (/\/pub\/v3\/messages\/999$/.test(p)) return { body: 'off-week body' };
      if (/\/pub\/v3\/messages\/7$/.test(p)) return { body: 'body-7' };
      return {};
    });

    // ONE normal call — no deep flag, and a budget too small to have finished
    // the backfill on its own.
    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, budget: makeBudget(10) },
      store(),
    );

    // The head message is cached and findable, even though the backfill was mid-flight.
    expect(getMessage(999)?.body).toBe('off-week body');
    expect(getMessage(999)?.sentAt).toBe('2026-05-04T19:30:00Z');
    expect(listMessages({ folder: 'sent', q: 'off-week', page: 1, size: 50 }).map((m) => m.id)).toEqual([999]);
    expect(result.synced).toBe(2); // the head message AND the backfilled old one
    expect(newestOf('sent')).toBe(999);

    // ...and the backfill still advanced in the same call, then completed.
    expect(getMessage(7)?.body).toBe('body-7');
    expect(result.done).toBe(true);
    expect(getSyncState('sent')?.resumePage).toBeNull();

    // The forward pass stopped as soon as it hit cached history (page 2) — it
    // did NOT re-walk pages 3-4, which the parked backfill had already covered.
    const listPages = spy.mock.calls
      .filter((c) => /\/pub\/v3\/messages\?/.test(c[1] as string))
      .map((c) => /[?&]page=([0-9]+)\b/.exec(c[1] as string)?.[1]);
    expect(listPages).toEqual(['1', '2', '5', '6']);
  });

  it('keeps the head fresh AND the backfill parked when the budget runs out mid-backfill', async () => {
    // Same starvation scenario, but the budget only funds the forward pass plus
    // a slice of the backfill. The new message must still land, and the cursor
    // must survive so the next call continues from where this one paused.
    seedCachedSent(100);
    seedCachedSent(90);
    cache.core.setSyncState('sent', {
      lastSyncAt: '2026-05-04T12:00:00Z', newestId: 100, resumePage: 5,
    });

    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_method, path) => {
      const p = String(path);
      if (/\/pub\/v3\/messages\?/.test(p)) {
        if (/[?&]page=1\b/.test(p)) return listResponse([{ id: 999 }, { id: 100 }]);
        if (/[?&]page=2\b/.test(p)) return listResponse([{ id: 90 }]); // cached history
        if (/[?&]page=5\b/.test(p)) return listResponse([{ id: 7 }]);
        return listResponse([]);
      }
      return { body: 'a body' };
    });

    // budget 3: the forward pass spends all of it (page-1 list, id 999's detail,
    // page-2 list where it stops), leaving nothing for the backfill.
    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, budget: makeBudget(3) },
      store(),
    );

    expect(getMessage(999)?.body).toBe('a body'); // head message still landed
    expect(result.done).toBe(false);
    expect(getSyncState('sent')?.resumePage).toBe(5); // backfill re-parked, not lost
  });

  it('parks the backfill at the forward pass\'s own pause point when it is higher up the folder', async () => {
    // A forward pass can itself run out of budget when a burst of new messages
    // fills page 1 (every item new → it keeps walking). It then never reached
    // cached history, so pages from its pause point down are unverified — the
    // cursor must move UP to cover them, never stay at the deeper saved page.
    cache.core.setSyncState('sent', {
      lastSyncAt: '2026-05-04T12:00:00Z', newestId: 50, resumePage: 9,
    });

    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 999 }])) // page 1, all new
      .mockResolvedValueOnce({ body: 'body-999' });       // ...budget out after this

    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, budget: makeBudget(2) },
      store(),
    );

    expect(result.done).toBe(false);
    expect(getMessage(999)?.body).toBe('body-999');
    // min(2, 9) — resuming at 9 would skip pages 2-8 the forward pass never saw.
    expect(getSyncState('sent')?.resumePage).toBe(2);
    expect(newestOf('sent')).toBe(999);
  });

  it('does NOT move the backfill cursor when the forward pass could not fetch anything', async () => {
    // Regression. When the budget is already spent, walkPages returns before
    // its first request with nextPage = startPage = 1. The old
    // `Math.min(fwd.nextPage, savedResume)` then reset a deep cursor to page 1
    // — discarding all backfill progress on ZERO information.
    //
    // Live impact: on the Worker (OFW_SYNC_MAX_REQUESTS=40), a user with
    // enough drafts to eat the whole budget — and drafts run first — left
    // inbox/sent with no budget on every call, so their cursor was reset every
    // time and the backfill could never advance past page 1.
    cache.core.setSyncState('sent', {
      lastSyncAt: '2026-05-04T12:00:00Z', newestId: 50, resumePage: 87,
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');

    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, budget: makeBudget(0) },
      store(),
    );

    expect(spy).not.toHaveBeenCalled();      // observed nothing...
    expect(result.done).toBe(false);
    expect(result.verified).toBe(false);
    expect(getSyncState('sent')?.resumePage).toBe(87); // ...so changed nothing
    expect(newestOf('sent')).toBe(50);       // newestId must not regress either
  });

  it('leaves resumePage null when a zero-budget pass finds no parked backfill', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request');

    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, budget: makeBudget(0) },
      store(),
    );

    expect(result.done).toBe(false);
    // No spurious cursor invented from a walk that never looked — the next
    // call's forward pass starts at page 1 regardless.
    expect(getSyncState('sent')?.resumePage).toBeNull();
  });

  it('caches the REAL view time from detail when first ingesting an already-read sent message (regression)', async () => {
    // Verified against live payloads: the LIST endpoint returns an epoch
    // placeholder for viewed.dateTime even when showNeverViewed is false, while
    // DETAIL carries the real "First Viewed" time. A message sent and then read
    // before we ever cached it lands via the new-message path, which fetches
    // detail anyway for the body — so it must take the recipients from there.
    // Building the row from the list cached viewedAt:null, i.e. "never viewed"
    // for a message OFW plainly shows as read.
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_method, path) => {
      const p = String(path);
      if (/\/pub\/v3\/messages\?/.test(p)) {
        if (/[?&]page=1\b/.test(p)) {
          return {
            data: [{
              id: 999, subject: 'Off-week message', from: { name: 'Me' },
              date: { dateTime: '2026-07-16T19:25:14' },
              showNeverViewed: false, // read...
              // ...but the list only has the epoch placeholder for WHEN.
              recipients: [{ user: { id: 1, name: 'Bob' }, viewed: { dateTime: '1970-01-01T00:00:00' } }],
            }],
          };
        }
        return listResponse([]);
      }
      return {
        body: 'off-week body',
        recipients: [{ user: { id: 1, name: 'Bob' }, viewed: { dateTime: '2026-07-16T20:40:18' } }],
      };
    });

    const result = await syncMessageFolder(
      client, 'sent', '222', { fetchUnreadBodies: false }, store(),
    );

    expect(result.done).toBe(true);
    expect(getMessage(999)?.recipients).toEqual([
      // Labelled as read from the detail, and when (issue #448).
      { userId: 1, name: 'Bob', viewedAt: '2026-07-16T20:40:18', viewedAtSource: 'detail', viewedAtCheckedAt: expect.any(String) },
    ]);
  });

  it('a body backfill whose detail omits recipients keeps the recorded First Viewed (issue #448)', async () => {
    upsertMessage({
      id: 1, folder: 'sent', subject: 'Subject 1', fromUser: 'Me', sentAt: '2026-05-04T12:00:00Z',
      recipients: [{ userId: 1, name: 'Bob', viewedAt: '2026-05-05T09:00:00', viewedAtSource: 'detail', viewedAtCheckedAt: '2026-05-06T00:00:00.000Z' }],
      body: null, fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1 }]))
      .mockResolvedValueOnce({ body: 'body-1' })         // detail carries no recipients
      .mockResolvedValueOnce(listResponse([]));

    await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false }, store());

    expect(getMessage(1)?.body).toBe('body-1');
    // Not replaced by the LIST's recipients, whose view time is never real.
    expect(getMessage(1)?.recipients).toEqual([
      { userId: 1, name: 'Bob', viewedAt: '2026-05-05T09:00:00', viewedAtSource: 'detail', viewedAtCheckedAt: '2026-05-06T00:00:00.000Z' },
    ]);
  });

  it('falls back to the list recipients when detail omits them', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(listResponse([{ id: 1 }]))  // real view time in the list
      .mockResolvedValueOnce({ body: 'body-1' })         // detail carries no recipients
      .mockResolvedValueOnce(listResponse([]));

    await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false }, store());

    expect(getMessage(1)?.recipients).toEqual([
      // Labelled as LIST-sourced: nothing on this row was read from a detail.
      { userId: 1, name: 'Bob', viewedAt: '2026-05-04T13:00:00Z', viewedAtSource: 'list' },
    ]);
  });

  it('a deep sync walks past cached history after the forward pass stops', async () => {
    // No cursor parked and nothing new at the head, so the forward pass stops on
    // page 1 — but `deep` must still walk the whole folder to backfill gaps.
    seedCachedSent(100);

    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_method, path) => {
      const p = String(path);
      if (/\/pub\/v3\/messages\?/.test(p)) {
        if (/[?&]page=1\b/.test(p)) return listResponse([{ id: 100 }]);
        if (/[?&]page=2\b/.test(p)) return listResponse([{ id: 42 }]); // the gap
        return listResponse([]);
      }
      return { body: 'body-42' };
    });

    const result = await syncMessageFolder(
      client, 'sent', '222',
      { fetchUnreadBodies: false, deep: true, budget: makeBudget(Number.POSITIVE_INFINITY) },
      store(),
    );

    expect(result.done).toBe(true);
    expect(getMessage(42)?.body).toBe('body-42');
    expect(getSyncState('sent')?.resumePage).toBeNull();
  });
});

describe('syncDrafts — bounded (atomic defer)', () => {
  it('unbounded walk reports done:true', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 1 }]))
      .mockResolvedValueOnce({ body: 'draft-1', subject: 'Draft 1', recipientIds: [] });

    const result = await syncDrafts(client, '333', store());
    expect(result.done).toBe(true);
    expect(result.synced).toBe(1);
  });

  it('defers the whole folder (no requests, no eviction) when the budget cannot fund the first page', async () => {
    upsertDraft({
      id: 99, subject: 'Keep me', body: 'body',
      recipients: [], replyToId: null, modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');

    const result = await syncDrafts(client, '333', store(), makeBudget(0));

    expect(result.done).toBe(false);
    expect(result.synced).toBe(0);
    expect(spy).not.toHaveBeenCalled();
    expect(getDraft(99)).not.toBeNull(); // the reconciliation step never ran
  });

  it('defers without evicting when the budget runs out mid-detail-walk', async () => {
    upsertDraft({
      id: 99, subject: 'Keep me', body: 'body',
      recipients: [], replyToId: null, modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    // budget = 1 funds the single list page but not the detail fetch.
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 1 }]));

    const result = await syncDrafts(client, '333', store(), makeBudget(1));

    expect(result.done).toBe(false);
    expect(getDraft(1)).toBeNull();        // nothing was applied
    expect(getDraft(99)).not.toBeNull();   // and nothing was evicted
  });
});

describe('syncAll — bounded (shared budget across folders)', () => {
  it('reports done:false with a continuation note when a folder pauses, then resumes to done:true', async () => {
    const c1 = new OFWClient();
    vi.spyOn(c1, 'request')
      .mockResolvedValueOnce(foldersResponse())                         // resolveFolderIds (1)
      .mockResolvedValueOnce(listResponse([{ id: 10 }, { id: 11 }]));   // inbox page 1 (1) → budget spent

    // maxRequests = 2: resolve + one list page, then the first inbox detail is
    // denied → inbox pauses mid-page.
    const r1 = await syncAll(c1, { folders: ['inbox'], deep: true, maxRequests: 2 }, store());

    expect(r1.done).toBe(false);
    // NOT `{ inbox: 0 }`. The forward pass paused before reaching cached
    // history, so nothing was diffed against OFW — the same rule the drafts
    // folder has always had. A `0` here would read as "verified, no new
    // messages", which is exactly the lie this whole mechanism exists to stop.
    expect(r1.synced).toEqual({});
    expect(r1.refreshed).toEqual([]);
    expect(r1.notRefreshed).toEqual(['inbox']);
    expect(r1.syncComplete).toBe(false);
    expect(r1.note).toMatch(/call ofw_sync_messages again/i);
    expect(getSyncState('inbox')?.resumePage).toBe(1);

    // Resume unbounded — completes.
    const c2 = new OFWClient();
    vi.spyOn(c2, 'request')
      .mockResolvedValueOnce(foldersResponse())
      .mockResolvedValueOnce(listResponse([{ id: 10 }, { id: 11 }]))
      .mockResolvedValueOnce({ body: 'b10' })
      .mockResolvedValueOnce({ body: 'b11' })
      .mockResolvedValueOnce(listResponse([]));

    const r2 = await syncAll(c2, { folders: ['inbox'], deep: true }, store());

    expect(r2.done).toBe(true);
    expect(r2.synced).toEqual({ inbox: 2 });
    expect(r2.refreshed).toEqual(['inbox']);
    expect(r2.notRefreshed).toEqual([]);
    expect(r2.syncComplete).toBe(true);
    expect(r2.note).toBeUndefined();
    expect(getSyncState('inbox')?.resumePage).toBeNull();
  });

  it('marks done:false when the sent folder pauses under a shared budget', async () => {
    const client = new OFWClient();
    // maxRequests = 1: resolveFolderIds spends it, leaving nothing for sent's
    // first list page → sent pauses before any request.
    const spy = vi.spyOn(client, 'request').mockResolvedValueOnce(foldersResponse());

    const result = await syncAll(client, { folders: ['sent'], maxRequests: 1 }, store());

    expect(result.done).toBe(false);
    // Budget died before sent's first list page, so sent was never looked at.
    expect(result.synced).toEqual({});
    expect(result.notRefreshed).toEqual(['sent']);
    expect(spy).toHaveBeenCalledTimes(1); // only resolveFolderIds
  });

  it('lists every unrefreshed folder when several are skipped', async () => {
    const client = new OFWClient();
    // maxRequests = 1: resolveFolderIds spends it, so drafts AND sent are both
    // deferred and neither may report a count.
    vi.spyOn(client, 'request').mockResolvedValueOnce(foldersResponse());

    const result = await syncAll(client, { folders: ['sent', 'drafts'], maxRequests: 1 }, store());

    expect(result.synced).toEqual({});
    expect(result.refreshed).toEqual([]);
    // Drafts are reordered first, so that is the order they are reported in.
    expect(result.notRefreshed).toEqual(['drafts', 'sent']);
    expect(result.syncComplete).toBe(false);
    expect(result.note).toMatch(/those folders/);
  });

  it('reports NO drafts count when the drafts folder is deferred under a shared budget', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValueOnce(foldersResponse());

    const result = await syncAll(client, { folders: ['drafts'], maxRequests: 1 }, store());

    expect(result.done).toBe(false);
    // NOT `{ drafts: 0 }` — a deferred walk compared nothing against OFW, and
    // reporting 0 reads as "verified, no changes". That lie is what let a
    // server-side draft edit be silently overwritten.
    expect(result.synced).toEqual({});
    expect(result.note).toMatch(/drafts folder was NOT checked/);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('marks the drafts cache unverified when the walk is deferred', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce(foldersResponse());
    const s = store();

    await syncAll(client, { folders: ['drafts'], maxRequests: 1 }, s);

    expect(await getDraftsCacheStatus(s)).toBe('unverified');
  });

  it('marks the drafts cache fresh only after a complete walk', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(foldersResponse())
      .mockResolvedValueOnce(draftListResponse([]));
    const s = store();

    const result = await syncAll(client, { folders: ['drafts'] }, s);

    expect(result.synced).toEqual({ drafts: 0 }); // truthful: actually diffed
    expect(await getDraftsCacheStatus(s)).toBe('fresh');
  });

  it('an unbounded syncAll reports done:true and no pause note', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(foldersResponse())
      .mockResolvedValueOnce(listResponse([{ id: 10, unread: false }]))
      .mockResolvedValueOnce({ body: 'inbox-10' })
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(listResponse([{ id: 20 }]))
      .mockResolvedValueOnce({ body: 'sent-20' })
      .mockResolvedValueOnce(listResponse([]))
      .mockResolvedValueOnce(draftListResponse([]));

    const result = await syncAll(client, {}, store());
    expect(result.done).toBe(true);
    expect(result.note).toBeUndefined();
  });
});

describe('sync on a no-read day (OFW_READ_DAYS / OFW_NO_READ_DAYS)', () => {
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.OFW_NO_READ_DAYS;
    process.env.OFW_NO_READ_DAYS = 'sun mon tue wed thu fri sat';
  });
  afterEach(() => {
    if (prev === undefined) delete process.env.OFW_NO_READ_DAYS;
    else process.env.OFW_NO_READ_DAYS = prev;
  });

  const nullBodyRow = (id: number, folder: 'inbox' | 'sent'): MessageRow => ({
    id, folder, subject: `Subject ${id}`, fromUser: 'Alice', sentAt: '2026-05-04T12:00:00Z',
    recipients: [{ userId: 1, name: 'Bob', viewedAt: null }],
    body: null, fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
  });

  it('keeps syncing sent and already-read inbox bodies; skips only unread inbox ones', async () => {
    // A sent row that flipped to read still gets its view-status refresh.
    upsertMessage({ ...nullBodyRow(21, 'sent'), body: 'old', fetchedBodyAt: '2026-05-04T12:01:00Z' });
    // Cached earlier without a body; OFW now lists it as read, so it heals.
    upsertMessage(nullBodyRow(12, 'inbox'));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return foldersResponse();
      if (path.includes('folders=333')) return draftListResponse([{ id: 30 }]);
      if (path === '/pub/v3/messages/30') return { body: 'my draft', subject: 'Draft 30', recipientIds: [] };
      if (path.includes('folders=111') && path.includes('page=1&')) return listResponse([{ id: 10 }, { id: 11, unread: true }, { id: 12 }]);
      if (path.includes('folders=222') && path.includes('page=1&')) return listResponse([{ id: 20 }, { id: 21 }]);
      if (path.includes('folders=')) return listResponse([]);
      const id = /^\/pub\/v3\/messages\/(\d+)$/.exec(path)?.[1];
      if (id !== undefined && id !== '11') return { body: `body-${id}` };
      throw new Error(`unexpected request ${path}`);
    });

    // fetchUnreadBodies is the caller asking to open unread mail — the day refuses it.
    const result = await syncAll(client, { fetchUnreadBodies: true }, store());

    const detailPaths = spy.mock.calls.map((c) => c[1] as string).filter((p) => /^\/pub\/v3\/messages\/\d+$/.test(p));
    expect(detailPaths.sort()).toEqual(['/pub/v3/messages/10', '/pub/v3/messages/12', '/pub/v3/messages/20', '/pub/v3/messages/21', '/pub/v3/messages/30']);
    // The one request that would stamp "First Viewed" is never made.
    expect(spy).not.toHaveBeenCalledWith('GET', '/pub/v3/messages/11');
    expect(getMessage(10)?.body).toBe('body-10');
    expect(getMessage(12)?.body).toBe('body-12');
    expect(getMessage(20)?.body).toBe('body-20');
    expect(getMessage(11)).toMatchObject({ subject: 'Subject 11', body: null, fetchedBodyAt: null });
    expect(getDraft(30)?.body).toBe('my draft');
    expect(result.markedReadCount).toBe(0);
    expect(result.newUnreadInbox).toEqual([expect.objectContaining({ id: 11, bodyFetched: false })]);
    expect(result).not.toHaveProperty('bodiesWithheld');
    expect(result.note).toMatch(/no-read day.*fetchUnreadBodies was not honoured/);
    // Without the refused request there is nothing to say.
    const quiet = await syncAll(client, { folders: ['inbox'] }, store());
    expect(quiet.note).toBeUndefined();
  });

  describe('overrideNoReadDay', () => {
    const routed = () => {
      const client = new OFWClient();
      const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
        if (path.startsWith('/pub/v1/messageFolders')) return foldersResponse();
        if (path.includes('folders=111') && path.includes('page=1&')) return listResponse([{ id: 10 }, { id: 11, unread: true }, { id: 12 }]);
        if (path.includes('folders=')) return listResponse([]);
        if (path === '/pub/v3/messages/10') return { body: 'body-10' };
        if (path === '/pub/v3/messages/11') return { body: 'body-11' };
        if (path === '/pub/v3/messages/12') return { body: 'body-12' };
        throw new Error(`unexpected request ${path}`);
      });
      return { client, spy };
    };

    it('claims no override when it opened no unread message — read bodies never need one', async () => {
      upsertMessage(nullBodyRow(12, 'inbox'));
      const { client } = routed();
      const result = await syncAll(client, { folders: ['inbox'], overrideNoReadDay: true }, store());
      expect(getMessage(10)?.body).toBe('body-10');
      expect(getMessage(12)?.body).toBe('body-12');
      expect(result).not.toHaveProperty('readOverride');
      expect(result).not.toHaveProperty('readOverrideNote');
      expect(result).not.toHaveProperty('readOverrideMessageIds');
    });

    it('never opens an unread inbox message without fetchUnreadBodies', async () => {
      const { client, spy } = routed();
      const result = await syncAll(client, { folders: ['inbox'], overrideNoReadDay: true }, store());
      expect(spy).not.toHaveBeenCalledWith('GET', '/pub/v3/messages/11');
      expect(getMessage(11)?.body).toBeNull();
      expect(result.markedReadCount).toBe(0);
    });

    it('with fetchUnreadBodies it opens them, and lists exactly those for the audit', async () => {
      const { client, spy } = routed();
      const result = await syncAll(client, { folders: ['inbox'], overrideNoReadDay: true, fetchUnreadBodies: true }, store());
      expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/11');
      expect(result).toMatchObject({ readOverride: true, readOverrideNote: 'Read on a no-read day via override.', readOverrideMessageIds: [11] });
    });

    it('is a no-op on a reading day', async () => {
      process.env.OFW_NO_READ_DAYS = '2000-01-01';
      const { client } = routed();
      const result = await syncAll(client, { folders: ['inbox'], overrideNoReadDay: true }, store());
      expect(result.readOverride).toBeUndefined();
      expect(result.readOverrideMessageIds).toBeUndefined();
    });
  });

  it('fills in withheld bodies on the next reading day — never an unread inbox one', async () => {
    delete process.env.OFW_NO_READ_DAYS;
    upsertMessage(nullBodyRow(10, 'inbox'));   // read on OFW since
    upsertMessage(nullBodyRow(11, 'inbox'));   // still unread
    upsertMessage(nullBodyRow(12, 'inbox'));   // read, detail omits recipients and body
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.includes('page=1&')) return listResponse([{ id: 10 }, { id: 11, unread: true }, { id: 12 }]);
      if (path.includes('page=')) return listResponse([]);
      if (path === '/pub/v3/messages/10') {
        return { body: 'body-10', files: [500], recipients: [{ user: { id: 1, name: 'Bob' }, viewed: { dateTime: '2026-05-05T09:00:00' } }] };
      }
      if (path === '/pub/v3/messages/12') return {};
      if (path === '/pub/v1/myfiles/500') return { fileId: 500, fileName: 'a.pdf', fileType: 'application/pdf' };
      throw new Error(`unexpected request ${path}`);
    });

    const result = await syncMessageFolder(client, 'inbox', '111', { fetchUnreadBodies: false }, store());

    expect(getMessage(10)).toMatchObject({ body: 'body-10' });
    expect(getMessage(10)?.recipients[0].viewedAt).toBe('2026-05-05T09:00:00');
    expect(getMessage(10)?.fetchedBodyAt).not.toBeNull();
    expect(listAttachmentsForMessage(10).map((a) => a.fileId)).toEqual([500]);
    expect(getMessage(12)?.body).toBe('');
    expect(getMessage(11)?.body).toBeNull();
    expect(spy).not.toHaveBeenCalledWith('GET', '/pub/v3/messages/11');
    expect(result.synced).toBe(2);
  });

  it('a body backfill that exhausts the budget pauses and resumes on that page', async () => {
    delete process.env.OFW_NO_READ_DAYS;
    upsertMessage(nullBodyRow(10, 'sent'));
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce(listResponse([{ id: 10 }]));

    const result = await syncMessageFolder(client, 'sent', '222', { fetchUnreadBodies: false, budget: makeBudget(1) }, store());

    expect(result.done).toBe(false);
    expect(getMessage(10)?.body).toBeNull();
  });
});

describe('syncDrafts — lineage across a replace made outside this cache', () => {
  // A draft replaced by another session/deployment (create-then-delete there)
  // vanishes here and a new id appears. When exactly one new draft carries the
  // vanished one's subject + body + reply target, it is the same message: the
  // draftKey and the attachments held for it move across, marked inferred.
  const old = { id: 10, subject: 'Weekly', body: 'same text', recipients: [], replyToId: null, modifiedAt: '2026-05-01T00:00:00Z', listData: {} };

  async function seedOld(): Promise<void> {
    upsertDraft(old);
    await cache.recordDraftLineage({ id: 10, draftKey: 'dk_weekly', previousId: null, recordedAt: '2026-05-01T00:00:00Z' });
    await cache.setMeta('draft_held_files:10', '[501,502]');
  }

  it('carries the draftKey and held files to the one identical new draft', async () => {
    await seedOld();
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 11, subject: 'Weekly' }]))
      .mockResolvedValueOnce({ body: 'same text', subject: 'Weekly' });
    await syncDrafts(client, '333', store());
    expect(getDraft(10)).toBeNull();
    expect((await cache.getDraftLineageById(11))?.draftKey).toBe('dk_weekly');
    expect(getMeta('draft_key_inferred:11')).toBe('1');
    expect(getMeta('draft_held_files:11')).toBe('[501,502]');
    expect(getMeta('draft_held_files:10')).toBe('[]');
  });

  it('does not guess when two new drafts match, or when the content changed', async () => {
    await seedOld();
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 11, subject: 'Weekly' }, { id: 12, subject: 'Weekly' }]))
      .mockResolvedValueOnce({ body: 'same text', subject: 'Weekly' })
      .mockResolvedValueOnce({ body: 'same text', subject: 'Weekly' });
    await syncDrafts(client, '333', store());
    expect(await cache.getDraftLineageById(11)).toBeNull();
    expect(await cache.getDraftLineageById(12)).toBeNull();

    await seedOld();
    const c2 = new OFWClient();
    vi.spyOn(c2, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 13, subject: 'Weekly' }]))
      .mockResolvedValueOnce({ body: 'edited in the web app', subject: 'Weekly' });
    await syncDrafts(c2, '333', store());
    expect(await cache.getDraftLineageById(13)).toBeNull();
  });

  it('never re-keys a draft that already has a lineage', async () => {
    await seedOld();
    // A lineage row for an id the drafts table does not hold yet (e.g. saved
    // through this server while the drafts cache was being rebuilt).
    await cache.recordDraftLineage({ id: 11, draftKey: 'dk_other', previousId: null, recordedAt: '2026-05-01T00:00:00Z' });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 11, subject: 'Weekly' }]))
      .mockResolvedValueOnce({ body: 'same text', subject: 'Weekly' });
    await syncDrafts(client, '333', store());
    expect((await cache.getDraftLineageById(11))?.draftKey).toBe('dk_other');
  });

  it('an evicted draft takes its reply-source record with it', async () => {
    upsertDraft({ id: 40, subject: 'S', body: 'B', recipients: [], replyToId: 9, modifiedAt: '2026-05-04T12:00:00Z', listData: {} });
    await cache.setMeta('draft_reply_source:40', 'cache');
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce(draftListResponse([]));
    await syncDrafts(client, '333', store());
    expect(getDraft(40)).toBeNull();
    expect(getMeta('draft_reply_source:40')).toBeNull();
  });

  it('a vanished draft with no key and nothing held is simply evicted', async () => {
    upsertDraft(old);
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 11, subject: 'Weekly' }]))
      .mockResolvedValueOnce({ body: 'same text', subject: 'Weekly' });
    await syncDrafts(client, '333', store());
    expect(await cache.getDraftLineageById(11)).toBeNull();
    expect(getDraft(10)).toBeNull();
  });
});

describe('syncDrafts — lineage inference, partial carry-over', () => {
  const base = { subject: 'Weekly', body: 'same text', recipients: [], replyToId: null, modifiedAt: '2026-05-01T00:00:00Z', listData: {} };
  const sync = async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(draftListResponse([{ id: 21, subject: 'Weekly' }]))
      .mockResolvedValueOnce({ body: 'same text', subject: 'Weekly' });
    await syncDrafts(client, '333', store());
  };

  it('carries a key with nothing held', async () => {
    upsertDraft({ ...base, id: 20 });
    await cache.recordDraftLineage({ id: 20, draftKey: 'dk_k', previousId: null, recordedAt: '2026-05-01T00:00:00Z' });
    await sync();
    expect((await cache.getDraftLineageById(21))?.draftKey).toBe('dk_k');
    expect(getMeta('draft_held_files:21')).toBeNull();
  });

  it('carries held files with no key, and does not invent one', async () => {
    upsertDraft({ ...base, id: 20 });
    await cache.setMeta('draft_held_files:20', '[7]');
    await sync();
    expect(await cache.getDraftLineageById(21)).toBeNull();
    expect(getMeta('draft_key_inferred:21')).toBeNull();
    expect(getMeta('draft_held_files:21')).toBe('[7]');
  });
});

// The incident this guards: a routine ofw_sync_messages() (fetchUnreadBodies
// off) met a brand-new UNREAD inbox message whose list item said read:false
// AND showNeverViewed:false. The old rule read showNeverViewed as our unread
// state, fetched the body, stamped "First Viewed", and reported the message
// nowhere a caller would look. Placeholders only — no real data.
describe('sync never marks an inbox message read unless asked', () => {
  const NEW_ID = 100001;
  const detailPaths = (spy: { mock: { calls: unknown[][] } }): string[] =>
    spy.mock.calls.map((c) => c[1] as string).filter((p) => /^\/pub\/v3\/messages\/\d+$/.test(p));

  /** syncAll over the inbox only, serving `items` on page 1 and `detail` for any detail GET. */
  const inboxOnly = (items: Parameters<typeof listResponse>[0], detail: (id: number) => unknown = () => ({ body: 'body' })) => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return foldersResponse();
      if (path.includes('page=1&')) return listResponse(items);
      if (path.includes('page=')) return listResponse([]);
      return detail(Number(path.split('/').pop()));
    });
    return { client, spy };
  };

  it('a new unread message (read:false, showNeverViewed:false) is listed, reported new, and NOT fetched', async () => {
    const { client, spy } = inboxOnly([{ id: NEW_ID, subject: 'Pickup time', from: 'Parent B', sentAt: '2026-05-04T12:00:00', read: false, showNeverViewed: false }]);

    const result = await syncAll(client, { folders: ['inbox'] }, store());

    expect(detailPaths(spy)).toEqual([]);
    expect(getMessage(NEW_ID)).toMatchObject({ body: null, fetchedBodyAt: null });
    expect(result.newMessages).toEqual([
      { id: NEW_ID, folder: 'inbox', from: 'Parent B', subject: 'Pickup time', sentAt: '2026-05-04T12:00:00', read: false, bodyFetched: false },
    ]);
    expect(result.newMessagesTotal).toBe(1);
    expect(result.newMessagesTruncated).toBe(false);
    expect(result.newUnreadInbox).toEqual([
      { id: NEW_ID, subject: 'Pickup time', from: 'Parent B', sentAt: '2026-05-04T12:00:00', bodyFetched: false },
    ]);
    expect(result.markedReadCount).toBe(0);
    expect(result).not.toHaveProperty('markedRead');
    expect(result).not.toHaveProperty('warning');
    expect(result.note).toContain(unreadInboxNote(1));
  });

  it('treats an inbox item with no `read` flag as unread', async () => {
    const { client, spy } = inboxOnly([{ id: NEW_ID, read: null, showNeverViewed: false }]);

    const result = await syncAll(client, { folders: ['inbox'] }, store());

    expect(detailPaths(spy)).toEqual([]);
    expect(result.newMessages[0]).toMatchObject({ id: NEW_ID, read: false, bodyFetched: false });
    expect(result.newUnreadInbox.map((u) => u.id)).toEqual([NEW_ID]);
  });

  it('still fetches the body of a READ inbox item, and reports it new with read:true', async () => {
    const { client, spy } = inboxOnly(
      [{ id: NEW_ID, read: true }],
      // A view time well before this sync: the stamp predates us.
      () => ({ body: 'hello', recipients: [{ user: { userId: 1, name: 'Parent A' }, viewed: { dateTime: '2026-05-04T13:00:00' } }] }),
    );

    const result = await syncAll(client, { folders: ['inbox'] }, store());

    expect(detailPaths(spy)).toEqual([`/pub/v3/messages/${NEW_ID}`]);
    expect(getMessage(NEW_ID)?.body).toBe('hello');
    expect(result.newMessages[0]).toMatchObject({ id: NEW_ID, folder: 'inbox', read: true, bodyFetched: true });
    expect(result.newUnreadInbox).toEqual([]);
    expect(result.markedReadCount).toBe(0);
    expect(result).not.toHaveProperty('markedRead');
  });

  it('fetchUnreadBodies:true opens it, lists it in unreadInbox (pre-sync state) AND in markedRead, and warns', async () => {
    const { client, spy } = inboxOnly(
      [{ id: NEW_ID, subject: 'Pickup time', from: 'Parent B', sentAt: '2026-05-04T12:00:00', read: false, showNeverViewed: false }],
      () => ({ body: 'hello', recipients: [{ user: { userId: 1, name: 'Parent A' }, viewed: { dateTime: nowNaiveWallClock() } }] }),
    );

    const result = await syncAll(client, { folders: ['inbox'], fetchUnreadBodies: true }, store());

    expect(detailPaths(spy)).toEqual([`/pub/v3/messages/${NEW_ID}`]);
    expect(result.newUnreadInbox).toEqual([
      { id: NEW_ID, subject: 'Pickup time', from: 'Parent B', sentAt: '2026-05-04T12:00:00', bodyFetched: true },
    ]);
    expect(result.newMessages[0]).toMatchObject({ id: NEW_ID, read: false, bodyFetched: true });
    expect(result.markedRead).toEqual([
      expect.objectContaining({ id: NEW_ID, subject: 'Pickup time', from: 'Parent B', sentAt: '2026-05-04T12:00:00', reason: 'fetchUnreadBodies' }),
    ]);
    expect(result.markedRead![0].viewedAt).toEqual(expect.any(String));
    expect(result.markedReadCount).toBe(1);
    expect(result.warning).toMatch(/READ on OurFamilyWizard/);
    expect(result.warning).toMatch(/co-parent can see/);
    expect(result.note).toContain(markedReadNote(result.markedRead!));
    // Nothing is left "cached without a body", so that note is gone.
    expect(result.note).not.toContain('cached without bodies');
  });

  it('a deliberate opening is reported even when OFW echoes no view time', async () => {
    const { client } = inboxOnly([{ id: NEW_ID, read: false }], () => ({ body: 'hello' }));

    const result = await syncAll(client, { folders: ['inbox'], fetchUnreadBodies: true }, store());

    expect(result.markedRead).toEqual([expect.objectContaining({ id: NEW_ID, viewedAt: null, reason: 'fetchUnreadBodies' })]);
  });

  it('detects a stamp it did not intend: a "read" item whose detail view time is at/after the request', async () => {
    const { client } = inboxOnly(
      [{ id: NEW_ID, read: true }],
      () => ({ body: 'hello', recipients: [{ user: { userId: 1, name: 'Parent A' }, viewed: { dateTime: nowNaiveWallClock() } }] }),
    );

    const result = await syncAll(client, { folders: ['inbox'] }, store());

    expect(result.markedRead).toEqual([expect.objectContaining({ id: NEW_ID, reason: 'unexpected' })]);
    expect(result.markedReadCount).toBe(1);
    expect(result.warning).toMatch(/NOT requested/);
  });

  it('the body backfill never fetches a bodyless UNREAD inbox row (read:false, showNeverViewed:false)', async () => {
    upsertMessage({
      id: NEW_ID, folder: 'inbox', subject: 'Pickup time', fromUser: 'Parent B', sentAt: '2026-05-04T12:00:00',
      recipients: [{ userId: 1, name: 'Parent A', viewedAt: null }],
      body: null, fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    const { client, spy } = inboxOnly([{ id: NEW_ID, read: false, showNeverViewed: false }]);

    const result = await syncAll(client, { folders: ['inbox'] }, store());

    expect(detailPaths(spy)).toEqual([]);
    expect(getMessage(NEW_ID)?.body).toBeNull();
    // Not new: it was cached by an earlier sync.
    expect(result.newMessages).toEqual([]);
    expect(result.newMessagesTotal).toBe(0);
  });

  it('a backfill heal that stamps unexpectedly is reported too', async () => {
    upsertMessage({
      id: NEW_ID, folder: 'inbox', subject: 'Pickup time', fromUser: 'Parent B', sentAt: '2026-05-04T12:00:00',
      recipients: [], body: null, fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    const { client } = inboxOnly(
      [{ id: NEW_ID, read: true }],
      () => ({ body: 'hello', recipients: [{ user: { userId: 1, name: 'Parent A' }, viewed: { dateTime: nowNaiveWallClock() } }] }),
    );

    const result = await syncAll(client, { folders: ['inbox'] }, store());

    expect(getMessage(NEW_ID)?.body).toBe('hello');
    expect(result.markedRead).toEqual([expect.objectContaining({ id: NEW_ID, from: 'Parent B', reason: 'unexpected' })]);
  });

  it('a sent detail is never reported as marked read — its view times belong to the recipient', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return foldersResponse();
      if (path.includes('page=1&')) return listResponse([{ id: NEW_ID }]);
      if (path.includes('page=')) return listResponse([]);
      return { body: 'mine', recipients: [{ user: { userId: 2, name: 'Parent B' }, viewed: { dateTime: nowNaiveWallClock() } }] };
    });

    const result = await syncAll(client, { folders: ['sent'] }, store());

    expect(result.markedReadCount).toBe(0);
    expect(result.newMessages).toEqual([
      expect.objectContaining({ id: NEW_ID, folder: 'sent', read: true, bodyFetched: true }),
    ]);
  });

  it('reports new messages from inbox AND sent together, newest first', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return foldersResponse();
      if (path.includes('folders=333')) return draftListResponse([]);
      if (path.includes('folders=111') && path.includes('page=1&')) {
        return listResponse([{ id: 100003, sentAt: '2026-05-06T09:00:00', unread: true }, { id: 100001, sentAt: '2026-05-04T09:00:00' }]);
      }
      if (path.includes('folders=222') && path.includes('page=1&')) {
        return listResponse([{ id: 100002, sentAt: '2026-05-05T09:00:00', unread: true }]);
      }
      if (path.includes('page=')) return listResponse([]);
      return { body: 'b' };
    });

    const result = await syncAll(client, {}, store());

    expect(result.newMessages.map((m) => [m.id, m.folder, m.read, m.bodyFetched])).toEqual([
      [100003, 'inbox', false, false],
      [100002, 'sent', false, true],
      [100001, 'inbox', true, true],
    ]);
  });

  it(`caps newMessages at ${50} on a large first sync and says so`, async () => {
    const ids = Array.from({ length: 60 }, (_, i) => 200001 + i);
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return foldersResponse();
      if (path.includes('page=1&')) {
        return listResponse(ids.slice(0, 50).map((id) => ({ id, sentAt: `2026-05-04T12:${String(id - 200000).padStart(2, '0')}:00` })));
      }
      if (path.includes('page=2&')) {
        return listResponse(ids.slice(50).map((id) => ({ id, sentAt: `2026-05-04T12:${String(id - 200000).padStart(2, '0')}:00` })));
      }
      if (path.includes('page=')) return listResponse([]);
      return { body: 'b' };
    });

    const result = await syncAll(client, { folders: ['sent'] }, store());

    expect(NEW_MESSAGES_CAP).toBe(50);
    expect(result.newMessagesTotal).toBe(60);
    expect(result.newMessagesTruncated).toBe(true);
    expect(result.newMessages).toHaveLength(50);
    expect(result.newMessages[0].id).toBe(200060);
    expect(result.newMessages[49].id).toBe(200011);
  });

  it('the deep backfill pass applies the same rule and reports what it cached', async () => {
    // Page 1 is cached history; page 2 (reached only by the backfill) holds an
    // older UNREAD message the forward pass never saw.
    upsertMessage({
      id: 100005, folder: 'inbox', subject: 'S', fromUser: 'Parent B', sentAt: '2026-05-04T12:00:00',
      recipients: [], body: 'b', fetchedBodyAt: '2026-05-04T12:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return foldersResponse();
      if (path.includes('page=1&')) return listResponse([{ id: 100005 }]);
      if (path.includes('page=2&')) return listResponse([{ id: 100001, read: false, showNeverViewed: false }]);
      if (path.includes('page=')) return listResponse([]);
      throw new Error(`unexpected request ${path}`);
    });

    const result = await syncAll(client, { folders: ['inbox'], deep: true }, store());

    expect(detailPaths(spy)).toEqual([]);
    expect(result.newMessages).toEqual([expect.objectContaining({ id: 100001, read: false, bodyFetched: false })]);
    expect(result.newUnreadInbox.map((u) => u.id)).toEqual([100001]);
  });
});

describe('stampedByFetch', () => {
  let prevTz: string | undefined;
  beforeEach(() => { prevTz = process.env.DISPLAY_TZ; process.env.DISPLAY_TZ = 'UTC'; });
  afterEach(() => {
    if (prevTz === undefined) delete process.env.DISPLAY_TZ;
    else process.env.DISPLAY_TZ = prevTz;
  });

  const start = Date.parse('2026-05-04T12:00:05Z');

  it(`counts a view time at or after the request start, less ${STAMP_TOLERANCE_MS} ms of clock skew`, () => {
    expect(STAMP_TOLERANCE_MS).toBe(2000);
    expect(stampedByFetch('2026-05-04T12:00:10', start)).toBe(true);
    expect(stampedByFetch('2026-05-04T12:00:05', start)).toBe(true);
    expect(stampedByFetch('2026-05-04T12:00:03', start)).toBe(true);
  });

  it('does not count an earlier view, a missing one, or one it cannot parse', () => {
    expect(stampedByFetch('2026-05-04T12:00:02.999', start)).toBe(false);
    expect(stampedByFetch('2026-05-04T09:00:00', start)).toBe(false);
    expect(stampedByFetch(null, start)).toBe(false);
    expect(stampedByFetch('not a time', start)).toBe(false);
  });
});

describe('markedRead wording', () => {
  const hint = (id: number, reason: MarkedReadHint['reason']): MarkedReadHint => ({
    id, subject: 'S', from: 'Parent B', sentAt: '2026-05-04T12:00:00', viewedAt: null, reason,
  });

  it('counts one deliberate opening in the singular, with no "not requested" clause', () => {
    const one = [hint(100001, 'fetchUnreadBodies')];
    expect(markedReadNote(one)).toMatch(/1 inbox message \(ids 100001\)/);
    expect(markedReadNote(one)).not.toMatch(/NOT requested/);
    expect(markedReadWarning(one)).toMatch(/marked 1 inbox message READ/);
    expect(markedReadWarning(one)).not.toMatch(/NOT requested/);
  });

  it('names how many stamps were NOT requested, singular and plural', () => {
    const mixed = [hint(100001, 'fetchUnreadBodies'), hint(100002, 'unexpected')];
    expect(markedReadNote(mixed)).toMatch(/2 inbox messages \(ids 100001, 100002\).*1 of them was NOT requested/);
    expect(markedReadWarning(mixed)).toMatch(/marked 2 inbox messages READ.*1 of them was NOT requested: the list reported it as already read, but the fetch stamped it\./);
    const both = [hint(100001, 'unexpected'), hint(100002, 'unexpected')];
    expect(markedReadNote(both)).toMatch(/2 of them were NOT requested/);
    expect(markedReadWarning(both)).toMatch(/2 of them were NOT requested: the list reported them as already read, but the fetch stamped them\./);
  });
});
