import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, truncateSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { OFWClient } from '../../src/client.js';
import { registerMessageTools } from '../../src/tools/messages.js';
import * as syncModule from '../../src/sync.js';
import { NodeAttachmentIO } from '../../src/tools/attachments.js';
import { MAX_INLINE_BYTES } from '../../src/tools/delivery.js';
import type { AttachmentIO, ResolvedUpload } from '../../src/tools/attachments.js';
import { draftRevision } from '../../src/tools/draft-freshness.js';
import { isNaiveTimestamp } from '../../src/timestamps.js';
import { OFWCache } from '../../src/cache/node.js';
import { sampleMessageRow } from '../_fixtures.js';
import { CAN_ASK_CTX, NO_ELICIT_CTX, callConfirmed, callPreview } from './_confirm-helpers.js';
import type { GatedHandler } from './_confirm-helpers.js';
import { makeXlsx, xlsxSheetData, makeDocx, makePptx } from '../extract/_ooxml.js';
import { makePdf, showText } from '../extract/_pdf.js';
import type {
  CacheStore, MessageRow, DraftRow, UpsertAttachmentInput, AttachmentRow,
} from '../../src/cache/store.js';

// A test-side VIEW of a result, loose on purpose: results carry text, image
// and resource blocks plus isError/resultType, and handlers take the request
// context as a 2nd arg. Every block field is typed present so assertions can
// read whichever one the case expects without narrowing first.
type ContentBlock = {
  type: string;
  text: string;
  data: string;
  mimeType: string;
  resource: { uri: string; mimeType: string; text: string; blob: string };
};
type ToolHandler = (
  args: Record<string, unknown>,
  ctx?: unknown,
) => Promise<{ content: ContentBlock[]; isError?: boolean; resultType?: string }>;

let handlers: Map<string, ToolHandler>;
let tmpDir: string;

// The message tools take an injected async CacheStore + AttachmentIO. Tests
// back the cache with an in-memory `:memory:` OFWCache and drive the disk
// AttachmentIO against real tmp dirs, then seed/assert cache state through the
// synchronous OFWCacheCore (`cache.core`) so the existing test bodies stay
// synchronous.
let cache: OFWCache;
const cacheProvider = (): CacheStore => cache;
const attachmentIO = new NodeAttachmentIO();

// Synchronous cache helpers over the in-memory core — preserve the old
// free-function call sites in the test bodies.
const upsertMessage = (row: MessageRow): void => cache.core.upsertMessage(row);
const upsertDraft = (row: DraftRow): void => cache.core.upsertDraft(row);
const getMessage = (id: number): MessageRow | null => cache.core.getMessage(id);
const setMeta = (key: string, value: string): void => cache.core.setMeta(key, value);
const getDraft = (id: number): DraftRow | null => cache.core.getDraft(id);
const upsertAttachmentForMessage = (input: UpsertAttachmentInput): void => cache.core.upsertAttachmentForMessage(input);
const listAttachmentsForMessage = (messageId: number): AttachmentRow[] => cache.core.listAttachmentsForMessage(messageId);

function makeClient(returnValue: unknown) {
  const c = new OFWClient();
  vi.spyOn(c, 'request').mockResolvedValue(returnValue);
  return c;
}

function setup(client: OFWClient) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  handlers = new Map();
  vi.spyOn(server, 'registerTool').mockImplementation((name: string, _config: unknown, cb: unknown) => {
    handlers.set(name, cb as ToolHandler);
    return undefined as never;
  });
  registerMessageTools(server, client, cacheProvider, attachmentIO);
}

function setupWithClient(client: OFWClient): Map<string, ToolHandler> {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  const localHandlers = new Map<string, ToolHandler>();
  vi.spyOn(server, 'registerTool').mockImplementation((name: string, _config: unknown, cb: unknown) => {
    localHandlers.set(name, cb as ToolHandler);
    return undefined as never;
  });
  registerMessageTools(server, client, cacheProvider, attachmentIO);
  return localHandlers;
}

let prevAttachmentsDir: string | undefined;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'ofw-tools-'));
  cache = OFWCache.open(':memory:');
  // Downloads are confined to the attachments dir; point it at this test's
  // scratch dir so saveTo paths under tmpDir are allowed and nothing escapes.
  prevAttachmentsDir = process.env.OFW_ATTACHMENTS_DIR;
  process.env.OFW_ATTACHMENTS_DIR = tmpDir;
});

afterEach(() => {
  cache.close();
  vi.restoreAllMocks();
  rmSync(tmpDir, { recursive: true, force: true });
  if (prevAttachmentsDir === undefined) delete process.env.OFW_ATTACHMENTS_DIR;
  else process.env.OFW_ATTACHMENTS_DIR = prevAttachmentsDir;
});

describe('ofw_list_message_folders', () => {
  it('calls messageFolders with includeFolderCounts=true', async () => {
    const folders = [{ id: 1, name: 'Inbox', unreadCount: 2 }];
    const client = makeClient(folders);
    setup(client);

    const result = await handlers.get('ofw_list_message_folders')!({});

    expect(client.request).toHaveBeenCalledWith(
      'GET',
      '/pub/v1/messageFolders?includeFolderCounts=true'
    );
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.folders).toEqual(folders);
    // Fetched live, so it is current by construction — and says so, rather
    // than leaving the caller to guess whether these counts are cached.
    expect(parsed.freshness.source).toBe('live');
    expect(parsed.freshness.staleness).toBe('fresh');
  });
});

describe('ofw_sync_messages', () => {
  const folders = {
    systemFolders: [
      { id: '111', folderType: 'INBOX' },
      { id: '222', folderType: 'SENT_MESSAGES' },
      { id: '333', folderType: 'DRAFTS' },
    ],
  };
  // The live shape of a brand-new UNREAD inbox message. Placeholders only.
  const liveUnread = {
    id: 100001, subject: 'Pickup time', author: { name: 'Parent B' }, date: { dateTime: '2026-05-04T12:00:00' },
    read: false, showNeverViewed: false, recipients: [],
  };
  const serve = (detail: unknown) => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return folders;
      if (path.includes('folders=111') && path.includes('page=1&')) return { data: [liveUnread] };
      if (path.includes('folders=')) return { data: [] };
      return detail;
    });
    return { client, spy };
  };

  it('a plain sync never opens a new unread message — it reports it in newMessages, LAST', async () => {
    const { client, spy } = serve({ body: 'never fetched' });
    setup(client);

    const result = await handlers.get('ofw_sync_messages')!({});
    const text = result.content[0].text as string;
    const parsed = JSON.parse(text);

    expect(spy).not.toHaveBeenCalledWith('GET', '/pub/v3/messages/100001');
    expect(getMessage(100001)!.body).toBeNull();
    expect(parsed.newMessages).toEqual([
      { id: 100001, folder: 'inbox', from: 'Parent B', subject: 'Pickup time', sentAt: '2026-05-04T12:00:00-04:00', sentAtDisplay: 'Mon, May 4, 2026, 12:00 PM EDT', read: false, bodyFetched: false },
    ]);
    expect(parsed.newUnreadInbox.map((u: { id: number; from: string }) => [u.id, u.from])).toEqual([[100001, 'Parent B']]);
    expect(parsed.markedReadCount).toBe(0);
    expect(parsed).not.toHaveProperty('markedRead');
    expect(parsed).not.toHaveProperty('warning');
    // Counts before the array; the array is the last key.
    const keys = Object.keys(parsed);
    expect(keys.at(-1)).toBe('newMessages');
    expect(keys.indexOf('newMessagesTotal')).toBeLessThan(keys.indexOf('newMessages'));
    expect(keys.indexOf('newMessagesTruncated')).toBeLessThan(keys.indexOf('newMessages'));
    expect(text.indexOf('"newMessagesTotal"')).toBeLessThan(text.indexOf('"newMessages"'));
  });

  it('fetchUnreadBodies:true opens it and leads the response with a warning and markedRead', async () => {
    const { client, spy } = serve({ body: 'hello', recipients: [] });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true })).content[0].text);

    expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/100001');
    expect(Object.keys(parsed)[0]).toBe('warning');
    expect(parsed.warning).toMatch(/co-parent can see/);
    expect(parsed.markedReadCount).toBe(1);
    expect(parsed.markedRead).toEqual([expect.objectContaining({ id: 100001, from: 'Parent B', reason: 'fetchUnreadBodies' })]);
    expect(parsed.newUnreadInbox).toEqual([expect.objectContaining({ id: 100001, bodyFetched: true })]);
    expect(parsed.newMessages).toEqual([expect.objectContaining({ id: 100001, read: false, bodyFetched: true })]);
  });

  it('its description promises the never-marks-read guarantee and names the new fields', () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const configs = new Map<string, { description: string }>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown) => {
      configs.set(name, config as { description: string });
      return undefined as never;
    });
    registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);
    const description = configs.get('ofw_sync_messages')!.description;
    expect(description).toMatch(/NEVER marks a message read unless fetchUnreadBodies/);
    expect(description).toMatch(/newMessages/);
    expect(description).toMatch(/markedRead/);
  });

  it('syncs all folders by default and returns counts plus unread hint', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        systemFolders: [
          { id: '111', folderType: 'INBOX' },
          { id: '222', folderType: 'SENT_MESSAGES' },
          { id: '333', folderType: 'DRAFTS' },
        ],
      })
      // drafts run first now, then inbox (1 new + empty page), then sent
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [{
        id: 1, subject: 'New', from: { name: 'Alice' }, date: { dateTime: '2026-05-04T12:00:00Z' },
        showNeverViewed: true, recipients: [],
      }] })
      .mockResolvedValueOnce({ data: [] })
      .mockResolvedValueOnce({ data: [] });

    setup(client);
    const result = await handlers.get('ofw_sync_messages')!({});
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.synced).toEqual({ inbox: 1, sent: 0, drafts: 0 });
    expect(parsed.newUnreadInbox).toHaveLength(1);
    expect(parsed.note).toMatch(/unread inbox/);
    // Unbounded by default (no OFW_SYNC_MAX_REQUESTS / maxRequests) → complete.
    expect(parsed.done).toBe(true);
  });

  it('honours a maxRequests budget: pauses with done:false and a continuation note', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        systemFolders: [
          { id: '111', folderType: 'INBOX' },
          { id: '222', folderType: 'SENT_MESSAGES' },
          { id: '333', folderType: 'DRAFTS' },
        ],
      })
      // inbox page 1 with two new items — the detail fetch is denied by the
      // budget (maxRequests=2: resolveFolderIds + one list page).
      .mockResolvedValueOnce({ data: [
        { id: 1, subject: 'A', from: { name: 'Alice' }, date: { dateTime: '2026-05-04T12:00:00Z' }, showNeverViewed: false, recipients: [] },
        { id: 2, subject: 'B', from: { name: 'Alice' }, date: { dateTime: '2026-05-04T12:00:00Z' }, showNeverViewed: false, recipients: [] },
      ] });

    setup(client);
    const result = await handlers.get('ofw_sync_messages')!({ folders: ['inbox'], deep: true, maxRequests: 2 });
    const parsed = JSON.parse(result.content[0].text);

    expect(parsed.done).toBe(false);
    expect(parsed.note).toMatch(/call ofw_sync_messages again/i);
  });
});

describe('ofw_sync_messages — pendingUnread lists every still-unread inbox message (#475)', () => {
  const folders = {
    systemFolders: [
      { id: '111', folderType: 'INBOX' },
      { id: '222', folderType: 'SENT_MESSAGES' },
      { id: '333', folderType: 'DRAFTS' },
    ],
  };
  const liveUnread = {
    id: 200001, subject: 'Re: Response Requested', author: { name: 'Parent B' }, date: { dateTime: '2026-12-10T16:28:00' },
    read: false, showNeverViewed: false, recipients: [], preview: 'first lines of the body',
  };
  // Serve one inbox page holding `inboxItems`; every other list is empty.
  const serve = (inboxItems: unknown[], detail: unknown = { body: 'opened', recipients: [] }) => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return folders;
      if (path.includes('folders=111') && path.includes('page=1&')) return { data: inboxItems };
      if (path.includes('folders=')) return { data: [] };
      return detail;
    });
    return { client, spy };
  };
  const detailGets = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(([, path]) => typeof path === 'string' && path.startsWith('/pub/v3/messages/'));

  it('a message cached unread by sync N is still reported on sync N+1, N+2 — with no extra request', async () => {
    const first = serve([liveUnread]);
    setup(first.client);
    const n = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(n.pendingUnread.map((p: { id: number }) => p.id)).toEqual([200001]);

    for (let i = 0; i < 2; i++) {
      const later = serve([liveUnread]);
      setup(later.client);
      const text = (await handlers.get('ofw_sync_messages')!({})).content[0].text as string;
      const parsed = JSON.parse(text);
      // Not new on this call, so the new-this-call fields are empty…
      expect(parsed.newMessages).toEqual([]);
      expect(parsed.newUnreadInbox).toEqual([]);
      // …but the still-unread message is reported all the same.
      expect(parsed.pendingUnreadCount).toBe(1);
      expect(parsed.pendingUnreadTruncated).toBe(false);
      expect(parsed.pendingUnread).toEqual([{
        id: 200001, from: 'Parent B', subject: 'Re: Response Requested',
        sentAt: '2026-12-10T16:28:00-05:00', sentAtDisplay: 'Thu, Dec 10, 2026, 4:28 PM EST',
        unreadFor: expect.stringMatching(/^\d+(m|h|d \d+h)$/),
        firstSeenByServerAt: expect.any(String), firstSeenByServerAtDisplay: expect.any(String),
      }]);
      expect(parsed.note).toMatch(/UNREAD INBOX: 1 message is still unread/);
      // Nothing opened, nothing marked read.
      expect(detailGets(later.spy)).toEqual([]);
      expect(parsed.markedReadCount).toBe(0);
      expect(parsed).not.toHaveProperty('markedRead');
      expect(getMessage(200001)!.body).toBeNull();
      // Counts first, arrays last: pendingUnread just before newMessages.
      const keys = Object.keys(parsed);
      expect(keys.slice(0, 2)).toEqual(['pendingUnreadCount', 'pendingUnreadTruncated']);
      expect(keys.slice(-2)).toEqual(['pendingUnread', 'newMessages']);
      expect(text.indexOf('"pendingUnreadCount"')).toBeLessThan(text.indexOf('"pendingUnread":'));
    }
  });

  it('carries subject, sender and time only — never a body or a preview', async () => {
    const { client } = serve([liveUnread]);
    setup(client);
    const text = (await handlers.get('ofw_sync_messages')!({})).content[0].text as string;
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed.pendingUnread[0]).sort()).toEqual([
      'firstSeenByServerAt', 'firstSeenByServerAtDisplay', 'from', 'id', 'sentAt', 'sentAtDisplay', 'subject', 'unreadFor',
    ]);
    expect(text).not.toContain('first lines of the body');
  });

  it('an unread message an EARLIER sync cached is listed even when this sync sees nothing new', async () => {
    upsertMessage(sampleMessageRow({
      id: 7, folder: 'inbox', subject: 'Old unread', fromUser: '', sentAt: '2026-12-01T09:00:00',
      body: null, fetchedBodyAt: null, recipients: [], listData: { read: false, author: { name: 'Parent B' } },
    }));
    // Read and sent rows never appear.
    upsertMessage(sampleMessageRow({ id: 8, folder: 'inbox', subject: 'Read', body: 'b', fetchedBodyAt: '2026-12-01T10:00:00Z' }));
    upsertMessage(sampleMessageRow({ id: 9, folder: 'inbox', subject: 'Read on web', body: null, fetchedBodyAt: null, listData: { read: true } }));
    upsertMessage(sampleMessageRow({ id: 10, folder: 'sent', subject: 'Mine', body: 'b', recipients: [{ userId: 1, name: 'B', viewedAt: null }] }));
    const { client, spy } = serve([]);
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(parsed.newMessages).toEqual([]);
    expect(parsed.pendingUnreadCount).toBe(1);
    expect(parsed.pendingUnread).toEqual([expect.objectContaining({ id: 7, from: 'Parent B', subject: 'Old unread' })]);
    expect(detailGets(spy)).toEqual([]);
  });

  it('drops out once read — in the web app (the list flag flips) or through ofw_get_message', async () => {
    const first = serve([liveUnread, { ...liveUnread, id: 200002, subject: 'Second', date: { dateTime: '2026-12-11T09:00:00' } }]);
    setup(first.client);
    expect(JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text).pendingUnreadCount).toBe(2);

    // 200001 read in the web app: the next list reports read:true.
    const second = serve([{ ...liveUnread, read: true }, { ...liveUnread, id: 200002, subject: 'Second', date: { dateTime: '2026-12-11T09:00:00' } }]);
    setup(second.client);
    const afterWeb = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(afterWeb.pendingUnread.map((p: { id: number }) => p.id)).toEqual([200002]);
    expect(afterWeb.markedReadCount).toBe(0);

    // 200002 read through ofw_get_message (which records fetchedBodyAt).
    const row = getMessage(200002)!;
    upsertMessage({ ...row, body: 'read here', fetchedBodyAt: '2026-12-12T08:00:00Z' });
    const third = serve([]);
    setup(third.client);
    const afterGet = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(afterGet.pendingUnreadCount).toBe(0);
    expect(afterGet.pendingUnread).toEqual([]);
    expect(afterGet.note ?? '').not.toMatch(/UNREAD INBOX/);
  });

  it('is capped, newest first, with the real count and a truncation flag ahead of the array', async () => {
    for (let i = 1; i <= 52; i++) {
      upsertMessage(sampleMessageRow({
        id: 300000 + i, folder: 'inbox', subject: `U${i}`, sentAt: `2026-11-${String(Math.ceil(i / 2)).padStart(2, '0')}T${i % 2 === 0 ? '10' : '09'}:00:00`,
        body: null, fetchedBodyAt: null, recipients: [], listData: { read: false },
      }));
    }
    const { client } = serve([]);
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(parsed.pendingUnreadCount).toBe(52);
    expect(parsed.pendingUnreadTruncated).toBe(true);
    expect(parsed.pendingUnread).toHaveLength(50);
    expect(parsed.pendingUnread[0].id).toBe(300052);
    expect(parsed.note).toMatch(/UNREAD INBOX: 52 messages are still unread/);
  });

  it('newUnreadInbox is new-this-call only; unreadInbox survives as a deprecated alias (#476)', async () => {
    const { client } = serve([liveUnread]);
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(parsed.newUnreadInbox.map((u: { id: number }) => u.id)).toEqual([200001]);
    expect(parsed.unreadInbox).toEqual(parsed.newUnreadInbox);
    expect(parsed.note).toMatch(/^1 NEW unread inbox message cached by this sync without its body \(newUnreadInbox\)\. This is not every unread message: see pendingUnread\./);
    expect(syncModule.unreadInboxNote(2)).toMatch(/^2 NEW unread inbox messages cached by this sync without bodies/);
  });

  it('the description points at pendingUnread as the whole unread picture', () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const configs = new Map<string, { description: string }>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown) => {
      configs.set(name, config as { description: string });
      return undefined as never;
    });
    registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);
    const description = configs.get('ofw_sync_messages')!.description;
    expect(description).toMatch(/pendingUnread lists EVERY inbox message still unread/);
    expect(description).toMatch(/NOT the whole unread picture/);
    expect(description).toMatch(/newUnreadInbox lists only the NEW inbox messages/);
    expect(description).toMatch(/unreadInbox is a deprecated alias/);
  });
});

describe('ofw_list_messages (cache-backed)', () => {
  it('returns cached messages for the inbox folder name', async () => {
    upsertMessage({
      id: 1, folder: 'inbox', subject: 'Hi', fromUser: 'Alice',
      sentAt: '2026-05-04T12:00:00Z', recipients: [], body: 'b',
      fetchedBodyAt: '2026-05-04T12:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const result = await handlers.get('ofw_list_messages')!({ folderId: 'inbox' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].id).toBe(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('REFUSES to report emptiness from an unverified cache', async () => {
    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_list_messages')!({ folderId: 'inbox' });
    const parsed = JSON.parse(result.content[0].text);
    // The old shape — `messages: []` alongside a freshness warning — is
    // indistinguishable from a verified "nothing matched" and is exactly what
    // let a stale cache be narrated as an absence.
    expect(result.isError).toBe(true);
    expect(parsed.messages).toBeUndefined();
    expect(parsed.result).toBe('UNVERIFIED_EMPTY');
    expect(parsed.complete).toBe(false);
    expect(parsed.remedy).toMatch(/ofw_sync_messages/);
  });

  // Issue #453: every OFW folder, not just inbox/sent. Placeholder ids/names.
  const LIVE_FOLDERS = {
    systemFolders: [
      { id: 101, name: 'Inbox', folderType: 'INBOX' },
      { id: 103, name: 'Drafts', folderType: 'DRAFTS' },
      { id: 104, name: 'Sent', folderType: 'SENT_MESSAGES' },
      { id: 105, name: 'Archived', folderType: 'TRASH' },
    ],
    userFolders: [{ id: 201, name: 'School' }, { id: 202 }],
  };
  const folderItem = (id: number, over: Record<string, unknown> = {}) => ({
    id, subject: `Subject ${id}`, date: { dateTime: '2026-11-02T18:30:00' }, author: { name: 'Parent A' },
    showNeverViewed: false, read: false, preview: 'body text that must not appear', recipients: [], ...over,
  });
  function folderClient(...pages: unknown[]): OFWClient {
    const c = new OFWClient();
    const spy = vi.spyOn(c, 'request').mockResolvedValueOnce(LIVE_FOLDERS);
    for (const p of pages) spy.mockResolvedValueOnce(p);
    return c;
  }

  it('rejects a folder id OFW does not have as an error, not as an empty result', async () => {
    const client = folderClient();
    setup(client);
    const result = await handlers.get('ofw_list_messages')!({ folderId: '42' });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('INVALID_FOLDER');
    expect(parsed.reason).toMatch(/no OurFamilyWizard folder/);
    expect(parsed.availableFolders).toContainEqual({ id: '201', name: 'School', folderType: null, user: true });
    expect(parsed.messages).toBeUndefined();
    // Only the folder list was read; no message page was requested.
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('names the tie when two folders share the requested name', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce({ userFolders: [{ id: 1, name: 'Dup' }, { id: 2, name: 'Dup' }] });
    setup(c);
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: 'dup' })).content[0].text);
    expect(parsed.result).toBe('INVALID_FOLDER');
    expect(parsed.reason).toMatch(/2 folders are named/);
    expect(parsed.availableFolders.map((f: { id: string }) => f.id)).toEqual(['1', '2']);
  });

  it('points the drafts folder at ofw_list_drafts', async () => {
    setup(folderClient());
    const result = await handlers.get('ofw_list_messages')!({ folderId: '103' });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('INVALID_FOLDER');
    expect(parsed.remedy).toMatch(/ofw_list_drafts/);
  });

  it('answers the inbox folder id from the cache, exactly like folderId:"inbox"', async () => {
    upsertMessage({ ...sampleMessageRow({ id: 7, folder: 'inbox', subject: 'Cached inbox' }) });
    upsertMessage({ ...sampleMessageRow({ id: 8, folder: 'sent', subject: 'Cached sent' }) });
    const client = folderClient();
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '101', autoRefresh: false })).content[0].text);
    expect(parsed.messages.map((m: { id: number }) => m.id)).toEqual([7]);
    expect(parsed.freshness.source).toBe('cache');
  });

  it('reads a user folder LIVE: one list page, no bodies, paging first', async () => {
    const client = folderClient({ data: [folderItem(5001), folderItem(5002, { read: true })] });
    setup(client);
    const result = await handlers.get('ofw_list_messages')!({ folderId: 'school', size: 2 });
    expect(result.isError).toBeUndefined();
    const text = result.content[0].text;
    const parsed = JSON.parse(text);
    expect(client.request).toHaveBeenCalledTimes(2);
    expect(client.request).toHaveBeenLastCalledWith('GET', '/pub/v3/messages?folders=201&page=1&size=2&sort=date&sortDirection=desc');
    expect(parsed.folder).toEqual({ id: '201', name: 'School', folderType: null, user: true });
    expect(parsed.complete).toBe(false);
    expect(parsed.hasMore).toBe(true);
    expect(parsed.nextPage).toBe(2);
    expect(parsed.returned).toBe(2);
    expect(parsed.freshness.source).toBe('live');
    expect(parsed.messages.map((m: { id: number; read: boolean }) => [m.id, m.read])).toEqual([[5001, false], [5002, true]]);
    expect(parsed.messages[0].sentAt).toBe('2026-11-02T18:30:00-05:00');
    expect(parsed.messages[0].folderName).toBe('School');
    expect(parsed.messages[0]).not.toHaveProperty('body');
    expect(text).not.toContain('must not appear');
    expect(parsed.note).toMatch(/ofw_get_message/);
    // State before bulk: every paging key precedes the array.
    expect(text.indexOf('"nextPage"')).toBeLessThan(text.indexOf('"messages"'));
    expect(text.indexOf('"freshness"')).toBeLessThan(text.indexOf('"messages"'));
    // A live folder read caches nothing.
    expect(getMessage(5001)).toBeNull();
  });

  it('calls a single short page complete and says so', async () => {
    setup(folderClient({ data: [folderItem(1)] }));
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '105' })).content[0].text);
    expect(parsed.complete).toBe(true);
    expect(parsed.hasMore).toBe(false);
    expect(parsed.nextPage).toBeNull();
    expect(parsed.completeNote).toBeUndefined();
    expect(parsed.folder.name).toBe('Archived');
  });

  it('says an empty live folder is empty, verified live', async () => {
    setup(folderClient({ data: [], metadata: { last: true } }));
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '201' })).content[0].text);
    expect(parsed.complete).toBe(true);
    expect(parsed.returned).toBe(0);
    expect(parsed.note).toMatch(/holds no messages/);
  });

  it('a later page is never complete, and a skipped item is reported', async () => {
    setup(folderClient({ data: [folderItem(3), { id: 'bad' }], metadata: { last: true, totalElements: 3 } }));
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '201', page: 2, size: 2, sort: 'oldest' })).content[0].text);
    expect(parsed.complete).toBe(false);
    expect(parsed.total).toBe(3);
    expect(parsed.skipped).toBe(1);
    expect(parsed.completeNote).toMatch(/page 2/);
    expect(parsed.completeNote).toMatch(/1 list item/);
  });

  it('caps a live page at 50, the size OFW is known to honour', async () => {
    const client = folderClient({ data: [] });
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '201', size: 500 })).content[0].text);
    expect(client.request).toHaveBeenLastCalledWith('GET', '/pub/v3/messages?folders=201&page=1&size=50&sort=date&sortDirection=desc');
    expect(parsed.size).toBe(50);
  });

  it('refuses since/until/q on a live folder rather than ignoring them', async () => {
    const client = folderClient();
    setup(client);
    const result = await handlers.get('ofw_list_messages')!({ folderId: '201', q: 'trip', since: '2026-01-01' });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('UNSUPPORTED_FILTER');
    expect(parsed.reason).toMatch(/since, q/);
    expect(client.request).toHaveBeenCalledTimes(1);
  });

  it('refuses unread on a live folder too (#477)', async () => {
    const client = folderClient();
    setup(client);
    const result = await handlers.get('ofw_list_messages')!({ folderId: '201', unread: true });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.result).toBe('UNSUPPORTED_FILTER');
    expect(parsed.reason).toMatch(/^unread is not supported/);
  });

  it('names an unnamed folder by id and a single filter in the singular', async () => {
    setup(folderClient());
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '202', until: '2026-01-01' })).content[0].text);
    expect(parsed.reason).toMatch(/^until is not supported for the "202" folder/);
  });

  it('labels an unnamed folder by id and counts several skipped items', async () => {
    setup(folderClient({ data: [{ id: 'x' }, { id: 'y' }] }));
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '202' })).content[0].text);
    expect(parsed.completeNote).toMatch(/2 list items carried no message id and were left out/);
    expect(parsed.note).toMatch(/"202" folder/);
  });

  it('a brief slice says it is one, with or without a total', async () => {
    const two = [folderItem(1), folderItem(2)];
    setup(folderClient({ data: two }));
    let parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '201', size: 2, view: 'brief' })).content[0].text);
    expect(parsed.data.at(-1)).toBe('-- 2 shown, more on page 2');
    setup(folderClient({ data: two, metadata: { totalElements: 5 } }));
    parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '201', size: 2, view: 'brief' })).content[0].text);
    expect(parsed.data.at(-1)).toBe('-- 2 of 5 shown');
  });

  it('answers a live folder as brief lines and full echoes without bodies', async () => {
    setup(folderClient({ data: [folderItem(5001)] }));
    const brief = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: '201', view: 'brief' })).content[0].text);
    expect(brief.data).toEqual(['Parent A: Subject 5001 — 2026-11-02T18:30:00-05:00 — unread']);

    setup(folderClient({ data: [folderItem(5001)] }));
    const fullText = (await handlers.get('ofw_list_messages')!({ folderId: '201', view: 'full' })).content[0].text;
    expect(JSON.parse(fullText).messages[0].listData.subject).toBe('Subject 5001');
    expect(fullText).not.toContain('must not appear');
  });

  it('filters by date range (since + until)', async () => {
    upsertMessage({
      id: 1, folder: 'inbox', subject: 'Feb msg', fromUser: 'A',
      sentAt: '2026-02-15T00:00:00Z', recipients: [], body: 'b',
      fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 2, folder: 'inbox', subject: 'Boston', fromUser: 'A',
      sentAt: '2026-03-01T09:48:58Z', recipients: [], body: 'b',
      fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 3, folder: 'inbox', subject: 'Apr msg', fromUser: 'A',
      sentAt: '2026-04-01T00:00:00Z', recipients: [], body: 'b',
      fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });

    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_list_messages')!({
      folderId: 'inbox', since: '2026-03-01', until: '2026-03-02',
    });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].subject).toBe('Boston');
    expect(parsed.total).toBe(1);
  });

  it('compares an offset or Z since/until as an instant against the naive-local sent_at', async () => {
    // OFW stores sent_at as naive Eastern wall clock. 23:31 ET on the 27th is
    // 03:31Z on the 28th; a raw string compare against a Z bound dropped it.
    upsertMessage({
      id: 1, folder: 'inbox', subject: 'Late', fromUser: 'A',
      sentAt: '2026-07-27T23:31:09', recipients: [], body: 'b',
      fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    setup(client);
    const list = async (args: Record<string, unknown>) =>
      JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: 'inbox', ...args })).content[0].text);

    // 22:00 ET on the 27th, written in UTC — the message is after it.
    expect((await list({ since: '2026-07-28T02:00:00Z' })).total).toBe(1);
    // The message's own sentAt, copied back out of a response (offset form).
    expect((await list({ since: '2026-07-27T23:31:09-04:00' })).total).toBe(1);
    // until is exclusive: the exact instant excludes it, one second later includes it.
    // (An empty result from an unverified cache is refused, not reported as [];
    // either way no message comes back.)
    expect((await list({ until: '2026-07-28T03:31:09Z' })).messages ?? []).toHaveLength(0);
    expect((await list({ until: '2026-07-28T03:31:10Z' })).total).toBe(1);
  });

  it('rejects a since/until that is not a date instead of string-comparing it', async () => {
    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_list_messages')!({ folderId: 'inbox', since: 'last tuesday' });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('INVALID_DATE');
    expect(parsed.reason).toMatch(/since/);
    expect(parsed.messages).toBeUndefined();

    const bad = await handlers.get('ofw_list_messages')!({ folderId: 'inbox', until: 'soon' });
    expect(JSON.parse(bad.content[0].text).reason).toMatch(/until/);
  });

  it('sort:"oldest" makes a TRUNCATED page hold the oldest messages, not a reshuffled newest page', async () => {
    // 25 messages across a wide range, read 5 at a time. The point of the
    // parameter is which 5 you get — re-sorting the returned page would give
    // back the same newest 5 in a different order, which is the non-fix.
    for (let i = 0; i < 25; i++) {
      upsertMessage(sampleMessageRow({
        id: 500 + i,
        folder: 'inbox',
        subject: `Msg ${i}`,
        sentAt: new Date(Date.parse('2025-10-01T00:00:00Z') + i * 86400000).toISOString(),
      }));
    }
    markFresh('inbox');
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const call = async (args: Record<string, unknown>) =>
      JSON.parse((await handlers.get('ofw_list_messages')!(args)).content[0].text);

    const oldest = await call({ folderId: 'inbox', since: '2025-10-01', until: '2025-11-14', size: 5, sort: 'oldest' });
    const newest = await call({ folderId: 'inbox', since: '2025-10-01', until: '2025-11-14', size: 5 });

    expect(oldest.total).toBe(25);
    expect(oldest.messages.map((m: { id: number }) => m.id)).toEqual([500, 501, 502, 503, 504]);
    // Disjoint from the default page — not the same rows in another order.
    expect(newest.messages.map((m: { id: number }) => m.id)).toEqual([524, 523, 522, 521, 520]);

    // Truncation is still reported honestly, and the order is named so the
    // caller can tell WHICH 5 of 25 these are.
    expect(oldest.sort).toBe('oldest');
    expect(oldest.complete).toBe(false);
    expect(oldest.note).toMatch(/oldest first/);
    expect(oldest.note).toMatch(/sort:"newest"/);
    // Omitting sort must not change what an existing caller sees.
    expect(newest.sort).toBe('newest');
    expect(newest.note).toMatch(/newest first/);
    // Paging in the requested order stays a partition: no gaps, no repeats.
    const page2 = await call({ folderId: 'inbox', since: '2025-10-01', until: '2025-11-14', size: 5, sort: 'oldest', page: 2 });
    expect(page2.messages.map((m: { id: number }) => m.id)).toEqual([505, 506, 507, 508, 509]);
    // Pure cache read throughout — sorting costs no OFW request.
    expect(spy).not.toHaveBeenCalled();
  });

  it('searches by q across subject and body', async () => {
    upsertMessage({
      id: 1, folder: 'inbox', subject: 'May trip to Boston with the Boys',
      fromUser: 'A', sentAt: '2026-03-01T09:48:58Z',
      recipients: [], body: 'planning', fetchedBodyAt: null,
      replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 2, folder: 'sent', subject: 'unrelated subject',
      fromUser: 'Me', sentAt: '2026-03-10T00:00:00Z',
      recipients: [], body: 'I am taking the boys to Boston', fetchedBodyAt: null,
      replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 3, folder: 'inbox', subject: 'Other thread',
      fromUser: 'A', sentAt: '2026-03-20T00:00:00Z',
      recipients: [], body: 'not related', fetchedBodyAt: null,
      replyToId: null, chainRootId: null, listData: {},
    });

    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_list_messages')!({ q: 'Boston' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.messages).toHaveLength(2);
    expect(parsed.total).toBe(2);
  });
});

describe('read-state reconciliation (bug: stale read flag vs viewedAt)', () => {
  // The reported record: an inbox message read via a body fetch, whose recipient
  // viewedAt is populated but whose once-scraped listData.read stayed false.
  const staleReadRow = (): MessageRow => ({
    id: 534973630, folder: 'inbox', subject: 'Re: Off-week message: 7/3 - 7/17',
    fromUser: 'Co-parent', sentAt: '2026-07-17T08:00:00',
    recipients: [{ userId: 2000001, name: 'Chris', viewedAt: '2026-07-17T08:37:57' }],
    body: 'body', fetchedBodyAt: '2026-07-17T12:37:57.957Z',
    replyToId: null, chainRootId: null,
    listData: { id: 534973630, read: false, showNeverViewed: true },
  });

  it('ofw_list_messages reports read:true once the message has been read on OFW', async () => {
    upsertMessage(staleReadRow());
    const client = new OFWClient();
    setup(client);
    // `full`, because the invariant under test is about the raw echo AGREEING
    // with the derived flag. On `compact` the echo is not emitted at all, so
    // there is nothing left to contradict — asserted separately below.
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: 'inbox', view: 'full' })).content[0].text);
    const msg = parsed.messages[0];
    expect(msg.read).toBe(true);
    // and the raw listData flags no longer contradict the recipient viewedAt
    expect(msg.listData.read).toBe(true);
    expect(msg.listData.showNeverViewed).toBe(false);
    expect(msg.recipients[0].viewedAt).toBe('2026-07-17T08:37:57-04:00');
    // the real account-holder id survived normalization (was 0 before the fix)
    expect(msg.recipients[0].userId).toBe(2000001);
  });

  it('the default view carries the derived read flag and no echo to contradict it', async () => {
    upsertMessage(staleReadRow());
    const client = new OFWClient();
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: 'inbox' })).content[0].text);
    const msg = parsed.messages[0];
    expect(msg.read).toBe(true);
    expect(msg).not.toHaveProperty('listData');
    // The reconciliation's whole purpose — one payload that cannot disagree
    // with itself — is reached on compact by removing the second opinion.
    expect(msg.recipients[0].viewedAt).toBe('2026-07-17T08:37:57-04:00');
  });

  it('ofw_get_message reports read:true for the same record', async () => {
    upsertMessage(staleReadRow());
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '534973630', view: 'full' })).content[0].text);
    expect(parsed.read).toBe(true);
    expect(parsed.listData.showNeverViewed).toBe(false);
    expect(spy).not.toHaveBeenCalled(); // inbox with a real view time isn't re-fetched
  });

  it('reports read:false for a genuinely unread inbox message', async () => {
    upsertMessage({
      id: 42, folder: 'inbox', subject: 'Unread', fromUser: 'Co-parent',
      sentAt: '2026-07-17T08:00:00',
      recipients: [{ userId: 2000001, name: 'Chris', viewedAt: null }],
      body: null, fetchedBodyAt: null, replyToId: null, chainRootId: null,
      listData: { id: 42, read: false, showNeverViewed: true },
    });
    const client = new OFWClient();
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: 'inbox', view: 'full' })).content[0].text);
    expect(parsed.messages[0].read).toBe(false);
    expect(parsed.messages[0].listData.showNeverViewed).toBe(true);
  });

  it('a resync of the stale list flags never flips a read message back to unread', async () => {
    // The cache holds a read message (viewedAt + fetchedBodyAt). A fresh sync
    // re-scrapes the list, which still carries the stale read:false / never-
    // viewed flags. Since read is derived from the persisted viewedAt /
    // fetchedBodyAt, the message stays read.
    upsertMessage(staleReadRow());
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (method: string, path: string) => {
      if (path.includes('/pub/v1/messageFolders')) {
        return { systemFolders: [
          { id: '1', folderType: 'INBOX' }, { id: '2', folderType: 'SENT_MESSAGES' }, { id: '3', folderType: 'DRAFTS' },
        ] };
      }
      if (path.includes('folders=1')) {
        // OFW re-serves the message with its (still stale) list flags.
        return { data: [{
          id: 534973630, subject: 'Re: Off-week message: 7/3 - 7/17',
          from: { name: 'Co-parent' }, date: { dateTime: '2026-07-17T08:00:00' },
          read: false, showNeverViewed: true, recipients: [],
        }] };
      }
      return { data: [] };
    });
    setup(client);
    await handlers.get('ofw_sync_messages')!({});
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: 'inbox' })).content[0].text);
    expect(parsed.messages[0].read).toBe(true);
  });
});

describe('ofw_list_drafts (cache-backed)', () => {
  it('returns cached drafts without touching OFW when verify:false', async () => {
    upsertDraft({
      id: 5, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const result = await handlers.get('ofw_list_drafts')!({ verify: false });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.drafts).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it('auto-verifies by default: an unverified cache triggers a drafts sync so ONE call answers server-confirmed', async () => {
    upsertDraft({
      id: 5, subject: 'stale subject', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      // syncAll: folder resolve, drafts list page, one draft detail.
      .mockResolvedValueOnce({ systemFolders: [
        { id: '1', folderType: 'INBOX' }, { id: '2', folderType: 'SENT_MESSAGES' }, { id: '3', folderType: 'DRAFTS' },
      ] })
      .mockResolvedValueOnce({ data: [{ id: 5, subject: 'server subject', date: { dateTime: '2026-05-04T12:00:00Z' } }] })
      .mockResolvedValueOnce({ subject: 'server subject', body: 'server body' });
    setup(client);

    const result = await handlers.get('ofw_list_drafts')!({});
    const parsed = JSON.parse(result.content[0].text);
    expect(spy).toHaveBeenCalled();
    expect(parsed.autoVerified).toBe(true);
    expect(parsed.drafts).toHaveLength(1);
    // The answer reflects the SERVER, not the stale cache, and says so.
    expect(parsed.drafts[0].subject).toBe('server subject');
    expect(parsed.drafts[0].serverConfirmed).toBe(true);
    expect(parsed.complete).toBe(true);
  });

  it('does not re-sync when the drafts cache is already verified-fresh', async () => {
    upsertDraft({
      id: 5, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00Z', listData: {},
    });
    setMeta('drafts_cache_status', 'fresh');
    const now = new Date().toISOString();
    setMeta('folder_verified_at:drafts', now);
    cache.core.setSyncState('drafts', { lastSyncAt: now, newestId: null, resumePage: null });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const result = await handlers.get('ofw_list_drafts')!({});
    const parsed = JSON.parse(result.content[0].text);
    expect(spy).not.toHaveBeenCalled();
    expect(parsed.autoVerified).toBeUndefined();
    expect(parsed.drafts).toHaveLength(1);
  });

  it('REFUSES to report "no drafts" from an unverified cache (verify:false)', async () => {
    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_list_drafts')!({ verify: false });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.drafts).toBeUndefined();
    expect(parsed.result).toBe('UNVERIFIED_EMPTY');
    expect(parsed.complete).toBe(false);
    expect(parsed.remedy).toMatch(/ofw_sync_messages|ofw_status/);
  });
});

describe('ofw_get_message (cache-first)', () => {
  it('returns cached message body without hitting OFW', async () => {
    upsertMessage({
      id: 42, folder: 'inbox', subject: 'Cached', fromUser: 'Alice',
      sentAt: '2026-05-04T12:00:00Z', recipients: [], body: 'cached-body',
      fetchedBodyAt: '2026-05-04T12:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '42' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.body).toBe('cached-body');
    expect(spy).not.toHaveBeenCalled();
  });

  it('falls through to OFW when row exists but body is NULL (lazy unread)', async () => {
    upsertMessage({
      id: 42, folder: 'inbox', subject: 'Unread', fromUser: 'Alice',
      sentAt: '2026-05-04T12:00:00Z', recipients: [], body: null,
      fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 42, body: 'fresh-body', subject: 'Unread', date: { dateTime: '2026-05-04T12:00:00Z' },
      from: { name: 'Alice' }, recipients: [],
    });
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '42' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.body).toBe('fresh-body');
    expect(getMessage(42)?.body).toBe('fresh-body');
  });

  it('stores a naive-local sentAt, not a UTC Z value, when the detail carries no date', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 98, body: 'b', subject: 'Undated', from: { name: 'Alice' }, recipients: [],
    });
    setup(client);
    await handlers.get('ofw_get_message')!({ messageId: '98' });
    // Same shape as every OFW-supplied sent_at, so since/until compare it correctly.
    expect(getMessage(98)?.sentAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?$/);
  });

  it('falls through to OFW when row is missing entirely', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 99, body: 'fresh-body', subject: 'New', date: { dateTime: '2026-05-04T12:00:00Z' },
      from: { name: 'Alice' }, recipients: [],
    });
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '99' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.body).toBe('fresh-body');
  });

  it('labels a live-fetched message "sent" when the detail folder id matches the persisted sent folder id', async () => {
    // Regression: previously a cache-miss live fetch hard-defaulted to 'inbox',
    // so a sent message came back mislabeled 'inbox' (and was then cached that
    // way, hiding it from ofw_get_unread_sent / a sent-scoped list).
    setMeta('sent_folder_id', '222');
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 490670431, subject: 'Re: Upcoming travel', body: 'flights booked',
      date: { dateTime: '2026-02-25T23:19:22Z' }, from: { name: 'Chris Hall' },
      recipients: [], folder: { id: 222, name: 'Sent' },
    });
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '490670431' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.folder).toBe('sent');
    expect(getMessage(490670431)?.folder).toBe('sent'); // cached with the right folder
  });

  it('labels a live-fetched message "inbox" when the detail folder id is not the sent folder', async () => {
    setMeta('sent_folder_id', '222');
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 700, subject: 'From co-parent', body: 'hi', date: { dateTime: '2026-02-25T00:00:00Z' },
      from: { name: 'Pat Doe' }, recipients: [], folder: { id: 111, name: 'Inbox' },
    });
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '700' });
    expect(JSON.parse(result.content[0].text).folder).toBe('inbox');
  });

  it('falls back to "inbox" when the detail omits a folder even though the sent id is known', async () => {
    setMeta('sent_folder_id', '222');
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 701, subject: 'No folder field', body: 'hi', date: { dateTime: '2026-02-25T00:00:00Z' },
      from: { name: 'Someone' }, recipients: [],
    });
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '701' });
    expect(JSON.parse(result.content[0].text).folder).toBe('inbox');
  });

  it('routes draft ids to the drafts cache (folder="drafts") even when the messages cache has a stale row for the same id', async () => {
    // This is the Bug 2 scenario: an earlier ofw_get_message call cached
    // the draft body as an inbox message. Then the user edits the draft
    // in the OFW UI; sync writes the new body to the drafts table. The
    // messages-table row is now stale. We must NOT return it.
    upsertMessage({
      id: 800, folder: 'inbox', subject: 'Stale subject', fromUser: '',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'OLD body',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null,
      listData: { date: { dateTime: '2026-05-01T00:00:00Z' } },
    });
    upsertDraft({
      id: 800, subject: 'Fresh subject', body: 'NEW body',
      recipients: [{ userId: 1, name: 'Co-parent', viewedAt: null }],
      replyToId: null,
      modifiedAt: '2026-05-04T12:00:00Z',
      listData: { date: { dateTime: '2026-05-04T12:00:00Z' } },
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '800' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.folder).toBe('drafts');
    expect(parsed.body).toBe('NEW body');
    expect(parsed.subject).toBe('Fresh subject');
    // A draft has no sender — it is unsent — and compact names the sender
    // `from` on every rung of this tool, drafts included.
    expect(parsed).not.toHaveProperty('fromUser');
    expect(parsed.from).toBeNull();
    expect(parsed.sentAt).toBe('2026-05-04T08:00:00-04:00');
    expect(parsed.fetchedBodyAt).toBe('2026-05-04T08:00:00-04:00');
    expect(parsed.chainRootId).toBeNull();
    // The drafts-table route doesn't hit OFW or the messages cache.
    expect(spy).not.toHaveBeenCalled();
  });

  it('carries OFW’s raw echo on `full` and omits it on the default view', async () => {
    upsertDraft({
      id: 802, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00Z',
      listData: { date: { dateTime: '2026-05-04T12:00:00Z' }, preview: 'b...' },
    });
    const client = new OFWClient();
    setup(client);
    const full = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '802', view: 'full' })).content[0].text);
    expect(full.listData).toMatchObject({ preview: 'b...' });
    // The drafts TABLE is the source of truth for a draft id, so on compact
    // the echo is dropped entirely rather than shipped as a second opinion.
    const compact = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '802' })).content[0].text);
    expect(compact).not.toHaveProperty('listData');
    expect(compact.body).toBe('b');
    expect(compact.revision).toBe(full.revision);
  });

  it('returns folder="drafts" even when no matching messages-table row exists', async () => {
    upsertDraft({
      id: 801, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00Z', listData: {},
    });
    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '801' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.folder).toBe('drafts');
    expect(parsed.body).toBe('b');
  });
});

// Helper: real OFW POST /pub/v3/messages returns a minimal `{entityId}`; the
// follow-up GET is what actually populates the cache. Most send_message tests
// just need a generic detail response to chain after the POST mock.
function sendMessageMocks(client: OFWClient, opts: {
  entityId: number;
  detail?: Partial<{
    subject: string; body: string;
    date: { dateTime: string }; from: { name: string };
    recipients: Array<{ user: { id: number; name: string }; viewed?: { dateTime: string } | null }>;
  }>;
}) {
  return vi.spyOn(client, 'request')
    .mockResolvedValueOnce({ entityId: opts.entityId })
    .mockResolvedValueOnce({
      id: opts.entityId,
      subject: opts.detail?.subject ?? 'subject',
      body: opts.detail?.body ?? 'body',
      date: opts.detail?.date ?? { dateTime: '2026-05-04T00:00:00Z' },
      from: opts.detail?.from ?? { name: 'Me' },
      recipients: opts.detail?.recipients ?? [],
    });
}

describe('ofw_send_message', () => {
  it('posts to /pub/v3/messages with correct payload', async () => {
    const client = new OFWClient();
    const spy = sendMessageMocks(client, { entityId: 200 });
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Re: pickup',
      body: 'I will be there at 3pm',
      recipientIds: [123],
    });

    expect(spy).toHaveBeenCalledWith('POST', '/pub/v3/messages', {
      subject: 'Re: pickup',
      body: 'I will be there at 3pm',
      recipientIds: [123],
      attachments: { myFileIDs: [] },
      draft: false,
      includeOriginal: false,
      replyToId: null,
    });
    // After POST, we GET to populate the cache from authoritative state.
    expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/200');
    expect(getMessage(200)?.folder).toBe('sent');
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe('text');
  });

  it('a POST that times out returns SEND_UNCONFIRMED telling the caller NOT to retry blindly', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockRejectedValueOnce(new Error('OFW API request timed out after 30000ms: POST /pub/v3/messages'));
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [1] });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('SEND_UNCONFIRMED');
    expect(parsed.mayHaveBeenDelivered).toBe(true);
    expect(parsed.sentMessageId).toBeNull();
    expect(parsed.reason).toMatch(/timed out/);
    expect(parsed.reason).toMatch(/MAY HAVE BEEN DELIVERED/);
    expect(parsed.remedy).toMatch(/Do NOT retry/);
    expect(parsed.remedy).toMatch(/ofw_sync_messages/);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('a network drop or 5xx on the POST is unconfirmed too', async () => {
    for (const err of [new TypeError('fetch failed'), new Error('OFW API error: 502 Bad Gateway for POST /pub/v3/messages')]) {
      const client = new OFWClient();
      vi.spyOn(client, 'request').mockRejectedValueOnce(err);
      setup(client);
      const result = await callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [1] });
      expect(JSON.parse(result.content[0].text).result).toBe('SEND_UNCONFIRMED');
    }
  });

  it('a definitive 4xx rejection of the POST still fails as a plain error (nothing went out)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockRejectedValueOnce(new Error('OFW API error: 400 Bad Request for POST /pub/v3/messages'));
    setup(client);
    await expect(callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [1] }))
      .rejects.toThrow(/400 Bad Request/);
  });

  it('a POST that succeeded but whose re-fetch failed reports the sent id as unconfirmed, not an error to retry', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 321 })
      .mockRejectedValueOnce(new Error('OFW API request timed out after 30000ms: GET /pub/v3/messages/321'));
    setup(client);
    const result = await callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [1] });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('SEND_UNCONFIRMED');
    expect(parsed.sentMessageId).toBe(321);
    expect(parsed.reason).toMatch(/accepted.*321/);
  });

  it('keeps the source draft when a send-by-draft POST times out', async () => {
    upsertDraft({
      id: 55, subject: 'Pickup', body: 'At 3', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      // Freshness guard re-reads the draft; server copy matches the cache.
      .mockResolvedValueOnce({ id: 55, subject: 'Pickup', body: 'At 3', recipients: [], date: { dateTime: '2026-05-04T12:00:00' } })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({ id: 55, subject: 'Pickup', body: 'At 3', recipients: [], date: { dateTime: '2026-05-04T12:00:00' } })
      .mockRejectedValueOnce(new Error('OFW API request timed out after 30000ms: POST /pub/v3/messages'));
    setup(client);
    const result = await callConfirmed(handlers.get('ofw_send_message')!, { draftId: 55, recipientIds: [1] });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.result).toBe('SEND_UNCONFIRMED');
    expect(parsed.draftRetained).toBe(true);
    expect(parsed.draftId).toBe(55);
    expect(spy).not.toHaveBeenCalledWith('DELETE', expect.anything(), expect.anything());
    expect(getDraft(55)).not.toBeNull();
  });

  it('does not delete a draft when draftId is not provided', async () => {
    const client = new OFWClient();
    const spy = sendMessageMocks(client, { entityId: 200 });
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Hello',
      body: 'World',
      recipientIds: [123],
    });

    // POST + GET, no DELETE.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).not.toHaveBeenCalledWith('DELETE', expect.anything(), expect.anything());
  });

  it('sends reply with replyToId and includeOriginal true to thread message history', async () => {
    const client = new OFWClient();
    const spy = sendMessageMocks(client, { entityId: 201 });
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Re: pickup',
      body: 'I will be there at 3pm',
      recipientIds: [123],
      replyToId: 55,
    });

    expect(spy).toHaveBeenCalledWith('POST', '/pub/v3/messages', {
      subject: 'Re: pickup',
      body: 'I will be there at 3pm',
      recipientIds: [123],
      attachments: { myFileIDs: [] },
      draft: false,
      includeOriginal: true,
      replyToId: 55,
    });
  });

  it('deletes the draft after sending when draftId is provided', async () => {
    upsertDraft({
      id: 42, subject: 'Hello', body: 'World', recipients: [], replyToId: null,
      modifiedAt: '2026-05-03T00:00:00Z', listData: {},
    });
    const c = new OFWClient();
    const spy = vi.spyOn(c, 'request')
      // Guard pre-read: the draft on OFW matches the cached base → FRESH.
      .mockResolvedValueOnce({ subject: 'Hello', body: 'World', recipients: [], replyToId: null, folder: { id: '3', name: 'Drafts' } })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({ subject: 'Hello', body: 'World', recipients: [], replyToId: null, folder: { id: '3', name: 'Drafts' } })
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 'Hello', body: 'World',
        date: { dateTime: '2026-05-04T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});

    const localHandlers = setupWithClient(c);

    const result = await callConfirmed(localHandlers.get('ofw_send_message')!, {
      subject: 'Hello',
      body: 'World',
      recipientIds: [123],
      draftId: 42,
    });

    // guard GET + POST + GET + DELETE
    expect(spy).toHaveBeenCalledTimes(4);
    expect(spy).toHaveBeenNthCalledWith(1, 'GET', '/pub/v3/messages/42');
    expect(spy).toHaveBeenNthCalledWith(2, 'POST', '/pub/v3/messages', {
      subject: 'Hello',
      body: 'World',
      recipientIds: [123],
      attachments: { myFileIDs: [] },
      draft: false,
      includeOriginal: false,
      replyToId: null,
    });
    expect(spy).toHaveBeenNthCalledWith(3, 'GET', '/pub/v3/messages/200');
    expect(spy).toHaveBeenNthCalledWith(4, 'DELETE', '/pub/v1/messages', expect.any(FormData));
    const deleteForm = spy.mock.calls[3][2] as FormData;
    expect(deleteForm.get('messageIds')).toBe('42');
    expect(result.content[0].text).toContain('"id":200');
    expect(result.content[0].text).toContain('"draftDeleted":true');
    expect(result.content[0].text).toContain('"sentMessageId":200');
  });
});

describe('ofw_send_message (thread-tip + cache write)', () => {
  it('rewrites replyToId to the latest sent reply in the chain', async () => {
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 142, folder: 'sent', subject: 'Re: Original', fromUser: 'Me',
      sentAt: '2026-05-02T00:00:00Z', recipients: [], body: 'first reply',
      fetchedBodyAt: '2026-05-02T00:01:00Z',
      replyToId: 100, chainRootId: 100, listData: {},
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 'Re: Original', body: 'second reply',
        date: { dateTime: '2026-05-03T00:00:00Z' }, from: { name: 'Me' },
        recipients: [{ user: { id: 1, name: 'Alice' }, viewed: null }],
      });
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Re: Original',
      body: 'second reply',
      recipientIds: [1],
      replyToId: 100,
    });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect(postCall).toBeDefined();
    expect((postCall![2] as { replyToId: number | null }).replyToId).toBe(142);
    expect(result.content[0].text).toMatch(/replyToId rewritten from 100 to 142/);

    const newRow = getMessage(200);
    expect(newRow?.chainRootId).toBe(100);
    expect(newRow?.replyToId).toBe(142);
    expect(newRow?.folder).toBe('sent');
    expect(newRow?.body).toBe('second reply');
  });

  it('does not rewrite when replyToId is the chain tip', async () => {
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 'Re: Original', body: 'reply',
        date: { dateTime: '2026-05-03T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Re: Original', body: 'reply', recipientIds: [1], replyToId: 100,
    });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { replyToId: number }).replyToId).toBe(100);
    expect(result.content[0].text).not.toMatch(/rewritten/);
  });

  it('passes through replyToId unchanged when parent not in cache', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 'Re: Unknown', body: 'reply',
        date: { dateTime: '2026-05-03T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Re: Unknown', body: 'reply', recipientIds: [1], replyToId: 999,
    });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { replyToId: number }).replyToId).toBe(999);
  });

  it('removes draft from cache when draftId is provided', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      // Guard pre-read matches the cached base.
      .mockResolvedValueOnce({ subject: 'Re', body: 'b', recipients: [], replyToId: null, folder: { id: '3', name: 'Drafts' } })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({ subject: 'Re', body: 'b', recipients: [], replyToId: null, folder: { id: '3', name: 'Drafts' } })
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 'Re', body: 'b', date: { dateTime: '2026-05-03T00:00:00Z' },
        from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce(null);

    upsertDraft({
      id: 50, subject: 'Re', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-05-03T00:00:00Z', listData: {},
    });
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Re', body: 'b', recipientIds: [1], draftId: 50,
    });

    expect(getDraft(50)).toBeNull();
  });

  it('falls back to data.id when OFW returns the legacy {id} shape on the POST response', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ id: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 's', body: 'b',
        date: { dateTime: '2026-05-03T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);
    await callConfirmed(handlers.get('ofw_send_message')!, { subject: 's', body: 'b', recipientIds: [1] });
    expect(getMessage(200)?.folder).toBe('sent');
  });

  it('does not refetch or write cache when POST returns neither id nor entityId', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ error: 'boom' });
    setup(client);
    await callConfirmed(handlers.get('ofw_send_message')!, { subject: 's', body: 'b', recipientIds: [1] });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('ofw_send_message with messageId (send-existing-draft)', () => {
  it('sends the SERVER draft by messageId alone, defaulting subject/body/recipientIds from it and deleting the draft after the confirmed send', async () => {
    upsertDraft({
      id: 519117394,
      subject: 'Re: Weekly of 5/15 - 5/22',
      body: 'Hi Pat,\n\nI adjusted some account settings on my end.',
      recipients: [{ userId: 2000002, name: 'Pat', viewedAt: null }],
      replyToId: null,
      modifiedAt: '2026-05-27T12:00:00Z',
      listData: {},
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      // Guard pre-read: the server copy matches the cached base → FRESH.
      .mockResolvedValueOnce({
        subject: 'Re: Weekly of 5/15 - 5/22',
        body: 'Hi Pat,\n\nI adjusted some account settings on my end.',
        recipients: [{ user: { userId: 2000002, name: 'Pat' }, viewed: null }],
        replyToId: null,
        folder: { id: '3', name: 'Drafts' },
      })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({
        subject: 'Re: Weekly of 5/15 - 5/22',
        body: 'Hi Pat,\n\nI adjusted some account settings on my end.',
        recipients: [{ user: { userId: 2000002, name: 'Pat' }, viewed: null }],
        replyToId: null,
        folder: { id: '3', name: 'Drafts' },
      })
      .mockResolvedValueOnce({ entityId: 519117514 })
      .mockResolvedValueOnce({
        id: 519117514,
        subject: 'Re: Weekly of 5/15 - 5/22',
        body: 'Hi Pat,\n\nI adjusted some account settings on my end.',
        date: { dateTime: '2026-05-28T09:03:28Z' },
        from: { name: 'Me' },
        recipients: [{ user: { userId: 2000002, name: 'Pat' }, viewed: null }],
      })
      .mockResolvedValueOnce({});
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_send_message')!, { messageId: 519117394 });

    // The content posted is the SERVER draft's — no body re-supply.
    expect(spy).toHaveBeenNthCalledWith(1, 'GET', '/pub/v3/messages/519117394');
    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect(postCall![2]).toEqual({
      subject: 'Re: Weekly of 5/15 - 5/22',
      body: 'Hi Pat,\n\nI adjusted some account settings on my end.',
      recipientIds: [2000002],
      attachments: { myFileIDs: [] },
      draft: false,
      includeOriginal: false,
      replyToId: null,
    });

    const deleteCall = spy.mock.calls.find((c) => c[0] === 'DELETE');
    expect(deleteCall).toBeDefined();
    const form = deleteCall![2] as FormData;
    expect(form.get('messageIds')).toBe('519117394');

    expect(getDraft(519117394)).toBeNull();
    expect(getMessage(519117514)?.folder).toBe('sent');
    expect(result.content[0].text).toContain('"id":519117514');
    // The structured verdict the caller keys off.
    expect(result.content[0].text).toContain('"sentMessageId":519117514');
    expect(result.content[0].text).toContain('"draftDeleted":true');
    expect(result.content[0].text).toContain('"previousId":519117394');
  });

  it('sends the SERVER version, not the stale cached one, when only metadata drifted', async () => {
    // The cache is behind on nothing substantive, but the SERVER body is what
    // must go out — the guard read it, so the send uses it directly.
    upsertDraft({
      id: 60, subject: 'S', body: 'server body', recipients: [], replyToId: 100,
      modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    // Server copy: OFW POSITIVELY dropped the reply link (inReplyTo null,
    // showContext false) — metadata-only drift → FRESH, and OFW's answer stands.
    const dropped = { subject: 'S', body: 'server body', recipients: [], replyToId: null, inReplyTo: null, showContext: false, folder: { id: '3', name: 'Drafts' } };
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(dropped)
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(dropped)
      .mockResolvedValueOnce({ entityId: 61 })
      .mockResolvedValueOnce({
        id: 61, subject: 'S', body: 'server body',
        date: { dateTime: '2026-05-02T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_send_message')!, { messageId: 60, recipientIds: [7] });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    const sent = postCall![2] as { body: string; replyToId: number | null };
    expect(sent.body).toBe('server body');
    // The SERVER's replyToId (null after OFW's normalization) governs, not the
    // cached row's stale 100.
    expect(sent.replyToId).toBeNull();
    expect(result.content[0].text).toMatch(/treated as current for this send/);
  });

  it('keeps the cached reply target when the server detail does not echo the linkage', async () => {
    // A bare `replyToId: null` with no inReplyTo/showContext is OFW's normal
    // shape on threaded items — not evidence the link is gone. The send must
    // thread to the draft's known target, never go out as a new conversation.
    upsertDraft({
      id: 62, subject: 'Re: S', body: 'reply body', recipients: [], replyToId: 100,
      modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const silent = { subject: 'Re: S', body: 'reply body', recipients: [], replyToId: null, folder: { id: '3', name: 'Drafts' } };
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(silent)
      .mockResolvedValueOnce(silent)
      .mockResolvedValueOnce({ entityId: 63 })
      .mockResolvedValueOnce({
        id: 63, subject: 'Re: S', body: 'reply body', inReplyTo: 100, showContext: true,
        date: { dateTime: '2026-05-02T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_send_message')!, { draftId: 62, recipientIds: [7] });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { replyToId: number | null }).replyToId).toBe(100);
    const text = result.content[0].text;
    const out = JSON.parse(text.slice(text.indexOf('{')));
    expect(out.threaded).toBe(true);
    // Nothing drifted once both sides apply the same rule, so no metadata note.
    expect(result.content[0].text).not.toMatch(/treated as current/);
  });

  it('uses provided fields as overrides on top of the server draft', async () => {
    upsertDraft({
      id: 50,
      subject: 'Cached subject',
      body: 'Cached body',
      recipients: [{ userId: 1, name: 'A', viewedAt: null }],
      replyToId: null,
      modifiedAt: '2026-05-01T00:00:00Z',
      listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        subject: 'Cached subject', body: 'Cached body',
        recipients: [{ user: { userId: 1, name: 'A' }, viewed: null }],
        replyToId: null, folder: { id: '3', name: 'Drafts' },
      })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({
        subject: 'Cached subject', body: 'Cached body',
        recipients: [{ user: { userId: 1, name: 'A' }, viewed: null }],
        replyToId: null, folder: { id: '3', name: 'Drafts' },
      })
      .mockResolvedValueOnce({ entityId: 99 })
      .mockResolvedValueOnce({
        id: 99, subject: 'Overridden subject', body: 'Cached body',
        date: { dateTime: '2026-05-02T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, { messageId: 50, subject: 'Overridden subject' });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    const sent = postCall![2] as { subject: string; body: string; recipientIds: number[] };
    expect(sent.subject).toBe('Overridden subject');
    expect(sent.body).toBe('Cached body');
    expect(sent.recipientIds).toEqual([1]);
  });

  it('REFUSES (STALE_DRAFT) when the draft is not in the local cache and no expectedRevision is supplied — no send, nothing deleted', async () => {
    const client = new OFWClient();
    // Only the guard pre-read fires; the send must not.
    const spy = vi.spyOn(client, 'request').mockResolvedValue({
      subject: 'Server-only draft', body: 'server body', recipients: [], replyToId: null,
      folder: { id: '3', name: 'Drafts' },
    });
    setup(client);

    const result = await handlers.get('ofw_send_message')!({ messageId: 99999 }, NO_ELICIT_CTX);
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.error).toBe('STALE_DRAFT');
    // The refusal carries the server content, so nothing is lost.
    expect(parsed.serverBody).toBe('server body');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/99999');
  });

  it('REFUSES (MISSING_DRAFT) when the draft is gone from OFW — it may already have been sent', async () => {
    upsertDraft({
      id: 70, subject: 'S', body: 'B', recipients: [], replyToId: null,
      modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockRejectedValue(new Error('OFW API error: 404 Not Found'));
    setup(client);

    const result = await handlers.get('ofw_send_message')!({ messageId: 70 }, NO_ELICIT_CTX);
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.error).toBe('MISSING_DRAFT');
    expect(parsed.reason).toMatch(/sent or deleted elsewhere/);
    // No POST went out — a missing draft must never become a double-send.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(getDraft(70)).not.toBeNull();
  });

  it('errors when neither messageId nor the required fields are provided', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({});
    setup(client);

    await expect(callConfirmed(handlers.get('ofw_send_message')!, {}))
      .rejects.toThrow(/subject|body|recipient/i);
    expect(spy).not.toHaveBeenCalled();
  });

  it('still accepts the legacy call shape (all three fields, no messageId)', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 700 })
      .mockResolvedValueOnce({
        id: 700, subject: 's', body: 'b',
        date: { dateTime: '2026-05-04T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, { subject: 's', body: 'b', recipientIds: [1] });
    expect(spy).toHaveBeenCalledTimes(2); // POST + GET, no DELETE
  });

  it('errors when messageId and draftId are both set to different ids', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({});
    setup(client);
    await expect(callConfirmed(handlers.get('ofw_send_message')!, { messageId: 1, draftId: 2 }))
      .rejects.toThrow(/refer to different drafts/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('propagates the draft\'s replyToId so a reply-draft sent via messageId still threads', async () => {
    // The parent inbox message anchors the thread; the draft was saved as
    // a reply to it. Without propagation the sent message becomes a new
    // top-level conversation in OFW.
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    upsertDraft({
      id: 42,
      subject: 'Re: Original',
      body: 'reply body',
      recipients: [{ userId: 1, name: 'Alice', viewedAt: null }],
      replyToId: 100,
      modifiedAt: '2026-05-02T00:00:00Z',
      listData: {},
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        subject: 'Re: Original', body: 'reply body',
        recipients: [{ user: { userId: 1, name: 'Alice' }, viewed: null }],
        replyToId: 100, folder: { id: '3', name: 'Drafts' },
      })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({
        subject: 'Re: Original', body: 'reply body',
        recipients: [{ user: { userId: 1, name: 'Alice' }, viewed: null }],
        replyToId: 100, folder: { id: '3', name: 'Drafts' },
      })
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 'Re: Original', body: 'reply body',
        date: { dateTime: '2026-05-03T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, { messageId: 42 });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    const payload = postCall![2] as { replyToId: number | null; includeOriginal: boolean };
    expect(payload.replyToId).toBe(100);
    expect(payload.includeOriginal).toBe(true);
    expect(getMessage(200)?.replyToId).toBe(100);
    expect(getMessage(200)?.chainRootId).toBe(100);
  });

  it('caller-supplied replyToId still overrides the draft\'s replyToId', async () => {
    upsertDraft({
      id: 42, subject: 's', body: 'b',
      recipients: [{ userId: 1, name: 'A', viewedAt: null }],
      replyToId: 100,
      modifiedAt: '2026-05-02T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        subject: 's', body: 'b',
        recipients: [{ user: { userId: 1, name: 'A' }, viewed: null }],
        replyToId: 100, folder: { id: '3', name: 'Drafts' },
      })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({
        subject: 's', body: 'b',
        recipients: [{ user: { userId: 1, name: 'A' }, viewed: null }],
        replyToId: 100, folder: { id: '3', name: 'Drafts' },
      })
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 's', body: 'b',
        date: { dateTime: '2026-05-03T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, { messageId: 42, replyToId: 999 });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { replyToId: number | null }).replyToId).toBe(999);
  });
});

describe('ofw_save_draft', () => {
  it('creates a new draft without messageId', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 42 })                       // POST → new id
      .mockResolvedValueOnce({                                        // GET detail (faithful echo)
        id: 42, subject: 'Draft subject', body: 'Draft body',
        date: { dateTime: '2026-05-04T00:00:00Z' },
      });
    setup(client);

    const text = (await handlers.get('ofw_save_draft')!({
      subject: 'Draft subject',
      body: 'Draft body',
    })).content[0].text;

    expect(text).not.toContain('WARNING');
    expect(client.request).toHaveBeenCalledWith('POST', '/pub/v3/messages', {
      subject: 'Draft subject',
      body: 'Draft body',
      recipientIds: [],
      attachments: { myFileIDs: [] },
      draft: true,
      includeOriginal: false,
      replyToId: null,
    });
  });

  it('sets includeOriginal true when replyToId is provided', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 42 })                       // POST → new id
      .mockResolvedValueOnce({                                        // GET detail (faithful echo)
        id: 42, subject: 'Re: pickup', body: 'Draft reply body',
        date: { dateTime: '2026-05-04T00:00:00Z' }, replyToId: 55,
      });
    setup(client);

    const text = (await handlers.get('ofw_save_draft')!({
      subject: 'Re: pickup',
      body: 'Draft reply body',
      replyToId: 55,
    })).content[0].text;

    expect(text).not.toContain('WARNING');
    expect(client.request).toHaveBeenCalledWith('POST', '/pub/v3/messages', {
      subject: 'Re: pickup',
      body: 'Draft reply body',
      recipientIds: [],
      attachments: { myFileIDs: [] },
      draft: true,
      includeOriginal: true,
      replyToId: 55,
    });
  });

  it('replaces an existing draft via create-then-delete (messageId is NOT sent to OFW)', async () => {
    // OFW's POST /pub/v3/messages with messageId silently no-ops. We
    // sidestep the endpoint entirely: POST without messageId (creates a
    // new draft), then DELETE the old one.
    upsertDraft({
      id: 99, subject: 'Old subject', body: 'Old body', recipients: [], replyToId: 55,
      modifiedAt: '2026-05-04T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({                                       // freshness GET (matches cache)
        subject: 'Old subject', body: 'Old body', replyToId: 55, recipients: [],
      })
      .mockResolvedValueOnce({ entityId: 1234 })                    // POST → new id
      .mockResolvedValueOnce({                                       // GET detail
        id: 1234, subject: 'Updated subject', body: 'Updated body',
        date: { dateTime: '2026-05-04T00:00:00Z' }, replyToId: 55,
      })
      .mockResolvedValueOnce({});                                    // DELETE old
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Updated subject',
      body: 'Updated body',
      recipientIds: [2000002],
      messageId: 99,
      replyToId: 55,
    });

    // POST payload must NOT carry messageId — that's the whole point.
    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect(postCall![2]).toEqual({
      subject: 'Updated subject',
      body: 'Updated body',
      recipientIds: [2000002],
      attachments: { myFileIDs: [] },
      draft: true,
      includeOriginal: true,
      replyToId: 55,
    });
    expect(postCall![2]).not.toHaveProperty('messageId');

    // DELETE must have been called for the OLD draft (99), not the new one.
    const deleteCall = spy.mock.calls.find((c) => c[0] === 'DELETE');
    expect(deleteCall).toBeDefined();
    const form = deleteCall![2] as FormData;
    expect(form.get('messageIds')).toBe('99');

    // The transparency NOTE tells the caller the id changed.
    expect(result.content[0].text).toMatch(/replaced draft 99 via create-then-delete/);
    expect(result.content[0].text).toMatch(/new draft id is 1234/);
  });

  it('does not call DELETE when messageId is omitted (pure create)', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 42 })
      .mockResolvedValueOnce({
        id: 42, subject: 'New', body: 'b',
        date: { dateTime: '2026-05-04T00:00:00Z' },
      });
    setup(client);
    await handlers.get('ofw_save_draft')!({ subject: 'New', body: 'b' });
    expect(spy.mock.calls.find((c) => c[0] === 'DELETE')).toBeUndefined();
  });

  it('surfaces a WARNING when the create succeeds but the old-draft delete fails', async () => {
    upsertDraft({
      id: 444, subject: 'old', body: 'old', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ subject: 'old', body: 'old', replyToId: null, recipients: [] })
      .mockResolvedValueOnce({ entityId: 555 })
      .mockResolvedValueOnce({
        id: 555, subject: 's', body: 'b',
        date: { dateTime: '2026-05-04T00:00:00Z' },
      })
      .mockRejectedValueOnce(new Error('delete blew up'));
    setup(client);
    const result = await handlers.get('ofw_save_draft')!({
      subject: 's', body: 'b', messageId: 444,
    });
    expect(result.content[0].text).toMatch(/WARNING/);
    expect(result.content[0].text).toMatch(/could NOT be deleted/);
    expect(result.content[0].text).toMatch(/delete blew up/);
    // Partial-failure safety: the new draft is committed AND the old one is
    // kept (both exist) — the create ran before the delete, so nothing is lost.
    expect(getDraft(555)?.body).toBe('b');
    expect(getDraft(444)).not.toBeNull();
    expect(result.content[0].text).toMatch(/BOTH drafts now exist/);
  });
});

describe('ofw_save_draft (thread-tip + cache upsert)', () => {
  it('rewrites replyToId to the chain tip and upserts cache from GET detail (not from POST response)', async () => {
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 142, folder: 'sent', subject: 'Re: Original', fromUser: 'Me',
      sentAt: '2026-05-02T00:00:00Z', recipients: [], body: 'first',
      fetchedBodyAt: null, replyToId: 100, chainRootId: 100, listData: {},
    });

    const client = new OFWClient();
    // OFW's real POST shape is minimal (`{entityId: X}`); the body comes
    // from the follow-up GET on the detail endpoint.
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 50 })
      .mockResolvedValueOnce({
        id: 50, subject: 'Re: Original', body: 'draft body',
        date: { dateTime: '2026-05-04T00:00:00Z' },
        replyToId: 142,
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Re: Original',
      body: 'draft body',
      replyToId: 100,
    });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { replyToId: number | null }).replyToId).toBe(142);
    expect(spy.mock.calls[1]).toEqual(['GET', '/pub/v3/messages/50']);
    expect(result.content[0].text).toMatch(/replyToId rewritten from 100 to 142/);

    expect(getDraft(50)?.body).toBe('draft body');
    expect(getDraft(50)?.replyToId).toBe(142);
  });

  it('passes through replyToId unchanged when nothing to rewrite', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 50 })
      .mockResolvedValueOnce({
        id: 50, subject: 'New', body: 'b',
        date: { dateTime: '2026-05-04T00:00:00Z' },
      });
    setup(client);
    await handlers.get('ofw_save_draft')!({ subject: 'New', body: 'b' });
    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { replyToId: number | null }).replyToId).toBeNull();
    expect(getDraft(50)?.body).toBe('b');
  });

  it('falls back to data.id when OFW returns the legacy {id} shape instead of {entityId}', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ id: 77 })
      .mockResolvedValueOnce({
        id: 77, subject: 'Legacy', body: 'legacy body',
        date: { dateTime: '2026-05-04T00:00:00Z' },
      });
    setup(client);
    await handlers.get('ofw_save_draft')!({ subject: 'Legacy', body: 'legacy body' });
    expect(getDraft(77)?.body).toBe('legacy body');
  });

  it('does not refetch when OFW returns a non-2xx error response shape (no id and no entityId)', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ error: 'something went wrong' });
    setup(client);
    await handlers.get('ofw_save_draft')!({ subject: 'X', body: 'y' });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('ofw_save_draft — stale-overwrite guard', () => {
  // The incident this guards: a user edited a draft in the OFW web app, the
  // edit never reached the cache, and ofw_save_draft's create-then-delete
  // destroyed it. Replacing a draft does not merge — it DESTROYS.
  const cachedBase = {
    id: 500, subject: 'Pickup', body: 'cached body', recipients: [],
    replyToId: null, modifiedAt: '2026-07-19T12:42:00Z', listData: {},
  };
  const serverEdited = {
    subject: 'Pickup', body: 'the edits made in the web app', replyToId: null, recipients: [],
  };

  it('refuses to overwrite when the server draft diverges from the cached base', async () => {
    upsertDraft(cachedBase);
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValueOnce(serverEdited);
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'my new body', messageId: 500,
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error).toBe('STALE_DRAFT');
    expect(payload.draftId).toBe(500);
    expect(payload.changedFields).toContain('body');
    // The content we declined to destroy rides along, so it is not lost.
    expect(payload.serverBody).toBe('the edits made in the web app');
    expect(payload.cachedBody).toBe('cached body');
    expect(payload.recovery).toMatch(/expectedRevision/);
    // NO destructive side effect whatsoever.
    expect(spy.mock.calls.some((c) => c[0] === 'POST')).toBe(false);
    expect(spy.mock.calls.some((c) => c[0] === 'DELETE')).toBe(false);
    expect(getDraft(500)?.body).toBe('cached body');
  });

  it('refuses when expectedRevision is older than the live server revision', async () => {
    upsertDraft(cachedBase);
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValueOnce(serverEdited);
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup',
      body: 'my new body',
      messageId: 500,
      expectedRevision: draftRevision({
        subject: 'Pickup', body: 'cached body', replyToId: null, recipients: [],
      }),
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).reason).toMatch(/expectedRevision/);
    expect(spy.mock.calls.some((c) => c[0] === 'DELETE')).toBe(false);
  });

  it('allows the overwrite when expectedRevision matches the server, deleting the old id only after the new one is confirmed', async () => {
    upsertDraft(cachedBase);
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverEdited)                    // freshness GET
      .mockResolvedValueOnce({ entityId: 501 })               // POST create
      .mockResolvedValueOnce({                                // GET detail (confirms create)
        id: 501, subject: 'Pickup', body: 'my new body',
        date: { dateTime: '2026-07-19T13:30:00Z' },
      })
      .mockResolvedValueOnce({});                             // DELETE old
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup',
      body: 'my new body',
      messageId: 500,
      expectedRevision: draftRevision(serverEdited),
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/replaced draft 500 via create-then-delete/);
    expect(getDraft(501)?.body).toBe('my new body');
    expect(getDraft(500)).toBeNull();

    // Ordering matters: the replacement must be confirmed before the old draft
    // is destroyed, so a failed create can never leave the user with neither.
    const kinds = spy.mock.calls.map((c) => c[0]);
    expect(kinds.indexOf('POST')).toBeLessThan(kinds.indexOf('DELETE'));
    expect(kinds.lastIndexOf('GET')).toBeLessThan(kinds.indexOf('DELETE'));
  });

  it('force:true overwrites a stale draft but echoes the discarded server version and warns', async () => {
    upsertDraft(cachedBase);
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverEdited)
      .mockResolvedValueOnce({ entityId: 501 })
      .mockResolvedValueOnce({
        id: 501, subject: 'Pickup', body: 'my new body',
        date: { dateTime: '2026-07-19T13:30:00Z' },
      })
      .mockResolvedValueOnce({});
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'my new body', messageId: 500, force: true,
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/WARNING: force:true overrode a STALE/);
    // The destroyed content is recoverable from the tool result itself.
    expect(result.content[0].text).toMatch(/the edits made in the web app/);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/force:true overrode a STALE verdict on draft 500/));
    expect(getDraft(501)?.body).toBe('my new body');
    warn.mockRestore();
  });

  it('aborts the write when the freshness check itself fails (never a blind overwrite)', async () => {
    upsertDraft(cachedBase);
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockRejectedValueOnce(
      new Error('OFW API error: 503 Service Unavailable for GET /pub/v3/messages/500'),
    );
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'my new body', messageId: 500,
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toBe('FRESHNESS_CHECK_FAILED');
    expect(spy.mock.calls.some((c) => c[0] === 'POST')).toBe(false);
    expect(spy.mock.calls.some((c) => c[0] === 'DELETE')).toBe(false);
    expect(getDraft(500)?.body).toBe('cached body');
  });

  it('force:true proceeds even when the freshness check could not run, and says so', async () => {
    upsertDraft(cachedBase);
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockRejectedValueOnce(new Error('OFW API error: 503 Service Unavailable for GET /pub/v3/messages/500'))
      .mockResolvedValueOnce({ entityId: 501 })
      .mockResolvedValueOnce({
        id: 501, subject: 'Pickup', body: 'my new body',
        date: { dateTime: '2026-07-19T13:30:00Z' },
      })
      .mockResolvedValueOnce({});
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'my new body', messageId: 500, force: true,
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/current state could not be read/);
    expect(result.content[0].text).toMatch(/NOT recoverable/);
  });

  it('force:true on a draft already gone from OFW reports that there was nothing to preserve', async () => {
    upsertDraft(cachedBase);
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockRejectedValueOnce(new Error('OFW API error: 404 Not Found for GET /pub/v3/messages/500'))
      .mockResolvedValueOnce({ entityId: 501 })
      .mockResolvedValueOnce({
        id: 501, subject: 'Pickup', body: 'my new body',
        date: { dateTime: '2026-07-19T13:30:00Z' },
      })
      .mockResolvedValueOnce({});
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'my new body', messageId: 500, force: true,
    });

    expect(result.content[0].text).toMatch(/no longer existed on OurFamilyWizard/);
    expect(result.content[0].text).toMatch(/"overwrittenServerDraft":null/);
    warn.mockRestore();
  });

  it('refuses a replace when the id is absent from the cache (no base to compare)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce(serverEdited);
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'my new body', messageId: 500,
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).serverBody).toBe('the edits made in the web app');
  });

  it('leaves the plain create path (no messageId) unguarded — nothing is destroyed', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 600 })
      .mockResolvedValueOnce({
        id: 600, subject: 'Fresh', body: 'brand new',
        date: { dateTime: '2026-07-19T13:30:00Z' },
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({ subject: 'Fresh', body: 'brand new' });

    expect(result.isError).toBeFalsy();
    // First call is the POST — no freshness GET was needed.
    expect(spy.mock.calls[0][0]).toBe('POST');
    expect(getDraft(600)?.body).toBe('brand new');
  });

  it('after a sync that never verified drafts, a stale cached base still blocks the overwrite', async () => {
    // Regression for the reported incident end-to-end: the drafts pass was
    // deferred for budget, so the cache is unverified AND behind the server.
    setMeta('drafts_cache_status', 'unverified');
    upsertDraft(cachedBase);
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValueOnce(serverEdited);
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'my new body', messageId: 500,
    });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toBe('STALE_DRAFT');
    expect(spy.mock.calls.some((c) => c[0] === 'DELETE')).toBe(false);
  });
});

describe('ofw_save_draft — threading & field preservation (Defects 1 & 3)', () => {
  // ofw_save_draft returns human-readable notes prepended to the JSON payload,
  // so parse from the first `{` (notes never contain one) to reach the object.
  const trailingJson = (text: string): Record<string, unknown> =>
    JSON.parse(text.slice(text.indexOf('{')));

  it('save-then-edit round trip is not refused when OFW normalized replyToId in between', async () => {
    // 1. Create a reply-draft; capture the revision it returns.
    // 2. Immediately edit it using THAT revision — even though OFW dropped the
    //    reply link server-side, the body/subject/recipients are unchanged, so
    //    the guard must treat it as current, not STALE.
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 700 })                       // create POST
      .mockResolvedValueOnce({                                        // create detail (echoes replyToId)
        id: 700, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-20T00:00:00Z' }, replyToId: 100,
      })
      .mockResolvedValueOnce({                                        // guard fetch: OFW positively dropped the link
        subject: 'S', body: 'B', replyToId: null, inReplyTo: null, showContext: false, recipients: [],
      })
      .mockResolvedValueOnce({ entityId: 701 })                       // replace POST
      .mockResolvedValueOnce({                                        // replace detail
        id: 701, subject: 'S', body: 'B edited',
        date: { dateTime: '2026-07-20T00:05:00Z' }, replyToId: 100,
      })
      .mockResolvedValueOnce({});                                     // DELETE old 700
    setup(client);

    const created = JSON.parse((await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', replyToId: 100,
    })).content[0].text);
    expect(created.revision).toBeDefined();

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B edited', messageId: 700,
      expectedRevision: created.revision,
    });

    // Not refused — the only server-side change was connector-authored metadata.
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).not.toMatch(/STALE_DRAFT/);
    expect(result.content[0].text).toMatch(/normalized connector-authored metadata/);
    expect(getDraft(701)?.body).toBe('B edited');
    expect(getDraft(700)).toBeNull();
    // The replacement actually went out (POST + DELETE both happened).
    expect(spy.mock.calls.some((c) => c[0] === 'DELETE')).toBe(true);
  });

  it('a genuinely stale server body still refuses even with a matching-for-metadata token', async () => {
    // Regression guard: the metadata relaxation must not let a real edit slip
    // through. Server body diverges → STALE, nothing destroyed.
    upsertDraft({
      id: 500, subject: 'Pickup', body: 'cached body', recipients: [],
      replyToId: 100, modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValueOnce({
      subject: 'Pickup', body: 'edited in the web app', replyToId: null, recipients: [],
    });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'my new body', messageId: 500,
      expectedRevision: draftRevision({
        subject: 'Pickup', body: 'cached body', replyToId: 100, recipients: [],
      }),
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error).toBe('STALE_DRAFT');
    expect(payload.serverBody).toBe('edited in the web app');
    expect(spy.mock.calls.some((c) => c[0] === 'POST')).toBe(false);
    expect(spy.mock.calls.some((c) => c[0] === 'DELETE')).toBe(false);
  });

  it('warns loudly (no silent null) when OFW drops the requested replyToId', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 800 })
      .mockResolvedValueOnce({                                        // OFW positively reports NO reply linkage
        id: 800, subject: 'Re: pickup', body: 'reply',
        date: { dateTime: '2026-07-20T00:00:00Z' },
        replyToId: null, inReplyTo: null, showContext: false,
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Re: pickup', body: 'reply', replyToId: 100,
    });

    expect(result.content[0].text).toMatch(/WARNING/);
    expect(result.content[0].text).toMatch(/did not thread this draft/);
    const parsed = trailingJson(result.content[0].text);
    // The dropped link is surfaced honestly, not masked with the posted intent.
    expect(parsed.replyToId).toBeNull();
    expect(parsed.inReplyTo).toBeNull();
    expect(parsed.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/replyToId was requested as 100/)]));
    // And the cache reflects the truth, not the intent.
    expect(getDraft(800)?.replyToId).toBeNull();
  });

  it('does not warn when OFW honors the requested replyToId', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 801 })
      .mockResolvedValueOnce({
        id: 801, subject: 'Re: pickup', body: 'reply',
        date: { dateTime: '2026-07-20T00:00:00Z' }, replyToId: 100,
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Re: pickup', body: 'reply', replyToId: 100,
    });

    expect(result.content[0].text).not.toMatch(/WARNING/);
    const parsed = trailingJson(result.content[0].text);
    expect(parsed.replyToId).toBe(100);
    expect(parsed.inReplyTo).toBe(100);
    expect(parsed.warnings).toBeUndefined();
  });

  it('the returned revision matches what ofw_check_freshness reports immediately after', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 900 })
      .mockResolvedValueOnce({                                        // save detail
        id: 900, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-20T00:00:00Z' }, replyToId: 100,
      })
      .mockResolvedValueOnce({                                        // check_freshness live fetch (same state)
        subject: 'S', body: 'B', replyToId: 100, recipients: [],
        folder: { id: 3, name: 'Drafts' },
      });
    // Folder ids a prior sync would have persisted — without them the probe
    // spends a request re-resolving the map.
    setMeta('inbox_folder_id', '1');
    setMeta('sent_folder_id', '2');
    setMeta('drafts_folder_id', '3');
    setup(client);

    const saved = JSON.parse((await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', replyToId: 100,
    })).content[0].text);

    const checked = JSON.parse((await handlers.get('ofw_check_freshness')!({
      messageIds: [900],
    })).content[0].text);

    expect(checked.items[0].serverRevision).toBe(saved.revision);
    expect(checked.items[0].cacheRevision).toBe(saved.revision);
    expect(checked.items[0].inSync).toBe(true);
  });

  it('warns when requested recipientIds are not all carried onto the saved draft', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 810 })
      .mockResolvedValueOnce({
        id: 810, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-20T00:00:00Z' },
        recipients: [{ user: { userId: 1, name: 'A' } }],       // only 1 of the two requested
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', recipientIds: [1, 2],
    });

    expect(result.content[0].text).toMatch(/WARNING/);
    const parsed = trailingJson(result.content[0].text);
    expect(parsed.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/recipientIds were requested as \[1, 2\]/)]));
  });

  it('holds a requested attachment OFW did not keep on the draft, instead of warning it was lost', async () => {
    // OFW keeps no files on drafts (verified live 2026-11-06). A file it does
    // report is "on the draft"; the rest are HELD for the send — never a
    // "missing" warning, which read as data loss while the NOTE claimed success.
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 820 })
      .mockResolvedValueOnce({
        id: 820, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-20T00:00:00Z' },
        files: [5],                                              // 6 not kept by OFW
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', myFileIDs: [5, 6],
    });

    expect(result.content[0].text).not.toMatch(/WARNING/);
    const parsed = trailingJson(result.content[0].text);
    expect((parsed.attachments as { onDraft: number[]; held: unknown[] }).onDraft).toEqual([5]);
    expect((parsed.attachments as { onDraft: number[]; held: unknown[] }).held).toEqual([{ fileId: 6, fileName: null, held: true }]);
  });

  it('names the rewritten thread tip in the warning when a rewritten replyToId is then dropped', async () => {
    // The connector re-targets replyToId to the chain tip (100 → 142), then OFW
    // drops it entirely. The warning must name both the effective request and
    // where it was rewritten from.
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: null, replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 142, folder: 'sent', subject: 'Re: Original', fromUser: 'Me',
      sentAt: '2026-05-02T00:00:00Z', recipients: [], body: 'first',
      fetchedBodyAt: null, replyToId: 100, chainRootId: 100, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 830 })
      .mockResolvedValueOnce({
        id: 830, subject: 'Re: Original', body: 'reply',
        date: { dateTime: '2026-07-20T00:00:00Z' },
        replyToId: null, inReplyTo: null, showContext: false,
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Re: Original', body: 'reply', replyToId: 100,
    });

    expect(result.content[0].text).toMatch(/replyToId was requested as 142 \(rewritten from 100\)/);
  });

  it('warns when OFW re-targets replyToId to a different (non-null) message', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 840 })
      .mockResolvedValueOnce({
        id: 840, subject: 'Re', body: 'reply',
        date: { dateTime: '2026-07-20T00:00:00Z' }, replyToId: 200,   // not the requested 100
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Re', body: 'reply', replyToId: 100,
    });

    expect(result.content[0].text).toMatch(/came back with replyToId 200/);
    expect(trailingJson(result.content[0].text).replyToId).toBe(200);
  });

  it('does not warn when every requested recipient is carried over', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 860 })
      .mockResolvedValueOnce({
        id: 860, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-20T00:00:00Z' },
        recipients: [{ user: { userId: 2, name: 'B' } }, { user: { userId: 1, name: 'A' } }],
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', recipientIds: [1, 2],
    });

    expect(result.content[0].text).not.toMatch(/WARNING/);
    expect(trailingJson(result.content[0].text).warnings).toBeUndefined();
  });

  it('does not warn when every requested attachment is present', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 870 })
      .mockResolvedValueOnce({
        id: 870, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-20T00:00:00Z' }, files: [5, 6],
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', myFileIDs: [5, 6],
    });

    expect(result.content[0].text).not.toMatch(/WARNING/);
  });

  it('the replace NOTE points at the warnings when a carried-over field was dropped', async () => {
    upsertDraft({
      id: 850, subject: 'S', body: 'B', recipients: [], replyToId: 100,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ subject: 'S', body: 'B', replyToId: 100, recipients: [] }) // guard FRESH
      .mockResolvedValueOnce({ entityId: 851 })
      .mockResolvedValueOnce({
        id: 851, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-20T00:00:00Z' },
        replyToId: null, inReplyTo: null, showContext: false,          // OFW positively dropped the reply link
      })
      .mockResolvedValueOnce({});                                       // DELETE old 850
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', messageId: 850, replyToId: 100,
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/replaced draft 850 via create-then-delete/);
    expect(result.content[0].text).toMatch(/See warnings above/);
    expect(result.content[0].text).toMatch(/did not thread this draft/);
  });

  it('says the reply was RE-TARGETED, not dropped, when OFW threads it elsewhere', async () => {
    // OFW normalizes a reply to the thread tip rather than dropping it. The
    // old warning called that "did not thread this draft (its inReplyTo will
    // be empty)" while the same response echoed inReplyTo: 205 — a warning the
    // caller can see is false is a warning it learns to skip.
    upsertDraft({
      id: 860, subject: 'S', body: 'B', recipients: [], replyToId: 200,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ subject: 'S', body: 'B', replyToId: 200, recipients: [] }) // guard FRESH
      .mockResolvedValueOnce({ entityId: 861 })
      .mockResolvedValueOnce({
        id: 861, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-20T00:00:00Z' },
        replyToId: 205, // re-targeted to the thread tip, NOT dropped
      })
      .mockResolvedValueOnce({});
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', messageId: 860, replyToId: 200,
    });
    const text = result.content[0].text;

    expect(text).toMatch(/re-targeted the reply to message 205/);
    expect(text).toMatch(/The draft IS threaded/);
    expect(text).not.toMatch(/did not thread this draft/);
    expect(text).not.toMatch(/inReplyTo\/showContext will be empty/);
    // …and the response's own echo agrees with the warning.
    expect(JSON.parse(text.slice(text.indexOf('{'))).inReplyTo).toBe(205);
  });
});

describe('draft reads expose revision + cacheStatus', () => {
  const row = {
    id: 500, subject: 'Pickup', body: 'cached body', recipients: [],
    replyToId: null, modifiedAt: '2026-07-19T12:42:00Z', listData: {},
  };

  // What a COMPLETED drafts walk leaves behind: the folder was diffed against
  // OFW ('fresh') *and* stamped with when that happened. Both are required —
  // reads downgrade to unverified without a recent verification stamp, so that
  // a walk which completed hours ago can't still pass as current.
  const markDraftsVerified = (at: string = new Date().toISOString()): void => {
    setMeta('drafts_cache_status', 'fresh');
    setMeta('folder_verified_at:drafts', at);
  };

  it('ofw_list_drafts stamps each draft with a revision and the cache status', async () => {
    upsertDraft(row);
    markDraftsVerified();
    setup(makeClient({}));

    const parsed = JSON.parse((await handlers.get('ofw_list_drafts')!({})).content[0].text);

    expect(parsed.drafts[0].revision).toBe(draftRevision({
      subject: 'Pickup', body: 'cached body', replyToId: null, recipients: [],
    }));
    expect(parsed.drafts[0].cacheStatus).toBe('fresh');
    expect(parsed.drafts[0].serverConfirmed).toBe(true);
    expect(parsed.freshness.staleness).toBe('fresh');
    expect(parsed.note).toBeUndefined();
  });

  it('downgrades a completed-but-aged drafts walk to unverified', async () => {
    // The walk finished, but long enough ago that a co-parent could have
    // edited or deleted the draft in the web app since — which bumps no
    // timestamp, so nothing else would ever reveal it.
    upsertDraft(row);
    markDraftsVerified(new Date(Date.now() - 3600_000).toISOString());
    setup(makeClient({}));

    const parsed = JSON.parse((await handlers.get('ofw_list_drafts')!({ verify: false })).content[0].text);

    expect(parsed.drafts[0].cacheStatus).toBe('unverified');
    expect(parsed.drafts[0].serverConfirmed).toBe(false);
    expect(parsed.freshness.staleness).toBe('unverified');
    expect(parsed.freshness.ageSeconds).toBeGreaterThanOrEqual(3600);
    expect(parsed.note).toMatch(/still sitting unsent/);
  });

  it('ofw_list_drafts reports unverified and warns when the drafts pass was deferred', async () => {
    upsertDraft(row);
    setMeta('drafts_cache_status', 'unverified');
    setup(makeClient({}));

    const parsed = JSON.parse((await handlers.get('ofw_list_drafts')!({ verify: false })).content[0].text);

    expect(parsed.drafts[0].cacheStatus).toBe('unverified');
    expect(parsed.drafts[0].serverConfirmed).toBe(false);
    expect(parsed.note).toMatch(/may be behind the server/);
  });

  it('treats a never-synced drafts cache as unverified', async () => {
    upsertDraft(row);
    setup(makeClient({}));

    const parsed = JSON.parse((await handlers.get('ofw_list_drafts')!({ verify: false })).content[0].text);

    expect(parsed.drafts[0].cacheStatus).toBe('unverified');
  });

  it('ofw_get_message returns revision + cacheStatus for a draft id', async () => {
    upsertDraft(row);
    markDraftsVerified();
    setup(makeClient({}));

    const parsed = JSON.parse(
      (await handlers.get('ofw_get_message')!({ messageId: '500' })).content[0].text,
    );

    expect(parsed.folder).toBe('drafts');
    expect(parsed.cacheStatus).toBe('fresh');
    expect(parsed.serverConfirmed).toBe(true);
    expect(parsed.freshness.staleness).toBe('fresh');
    expect(parsed.revision).toBe(draftRevision({
      subject: 'Pickup', body: 'cached body', replyToId: null, recipients: [],
    }));
  });
});

describe('ofw_delete_draft', () => {
  // Every delete now re-reads the draft from OFW first (the freshness guard),
  // so each test mocks that GET before the DELETE.
  const seedDraft = (id: number): void => upsertDraft({
    id, subject: 'D', body: 'b', recipients: [], replyToId: null,
    modifiedAt: '2026-05-04T00:00:00Z', listData: {},
  });
  const serverMatching = { subject: 'D', body: 'b', replyToId: null, recipients: [] };

  it('deletes a draft by messageId using multipart form when the cache is current', async () => {
    seedDraft(42);
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverMatching) // freshness GET
      .mockResolvedValueOnce({}); // DELETE
    setup(client);

    const result = await handlers.get('ofw_delete_draft')!({ messageId: 42 });

    expect(client.request).toHaveBeenCalledWith('DELETE', '/pub/v1/messages', expect.any(FormData));
    const deleteCall = (client.request as ReturnType<typeof vi.fn>).mock.calls
      .find((c) => c[0] === 'DELETE')!;
    expect((deleteCall[2] as FormData).get('messageIds')).toBe('42');
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();
  });

  it('removes the draft from cache after OFW delete', async () => {
    seedDraft(50);
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverMatching)
      .mockResolvedValueOnce(null);
    setup(client);

    await handlers.get('ofw_delete_draft')!({ messageId: 50 });
    expect(getDraft(50)).toBeNull();
  });

  it('REFUSES to delete a draft that changed on OFW since it was cached', async () => {
    seedDraft(50);
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ ...serverMatching, body: 'edited in the web app' });
    setup(client);

    const result = await handlers.get('ofw_delete_draft')!({ messageId: 50 });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content[0].text);
    expect(payload.error).toBe('STALE_DRAFT');
    expect(payload.serverBody).toBe('edited in the web app');
    // No destructive side effect: no DELETE issued, draft still cached.
    expect(spy.mock.calls.some((c) => c[0] === 'DELETE')).toBe(false);
    expect(getDraft(50)).not.toBeNull();
  });

  it('deletes a changed draft when expectedRevision names the server version', async () => {
    seedDraft(50);
    const server = { ...serverMatching, body: 'edited in the web app' };
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(server)
      .mockResolvedValueOnce(null);
    setup(client);

    const result = await handlers.get('ofw_delete_draft')!({
      messageId: 50,
      expectedRevision: draftRevision({
        subject: 'D', body: 'edited in the web app', replyToId: null, recipients: [],
      }),
    });

    expect(result.isError).toBeFalsy();
    expect(getDraft(50)).toBeNull();
  });

  it('force:true deletes a changed draft and echoes the discarded server version', async () => {
    seedDraft(50);
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ ...serverMatching, body: 'edited in the web app' })
      .mockResolvedValueOnce({ deleted: 1 });
    setup(client);

    const result = await handlers.get('ofw_delete_draft')!({ messageId: 50, force: true });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/force:true overrode a STALE/);
    // The deleted content survives in the tool result.
    expect(result.content[0].text).toMatch(/edited in the web app/);
    expect(getDraft(50)).toBeNull();
    warn.mockRestore();
  });

  it('reports MISSING_DRAFT without issuing a DELETE when the draft is gone from OFW', async () => {
    seedDraft(50);
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockRejectedValueOnce(
      new Error('OFW API error: 404 Not Found for GET /pub/v3/messages/50'),
    );
    setup(client);

    const result = await handlers.get('ofw_delete_draft')!({ messageId: 50 });

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toBe('MISSING_DRAFT');
    expect(spy.mock.calls.some((c) => c[0] === 'DELETE')).toBe(false);
  });
});

describe('ofw_get_unread_sent (cache-backed)', () => {
  it('returns sent messages with at least one unread recipient from cache', async () => {
    upsertMessage({
      id: 1, folder: 'sent', subject: 'Schedule',
      fromUser: 'Me', sentAt: '2026-05-04T12:00:00Z',
      recipients: [
        { userId: 2, name: 'Alice', viewedAt: null },
        { userId: 3, name: 'Bob', viewedAt: '2026-05-04T13:00:00Z' },
      ],
      body: 'b', fetchedBodyAt: '2026-05-04T12:01:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 2, folder: 'sent', subject: 'Read by all',
      fromUser: 'Me', sentAt: '2026-05-04T11:00:00Z',
      recipients: [{ userId: 2, name: 'Alice', viewedAt: '2026-05-04T11:30:00Z' }],
      body: 'b', fetchedBodyAt: '2026-05-04T11:01:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });

    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const result = await handlers.get('ofw_get_unread_sent')!({});
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.unread).toEqual([
      {
        id: 1,
        subject: 'Schedule',
        sentAt: '2026-05-04T08:00:00-04:00',
        sentAtDisplay: 'Mon, May 4, 2026, 8:00 AM EDT',
        unreadBy: ['Alice'],
      },
    ]);
    // Read state here comes entirely from cached view timestamps, so the
    // result must carry the same age label as any other cached read.
    expect(parsed.freshness.source).toBe('cache');
    expect(spy).not.toHaveBeenCalled();
  });

  it('REFUSES to answer from an unverified, empty sent cache', async () => {
    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_get_unread_sent')!({});
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('UNVERIFIED_EMPTY');
    expect(parsed.remedy).toMatch(/ofw_sync_messages/);
  });

  it('returns all-read message when all recipients have viewedAt', async () => {
    upsertMessage({
      id: 1, folder: 'sent', subject: 'Done',
      fromUser: 'Me', sentAt: '2026-05-04T12:00:00Z',
      recipients: [{ userId: 2, name: 'Alice', viewedAt: '2026-05-04T12:30:00Z' }],
      body: 'b', fetchedBodyAt: null,
      replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_get_unread_sent')!({});
    const parsed = JSON.parse(result.content[0].text);
    // Must NOT read as a bare present-tense "everything has been read" — a
    // recipient can read a message without the cache hearing about it.
    expect(parsed.message).toMatch(/as of the timestamp in `freshness.asOf`/);
    expect(parsed.unread).toEqual([]);
    expect(parsed.freshness).toBeDefined();
  });
});

describe('ofw_upload_attachment', () => {
  it('reads the file, POSTs multipart to /pub/v3/myfiles/multipart, returns fileId', async () => {
    const client = new OFWClient();
    const reqSpy = vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 99887766,
      fileName: 'note.txt',
      label: 'note.txt',
      fileType: 'text/plain',
      sizeInBytes: 19,
      shareClass: 'PRIVATE',
    });
    setup(client);

    const dir = mkdtempSync(join(tmpDir, 'ofw-up-'));
    const filePath = join(dir, 'note.txt');
    writeFileSync(filePath, 'hello attachments!');
    try {
      const result = await handlers.get('ofw_upload_attachment')!({ path: filePath });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.fileId).toBe(99887766);
      expect(parsed.fileName).toBe('note.txt');
      expect(parsed.shareClass).toBe('PRIVATE');

      // Check the request was POST to the multipart endpoint with FormData
      const [method, path, body] = reqSpy.mock.calls[0];
      expect(method).toBe('POST');
      expect(path).toBe('/pub/v3/myfiles/multipart');
      expect(body).toBeInstanceOf(FormData);
      const form = body as FormData;
      expect(form.get('source')).toBe('message');
      expect(form.get('shareClass')).toBe('PRIVATE');
      expect(form.get('fileName')).toBe('note.txt');
      expect(form.get('label')).toBe('note.txt');
      expect(form.get('description')).toBe('note.txt');
      const fileBlob = form.get('file') as Blob | null;
      expect(fileBlob).not.toBeNull();
      expect(fileBlob?.type).toBe('text/plain');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('honors shareClass:"SHARED" and custom label/description', async () => {
    const client = new OFWClient();
    const reqSpy = vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 1, fileName: 'a.pdf', fileType: 'application/pdf', sizeInBytes: 4, shareClass: 'SHARED',
    });
    setup(client);
    const dir = mkdtempSync(join(tmpDir, 'ofw-up-'));
    const filePath = join(dir, 'a.pdf');
    writeFileSync(filePath, 'PDF.');
    try {
      await callConfirmed(handlers.get('ofw_upload_attachment')!, {
        path: filePath, shareClass: 'SHARED', label: 'May invoice', description: 'Itemized invoice for May',
      });
      const form = reqSpy.mock.calls[0][2] as FormData;
      expect(form.get('shareClass')).toBe('SHARED');
      expect(form.get('label')).toBe('May invoice');
      expect(form.get('description')).toBe('Itemized invoice for May');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SHARED (SEC-2): phase 1 previews the file name, size and sharing and uploads NOTHING', async () => {
    const client = new OFWClient();
    const reqSpy = vi.spyOn(client, 'request').mockResolvedValue({ fileId: 1, fileName: 'a.pdf', shareClass: 'SHARED' });
    setup(client);
    const dir = mkdtempSync(join(tmpDir, 'ofw-up-'));
    const filePath = join(dir, 'school-form.pdf');
    writeFileSync(filePath, 'PDF.');
    try {
      const preview = await callPreview(handlers.get('ofw_upload_attachment')!, { path: filePath, shareClass: 'SHARED', label: 'School form' });
      expect(reqSpy).not.toHaveBeenCalled();
      expect(preview.preview).toMatchObject({ fileName: 'school-form.pdf', sizeBytes: 4, label: 'School form', shareClass: 'SHARED' });
      expect(JSON.stringify(preview.preview)).toMatch(/co-parent/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('SHARED: a file whose CONTENT changed between preview and confirmation is refused', async () => {
    const client = new OFWClient();
    const reqSpy = vi.spyOn(client, 'request').mockResolvedValue({ fileId: 1, fileName: 'a.pdf', shareClass: 'SHARED' });
    setup(client);
    const dir = mkdtempSync(join(tmpDir, 'ofw-up-'));
    const filePath = join(dir, 'a.pdf');
    writeFileSync(filePath, 'v1..');
    try {
      const handler = handlers.get('ofw_upload_attachment')!;
      const { confirmToken } = await callPreview(handler, { path: filePath, shareClass: 'SHARED' });
      writeFileSync(filePath, 'v2..'); // same name, same size, different bytes
      const result = await handler({ path: filePath, shareClass: 'SHARED', confirmToken }, NO_ELICIT_CTX);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ error: 'DRAFT_CHANGED', dispatched: false });
      expect(reqSpy).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PRIVATE uploads are not gated', async () => {
    const client = new OFWClient();
    const reqSpy = vi.spyOn(client, 'request').mockResolvedValue({ fileId: 1, fileName: 'a.pdf', shareClass: 'PRIVATE' });
    setup(client);
    const dir = mkdtempSync(join(tmpDir, 'ofw-up-'));
    const filePath = join(dir, 'a.pdf');
    writeFileSync(filePath, 'PDF.');
    try {
      await handlers.get('ofw_upload_attachment')!({ path: filePath }, NO_ELICIT_CTX);
      expect(reqSpy).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('throws a clear error when the file does not exist', async () => {
    const client = new OFWClient();
    setup(client);
    await expect(
      handlers.get('ofw_upload_attachment')!({ path: '/tmp/does-not-exist-' + Date.now() })
    ).rejects.toThrow();
  });
});

describe('ofw_upload_attachment — only files the user put in the upload dir can leave the machine', () => {
  function uploadClient() {
    const c = new OFWClient();
    const spy = vi.spyOn(c, 'request').mockResolvedValue({ fileId: 1, fileName: 'x', fileType: 'text/plain', sizeInBytes: 1 });
    setup(c);
    return spy;
  }

  function configsFor(mode: string | undefined) {
    const prev = process.env.OFW_WRITE_MODE;
    if (mode === undefined) delete process.env.OFW_WRITE_MODE; else process.env.OFW_WRITE_MODE = mode;
    try {
      const server = new McpServer({ name: 'test', version: '0.0.0' });
      const configs = new Map<string, { annotations?: Record<string, unknown>; inputSchema: z.ZodType; description: string }>();
      vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown) => {
        configs.set(name, config as { annotations?: Record<string, unknown>; inputSchema: z.ZodType; description: string });
        return undefined as never;
      });
      registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);
      return configs;
    } finally {
      if (prev === undefined) delete process.env.OFW_WRITE_MODE; else process.env.OFW_WRITE_MODE = prev;
    }
  }

  it('refuses a file outside the upload dir (e.g. an SSH key) without contacting OFW', async () => {
    const spy = uploadClient();
    const outside = mkdtempSync(join(tmpdir(), 'ofw-outside-'));
    try {
      const key = join(outside, 'id_ed25519');
      writeFileSync(key, 'PRIVATE KEY');
      await expect(handlers.get('ofw_upload_attachment')!({ path: key }))
        .rejects.toThrow(/outside the upload directory/);
      await expect(handlers.get('ofw_upload_attachment')!({ path: '~/.ssh/id_ed25519' }))
        .rejects.toThrow(/outside the upload directory/);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a symlink inside the upload dir that points outside it', async () => {
    const spy = uploadClient();
    const outside = mkdtempSync(join(tmpdir(), 'ofw-outside-'));
    try {
      writeFileSync(join(outside, 'credentials'), 'secret');
      symlinkSync(join(outside, 'credentials'), join(tmpDir, 'innocent.pdf'));
      await expect(handlers.get('ofw_upload_attachment')!({ path: join(tmpDir, 'innocent.pdf') }))
        .rejects.toThrow(/outside the upload directory/);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses dotfiles and files inside dot-directories', async () => {
    const spy = uploadClient();
    writeFileSync(join(tmpDir, '.env'), 'X=1');
    mkdirSync(join(tmpDir, '.aws'));
    writeFileSync(join(tmpDir, '.aws', 'credentials'), 'k');
    await expect(handlers.get('ofw_upload_attachment')!({ path: join(tmpDir, '.env') })).rejects.toThrow(/hidden/);
    await expect(handlers.get('ofw_upload_attachment')!({ path: join(tmpDir, '.aws', 'credentials') })).rejects.toThrow(/hidden/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('refuses a file over the size cap', async () => {
    const spy = uploadClient();
    const big = join(tmpDir, 'big.pdf');
    writeFileSync(big, '');
    truncateSync(big, 26 * 1024 * 1024); // sparse — no real disk use
    await expect(handlers.get('ofw_upload_attachment')!({ path: big })).rejects.toThrow(/too large/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('resolves a relative path against the upload dir and honours OFW_UPLOAD_DIR', async () => {
    const outbox = join(tmpDir, 'outbox');
    mkdirSync(outbox);
    writeFileSync(join(outbox, 'receipt.pdf'), 'PDF');
    const prev = process.env.OFW_UPLOAD_DIR;
    process.env.OFW_UPLOAD_DIR = outbox;
    try {
      const spy = uploadClient();
      const out = JSON.parse((await handlers.get('ofw_upload_attachment')!({ path: 'receipt.pdf' })).content[0].text);
      expect(out.fileId).toBe(1);
      expect((spy.mock.calls[0][2] as FormData).get('fileName')).toBe('receipt.pdf');
      // The attachments dir itself is now outside the configured upload dir.
      writeFileSync(join(tmpDir, 'other.pdf'), 'PDF');
      await expect(handlers.get('ofw_upload_attachment')!({ path: join(tmpDir, 'other.pdf') }))
        .rejects.toThrow(/outside the upload directory/);
    } finally {
      if (prev === undefined) delete process.env.OFW_UPLOAD_DIR; else process.env.OFW_UPLOAD_DIR = prev;
    }
  });

  it('in drafts mode cannot share with the co-parent: shareClass SHARED is not accepted', () => {
    const drafts = configsFor('drafts').get('ofw_upload_attachment')!;
    expect(drafts.inputSchema.safeParse({ path: 'a.pdf', shareClass: 'SHARED' }).success).toBe(false);
    expect(drafts.inputSchema.safeParse({ path: 'a.pdf', shareClass: 'PRIVATE' }).success).toBe(true);
    const all = configsFor('all').get('ofw_upload_attachment')!;
    expect(all.inputSchema.safeParse({ path: 'a.pdf', shareClass: 'SHARED' }).success).toBe(true);
  });

  it('is annotated open-world and describes the upload as disclosure', () => {
    const tool = configsFor(undefined).get('ofw_upload_attachment')!;
    // Destructive by the inverse test: a SHARED upload is co-parent-visible at
    // once, and no tool here deletes a My Files upload.
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
    expect(tool.description).toMatch(/leaves this machine/);
  });
});

describe('ofw_send_message with attachments', () => {
  it('passes myFileIDs through to the OFW payload', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 'with attach', body: 'see attached',
        date: { dateTime: '2026-05-14T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);
    await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'with attach', body: 'see attached', recipientIds: [1],
      myFileIDs: [50015547, 99887766],
    });
    const post = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((post![2] as { attachments: { myFileIDs: number[] } }).attachments.myFileIDs).toEqual([50015547, 99887766]);
  });

  it('links attachment cache rows to the new sent message (using the id from the GET, not POST)', async () => {
    // Pre-cache the attachment metadata as if it had been uploaded earlier
    upsertAttachmentForMessage({
      fileId: 50015547, fileName: 'doc.pdf', label: 'doc', mimeType: 'application/pdf',
      sizeBytes: 1024, metadata: {}, messageId: 0,
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 200 })
      .mockResolvedValueOnce({
        id: 200, subject: 'x', body: 'y',
        date: { dateTime: '2026-05-14T00:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);
    await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'x', body: 'y', recipientIds: [1], myFileIDs: [50015547],
    });
    // After send, the attachment should now be linked to message 200
    const atts = listAttachmentsForMessage(200);
    expect(atts).toHaveLength(1);
    expect(atts[0].fileId).toBe(50015547);
  });
});

describe('mark-read gate (issue #192)', () => {
  const KEY = 'OFW_ALLOW_MARK_READ';
  let prevAllow: string | undefined;
  beforeEach(() => { prevAllow = process.env[KEY]; delete process.env[KEY]; });
  afterEach(() => {
    if (prevAllow === undefined) delete process.env[KEY];
    else process.env[KEY] = prevAllow;
  });

  /** An inbox row scraped by a list sync: no body yet, never viewed. */
  const unreadInbox = (id: number) => sampleMessageRow({
    id, folder: 'inbox', body: null, fetchedBodyAt: null,
    recipients: [{ userId: 1, name: 'Me', viewedAt: null }],
    listData: { id, showNeverViewed: true },
  });

  it('fetches an unread body by default — unchanged behaviour', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({
      id: 700, subject: 'S', body: 'live body', from: { name: 'Alice' },
      date: { dateTime: '2026-05-04T12:00:00Z' }, recipients: [],
    });
    upsertMessage(unreadInbox(700));
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '700' })).content[0].text);
    expect(parsed.body).toBe('live body');
    expect(spy).toHaveBeenCalled();
  });

  it('refuses the fetch when the caller opts out, without contacting OFW', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    upsertMessage(unreadInbox(701));
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '701', allowMarkRead: false });
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.error).toBe('MARK_READ_BLOCKED');
    expect(parsed.messageId).toBe(701);
    expect(parsed.note).toMatch(/First Viewed/);
    // The refusal must not be the thing that stamps the record.
    expect(spy).not.toHaveBeenCalled();
  });

  it('still serves a cached body when the caller opts out — nothing to stamp', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    upsertMessage(sampleMessageRow({ id: 702, folder: 'inbox', body: 'already here' }));
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_get_message')!({ messageId: '702', allowMarkRead: false })).content[0].text,
    );
    expect(parsed.body).toBe('already here');
    expect(spy).not.toHaveBeenCalled();
  });

  it('allows a SENT body fetch when the caller opts out — our own message stamps nothing', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      id: 703, subject: 'S', body: 'sent body', from: { name: 'Me' },
      date: { dateTime: '2026-05-04T12:00:00Z' }, recipients: [],
    });
    upsertMessage(sampleMessageRow({ id: 703, folder: 'sent', body: null, fetchedBodyAt: null }));
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_get_message')!({ messageId: '703', allowMarkRead: false })).content[0].text,
    );
    expect(parsed.body).toBe('sent body');
  });

  it('allows an ALREADY-READ inbox body fetch when the caller opts out — the stamp exists', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      id: 704, subject: 'S', body: 'refetched', from: { name: 'Alice' },
      date: { dateTime: '2026-05-04T12:00:00Z' }, recipients: [],
    });
    // Body dropped from the cache, but a recipient view time proves it was
    // already opened: re-fetching cannot stamp a First Viewed that exists.
    upsertMessage(sampleMessageRow({
      id: 704, folder: 'inbox', body: null, fetchedBodyAt: null,
      recipients: [{ userId: 1, name: 'Me', viewedAt: '2026-05-04T13:00:00Z' }],
    }));
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_get_message')!({ messageId: '704', allowMarkRead: false })).content[0].text,
    );
    expect(parsed.body).toBe('refetched');
  });

  it('refuses an id it has never seen — it cannot know whether that would stamp', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '705', allowMarkRead: false });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).reason).toMatch(/not in the cache/i);
    expect(spy).not.toHaveBeenCalled();
  });

  it('OFW_ALLOW_MARK_READ=false blocks it with no argument at all', async () => {
    process.env[KEY] = 'false';
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    upsertMessage(unreadInbox(706));
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '706' });
    expect(result.isError).toBe(true);
    expect(spy).not.toHaveBeenCalled();
  });

  it('OFW_ALLOW_MARK_READ=false refuses the LIVE unread shape (read:false beside showNeverViewed:false)', async () => {
    // On the inbox list showNeverViewed is the sender-side badge, not our read
    // state. The old rule read showNeverViewed:false as "already read" and
    // waved this fetch past the ceiling — the leak that stamped First Viewed.
    process.env[KEY] = 'false';
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    upsertMessage({ ...unreadInbox(709), listData: { id: 709, read: false, showNeverViewed: false } });
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '709' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error).toBe('MARK_READ_BLOCKED');
    expect(spy).not.toHaveBeenCalled();
  });

  it('OFW_ALLOW_MARK_READ=false is a ceiling: allowMarkRead:true cannot raise it', async () => {
    process.env[KEY] = 'false';
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    upsertMessage(unreadInbox(707));
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '707', allowMarkRead: true });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).note).toMatch(/OFW_ALLOW_MARK_READ/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('ofw_sync_messages SAYS when the ceiling refused fetchUnreadBodies — never silently', async () => {
    process.env[KEY] = 'false';
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
      synced: {}, newUnreadInbox: [], refreshed: [], notRefreshed: [], done: true, syncComplete: true,
    } as never);
    upsertMessage(unreadInbox(720));
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true })).content[0].text);
    expect(parsed.unreadBodies).toMatchObject({ requested: true, fetched: false, gate: 'OFW_ALLOW_MARK_READ' });
    expect(parsed.unreadBodies.reason).toMatch(/OFW_ALLOW_MARK_READ/);
    expect(spy).not.toHaveBeenCalled();
    expect(getMessage(720)!.body).toBeNull();
  });

  it('ofw_sync_messages reports nothing about unread bodies when none were asked for', async () => {
    process.env[KEY] = 'false';
    const client = new OFWClient();
    vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
      synced: {}, newUnreadInbox: [], refreshed: [], notRefreshed: [], done: true, syncComplete: true,
    } as never);
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(parsed.unreadBodies).toBeUndefined();
  });

  it('OFW_FETCH_UNREAD_BODIES=true flips the sync default; the ceiling still overrides it', async () => {
    const prevFetch = process.env.OFW_FETCH_UNREAD_BODIES;
    process.env.OFW_FETCH_UNREAD_BODIES = 'true';
    try {
      const client = new OFWClient();
      vi.spyOn(client, 'request').mockResolvedValue({ systemFolders: [] });
      const syncSpy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
        synced: {}, refreshed: [], notRefreshed: [], syncComplete: true, unreadWithoutBodies: [],
      } as never);
      setup(client);

      await handlers.get('ofw_sync_messages')!({});
      expect(syncSpy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: true });

      // The ceiling is not a default — it overrides the env default too.
      process.env.OFW_ALLOW_MARK_READ = 'false';
      await handlers.get('ofw_sync_messages')!({});
      expect(syncSpy.mock.calls[1][1]).toMatchObject({ fetchUnreadBodies: false });

      // …and an explicit argument cannot raise it either.
      await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true });
      expect(syncSpy.mock.calls[2][1]).toMatchObject({ fetchUnreadBodies: false });
    } finally {
      if (prevFetch === undefined) delete process.env.OFW_FETCH_UNREAD_BODIES;
      else process.env.OFW_FETCH_UNREAD_BODIES = prevFetch;
    }
  });

  it('caps ofw_check_freshness: allowMarkRead:true is ignored under the ceiling', async () => {
    process.env[KEY] = 'false';
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({ systemFolders: [] });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!({
      messageIds: [708], allowMarkRead: true,
    })).content[0].text);

    expect(parsed.items[0]).toMatchObject({ id: 708, skipped: true, reason: 'WOULD_MARK_READ' });
    // Folder counts are free; the id probe is what would have stamped.
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('mark-read confirmation (OFW_CONFIRM_MARK_READ)', () => {
  const KEY = 'OFW_CONFIRM_MARK_READ';
  let prev: string | undefined;
  beforeEach(() => { prev = process.env[KEY]; process.env[KEY] = 'true'; });
  afterEach(() => {
    if (prev === undefined) delete process.env[KEY];
    else process.env[KEY] = prev;
  });

  const unreadInbox = (id: number) => sampleMessageRow({
    id, folder: 'inbox', subject: 'Pickup Friday', fromUser: '', body: null, fetchedBodyAt: null,
    sentAt: '2026-07-27T23:31:09',
    recipients: [{ userId: 1, name: 'Me', viewedAt: null }],
    listData: { id, showNeverViewed: true, author: { name: 'Alice' } },
  });
  const detail = (id: number) => ({
    id, subject: 'Pickup Friday', body: 'live body', from: { name: 'Alice' },
    date: { dateTime: '2026-07-27T23:31:09' }, recipients: [],
  });

  it('routes the LIVE unread shape (read:false, showNeverViewed:false) through the confirmation too', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    upsertMessage({ ...unreadInbox(909), listData: { id: 909, read: false, showNeverViewed: false, author: { name: 'Alice' } } });
    setup(client);

    const preview = await callPreview(handlers.get('ofw_get_message')!, { messageId: '909' });
    expect(preview.action).toBe('ofw.message.mark_read');
    expect(spy).not.toHaveBeenCalled();
    expect(getMessage(909)!.body).toBeNull();
  });

  it('phase 1 shows subject, sender and timestamp and does NOT contact OFW', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    upsertMessage(unreadInbox(900));
    setup(client);

    const preview = await callPreview(handlers.get('ofw_get_message')!, { messageId: '900' });
    expect(preview.action).toBe('ofw.message.mark_read');
    expect(preview.preview).toMatchObject({
      messageId: 900,
      subject: 'Pickup Friday',
      from: 'Alice',
      sentAt: '2026-07-27T23:31:09-04:00',
      sentAtDisplay: 'Mon, Jul 27, 2026, 11:31 PM EDT',
    });
    expect(String(preview.preview.warning)).toMatch(/First Viewed/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('phase 2 (with the token) opens the message and marks it read', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue(detail(901));
    upsertMessage(unreadInbox(901));
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_get_message')!, { messageId: '901' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.body).toBe('live body');
    expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/901');
  });

  it('a client that can be prompted is asked rather than handed a token, and nothing is fetched', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    upsertMessage(unreadInbox(902));
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '902' }, CAN_ASK_CTX) as unknown as {
      resultType: string;
      inputRequests: { confirmation: { params: { message: string } } };
    };
    expect(result.resultType).toBe('input_required');
    const prompt = result.inputRequests.confirmation.params.message;
    expect(prompt).toContain('"Pickup Friday"');
    expect(prompt).toContain('Mon, Jul 27, 2026, 11:31 PM EDT');
    expect(prompt).toMatch(/mark it read/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('still shows the raw time when OFW sent one it cannot parse — never drops it', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request');
    upsertMessage({ ...unreadInbox(910), sentAt: 'sometime' });
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '910' }, CAN_ASK_CTX) as unknown as {
      inputRequests: { confirmation: { params: { message: string } } };
    };
    expect(result.inputRequests.confirmation.params.message).toContain('— sometime.');
  });

  it('asks nothing for reads that cannot stamp: cached body, sent, already-read', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      id: 904, subject: 'S', body: 'sent body', from: { name: 'Me' },
      date: { dateTime: '2026-05-04T12:00:00Z' }, recipients: [],
    });
    upsertMessage(sampleMessageRow({ id: 903, folder: 'inbox', body: 'cached' }));
    upsertMessage(sampleMessageRow({ id: 904, folder: 'sent', body: null, fetchedBodyAt: null }));
    upsertMessage(sampleMessageRow({
      id: 905, folder: 'inbox', body: null, fetchedBodyAt: null,
      recipients: [{ userId: 1, name: 'Me', viewedAt: '2026-05-04T13:00:00Z' }],
    }));
    setup(client);
    const get = handlers.get('ofw_get_message')!;

    expect(JSON.parse((await get({ messageId: '903' }, NO_ELICIT_CTX)).content[0].text).body).toBe('cached');
    expect(JSON.parse((await get({ messageId: '904' }, NO_ELICIT_CTX)).content[0].text).body).toBe('sent body');
    const already = JSON.parse((await get({ messageId: '905' }, NO_ELICIT_CTX)).content[0].text);
    expect(already.status).toBeUndefined();
  });

  it('refuses an uncached id — there is no subject or timestamp to show — without contacting OFW', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '906' }, NO_ELICIT_CTX);
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.error).toBe('MARK_READ_CONFIRMATION_UNAVAILABLE');
    expect(parsed.hint).toMatch(/ofw_sync_messages/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('allowMarkRead:false still refuses outright, with no confirmation offered', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request');
    upsertMessage(unreadInbox(907));
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '907', allowMarkRead: false }, NO_ELICIT_CTX);
    expect(JSON.parse(result.content[0].text).error).toBe('MARK_READ_BLOCKED');
  });

  it('OFW_ALLOW_MARK_READ=false still wins over confirmation', async () => {
    const prevAllow = process.env.OFW_ALLOW_MARK_READ;
    process.env.OFW_ALLOW_MARK_READ = 'false';
    try {
      const client = new OFWClient();
      vi.spyOn(client, 'request');
      upsertMessage(unreadInbox(908));
      setup(client);
      const result = await handlers.get('ofw_get_message')!({ messageId: '908' }, NO_ELICIT_CTX);
      expect(JSON.parse(result.content[0].text).error).toBe('MARK_READ_BLOCKED');
    } finally {
      if (prevAllow === undefined) delete process.env.OFW_ALLOW_MARK_READ;
      else process.env.OFW_ALLOW_MARK_READ = prevAllow;
    }
  });

  describe('ofw_sync_messages fetchUnreadBodies under confirmation', () => {
    const emptySync = () => vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
      synced: { inbox: 0 }, markedReadCount: 0, newMessagesTotal: 0, newMessagesTruncated: false,
      newUnreadInbox: [], refreshed: ['inbox'], notRefreshed: [], done: true, syncComplete: true, newMessages: [],
    } as never);

    it('syncs WITHOUT stamping, then previews every unread message it would open — and opens none', async () => {
      const client = new OFWClient();
      const spy = vi.spyOn(client, 'request');
      const syncSpy = emptySync();
      upsertMessage(unreadInbox(920));
      upsertMessage({ ...unreadInbox(921), subject: 'Dentist', sentAt: '2026-07-28T09:00:00' });
      setup(client);

      const preview = await callPreview(handlers.get('ofw_sync_messages')!, { fetchUnreadBodies: true });
      expect(syncSpy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: false });
      expect(preview.action).toBe('ofw.message.mark_read');
      const messages = preview.preview.messages as Array<Record<string, unknown>>;
      expect(messages.map((m) => m.messageId)).toEqual([921, 920]);
      expect(messages[0]).toMatchObject({ subject: 'Dentist', from: 'Alice', sentAt: '2026-07-28T09:00:00-04:00' });
      expect(messages[1]).toMatchObject({ subject: 'Pickup Friday', sentAtDisplay: 'Mon, Jul 27, 2026, 11:31 PM EDT' });
      expect(String(preview.preview.warning)).toMatch(/First Viewed/);
      expect(spy).not.toHaveBeenCalled();
      expect(getMessage(920)!.body).toBeNull();
    });

    it('with the token, opens exactly the approved messages and reports them', async () => {
      const client = new OFWClient();
      const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
        const id = Number(path.split('/').pop());
        return detail(id);
      });
      emptySync();
      upsertMessage(unreadInbox(922));
      setup(client);

      const result = await callConfirmed(handlers.get('ofw_sync_messages')!, { fetchUnreadBodies: true });
      const parsed = JSON.parse(result.content[0].text);
      expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/922');
      expect(parsed.unreadBodies).toMatchObject({ requested: true, fetched: true, opened: [922] });
      expect(getMessage(922)!.body).toBe('live body');
      expect(getMessage(922)!.fetchedBodyAt).not.toBeNull();
      // A confirmed opening is still an opening: reported, loudly.
      expect(parsed.markedReadCount).toBe(1);
      expect(parsed.markedRead).toEqual([expect.objectContaining({ id: 922, subject: 'Pickup Friday', from: 'Alice', viewedAt: null, reason: 'fetchUnreadBodies' })]);
      expect(Object.keys(parsed)[0]).toBe('warning');
      expect(parsed.warning).toMatch(/READ on OurFamilyWizard/);
    });

    it('a client that can be prompted is asked, naming the messages, and nothing is fetched', async () => {
      const client = new OFWClient();
      const spy = vi.spyOn(client, 'request');
      emptySync();
      upsertMessage(unreadInbox(923));
      setup(client);

      const result = await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true }, CAN_ASK_CTX) as unknown as {
        resultType: string;
        inputRequests: { confirmation: { params: { message: string } } };
      };
      expect(result.resultType).toBe('input_required');
      const prompt = result.inputRequests.confirmation.params.message;
      expect(prompt).toContain('"Pickup Friday"');
      expect(prompt).toContain('Mon, Jul 27, 2026, 11:31 PM EDT');
      expect(prompt).toMatch(/mark (them|it) read/);
      expect(spy).not.toHaveBeenCalled();
    });

    it('refuses a stale approval: the set of unread messages changed between the phases', async () => {
      const client = new OFWClient();
      const spy = vi.spyOn(client, 'request').mockResolvedValue(detail(924));
      emptySync();
      upsertMessage(unreadInbox(924));
      setup(client);

      const { confirmToken } = await callPreview(handlers.get('ofw_sync_messages')!, { fetchUnreadBodies: true });
      upsertMessage({ ...unreadInbox(925), sentAt: '2026-07-29T08:00:00' });
      const result = await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true, confirmToken }, NO_ELICIT_CTX);
      expect(result.isError).toBe(true);
      expect(spy).not.toHaveBeenCalled();
      expect(getMessage(924)!.body).toBeNull();
    });

    it('keeps opened messages in unreadInbox (pre-sync state) as bodyFetched, and drops them from the unread note', async () => {
      const client = new OFWClient();
      vi.spyOn(client, 'request').mockResolvedValue(detail(930));
      const hint = { id: 930, subject: 'Pickup Friday', from: 'Alice', sentAt: '2026-07-27T23:31:09', bodyFetched: false };
      const fresh = { id: 930, folder: 'inbox', from: 'Alice', subject: 'Pickup Friday', sentAt: '2026-07-27T23:31:09', read: false, bodyFetched: false };
      vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
        synced: { inbox: 1 }, markedReadCount: 0, newMessagesTotal: 1, newMessagesTruncated: false,
        newUnreadInbox: [hint], refreshed: ['inbox'], notRefreshed: [], done: true, syncComplete: true,
        note: syncModule.unreadInboxNote(1), newMessages: [fresh],
      } as never);
      upsertMessage(unreadInbox(930));
      setup(client);

      const parsed = JSON.parse((await callConfirmed(handlers.get('ofw_sync_messages')!, { fetchUnreadBodies: true })).content[0].text);
      // (jsonResponse adds the sentAt offset + sentAtDisplay; the rest is as sent.)
      expect(parsed.newUnreadInbox).toEqual([expect.objectContaining({ ...hint, sentAt: '2026-07-27T23:31:09-04:00', bodyFetched: true })]);
      expect(parsed.newMessages).toEqual([expect.objectContaining({ ...fresh, sentAt: '2026-07-27T23:31:09-04:00', bodyFetched: true })]);
      expect(parsed.note).not.toContain('cached without bodies');
      expect(parsed.note).toBe(syncModule.markedReadNote(parsed.markedRead));
    });

    it('keeps the other notes and recounts the unread still waiting', async () => {
      const client = new OFWClient();
      vi.spyOn(client, 'request').mockResolvedValue(detail(931));
      const hint = (id: number) => ({ id, subject: 'S', from: 'Alice', sentAt: '2026-07-27T23:31:09', bodyFetched: false });
      const paused = 'Paused after the request budget.';
      vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
        // 932 is a hint the cache does not hold, so it is not opened.
        synced: { inbox: 2 }, markedReadCount: 0, newMessagesTotal: 0, newMessagesTruncated: false,
        newUnreadInbox: [hint(931), hint(932)], refreshed: ['inbox'], notRefreshed: [], done: false, syncComplete: false,
        note: `${syncModule.unreadInboxNote(2)}\n\n${paused}`,
        newMessages: [931, 932].map((id) => ({ id, folder: 'inbox', from: 'Alice', subject: 'S', sentAt: '2026-07-27T23:31:09', read: false, bodyFetched: false })),
      } as never);
      upsertMessage(unreadInbox(931));
      setup(client);

      const parsed = JSON.parse((await callConfirmed(handlers.get('ofw_sync_messages')!, { fetchUnreadBodies: true })).content[0].text);
      expect(parsed.newUnreadInbox.map((h: { id: number; bodyFetched: boolean }) => [h.id, h.bodyFetched])).toEqual([[931, true], [932, false]]);
      expect(parsed.newMessages.map((m: { id: number; bodyFetched: boolean }) => [m.id, m.bodyFetched])).toEqual([[931, true], [932, false]]);
      expect(parsed.note).toBe(`${syncModule.markedReadNote(parsed.markedRead)}\n\n${paused}\n\n${syncModule.unreadInboxNote(1)}`);
    });

    it('caches what OFW returned: attachments harvested, missing fields never invented', async () => {
      const client = new OFWClient();
      const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
        if (path === '/pub/v3/messages/933') return { id: 933, subject: 'Pickup Friday', date: { dateTime: '2026-07-27T23:31:09' }, files: [77] };
        if (path === '/pub/v3/messages/934') return { ...detail(934), files: [] };
        return { id: 77, name: 'schedule.pdf', label: 'schedule', fileType: 'application/pdf', fileSize: 10 };
      });
      emptySync();
      upsertMessage(unreadInbox(933));
      upsertMessage({ ...unreadInbox(934), sentAt: '2026-07-20T08:00:00' });
      setup(client);

      await callConfirmed(handlers.get('ofw_sync_messages')!, { fetchUnreadBodies: true });
      const row = getMessage(933)!;
      expect(row.body).toBe('');
      expect(row.recipients).toEqual([{ userId: 1, name: 'Me', viewedAt: null }]);
      expect(spy.mock.calls.some(([, path]) => String(path).includes('77'))).toBe(true);
      expect(getMessage(934)!.body).toBe('live body');
    });

    it('shows the raw time when it cannot be parsed — never drops it', async () => {
      const client = new OFWClient();
      vi.spyOn(client, 'request');
      emptySync();
      upsertMessage({ ...unreadInbox(935), sentAt: 'sometime' });
      setup(client);
      const result = await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true }, CAN_ASK_CTX) as unknown as {
        inputRequests: { confirmation: { params: { message: string } } };
      };
      expect(result.inputRequests.confirmation.params.message).toContain('"Pickup Friday" — sometime');
    });

    it('asks nothing when no cached message would be stamped', async () => {
      const client = new OFWClient();
      const spy = vi.spyOn(client, 'request');
      emptySync();
      // Already read (OFW listed it read) and a sent message: neither can stamp.
      upsertMessage({ ...unreadInbox(926), listData: { id: 926, showNeverViewed: false }, recipients: [{ userId: 1, name: 'Me', viewedAt: '2026-07-27T23:40:00' }] });
      upsertMessage({ ...unreadInbox(927), folder: 'sent' });
      setup(client);

      const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true }, NO_ELICIT_CTX)).content[0].text);
      expect(parsed.status).toBeUndefined();
      expect(parsed.unreadBodies).toMatchObject({ requested: true, fetched: true, opened: [] });
      expect(spy).not.toHaveBeenCalled();
    });

    it('asks nothing when the inbox is not among the folders synced', async () => {
      const client = new OFWClient();
      const spy = vi.spyOn(client, 'request');
      const syncSpy = emptySync();
      upsertMessage(unreadInbox(936));
      setup(client);
      const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ folders: ['sent', 'drafts'], fetchUnreadBodies: true }, CAN_ASK_CTX)).content[0].text);
      expect(parsed.status).toBeUndefined();
      expect(parsed.unreadBodies).toBeUndefined();
      expect(syncSpy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: false });
      expect(spy).not.toHaveBeenCalled();
      expect(getMessage(936)!.body).toBeNull();
    });

    it('still asks when the inbox is one of the folders synced', async () => {
      const client = new OFWClient();
      vi.spyOn(client, 'request');
      emptySync();
      upsertMessage(unreadInbox(937));
      setup(client);
      const preview = await callPreview(handlers.get('ofw_sync_messages')!, { folders: ['inbox'], fetchUnreadBodies: true });
      expect((preview.preview.messages as Array<{ messageId: number }>).map((m) => m.messageId)).toEqual([937]);
    });

    it('asks nothing when unread bodies were not requested', async () => {
      const client = new OFWClient();
      emptySync();
      upsertMessage(unreadInbox(928));
      setup(client);
      const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({}, NO_ELICIT_CTX)).content[0].text);
      expect(parsed.status).toBeUndefined();
      expect(parsed.unreadBodies).toBeUndefined();
    });

    it('the OFW_ALLOW_MARK_READ ceiling wins: no prompt, and the refusal is reported', async () => {
      const prevAllow = process.env.OFW_ALLOW_MARK_READ;
      process.env.OFW_ALLOW_MARK_READ = 'false';
      try {
        const client = new OFWClient();
        const spy = vi.spyOn(client, 'request');
        emptySync();
        upsertMessage(unreadInbox(929));
        setup(client);
        const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true }, CAN_ASK_CTX)).content[0].text);
        expect(parsed.unreadBodies).toMatchObject({ fetched: false, gate: 'OFW_ALLOW_MARK_READ' });
        expect(spy).not.toHaveBeenCalled();
      } finally {
        if (prevAllow === undefined) delete process.env.OFW_ALLOW_MARK_READ;
        else process.env.OFW_ALLOW_MARK_READ = prevAllow;
      }
    });

    it('opens at most the newest batch per call and says how many remain', async () => {
      const client = new OFWClient();
      emptySync();
      vi.spyOn(client, 'request');
      for (let i = 0; i < 30; i++) {
        upsertMessage({ ...unreadInbox(1000 + i), sentAt: `2026-07-${String(1 + i).padStart(2, '0')}T08:00:00` });
      }
      setup(client);
      const preview = await callPreview(handlers.get('ofw_sync_messages')!, { fetchUnreadBodies: true });
      const messages = preview.preview.messages as Array<Record<string, unknown>>;
      expect(messages).toHaveLength(25);
      expect(messages[0].messageId).toBe(1029);
      expect(preview.preview.remaining).toBe(5);

      vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => detail(Number(path.split('/').pop())));
      const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true, confirmToken: preview.confirmToken }, NO_ELICIT_CTX)).content[0].text);
      expect(parsed.unreadBodies.opened).toHaveLength(25);
      expect(parsed.unreadBodies.remaining).toBe(5);
      expect(getMessage(1004)!.body).toBeNull();
    });
  });

  it('sync never stamps inside the walk, and the probes stay off — they cannot confirm per message', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({ systemFolders: [] });
    const syncSpy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
      synced: {}, refreshed: [], notRefreshed: [], syncComplete: true, newUnreadInbox: [], done: true, newMessages: [],
    } as never);
    setup(client);

    await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true });
    expect(syncSpy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: false });

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!({
      messageIds: [909], allowMarkRead: true,
    })).content[0].text);
    expect(parsed.items[0]).toMatchObject({ id: 909, skipped: true, reason: 'WOULD_MARK_READ' });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('ofw_download_attachment — disk writes are confined and never clobber', () => {
  function downloadClient(fileId: number, body = Buffer.from('payload')) {
    upsertAttachmentForMessage({ fileId, fileName: 'evil.sh', label: 'x', mimeType: 'text/plain', sizeBytes: body.length, metadata: {}, messageId: 0 });
    const c = new OFWClient();
    const bin = vi.spyOn(c, 'requestBinary').mockResolvedValue({ body, contentType: 'text/plain', suggestedFileName: 'evil.sh' } as never);
    setup(c);
    return bin;
  }

  it('is NOT annotated read-only: it creates files on disk', () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const configs = new Map<string, { annotations?: Record<string, unknown> }>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown) => {
      configs.set(name, config as { annotations?: Record<string, unknown> });
      return undefined as never;
    });
    registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);
    expect(configs.get('ofw_download_attachment')?.annotations?.readOnlyHint).toBe(false);
  });

  it('refuses a saveTo outside the attachments dir and writes nothing', async () => {
    const bin = downloadClient(801);
    const outside = mkdtempSync(join(tmpdir(), 'ofw-outside-'));
    try {
      const target = join(outside, '.zshrc');
      await expect(handlers.get('ofw_download_attachment')!({ fileId: 801, saveTo: target }))
        .rejects.toThrow(/outside the attachments directory/);
      expect(existsSync(target)).toBe(false);
      expect(bin).not.toHaveBeenCalled();
      await expect(handlers.get('ofw_download_attachment')!({ fileId: 801, saveTo: join(tmpDir, '..', 'escape.sh') }))
        .rejects.toThrow(/outside the attachments directory/);
      // A home-relative target is outside too (refused before anything is written).
      await expect(handlers.get('ofw_download_attachment')!({ fileId: 801, saveTo: '~/.ofw-mcp-test-must-not-exist' }))
        .rejects.toThrow(/outside the attachments directory/);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('refuses a saveTo that reaches outside through a symlinked directory', async () => {
    downloadClient(802);
    const outside = mkdtempSync(join(tmpdir(), 'ofw-outside-'));
    try {
      symlinkSync(outside, join(tmpDir, 'link'));
      await expect(handlers.get('ofw_download_attachment')!({ fileId: 802, saveTo: join(tmpDir, 'link', 'sub', 'x.sh') }))
        .rejects.toThrow(/outside the attachments directory/);
      expect(existsSync(join(outside, 'sub', 'x.sh'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('resolves a relative saveTo inside the attachments dir', async () => {
    downloadClient(803);
    const out = JSON.parse((await handlers.get('ofw_download_attachment')!({ fileId: 803, saveTo: 'case/evidence.sh' })).content[0].text);
    expect(out.path).toBe(join(tmpDir, 'case', 'evidence.sh'));
    expect(readFileSync(out.path, 'utf8')).toBe('payload');
  });

  it('never overwrites an existing file unless force:true, and never follows a symlink at the target', async () => {
    downloadClient(804);
    const dest = join(tmpDir, 'existing.txt');
    writeFileSync(dest, 'user data');
    await expect(handlers.get('ofw_download_attachment')!({ fileId: 804, saveTo: dest }))
      .rejects.toThrow(/already exists/);
    expect(readFileSync(dest, 'utf8')).toBe('user data');

    // A symlink planted at the target must not redirect the write.
    const outside = mkdtempSync(join(tmpdir(), 'ofw-outside-'));
    try {
      const victim = join(outside, 'victim');
      writeFileSync(victim, 'precious');
      symlinkSync(victim, join(tmpDir, 'planted'));
      await expect(handlers.get('ofw_download_attachment')!({ fileId: 804, saveTo: join(tmpDir, 'planted') }))
        .rejects.toThrow(/already exists/);
      await handlers.get('ofw_download_attachment')!({ fileId: 804, saveTo: join(tmpDir, 'planted'), force: true });
      expect(readFileSync(victim, 'utf8')).toBe('precious');
      expect(lstatSync(join(tmpDir, 'planted')).isSymbolicLink()).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }

    const out = JSON.parse((await handlers.get('ofw_download_attachment')!({ fileId: 804, saveTo: dest, force: true })).content[0].text);
    expect(readFileSync(out.path, 'utf8')).toBe('payload');
    expect(statSync(out.path).mode & 0o777).toBe(0o600);
  });
});

describe('ofw_download_attachment', () => {
  it('fetches metadata + bytes, writes file, returns path/mime/size', async () => {
    const client = new OFWClient();
    const xlsxBytes = Buffer.from('PKfake-xlsx-content', 'utf8');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 50015547,
      label: 'Hall Holiday Schedules 2026 - 2027.xlsx',
      fileName: 'Hall_Holiday_Schedules_2026_-_2027.xlsx',
      fileType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      fileSize: xlsxBytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: xlsxBytes,
      contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      suggestedFileName: 'Hall_Holiday_Schedules_2026_-_2027.xlsx',
    });
    setup(client);

    const downloadDir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      const result = await handlers.get('ofw_download_attachment')!({ fileId: 50015547, saveTo: downloadDir + '/' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.fileId).toBe(50015547);
      expect(parsed.path).toMatch(/Hall_Holiday_Schedules/);
      expect(parsed.mimeType).toContain('spreadsheetml');
      expect(parsed.sizeBytes).toBe(xlsxBytes.length);
      // File actually exists on disk
      const written = readFileSync(parsed.path);
      expect(written.equals(xlsxBytes)).toBe(true);
    } finally {
      rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  it('sanitizes a co-parent-controlled ../ filename so the write stays in the target dir', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('evil-bytes', 'utf8');
    // The co-parent who uploaded the file controls the metadata fileName.
    const malicious = '../../../../tmp/ofw-traversal-evil.png';
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 66, label: malicious, fileName: malicious,
      fileType: 'image/png', fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: 'image/png', suggestedFileName: malicious,
    });
    setup(client);

    const downloadDir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      const result = await handlers.get('ofw_download_attachment')!({ fileId: 66, saveTo: downloadDir + '/' });
      const parsed = JSON.parse(result.content[0].text);
      // The written path must stay directly under the requested dir…
      expect(resolve(dirname(parsed.path))).toBe(resolve(downloadDir));
      // …with the traversal segments stripped (basename only).
      expect(parsed.path).toMatch(/66-ofw-traversal-evil\.png$/);
      expect(parsed.path).not.toContain('..');
      expect(readFileSync(parsed.path).equals(bytes)).toBe(true);
    } finally {
      rmSync(downloadDir, { recursive: true, force: true });
    }
  });

  it('inline:true returns ImageContent for image MIME and writes no file', async () => {
    const client = new OFWClient();
    const pngBytes = Buffer.from('\x89PNGfake-png-bytes', 'binary');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 42, fileName: 'kid.png', label: 'kid.png',
      fileType: 'image/png', fileSize: pngBytes.length,
    });
    const binSpy = vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: pngBytes, contentType: 'image/png', suggestedFileName: 'kid.png',
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 42, inline: true });
    expect(binSpy).toHaveBeenCalledTimes(1);
    expect(result.content).toHaveLength(2);
    const meta = JSON.parse(result.content[0].text);
    expect(meta).toMatchObject({ fileId: 42, fileName: 'kid.png', mimeType: 'image/png', mode: 'inline', sizeBytes: pngBytes.length });
    const img = result.content[1];
    expect(img.type).toBe('image');
    expect(img.mimeType).toBe('image/png');
    expect(Buffer.from(img.data, 'base64').equals(pngBytes)).toBe(true);
  });

  it('inline:true returns EmbeddedResource blob for non-image MIME', async () => {
    const client = new OFWClient();
    const pdfBytes = Buffer.from('%PDF-1.4 fake pdf', 'utf8');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 7, fileName: 'receipt.pdf', label: 'receipt.pdf',
      fileType: 'application/pdf', fileSize: pdfBytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: pdfBytes, contentType: 'application/pdf', suggestedFileName: 'receipt.pdf',
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 7, inline: true });
    expect(result.content).toHaveLength(2);
    const res = result.content[1];
    expect(res.type).toBe('resource');
    expect(res.resource.mimeType).toBe('application/pdf');
    expect(res.resource.uri).toBe('ofw://attachment/7/receipt.pdf');
    expect(Buffer.from(res.resource.blob, 'base64').equals(pdfBytes)).toBe(true);
  });

  it('OFW_INLINE_ATTACHMENTS=true makes inline the default when arg is omitted', async () => {
    const prev = process.env.OFW_INLINE_ATTACHMENTS;
    process.env.OFW_INLINE_ATTACHMENTS = 'true';
    try {
      const client = new OFWClient();
      const bytes = Buffer.from('env-flipped', 'utf8');
      vi.spyOn(client, 'request').mockResolvedValueOnce({
        fileId: 11, fileName: 'memo.txt', label: 'memo.txt',
        fileType: 'text/plain', fileSize: bytes.length,
      });
      vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
        body: bytes, contentType: 'text/plain', suggestedFileName: 'memo.txt',
      });
      setup(client);

      // No inline arg — should default to inline because of the env var.
      const result = await handlers.get('ofw_download_attachment')!({ fileId: 11 });
      const meta = JSON.parse(result.content[0].text);
      expect(meta.mode).toBe('inline');
      // A text file is delivered as its content, not as bytes the host may refuse.
      expect(meta.deliveredVia).toBe('extracted');
      expect(meta.extracted).toEqual({ kind: 'text', text: bytes.toString('utf8') });
    } finally {
      if (prev === undefined) delete process.env.OFW_INLINE_ATTACHMENTS;
      else process.env.OFW_INLINE_ATTACHMENTS = prev;
    }
  });

  it('explicit inline:false overrides OFW_INLINE_ATTACHMENTS=true', async () => {
    const prev = process.env.OFW_INLINE_ATTACHMENTS;
    process.env.OFW_INLINE_ATTACHMENTS = 'true';
    try {
      const client = new OFWClient();
      vi.spyOn(client, 'request').mockResolvedValueOnce({
        fileId: 12, fileName: 'memo.txt', label: 'memo.txt',
        fileType: 'text/plain', fileSize: 4,
      });
      vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
        body: Buffer.from('data'), contentType: 'text/plain', suggestedFileName: 'memo.txt',
      });
      setup(client);
      const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
      try {
        const result = await handlers.get('ofw_download_attachment')!({ fileId: 12, inline: false, saveTo: dir + '/' });
        const parsed = JSON.parse(result.content[0].text);
        expect(parsed.path).toMatch(/memo\.txt$/);
        expect(parsed.mode).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      if (prev === undefined) delete process.env.OFW_INLINE_ATTACHMENTS;
      else process.env.OFW_INLINE_ATTACHMENTS = prev;
    }
  });

  it('inline:true reuses on-disk bytes instead of re-fetching when previously downloaded', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('local-copy', 'utf8');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 99, fileName: 'note.txt', label: 'note.txt',
      fileType: 'text/plain', fileSize: bytes.length,
    });
    const binSpy = vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: 'text/plain', suggestedFileName: 'note.txt',
    });
    setup(client);

    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      // First: disk download populates downloadedPath.
      await handlers.get('ofw_download_attachment')!({ fileId: 99, saveTo: dir + '/' });
      // Second: inline mode should read from disk, not hit the network.
      const result = await handlers.get('ofw_download_attachment')!({ fileId: 99, inline: true });
      expect(binSpy).toHaveBeenCalledTimes(1);
      const meta = JSON.parse(result.content[0].text);
      expect(meta.extracted).toEqual({ kind: 'text', text: 'local-copy' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('inline:true falls through to a network fetch when the on-disk copy is missing', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('fresh-bytes', 'utf8');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 77, fileName: 'gone.txt', label: 'gone.txt',
      fileType: 'text/plain', fileSize: bytes.length,
    });
    const binSpy = vi.spyOn(client, 'requestBinary')
      .mockResolvedValueOnce({ body: bytes, contentType: 'text/plain', suggestedFileName: 'gone.txt' })
      .mockResolvedValueOnce({ body: bytes, contentType: 'text/plain', suggestedFileName: 'gone.txt' });
    setup(client);

    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      // Populate downloadedPath in the attachment cache, then delete the actual file.
      const first = await handlers.get('ofw_download_attachment')!({ fileId: 77, saveTo: dir + '/' });
      const path = JSON.parse(first.content[0].text).path;
      rmSync(path);

      // Inline mode should detect the missing file and re-fetch from the network.
      const result = await handlers.get('ofw_download_attachment')!({ fileId: 77, inline: true });
      expect(binSpy).toHaveBeenCalledTimes(2);
      const meta = JSON.parse(result.content[0].text);
      expect(meta.extracted).toEqual({ kind: 'text', text: 'fresh-bytes' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('inline:true falls back to cached mime/filename when the server omits Content-Type/Disposition', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('%PDF-1.4 fake', 'utf8');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 88, fileName: 'cached.pdf', label: 'cached.pdf',
      fileType: 'application/pdf', fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: null, suggestedFileName: null,
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 88, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.mimeType).toBe('application/pdf');
    expect(meta.fileName).toBe('cached.pdf');
    const res = result.content[1];
    expect(res.type).toBe('resource');
    expect(res.resource.mimeType).toBe('application/pdf');
    expect(res.resource.uri).toBe('ofw://attachment/88/cached.pdf');
  });

  it('disk mode falls back to cached mime/filename when the server omits Content-Type/Disposition', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('zipdata', 'utf8');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 89, fileName: 'archive.zip', label: 'archive.zip',
      fileType: 'application/zip', fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: null, suggestedFileName: null,
    });
    setup(client);

    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      const result = await handlers.get('ofw_download_attachment')!({ fileId: 89, saveTo: dir + '/' });
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.mimeType).toBe('application/zip');
      expect(parsed.fileName).toBe('archive.zip');
      expect(parsed.path.endsWith('89-archive.zip')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips re-download when the file is already at the same path (no force)', async () => {
    const client = new OFWClient();
    const reqSpy = vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 1, fileName: 'a.txt', label: 'a.txt', fileType: 'text/plain', fileSize: 4,
    });
    const binSpy = vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: Buffer.from('data'),
      contentType: 'text/plain',
      suggestedFileName: 'a.txt',
    });
    setup(client);
    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      // First call downloads.
      await handlers.get('ofw_download_attachment')!({ fileId: 1, saveTo: dir + '/' });
      // Second call should hit the short-circuit.
      const second = await handlers.get('ofw_download_attachment')!({ fileId: 1, saveTo: dir + '/' });
      expect(binSpy).toHaveBeenCalledTimes(1);
      const parsed = JSON.parse(second.content[0].text);
      expect(parsed.note).toBe('already downloaded');
    } finally {
      rmSync(dir, { recursive: true, force: true });
      void reqSpy; // silence unused-var lint
    }
  });

  // Real magic-number signatures for the sniff path.
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngFixture = (extra = 'png-body'): Buffer => Buffer.concat([PNG_SIG, Buffer.from(extra)]);
  const jpegFixture = (): Buffer => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')]);
  const gifFixture = (): Buffer => Buffer.from('GIF89a' + 'gif-body');
  const webpFixture = (): Buffer => Buffer.concat([
    Buffer.from('RIFF'), Buffer.from([0x00, 0x00, 0x00, 0x00]), Buffer.from('WEBP'), Buffer.from('webp-body'),
  ]);

  // Build a fresh handler set backed by a hosted (no-filesystem) AttachmentIO.
  function setupHosted(client: OFWClient): Map<string, ToolHandler> {
    const hostedIO: AttachmentIO = {
      supportsDisk: false,
      resolveUpload: (): Promise<ResolvedUpload> => Promise.reject(new Error('no disk')),
      readDownloaded: (): Buffer | null => { throw new Error('no disk'); },
      writeDownload: async (): Promise<void> => { throw new Error('no disk'); },
    };
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const localHandlers = new Map<string, ToolHandler>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, _config: unknown, cb: unknown) => {
      localHandlers.set(name, cb as ToolHandler);
      return undefined as never;
    });
    registerMessageTools(server, client, cacheProvider, hostedIO);
    return localHandlers;
  }

  it('strips a charset parameter off an image Content-Type before rendering (repro fileId 57291220)', async () => {
    const client = new OFWClient();
    const bytes = pngFixture('IMG_9905');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 57291220, fileName: 'IMG_9905.png', label: 'IMG_9905.png',
      fileType: 'image/png', fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      // OFW hands back a bogus charset on a binary attachment.
      body: bytes, contentType: 'image/png;charset=UTF-8', suggestedFileName: 'IMG_9905.png',
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 57291220, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.mimeType).toBe('image/png');
    const img = result.content[1];
    expect(img.type).toBe('image');
    // Bare media type only — no ";" parameter the host would reject.
    expect(img.mimeType).toBe('image/png');
    expect(img.mimeType).not.toContain(';');
    expect(Buffer.from(img.data, 'base64').equals(bytes)).toBe(true);
  });

  it('sniffs a PNG from the bytes when the upstream Content-Type is wrong', async () => {
    const client = new OFWClient();
    const bytes = pngFixture();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 201, fileName: 'photo.bin', label: 'photo.bin',
      fileType: 'application/octet-stream', fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      // Lying header + non-image extension — only the magic number is truthful.
      body: bytes, contentType: 'text/plain;charset=UTF-8', suggestedFileName: 'photo.bin',
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 201, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.mimeType).toBe('image/png');
    expect(result.content[1].type).toBe('image');
    expect(result.content[1].mimeType).toBe('image/png');
  });

  it.each([
    ['JPEG', 'image/jpeg', 'image/jpeg;charset=UTF-8', 'p.jpg', jpegFixture],
    ['GIF', 'image/gif', 'image/gif; charset=binary', 'p.gif', gifFixture],
    ['WEBP', 'image/webp', 'image/webp;charset=UTF-8', 'p.webp', webpFixture],
  ] as const)('normalizes a parameter-laden %s Content-Type and renders it inline', async (_label, bare, header, name, make) => {
    const client = new OFWClient();
    const bytes = make();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 300, fileName: name, label: name, fileType: bare, fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: header, suggestedFileName: name,
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 300, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.mimeType).toBe(bare);
    const img = result.content[1];
    expect(img.type).toBe('image');
    expect(img.mimeType).toBe(bare);
    expect(Buffer.from(img.data, 'base64').equals(bytes)).toBe(true);
  });

  it('returns a non-renderable type (docx) as an EmbeddedResource with a normalized mime', async () => {
    const client = new OFWClient();
    const docx = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const bytes = Buffer.from('PK\x03\x04 fake docx', 'binary');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 400, fileName: 'brief.docx', label: 'brief.docx', fileType: docx, fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: `${docx}; name=brief.docx`, suggestedFileName: 'brief.docx',
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 400, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.mimeType).toBe(docx);
    const res = result.content[1];
    expect(res.type).toBe('resource');
    expect(res.resource.mimeType).toBe(docx);
    expect(res.resource.mimeType).not.toContain(';');
    expect(Buffer.from(res.resource.blob, 'base64').equals(bytes)).toBe(true);
  });

  it('normalizes a PDF Content-Type carrying a name parameter', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('%PDF-1.7 body', 'utf8');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 500, fileName: 'statement.pdf', label: 'statement.pdf',
      fileType: 'application/pdf', fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: 'application/pdf; name="statement.pdf"', suggestedFileName: 'statement.pdf',
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 500, inline: true });
    expect(result.content[1].resource.mimeType).toBe('application/pdf');
  });

  it('hosted (no disk): explicit inline:false still returns bytes and marks forcedInline', async () => {
    const client = new OFWClient();
    const bytes = pngFixture('hosted');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 600, fileName: 'kid.png', label: 'kid.png',
      fileType: 'image/png', fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: 'image/png;charset=UTF-8', suggestedFileName: 'kid.png',
    });
    const hosted = setupHosted(client);

    // Caller asks for disk explicitly; the connector has none, so inline is forced
    // rather than erroring — the request must not be a dead end.
    const result = await hosted.get('ofw_download_attachment')!({ fileId: 600, inline: false, saveTo: '/tmp/x.png' });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.mode).toBe('inline');
    expect(meta.forcedInline).toBe(true);
    expect(meta.mimeType).toBe('image/png');
    const img = result.content[1];
    expect(img.type).toBe('image');
    expect(Buffer.from(img.data, 'base64').equals(bytes)).toBe(true);
  });

  it('over-cap image: tool error that suggests disk mode locally but not when hosted (mcp-host#952)', async () => {
    const big = Buffer.concat([PNG_SIG, Buffer.alloc(MAX_INLINE_BYTES)]);
    const mockFetch = (client: OFWClient, fileId: number): void => {
      vi.spyOn(client, 'request').mockResolvedValueOnce({
        fileId, fileName: 'huge.png', label: 'huge.png', fileType: 'image/png', fileSize: big.length,
      });
      vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
        body: big, contentType: 'image/png', suggestedFileName: 'huge.png',
      });
    };

    const hostedClient = new OFWClient();
    mockFetch(hostedClient, 610);
    const hosted = setupHosted(hostedClient);
    const hostedErr = await hosted.get('ofw_download_attachment')!({ fileId: 610, inline: true })
      .then(() => null, (e: Error) => e);
    expect(hostedErr?.message).toMatch(/over the 10 MiB limit/);
    expect(hostedErr?.message).not.toMatch(/inline:false/);

    const localClient = new OFWClient();
    mockFetch(localClient, 611);
    setup(localClient);
    await expect(handlers.get('ofw_download_attachment')!({ fileId: 611, inline: true }))
      .rejects.toThrow(/pass inline:false to save it to disk/);
  });

  it('hosted (no disk): default inline is not marked forcedInline', async () => {
    const prev = process.env.OFW_INLINE_ATTACHMENTS;
    process.env.OFW_INLINE_ATTACHMENTS = 'true';
    try {
      const client = new OFWClient();
      const bytes = pngFixture('default');
      vi.spyOn(client, 'request').mockResolvedValueOnce({
        fileId: 601, fileName: 'kid.png', label: 'kid.png',
        fileType: 'image/png', fileSize: bytes.length,
      });
      vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
        body: bytes, contentType: 'image/png', suggestedFileName: 'kid.png',
      });
      const hosted = setupHosted(client);

      const result = await hosted.get('ofw_download_attachment')!({ fileId: 601 });
      const meta = JSON.parse(result.content[0].text);
      expect(meta.mode).toBe('inline');
      expect(meta.forcedInline).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.OFW_INLINE_ATTACHMENTS;
      else process.env.OFW_INLINE_ATTACHMENTS = prev;
    }
  });

  it('byte integrity: inline base64 round-trips a large image unchanged', async () => {
    const client = new OFWClient();
    // A body large enough to exercise base64 chunking; deterministic contents.
    const big = Buffer.concat([PNG_SIG, Buffer.alloc(525245 - PNG_SIG.length, 0xab)]);
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 57291220, fileName: 'IMG_9905.png', label: 'IMG_9905.png',
      fileType: 'image/png', fileSize: big.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: big, contentType: 'image/png;charset=UTF-8', suggestedFileName: 'IMG_9905.png',
    });
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 57291220, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.sizeBytes).toBe(525245);
    const decoded = Buffer.from(result.content[1].data, 'base64');
    expect(decoded.length).toBe(525245);
    expect(decoded.equals(big)).toBe(true);
  });

  it('disk mode normalizes the returned mime (bytes sniffed) and the no-op mime too', async () => {
    const client = new OFWClient();
    const bytes = pngFixture('disk');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 700, fileName: 'shot.png', label: 'shot.png',
      fileType: 'image/png', fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: 'image/png;charset=UTF-8', suggestedFileName: 'shot.png',
    });
    setup(client);
    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      const first = await handlers.get('ofw_download_attachment')!({ fileId: 700, saveTo: dir + '/' });
      const parsed = JSON.parse(first.content[0].text);
      expect(parsed.mimeType).toBe('image/png');
      expect(parsed.mimeType).not.toContain(';');
      // No-op path also reports a bare mime (sourced from cached metadata).
      const second = await handlers.get('ofw_download_attachment')!({ fileId: 700, saveTo: dir + '/' });
      const parsed2 = JSON.parse(second.content[0].text);
      expect(parsed2.note).toBe('already downloaded');
      expect(parsed2.mimeType).toBe('image/png');
      expect(parsed2.mimeType).not.toContain(';');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ------------------------------------------------------------------
  // Delivery ladder: a successful fetch must always produce readable content.
  // ------------------------------------------------------------------

  /** Wire up one attachment fetch with the given bytes and metadata. */
  function stubAttachment(
    client: OFWClient, fileId: number, fileName: string, mimeType: string, bytes: Buffer,
  ): void {
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId, fileName, label: fileName, fileType: mimeType, fileSize: bytes.length,
    });
    vi.spyOn(client, 'requestBinary').mockResolvedValueOnce({
      body: bytes, contentType: mimeType, suggestedFileName: fileName,
    });
  }

  const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

  it('repro (fileId 50015547): an .xlsx comes back as extracted sheet contents', async () => {
    const client = new OFWClient();
    const bytes = makeXlsx({
      sharedStrings: ['Holiday', '2026 Parent', '2027 Parent', 'Thanksgiving', 'Mother', 'Father', 'Christmas'],
      sheets: [{
        name: '2026',
        rows: xlsxSheetData([
          [{ ref: 'A1', t: 's', v: '0' }, { ref: 'B1', t: 's', v: '1' }, { ref: 'C1', t: 's', v: '2' }],
          [{ ref: 'A2', t: 's', v: '3' }, { ref: 'B2', t: 's', v: '4' }, { ref: 'C2', t: 's', v: '5' }],
          [{ ref: 'A3', t: 's', v: '6' }, { ref: 'B3', t: 's', v: '5' }, { ref: 'C3', t: 's', v: '4' }],
        ]),
      }],
    });
    stubAttachment(client, 50015547, 'Hall_Holiday_Schedules_2026_-_2027.xlsx', XLSX_MIME, bytes);
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 50015547, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.mimeType).toBe(XLSX_MIME);
    expect(meta.deliveredVia).toBe('extracted');
    expect(meta.truncated).toBe(false);
    expect(meta.extracted.kind).toBe('spreadsheet');
    expect(meta.extracted.sheets).toHaveLength(1);
    const [sheet] = meta.extracted.sheets;
    expect(sheet.name).toBe('2026');
    expect(sheet.rows).toBe(3);
    expect(sheet.cols).toBe(3);
    expect(sheet.csv).toContain('Thanksgiving,Mother,Father');
    // The old failure mode: bytes delivered, nothing readable.
    expect(JSON.stringify(result.content)).not.toContain('not currently supported');
  });

  it('a PDF comes back as extracted page text', async () => {
    const client = new OFWClient();
    const bytes = makePdf({ pages: [showText('Proposed parenting time 2026')], compress: true });
    stubAttachment(client, 900, 'proposal.pdf', 'application/pdf', bytes);
    setup(client);

    const meta = JSON.parse(
      (await handlers.get('ofw_download_attachment')!({ fileId: 900, inline: true })).content[0].text,
    );
    expect(meta.deliveredVia).toBe('extracted');
    expect(meta.extracted).toMatchObject({
      kind: 'pdf', textLayer: true, pages: [{ number: 1, text: 'Proposed parenting time 2026' }],
    });
  });

  it('a scanned PDF says so instead of returning a silently empty document', async () => {
    const client = new OFWClient();
    stubAttachment(client, 901, 'scan.pdf', 'application/pdf',
      makePdf({ pages: ['q 612 0 0 792 0 0 cm /Im0 Do Q'] }));
    setup(client);

    const meta = JSON.parse(
      (await handlers.get('ofw_download_attachment')!({ fileId: 901, inline: true })).content[0].text,
    );
    expect(meta.extracted.textLayer).toBe(false);
    expect(meta.extracted.note).toMatch(/OCR/);
  });

  it('a .docx comes back as text with its heading and table structure', async () => {
    const client = new OFWClient();
    const body = '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Holidays</w:t></w:r></w:p>'
      + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Thanksgiving</w:t></w:r></w:p></w:tc>'
      + '<w:tc><w:p><w:r><w:t>Mother</w:t></w:r></w:p></w:tc></w:tr></w:tbl>';
    stubAttachment(client, 902, 'schedule.docx',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', makeDocx(body));
    setup(client);

    const meta = JSON.parse(
      (await handlers.get('ofw_download_attachment')!({ fileId: 902, inline: true })).content[0].text,
    );
    expect(meta.extracted).toEqual({
      kind: 'document', text: '# Holidays\n\n| Thanksgiving | Mother |',
    });
  });

  it('a .pptx comes back as per-slide text plus speaker notes', async () => {
    const client = new OFWClient();
    stubAttachment(client, 903, 'deck.pptx',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      makePptx([{ paragraphs: ['Parenting plan'], notes: ['Mention pickup times'] }]));
    setup(client);

    const meta = JSON.parse(
      (await handlers.get('ofw_download_attachment')!({ fileId: 903, inline: true })).content[0].text,
    );
    expect(meta.extracted.slides).toEqual([
      { number: 1, text: 'Parenting plan', notes: 'Mention pickup times' },
    ]);
  });

  it('honours a sheet range and reports what the character budget dropped', async () => {
    const client = new OFWClient();
    const bigRows = Array.from({ length: 200 }, (_, i) => [{ ref: `A${i + 1}`, v: String(100000 + i) }]);
    const bytes = makeXlsx({
      sheets: [
        { name: '2026', rows: xlsxSheetData(bigRows) },
        { name: '2027', rows: xlsxSheetData(bigRows) },
        { name: 'Notes', rows: xlsxSheetData([[{ ref: 'A1', v: '1' }]]) },
      ],
    });
    stubAttachment(client, 904, 'big.xlsx', XLSX_MIME, bytes);
    setup(client);

    const meta = JSON.parse((await handlers.get('ofw_download_attachment')!({
      fileId: 904, inline: true, parts: '1-2', maxChars: 500,
    })).content[0].text);

    expect(meta.truncated).toBe(true);
    // Sheet 3 was never selected; sheet 2 fell off the character budget.
    expect(meta.extracted.omitted).toEqual([
      'Notes',
      '2027 (omitted: response character budget)',
    ]);
    const [first] = meta.extracted.sheets;
    expect(first.name).toBe('2026');
    expect(first.truncated).toBe(true);
    expect(first.csv.length).toBeLessThanOrEqual(500);
    // The row count reports what actually came back, not the sheet's real size.
    expect(first.rows).toBe(first.csv.split('\n').length);
    expect(first.rows).toBeLessThan(200);
  });

  it('falls through to raw bytes for a type with no extractor, naming what it tried', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from([0x50, 0x4b, 0x05, 0x06, 0xff, 0x00, 0x13, 0x37]);
    stubAttachment(client, 905, 'archive.zip', 'application/zip', bytes);
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 905, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.deliveredVia).toBe('blob');
    expect(meta.sizeBytes).toBe(bytes.length);
    expect(meta.deliveryAttempts).toEqual(['no text extractor for application/zip (archive.zip)']);
    const res = result.content[1];
    expect(res.type).toBe('resource');
    // Byte-for-byte intact.
    expect(Buffer.from(res.resource.blob, 'base64').equals(bytes)).toBe(true);
  });

  it('reports why a malformed file of an extractable type fell back to bytes', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('this is not really a workbook', 'utf8');
    stubAttachment(client, 906, 'broken.xlsx', XLSX_MIME, bytes);
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 906, inline: true });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.deliveredVia).toBe('blob');
    expect(meta.deliveryAttempts[0]).toMatch(/extraction failed: .*ZIP/i);
    expect(Buffer.from(result.content[1].resource.blob, 'base64').equals(bytes)).toBe(true);
  });

  it('extract:false returns the raw bytes for an extractable type', async () => {
    const client = new OFWClient();
    const bytes = makeXlsx({ sheets: [{ name: 'S', rows: xlsxSheetData([[{ ref: 'A1', v: '1' }]]) }] });
    stubAttachment(client, 907, 'sheet.xlsx', XLSX_MIME, bytes);
    setup(client);

    const result = await handlers.get('ofw_download_attachment')!({ fileId: 907, inline: true, extract: false });
    const meta = JSON.parse(result.content[0].text);
    expect(meta.deliveredVia).toBe('blob');
    expect(meta.deliveryAttempts).toEqual(['extraction skipped (extract:false)']);
    expect(Buffer.from(result.content[1].resource.blob, 'base64').equals(bytes)).toBe(true);
  });

  it('hosted (no disk): a saveTo request still returns extracted content', async () => {
    const client = new OFWClient();
    const bytes = makeXlsx({
      sharedStrings: ['Spring Break'],
      sheets: [{ name: '2026', rows: xlsxSheetData([[{ ref: 'A1', t: 's', v: '0' }]]) }],
    });
    stubAttachment(client, 908, 'schedule.xlsx', XLSX_MIME, bytes);
    const hosted = setupHosted(client);

    const result = await hosted.get('ofw_download_attachment')!({
      fileId: 908, inline: false, saveTo: '/tmp/nope.xlsx',
    });
    const meta = JSON.parse(result.content[0].text);
    // The disk path could not be honoured, and that is stated — but the content
    // still arrives, which is the whole point.
    expect(meta.forcedInline).toBe(true);
    expect(meta.deliveredVia).toBe('extracted');
    expect(meta.extracted.sheets[0].csv).toBe('Spring Break');
  });

  it('disk mode with extract:true returns both the saved path and the content', async () => {
    const client = new OFWClient();
    const bytes = makeXlsx({
      sharedStrings: ['Winter Break'],
      sheets: [{ name: '2027', rows: xlsxSheetData([[{ ref: 'A1', t: 's', v: '0' }]]) }],
    });
    stubAttachment(client, 909, 'winter.xlsx', XLSX_MIME, bytes);
    setup(client);

    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      const parsed = JSON.parse((await handlers.get('ofw_download_attachment')!({
        fileId: 909, saveTo: dir + '/', extract: true,
      })).content[0].text);
      expect(parsed.path).toMatch(/winter\.xlsx$/);
      expect(readFileSync(parsed.path).equals(bytes)).toBe(true);
      expect(parsed.extracted.sheets[0].csv).toBe('Winter Break');
      expect(parsed.truncated).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disk mode extracts from the existing copy on a repeat call, without re-fetching', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('cached note', 'utf8');
    stubAttachment(client, 910, 'note.txt', 'text/plain', bytes);
    setup(client);

    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      await handlers.get('ofw_download_attachment')!({ fileId: 910, saveTo: dir + '/' });
      const second = JSON.parse((await handlers.get('ofw_download_attachment')!({
        fileId: 910, saveTo: dir + '/', extract: true,
      })).content[0].text);
      expect(second.note).toBe('already downloaded');
      expect(second.extracted).toEqual({ kind: 'text', text: 'cached note' });
      // Only the first call hit the network.
      expect(client.requestBinary).toHaveBeenCalledTimes(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('re-downloads rather than answering "already downloaded" with no content', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from('vanished note', 'utf8');
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      fileId: 911, fileName: 'gone.txt', label: 'gone.txt', fileType: 'text/plain', fileSize: bytes.length,
    });
    const binSpy = vi.spyOn(client, 'requestBinary')
      .mockResolvedValue({ body: bytes, contentType: 'text/plain', suggestedFileName: 'gone.txt' });
    setup(client);

    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      const first = JSON.parse((await handlers.get('ofw_download_attachment')!({
        fileId: 911, saveTo: dir + '/',
      })).content[0].text);
      rmSync(first.path); // the local copy disappears behind our back

      const second = JSON.parse((await handlers.get('ofw_download_attachment')!({
        fileId: 911, saveTo: dir + '/', extract: true,
      })).content[0].text);
      expect(binSpy).toHaveBeenCalledTimes(2);
      expect(second.note).toBeUndefined();
      expect(second.extracted).toEqual({ kind: 'text', text: 'vanished note' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('disk mode reports why an unextractable file yielded no content', async () => {
    const client = new OFWClient();
    const bytes = Buffer.from([0x00, 0x01, 0x02]);
    stubAttachment(client, 912, 'blob.bin', 'application/octet-stream', bytes);
    setup(client);

    const dir = mkdtempSync(join(tmpDir, 'ofw-dl-'));
    try {
      const parsed = JSON.parse((await handlers.get('ofw_download_attachment')!({
        fileId: 912, saveTo: dir + '/', extract: true,
      })).content[0].text);
      expect(parsed.extracted).toBeUndefined();
      expect(parsed.reason).toMatch(/no text extractor/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

});

describe('ofw_get_message attachments backfill', () => {
  it('re-fetches detail to harvest fileIds when listData.files > 0 but cache is empty', async () => {
    // Simulate a message bodied before attachment caching existed:
    // body present, listData has files count, attachments table empty.
    upsertMessage({
      id: 7777, folder: 'inbox', subject: 'has attachment',
      fromUser: 'Alice', sentAt: '2026-05-14T12:00:00Z',
      recipients: [], body: 'see attached',
      fetchedBodyAt: '2026-05-13T00:00:00Z',
      replyToId: null, chainRootId: null,
      listData: { id: 7777, files: 1, preview: 'see…' },
    });

    const client = new OFWClient();
    // First call: detail re-fetch returns files array.
    // Second call: attachment metadata fetch for fileId 4242.
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ id: 7777, body: 'see attached', files: [4242] })
      .mockResolvedValueOnce({
        fileId: 4242, fileName: 'invite.ics', label: 'invite',
        fileType: 'text/calendar', fileSize: 512,
      });
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '7777' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].fileId).toBe(4242);
    expect(parsed.attachments[0].fileName).toBe('invite.ics');
    expect(parsed.attachments[0].mimeType).toBe('text/calendar');
    // Two requests: detail + per-file metadata
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0][1]).toBe('/pub/v3/messages/7777');
  });

  it('does not re-fetch when listData has no files hint', async () => {
    upsertMessage({
      id: 8888, folder: 'inbox', subject: 'no attachment',
      fromUser: 'Alice', sentAt: '2026-05-14T12:00:00Z',
      recipients: [], body: 'plain',
      fetchedBodyAt: '2026-05-13T00:00:00Z',
      replyToId: null, chainRootId: null,
      listData: { id: 8888, files: 0 },
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    await handlers.get('ofw_get_message')!({ messageId: '8888' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('does not re-fetch when attachments are already cached', async () => {
    upsertMessage({
      id: 9999, folder: 'inbox', subject: 'has attachment',
      fromUser: 'Alice', sentAt: '2026-05-14T12:00:00Z',
      recipients: [], body: 'see attached',
      fetchedBodyAt: '2026-05-13T00:00:00Z',
      replyToId: null, chainRootId: null,
      listData: { id: 9999, files: 1 },
    });
    upsertAttachmentForMessage({
      fileId: 5555, fileName: 'doc.pdf', label: 'doc', mimeType: 'application/pdf',
      sizeBytes: 100, metadata: {}, messageId: 9999,
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const result = await handlers.get('ofw_get_message')!({ messageId: '9999' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.attachments).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('ofw_get_message attachments', () => {
  it('surfaces attachments array on cached message', async () => {
    upsertMessage({
      id: 42, folder: 'inbox', subject: 'with attachment', fromUser: 'Alice',
      sentAt: '2026-05-13T12:00:00Z', recipients: [], body: 'see attached',
      fetchedBodyAt: '2026-05-13T12:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    upsertAttachmentForMessage({
      fileId: 99, fileName: 'doc.pdf', label: 'doc', mimeType: 'application/pdf',
      sizeBytes: 1024, metadata: {}, messageId: 42,
    });
    const client = new OFWClient();
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '42' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0].fileId).toBe(99);
    expect(parsed.attachments[0].fileName).toBe('doc.pdf');
  });
});


describe('messages.ts — coverage backfill', () => {
  it('upload_attachment: unknown extension + bare meta → octet-stream + filename fallbacks', async () => {
    const file = join(tmpDir, 'note.unknownext');
    writeFileSync(file, 'X');
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValue({ fileId: 8 }); // bare meta → 504–517
    setup(c);
    const out = JSON.parse((await handlers.get('ofw_upload_attachment')!({ path: file })).content[0].text);
    expect(out.fileId).toBe(8);
    expect(out.fileName).toBe('note.unknownext');
    expect(out.mimeType).toBe('application/octet-stream'); // mimeFromName fallback (43)
  });

  it('upload_attachment: rejects a non-file path', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValue({});
    setup(c);
    mkdirSync(join(tmpDir, 'adir'));
    await expect(handlers.get('ofw_upload_attachment')!({ path: join(tmpDir, 'adir') })).rejects.toThrow(/Not a file/); // 480
  });

  it('download_attachment: fetches metadata when uncached and writes into a saveTo directory', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValue({ fileId: 50, fileName: 'f.bin', fileType: 'application/octet-stream', fileSize: 3 });
    vi.spyOn(c, 'requestBinary').mockResolvedValue({ body: Buffer.from('abc'), contentType: 'application/octet-stream', suggestedFileName: 'f.bin' } as never);
    setup(c);
    const out = JSON.parse((await handlers.get('ofw_download_attachment')!({ fileId: 50, saveTo: join(tmpDir, 'dl') + '/' })).content[0].text);
    expect(out.path).toContain('50-f.bin'); // 540 (uncached) + dir branch (574–577)
  });

  it('download_attachment: writes to an explicit saveTo file path (binary fallbacks)', async () => {
    upsertAttachmentForMessage({ fileId: 51, fileName: 'g.bin', label: 'g', mimeType: 'application/octet-stream', sizeBytes: 3, metadata: {}, messageId: 0 });
    const c = new OFWClient();
    vi.spyOn(c, 'requestBinary').mockResolvedValue({ body: Buffer.from('xyz') } as never); // no contentType/suggestedFileName → fallbacks
    setup(c);
    const dest = join(tmpDir, 'explicit.bin');
    const out = JSON.parse((await handlers.get('ofw_download_attachment')!({ fileId: 51, saveTo: dest })).content[0].text);
    expect(out.path).toBe(dest); // file-path branch (578)
  });

  it('list_messages: folderId "sent" + a paged note when results exceed the page', async () => {
    for (let i = 1; i <= 5; i++) upsertMessage({ id: i, folder: 'sent', subject: `s${i}`, fromUser: 'A', sentAt: `2026-05-0${i}T00:00:00Z`, recipients: [], body: 'b', fetchedBodyAt: 't', replyToId: null, chainRootId: null, listData: {} });
    const c = new OFWClient(); vi.spyOn(c, 'request').mockResolvedValue({}); setup(c);
    const out = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: 'sent', size: 2, page: 1 })).content[0].text);
    expect(out.total).toBe(5);
    expect(out.note).toMatch(/Showing 1–2 of 5/); // 85 (sent) + 102 (paged note)
  });

  it('get_message: detail fetch with missing optional fields fills defaults', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValue({ id: 77, subject: 'S', files: [] }); // detail: no subject/from/date/body
    setup(c);
    const full = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: 77, view: 'full' })).content[0].text);
    expect(full.fromUser).toBe('');  // 180
    expect(full.body).toBe('');      // 183
    // On compact, `fromUser` is replaced by `from` — null here because neither
    // source named a sender, rather than the empty string that made an unknown
    // sender look like a blank one.
    const out = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: 77 })).content[0].text);
    expect(out).not.toHaveProperty('fromUser');
    expect(out.from).toBeNull();
    expect(out.body).toBe('');
  });

  it('send_message: reports the missing required fields for a fresh send', async () => {
    const c = new OFWClient(); vi.spyOn(c, 'request').mockResolvedValue({}); setup(c);
    await expect(callConfirmed(handlers.get('ofw_send_message')!, {})).rejects.toThrow(/subject|body|recipientIds/); // 244–246
  });
});

describe('messages.ts — attachment-backfill branches', () => {
  const M = (over: Record<string, unknown>) => ({ id: 0, folder: 'inbox', subject: 's', fromUser: 'A', sentAt: 't', recipients: [], body: 'b', fetchedBodyAt: 't', replyToId: null, chainRootId: null, listData: {}, ...over });

  it('get_message: cached message with non-object listData skips backfill', async () => {
    upsertMessage(M({ id: 60, listData: 'not-an-object' }) as never);
    const c = new OFWClient(); vi.spyOn(c, 'request').mockResolvedValue({}); setup(c);
    expect(JSON.parse((await handlers.get('ofw_get_message')!({ messageId: 60 })).content[0].text).id).toBe(60); // 51
  });

  it('get_message: cached listData.files array triggers attachment backfill', async () => {
    upsertMessage(M({ id: 61, listData: { files: [9] } }) as never);
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce({ files: [9] }).mockResolvedValueOnce({ fileId: 9, fileName: 'x.pdf' });
    setup(c);
    expect(JSON.parse((await handlers.get('ofw_get_message')!({ messageId: 61 })).content[0].text).attachments).toHaveLength(1); // 54
  });

  it('get_message: non-cached detail with files harvests attachment metadata', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce({ id: 62, subject: 'S', files: [12] }).mockResolvedValueOnce({ fileId: 12, fileName: 'y.pdf' });
    setup(c);
    expect(JSON.parse((await handlers.get('ofw_get_message')!({ messageId: 62 })).content[0].text).attachments).toHaveLength(1); // 190-191
  });

  it('get_message: listData hints files but re-fetch returns none → no backfill', async () => {
    upsertMessage(M({ id: 63, listData: { files: [9] } }) as never);
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce({ files: [] }); // detail has no fileIds → 157[1]
    setup(c);
    expect(JSON.parse((await handlers.get('ofw_get_message')!({ messageId: 63 })).content[0].text).attachments).toHaveLength(0);
  });

  it('send_message: subject+body present lists only the missing recipientIds', async () => {
    const c = new OFWClient(); vi.spyOn(c, 'request'); setup(c);
    await expect(callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B' })) // 244[1],245[1]
      .rejects.toThrow(/requires recipientIds\b/);
  });

  it('send_message: only recipientIds present lists subject, body', async () => {
    const c = new OFWClient(); vi.spyOn(c, 'request'); setup(c);
    await expect(callConfirmed(handlers.get('ofw_send_message')!, { recipientIds: [1] })) // 246[1]
      .rejects.toThrow(/requires subject, body\b/);
  });

  it('send_message: re-fetched detail missing fields falls back to inputs and WARNs (unverifiable write)', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request')
      .mockResolvedValueOnce({ entityId: 500 }) // POST
      .mockResolvedValueOnce({ id: 500 }); // GET bare detail → 290-294 fallbacks
    setup(c);
    const text = (await callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [1], view: 'full' })).content[0].text;
    // A detail with neither subject nor body cannot confirm the write landed.
    expect(text).toMatch(/^WARNING: the message re-fetched from OFW does not contain the subject and body/);
    const out = JSON.parse(text.slice(text.indexOf('\n\n') + 2));
    expect(out.id).toBe(500);
    expect(out.subject).toBe('S'); // detail.subject ?? subject
    expect(out.fromUser).toBe(''); // detail.from?.name ?? ''
    expect(out.body).toBe('B'); // detail.body ?? body
  });

  it('send_message: POST with no id falls back to the generic text plus an unconfirmed-send warning', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce(null); // raw falsy, id null
    setup(c);
    const text = (await callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [1] })).content[0].text;
    expect(text).toContain("WARNING: OFW's send response did not include a message id");
    expect(text).toContain('Message sent successfully.');
  });

  it('save_draft: POST with no id returns the generic saved message', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce(null); // raw falsy, id null → 421[1]
    setup(c);
    const text = (await handlers.get('ofw_save_draft')!({ subject: 'S', body: 'B' })).content[0].text;
    expect(text).toBe('Draft saved.');
  });

  it('download_attachment: no saveTo writes into the default attachments dir', async () => {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce({ fileId: 70, fileName: 'd.bin', fileType: 'application/octet-stream', fileSize: 3 });
    vi.spyOn(c, 'requestBinary').mockResolvedValueOnce({ body: Buffer.from('def'), contentType: 'application/octet-stream', suggestedFileName: 'd.bin' } as never);
    setup(c);
    const dir = mkdtempSync(join(tmpdir(), 'ofw-attach-'));
    const prev = process.env.OFW_ATTACHMENTS_DIR;
    process.env.OFW_ATTACHMENTS_DIR = dir;
    try {
      const out = JSON.parse((await handlers.get('ofw_download_attachment')!({ fileId: 70 })).content[0].text); // 578
      expect(out.path).toBe(join(dir, '70-d.bin'));
      expect(readFileSync(out.path).toString()).toBe('def');
    } finally {
      if (prev === undefined) delete process.env.OFW_ATTACHMENTS_DIR; else process.env.OFW_ATTACHMENTS_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('send/save write verification', () => {
  it('send_message warns when the re-fetched message does not contain the posted body', async () => {
    const client = new OFWClient();
    sendMessageMocks(client, { entityId: 200, detail: { subject: 'Hi', body: 'completely different' } });
    setup(client);
    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Hi', body: 'my real text', recipientIds: [1],
    })).content[0].text;
    expect(text).toMatch(/^WARNING: the message re-fetched from OFW does not contain the body that was posted/);
  });

  it('send_message does not warn when OFW appends the original to a reply body (containment)', async () => {
    const client = new OFWClient();
    sendMessageMocks(client, { entityId: 201, detail: { subject: 'RE: Hi', body: 'my reply\n\n--- original ---' } });
    setup(client);
    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Hi', body: 'my reply', recipientIds: [1],
    })).content[0].text;
    expect(text).not.toContain('WARNING');
  });

  it('save_draft warns when the re-fetched draft does not contain the posted body', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 80 })
      .mockResolvedValueOnce({ id: 80, subject: 'S', body: 'echoed-but-wrong', date: { dateTime: '2026-05-01T00:00:00Z' } });
    setup(client);
    const text = (await handlers.get('ofw_save_draft')!({ subject: 'S', body: 'intended body' })).content[0].text;
    expect(text).toMatch(/WARNING: the draft re-fetched from OFW does not contain the body that was posted/);
  });

  it('save_draft warns and falls back to posted values when the re-fetched detail is sparse', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 82 })
      .mockResolvedValueOnce({ id: 82 }); // detail missing subject/body/date entirely
    setup(client);
    const text = (await handlers.get('ofw_save_draft')!({ subject: 'S', body: 'B' })).content[0].text;
    expect(text).toMatch(/WARNING: the draft re-fetched from OFW does not contain the subject and body/);
    // Cache row falls back to the posted subject and an empty body.
    const cached = getDraft(82)!;
    expect(cached.subject).toBe('S');
    expect(cached.body).toBe('');
  });

  it('save_draft does not warn when OFW echoes the draft faithfully', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 81 })
      .mockResolvedValueOnce({ id: 81, subject: 'S', body: 'intended body', date: { dateTime: '2026-05-01T00:00:00Z' } });
    setup(client);
    const text = (await handlers.get('ofw_save_draft')!({ subject: 'S', body: 'intended body' })).content[0].text;
    expect(text).not.toContain('WARNING');
  });
});

describe('send_message draft preservation on unconfirmed send', () => {
  it('keeps the draft and skips the DELETE when the POST response carries no id', async () => {
    upsertDraft({
      id: 70, subject: 'S', body: 'B',
      recipients: [{ userId: 1, name: 'A', viewedAt: null }],
      replyToId: null, modifiedAt: '2026-05-01T00:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      // Guard pre-read (matches the cached base), then the id-less POST.
      .mockResolvedValueOnce({
        subject: 'S', body: 'B',
        recipients: [{ user: { userId: 1, name: 'A' }, viewed: null }],
        replyToId: null, folder: { id: '3', name: 'Drafts' },
      })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({
        subject: 'S', body: 'B',
        recipients: [{ user: { userId: 1, name: 'A' }, viewed: null }],
        replyToId: null, folder: { id: '3', name: 'Drafts' },
      })
      .mockResolvedValueOnce({ error: 'boom' }); // POST → no id
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, { messageId: 70 })).content[0].text;

    expect(getDraft(70)).not.toBeNull(); // draft survives
    expect(spy).not.toHaveBeenCalledWith('DELETE', expect.anything(), expect.anything());
    expect(text).toContain('Draft 70 was NOT deleted');
    // …and the structured payload says so, not just the prose note.
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.sendConfirmed).toBe(false);
    expect(parsed.draftRetained).toBe(true);
    expect(parsed.draftRetainedReason).toMatch(/only reliable copy/);
  });

  it('warns about the unconfirmed send even when no draft was involved', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({ error: 'boom' }); // POST → no id
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'Hi', body: 'B', recipientIds: [1],
    })).content[0].text;

    expect(text).toContain("WARNING: OFW's send response did not include a message id");
    expect(text).not.toContain('NOT deleted'); // no draft in play
  });
});

describe('pagination input schemas', () => {
  it('rejects non-positive or fractional page/size on the cached list tools', () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const configs = new Map<string, { inputSchema?: z.ZodObject }>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown, _cb: unknown) => {
      configs.set(name, config as { inputSchema?: z.ZodObject });
      return undefined as never;
    });
    registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);

    for (const tool of ['ofw_list_messages', 'ofw_list_drafts', 'ofw_get_unread_sent']) {
      const schema = configs.get(tool)!.inputSchema!;
      expect(schema.safeParse({ page: 0 }).success).toBe(false);
      expect(schema.safeParse({ size: -1 }).success).toBe(false);
      expect(schema.safeParse({ size: 1.5 }).success).toBe(false);
      expect(schema.safeParse({ page: 1, size: 50 }).success).toBe(true);
    }
  });
});

describe('OFW_WRITE_MODE gating', () => {
  let original: string | undefined;
  beforeEach(() => {
    original = process.env.OFW_WRITE_MODE;
  });
  afterEach(() => {
    if (original === undefined) delete process.env.OFW_WRITE_MODE;
    else process.env.OFW_WRITE_MODE = original;
  });

  it('mode "none" registers no message write tools', () => {
    process.env.OFW_WRITE_MODE = 'none';
    setup(makeClient({}));
    expect(handlers.has('ofw_send_message')).toBe(false);
    expect(handlers.has('ofw_save_draft')).toBe(false);
    expect(handlers.has('ofw_delete_draft')).toBe(false);
    expect(handlers.has('ofw_upload_attachment')).toBe(false);
    // read/sync/download surface stays intact
    expect(handlers.has('ofw_list_message_folders')).toBe(true);
    expect(handlers.has('ofw_list_messages')).toBe(true);
    expect(handlers.has('ofw_get_message')).toBe(true);
    expect(handlers.has('ofw_list_drafts')).toBe(true);
    expect(handlers.has('ofw_get_unread_sent')).toBe(true);
    expect(handlers.has('ofw_download_attachment')).toBe(true);
    expect(handlers.has('ofw_sync_messages')).toBe(true);
  });

  it('mode "drafts" registers draft-level writes but never send', () => {
    process.env.OFW_WRITE_MODE = 'drafts';
    setup(makeClient({}));
    expect(handlers.has('ofw_send_message')).toBe(false);
    expect(handlers.has('ofw_save_draft')).toBe(true);
    expect(handlers.has('ofw_delete_draft')).toBe(true);
    expect(handlers.has('ofw_upload_attachment')).toBe(true);
  });

  it('mode "all" (and unset) registers everything', () => {
    process.env.OFW_WRITE_MODE = 'all';
    setup(makeClient({}));
    expect(handlers.has('ofw_send_message')).toBe(true);
    delete process.env.OFW_WRITE_MODE;
    setup(makeClient({}));
    expect(handlers.has('ofw_send_message')).toBe(true);
    expect(handlers.has('ofw_save_draft')).toBe(true);
    expect(handlers.has('ofw_delete_draft')).toBe(true);
    expect(handlers.has('ofw_upload_attachment')).toBe(true);
  });
});

describe('response validation (issue #83)', () => {
  it('send_message: strict — a mistyped entityId in the POST response throws instead of degrading to "unconfirmed send"', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({ entityId: '42' }); // string, not number
    setup(client);
    await expect(callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [1] }))
      .rejects.toThrow(/Unexpected POST \/pub\/v3\/messages \(ofw_send_message\) shape from the upstream API\. entityId/);
  });

  it('send_message: strict — a mistyped field in the re-fetched detail throws', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 7 })
      .mockResolvedValueOnce({ subject: 123 }); // detail subject mistyped
    setup(client);
    await expect(callConfirmed(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [1] }))
      .rejects.toThrow(/Unexpected GET \/pub\/v3\/messages\/\{id\} \(ofw_send_message\) shape from the upstream API\. subject/);
  });

  it('save_draft: strict — a mistyped replyToId in the re-fetched detail throws', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 8 })
      .mockResolvedValueOnce({ replyToId: 'nope' });
    setup(client);
    await expect(handlers.get('ofw_save_draft')!({ subject: 'S', body: 'B' }))
      .rejects.toThrow(/\(ofw_save_draft\) shape from the upstream API\. replyToId/);
  });

  it('upload_attachment: strict — a missing fileId in the upload response throws', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({ fileName: 'note.txt' }); // no fileId
    setup(client);
    const dir = mkdtempSync(join(tmpDir, 'ofw-upv-'));
    const filePath = join(dir, 'note.txt');
    writeFileSync(filePath, 'x');
    try {
      await expect(handlers.get('ofw_upload_attachment')!({ path: filePath }))
        .rejects.toThrow(/Unexpected POST \/pub\/v3\/myfiles\/multipart \(ofw_upload_attachment\) shape from the upstream API\. fileId/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('get_message: lenient — a malformed uncached detail warns to stderr but still serves', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 60, subject: 'S', body: 'B', date: { dateTime: '2026-05-01T00:00:00Z' },
      files: 'nope', // mistyped: number[] expected
    });
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: 60 });
    expect(JSON.parse(result.content[0].text).id).toBe(60); // raw flows through
    const warning = err.mock.calls.map((c) => c[0]).find((m) => typeof m === 'string' && m.includes('proceeding with the raw response'));
    expect(warning).toContain('GET /pub/v3/messages/{id} (ofw_get_message)');
    expect(warning).toContain('files');
  });
});

describe('recipient view-time provenance (issue #448)', () => {
  it('labels a view time read from the detail on THIS call, with when it was read', async () => {
    upsertMessage({
      id: 700, folder: 'sent', subject: 'Sent', fromUser: '',
      sentAt: '2026-06-15T00:00:00Z',
      recipients: [{ userId: 1, name: 'Co-parent', viewedAt: null, viewedAtSource: 'list', viewedPlaceholder: '1970-01-01T00:00:00' }],
      body: 'sent-body', fetchedBodyAt: '2026-06-15T00:01:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 700, subject: 'Sent', body: 'sent-body', date: { dateTime: '2026-06-15T00:00:00Z' },
      recipients: [{ user: { userId: 1, name: 'Co-parent' }, viewed: { dateTime: '2026-06-16T15:49:20' } }],
    });
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '700' })).content[0].text);
    const r = parsed.recipients[0];
    expect(r.viewedAt).toBe('2026-06-16T15:49:20-04:00');
    expect(r.viewedAtSource).toBe('detail');
    expect(r.viewedAtOrigin).toBe('detail-this-call');
    // A UTC instant we stamped, emitted with an offset like every other one.
    expect(r.viewedAtCheckedAt).toMatch(/[+-]\d{2}:\d{2}$/);
    expect(r.viewedPlaceholder).toBeUndefined();
  });

  it('labels a view time served from the cache as carried forward, not re-read', async () => {
    upsertMessage({
      id: 701, folder: 'sent', subject: 'Sent', fromUser: '',
      sentAt: '2026-06-15T00:00:00Z',
      recipients: [{ userId: 1, name: 'Co-parent', viewedAt: '2026-06-16T15:49:20', viewedAtSource: 'detail', viewedAtCheckedAt: '2026-06-17T00:00:00.000Z' }],
      body: 'sent-body', fetchedBodyAt: '2026-06-15T00:01:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '701' })).content[0].text);
    expect(spy).not.toHaveBeenCalled();
    expect(parsed.recipients[0].viewedAtOrigin).toBe('detail-cached');
    expect(parsed.recipients[0].viewedAtCheckedAt).toBe('2026-06-16T20:00:00-04:00');
  });

  it('keeps a recorded First Viewed when a live detail omits the view time', async () => {
    // Sent row whose body was never cached: get_message takes the live path.
    upsertMessage({
      id: 702, folder: 'sent', subject: 'Sent', fromUser: '',
      sentAt: '2026-06-15T00:00:00Z',
      recipients: [{ userId: 1, name: 'Co-parent', viewedAt: '2026-06-16T15:49:20', viewedAtSource: 'detail', viewedAtCheckedAt: '2026-06-17T00:00:00.000Z' }],
      body: null, fetchedBodyAt: null,
      replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 702, subject: 'Sent', body: 'sent-body', date: { dateTime: '2026-06-15T00:00:00Z' },
      recipients: [{ user: { userId: 1, name: 'Co-parent' } }],
    });
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '702' })).content[0].text);
    expect(parsed.body).toBe('sent-body');
    expect(parsed.recipients[0].viewedAt).toBe('2026-06-16T15:49:20-04:00');
    expect(parsed.recipients[0].viewedAtOrigin).toBe('detail-cached');
    expect(getMessage(702)?.recipients[0].viewedAt).toBe('2026-06-16T15:49:20');
  });

  it('list_messages keeps the list placeholder verbatim and labels the row list-sourced', async () => {
    upsertMessage({
      id: 703, folder: 'inbox', subject: 'In', fromUser: '',
      sentAt: '2026-06-15T00:00:00Z',
      recipients: [{ userId: 1, name: 'Me', viewedAt: null, viewedAtSource: 'list', viewedPlaceholder: '1970-01-01T00:00:00' }],
      body: null, fetchedBodyAt: null,
      replyToId: null, chainRootId: null, listData: { read: false },
    });
    setMeta('folder_verified_at:inbox', new Date().toISOString());
    setMeta('folder_verified_at:sent', new Date().toISOString());
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folder: 'inbox' })).content[0].text);
    const r = parsed.messages[0].recipients[0];
    expect(r.viewedAt).toBeNull();
    expect(r.viewedPlaceholder).toBe('1970-01-01T00:00:00');
    expect(r.viewedAtOrigin).toBe('list');
  });
});

describe('ofw_get_message — sent view-status refresh', () => {
  it('refreshes view status for a cached sent message the recipient has since read', async () => {
    upsertMessage({
      id: 600, folder: 'sent', subject: 'Sent', fromUser: '',
      sentAt: '2026-06-15T00:00:00Z',
      recipients: [{ userId: 1, name: 'Co-parent', viewedAt: null }],
      body: 'sent-body', fetchedBodyAt: '2026-06-15T00:01:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 600, subject: 'Sent', body: 'sent-body', date: { dateTime: '2026-06-15T00:00:00Z' },
      recipients: [{ user: { id: 1, name: 'Co-parent' }, viewed: { dateTime: '2026-06-16T15:49:20' } }],
    });
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '600', view: 'full' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.recipients[0].viewedAt).toBe('2026-06-16T15:49:20-04:00');
    expect(getMessage(600)?.recipients[0].viewedAt).toBe('2026-06-16T15:49:20');
    // listData read-flag reconciled so it can't contradict recipients
    expect(parsed.listData.showNeverViewed).toBe(false);
  });

  it('keeps showNeverViewed true when the refresh confirms the recipient still has not viewed', async () => {
    upsertMessage({
      id: 603, folder: 'sent', subject: 'Sent', fromUser: '',
      sentAt: '2026-06-15T00:00:00Z',
      recipients: [{ userId: 1, name: 'Co-parent', viewedAt: null }],
      body: 'sent-body', fetchedBodyAt: '2026-06-15T00:01:00Z',
      replyToId: null, chainRootId: null, listData: { showNeverViewed: true },
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({
      id: 603, subject: 'Sent', body: 'sent-body', date: { dateTime: '2026-06-15T00:00:00Z' },
      recipients: [{ user: { id: 1, name: 'Co-parent' }, viewed: null }],
    });
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '603', view: 'full' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.recipients[0].viewedAt).toBeNull();
    expect(parsed.listData.showNeverViewed).toBe(true);
  });

  it('falls back to the cached row when the refresh fetch fails', async () => {
    upsertMessage({
      id: 601, folder: 'sent', subject: 'Sent', fromUser: '',
      sentAt: '2026-06-15T00:00:00Z',
      recipients: [{ userId: 1, name: 'Co-parent', viewedAt: null }],
      body: 'sent-body', fetchedBodyAt: '2026-06-15T00:01:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockRejectedValueOnce(new Error('network'));
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '601' });
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.body).toBe('sent-body');
    expect(parsed.recipients[0].viewedAt).toBeNull();
  });

  it('does not refetch a cached sent message that already has a view timestamp', async () => {
    upsertMessage({
      id: 602, folder: 'sent', subject: 'Sent', fromUser: '',
      sentAt: '2026-06-15T00:00:00Z',
      recipients: [{ userId: 1, name: 'Co-parent', viewedAt: '2026-06-16T15:49:20' }],
      body: 'sent-body', fetchedBodyAt: '2026-06-15T00:01:00Z',
      replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '602' });
    expect(JSON.parse(result.content[0].text).recipients[0].viewedAt).toBe('2026-06-16T15:49:20-04:00');
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('ofw_check_freshness', () => {
  const draft = {
    id: 500, subject: 'Cruise', body: 'draft body', recipients: [],
    replyToId: null, modifiedAt: '2026-07-19T12:42:00Z', listData: {},
  };
  // What the lifecycle probe parses out of GET /pub/v3/messages/{id}. Real OFW
  // detail payloads carry the owning folder, and that is what answers "is this
  // STILL a draft?" — `existsOnServer` cannot, because a SENT draft still exists.
  const serverDraft = (over: Record<string, unknown> = {}) => ({
    subject: 'Cruise', body: 'draft body', replyToId: null, recipients: [],
    folder: { id: 3, name: 'Drafts' }, ...over,
  });
  const foldersPayload = (over: Record<string, unknown> = {}) => ({
    systemFolders: [
      { id: '1', folderType: 'INBOX', totalCount: 10 },
      { id: '2', folderType: 'SENT_MESSAGES', totalCount: 5 },
      { id: '3', folderType: 'DRAFTS', totalCount: 2 },
    ],
    ...over,
  });
  // The folder-id map any past sync would have persisted, so a probe can
  // classify without spending a request re-resolving it.
  beforeEach(() => {
    setMeta('inbox_folder_id', '1');
    setMeta('sent_folder_id', '2');
    setMeta('drafts_folder_id', '3');
  });

  it('classifies by the live folder map when OFW sends NUMERIC folder ids', async () => {
    // No persisted map, so the probe resolves it live. OFW sends numeric ids;
    // before they were coerced to strings the map held numbers, never equal to
    // String(detail.folder.id), and a folder whose NAME the fallback does not
    // know classified as "unknown" instead of "sent".
    cache.core.deleteMeta('inbox_folder_id');
    cache.core.deleteMeta('sent_folder_id');
    cache.core.deleteMeta('drafts_folder_id');
    upsertDraft(draft);
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => (
      path.startsWith('/pub/v1/messageFolders')
        ? { systemFolders: [{ id: 1, folderType: 'INBOX' }, { id: 2, folderType: 'SENT_MESSAGES' }, { id: 3, folderType: 'DRAFTS' }] }
        : serverDraft({ folder: { id: 2, name: 'Outbox (renamed)' } })
    ));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ messageIds: [500] })).content[0].text,
    );
    expect(JSON.stringify(parsed)).toContain('"state":"sent"');
    expect(err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('messageFolders'))).toEqual([]);
    err.mockRestore();
  });

  it('reads folder counts without a shape warning when OFW sends numeric ids', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      systemFolders: [{ id: 1, folderType: 'INBOX', totalCount: 10 }, { id: 2, folderType: 'SENT_MESSAGES' }, { id: 3, folderType: 'DRAFTS' }],
    });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup(client);
    await handlers.get('ofw_check_freshness')!({ folders: ['inbox'] });
    expect(err.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('WARNING'))).toEqual([]);
    expect(cache.core.getMeta('inbox_folder_id')).toBe('1');
    err.mockRestore();
  });

  it('confirms a cached draft is still on the server and unchanged', async () => {
    upsertDraft(draft);
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue(serverDraft());
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ messageIds: [500] })).content[0].text,
    );

    expect(parsed.items).toEqual([expect.objectContaining({
      id: 500, state: 'draft', existsOnServer: true, inSync: true,
    })]);
    // One request for the id, and none for folders — an ids-only call must not
    // silently spend budget on a folder probe.
    expect(parsed.requestsUsed).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(parsed.folders).toBeUndefined();
  });

  it('detects a server-side edit the cache missed (inSync:false)', async () => {
    upsertDraft(draft);
    const client = new OFWClient();
    // Edited in the OFW web app: the body differs but `date.dateTime` would
    // NOT have moved, which is why the comparison is by content revision.
    vi.spyOn(client, 'request').mockResolvedValue(serverDraft({ body: 'edited in the web app' }));
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ messageIds: [500] })).content[0].text,
    );

    expect(parsed.items[0].inSync).toBe(false);
    expect(parsed.items[0].existsOnServer).toBe(true);
    expect(parsed.items[0].cacheRevision).not.toBe(parsed.items[0].serverRevision);
    expect(parsed.items[0].note).toMatch(/edited on OurFamilyWizard/);
  });

  it('detects a draft that no longer exists on the server (existsOnServer:false)', async () => {
    upsertDraft(draft);
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockRejectedValue(new Error('OFW API error: 404 Not Found'));
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ messageIds: [500] })).content[0].text,
    );

    expect(parsed.items[0]).toEqual(expect.objectContaining({
      id: 500, existsOnServer: false, inSync: false, serverRevision: null,
    }));
    // The exact assertion the triggering bug got wrong.
    expect(parsed.items[0].note).toMatch(/NO LONGER EXISTS|do not describe it as still unsent/i);
  });

  it('refuses to probe a non-draft id by default, because that would mark it read', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue(serverDraft());
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ messageIds: [999] })).content[0].text,
    );

    expect(parsed.items[0]).toEqual(expect.objectContaining({
      id: 999, skipped: true, reason: 'WOULD_MARK_READ',
    }));
    expect(parsed.requestsUsed).toBe(0);
    expect(spy).not.toHaveBeenCalled();
  });

  it('probes an id cached as SENT without allowMarkRead — that fetch cannot stamp anything', async () => {
    upsertMessage(sampleMessageRow({ id: 777, folder: 'sent' }));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue(
      serverDraft({ folder: { id: 2, name: 'Sent Messages' }, date: { dateTime: '2026-07-27T23:31:09' } }),
    );
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ messageIds: [777] })).content[0].text,
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(parsed.items[0].state).toBe('sent');
    expect(parsed.items[0].sentAt).toBe('2026-07-27T23:31:09-04:00');
  });

  it('probes a non-draft id when allowMarkRead is set', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue(serverDraft());
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!(
      { messageIds: [999], allowMarkRead: true },
    )).content[0].text);

    expect(parsed.items[0].existsOnServer).toBe(true);
    // Not in the drafts cache, so there is nothing to compare it against —
    // `null` (not compared), never `false` (a drift was detected).
    expect(parsed.items[0].cacheRevision).toBeNull();
    expect(parsed.items[0].inSync).toBeNull();
  });

  it('reports a failed check as unconfirmed rather than in-sync', async () => {
    upsertDraft(draft);
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockRejectedValue(new Error('OFW API error: 503'));
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ messageIds: [500] })).content[0].text,
    );

    expect(parsed.items[0].error).toBe('FRESHNESS_CHECK_FAILED');
    expect(parsed.items[0].inSync).toBeNull();
  });

  it('compares live folder counts against the cache in one request', async () => {
    upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox' }));
    cache.core.setSyncState('inbox', {
      lastSyncAt: new Date().toISOString(), newestId: 1, resumePage: null,
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue(foldersPayload());
    setup(client);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ folders: ['inbox'] })).content[0].text,
    );

    expect(spy).toHaveBeenCalledTimes(1);
    expect(parsed.folders[0]).toEqual(expect.objectContaining({
      folder: 'inbox', serverCount: 10, cachedCount: 1, historyComplete: true, inSync: false,
    }));
  });

  it('withholds an inSync verdict while a backfill is still parked', async () => {
    // A partially backfilled folder legitimately holds fewer messages than the
    // server, so a mismatch there proves nothing — crying wolf for the whole
    // duration of a backfill would train the caller to ignore the signal.
    upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox' }));
    cache.core.setSyncState('inbox', {
      lastSyncAt: new Date().toISOString(), newestId: 1, resumePage: 7,
    });
    setup(makeClient(foldersPayload()));

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ folders: ['inbox'] })).content[0].text,
    );

    expect(parsed.folders[0].historyComplete).toBe(false);
    expect(parsed.folders[0].inSync).toBeNull();
    expect(parsed.folders[0].note).toMatch(/backfilled/);
  });

  it('tells a never-synced folder to sync instead of calling it mid-backfill', async () => {
    // No sync state at all. That leaves historyComplete false for the same
    // reason a parked backfill does, but the advice is the opposite: waiting
    // out a backfill that never started gets the caller nowhere.
    setup(makeClient(foldersPayload()));

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ folders: ['inbox'] })).content[0].text,
    );

    expect(parsed.folders[0].historyComplete).toBe(false);
    expect(parsed.folders[0].inSync).toBeNull();
    expect(parsed.folders[0].note).toMatch(/never been synced/);
    expect(parsed.folders[0].note).not.toMatch(/backfilled/);
  });

  it('withholds a verdict when OFW reports no count for the folder', async () => {
    setup(makeClient({ systemFolders: [{ id: '1', folderType: 'INBOX' }] }));

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ folders: ['inbox'] })).content[0].text,
    );

    expect(parsed.folders[0].serverCount).toBeNull();
    expect(parsed.folders[0].inSync).toBeNull();
    expect(parsed.folders[0].note).toMatch(/did not report a count/);
  });

  it('survives a folders payload with no systemFolders key', async () => {
    setup(makeClient({}));

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ folders: ['inbox'] })).content[0].text,
    );

    expect(parsed.folders[0].existsOnServer).toBe(false);
    expect(parsed.folders[0].inSync).toBeNull();
  });

  it('reports a probed non-draft id that is absent from the server', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockRejectedValue(new Error('OFW API error: 404 Not Found'));
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!(
      { messageIds: [999], allowMarkRead: true },
    )).content[0].text);

    expect(parsed.items[0]).toEqual(expect.objectContaining({
      id: 999, existsOnServer: false, cacheRevision: null,
    }));
    expect(parsed.items[0].note).toMatch(/Not found on OurFamilyWizard/);
  });

  it('accepts the alternate count field spellings', async () => {
    setup(makeClient({ systemFolders: [
      { id: '1', folderType: 'INBOX', messageCount: 3 },
      { id: '3', folderType: 'DRAFTS', count: 4 },
    ] }));

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!(
      { folders: ['inbox', 'drafts'] },
    )).content[0].text);

    expect(parsed.folders[0].serverCount).toBe(3);
    expect(parsed.folders[1].serverCount).toBe(4);
  });

  it('flags a folder missing from the server payload', async () => {
    setup(makeClient({ systemFolders: [] }));

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ folders: ['sent'] })).content[0].text,
    );

    expect(parsed.folders[0].existsOnServer).toBe(false);
    expect(parsed.folders[0].serverCount).toBeNull();
  });

  it('counts cached drafts for the drafts folder', async () => {
    upsertDraft(draft);
    cache.core.setSyncState('drafts', {
      lastSyncAt: new Date().toISOString(), newestId: null, resumePage: null,
    });
    setup(makeClient(foldersPayload()));

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ folders: ['drafts'] })).content[0].text,
    );

    expect(parsed.folders[0].cachedCount).toBe(1);
    expect(parsed.folders[0].serverCount).toBe(2);
    expect(parsed.folders[0].inSync).toBe(false);
  });

  it('checks all three folders when called with no arguments', async () => {
    setup(makeClient(foldersPayload()));

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!({})).content[0].text);

    expect(parsed.folders.map((f: { folder: string }) => f.folder))
      .toEqual(['inbox', 'sent', 'drafts']);
    expect(parsed.requestsUsed).toBe(1);
  });

  it('truncates loudly past the per-call id cap instead of turning into a sync', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue(serverDraft());
    setup(client);
    const ids = Array.from({ length: 30 }, (_, i) => 1000 + i);

    const parsed = JSON.parse(
      (await handlers.get('ofw_check_freshness')!({ messageIds: ids, allowMarkRead: true })).content[0].text,
    );

    expect(parsed.items).toHaveLength(25);
    expect(parsed.note).toMatch(/Only the first 25 of 30/);
    expect(parsed.note).toMatch(/were NOT verified/);
  });
});

describe('freshness contract across read tools', () => {
  // Acceptance criterion: no read tool returns message/draft/folder data
  // without a freshness block. A tool that grows a new return path and forgets
  // one should fail here rather than silently shipping unlabelled data.
  const READ_TOOLS: Array<[string, Record<string, unknown>]> = [
    ['ofw_list_messages', {}],
    ['ofw_list_drafts', {}],
    ['ofw_list_message_folders', {}],
    ['ofw_sync_messages', {}],
    ['ofw_get_unread_sent', {}],
  ];

  it.each(READ_TOOLS)('%s returns a well-formed freshness block', async (tool, args) => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      systemFolders: [
        { id: '1', folderType: 'INBOX' },
        { id: '2', folderType: 'SENT_MESSAGES' },
        { id: '3', folderType: 'DRAFTS' },
      ],
      data: [],
    });
    setup(client);

    const parsed = JSON.parse((await handlers.get(tool)!(args)).content[0].text);

    expect(parsed.freshness).toBeDefined();
    expect(['cache', 'live']).toContain(parsed.freshness.source);
    expect(['fresh', 'unverified', 'stale']).toContain(parsed.freshness.staleness);
    expect(parsed.freshness).toHaveProperty('asOf');
    expect(parsed.freshness).toHaveProperty('ageSeconds');
    expect(parsed.freshness).toHaveProperty('lastServerSyncAt');
    expect(parsed.freshness).toHaveProperty('syncComplete');
    // Anything not provably current must carry a human-readable reason.
    if (parsed.freshness.staleness !== 'fresh') {
      expect(typeof parsed.freshness.warning).toBe('string');
      expect(parsed.freshness.warning.length).toBeGreaterThan(0);
    }
  });

  it('ofw_list_messages refuses an invalid folderId rather than returning an empty list', async () => {
    setup(makeClient({}));

    const result = await handlers.get('ofw_list_messages')!({ folderId: '12345' });
    const parsed = JSON.parse(result.content[0].text);

    // No `messages` key at all: a rejected argument must not be answerable as
    // "no messages", which is the shape a caller would summarize from.
    expect(result.isError).toBe(true);
    expect(parsed.messages).toBeUndefined();
    expect(parsed.complete).toBe(false);
    expect(parsed.note).toMatch(/says NOTHING about what is in any folder/);
  });

  it('ofw_get_message carries freshness on the cache, live and draft paths', async () => {
    // Cache path.
    upsertMessage(sampleMessageRow({ id: 100, folder: 'inbox', body: 'cached' }));
    setup(makeClient({}));
    let parsed = JSON.parse(
      (await handlers.get('ofw_get_message')!({ messageId: '100' })).content[0].text,
    );
    expect(parsed.freshness.source).toBe('cache');

    // Live path — fetched in this call, so current by construction.
    setup(makeClient({ id: 101, subject: 'Live', body: 'b', date: { dateTime: '2026-07-20T00:00:00Z' } }));
    parsed = JSON.parse(
      (await handlers.get('ofw_get_message')!({ messageId: '101' })).content[0].text,
    );
    expect(parsed.freshness.source).toBe('live');
    expect(parsed.freshness.staleness).toBe('fresh');

    // Draft path.
    upsertDraft({
      id: 500, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    setup(makeClient({}));
    parsed = JSON.parse(
      (await handlers.get('ofw_get_message')!({ messageId: '500' })).content[0].text,
    );
    expect(parsed.freshness.source).toBe('cache');
    expect(parsed).toHaveProperty('serverConfirmed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// "Is this entity still what I think it is?" — the layer above freshness.
//
// The triggering failure: an assistant carried three draft ids across many
// turns and recited them as current. One had been SENT the night before. The
// freshness work already in place answers "how old is this data?"; none of it
// stops a claim built on a tool result from an earlier turn that was never
// re-read. These suites cover the three structural closures — a lifecycle state
// in the cheap check, a refusal to report unverified emptiness, and a draft
// identity that survives the create-then-delete id churn.
// ─────────────────────────────────────────────────────────────────────────────

/**
 * A tiny stand-in for the OFW message API: POST mints an id, GET returns the
 * stored record (404 once deleted), DELETE removes it. Multi-step flows (save →
 * replace → replace → send → verify) need the responses to stay CONSISTENT with
 * each other, which an ordered mockResolvedValueOnce chain cannot express.
 */
function fakeOFW(opts: { draftsFolderId?: number; sentFolderId?: number } = {}) {
  const draftsFolderId = opts.draftsFolderId ?? 3;
  const sentFolderId = opts.sentFolderId ?? 2;
  const messages = new Map<number, Record<string, unknown>>();
  let nextId = 1000;
  const client = new OFWClient();
  vi.spyOn(client, 'request').mockImplementation(
    async (method: string, path: string, body?: unknown) => {
      if (method === 'POST' && path === '/pub/v3/messages') {
        const p = body as Record<string, unknown>;
        const id = nextId++;
        messages.set(id, {
          id,
          subject: p.subject,
          body: p.body,
          replyToId: p.replyToId ?? null,
          recipients: [],
          date: { dateTime: '2026-07-28T00:00:00Z' },
          folder: p.draft === true
            ? { id: draftsFolderId, name: 'Drafts' }
            : { id: sentFolderId, name: 'Sent Messages' },
        });
        return { entityId: id };
      }
      if (method === 'GET' && path.startsWith('/pub/v3/messages/')) {
        const id = Number(path.split('/').pop());
        const found = messages.get(id);
        if (found === undefined) throw new Error('OFW API error: 404 Not Found');
        return found;
      }
      if (method === 'DELETE' && path === '/pub/v1/messages') {
        for (const raw of (body as FormData).getAll('messageIds')) messages.delete(Number(raw));
        return {};
      }
      throw new Error(`fakeOFW: unexpected ${method} ${path}`);
    },
  );
  return { client, messages };
}

/** The folder-id map any prior sync would have persisted. */
function seedFolderIds(): void {
  setMeta('inbox_folder_id', '1');
  setMeta('sent_folder_id', '2');
  setMeta('drafts_folder_id', '3');
}

/** Mark a folder verified NOW, so reads of it come back `fresh`. */
function markFresh(folder: 'inbox' | 'sent' | 'drafts'): void {
  const now = new Date().toISOString();
  cache.core.setSyncState(folder, { lastSyncAt: now, newestId: null, resumePage: null });
  cache.core.setMeta(`folder_verified_at:${folder}`, now);
  if (folder === 'drafts') cache.core.setMeta('drafts_cache_status', 'fresh');
}

describe('lifecycle state in ofw_check_freshness (Gap 1)', () => {
  it('reports a draft that was SENT as state:"sent" with sentAt — not merely existsOnServer', async () => {
    seedFolderIds();
    // The real scenario: the cache still calls 538279699 a draft because no
    // sync has run since the user sent it from the web app last night.
    upsertDraft({
      id: 538279699, subject: 'Weekly Message 7/17 - 7/26', body: 'weekly',
      recipients: [], replyToId: null, modifiedAt: '2026-07-27T18:00:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      subject: 'Weekly Message 7/17 - 7/26', body: 'weekly', replyToId: null, recipients: [],
      folder: { id: 2, name: 'Sent Messages' },
      date: { dateTime: '2026-07-27T23:31:09' },
    });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!({
      messageIds: [538279699],
    })).content[0].text);

    expect(parsed.items[0]).toMatchObject({
      id: 538279699,
      state: 'sent',
      sentAt: '2026-07-27T23:31:09-04:00',
      existsOnServer: true,
      inSync: false,
    });
    expect(parsed.items[0].note).toMatch(/no longer a draft|was SENT/i);
  });

  it('reports a deleted draft as state:"deleted"', async () => {
    seedFolderIds();
    upsertDraft({
      id: 501, subject: 'Gone', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockRejectedValue(new Error('OFW API error: 404 Not Found'));
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!({
      messageIds: [501],
    })).content[0].text);

    expect(parsed.items[0]).toMatchObject({ id: 501, state: 'deleted', existsOnServer: false });
  });

  it('fetches the folders endpoint ONCE when asked about folders and ids together', async () => {
    // No sync has ever run, so the folder-id map is empty. The folder-count
    // branch already fetches /pub/v1/messageFolders; harvesting the ids from
    // that same response keeps probeIds' ensureFolderIdMap from re-fetching it.
    upsertDraft({
      id: 503, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) {
        return {
          systemFolders: [
            { id: '1', folderType: 'INBOX', totalCount: 10 },
            { id: '2', folderType: 'SENT_MESSAGES', totalCount: 5 },
            { id: '3', folderType: 'DRAFTS', totalCount: 1 },
          ],
        };
      }
      return { subject: 'D', body: 'b', replyToId: null, recipients: [], folder: { id: 3, name: 'Drafts' } };
    });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!({
      folders: ['drafts'], messageIds: [503],
    })).content[0].text);

    const folderCalls = spy.mock.calls.filter(([, path]) => String(path).startsWith('/pub/v1/messageFolders'));
    expect(folderCalls).toHaveLength(1);
    // One folder fetch + one id probe — the map came free with the counts.
    expect(parsed.requestsUsed).toBe(2);
    expect(parsed.items[0].state).toBe('draft');
    // And the ids are now persisted for every later call.
    expect(cache.core.getMeta('drafts_folder_id')).toBe('3');
    expect(cache.core.getMeta('sent_folder_id')).toBe('2');
    expect(cache.core.getMeta('inbox_folder_id')).toBe('1');
  });

  it('resolves the folder map live (one extra request) when no sync has ever run', async () => {
    upsertDraft({
      id: 502, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        systemFolders: [
          { id: '1', folderType: 'INBOX' },
          { id: '2', folderType: 'SENT_MESSAGES' },
          { id: '3', folderType: 'DRAFTS' },
        ],
      })
      .mockResolvedValueOnce({
        subject: 'D', body: 'b', replyToId: null, recipients: [], folder: { id: 3, name: 'Drafts' },
      });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_check_freshness')!({
      messageIds: [502],
    })).content[0].text);

    expect(parsed.items[0].state).toBe('draft');
    expect(parsed.requestsUsed).toBe(2);
  });
});

describe('UNVERIFIED_EMPTY: absence is never reported from a stale cache (Gap 2)', () => {
  it('ofw_list_messages answers normally when the cache IS fresh and genuinely empty', async () => {
    markFresh('inbox');
    setup(makeClient({}));

    const result = await handlers.get('ofw_list_messages')!({ folderId: 'inbox' });
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBeUndefined();
    expect(parsed.messages).toEqual([]);
    expect(parsed.complete).toBe(true);
    expect(parsed.note).toMatch(/verified-fresh/);
  });

  it('ofw_list_drafts answers normally when the drafts cache IS verified and empty', async () => {
    markFresh('drafts');
    setup(makeClient({}));

    const result = await handlers.get('ofw_list_drafts')!({});
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBeUndefined();
    expect(parsed.drafts).toEqual([]);
    expect(parsed.complete).toBe(true);
    expect(parsed.total).toBe(0);
  });

  it('does NOT refuse a page PAST THE END — an empty slice is not a claim of absence', async () => {
    // The cache is stale and page 2 is empty, but there IS a draft. Refusing
    // with "no drafts were found" would be its own false statement.
    upsertDraft({
      id: 1, subject: 'A', body: 'a', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:00:00Z', listData: {},
    });
    setup(makeClient({}));

    const result = await handlers.get('ofw_list_drafts')!({ page: 2, verify: false });
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBeUndefined();
    expect(parsed.drafts).toEqual([]);
    expect(parsed.total).toBe(1);
    expect(parsed.complete).toBe(false);
  });

  it('does NOT refuse a non-empty result from a stale cache — presence is still evidence', async () => {
    upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox' }));
    setup(makeClient({}));

    const result = await handlers.get('ofw_list_messages')!({ folderId: 'inbox' });
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBeUndefined();
    expect(parsed.messages).toHaveLength(1);
    // ...but it is still not a complete answer, and says so.
    expect(parsed.complete).toBe(false);
    expect(parsed.completeNote).toMatch(/cache is "stale"/);
  });

  it('autoRefresh:true syncs and returns REAL results instead of refusing', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({                                    // resolveFolderIds
        systemFolders: [
          { id: '1', folderType: 'INBOX' },
          { id: '2', folderType: 'SENT_MESSAGES' },
          { id: '3', folderType: 'DRAFTS' },
        ],
      })
      .mockResolvedValueOnce({                                    // inbox page 1
        data: [{
          id: 77, subject: 'Found after refresh', date: { dateTime: '2026-07-28T10:00:00Z' },
          from: { name: 'Co-parent' }, showNeverViewed: false,
        }],
      })
      .mockResolvedValueOnce({ body: 'the body' })                // detail
      .mockResolvedValueOnce({ data: [] });                       // inbox page 2 → done
    setup(client);

    const result = await handlers.get('ofw_list_messages')!({ folderId: 'inbox', autoRefresh: true });
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBeUndefined();
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].subject).toBe('Found after refresh');
    expect(parsed.autoRefreshed).toBe(true);
    expect(parsed.complete).toBe(true);
  });

  it('autoRefresh never fetches unread inbox bodies, even with OFW_FETCH_UNREAD_BODIES=true', async () => {
    // ofw_list_messages is annotated readOnlyHint:true. A refresh triggered by
    // a read must not mark unread inbox messages READ (stamping a co-parent-
    // visible "First Viewed" time), whatever the deployment's sync default.
    const prevFetch = process.env.OFW_FETCH_UNREAD_BODIES;
    const prevAllow = process.env.OFW_ALLOW_MARK_READ;
    process.env.OFW_FETCH_UNREAD_BODIES = 'true';
    process.env.OFW_ALLOW_MARK_READ = 'true';
    try {
      const syncSpy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
        synced: {}, refreshed: [], notRefreshed: [], syncComplete: true, unreadWithoutBodies: [],
      } as never);
      setup(makeClient({}));

      await handlers.get('ofw_list_messages')!({ folderId: 'inbox', autoRefresh: true });
      await handlers.get('ofw_list_messages')!({ folderId: 'both', autoRefresh: true });

      expect(syncSpy).toHaveBeenCalledTimes(2);
      for (const call of syncSpy.mock.calls) {
        expect(call[1]).toMatchObject({ fetchUnreadBodies: false });
      }
    } finally {
      if (prevFetch === undefined) delete process.env.OFW_FETCH_UNREAD_BODIES;
      else process.env.OFW_FETCH_UNREAD_BODIES = prevFetch;
      if (prevAllow === undefined) delete process.env.OFW_ALLOW_MARK_READ;
      else process.env.OFW_ALLOW_MARK_READ = prevAllow;
    }
  });

  it('autoRefresh that does NOT make the read verifiable still refuses', async () => {
    const client = new OFWClient();
    // The folder resolve eats the entire budget, so the inbox walk never runs.
    process.env.OFW_SYNC_MAX_REQUESTS = '1';
    vi.spyOn(client, 'request').mockResolvedValue({
      systemFolders: [
        { id: '1', folderType: 'INBOX' },
        { id: '2', folderType: 'SENT_MESSAGES' },
        { id: '3', folderType: 'DRAFTS' },
      ],
    });
    setup(client);

    const result = await handlers.get('ofw_list_messages')!({ folderId: 'inbox', autoRefresh: true });
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('UNVERIFIED_EMPTY');
    expect(parsed.reason).toMatch(/automatic refresh ran on this call and did NOT/);
    delete process.env.OFW_SYNC_MAX_REQUESTS;
  });

  it('honours the OFW_AUTO_REFRESH env default', async () => {
    process.env.OFW_AUTO_REFRESH = 'true';
    try {
      const client = new OFWClient();
      vi.spyOn(client, 'request')
        .mockResolvedValueOnce({
          systemFolders: [
            { id: '1', folderType: 'INBOX' },
            { id: '2', folderType: 'SENT_MESSAGES' },
            { id: '3', folderType: 'DRAFTS' },
          ],
        })
        .mockResolvedValueOnce({ data: [] });                     // drafts walk: none
      const localHandlers = setupWithClient(client);

      const result = await localHandlers.get('ofw_list_drafts')!({ verify: false });
      const parsed = JSON.parse(result.content[0].text);

      expect(result.isError).toBeUndefined();
      expect(parsed.autoRefreshed).toBe(true);
      expect(parsed.drafts).toEqual([]);
      expect(parsed.complete).toBe(true);
    } finally {
      delete process.env.OFW_AUTO_REFRESH;
    }
  });

  it('ofw_get_unread_sent also refreshes rather than refusing when asked to', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({                                    // resolveFolderIds
        systemFolders: [
          { id: '1', folderType: 'INBOX' },
          { id: '2', folderType: 'SENT_MESSAGES' },
          { id: '3', folderType: 'DRAFTS' },
        ],
      })
      .mockResolvedValueOnce({                                    // sent page 1
        data: [{
          id: 88, subject: 'Awaiting a read', date: { dateTime: '2026-07-28T10:00:00Z' },
          from: { name: 'Me' }, showNeverViewed: true,
          recipients: [{ user: { userId: 2, name: 'Co-parent' } }],
        }],
      })
      .mockResolvedValueOnce({ body: 'the body' })                // detail
      .mockResolvedValueOnce({ data: [] });                       // sent page 2 → done
    setup(client);

    const result = await handlers.get('ofw_get_unread_sent')!({ autoRefresh: true });
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBeUndefined();
    expect(parsed.autoRefreshed).toBe(true);
    expect(parsed.unread).toHaveLength(1);
    expect(parsed.unread[0].unreadBy).toEqual(['Co-parent']);
  });

  it('names the age in the refusal when the cache was verified but has gone stale', async () => {
    const old = new Date(Date.now() - 207 * 60 * 1000).toISOString();
    cache.core.setSyncState('sent', { lastSyncAt: old, newestId: null, resumePage: null });
    cache.core.setMeta('folder_verified_at:sent', old);
    setup(makeClient({}));

    const result = await handlers.get('ofw_get_unread_sent')!({});
    const parsed = JSON.parse(result.content[0].text);

    expect(result.isError).toBe(true);
    expect(parsed.reason).toMatch(/last verified 207 min ago/);
  });

  it('names a sub-minute age rather than rounding it to "0 min"', async () => {
    const recent = new Date(Date.now() - 5000).toISOString();
    cache.core.setSyncState('sent', { lastSyncAt: recent, newestId: null, resumePage: null });
    cache.core.setMeta('folder_verified_at:sent', recent);
    // Inside the TTL it would be `fresh`; shrink the window so it is not.
    process.env.OFW_FRESHNESS_TTL_SECONDS = '1';
    try {
      const localHandlers = setupWithClient(makeClient({}));
      const parsed = JSON.parse(
        (await localHandlers.get('ofw_get_unread_sent')!({})).content[0].text,
      );
      expect(parsed.reason).toMatch(/last verified \d+ sec ago/);
    } finally {
      delete process.env.OFW_FRESHNESS_TTL_SECONDS;
    }
  });
});

describe('pagination state survives lossy consumption', () => {
  /** Seed `count` inbox+sent messages spread across 2025-10-01 onward. */
  function seedRange(count: number): void {
    for (let i = 0; i < count; i++) {
      upsertMessage(sampleMessageRow({
        id: 2000 + i,
        folder: i % 2 === 0 ? 'inbox' : 'sent',
        subject: `Ranged ${i}`,
        sentAt: new Date(Date.parse('2025-10-01T00:00:00Z') + i * 5 * 3600_000).toISOString(),
      }));
    }
    markFresh('inbox');
    markFresh('sent');
  }

  const listMessages = async (args: Record<string, unknown>) =>
    JSON.parse((await handlers.get('ofw_list_messages')!(args)).content[0].text);

  it('the reported call: 391 total, 60 returned, paging state ahead of the bulk', async () => {
    seedRange(391);
    setup(makeClient({}));

    const parsed = await listMessages({
      folderId: 'both', since: '2025-10-01', until: '2025-12-31', size: 60,
    });

    expect(parsed.total).toBe(391);
    expect(parsed.complete).toBe(false);
    expect(parsed.hasMore).toBe(true);
    // The remedy is a VALUE, not something to infer from `complete:false`.
    expect(parsed.nextPage).toBe(2);

    // KEY ORDER. This is the whole point of the change: a `head` of a spilled
    // response, a truncated preview, or a script that reads the first N keys
    // must reach the paging state before it reaches a single message body.
    // Asserted explicitly because it is exactly what a refactor undoes silently.
    const keys = Object.keys(parsed);
    expect(keys[0]).toBe('complete');
    expect(keys.slice(0, 5)).toEqual(['complete', 'hasMore', 'nextPage', 'returned', 'total']);
    expect(keys.at(-1)).toBe('messages');
    for (const key of ['complete', 'hasMore', 'nextPage', 'returned', 'total', 'page', 'size', 'completeNote', 'note', 'freshness']) {
      expect(keys.indexOf(key)).toBeGreaterThanOrEqual(0);
      expect(keys.indexOf(key)).toBeLessThan(keys.indexOf('messages'));
    }
    // Order in the object literal is order in the wire format — assert on the
    // serialized text, not just the parsed object.
    const text = (await handlers.get('ofw_list_messages')!({
      folderId: 'both', since: '2025-10-01', until: '2025-12-31', size: 60,
    })).content[0].text;
    expect(text.indexOf('"nextPage"')).toBeLessThan(text.indexOf('"messages"'));
    expect(text.indexOf('"complete"')).toBeLessThan(text.indexOf('"messages"'));

    // Nothing was renamed or removed: the fields the previous shape carried
    // are all still present, with the same meanings.
    expect(parsed.page).toBe(1);
    expect(parsed.size).toBe(60);
    expect(parsed.completeNote).toMatch(/60 of 391/);
    expect(parsed.note).toMatch(/Showing 1–60 of 391/);
    expect(parsed.freshness).toBeDefined();

    // The honest record count is a SCALAR, ahead of the array, so a consumer
    // never has to reach `messages` to learn how many records came back.
    expect(parsed.returned).toBe(60);
    expect(keys.indexOf('returned')).toBeLessThan(keys.indexOf('messages'));

    // `messages` holds records and nothing else — its length IS the count.
    expect(parsed.messages).toHaveLength(60);
    expect(parsed.messages.every((m: { id?: number }) => typeof m.id === 'number')).toBe(true);
  });

  it('a COMPLETE result set reports nextPage:null', async () => {
    seedRange(3);
    setup(makeClient({}));

    const parsed = await listMessages({ folderId: 'both', since: '2025-10-01', until: '2025-12-31', size: 60 });

    expect(parsed.total).toBe(3);
    expect(parsed.complete).toBe(true);
    expect(parsed.hasMore).toBe(false);
    expect(parsed.nextPage).toBeNull();
    expect(parsed.messages).toHaveLength(3);
    // Key order holds on the complete path too.
    expect(Object.keys(parsed).at(-1)).toBe('messages');
  });

  it('a page PAST the end reports nextPage:null rather than advertising a page that returns nothing', async () => {
    seedRange(3);
    setup(makeClient({}));

    // `returned < total` is true here (0 < 3) but nothing remains — deciding
    // hasMore from the offset instead is what keeps this from looping forever.
    const parsed = await listMessages({ folderId: 'both', page: 9, size: 60 });

    expect(parsed.total).toBe(3);
    expect(parsed.messages).toHaveLength(0);
    expect(parsed.hasMore).toBe(false);
    expect(parsed.nextPage).toBeNull();
  });

  it('ofw_list_drafts leads with paging state, drafts last', async () => {
    for (let i = 0; i < 3; i++) {
      upsertDraft({
        id: 700 + i, subject: `D${i}`, body: 'b', recipients: [],
        modifiedAt: `2026-05-0${i + 1}T00:00:00Z`, replyToId: null, listData: {},
      });
    }
    markFresh('drafts');
    setup(makeClient({}));

    const parsed = JSON.parse(
      (await handlers.get('ofw_list_drafts')!({ size: 2, verify: false })).content[0].text,
    );

    const keys = Object.keys(parsed);
    expect(keys.slice(0, 4)).toEqual(['complete', 'hasMore', 'nextPage', 'returned']);
    expect(parsed.returned).toBe(2);
    expect(keys.at(-1)).toBe('drafts');
    expect(keys.indexOf('freshness')).toBeLessThan(keys.indexOf('drafts'));
    expect(parsed.nextPage).toBe(2);
    expect(parsed.complete).toBe(false);
    expect(parsed.drafts).toHaveLength(2);
    expect(parsed.drafts.every((d: { id?: number }) => typeof d.id === 'number')).toBe(true);
  });

  it('ofw_get_unread_sent leads with paging state, unread last', async () => {
    for (let i = 0; i < 3; i++) {
      upsertMessage(sampleMessageRow({
        id: 800 + i, folder: 'sent', fetchedBodyAt: '2026-05-04T12:00:00Z',
        recipients: [{ userId: 5, name: 'Bob', viewedAt: '2026-05-04T13:00:00Z' }],
      }));
    }
    markFresh('sent');
    setup(makeClient({}));

    const parsed = JSON.parse(
      (await handlers.get('ofw_get_unread_sent')!({ size: 2 })).content[0].text,
    );

    const keys = Object.keys(parsed);
    expect(keys.slice(0, 3)).toEqual(['complete', 'hasMore', 'nextPage']);
    expect(keys.at(-1)).toBe('unread');
    expect(keys.indexOf('freshness')).toBeLessThan(keys.indexOf('unread'));
    expect(parsed.nextPage).toBe(2);
    // Truncated scan, but every recipient had read — `unread` stays empty.
    expect(parsed.unread).toHaveLength(0);
    expect(parsed.scanned).toBe(2);
    expect(parsed.total).toBe(3);
  });
});

describe('explicit `complete` on list reads (requirement 5)', () => {
  it('ofw_list_messages: complete:false for a partial page even on a fresh cache', async () => {
    markFresh('inbox');
    upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox' }));
    upsertMessage(sampleMessageRow({ id: 2, folder: 'inbox' }));
    setup(makeClient({}));

    const parsed = JSON.parse(
      (await handlers.get('ofw_list_messages')!({ folderId: 'inbox', size: 1 })).content[0].text,
    );

    expect(parsed.total).toBe(2);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.complete).toBe(false);
    expect(parsed.completeNote).toMatch(/1 of 2/);
  });

  it('ofw_list_messages: complete:false while an old-history backfill is parked', async () => {
    const now = new Date().toISOString();
    cache.core.setSyncState('inbox', { lastSyncAt: now, newestId: 1, resumePage: 87 });
    cache.core.setMeta('folder_verified_at:inbox', now);
    upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox' }));
    setup(makeClient({}));

    const parsed = JSON.parse(
      (await handlers.get('ofw_list_messages')!({ folderId: 'inbox' })).content[0].text,
    );

    // The PRESENT is current (staleness stays fresh mid-backfill by design)...
    expect(parsed.freshness.staleness).toBe('fresh');
    // ...but the result set is not the full server-side set, and says so.
    expect(parsed.complete).toBe(false);
    expect(parsed.completeNote).toMatch(/backfilled/);
  });

  it('ofw_list_drafts: complete:true only when the whole verified set is returned', async () => {
    markFresh('drafts');
    upsertDraft({
      id: 1, subject: 'A', body: 'a', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:00:00Z', listData: {},
    });
    upsertDraft({
      id: 2, subject: 'B', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-07-20T12:00:00Z', listData: {},
    });
    setup(makeClient({}));

    let parsed = JSON.parse((await handlers.get('ofw_list_drafts')!({})).content[0].text);
    expect(parsed.total).toBe(2);
    expect(parsed.complete).toBe(true);

    parsed = JSON.parse((await handlers.get('ofw_list_drafts')!({ size: 1 })).content[0].text);
    expect(parsed.complete).toBe(false);
    expect(parsed.completeNote).toMatch(/1 of 2/);
  });

  it('ofw_list_drafts: complete:false when the cache was never confirmed, even for a full page', async () => {
    upsertDraft({
      id: 1, subject: 'A', body: 'a', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:00:00Z', listData: {},
    });
    setup(makeClient({}));

    const parsed = JSON.parse((await handlers.get('ofw_list_drafts')!({ verify: false })).content[0].text);
    expect(parsed.complete).toBe(false);
    expect(parsed.completeNote).toMatch(/not been confirmed against OurFamilyWizard/);
    expect(parsed.note).toMatch(/serverConfirmed:false/);
  });

  it('ofw_get_unread_sent: reports scanned/total and a complete flag', async () => {
    markFresh('sent');
    upsertMessage(sampleMessageRow({
      id: 1, folder: 'sent', recipients: [{ userId: 2, name: 'Co-parent', viewedAt: null }],
    }));
    upsertMessage(sampleMessageRow({
      id: 2, folder: 'sent', recipients: [{ userId: 2, name: 'Co-parent', viewedAt: '2026-07-01T00:00:00Z' }],
    }));
    setup(makeClient({}));

    let parsed = JSON.parse((await handlers.get('ofw_get_unread_sent')!({})).content[0].text);
    expect(parsed.unread).toHaveLength(1);
    expect(parsed).toMatchObject({ scanned: 2, total: 2, complete: true });

    parsed = JSON.parse((await handlers.get('ofw_get_unread_sent')!({ size: 1 })).content[0].text);
    expect(parsed.complete).toBe(false);
    expect(parsed.completeNote).toMatch(/1 of 2/);
  });

  it('ofw_get_unread_sent: a partial page from a stale cache names the staleness too', async () => {
    upsertMessage(sampleMessageRow({
      id: 1, folder: 'sent', recipients: [{ userId: 2, name: 'Co-parent', viewedAt: null }],
    }));
    upsertMessage(sampleMessageRow({
      id: 2, folder: 'sent', recipients: [{ userId: 2, name: 'Co-parent', viewedAt: null }],
    }));
    setup(makeClient({}));

    const parsed = JSON.parse(
      (await handlers.get('ofw_get_unread_sent')!({ size: 1 })).content[0].text,
    );
    expect(parsed.complete).toBe(false);
    expect(parsed.completeNote).toMatch(/from a cache that is "stale"/);
  });

  it('ofw_get_unread_sent: "all read" is a verdict over what was scanned, not an absence', async () => {
    markFresh('sent');
    upsertMessage(sampleMessageRow({
      id: 1, folder: 'sent', recipients: [{ userId: 2, name: 'Co-parent', viewedAt: '2026-07-01T00:00:00Z' }],
    }));
    setup(makeClient({}));

    const result = await handlers.get('ofw_get_unread_sent')!({});
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBeUndefined();
    expect(parsed.unread).toEqual([]);
    expect(parsed.message).toMatch(/Every sent message scanned/);
  });
});

describe('draftKey: identity that survives the create-then-delete churn (Gap 3)', () => {
  it('carries ONE key across three edits, then onto the sent message', async () => {
    seedFolderIds();
    const { client } = fakeOFW();
    setup(client);

    // ofw_save_draft prepends transparency NOTEs before its JSON payload.
    const save = async (args: Record<string, unknown>) => {
      const text = (await handlers.get('ofw_save_draft')!(args)).content[0].text;
      return JSON.parse(text.slice(text.indexOf('{')));
    };

    const v1 = await save({ subject: 'Weekly', body: 'draft one' });
    const v2 = await save({ subject: 'Weekly', body: 'draft two', messageId: v1.id });
    const v3 = await save({ subject: 'Weekly', body: 'draft three', messageId: v2.id });

    // Three different OFW ids...
    expect(new Set([v1.id, v2.id, v3.id]).size).toBe(3);
    // ...one logical document.
    expect(v1.draftKey).toBeTruthy();
    expect(v2.draftKey).toBe(v1.draftKey);
    expect(v3.draftKey).toBe(v1.draftKey);
    expect(v3.previousId).toBe(v2.id);

    // The ORIGINAL key resolves to the CURRENT id — the question that was
    // previously unanswerable ("what happened to the thing I was editing?").
    let parsed = JSON.parse((await handlers.get('ofw_status')!({
      draftKeys: [v1.draftKey],
    })).content[0].text);
    expect(parsed.requested[0]).toMatchObject({
      draftKey: v1.draftKey, currentId: v3.id, state: 'draft',
    });
    expect(parsed.requested[0].previousIds).toEqual([v1.id, v2.id]);
    expect(parsed.complete).toBe(true);

    // Send it, and the key follows the message into Sent.
    const sent = JSON.parse((await callConfirmed(handlers.get('ofw_send_message')!, {
      messageId: v3.id, recipientIds: [7],
    })).content[0].text);
    expect(sent.draftKey).toBe(v1.draftKey);

    parsed = JSON.parse((await handlers.get('ofw_status')!({
      draftKeys: [v1.draftKey],
    })).content[0].text);
    expect(parsed.requested[0]).toMatchObject({
      draftKey: v1.draftKey,
      currentId: sent.id,
      state: 'sent',
      sentMessageId: sent.id,
    });
    expect(parsed.requested[0].sentAt).toBe('2026-07-27T20:00:00-04:00');
  });

  it('adopts a draft that predates the mechanism, retroactively linking the old id', async () => {
    seedFolderIds();
    const { client, messages } = fakeOFW();
    // A draft authored in the OFW web app: in the cache, no lineage row.
    messages.set(400, {
      id: 400, subject: 'Old', body: 'body', replyToId: null, recipients: [],
      date: { dateTime: '2026-07-01T00:00:00Z' }, folder: { id: 3, name: 'Drafts' },
    });
    upsertDraft({
      id: 400, subject: 'Old', body: 'body', recipients: [], replyToId: null,
      modifiedAt: '2026-07-01T00:00:00Z', listData: {},
    });
    setup(client);

    const savedText = (await handlers.get('ofw_save_draft')!({
      subject: 'Old', body: 'edited', messageId: 400,
    })).content[0].text;
    const saved = JSON.parse(savedText.slice(savedText.indexOf('{')));

    expect(saved.draftKey).toBeTruthy();
    expect(saved.previousId).toBe(400);
    const parsed = JSON.parse((await handlers.get('ofw_status')!({
      draftKeys: [saved.draftKey],
    })).content[0].text);
    expect(parsed.requested[0].previousIds).toEqual([400]);
    expect(parsed.requested[0].currentId).toBe(saved.id);
  });

  it('surfaces the draftKey on ofw_list_drafts and ofw_get_message, null when unknown', async () => {
    seedFolderIds();
    markFresh('drafts');
    upsertDraft({
      id: 400, subject: 'Old', body: 'body', recipients: [], replyToId: null,
      modifiedAt: '2026-07-01T00:00:00Z', listData: {},
    });
    upsertDraft({
      id: 401, subject: 'Known', body: 'body', recipients: [], replyToId: null,
      modifiedAt: '2026-07-02T00:00:00Z', listData: {},
    });
    cache.core.recordDraftLineage({
      id: 401, draftKey: 'dk_known', previousId: null, recordedAt: '2026-07-02T00:00:00Z',
    });
    setup(makeClient({}));

    const listed = JSON.parse((await handlers.get('ofw_list_drafts')!({})).content[0].text);
    const byId = new Map(listed.drafts.map((d: { id: number; draftKey: string | null }) => [d.id, d.draftKey]));
    expect(byId.get(401)).toBe('dk_known');
    expect(byId.get(400)).toBeNull();

    const got = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '401' })).content[0].text);
    expect(got.draftKey).toBe('dk_known');
    const unknown = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '400' })).content[0].text);
    expect(unknown.draftKey).toBeNull();
  });

  it('links a draft sent WITHOUT a prior save, so the key exists from the send alone', async () => {
    seedFolderIds();
    const { client, messages } = fakeOFW();
    messages.set(400, {
      id: 400, subject: 'Old', body: 'body', replyToId: null, recipients: [],
      date: { dateTime: '2026-07-01T00:00:00Z' }, folder: { id: 3, name: 'Drafts' },
    });
    upsertDraft({
      id: 400, subject: 'Old', body: 'body', recipients: [], replyToId: null,
      modifiedAt: '2026-07-01T00:00:00Z', listData: {},
    });
    setup(client);

    const sent = JSON.parse((await callConfirmed(handlers.get('ofw_send_message')!, {
      messageId: 400, recipientIds: [7],
    })).content[0].text);

    expect(sent.draftKey).toBeTruthy();
    expect(sent.previousId).toBe(400);
    const parsed = JSON.parse((await handlers.get('ofw_status')!({
      draftKeys: [sent.draftKey],
    })).content[0].text);
    expect(parsed.requested[0]).toMatchObject({ currentId: sent.id, state: 'sent' });
  });

  it('refuses to invent an answer for a key it has never seen', async () => {
    seedFolderIds();
    setup(makeClient({}));

    const parsed = JSON.parse((await handlers.get('ofw_status')!({
      draftKeys: ['dk_from_another_machine'],
    })).content[0].text);

    expect(parsed.requested[0]).toMatchObject({
      draftKey: 'dk_from_another_machine', state: 'unknown', error: 'UNKNOWN_DRAFT_KEY',
    });
    expect(parsed.complete).toBe(false);
    expect(parsed.incompleteReasons.join(' ')).toMatch(/dk_from_another_machine/);
  });
});

describe('ofw_status (requirement 4)', () => {
  const foldersResponse = {
    systemFolders: [
      { id: '1', folderType: 'INBOX' },
      { id: '2', folderType: 'SENT_MESSAGES' },
      { id: '3', folderType: 'DRAFTS' },
    ],
  };

  it('with no arguments returns a verified full draft inventory', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(foldersResponse)                       // resolveFolderIds
      .mockResolvedValueOnce({                                      // drafts list (short page → done)
        data: [
          { id: 10, subject: 'One', date: { dateTime: '2026-07-20T00:00:00Z' } },
          { id: 11, subject: 'Two', date: { dateTime: '2026-07-21T00:00:00Z' } },
        ],
      })
      .mockResolvedValueOnce({ subject: 'One', body: 'body one' })  // detail 10
      .mockResolvedValueOnce({ subject: 'Two', body: 'body two' }); // detail 11
    // One of them came from a prior ofw_save_draft, so it carries an identity.
    cache.core.recordDraftLineage({
      id: 11, draftKey: 'dk_inventory', previousId: null, recordedAt: '2026-07-21T00:00:00Z',
    });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_status')!({})).content[0].text);

    expect(parsed.complete).toBe(true);
    expect(parsed.draftInventoryComplete).toBe(true);
    expect(parsed.draftCount).toBe(2);
    const byId = new Map(parsed.drafts.map((d: { id: number }) => [d.id, d]));
    expect([...byId.keys()].sort()).toEqual([10, 11]);
    expect(byId.get(11)).toMatchObject({ draftKey: 'dk_inventory' });
    expect(byId.get(10)).toMatchObject({ draftKey: null });
    expect(byId.get(10)).toHaveProperty('revision');
    expect(parsed.requested).toBeUndefined();
  });

  it('reports complete:false when the inventory walk was paused by the request budget', async () => {
    process.env.OFW_SYNC_MAX_REQUESTS = '1';                        // resolveFolderIds eats it
    try {
      const client = new OFWClient();
      vi.spyOn(client, 'request').mockResolvedValue(foldersResponse);
      const localHandlers = setupWithClient(client);

      const parsed = JSON.parse((await localHandlers.get('ofw_status')!({})).content[0].text);

      expect(parsed.draftInventoryComplete).toBe(false);
      expect(parsed.complete).toBe(false);
      expect(parsed.incompleteReasons.join(' ')).toMatch(/not fully verified/);
      expect(parsed.note).toMatch(/Do not report a draft count/);
    } finally {
      delete process.env.OFW_SYNC_MAX_REQUESTS;
    }
  });

  it('THE REGRESSION: three tracked ids, one sent externally → two drafts + one sent, in one call', async () => {
    seedFolderIds();
    // What the assistant "remembered": three drafts.
    for (const id of [537828154, 538086428, 538279699]) {
      upsertDraft({
        id, subject: `Draft ${id}`, body: 'body', recipients: [], replyToId: null,
        modifiedAt: '2026-07-27T18:00:00Z', listData: {},
      });
    }
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      const id = Number(path.split('/').pop());
      // 538279699 was sent from the web app last night; the cache never heard.
      if (id === 538279699) {
        return {
          subject: 'Draft 538279699', body: 'body', replyToId: null, recipients: [],
          folder: { id: 2, name: 'Sent Messages' },
          date: { dateTime: '2026-07-27T23:31:09' },
        };
      }
      return {
        subject: `Draft ${id}`, body: 'body', replyToId: null, recipients: [],
        folder: { id: 3, name: 'Drafts' },
      };
    });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_status')!({
      ids: [537828154, 538086428, 538279699],
    })).content[0].text);

    const byId = new Map(parsed.requested.map((r: { id: number }) => [r.id, r]));
    expect(byId.get(537828154)).toMatchObject({ state: 'draft', inSync: true });
    expect(byId.get(538086428)).toMatchObject({ state: 'draft', inSync: true });
    expect(byId.get(538279699)).toMatchObject({
      state: 'sent', sentAt: '2026-07-27T23:31:09-04:00', sentMessageId: 538279699, inSync: false,
    });
    // Every id was resolved live, so the snapshot IS a usable basis for a claim.
    expect(parsed.complete).toBe(true);
    expect(parsed.probeRequests).toBe(3);
  });

  it('probes an id named by BOTH a draftKey and a bare id only once', async () => {
    seedFolderIds();
    upsertDraft({
      id: 600, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    cache.core.recordDraftLineage({
      id: 600, draftKey: 'dk_dup', previousId: null, recordedAt: '2026-07-19T12:42:00Z',
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({
      subject: 'D', body: 'b', replyToId: null, recipients: [], folder: { id: 3, name: 'Drafts' },
    });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_status')!({
      ids: [600], draftKeys: ['dk_dup'],
    })).content[0].text);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(parsed.probeRequests).toBe(1);
    expect(parsed.requested).toHaveLength(2);
    expect(parsed.requested[0].id).toBe(600);
    expect(parsed.requested[1].draftKey).toBe('dk_dup');
  });

  it('marks the snapshot incomplete when an id had to be skipped for mark-read reasons', async () => {
    seedFolderIds();
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_status')!({ ids: [999] })).content[0].text);

    expect(spy).not.toHaveBeenCalled();
    expect(parsed.requested[0]).toMatchObject({ skipped: true, reason: 'WOULD_MARK_READ' });
    expect(parsed.complete).toBe(false);
    expect(parsed.drafts).toBeUndefined();
  });

  it('caps the combined ids+draftKeys probe budget and says what it dropped', async () => {
    seedFolderIds();
    const ids = Array.from({ length: 30 }, (_, i) => 700 + i);
    for (const id of ids) {
      upsertDraft({
        id, subject: 'D', body: 'b', recipients: [], replyToId: null,
        modifiedAt: '2026-07-19T12:42:00Z', listData: {},
      });
    }
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue({
      subject: 'D', body: 'b', replyToId: null, recipients: [], folder: { id: 3, name: 'Drafts' },
    });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_status')!({ ids })).content[0].text);

    expect(parsed.requested).toHaveLength(25);
    expect(parsed.complete).toBe(false);
    expect(parsed.incompleteReasons.join(' ')).toMatch(/5 of 30 requested ids\/draftKeys were not probed/);
  });

  it('can combine an explicit inventory with per-id probes', async () => {
    seedFolderIds();
    upsertDraft({
      id: 800, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(foldersResponse)                       // sync: resolveFolderIds
      .mockResolvedValueOnce({                                      // drafts list
        data: [{ id: 800, subject: 'D', date: { dateTime: '2026-07-19T12:42:00Z' } }],
      })
      .mockResolvedValueOnce({ subject: 'D', body: 'b' })           // draft detail
      .mockResolvedValueOnce({                                      // probe
        subject: 'D', body: 'b', replyToId: null, recipients: [], folder: { id: 3, name: 'Drafts' },
      });
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_status')!({
      ids: [800], includeDraftInventory: true,
    })).content[0].text);

    expect(parsed.draftCount).toBe(1);
    expect(parsed.requested[0].state).toBe('draft');
    expect(parsed.complete).toBe(true);
    expect(parsed.freshness).toBeDefined();
  });

  it('refuses a call that would check nothing rather than reporting complete:true', async () => {
    setup(makeClient({}));
    const result = await handlers.get('ofw_status')!({ includeDraftInventory: false });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('NOTHING_REQUESTED');
    expect(parsed.complete).toBe(false);
  });

  it('is honest when a probe outright fails', async () => {
    seedFolderIds();
    upsertDraft({
      id: 900, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T12:42:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockRejectedValue(new Error('OFW API error: 503'));
    setup(client);

    const parsed = JSON.parse((await handlers.get('ofw_status')!({ ids: [900] })).content[0].text);

    expect(parsed.requested[0].error).toBe('FRESHNESS_CHECK_FAILED');
    expect(parsed.complete).toBe(false);
  });
});

describe('ofw_send_message — send-by-draft guard & verdicts (consolidated fixes)', () => {
  const seedDraft = (over: Partial<DraftRow> = {}): void => upsertDraft({
    id: 300, subject: 'S', body: 'draft body', recipients: [], replyToId: null,
    modifiedAt: '2026-07-29T12:00:00Z', listData: {}, ...over,
  });
  const serverCopy = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    subject: 'S', body: 'draft body', recipients: [], replyToId: null,
    folder: { id: '3', name: 'Drafts' }, ...over,
  });

  it('REFUSES a send with a stale expectedRevision — nothing sent, draft intact (required test 2)', async () => {
    seedDraft();
    const staleRevision = draftRevision({ subject: 'S', body: 'OLD body the caller last saw', replyToId: null, recipients: [] });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy({ body: 'edited on OFW since' }));
    setup(client);

    // The freshness guard refuses BEFORE the confirmation gate issues any
    // preview, so this is a single direct call, not a two-phase one.
    const result = await handlers.get('ofw_send_message')!({
      draftId: 300, expectedRevision: staleRevision,
    }, NO_ELICIT_CTX);

    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.error).toBe('STALE_DRAFT');
    expect(parsed.serverBody).toBe('edited on OFW since');
    // ONE request: the freshness pre-read. No POST — nothing was sent.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls.every((c) => c[0] === 'GET')).toBe(true);
    expect(getDraft(300)).not.toBeNull();
  });

  it('a matching expectedRevision sends the server draft even when the local cache has never seen it', async () => {
    const serverContent = { subject: 'S', body: 'server body', replyToId: null, recipients: [] };
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy({ body: 'server body' }))
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy({ body: 'server body' }))
      .mockResolvedValueOnce({ entityId: 900 })
      .mockResolvedValueOnce({
        id: 900, subject: 'S', body: 'server body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    const result = await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7], expectedRevision: draftRevision(serverContent),
    });

    expect(result.isError).toBeUndefined();
    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { body: string }).body).toBe('server body');
    expect(result.content[0].text).toContain('"sentMessageId":900');
    expect(result.content[0].text).toContain('"draftDeleted":true');
  });

  it('deleteDraftOnSuccess:false keeps the draft and says so', async () => {
    seedDraft();
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy())
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy())
      .mockResolvedValueOnce({ entityId: 901 })
      .mockResolvedValueOnce({
        id: 901, subject: 'S', body: 'draft body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7], deleteDraftOnSuccess: false,
    })).content[0].text;

    expect(spy).not.toHaveBeenCalledWith('DELETE', expect.anything(), expect.anything());
    expect(getDraft(300)).not.toBeNull();
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.draftDeleted).toBe(false);
    expect(parsed.draftRetained).toBe(true);
    expect(parsed.draftRetainedReason).toMatch(/kept by request/);
  });

  it('skips the guard entirely when every field is overridden AND the draft is kept', async () => {
    seedDraft({ replyToId: 42 });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 902 })
      .mockResolvedValueOnce({
        id: 902, subject: 'X', body: 'Y',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, subject: 'X', body: 'Y', recipientIds: [7], deleteDraftOnSuccess: false,
    });

    // No guard pre-read: nothing was trusted or destroyed. POST + GET only —
    // and the cached draft's replyToId still threads the send.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[0][0]).toBe('POST');
    expect((spy.mock.calls[0][2] as { replyToId: number | null }).replyToId).toBe(42);
    expect(getDraft(300)).not.toBeNull();
  });

  it('guard-skipped send with no cached draft still works — draftId is only a lineage link', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 903 })
      .mockResolvedValueOnce({
        id: 903, subject: 'X', body: 'Y',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 999888, subject: 'X', body: 'Y', recipientIds: [7], deleteDraftOnSuccess: false,
    })).content[0].text;

    expect(spy).toHaveBeenCalledTimes(2);
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.sentMessageId).toBe(903);
    expect(parsed.draftKey).toBeTruthy();
  });

  it('retains the draft when the send lands but the draft delete FAILS', async () => {
    seedDraft();
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (method: string, path: string) => {
      if (method === 'GET' && path === '/pub/v3/messages/300') return serverCopy();
      if (method === 'POST') return { entityId: 904 };
      if (method === 'GET' && path === '/pub/v3/messages/904') {
        return {
          id: 904, subject: 'S', body: 'draft body',
          date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
        };
      }
      throw new Error('OFW API error: 500 delete blew up');
    });
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7],
    })).content[0].text;

    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.sentMessageId).toBe(904);
    expect(parsed.draftDeleted).toBe(false);
    expect(parsed.draftRetained).toBe(true);
    expect(parsed.draftRetainedReason).toMatch(/delete failed/);
    expect(text).toMatch(/draft 300 was retained/);
    // The sent message is cached; the draft row survives for manual cleanup.
    expect(getMessage(904)?.folder).toBe('sent');
    expect(getDraft(300)).not.toBeNull();
  });

  it('retains the draft when the re-fetched sent record cannot be verified against what was posted', async () => {
    seedDraft();
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy())
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy())
      .mockResolvedValueOnce({ entityId: 905 })
      .mockResolvedValueOnce({
        id: 905, subject: 'S', body: 'something else entirely',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7],
    })).content[0].text;

    expect(spy).not.toHaveBeenCalledWith('DELETE', expect.anything(), expect.anything());
    expect(getDraft(300)).not.toBeNull();
    expect(text).toMatch(/WARNING: the message re-fetched from OFW does not contain the body/);
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.draftRetained).toBe(true);
    expect(parsed.draftRetainedReason).toMatch(/could not be fully verified/);
  });

  it('retains the draft when the sent record lists recipients but NOT the requested one', async () => {
    seedDraft();
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy())
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy())
      .mockResolvedValueOnce({ entityId: 906 })
      .mockResolvedValueOnce({
        id: 906, subject: 'S', body: 'draft body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' },
        recipients: [{ user: { userId: 999, name: 'Somebody Else' }, viewed: null }],
      });
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7],
    })).content[0].text;

    expect(text).toMatch(/does not list requested recipient id\(s\) 7/);
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.draftDeleted).toBe(false);
    expect(parsed.draftRetained).toBe(true);
    expect(getDraft(300)).not.toBeNull();
  });

  it('defaults recipients from the CACHED draft when the server copy reports none', async () => {
    // The server copy has no recipients (OFW never stores them on drafts) but
    // the cached row remembers who this was addressed to. The caller names the
    // server version with expectedRevision, so the guard passes on the token
    // and the recipient fallback walks server → cache.
    seedDraft({ recipients: [{ userId: 7, name: 'Co-parent', viewedAt: null }] });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy())
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy())
      .mockResolvedValueOnce({ entityId: 907 })
      .mockResolvedValueOnce({
        id: 907, subject: 'S', body: 'draft body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300,
      expectedRevision: draftRevision({ subject: 'S', body: 'draft body', replyToId: null, recipients: [] }),
    });
    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { recipientIds: number[] }).recipientIds).toEqual([7]);
  });

  it('defaults recipients from the SERVER copy when it does report them', async () => {
    seedDraft({ recipients: [{ userId: 7, name: 'Co-parent', viewedAt: null }] });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy({ recipients: [{ user: { userId: 7, name: 'Co-parent' }, viewed: null }] }))
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy({ recipients: [{ user: { userId: 7, name: 'Co-parent' }, viewed: null }] }))
      .mockResolvedValueOnce({ entityId: 912 })
      .mockResolvedValueOnce({
        id: 912, subject: 'S', body: 'draft body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, { draftId: 300 });
    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { recipientIds: number[] }).recipientIds).toEqual([7]);
  });

  it('errors with the OFW-drafts-store-no-recipients explanation when nobody can supply recipients', async () => {
    seedDraft();
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy())
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy());
    setup(client);

    await expect(callConfirmed(handlers.get('ofw_send_message')!, { draftId: 300 }))
      .rejects.toThrow(/does not persist recipients on drafts.*ofw_get_profile/s);
    expect(getDraft(300)).not.toBeNull();
  });

  it('force:true past a failed freshness read falls back to the CACHED draft content', async () => {
    seedDraft({ body: 'cached body', replyToId: null });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockRejectedValueOnce(new Error('OFW API error: 503'))
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockRejectedValueOnce(new Error('OFW API error: 503'))
      .mockResolvedValueOnce({ entityId: 908 })
      .mockResolvedValueOnce({
        id: 908, subject: 'S', body: 'cached body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7], force: true,
    })).content[0].text;

    expect(text).toMatch(/WARNING: force:true/);
    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { body: string }).body).toBe('cached body');
  });

  it('force:true with no server read AND no cached draft demands the missing fields explicitly', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockRejectedValueOnce(new Error('OFW API error: 503'))
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockRejectedValueOnce(new Error('OFW API error: 503'));
    setup(client);

    await expect(callConfirmed(handlers.get('ofw_send_message')!, { draftId: 777, force: true }))
      .rejects.toThrow(/content was not readable.*Pass them explicitly/s);
  });

  it('reports threaded:true with a NOTE when OFW re-targets the reply within the thread', async () => {
    seedDraft({ replyToId: 100 });
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy({ replyToId: 100 }))
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy({ replyToId: 100 }))
      .mockResolvedValueOnce({ entityId: 909 })
      .mockResolvedValueOnce({
        id: 909, subject: 'S', body: 'draft body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
        inReplyTo: 555, showContext: true,
      })
      .mockResolvedValueOnce({});
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7],
    })).content[0].text;

    expect(text).toMatch(/NOTE: the sent message threads to 555, not the requested 100/);
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.threaded).toBe(true);
    // The cached sent row records where the reply actually landed.
    expect(getMessage(909)?.replyToId).toBe(555);
  });

  it('reports threaded:false and WARNS when OFW positively reports no reply linkage', async () => {
    seedDraft({ replyToId: 100 });
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy({ replyToId: 100 }))
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy({ replyToId: 100 }))
      .mockResolvedValueOnce({ entityId: 910 })
      .mockResolvedValueOnce({
        id: 910, subject: 'S', body: 'draft body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
        replyToId: null, inReplyTo: null, showContext: false,
      })
      .mockResolvedValueOnce({});
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7],
    })).content[0].text;

    expect(text).toMatch(/WARNING: the sent message came back UNTHREADED/);
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.threaded).toBe(false);
    // No invented chain link for a message OFW says is not threaded.
    expect(getMessage(910)?.replyToId).toBeNull();
    expect(getMessage(910)?.chainRootId).toBeNull();
  });

  it('reports threaded:true silently when the echo confirms the requested target via inReplyTo', async () => {
    seedDraft({ replyToId: 100 });
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(serverCopy({ replyToId: 100 }))
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce(serverCopy({ replyToId: 100 }))
      .mockResolvedValueOnce({ entityId: 911 })
      .mockResolvedValueOnce({
        id: 911, subject: 'S', body: 'draft body',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
        replyToId: null, inReplyTo: 100, showContext: true,
      })
      .mockResolvedValueOnce({});
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 300, recipientIds: [7],
    })).content[0].text;

    expect(text).not.toContain('WARNING');
    const parsed = JSON.parse(text.slice(text.indexOf('{')));
    expect(parsed.threaded).toBe(true);
    expect(parsed.draftDeleted).toBe(true);
    expect(getMessage(911)?.replyToId).toBe(100);
  });
});

describe('ofw_save_draft — threading verdict reads the FULL echo (consolidated fix 2)', () => {
  const trailingJson = (text: string): Record<string, unknown> =>
    JSON.parse(text.slice(text.indexOf('{')));

  it('does NOT warn when the saved draft echoes the target as inReplyTo with replyToId null (the observed false positive)', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 950 })
      .mockResolvedValueOnce({
        id: 950, subject: 'Re: Weekly', body: 'B',
        date: { dateTime: '2026-07-29T00:00:00Z' },
        replyToId: null, inReplyTo: 538672434, showContext: true,
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Re: Weekly', body: 'B', replyToId: 538672434,
    });

    const text = result.content[0].text;
    expect(text).not.toContain('WARNING');
    expect(text).not.toContain('did not thread');
    const parsed = trailingJson(text);
    expect(parsed.warnings).toBeUndefined();
    // Top-level threading agrees with the listData echo — the two never disagree.
    expect(parsed.replyToId).toBe(538672434);
    expect(parsed.inReplyTo).toBe(538672434);
    // …and the revision hashes the SAME derived value a later read will see.
    expect(parsed.revision).toBe(draftRevision({
      subject: 'Re: Weekly', body: 'B', replyToId: 538672434, recipients: [],
    }));
  });

  it('does NOT warn when OFW confirms threading via showContext alone', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 951 })
      .mockResolvedValueOnce({
        id: 951, subject: 'Re: Weekly', body: 'B',
        date: { dateTime: '2026-07-29T00:00:00Z' },
        showContext: true,
      });
    setup(client);

    const text = (await handlers.get('ofw_save_draft')!({
      subject: 'Re: Weekly', body: 'B', replyToId: 200,
    })).content[0].text;

    expect(text).not.toContain('WARNING');
    expect(trailingJson(text).warnings).toBeUndefined();
  });

  it('still warns about a rewritten-then-RE-TARGETED reply, naming both hops', async () => {
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    upsertMessage({
      id: 142, folder: 'sent', subject: 'Re: Original', fromUser: 'Me',
      sentAt: '2026-05-02T00:00:00Z', recipients: [], body: 'first reply',
      fetchedBodyAt: '2026-05-02T00:01:00Z', replyToId: 100, chainRootId: 100, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 952 })
      .mockResolvedValueOnce({
        id: 952, subject: 'Re: Original', body: 'B',
        date: { dateTime: '2026-07-29T00:00:00Z' },
        replyToId: 205, showContext: true,
      });
    setup(client);

    const text = (await handlers.get('ofw_save_draft')!({
      subject: 'Re: Original', body: 'B', replyToId: 100,
    })).content[0].text;

    const parsed = trailingJson(text);
    expect(parsed.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(/requested as 142 \(rewritten from 100\).*re-targeted the reply to message 205/s),
    ]));
    expect(parsed.replyToId).toBe(205);
  });
});

describe('ofw_save_draft — draft recipients are a documented NOTE, not a warning (consolidated fix 3)', () => {
  const trailingJson = (text: string): Record<string, unknown> =>
    JSON.parse(text.slice(text.indexOf('{')));

  it('an empty recipients echo produces recipientsNote and NO warning', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 960 })
      .mockResolvedValueOnce({
        id: 960, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-29T00:00:00Z' },
        recipients: [],
      });
    setup(client);

    const text = (await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', recipientIds: [2000001],
    })).content[0].text;

    expect(text).not.toContain('WARNING');
    expect(text).toMatch(/does not persist recipients on drafts/);
    const parsed = trailingJson(text);
    expect(parsed.warnings).toBeUndefined();
    expect(parsed.recipientsNote).toMatch(/Supply recipientIds when you send/);
  });

  it('an empty recipientIds request does not trigger the note at all', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 961 })
      .mockResolvedValueOnce({
        id: 961, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-29T00:00:00Z' },
        recipients: [],
      });
    setup(client);

    const text = (await handlers.get('ofw_save_draft')!({
      subject: 'S', body: 'B', recipientIds: [],
    })).content[0].text;

    expect(text).not.toContain('WARNING');
    expect(trailingJson(text).recipientsNote).toBeUndefined();
  });
});

describe('auto-review follow-ups for the consolidated fixes (issue #207)', () => {
  const trailingJson = (text: string): Record<string, unknown> =>
    JSON.parse(text.slice(text.indexOf('{')));

  it('send: a bare replyToId:null echo is NOT evidence of a drop — threaded, no warning, chain preserved', async () => {
    // OFW routinely emits replyToId:null on items that ARE threaded (the
    // linkage lives in inReplyTo, which this payload simply omits). Treating
    // it as disconfirmation produced a false UNTHREADED warning and nulled
    // the cached chain link, dropping the message out of findLatestReplyTip.
    upsertDraft({
      id: 310, subject: 'S', body: 'B', recipients: [], replyToId: 100,
      modifiedAt: '2026-07-29T12:00:00Z', listData: {},
    });
    upsertMessage({
      id: 100, folder: 'inbox', subject: 'Original', fromUser: 'Alice',
      sentAt: '2026-05-01T00:00:00Z', recipients: [], body: 'orig',
      fetchedBodyAt: '2026-05-01T00:01:00Z', replyToId: null, chainRootId: null, listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ subject: 'S', body: 'B', recipients: [], replyToId: 100, folder: { id: '3', name: 'Drafts' } })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({ subject: 'S', body: 'B', recipients: [], replyToId: 100, folder: { id: '3', name: 'Drafts' } })
      .mockResolvedValueOnce({ entityId: 920 })
      .mockResolvedValueOnce({
        id: 920, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
        replyToId: null,                                    // present-but-null, nothing else
      })
      .mockResolvedValueOnce({});
    setup(client);

    const text = (await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: 310, recipientIds: [7],
    })).content[0].text;

    expect(text).not.toContain('UNTHREADED');
    expect(text).not.toContain('WARNING');
    const parsed = trailingJson(text);
    expect(parsed.threaded).toBe(true);
    expect(parsed.draftDeleted).toBe(true);
    // The chain link survives for findLatestReplyTip.
    expect(getMessage(920)?.replyToId).toBe(100);
    expect(getMessage(920)?.chainRootId).toBe(100);
  });

  it('save: a bare replyToId:null echo does not warn either — same evidence rule as send', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 921 })
      .mockResolvedValueOnce({
        id: 921, subject: 'Re: pickup', body: 'reply',
        date: { dateTime: '2026-07-20T00:00:00Z' }, replyToId: null,
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Re: pickup', body: 'reply', replyToId: 100,
    });

    expect(result.content[0].text).not.toMatch(/WARNING/);
    expect(result.content[0].text).not.toMatch(/did not thread/);
    const parsed = trailingJson(result.content[0].text);
    expect(parsed.warnings).toBeUndefined();
    // A bare null is not evidence of a drop, so the posted target is kept and
    // marked as this server's record — the drafts sync and the freshness
    // snapshot apply the same fallback, so the revision still matches them.
    expect(parsed.replyToId).toBe(100);
    expect(parsed.replyToSource).toBe('cache');
  });

  it('save: a detail omitting EVERY echo field is "not echoed", never "dropped"', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: 922 })
      .mockResolvedValueOnce({
        id: 922, subject: 'Re: pickup', body: 'reply',
        date: { dateTime: '2026-07-20T00:00:00Z' },
      });
    setup(client);

    const result = await handlers.get('ofw_save_draft')!({
      subject: 'Re: pickup', body: 'reply', replyToId: 100,
    });

    expect(result.content[0].text).not.toMatch(/did not thread/);
    expect(trailingJson(result.content[0].text).warnings).toBeUndefined();
  });

  it('list_drafts: a budget-paused auto-verify does NOT claim autoVerified', async () => {
    upsertDraft({
      id: 5, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00Z', listData: {},
    });
    // A budget of 1 is spent entirely on the folder resolve; the drafts walk
    // defers, so the cache is still unverified after the "verification".
    process.env.OFW_SYNC_MAX_REQUESTS = '1';
    try {
      const client = new OFWClient();
      vi.spyOn(client, 'request').mockResolvedValue({
        systemFolders: [
          { id: '1', folderType: 'INBOX' },
          { id: '2', folderType: 'SENT_MESSAGES' },
          { id: '3', folderType: 'DRAFTS' },
        ],
      });
      const localHandlers = setupWithClient(client);

      const parsed = JSON.parse((await localHandlers.get('ofw_list_drafts')!({})).content[0].text);
      expect(parsed.autoVerified).toBeUndefined();
      expect(parsed.drafts[0].serverConfirmed).toBe(false);
      expect(parsed.complete).toBe(false);
    } finally {
      delete process.env.OFW_SYNC_MAX_REQUESTS;
    }
  });

  it('list_drafts: a failed auto-verify degrades to the labelled cache answer, not a hard error', async () => {
    upsertDraft({
      id: 5, subject: 'D', body: 'b', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00Z', listData: {},
    });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockRejectedValue(new Error('OFW API error: 503 down'));
    setup(client);

    const result = await handlers.get('ofw_list_drafts')!({});
    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.drafts).toHaveLength(1);
    expect(parsed.verifyNote).toMatch(/could not reach OurFamilyWizard.*503/s);
    expect(parsed.drafts[0].serverConfirmed).toBe(false);
  });

  it('list_drafts: a failed auto-verify over an EMPTY cache still refuses, with the failure named', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockRejectedValue(new Error('OFW API error: 503 down'));
    setup(client);

    const result = await handlers.get('ofw_list_drafts')!({});
    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.result).toBe('UNVERIFIED_EMPTY');
    expect(parsed.verifyNote).toMatch(/could not reach OurFamilyWizard/);
  });

  it('send-by-draft carries the SERVER draft\'s attachments onto the sent message', async () => {
    upsertDraft({
      id: 320, subject: 'S', body: 'B', recipients: [], replyToId: null,
      modifiedAt: '2026-07-29T12:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        subject: 'S', body: 'B', recipients: [], replyToId: null,
        folder: { id: '3', name: 'Drafts' }, files: [51, 52],
      })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({
        subject: 'S', body: 'B', recipients: [], replyToId: null,
        folder: { id: '3', name: 'Drafts' }, files: [51, 52],
      })
      .mockResolvedValueOnce({ entityId: 930 })
      .mockResolvedValueOnce({
        id: 930, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, { draftId: 320, recipientIds: [7] });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { attachments: { myFileIDs: number[] } }).attachments.myFileIDs).toEqual([51, 52]);
    // …and the attachment cache links them to the new sent id.
    expect(listAttachmentsForMessage(930).map((a) => a.fileId).sort()).toEqual([51, 52]);
  });

  it('an explicit myFileIDs still overrides the server draft\'s attachments', async () => {
    upsertDraft({
      id: 321, subject: 'S', body: 'B', recipients: [], replyToId: null,
      modifiedAt: '2026-07-29T12:00:00Z', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        subject: 'S', body: 'B', recipients: [], replyToId: null,
        folder: { id: '3', name: 'Drafts' }, files: [51],
      })
      // (again: the confirmation gate's phase-2 call re-reads the draft too)
      .mockResolvedValueOnce({
        subject: 'S', body: 'B', recipients: [], replyToId: null,
        folder: { id: '3', name: 'Drafts' }, files: [51],
      })
      .mockResolvedValueOnce({ entityId: 931 })
      .mockResolvedValueOnce({
        id: 931, subject: 'S', body: 'B',
        date: { dateTime: '2026-07-29T13:00:00Z' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});
    setup(client);

    await callConfirmed(handlers.get('ofw_send_message')!, { draftId: 321, recipientIds: [7], myFileIDs: [99] });

    const postCall = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((postCall![2] as { attachments: { myFileIDs: number[] } }).attachments.myFileIDs).toEqual([99]);
  });
});

describe('ofw_send_message — confirmation gate (SEC-1)', () => {
  const draftOnServer = {
    subject: 'Re: pickup', body: 'I will be there at 3pm',
    recipients: [{ user: { userId: 123, name: 'Pat' }, viewed: null }],
    replyToId: null, folder: { id: '3', name: 'Drafts' },
  };

  it('declares confirmToken and says so in its description', () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const configs = new Map<string, { inputSchema?: z.ZodObject; description: string; annotations?: Record<string, unknown> }>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown) => {
      configs.set(name, config as { inputSchema?: z.ZodObject; description: string });
      return undefined as never;
    });
    registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);
    const tool = configs.get('ofw_send_message')!;
    expect(tool.inputSchema!.shape).toHaveProperty('confirmToken');
    expect(tool.description).toMatch(/confirmToken/);
    expect(tool.description).toMatch(/MCP_CONFIRM_MODE/);
    expect(tool.annotations).toMatchObject({ destructiveHint: true });
  });

  it('phase 1: a client that cannot be prompted gets a human-readable preview and NOTHING is sent', async () => {
    // Recipient 123 is known to the cache from an earlier sent message, so
    // the preview can name the person — a numeric id alone is not a preview
    // a human can approve.
    upsertMessage(sampleMessageRow({ id: 900, folder: 'sent', recipients: [{ userId: 123, name: 'Pat', viewedAt: null }] }));
    upsertAttachmentForMessage({
      fileId: 5551, fileName: 'may-invoice.pdf', label: 'May invoice', mimeType: 'application/pdf',
      sizeBytes: 10, metadata: {}, messageId: 0,
    });
    const client = new OFWClient();
    const spy = sendMessageMocks(client, { entityId: 200 });
    setup(client);

    const preview = await callPreview(handlers.get('ofw_send_message')!, {
      subject: 'Re: pickup', body: 'I will be there at 3pm', recipientIds: [123], myFileIDs: [5551],
    });

    expect(spy).not.toHaveBeenCalled();
    expect(preview.confirmToken).toEqual(expect.any(String));
    expect(preview.preview).toMatchObject({
      subject: 'Re: pickup',
      body: 'I will be there at 3pm',
      to: [{ userId: 123, name: 'Pat' }],
      attachments: [{ fileId: 5551, fileName: 'may-invoice.pdf' }],
    });
    expect(JSON.stringify(preview.preview)).toMatch(/irreversible|cannot be recalled/i);
    expect(preview.instruction).toMatch(/approve/i);
  });

  it('phase 1 names a recipient the cache does not know as unresolved instead of inventing a name', async () => {
    const client = new OFWClient();
    sendMessageMocks(client, { entityId: 200 });
    setup(client);
    const preview = await callPreview(handlers.get('ofw_send_message')!, { subject: 'S', body: 'B', recipientIds: [4242] });
    expect(preview.preview.to).toEqual([{ userId: 4242, name: null }]);
    expect(JSON.stringify(preview.preview)).toMatch(/4242/);
    expect(JSON.stringify(preview.preview)).toMatch(/no name on file/i);
  });

  it('phase 2: the same call with the token sends exactly once, and the token cannot be reused', async () => {
    const client = new OFWClient();
    const spy = sendMessageMocks(client, { entityId: 200 });
    setup(client);
    const args = { subject: 'Re: pickup', body: 'I will be there at 3pm', recipientIds: [123] };

    const { confirmToken } = await callPreview(handlers.get('ofw_send_message')!, args);
    const result = await handlers.get('ofw_send_message')!({ ...args, confirmToken }, NO_ELICIT_CTX);

    expect(spy.mock.calls.filter((c) => c[0] === 'POST')).toHaveLength(1);
    expect(result.content[0].text).toContain('"sentMessageId":200');

    // One approval acts once: replaying the spent token sends nothing.
    const replay = await handlers.get('ofw_send_message')!({ ...args, confirmToken }, NO_ELICIT_CTX);
    expect(replay.isError).toBe(true);
    expect(JSON.parse(replay.content[0].text)).toMatchObject({ error: 'TOKEN_REUSED', dispatched: false });
    expect(spy.mock.calls.filter((c) => c[0] === 'POST')).toHaveLength(1);
  });

  it('phase 2 with a body that differs from the previewed one is refused as DRAFT_CHANGED — no send', async () => {
    const client = new OFWClient();
    const spy = sendMessageMocks(client, { entityId: 200 });
    setup(client);
    const { confirmToken } = await callPreview(handlers.get('ofw_send_message')!, { subject: 'S', body: 'polite version', recipientIds: [1] });

    const result = await handlers.get('ofw_send_message')!({ subject: 'S', body: 'angry version', recipientIds: [1], confirmToken }, NO_ELICIT_CTX);

    expect(result.isError).toBe(true);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed).toMatchObject({ error: 'DRAFT_CHANGED', reason: 'payload-changed', dispatched: false });
    // A fresh preview + token for what WOULD now be sent rides along.
    expect(parsed.preview.body).toBe('angry version');
    expect(parsed.confirmToken).toEqual(expect.any(String));
    expect(spy).not.toHaveBeenCalled();
  });

  it('force:true cannot skip the gate: a draft edited on OFW between preview and confirmation is refused, and the revision is re-read each call', async () => {
    upsertDraft({
      id: 55, subject: 'Pickup', body: 'At 3', recipients: [], replyToId: null,
      modifiedAt: '2026-05-04T12:00:00', listData: {},
    });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      // Phase 1 guard re-read: matches the cache.
      .mockResolvedValueOnce({ subject: 'Pickup', body: 'At 3', recipients: [], replyToId: null, folder: { id: '3', name: 'Drafts' } })
      // Phase 2 guard re-read: the co-parent-facing body changed on OFW.
      .mockResolvedValueOnce({ subject: 'Pickup', body: 'At 3 — and bring the forms', recipients: [], replyToId: null, folder: { id: '3', name: 'Drafts' } });
    setup(client);
    const args = { draftId: 55, recipientIds: [1], force: true };

    const { confirmToken } = await callPreview(handlers.get('ofw_send_message')!, args);
    const result = await handlers.get('ofw_send_message')!({ ...args, confirmToken }, NO_ELICIT_CTX);

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: 'DRAFT_CHANGED', dispatched: false });
    expect(spy.mock.calls.map((c) => c[0])).toEqual(['GET', 'GET']);
    expect(getDraft(55)).not.toBeNull();
  });

  it('a stale draft is still refused by the freshness guard BEFORE any preview is issued', async () => {
    upsertDraft({ id: 56, subject: 'S', body: 'cached', recipients: [], replyToId: null, modifiedAt: '2026-05-04T12:00:00', listData: {} });
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValueOnce({ subject: 'S', body: 'server edit', recipients: [], replyToId: null, folder: { id: '3', name: 'Drafts' } });
    setup(client);
    const result = await handlers.get('ofw_send_message')!({ draftId: 56, recipientIds: [1] }, NO_ELICIT_CTX);
    expect(JSON.parse(result.content[0].text).error).toBe('STALE_DRAFT');
  });

  it('a client that CAN be prompted gets the real elicitation prompt and nothing is sent', async () => {
    const client = new OFWClient();
    const spy = sendMessageMocks(client, { entityId: 200 });
    setup(client);
    const result = await handlers.get('ofw_send_message')!({ subject: 'S', body: 'B', recipientIds: [1] }, CAN_ASK_CTX);
    expect(result.resultType).toBe('input_required');
    expect(spy).not.toHaveBeenCalled();
  });

  it('MCP_CONFIRM_MODE=refuse: a client that cannot be prompted is refused outright, pointing at the web app', async () => {
    process.env.MCP_CONFIRM_MODE = 'refuse';
    const client = new OFWClient();
    const spy = sendMessageMocks(client, { entityId: 200 });
    setup(client);
    const result = await handlers.get('ofw_send_message')!({ subject: 'S', body: 'B', recipientIds: [1] }, NO_ELICIT_CTX);
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.reason).toBe('confirmation-unsupported');
    expect(parsed.note).toMatch(/ourfamilywizard\.com/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('ofw_save_draft annotations (QUAL-1)', () => {
  it('declares destructiveHint:true, because passing messageId deletes the existing draft', () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const configs = new Map<string, { annotations?: Record<string, unknown> }>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown) => {
      configs.set(name, config as { annotations?: Record<string, unknown> });
      return undefined as never;
    });
    registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);
    expect(configs.get('ofw_save_draft')!.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
    });
  });
});

describe('write-tool responses go through the timestamp seam (QUAL-2)', () => {
  // The JSON payload that follows any transparency NOTEs.
  const payloadOf = (text: string): string => text.slice(text.indexOf('{'));
  const naiveValues = (node: unknown, out: string[] = []): string[] => {
    if (Array.isArray(node)) node.forEach((n) => naiveValues(n, out));
    else if (node !== null && typeof node === 'object') Object.values(node).forEach((n) => naiveValues(n, out));
    else if (isNaiveTimestamp(node)) out.push(node as string);
    return out;
  };

  it('ofw_save_draft, ofw_send_message and ofw_delete_draft return minified JSON with offset-bearing timestamps', async () => {
    seedFolderIds();
    const { client } = fakeOFW();
    setup(client);

    const savedText = (await handlers.get('ofw_save_draft')!({ subject: 'S', body: 'B' })).content[0].text;
    const saved = JSON.parse(payloadOf(savedText));
    expect(payloadOf(savedText)).not.toMatch(/\n/);
    expect(naiveValues(saved)).toEqual([]);
    expect(saved.modifiedAtDisplay).toEqual(expect.any(String));

    const sentText = (await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 'S', body: 'B', recipientIds: [7],
    })).content[0].text;
    const sent = JSON.parse(payloadOf(sentText));
    expect(payloadOf(sentText)).not.toMatch(/\n/);
    expect(naiveValues(sent)).toEqual([]);
    expect(sent.sentAtDisplay).toEqual(expect.any(String));

    const deletedText = (await handlers.get('ofw_delete_draft')!({ messageId: saved.id, force: true })).content[0].text;
    expect(payloadOf(deletedText)).not.toMatch(/\n/);
  });

  it('the force-overwrite note carries the overwritten draft minified and normalized', async () => {
    upsertDraft({
      id: 600, subject: 'Pickup', body: 'cached body', recipients: [], replyToId: null,
      modifiedAt: '2026-07-19T13:00:00Z', listData: {},
    });
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({
        id: 600, subject: 'Pickup', body: 'edited on the web', recipients: [], replyToId: null,
        date: { dateTime: '2026-07-19T14:00:00' }, folder: { id: 3, name: 'Drafts' },
      })
      .mockResolvedValueOnce({ entityId: 601 })
      .mockResolvedValueOnce({ id: 601, subject: 'Pickup', body: 'mine', date: { dateTime: '2026-07-19T14:30:00Z' } })
      .mockResolvedValueOnce({});
    setup(client);

    const text = (await handlers.get('ofw_save_draft')!({
      subject: 'Pickup', body: 'mine', messageId: 600, force: true,
    })).content[0].text;
    const line = text.split('\n').find((l) => l.startsWith('{"overwrittenServerDraft"'));
    expect(line).toBeDefined();
    const overwritten = JSON.parse(line!).overwrittenServerDraft;
    expect(overwritten.body).toBe('edited on the web');
    expect(naiveValues(overwritten)).toEqual([]);
    warn.mockRestore();
  });
});

describe('overrideNoReadDay', () => {
  const KEYS = ['OFW_READ_DAYS', 'OFW_NO_READ_DAYS', 'OFW_ALLOW_MARK_READ', 'OFW_CONFIRM_MARK_READ', 'OFW_FETCH_UNREAD_BODIES'] as const;
  const prev: Record<string, string | undefined> = {};
  let err: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    for (const k of KEYS) { prev[k] = process.env[k]; delete process.env[k]; }
    process.env.OFW_NO_READ_DAYS = 'sun mon tue wed thu fri sat';
    err = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    err.mockRestore();
  });

  const NOTE = 'Read on a no-read day via override.';
  const audits = () => err.mock.calls
    .map((c: unknown[]) => String(c[0]))
    .filter((l: string) => l.startsWith('[ofw-mcp] AUDIT '))
    .map((l: string) => JSON.parse(l.slice('[ofw-mcp] AUDIT '.length)));
  const unread = (id: number) => sampleMessageRow({
    id, folder: 'inbox', subject: `Subject ${id}`, body: null, fetchedBodyAt: null,
    recipients: [{ userId: 1, name: 'Me', viewedAt: null }], listData: { id, read: false },
  });
  const read = (id: number) => sampleMessageRow({ id, folder: 'inbox', subject: `Subject ${id}`, body: 'secret body' });
  const detail = (id: number) => ({ id, subject: `Subject ${id}`, body: 'live body', date: { dateTime: '2026-11-09T09:00:00' } });
  const emptySync = {
    synced: {}, newUnreadInbox: [], refreshed: [], notRefreshed: [], done: true, syncComplete: true, markedReadCount: 0, newMessages: [],
  };

  it('ofw_get_message on an already-read message needs no override: nothing is flagged or audited', async () => {
    upsertMessage(read(950));
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '950', overrideNoReadDay: true })).content[0].text);
    expect(parsed.body).toBe('secret body');
    expect(parsed.readOverride).toBeUndefined();
    expect(parsed.readingBlocked).toBeUndefined();
    expect(audits()).toEqual([]);
  });

  it('ofw_get_message fetches an unread body when nothing else stands in the way', async () => {
    upsertMessage(unread(951));
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockResolvedValue(detail(951));
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '951', overrideNoReadDay: true })).content[0].text);
    expect(parsed).toMatchObject({ body: 'live body', readOverride: true, readOverrideNote: NOTE });
    expect(audits()).toEqual([expect.objectContaining({ event: 'no_read_day_override', tool: 'ofw_get_message', messageIds: [951], timestamp: expect.any(String) })]);
  });

  it('ofw_get_message releases a cached unread body under the override and audits it', async () => {
    upsertMessage({ ...unread(964), body: 'cached unread body' });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '964', overrideNoReadDay: true })).content[0].text);
    expect(parsed).toMatchObject({ body: 'cached unread body', readOverride: true });
    expect(audits().map((a: { messageIds: number[] }) => a.messageIds)).toEqual([[964]]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('without the param a no-read day still withholds an unread message, and nothing is audited', async () => {
    upsertMessage(unread(952));
    setup(new OFWClient());
    for (const overrideNoReadDay of [undefined, false]) {
      const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '952', overrideNoReadDay })).content[0].text);
      expect(parsed).toMatchObject({ body: null, bodyWithheld: true });
      expect(parsed.readOverride).toBeUndefined();
    }
    expect(audits()).toEqual([]);
  });

  it('is a no-op on a reading day: no flag, no note, no audit', async () => {
    process.env.OFW_NO_READ_DAYS = '2000-01-01';
    upsertMessage(read(953));
    setup(new OFWClient());
    const got = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '953', overrideNoReadDay: true })).content[0].text);
    expect(got.body).toBe('secret body');
    expect(got.readOverride).toBeUndefined();
    expect(got.readOverrideNote).toBeUndefined();
    const listed = JSON.parse((await handlers.get('ofw_list_messages')!({ overrideNoReadDay: true })).content[0].text);
    expect(listed.readOverride).toBeUndefined();
    expect(audits()).toEqual([]);
  });

  it('OFW_ALLOW_MARK_READ=false still refuses an unread message, and no use is audited', async () => {
    process.env.OFW_ALLOW_MARK_READ = 'false';
    upsertMessage(unread(954));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '954', overrideNoReadDay: true, allowMarkRead: true });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: 'MARK_READ_BLOCKED' });
    expect(spy).not.toHaveBeenCalled();
    expect(audits()).toEqual([]);
  });

  it('allowMarkRead:false still refuses', async () => {
    upsertMessage(unread(955));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '955', overrideNoReadDay: true, allowMarkRead: false });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: 'MARK_READ_BLOCKED' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('OFW_CONFIRM_MARK_READ still asks first, naming the override; only the token opens it', async () => {
    process.env.OFW_CONFIRM_MARK_READ = 'true';
    upsertMessage(unread(956));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue(detail(956));
    setup(client);
    const handler = handlers.get('ofw_get_message')! as GatedHandler;
    const args = { messageId: '956', overrideNoReadDay: true };
    const { preview, confirmToken } = await callPreview(handler, args);
    expect(preview).toMatchObject({ messageId: 956, noReadDayOverride: true });
    expect(spy).not.toHaveBeenCalled();
    expect(audits()).toEqual([]);

    const done = JSON.parse((await handler({ ...args, confirmToken }, NO_ELICIT_CTX)).content[0].text);
    expect(done).toMatchObject({ body: 'live body', readOverride: true });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(audits()).toHaveLength(1);
  });

  it('a confirmToken minted for the override cannot be spent without it', async () => {
    process.env.OFW_CONFIRM_MARK_READ = 'true';
    upsertMessage(unread(957));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue(detail(957));
    setup(client);
    const handler = handlers.get('ofw_get_message')! as GatedHandler;
    const { confirmToken } = await callPreview(handler, { messageId: '957', overrideNoReadDay: true });
    process.env.OFW_NO_READ_DAYS = '2000-01-01';
    await handler({ messageId: '957', confirmToken }, NO_ELICIT_CTX);
    expect(spy).not.toHaveBeenCalled();
  });

  it('ofw_list_messages releases a cached unread body, searches it, flags before the data and audits only that', async () => {
    upsertMessage(read(958));
    upsertMessage({ ...unread(959), body: 'unread cached body' });
    setup(new OFWClient());
    const text = (await handlers.get('ofw_list_messages')!({ overrideNoReadDay: true })).content[0].text;
    const parsed = JSON.parse(text);
    expect(parsed).toMatchObject({ readOverride: true, readOverrideNote: NOTE });
    expect(parsed.readingBlocked).toBeUndefined();
    expect(text.indexOf('"readOverride"')).toBeLessThan(text.indexOf('"messages"'));
    expect(parsed.messages.find((m: { id: number }) => m.id === 958).body).toBe('secret body');
    expect(parsed.messages.find((m: { id: number }) => m.id === 959).body).toBe('unread cached body');
    // The read message needed no override, so only the unread one is audited.
    expect(audits()).toEqual([expect.objectContaining({ tool: 'ofw_list_messages', messageIds: [959] })]);
    const byBody = JSON.parse((await handlers.get('ofw_list_messages')!({ q: 'unread cached', overrideNoReadDay: true })).content[0].text);
    expect(byBody.messages.map((m: { id: number }) => m.id)).toEqual([959]);
    expect(byBody.bodySearchSkipped).toBeUndefined();
  });

  it('ofw_list_messages claims no override when it released nothing', async () => {
    upsertMessage(read(963));
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ overrideNoReadDay: true })).content[0].text);
    expect(parsed.readOverride).toBeUndefined();
    expect(audits()).toEqual([]);
  });

  it('ofw_list_messages view:"brief" returns no bodies, so it claims and audits nothing', async () => {
    upsertMessage(read(960));
    setup(new OFWClient());
    const text = (await handlers.get('ofw_list_messages')!({ view: 'brief', overrideNoReadDay: true })).content[0].text;
    expect(text).not.toContain('readOverride');
    expect(audits()).toEqual([]);
  });

  describe('ofw_sync_messages', () => {
    const overridden = { ...emptySync, readOverride: true, readOverrideNote: NOTE, readOverrideMessageIds: [5] };

    it('an override that opened nothing is neither reported nor audited', async () => {
      const spy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue(structuredClone(emptySync) as never);
      setup(new OFWClient());
      const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ overrideNoReadDay: true })).content[0].text);
      expect(parsed.readOverride).toBeUndefined();
      expect(audits()).toEqual([]);
      spy.mockRestore();
    });

    it('passes the override through, reports it and audits the fetched ids', async () => {
      const spy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue(overridden as never);
      setup(new OFWClient());
      const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ overrideNoReadDay: true })).content[0].text);
      expect(spy.mock.calls[0][1]).toMatchObject({ overrideNoReadDay: true, fetchUnreadBodies: false });
      expect(parsed).toMatchObject({ readOverride: true, readOverrideNote: NOTE });
      expect(audits()).toEqual([expect.objectContaining({ tool: 'ofw_sync_messages', messageIds: [5] })]);
      spy.mockRestore();
    });

    it('hands syncAll the handler\'s one decision, so a midnight rollover cannot apply the override to the env default', async () => {
      // A reading day when the handler decides: the flag must not reach syncAll,
      // which would otherwise honour it if the day turned no-read a moment later.
      process.env.OFW_NO_READ_DAYS = '2000-01-01';
      process.env.OFW_FETCH_UNREAD_BODIES = 'true';
      const spy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue(structuredClone(emptySync) as never);
      setup(new OFWClient());
      await handlers.get('ofw_sync_messages')!({ overrideNoReadDay: true });
      expect(spy.mock.calls[0][1]).toMatchObject({ overrideNoReadDay: false, fetchUnreadBodies: true });
      spy.mockRestore();
    });

    it('lifts the day ceiling on fetchUnreadBodies', async () => {
      const spy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue(overridden as never);
      setup(new OFWClient());
      const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ overrideNoReadDay: true, fetchUnreadBodies: true })).content[0].text);
      expect(spy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: true });
      expect(parsed.unreadBodies).toBeUndefined();
      spy.mockRestore();
    });

    it('OFW_FETCH_UNREAD_BODIES alone cannot mark anything read under the override', async () => {
      process.env.OFW_FETCH_UNREAD_BODIES = 'true';
      const spy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue(overridden as never);
      setup(new OFWClient());
      await handlers.get('ofw_sync_messages')!({ overrideNoReadDay: true });
      expect(spy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: false });
      spy.mockRestore();
    });

    it('OFW_ALLOW_MARK_READ=false stays a ceiling', async () => {
      process.env.OFW_ALLOW_MARK_READ = 'false';
      const spy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue(overridden as never);
      setup(new OFWClient());
      const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ overrideNoReadDay: true, fetchUnreadBodies: true })).content[0].text);
      expect(spy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: false });
      expect(parsed.unreadBodies).toMatchObject({ fetched: false, gate: 'OFW_ALLOW_MARK_READ' });
      spy.mockRestore();
    });

    it('OFW_CONFIRM_MARK_READ asks first, then opens and audits the approved set', async () => {
      process.env.OFW_CONFIRM_MARK_READ = 'true';
      upsertMessage(unread(961));
      // The sync itself opened nothing, so it claims no override; the tool
      // must still flag and audit what the confirmed open released.
      const spy = vi.spyOn(syncModule, 'syncAll').mockImplementation(async () => structuredClone(emptySync) as never);
      const client = new OFWClient();
      const req = vi.spyOn(client, 'request').mockResolvedValue(detail(961));
      setup(client);
      const handler = handlers.get('ofw_sync_messages')! as GatedHandler;
      const args = { overrideNoReadDay: true, fetchUnreadBodies: true };
      const { preview, confirmToken } = await callPreview(handler, args);
      expect(preview).toMatchObject({ noReadDayOverride: true });
      expect(spy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: false });
      expect(req).not.toHaveBeenCalled();

      const done = JSON.parse((await handler({ ...args, confirmToken }, NO_ELICIT_CTX)).content[0].text);
      expect(req).toHaveBeenCalledWith('GET', '/pub/v3/messages/961');
      expect(done).toMatchObject({ readOverride: true, readOverrideNote: NOTE, readOverrideMessageIds: [961] });
      expect(audits()).toEqual([expect.objectContaining({ tool: 'ofw_sync_messages', messageIds: [961] })]);
      spy.mockRestore();
    });

    it('confirmation still names the plain prompt when no override is in play', async () => {
      process.env.OFW_NO_READ_DAYS = '2000-01-01';
      process.env.OFW_CONFIRM_MARK_READ = 'true';
      upsertMessage(unread(962));
      const spy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue(structuredClone(emptySync) as never);
      setup(new OFWClient());
      const { preview } = await callPreview(handlers.get('ofw_sync_messages')! as GatedHandler, { fetchUnreadBodies: true });
      expect(preview.noReadDayOverride).toBeUndefined();
      spy.mockRestore();
    });
  });

  /** Each tool's description and input-parameter names, as a model sees them. */
  const registeredTools = (): Map<string, string> => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const seen = new Map<string, string>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown) => {
      const { description, inputSchema } = config as { description: string; inputSchema?: z.ZodObject };
      seen.set(name, `${description} ${Object.keys(inputSchema?.shape ?? {}).join(' ')}`);
      return undefined as never;
    });
    registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);
    return seen;
  };

  it('ofw_check_freshness and ofw_status do not take it: they return no bodies', () => {
    const registered = registeredTools();
    for (const tool of ['ofw_check_freshness', 'ofw_status']) {
      expect(registered.get(tool)).not.toContain('overrideNoReadDay');
    }
  });

  it('every overriding tool tells the model to use it only on the user\'s explicit ask', () => {
    const registered = registeredTools();
    for (const tool of ['ofw_get_message', 'ofw_list_messages', 'ofw_sync_messages']) {
      expect(registered.get(tool)).toMatch(/overrideNoReadDay/);
      expect(registered.get(tool)).toMatch(/explicitly asked/);
    }
  });
});

describe('draft follow-ups (#434)', () => {
  const OLD = 700;
  const NEW = 701;
  const seed = async () => {
    upsertDraft({ id: OLD, subject: 'S', body: 'B', recipients: [], replyToId: 500, modifiedAt: '2026-05-04T12:00:00Z', listData: {} });
    await cacheProvider().setMeta(`draft_reply_source:${OLD}`, 'cache');
  };
  const routed = (client: OFWClient) => vi.spyOn(client, 'request').mockImplementation(async (method: string, path: string) => {
    if (method === 'POST') return { entityId: NEW };
    if (method === 'DELETE') return {};
    if (path === `/pub/v3/messages/${OLD}`) {
      return { id: OLD, subject: 'S', body: 'B', recipients: [], replyToId: 500, inReplyTo: 500, showContext: true, date: { dateTime: '2026-05-04T12:00:00' }, folder: { id: 3, name: 'Drafts' } };
    }
    return { id: NEW, subject: 'S2', body: 'B2', recipients: [], replyToId: null, date: { dateTime: '2026-05-04T13:00:00' } };
  });
  const posted = (spy: ReturnType<typeof routed>) => JSON.stringify(spy.mock.calls.find((c) => c[0] === 'POST')![2]);
  const sourceOfOld = () => cacheProvider().getMeta(`draft_reply_source:${OLD}`);

  it('ofw_save_draft replyToId:null makes a reply draft top-level, with no thread warning', async () => {
    await seed();
    const client = new OFWClient();
    const spy = routed(client);
    setup(client);
    const text = (await handlers.get('ofw_save_draft')!({ subject: 'S2', body: 'B2', messageId: OLD, replyToId: null, force: true })).content[0].text;
    expect(posted(spy)).toContain('"replyToId":null');
    expect(text).not.toMatch(/did not thread/);
  });

  it('ofw_save_draft with replyToId omitted still keeps the draft\'s own thread', async () => {
    await seed();
    const client = new OFWClient();
    const spy = routed(client);
    setup(client);
    await handlers.get('ofw_save_draft')!({ subject: 'S2', body: 'B2', messageId: OLD, force: true });
    expect(posted(spy)).toContain('"replyToId":500');
  });

  it('replacing a draft clears the old id\'s reply-source record', async () => {
    await seed();
    const client = new OFWClient();
    routed(client);
    setup(client);
    await handlers.get('ofw_save_draft')!({ subject: 'S2', body: 'B2', messageId: OLD, force: true });
    expect(await sourceOfOld()).toBeNull();
  });

  it('deleting a draft clears its reply-source record', async () => {
    await seed();
    const client = new OFWClient();
    routed(client);
    setup(client);
    await handlers.get('ofw_delete_draft')!({ messageId: OLD, force: true });
    expect(await sourceOfOld()).toBeNull();
  });

  it('a confirmed send clears the draft\'s reply-source record', async () => {
    await seed();
    const client = new OFWClient();
    routed(client);
    setup(client);
    await callConfirmed(handlers.get('ofw_send_message')! as GatedHandler, { draftId: OLD, recipientIds: [1], force: true });
    expect(await sourceOfOld()).toBeNull();
  });
});

describe('no-read days (OFW_READ_DAYS / OFW_NO_READ_DAYS)', () => {
  const KEYS = ['OFW_READ_DAYS', 'OFW_NO_READ_DAYS'] as const;
  const prev: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of KEYS) { prev[k] = process.env[k]; delete process.env[k]; }
    // Every day is a no-read day, so these tests do not depend on the clock.
    process.env.OFW_NO_READ_DAYS = 'sun mon tue wed thu fri sat';
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  });

  const VIEWED = [{ userId: 1, name: 'Bob', viewedAt: '2026-05-05T09:00:00' }];
  // A message nobody has opened: OFW lists it unread and we never fetched it.
  // Given a cached body here only to prove a cached body is still withheld.
  const unreadInbox = (id: number, overrides: Partial<MessageRow> = {}) => sampleMessageRow({
    id, folder: 'inbox', subject: `Subject ${id}`, body: null, fetchedBodyAt: null,
    recipients: [{ userId: 1, name: 'Me', viewedAt: null }],
    listData: { id, read: false, preview: 'secret preview', body: 'secret', author: { name: 'Alice' } },
    ...overrides,
  });
  const readInbox = (id: number, overrides: Partial<MessageRow> = {}) => sampleMessageRow({
    id, folder: 'inbox', subject: `Subject ${id}`, body: 'read body',
    listData: { id, read: true, preview: 'read preview', author: { name: 'Alice' } }, ...overrides,
  });
  const sent = (id: number, overrides: Partial<MessageRow> = {}) => sampleMessageRow({
    id, folder: 'sent', subject: `Subject ${id}`, body: 'sent body', recipients: VIEWED, ...overrides,
  });
  const byId = (parsed: { messages: Array<{ id: number }> }, id: number) => parsed.messages.find((m) => m.id === id) as Record<string, unknown>;

  it('ofw_list_messages returns sent and already-read bodies and withholds only unread inbox ones', async () => {
    upsertMessage(sent(900));
    upsertMessage(readInbox(901));
    upsertMessage(unreadInbox(902, { body: 'secret unread body' }));
    upsertMessage(unreadInbox(908, { listData: null }));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    for (const view of ['compact', 'full']) {
      const text = (await handlers.get('ofw_list_messages')!({ view })).content[0].text;
      expect(text).not.toContain('secret');
      const parsed = JSON.parse(text);
      expect(byId(parsed, 900)).toMatchObject({ body: 'sent body' });
      expect(byId(parsed, 900).bodyWithheld).toBeUndefined();
      expect(byId(parsed, 901)).toMatchObject({ body: 'read body' });
      expect(byId(parsed, 902)).toMatchObject({ subject: 'Subject 902', read: false, body: null, bodyWithheld: true, withheldReason: 'UNREAD_ON_NO_READ_DAY' });
      expect(byId(parsed, 908)).toMatchObject({ body: null, bodyWithheld: true });
      expect(parsed.readingBlocked).toMatchObject({ error: 'READING_BLOCKED', withheld: 2, nextReadableDay: null });
      expect(parsed.readingBlocked.reason).toMatch(/unread inbox/i);
      // Announced before the data, like the paging state.
      expect(text.indexOf('"readingBlocked"')).toBeLessThan(text.indexOf('"messages"'));
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('ofw_list_messages reports no readingBlocked when nothing was withheld', async () => {
    upsertMessage(sent(910));
    upsertMessage(readInbox(911));
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({})).content[0].text);
    expect(parsed.readingBlocked).toBeUndefined();
    expect(parsed.messages.every((m: { body: string | null }) => m.body !== null)).toBe(true);
  });

  it('q searches the body of a sent message (folderId:"sent", the reported miss)', async () => {
    upsertMessage(sent(903, { subject: 'Thanksgiving', body: 'I spoke with the counselor today.' }));
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ folderId: 'sent', q: 'counselor' })).content[0].text);
    expect(parsed.messages.map((m: { id: number }) => m.id)).toEqual([903]);
    expect(parsed.messages[0].body).toBe('I spoke with the counselor today.');
    expect(parsed.bodySearchSkipped).toBeUndefined();
    expect(parsed.readingBlocked).toBeUndefined();
  });

  it('q searches the body of an already-read inbox message', async () => {
    upsertMessage(readInbox(904, { subject: 'Weekend', body: 'see the counselor at 3' }));
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ q: 'counselor' })).content[0].text);
    expect(parsed.messages.map((m: { id: number }) => m.id)).toEqual([904]);
    expect(parsed.messages[0].body).toBe('see the counselor at 3');
  });

  it('q matches an unread inbox message by subject only, and counts the bodies it skipped', async () => {
    upsertMessage(unreadInbox(905, { subject: 'Pickup time', body: 'the plan changed', listData: { id: 905, read: false } }));
    upsertMessage(readInbox(906, { subject: 'Other', body: 'plan B' }));
    setup(new OFWClient());

    const byBody = JSON.parse((await handlers.get('ofw_list_messages')!({ q: 'plan' })).content[0].text);
    expect(byBody.messages.map((m: { id: number }) => m.id)).toEqual([906]);
    expect(byBody.bodySearchSkipped).toBe(1);
    expect(byBody.bodySearchSkippedNote).toMatch(/unread inbox/i);
    expect(byBody.readingBlocked).toMatchObject({ error: 'READING_BLOCKED', withheld: 0 });

    const bySubject = JSON.parse((await handlers.get('ofw_list_messages')!({ q: 'pickup' })).content[0].text);
    expect(bySubject.messages.map((m: { id: number }) => m.id)).toEqual([905]);
    expect(bySubject.messages[0]).toMatchObject({ body: null, bodyWithheld: true, withheldReason: 'UNREAD_ON_NO_READ_DAY' });

    upsertMessage(unreadInbox(909, { subject: 'Another', listData: { id: 909, read: false } }));
    const two = JSON.parse((await handlers.get('ofw_list_messages')!({ q: 'plan' })).content[0].text);
    expect(two.bodySearchSkipped).toBe(2);
    expect(two.bodySearchSkippedNote).toMatch(/2 unread inbox messages were matched/);
  });

  it('ofw_list_messages is untouched on a reading day', async () => {
    process.env.OFW_NO_READ_DAYS = '2000-01-01';
    upsertMessage(unreadInbox(907, { body: 'secret body' }));
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ q: 'secret' })).content[0].text);
    expect(parsed.readingBlocked).toBeUndefined();
    expect(parsed.bodySearchSkipped).toBeUndefined();
    expect(parsed.messages[0].body).toBe('secret body');
  });

  it('ofw_get_message returns a sent message body', async () => {
    upsertMessage(sent(920));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '920' })).content[0].text);
    expect(parsed).toMatchObject({ id: 920, body: 'sent body' });
    expect(parsed.bodyWithheld).toBeUndefined();
    expect(parsed.readingBlocked).toBeUndefined();
    expect(parsed.readOverride).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('ofw_get_message returns an already-read inbox message body', async () => {
    upsertMessage(readInbox(921));
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '921' })).content[0].text);
    expect(parsed).toMatchObject({ id: 921, body: 'read body', read: true });
    expect(parsed.readingBlocked).toBeUndefined();
  });

  it('ofw_get_message fetches an already-read inbox message with no cached body, since that cannot stamp it', async () => {
    upsertMessage(readInbox(922, { body: null, fetchedBodyAt: null }));
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({ id: 922, subject: 'Subject 922', body: 'live body', date: { dateTime: '2026-05-04T12:00:00' } });
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '922' })).content[0].text);
    expect(parsed.body).toBe('live body');
    expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/922');
  });

  it('ofw_get_message withholds an unread inbox message and never contacts OFW', async () => {
    upsertMessage(unreadInbox(923, { body: 'secret cached body' }));
    upsertAttachmentForMessage({ fileId: 77, fileName: 'a.pdf', label: 'a', mimeType: 'application/pdf', sizeBytes: 1, metadata: {}, messageId: 923 });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);

    const text = (await handlers.get('ofw_get_message')!({ messageId: '923', allowMarkRead: true, view: 'full' })).content[0].text;
    expect(text).not.toContain('secret');
    const parsed = JSON.parse(text);
    expect(parsed).toMatchObject({ id: 923, subject: 'Subject 923', body: null, bodyWithheld: true, withheldReason: 'UNREAD_ON_NO_READ_DAY', read: false });
    expect(parsed.readingBlocked).toMatchObject({ error: 'READING_BLOCKED', nextReadableDay: null });
    expect(parsed.attachments.map((a: { fileId: number }) => a.fileId)).toEqual([77]);
    // The whole point: an unread message stays unread.
    expect(spy).not.toHaveBeenCalled();
  });

  it('ofw_get_message refuses an uncached id rather than fetching it', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    setup(client);
    const result = await handlers.get('ofw_get_message')!({ messageId: '924' });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ error: 'READING_BLOCKED', messageId: 924 });
    expect(spy).not.toHaveBeenCalled();
  });

  it('ofw_get_message still returns drafts — they are the account holder\'s own words', async () => {
    upsertDraft({ id: 925, subject: 'D', body: 'my draft', recipients: [], replyToId: null, modifiedAt: '2026-05-04T12:00:00Z', listData: {} });
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '925' })).content[0].text);
    expect(parsed.body).toBe('my draft');
  });

  it('ofw_download_attachment refuses an unread message\'s attachment and unplaceable files without a request', async () => {
    upsertMessage(unreadInbox(930));
    upsertAttachmentForMessage({ fileId: 78, fileName: 'schedule.xlsx', label: 's', mimeType: 'text/plain', sizeBytes: 1, metadata: {}, messageId: 930 });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request');
    const bin = vi.spyOn(client, 'requestBinary');
    setup(client);

    const linked = await handlers.get('ofw_download_attachment')!({ fileId: 78, inline: true });
    expect(linked.isError).toBe(true);
    expect(JSON.parse(linked.content[0].text)).toMatchObject({ error: 'READING_BLOCKED', fileId: 78, fileName: 'schedule.xlsx' });

    const unknown = await handlers.get('ofw_download_attachment')!({ fileId: 79, inline: true });
    expect(unknown.isError).toBe(true);
    expect(JSON.parse(unknown.content[0].text).fileName).toBeUndefined();

    // Linked to a message id this cache does not hold: it cannot be placed.
    upsertAttachmentForMessage({ fileId: 81, fileName: 'x.txt', label: 'x', mimeType: 'text/plain', sizeBytes: 1, metadata: {}, messageId: 939 });
    expect((await handlers.get('ofw_download_attachment')!({ fileId: 81, inline: true })).isError).toBe(true);

    expect(spy).not.toHaveBeenCalled();
    expect(bin).not.toHaveBeenCalled();
  });

  it('ofw_download_attachment serves files on sent, already-read and draft messages', async () => {
    upsertMessage(sent(931));
    upsertMessage(readInbox(932));
    upsertDraft({ id: 933, subject: 'D', body: 'b', recipients: [], replyToId: null, modifiedAt: '2026-05-04T12:00:00Z', listData: {} });
    upsertAttachmentForMessage({ fileId: 82, fileName: 'sent.txt', label: 's', mimeType: 'text/plain', sizeBytes: 2, metadata: {}, messageId: 931 });
    upsertAttachmentForMessage({ fileId: 83, fileName: 'read.txt', label: 'r', mimeType: 'text/plain', sizeBytes: 2, metadata: {}, messageId: 932 });
    upsertAttachmentForMessage({ fileId: 80, fileName: 'mine.txt', label: 'm', mimeType: 'text/plain', sizeBytes: 2, metadata: {}, messageId: 933 });
    const client = new OFWClient();
    vi.spyOn(client, 'requestBinary').mockResolvedValue({ body: Buffer.from('hi'), contentType: 'text/plain', suggestedFileName: 'f.txt' } as never);
    setup(client);
    for (const fileId of [82, 83, 80]) {
      const result = await handlers.get('ofw_download_attachment')!({ fileId, inline: true });
      expect(result.isError).toBeFalsy();
    }
  });

  it('ofw_sync_messages reports that a no-read day refused fetchUnreadBodies', async () => {
    const client = new OFWClient();
    vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
      synced: {}, newUnreadInbox: [], refreshed: [], notRefreshed: [], done: true, syncComplete: true,
    } as never);
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true })).content[0].text);
    expect(parsed.unreadBodies).toMatchObject({ requested: true, fetched: false, gate: 'OFW_READ_DAYS' });
    expect(parsed.unreadBodies.readingBlocked).toBeDefined();
  });

  it('caps sync, ofw_check_freshness and ofw_status: nothing may be marked read', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockResolvedValue({ systemFolders: [] });
    const syncSpy = vi.spyOn(syncModule, 'syncAll').mockResolvedValue({
      synced: {}, refreshed: [], notRefreshed: [], syncComplete: true, unreadWithoutBodies: [],
    } as never);
    setup(client);

    await handlers.get('ofw_sync_messages')!({ fetchUnreadBodies: true });
    expect(syncSpy.mock.calls[0][1]).toMatchObject({ fetchUnreadBodies: false });

    const fresh = JSON.parse((await handlers.get('ofw_check_freshness')!({ messageIds: [909], allowMarkRead: true })).content[0].text);
    expect(fresh.items[0]).toMatchObject({ id: 909, skipped: true, reason: 'WOULD_MARK_READ' });

    const status = JSON.parse((await handlers.get('ofw_status')!({ ids: [909], allowMarkRead: true })).content[0].text);
    expect(JSON.stringify(status)).toContain('WOULD_MARK_READ');
    expect(spy).not.toHaveBeenCalled();
  });

  it('every gated tool\'s description says a no-read day protects only unread inbox messages', () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    const seen = new Map<string, string>();
    vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown) => {
      seen.set(name, (config as { description: string }).description);
      return undefined as never;
    });
    registerMessageTools(server, new OFWClient(), cacheProvider, attachmentIO);
    for (const tool of ['ofw_list_messages', 'ofw_get_message', 'ofw_sync_messages', 'ofw_download_attachment']) {
      expect(seen.get(tool)).toMatch(/no-read day[^.]*only[^.]*unread inbox/i);
    }
  });
});

// ── One revision, one reply target, on every path ────────────────────────
//
// Live evidence (draft 575372481, 2026-11-08): the save echo reported
// `inReplyTo: 574607114` and revision r1:02f3…, while ofw_list_drafts reported
// the SAME unedited draft as `replyToId: null` with r1:dc34…. The drafts LIST
// payload carries no replyToId/inReplyTo/showContext key at all, and the sync
// built the cached row from it. These pin that every path now agrees. The
// payloads below mirror the live shapes (ids are synthetic).
describe('draft revision and reply target agree across save, list, get and check_freshness', () => {
  const REPLY_TO = 9100;
  const DRAFT = 9200;
  const subject = 'Re: Responses Required';
  const body = 'Alison,\n\n2. Not yet.\n\nThanks,\nChris';
  const folders = { systemFolders: [
    { id: '1', folderType: 'INBOX' }, { id: '2', folderType: 'SENT_MESSAGES' }, { id: '3', folderType: 'DRAFTS' },
  ] };
  // The DETAIL echoes the linkage (live: replyToId null, inReplyTo set).
  const detail = (extra: Record<string, unknown> = {}) => ({
    id: DRAFT, subject, body, recipients: [], replyToId: null, inReplyTo: REPLY_TO, showContext: true,
    date: { dateTime: '2026-11-08T20:27:12' }, folder: { id: '3', name: 'Drafts' }, ...extra,
  });
  // The LIST item carries no linkage key at all (live shape).
  const listItem = { id: DRAFT, subject, date: { dateTime: '2026-11-08T20:27:12' }, recipients: [], folder: 13471259, draft: true, files: 0 };
  const parse = (r: { content: Array<{ text: string }> }): Record<string, any> => {
    const text = r.content[0]!.text;
    return JSON.parse(text.slice(text.indexOf('{')));
  };

  it('save, then list, then get, then check_freshness all report the same revision and replyToId for an unchanged draft', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: DRAFT })        // save POST
      .mockResolvedValueOnce(detail())                    // save detail
      .mockResolvedValueOnce(folders)                     // list → sync: folder resolve
      .mockResolvedValueOnce({ data: [listItem] })        // drafts list page (no linkage)
      .mockResolvedValueOnce(detail())                    // draft detail
      .mockResolvedValueOnce(detail());                   // check_freshness probe
    setup(client);

    const saved = parse(await handlers.get('ofw_save_draft')!({ subject, body, replyToId: REPLY_TO }));
    const listed = parse(await handlers.get('ofw_list_drafts')!({}));
    const got = parse(await handlers.get('ofw_get_message')!({ messageId: String(DRAFT) }));
    const checked = parse(await handlers.get('ofw_check_freshness')!({ messageIds: [DRAFT] }));

    expect(listed.autoVerified).toBe(true);
    const draft = listed.drafts[0];
    expect(draft.revision).toBe(saved.revision);
    expect(got.revision).toBe(saved.revision);
    expect(checked.items[0].cacheRevision).toBe(saved.revision);
    expect(checked.items[0].serverRevision).toBe(saved.revision);
    expect(checked.items[0].inSync).toBe(true);

    for (const r of [saved, draft, got]) {
      expect(r.replyToId).toBe(REPLY_TO);
      expect(r.replyToSource).toBe('server');
    }
  });

  it('a list AND detail that both omit the linkage still report the replyToId, marked as from the cache', async () => {
    const silent = { id: DRAFT, subject, body, recipients: [], date: { dateTime: '2026-11-08T20:27:12' } };
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: DRAFT })
      .mockResolvedValueOnce(silent)                      // save detail: no echo at all
      .mockResolvedValueOnce(folders)
      .mockResolvedValueOnce({ data: [listItem] })
      .mockResolvedValueOnce(silent);                     // sync detail: no echo either
    setup(client);

    const saved = parse(await handlers.get('ofw_save_draft')!({ subject, body, replyToId: REPLY_TO }));
    const listed = parse(await handlers.get('ofw_list_drafts')!({}));

    expect(saved.replyToId).toBe(REPLY_TO);
    expect(saved.replyToSource).toBe('cache');
    expect(listed.drafts[0].replyToId).toBe(REPLY_TO);
    expect(listed.drafts[0].replyToSource).toBe('cache');
    expect(listed.drafts[0].revision).toBe(saved.revision);
  });

  it('a POSITIVELY unthreaded detail is not overridden by the cache', async () => {
    upsertDraft({ id: DRAFT, subject, body, recipients: [], replyToId: REPLY_TO, modifiedAt: '2026-11-08T20:27:12', listData: {} });
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce(folders)
      .mockResolvedValueOnce({ data: [listItem] })
      .mockResolvedValueOnce(detail({ inReplyTo: null, showContext: false }));
    setup(client);

    const draft = parse(await handlers.get('ofw_list_drafts')!({})).drafts[0];
    expect(draft.replyToId).toBeNull();
    expect(draft.replyToSource).toBeUndefined();
  });

  it('send by draftId threads to the reply target even though the drafts list shows no linkage', async () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(folders)                     // ofw_list_drafts → sync
      .mockResolvedValueOnce({ data: [listItem] })
      .mockResolvedValueOnce(detail())
      .mockResolvedValueOnce(detail())                    // send guard (preview)
      .mockResolvedValueOnce(detail())                    // send guard (confirmed)
      .mockResolvedValueOnce({ entityId: 9300 })          // send POST
      .mockResolvedValueOnce({                            // sent detail
        id: 9300, subject, body, inReplyTo: REPLY_TO, showContext: true,
        date: { dateTime: '2026-11-09T08:00:00' }, from: { name: 'Me' }, recipients: [],
      })
      .mockResolvedValueOnce({});                         // DELETE the draft
    setup(client);

    const listed = parse(await handlers.get('ofw_list_drafts')!({}));
    const sent = parse(await callConfirmed(handlers.get('ofw_send_message')!, {
      draftId: DRAFT, recipientIds: [7], expectedRevision: listed.drafts[0].revision,
    }));

    const post = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((post![2] as { replyToId: number | null }).replyToId).toBe(REPLY_TO);
    expect(sent.threaded).toBe(true);
    expect(sent.replyToId).toBe(REPLY_TO);
  });

  it('replacing a draft without replyToId keeps the server draft\'s reply target', async () => {
    upsertDraft({ id: DRAFT, subject, body, recipients: [], replyToId: REPLY_TO, modifiedAt: '2026-11-08T20:27:12', listData: {} });
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request')
      .mockResolvedValueOnce(detail())                    // guard read
      .mockResolvedValueOnce({ entityId: 9201 })          // replace POST
      .mockResolvedValueOnce(detail({ id: 9201, body: `${body} edited` }))
      .mockResolvedValueOnce({});                         // DELETE old
    setup(client);

    const saved = parse(await handlers.get('ofw_save_draft')!({ subject, body: `${body} edited`, messageId: DRAFT }));

    const post = spy.mock.calls.find((c) => c[0] === 'POST');
    expect((post![2] as { replyToId: number | null }).replyToId).toBe(REPLY_TO);
    expect(saved.replyToId).toBe(REPLY_TO);
  });

  it('save and send default to compact: no listData and no body echo, just its length and hash', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: DRAFT })
      .mockResolvedValueOnce(detail())
      .mockResolvedValueOnce({ entityId: 9300 })
      .mockResolvedValueOnce({
        id: 9300, subject, body, inReplyTo: REPLY_TO, showContext: true,
        date: { dateTime: '2026-11-09T08:00:00' }, from: { name: 'Me' }, recipients: [],
      });
    setup(client);

    const saved = parse(await handlers.get('ofw_save_draft')!({ subject, body, replyToId: REPLY_TO }));
    const sent = parse(await callConfirmed(handlers.get('ofw_send_message')!, { subject, body, recipientIds: [7] }));

    const digest = { bodyLength: body.length, bodySha256: createHash('sha256').update(body).digest('hex').slice(0, 16) };
    for (const r of [saved, sent]) {
      expect(r).not.toHaveProperty('listData');
      expect(r).not.toHaveProperty('body');
      expect(r).toMatchObject(digest);
    }
    expect(saved).toMatchObject({ id: DRAFT, replyToId: REPLY_TO, recipients: [] });
    expect(saved.draftKey).toMatch(/^dk_/);
    expect(saved.revision).toMatch(/^r1:/);
    expect(sent).not.toHaveProperty('fromUser');
    expect(sent).toMatchObject({ sentMessageId: 9300, id: 9300, threaded: true });
  });

  it('view:"full" on a save keeps the listData echo and the body', async () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request')
      .mockResolvedValueOnce({ entityId: DRAFT })
      .mockResolvedValueOnce(detail());
    setup(client);

    const saved = parse(await handlers.get('ofw_save_draft')!({ subject, body, replyToId: REPLY_TO, view: 'full' }));
    expect(saved.body).toBe(body);
    expect(saved.listData).toBeDefined();
    expect(saved).not.toHaveProperty('bodySha256');
  });
});

// Messages in folders the cache does not hold (issue #453 follow-up): a live
// folder listing leaves a sighting that ofw_get_message's gates can judge.
describe('ofw_get_message for messages seen in a live folder listing', () => {
  const KEYS = ['OFW_READ_DAYS', 'OFW_NO_READ_DAYS', 'OFW_ALLOW_MARK_READ', 'OFW_CONFIRM_MARK_READ'] as const;
  const prev: Record<string, string | undefined> = {};
  let err: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    for (const k of KEYS) { prev[k] = process.env[k]; delete process.env[k]; }
    err = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    err.mockRestore();
  });

  const FOLDERS = { systemFolders: [{ id: 101, name: 'Inbox', folderType: 'INBOX' }], userFolders: [{ id: 201, name: 'School' }] };
  const listItem = (id: number, read: boolean) => ({
    id, subject: `Subject ${id}`, date: { dateTime: '2026-11-02T18:30:00' }, author: { name: 'Parent A' },
    showNeverViewed: false, read, recipients: [],
  });
  const detail = (id: number, folder: Record<string, unknown> | undefined = { id: 201, name: 'School' }) => ({
    id, subject: `Subject ${id}`, body: 'live body', date: { dateTime: '2026-11-02T18:30:00' },
    from: { name: 'Parent A' }, recipients: [{ user: { userId: 2000001, name: 'Me' }, viewed: { dateTime: '2026-11-19T10:00:00' } }],
    ...(folder ? { folder } : {}),
  });

  /** List the School folder once (one folder lookup + one page), which records the sightings. */
  async function listSchool(...items: unknown[]): Promise<void> {
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce(FOLDERS).mockResolvedValueOnce({ data: items });
    setup(c);
    await handlers.get('ofw_list_messages')!({ folderId: 'School' });
  }

  function mapFolders(): void {
    setMeta('inbox_folder_id', '101');
    setMeta('sent_folder_id', '104');
    setMeta('drafts_folder_id', '103');
  }

  it('the live listing records a sighting per message', async () => {
    await listSchool(listItem(6001, false));
    expect(JSON.parse(cache.core.getMeta('folder_sighting:6001')!)).toMatchObject({
      folderId: '201', folderName: 'School', subject: 'Subject 6001', from: 'Parent A', read: false,
    });
  });

  it('OFW_ALLOW_MARK_READ=false opens a message the listing saw as READ', async () => {
    mapFolders();
    await listSchool(listItem(6002, true));
    process.env.OFW_ALLOW_MARK_READ = 'false';
    const c = new OFWClient();
    const spy = vi.spyOn(c, 'request').mockResolvedValueOnce(detail(6002));
    setup(c);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6002' })).content[0].text);
    expect(spy).toHaveBeenCalledWith('GET', '/pub/v3/messages/6002');
    expect(parsed.body).toBe('live body');
    expect(parsed).toMatchObject({ folder: 'other', folderId: '201', folderName: 'School' });
    // No read verdict at all — omitted like a draft's, never a new null type.
    expect(parsed).not.toHaveProperty('read');
    // Not cached as an inbox message: it is not in the inbox.
    expect(getMessage(6002)).toBeNull();
    expect(parsed.freshness.source).toBe('live');
  });

  it('OFW_ALLOW_MARK_READ=false refuses one the listing saw as UNREAD, naming it, without a request', async () => {
    await listSchool(listItem(6003, false));
    process.env.OFW_ALLOW_MARK_READ = 'false';
    const c = new OFWClient();
    const spy = vi.spyOn(c, 'request');
    setup(c);
    const result = await handlers.get('ofw_get_message')!({ messageId: '6003' });
    const parsed = JSON.parse(result.content[0].text);
    expect(result.isError).toBe(true);
    expect(parsed).toMatchObject({ error: 'MARK_READ_BLOCKED', messageId: 6003, subject: 'Subject 6003' });
    expect(parsed.reason).toMatch(/unread message in the "School" folder/);
    expect(spy).not.toHaveBeenCalled();
  });

  it('OFW_CONFIRM_MARK_READ previews an unread sighted message instead of refusing it', async () => {
    await listSchool(listItem(6004, false));
    process.env.OFW_CONFIRM_MARK_READ = 'true';
    const c = new OFWClient();
    const spy = vi.spyOn(c, 'request');
    setup(c);
    const preview = await callPreview(handlers.get('ofw_get_message')!, { messageId: '6004' });
    expect(preview.preview).toMatchObject({ messageId: 6004, subject: 'Subject 6004', from: 'Parent A', sentAt: '2026-11-02T18:30:00-05:00' });
    expect(spy).not.toHaveBeenCalled();
  });

  it('a no-read day withholds an unread sighted message by name, and serves a read one', async () => {
    mapFolders();
    await listSchool(listItem(6005, false), listItem(6006, true));
    process.env.OFW_NO_READ_DAYS = 'sun mon tue wed thu fri sat';
    const c = new OFWClient();
    const spy = vi.spyOn(c, 'request').mockResolvedValueOnce(detail(6006));
    setup(c);
    const blocked = await handlers.get('ofw_get_message')!({ messageId: '6005' });
    const parsed = JSON.parse(blocked.content[0].text);
    expect(blocked.isError).toBe(true);
    expect(parsed).toMatchObject({ error: 'READING_BLOCKED', messageId: 6005, subject: 'Subject 6005', folderName: 'School' });
    expect(spy).not.toHaveBeenCalled();
    const served = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6006' })).content[0].text);
    expect(served.body).toBe('live body');
  });

  it('a no-read refusal names an unnamed folder by its id', async () => {
    setMeta('folder_sighting:6011', JSON.stringify({ folderId: '777', folderName: null, subject: 'S', read: false }));
    process.env.OFW_NO_READ_DAYS = 'sun mon tue wed thu fri sat';
    setup(new OFWClient());
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6011' })).content[0].text);
    expect(parsed.hint).toMatch(/"777" folder/);
  });

  it('the uncached-id refusals point at listing the folder, not only at a sync', async () => {
    process.env.OFW_ALLOW_MARK_READ = 'false';
    setup(new OFWClient());
    let parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6100' })).content[0].text);
    expect(parsed.hint).toMatch(/ofw_list_messages\(folderId/);
    delete process.env.OFW_ALLOW_MARK_READ;
    process.env.OFW_CONFIRM_MARK_READ = 'true';
    parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6100' }, NO_ELICIT_CTX)).content[0].text);
    expect(parsed.hint).toMatch(/ofw_list_messages\(folderId/);
    delete process.env.OFW_CONFIRM_MARK_READ;
    process.env.OFW_NO_READ_DAYS = 'sun mon tue wed thu fri sat';
    parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6100' })).content[0].text);
    expect(parsed.hint).toMatch(/ofw_list_messages\(folderId/);
  });

  it('never caches a live-fetched message from another folder as inbox, sighted or not', async () => {
    mapFolders();
    const c = new OFWClient();
    vi.spyOn(c, 'request')
      .mockResolvedValueOnce(detail(6007, { id: 105, name: 'Archived' }))
      .mockResolvedValueOnce(detail(6008, { id: 105 }));
    setup(c);
    const a = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6007' })).content[0].text);
    expect(a).toMatchObject({ folder: 'other', folderId: '105', folderName: 'Archived' });
    expect(a).not.toHaveProperty('read');
    expect(a.otherFolderNote).toMatch(/not cached/);
    const b = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6008', view: 'full' })).content[0].text);
    expect(b).toMatchObject({ folder: 'other', folderId: '105', folderName: null });
    expect(b).not.toHaveProperty('read');
    expect(b.listData).toBeDefined();
    expect(getMessage(6007)).toBeNull();
    expect(getMessage(6008)).toBeNull();
  });

  it('falls back to the sighting for the folder name when the detail gives none', async () => {
    mapFolders();
    await listSchool(listItem(6009, true));
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce(detail(6009, { id: 201 }));
    setup(c);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6009' })).content[0].text);
    expect(parsed.folderName).toBe('School');
  });

  it('keeps the inbox/sent labelling when the folder map is incomplete', async () => {
    setMeta('sent_folder_id', '104');
    const c = new OFWClient();
    vi.spyOn(c, 'request').mockResolvedValueOnce(detail(6010, { id: 105, name: 'Archived' }));
    setup(c);
    const parsed = JSON.parse((await handlers.get('ofw_get_message')!({ messageId: '6010' })).content[0].text);
    expect(parsed.folder).toBe('inbox');
    expect(getMessage(6010)?.folder).toBe('inbox');
  });
});

describe('ofw_list_messages unread filter (#477)', () => {
  const seed = (): void => {
    // Unread inbox: never opened, list says unread, no recorded view.
    upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox', subject: 'Old unread', sentAt: '2025-01-02T09:00:00', body: null, fetchedBodyAt: null, recipients: [], listData: { read: false, preview: 'secret preview' } }));
    upsertMessage(sampleMessageRow({ id: 2, folder: 'inbox', subject: 'New unread', sentAt: '2026-12-10T16:28:00', body: null, fetchedBodyAt: null, recipients: [], listData: { read: false } }));
    // Read inbox: opened here; read on the web (list flag); viewed (recipient time).
    upsertMessage(sampleMessageRow({ id: 3, folder: 'inbox', subject: 'Opened', sentAt: '2026-12-01T09:00:00', body: 'b', fetchedBodyAt: '2026-12-01T10:00:00Z' }));
    upsertMessage(sampleMessageRow({ id: 4, folder: 'inbox', subject: 'Read on web', sentAt: '2026-12-02T09:00:00', body: null, fetchedBodyAt: null, listData: { read: true } }));
    upsertMessage(sampleMessageRow({ id: 5, folder: 'inbox', subject: 'Viewed', sentAt: '2026-12-03T09:00:00', body: null, fetchedBodyAt: null, recipients: [{ userId: 1, name: 'Me', viewedAt: '2026-12-03T10:00:00' }], listData: { read: false } }));
    // Sent: never part of either result.
    upsertMessage(sampleMessageRow({ id: 6, folder: 'sent', subject: 'Mine', sentAt: '2026-12-04T09:00:00', body: 'b', recipients: [{ userId: 9, name: 'B', viewedAt: null }] }));
  };
  const call = async (args: Record<string, unknown>) => {
    const client = makeClient({});
    setup(client);
    const result = await handlers.get('ofw_list_messages')!(args);
    return { client, result, parsed: JSON.parse(result.content[0].text) };
  };

  it('unread:true returns every unread inbox message regardless of age, with an honest total — no request', async () => {
    seed();
    markFresh('inbox');
    const { client, parsed } = await call({ unread: true });
    expect(client.request).not.toHaveBeenCalled();
    expect(parsed.messages.map((m: { id: number }) => m.id)).toEqual([2, 1]);
    expect(parsed.messages.every((m: { read: boolean; folder: string }) => m.read === false && m.folder === 'inbox')).toBe(true);
    expect(parsed.total).toBe(2);
    expect(parsed.returned).toBe(2);
    expect(parsed.complete).toBe(true);
    // Nothing was opened or marked read.
    expect(getMessage(1)!.fetchedBodyAt).toBeNull();
    expect(getMessage(2)!.body).toBeNull();
  });

  it('unread:false returns the read inbox messages only', async () => {
    seed();
    markFresh('inbox');
    const { parsed } = await call({ unread: false });
    expect(parsed.messages.map((m: { id: number }) => m.id)).toEqual([5, 4, 3]);
    expect(parsed.total).toBe(3);
  });

  it('pages the FILTERED set: total and nextPage count unread rows only', async () => {
    seed();
    markFresh('inbox');
    const { parsed } = await call({ unread: true, size: 1 });
    expect(parsed.total).toBe(2);
    expect(parsed.hasMore).toBe(true);
    expect(parsed.nextPage).toBe(2);
    expect(parsed.messages.map((m: { id: number }) => m.id)).toEqual([2]);
  });

  it('combines with since/until/q', async () => {
    seed();
    markFresh('inbox');
    const { parsed } = await call({ unread: true, since: '2026-01-01' });
    expect(parsed.messages.map((m: { id: number }) => m.id)).toEqual([2]);
    const byQ = (await call({ unread: true, q: 'Old' })).parsed;
    expect(byQ.messages.map((m: { id: number }) => m.id)).toEqual([1]);
  });

  it('an empty unread result from a non-fresh cache refuses as UNVERIFIED_EMPTY', async () => {
    upsertMessage(sampleMessageRow({ id: 3, folder: 'inbox', body: 'b', fetchedBodyAt: '2026-12-01T10:00:00Z' }));
    const { result, parsed } = await call({ unread: true });
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('UNVERIFIED_EMPTY');
    expect(parsed.filters.unread).toBe(true);
  });

  it('an empty unread result from a fresh cache is a verified "none"', async () => {
    upsertMessage(sampleMessageRow({ id: 3, folder: 'inbox', body: 'b', fetchedBodyAt: '2026-12-01T10:00:00Z' }));
    markFresh('inbox');
    const { parsed } = await call({ unread: true });
    expect(parsed.total).toBe(0);
    expect(parsed.messages).toEqual([]);
    expect(parsed.complete).toBe(true);
  });

  it('is refused with folderId "sent" — it is an inbox read state', async () => {
    seed();
    const { client, result, parsed } = await call({ unread: true, folderId: 'sent' });
    expect(result.isError).toBe(true);
    expect(parsed.result).toBe('INVALID_FILTER');
    expect(parsed).not.toHaveProperty('messages');
    expect(client.request).not.toHaveBeenCalled();
  });

  it('on a no-read day the unread rows still come back with the body withheld', async () => {
    vi.stubEnv('OFW_NO_READ_DAYS', 'mon,tue,wed,thu,fri,sat,sun');
    try {
      seed();
      markFresh('inbox');
      const { result, parsed } = await call({ unread: true, view: 'full' });
      expect(parsed.messages.map((m: { id: number; body: unknown; bodyWithheld: boolean }) => [m.id, m.body, m.bodyWithheld])).toEqual([[2, null, true], [1, null, true]]);
      expect(result.content[0].text).not.toContain('secret preview');
      // unread:false holds no unread rows, so q skipped no unread bodies.
      const readOnly = (await call({ unread: false, q: 'e' })).parsed;
      expect(readOnly).not.toHaveProperty('bodySearchSkipped');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('side-effect-free unreadInboxCount (#478)', () => {
  const folders = {
    systemFolders: [
      { id: '1', folderType: 'INBOX' },
      { id: '2', folderType: 'SENT_MESSAGES' },
      { id: '3', folderType: 'DRAFTS' },
    ],
  };
  const seedUnread = (): void => {
    upsertMessage(sampleMessageRow({ id: 41, folder: 'inbox', subject: 'U1', body: null, fetchedBodyAt: null, recipients: [], listData: { read: false } }));
    upsertMessage(sampleMessageRow({ id: 42, folder: 'inbox', subject: 'U2', body: null, fetchedBodyAt: null, recipients: [], listData: { read: false } }));
    upsertMessage(sampleMessageRow({ id: 43, folder: 'inbox', subject: 'R', body: 'b', fetchedBodyAt: '2026-12-01T10:00:00Z' }));
  };
  // A mock OFW that only ever answers list/folder calls; it records every path.
  const listOnlyClient = () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) => {
      if (path.startsWith('/pub/v1/messageFolders')) return folders;
      return { data: [] };
    });
    return { client, spy };
  };
  const paths = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(([, p]) => String(p));

  it('ofw_sync_messages reports it from the cache, equal to pendingUnreadCount', async () => {
    seedUnread();
    const { client, spy } = listOnlyClient();
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(parsed.unreadInboxCount).toBe(2);
    expect(parsed.unreadInboxCount).toBe(parsed.pendingUnreadCount);
    expect(parsed.markedReadCount).toBe(0);
    // No message detail, no notifications / user-account-status call.
    expect(paths(spy).filter((p) => p.startsWith('/pub/v3/messages/') || /useraccountstatus|notification/i.test(p))).toEqual([]);
  });

  it('ofw_status reports it with the inbox freshness, without any extra request', async () => {
    seedUnread();
    markFresh('inbox');
    const { client, spy } = listOnlyClient();
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_status')!({})).content[0].text);
    expect(parsed.unreadInboxCount).toBe(2);
    expect(parsed.unreadInboxFreshness.staleness).toBe('fresh');
    // Only the drafts inventory's own requests: folder ids + one drafts page.
    expect(paths(spy).every((p) => p.startsWith('/pub/v1/messageFolders') || p.includes('folders=3'))).toBe(true);
    expect(paths(spy).some((p) => /useraccountstatus|notification/i.test(p))).toBe(false);
    expect(getMessage(41)!.fetchedBodyAt).toBeNull();
    const keys = Object.keys(parsed);
    expect(keys.indexOf('unreadInboxCount')).toBeLessThan(keys.indexOf('drafts'));
  });

  it('a stale inbox labels the status count as such', async () => {
    seedUnread();
    seedFolderIds();
    const client = makeClient({});
    setup(client);
    upsertDraft({ id: 77, subject: 'd', body: 'b', recipients: [], replyToId: null, modifiedAt: '2026-07-27T18:00:00Z', listData: {} });
    vi.mocked(client.request).mockResolvedValue({ subject: 'd', body: 'b', replyToId: null, recipients: [], folder: { id: 3, name: 'Drafts' } });
    const parsed = JSON.parse((await handlers.get('ofw_status')!({ ids: [77] })).content[0].text);
    expect(parsed.unreadInboxCount).toBe(2);
    expect(parsed.unreadInboxFreshness.staleness).not.toBe('fresh');
    expect(parsed.unreadInboxFreshness.warning).toEqual(expect.any(String));
  });
});

describe('unread age on sync and list (#479)', () => {
  const folders = {
    systemFolders: [
      { id: '111', folderType: 'INBOX' },
      { id: '222', folderType: 'SENT_MESSAGES' },
      { id: '333', folderType: 'DRAFTS' },
    ],
  };
  const quietClient = () => {
    const client = new OFWClient();
    vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) =>
      (path.startsWith('/pub/v1/messageFolders') ? folders : { data: [] }));
    return client;
  };

  it('the sync note calls out the oldest unread message once it is past the threshold', async () => {
    upsertMessage(sampleMessageRow({
      id: 51, folder: 'inbox', subject: 'Re: Response Requested', fromUser: '', sentAt: '2025-12-10T16:28:00',
      body: null, fetchedBodyAt: null, recipients: [], listData: { read: false, author: { name: 'Parent B' } },
    }));
    setup(quietClient());
    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(parsed.note).toMatch(/OLDEST UNREAD: "Re: Response Requested" from Parent B, sent \d+d \d+h ago \(Wed, Dec 10, 2025, 4:28 PM EST\)/);
    expect(parsed.pendingUnread[0].unreadFor).toMatch(/^\d+d \d+h$/);
    expect(parsed.markedReadCount).toBe(0);
  });

  it('ofw_list_messages({unread:true}) carries unreadFor and firstSeenByServerAt on each row', async () => {
    upsertMessage(sampleMessageRow({ id: 52, folder: 'inbox', sentAt: '2025-12-10T16:28:00', body: null, fetchedBodyAt: null, recipients: [], listData: { read: false } }));
    markFresh('inbox');
    setup(makeClient({}));
    const parsed = JSON.parse((await handlers.get('ofw_list_messages')!({ unread: true })).content[0].text);
    expect(parsed.messages[0]).toMatchObject({ id: 52, unreadFor: expect.stringMatching(/^\d+d \d+h$/), firstSeenByServerAt: expect.any(String) });
    expect(parsed.messages[0].firstSeenByServerAtDisplay).toEqual(expect.any(String));
    // Without the filter the rows are unchanged.
    const plain = JSON.parse((await handlers.get('ofw_list_messages')!({})).content[0].text);
    expect(plain.messages[0]).not.toHaveProperty('unreadFor');
  });
});

describe('unread-sent counts on sync, status and ofw_get_unread_sent (#482)', () => {
  const folders = {
    systemFolders: [
      { id: '1', folderType: 'INBOX' },
      { id: '2', folderType: 'SENT_MESSAGES' },
      { id: '3', folderType: 'DRAFTS' },
    ],
  };
  const listOnlyClient = () => {
    const client = new OFWClient();
    const spy = vi.spyOn(client, 'request').mockImplementation(async (_m: string, path: string) =>
      (path.startsWith('/pub/v1/messageFolders') ? folders : { data: [] }));
    return { client, spy };
  };
  const paths = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(([, p]) => String(p));
  // 3 unread by the co-parent (one also by a child), 1 by the PC on an old
  // thread, 2 read by everyone.
  const seedSent = (): void => {
    const sent = (id: number, recipients: Array<{ name: string; viewedAt: string | null }>) => upsertMessage(sampleMessageRow({
      id, folder: 'sent', subject: `S${id}`, sentAt: `2026-12-0${id}T10:00:00`, fetchedBodyAt: '2026-12-01T10:00:00Z',
      recipients: recipients.map((r, i) => ({ userId: i + 2, ...r })),
    }));
    sent(1, [{ name: 'Co-parent', viewedAt: null }]);
    sent(2, [{ name: 'Co-parent', viewedAt: null }, { name: 'Child', viewedAt: null }]);
    sent(3, [{ name: 'Co-parent', viewedAt: null }, { name: 'Child', viewedAt: '2026-12-03T11:00:00' }]);
    sent(4, [{ name: 'PC', viewedAt: null }]);
    sent(5, [{ name: 'Co-parent', viewedAt: '2026-12-05T11:00:00' }]);
    sent(6, [{ name: 'Co-parent', viewedAt: '2026-12-06T11:00:00' }]);
  };
  const expectedBy = { 'Co-parent': 3, Child: 1, PC: 1 };

  // The full-scan reference: every cached sent message on one page.
  const fullScan = async () => {
    const parsed = JSON.parse((await handlers.get('ofw_get_unread_sent')!({ size: 1000 })).content[0].text);
    const by: Record<string, number> = {};
    for (const u of parsed.unread as Array<{ unreadBy: string[] }>) for (const n of new Set(u.unreadBy)) by[n] = (by[n] ?? 0) + 1;
    return { count: parsed.unread.length, by };
  };

  it('ofw_sync_messages reports them from the cache, matching a full scan, with a note line', async () => {
    seedSent();
    const { client, spy } = listOnlyClient();
    setup(client);
    const result = await handlers.get('ofw_sync_messages')!({});
    const parsed = JSON.parse(result.content[0].text);
    expect(parsed.unreadSentCount).toBe(4);
    expect(parsed.unreadSentByRecipient).toEqual(expectedBy);
    // Largest count first.
    expect(Object.keys(parsed.unreadSentByRecipient)).toEqual(['Co-parent', 'Child', 'PC']);
    expect(parsed.note).toContain('UNREAD SENT: 4 sent messages have not been opened by at least one recipient (by recipient: Co-parent 3, Child 1, PC 1).');
    expect(parsed.markedReadCount).toBe(0);
    // No message detail was fetched for the count.
    expect(paths(spy).filter((p) => p.startsWith('/pub/v3/messages/'))).toEqual([]);

    // Counts first, next to unreadInboxCount; arrays last.
    const keys = Object.keys(parsed);
    expect(keys.indexOf('unreadSentCount')).toBe(keys.indexOf('unreadInboxCount') + 1);
    expect(keys.indexOf('unreadSentByRecipient')).toBe(keys.indexOf('unreadSentCount') + 1);
    expect(keys.indexOf('unreadSentByRecipient')).toBeLessThan(keys.indexOf('freshness'));
    expect(keys.slice(-2)).toEqual(['pendingUnread', 'newMessages']);

    const scan = await fullScan();
    expect(scan).toEqual({ count: parsed.unreadSentCount, by: parsed.unreadSentByRecipient });
  });

  it('ofw_sync_messages reports zero with no note line when every sent message was read', async () => {
    upsertMessage(sampleMessageRow({ id: 9, folder: 'sent', recipients: [{ userId: 2, name: 'Co-parent', viewedAt: '2026-12-01T10:00:00' }] }));
    setup(listOnlyClient().client);
    const parsed = JSON.parse((await handlers.get('ofw_sync_messages')!({})).content[0].text);
    expect(parsed.unreadSentCount).toBe(0);
    expect(parsed.unreadSentByRecipient).toEqual({});
    expect(parsed.note ?? '').not.toContain('UNREAD SENT');
  });

  it('ofw_status reports them with the sent freshness, without extra requests or affecting complete', async () => {
    seedSent();
    markFresh('sent');
    const { client, spy } = listOnlyClient();
    setup(client);
    const parsed = JSON.parse((await handlers.get('ofw_status')!({})).content[0].text);
    expect(parsed.unreadSentCount).toBe(4);
    expect(parsed.unreadSentByRecipient).toEqual(expectedBy);
    expect(parsed.unreadSentFreshness.staleness).toBe('fresh');
    expect(parsed.complete).toBe(true);
    expect(paths(spy).every((p) => p.startsWith('/pub/v1/messageFolders') || p.includes('folders=3'))).toBe(true);
    const keys = Object.keys(parsed);
    expect(keys.indexOf('unreadSentCount')).toBe(keys.indexOf('unreadInboxCount') + 1);
    expect(keys.indexOf('unreadSentFreshness')).toBe(keys.indexOf('unreadInboxFreshness') + 1);
  });

  it('ofw_status labels a stale sent cache', async () => {
    seedSent();
    setup(listOnlyClient().client);
    const parsed = JSON.parse((await handlers.get('ofw_status')!({})).content[0].text);
    expect(parsed.unreadSentCount).toBe(4);
    expect(parsed.unreadSentFreshness.staleness).not.toBe('fresh');
  });

  it('ofw_get_unread_sent counts every cached sent message whatever the page, before the list', async () => {
    seedSent();
    markFresh('sent');
    const { client, spy } = listOnlyClient();
    setup(client);
    // Page 1 of size 2 holds only the two newest — both read by everyone.
    const parsed = JSON.parse((await handlers.get('ofw_get_unread_sent')!({ size: 2 })).content[0].text);
    expect(parsed.unread).toEqual([]);
    expect(parsed.scanned).toBe(2);
    expect(parsed.totalUnread).toBe(4);
    expect(parsed.unreadByRecipient).toEqual(expectedBy);
    expect(parsed.complete).toBe(false);
    // An empty page must not read as "everything has been read".
    expect(parsed.message).toMatch(/totalUnread counts 4 across all cached sent messages/);
    expect(parsed.message).not.toMatch(/Every sent message scanned/);
    const keys = Object.keys(parsed);
    expect(keys.indexOf('totalUnread')).toBeLessThan(keys.indexOf('unread'));
    expect(keys.indexOf('unreadByRecipient')).toBeLessThan(keys.indexOf('freshness'));
    expect(keys.at(-1)).toBe('unread');

    const page2 = JSON.parse((await handlers.get('ofw_get_unread_sent')!({ size: 2, page: 2 })).content[0].text);
    expect(page2.unread).toHaveLength(2);
    expect(page2.totalUnread).toBe(4);
    expect(page2).not.toHaveProperty('message');

    const scan = await fullScan();
    expect(scan).toEqual({ count: parsed.totalUnread, by: parsed.unreadByRecipient });
    expect(spy).not.toHaveBeenCalled();
  });
});
