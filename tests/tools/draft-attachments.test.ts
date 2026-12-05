// OFW drafts cannot hold attachments (verified live 2026-11-06: a draft saved
// with PRIVATE or SHARED fileIds — by create OR by the web app's in-place
// update — always comes back `files: []`, and the web app's compose screen
// never loads files from a draft). So attachments are HELD against the draft
// in the local cache and attached at send. A send keeps PRIVATE files as they
// are (verified live: a send with four PRIVATE fileIds came back with all
// four), so nothing is re-uploaded. The fake OFW below reproduces exactly
// that: drafts drop files; a send keeps them.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { OFWClient } from '../../src/client.js';
import { registerMessageTools } from '../../src/tools/messages.js';
import { NodeAttachmentIO } from '../../src/tools/attachments.js';
import { OFWCache } from '../../src/cache/node.js';
import type { CacheStore } from '../../src/cache/store.js';
import { draftRevision } from '../../src/tools/draft-freshness.js';
import { getHeldFiles } from '../../src/tools/held-attachments.js';
import * as syncModule from '../../src/sync.js';
import { NO_ELICIT_CTX, callConfirmed, callPreview } from './_confirm-helpers.js';

type Handler = (args: Record<string, unknown>, ctx?: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const b64 = (b: Buffer) => b.toString('base64');
const COPARENT = 2000002;

let handlers: Map<string, Handler>;
let cache: OFWCache;
let tmpDir: string;

interface File { fileId: number; fileName: string; shareClass: 'PRIVATE' | 'SHARED'; bytes: Buffer }
interface Fake {
  client: OFWClient;
  calls: Array<{ method: string; path: string; body: unknown }>;
  files: Map<number, File>;
  messages: Map<number, Record<string, unknown>>;
  /** Simulate OFW silently dropping a file from a SENT message too. */
  dropOnSend?: Set<number>;
}

function fakeOfw(): Fake {
  const client = new OFWClient();
  const f: Fake = { client, calls: [], files: new Map(), messages: new Map() };
  let nextFile = 600;
  let nextMsg = 574600000;
  vi.spyOn(client, 'request').mockImplementation(async (method: string, path: string, body?: unknown) => {
    f.calls.push({ method, path, body });
    if (method === 'POST' && path === '/pub/v3/myfiles/multipart') {
      const form = body as FormData;
      const blob = form.get('file') as Blob;
      const file: File = {
        fileId: nextFile++, fileName: String(form.get('fileName')),
        shareClass: String(form.get('shareClass')) as File['shareClass'], bytes: Buffer.from(await blob.arrayBuffer()),
      };
      f.files.set(file.fileId, file);
      return { fileId: file.fileId, fileName: file.fileName, fileType: blob.type, sizeInBytes: file.bytes.length, shareClass: file.shareClass };
    }
    if (method === 'POST' && path === '/pub/v3/messages') {
      const p = body as { subject: string; body: string; draft: boolean; recipientIds: number[]; replyToId: number | null; attachments: { myFileIDs: number[] } };
      const id = nextMsg++;
      // The live behaviour: drafts never keep files; a send keeps SHARED ones.
      const kept = p.draft ? [] : p.attachments.myFileIDs.filter((fid) => !f.dropOnSend?.has(fid));
      f.messages.set(id, {
        id, subject: p.subject, body: p.body, files: kept, replyToId: p.replyToId,
        recipients: p.recipientIds.map((userId) => ({ user: { userId, name: 'Pat Doe' } })),
        folder: { id: p.draft ? 13471259 : 2, name: p.draft ? 'Drafts' : 'Sent' },
        date: { dateTime: '2026-11-06T11:20:03' },
      });
      return { entityId: id };
    }
    const detail = /^\/pub\/v3\/messages\/(\d+)$/.exec(path);
    if (method === 'GET' && detail) {
      const m = f.messages.get(Number(detail[1]));
      if (!m) throw new Error('OFW API error: 404 Not Found');
      return m;
    }
    if (method === 'DELETE' && path === '/pub/v1/messages') {
      for (const id of (body as FormData).getAll('messageIds')) f.messages.delete(Number(id));
      return {};
    }
    const meta = /^\/pub\/v1\/myfiles\/(\d+)$/.exec(path);
    if (method === 'GET' && meta) {
      const file = f.files.get(Number(meta[1]));
      return { fileId: Number(meta[1]), fileName: file?.fileName ?? 'x.jpg', fileType: 'image/jpeg', sizeInBytes: 8, shareClass: file?.shareClass };
    }
    throw new Error(`fake OFW: unexpected ${method} ${path}`);
  });
  vi.spyOn(client, 'requestBinary').mockImplementation(async (_m: string, path: string) => {
    const id = Number(/myfiles\/(\d+)\/data/.exec(path)![1]);
    const file = f.files.get(id)!;
    return { body: file.bytes, contentType: 'image/jpeg', suggestedFileName: file.fileName } as never;
  });
  return f;
}

/** A PRIVATE file that already exists in My Files and is known to the cache — like the user's four photos. */
async function seedPrivateFile(f: Fake, fileId: number, fileName: string): Promise<void> {
  f.files.set(fileId, { fileId, fileName, shareClass: 'PRIVATE', bytes: JPEG });
  await cache.upsertAttachmentForMessage({
    fileId, fileName, label: fileName, mimeType: 'image/jpeg', sizeBytes: JPEG.length,
    metadata: { fileId, fileName, shareClass: 'PRIVATE' }, messageId: 0,
  });
}

function setup(client: OFWClient): void {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  handlers = new Map();
  vi.spyOn(server, 'registerTool').mockImplementation((name: string, _c: unknown, cb: unknown) => {
    handlers.set(name, cb as Handler);
    return undefined as never;
  });
  registerMessageTools(server, client, (): CacheStore => cache, new NodeAttachmentIO());
}

const parse = (text: string): Record<string, any> => {
  const at = text.lastIndexOf('\n\n{');
  return JSON.parse(at === -1 ? text : text.slice(at + 2)) as Record<string, any>;
};
const call = async (tool: string, args: Record<string, unknown>) => {
  const res = await handlers.get(tool)!(args, NO_ELICIT_CTX);
  return { res, text: res.content[0].text, body: parse(res.content[0].text) };
};
const messagePosts = (f: Fake) => f.calls.filter((c) => c.method === 'POST' && c.path === '/pub/v3/messages')
  .map((c) => c.body as { draft: boolean; attachments: { myFileIDs: number[] } });

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'ofw-draftatt-'));
  cache = OFWCache.open(':memory:');
  vi.stubEnv('OFW_ATTACHMENTS_DIR', tmpDir);
  vi.stubEnv('MCP_DATA_DIR', '');
  vi.stubEnv('MCP_BLOB_BASE_URL', '');
  vi.stubEnv('MCP_BLOB_SIGNING_KEY', '');
});

afterEach(() => {
  cache.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('ofw_save_draft holds attachments OFW will not keep on a draft', () => {
  it('a new draft with myFileIDs holds them, says so plainly, and does not warn about a "drop"', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 501, 'think-sheet.jpg');
    await seedPrivateFile(f, 502, 'ot-notes.jpg');
    setup(f.client);
    const { text, body } = await call('ofw_save_draft', { subject: 's', body: 'b', myFileIDs: [501, 502] });
    expect(body.attachments).toMatchObject({
      held: [{ fileId: 501, fileName: 'think-sheet.jpg' }, { fileId: 502, fileName: 'ot-notes.jpg' }],
      onDraft: [],
    });
    expect(body.attachments.note).toMatch(/OurFamilyWizard drafts do not store attachments/);
    expect(body.attachments.note).toMatch(/ofw_send_message/);
    expect(text).not.toMatch(/were requested in myFileIDs but are not attached/);
    expect(await getHeldFiles(cache, body.id)).toEqual([501, 502]);
    // Posted anyway, so a draft that DID keep them would show them on OFW.
    expect(messagePosts(f)[0]!.attachments.myFileIDs).toEqual([501, 502]);
  });

  it('replacing a draft carries its held files over and adds new ones, de-duplicated', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 1, 'a.jpg');
    await seedPrivateFile(f, 2, 'b.jpg');
    setup(f.client);
    const first = (await call('ofw_save_draft', { subject: 's', body: 'v1', myFileIDs: [1] })).body;
    const second = await call('ofw_save_draft', {
      subject: 's', body: 'v2', messageId: first.id, myFileIDs: [1, 2],
      inlineAttachments: [{ filename: 'c.jpg', contentBase64: b64(JPEG) }],
    });
    const uploaded = second.body.attachmentsUploaded[0].fileId as number;
    expect(second.body.attachments.held.map((h: { fileId: number }) => h.fileId)).toEqual([1, 2, uploaded]);
    expect(await getHeldFiles(cache, second.body.id)).toEqual([1, 2, uploaded]);
    expect(await getHeldFiles(cache, first.id)).toEqual([]); // moved, not copied
    // An edit that names no files keeps them all.
    const third = await call('ofw_save_draft', { subject: 's', body: 'v3', messageId: second.body.id });
    expect(third.body.attachments.held).toHaveLength(3);
  });

  it('removeFileIDs drops a held file', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 1, 'a.jpg');
    await seedPrivateFile(f, 2, 'b.jpg');
    setup(f.client);
    const first = (await call('ofw_save_draft', { subject: 's', body: 'v1', myFileIDs: [1, 2] })).body;
    const second = (await call('ofw_save_draft', { subject: 's', body: 'v1', messageId: first.id, removeFileIDs: [1] })).body;
    expect(second.attachments.held.map((h: { fileId: number }) => h.fileId)).toEqual([2]);
  });

  it('the replace NOTE reports what is actually on the draft and what is held — not what was requested', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 1, 'a.jpg');
    setup(f.client);
    const first = (await call('ofw_save_draft', { subject: 's', body: 'v1' })).body;
    const { text } = await call('ofw_save_draft', { subject: 's', body: 'v2', messageId: first.id, myFileIDs: [1] });
    expect(text).toMatch(/attachments: 0 on the draft, 1 held for send/);
    expect(text).not.toMatch(/attachments \(1\)/);
  });

  it('revision changes when ONLY the attachments change, and the new token is accepted on the next edit', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 1, 'a.jpg');
    setup(f.client);
    const first = (await call('ofw_save_draft', { subject: 's', body: 'same' })).body;
    const second = (await call('ofw_save_draft', { subject: 's', body: 'same', messageId: first.id, expectedRevision: first.revision, myFileIDs: [1] })).body;
    expect(second.revision).not.toBe(first.revision);
    expect(second.revision).toBe(draftRevision({ subject: 's', body: 'same', recipients: [], replyToId: null }, [1]));
    // The token it returned is the one the guard accepts next time …
    const third = await call('ofw_save_draft', { subject: 's', body: 'same 2', messageId: second.id, expectedRevision: second.revision });
    expect(third.res.isError).toBeFalsy();
    // … and reads report the same revision.
    const read = parse((await handlers.get('ofw_get_message')!({ messageId: String(third.body.id) })).content[0].text);
    expect(read.revision).toBe(third.body.revision);
    expect(read.attachments).toEqual([expect.objectContaining({ fileId: 1, held: true })]);
  });

  it('a token minted before any files were held is still accepted (no false STALE)', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 1, 'a.jpg');
    setup(f.client);
    const first = (await call('ofw_save_draft', { subject: 's', body: 'b', myFileIDs: [1] })).body;
    const plain = draftRevision({ subject: 's', body: 'b', recipients: [], replyToId: null });
    const res = await call('ofw_save_draft', { subject: 's', body: 'b2', messageId: first.id, expectedRevision: plain });
    expect(res.res.isError).toBeFalsy();
  });

  it('ofw_delete_draft forgets the held files', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 1, 'a.jpg');
    setup(f.client);
    const d = (await call('ofw_save_draft', { subject: 's', body: 'b', myFileIDs: [1] })).body;
    await call('ofw_delete_draft', { messageId: d.id, expectedRevision: d.revision });
    expect(await getHeldFiles(cache, d.id)).toEqual([]);
  });
});

describe('ofw_send_message attaches held and new files as SHARED, and verifies them', () => {
  it('sending a draft attaches its held PRIVATE files as they are — no re-upload, no extra copies', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 501, 'photo-1.jpg');
    setup(f.client);
    const draft = (await call('ofw_save_draft', { subject: 'Weekly', body: 'b', recipientIds: [COPARENT], myFileIDs: [501] })).body;
    const args = { draftId: draft.id, recipientIds: [COPARENT], expectedRevision: draft.revision };
    const preview = await callPreview(handlers.get('ofw_send_message')!, args);
    expect(JSON.stringify(preview.preview)).toContain('photo-1.jpg');
    expect(JSON.stringify(preview.preview)).not.toMatch(/re-shar/);
    const res = await callConfirmed(handlers.get('ofw_send_message')!, args);
    const sent = parse(res.content[0].text);
    expect(f.calls.some((c) => c.path === '/pub/v3/myfiles/multipart')).toBe(false);
    expect(f.client.requestBinary).not.toHaveBeenCalled();
    expect(messagePosts(f).find((p) => !p.draft)!.attachments.myFileIDs).toEqual([501]);
    expect(sent.attachments).toEqual({ onMessage: [501], verified: true });
    expect(await getHeldFiles(cache, draft.id)).toEqual([]);
  });

  it('composing with myFileIDs and inlineAttachments: new files upload PRIVATE, existing ones pass through', async () => {
    const f = fakeOfw();
    f.files.set(500, { fileId: 500, fileName: 'shared.pdf', shareClass: 'SHARED', bytes: JPEG });
    await cache.upsertAttachmentForMessage({ fileId: 500, fileName: 'shared.pdf', label: 'shared.pdf', mimeType: 'application/pdf', sizeBytes: 8, metadata: { shareClass: 'SHARED' }, messageId: 0 });
    setup(f.client);
    const res = await callConfirmed(handlers.get('ofw_send_message')!, {
      subject: 's', body: 'b', recipientIds: [COPARENT], myFileIDs: [500],
      inlineAttachments: [{ filename: 'new.jpg', contentBase64: b64(JPEG) }],
    });
    const sent = parse(res.content[0].text);
    const uploaded = [...f.files.values()].find((x) => x.fileName === 'new.jpg')!;
    expect(uploaded.shareClass).toBe('PRIVATE');
    expect(messagePosts(f)[0]!.attachments.myFileIDs).toEqual([500, uploaded.fileId]);
    expect(sent.attachments).toMatchObject({ verified: true, onMessage: [500, uploaded.fileId] });
  });

  it('a file OFW drops from the SENT message is reported loudly, not silently', async () => {
    const f = fakeOfw();
    f.files.set(500, { fileId: 500, fileName: 'x.pdf', shareClass: 'SHARED', bytes: JPEG });
    f.dropOnSend = new Set([500]);
    setup(f.client);
    const res = await callConfirmed(handlers.get('ofw_send_message')!, { subject: 's', body: 'b', recipientIds: [COPARENT], myFileIDs: [500] });
    const text = res.content[0].text;
    const sent = parse(text);
    expect(sent.attachments).toMatchObject({ verified: false, missing: [500] });
    expect(text).toMatch(/WARNING: the message was SENT, but OurFamilyWizard did not attach fileId\(s\) 500/);
  });

  it('a file whose share class is unknown is passed through untouched (no guessing, no extra requests)', async () => {
    const f = fakeOfw();
    f.files.set(900, { fileId: 900, fileName: 'y.jpg', shareClass: 'SHARED', bytes: JPEG });
    setup(f.client);
    await callConfirmed(handlers.get('ofw_send_message')!, { subject: 's', body: 'b', recipientIds: [COPARENT], myFileIDs: [900] });
    expect(f.calls.filter((c) => c.path === '/pub/v3/myfiles/multipart')).toHaveLength(0);
    expect(messagePosts(f)[0]!.attachments.myFileIDs).toEqual([900]);
  });
});

describe('held files — edges', () => {
  it('a corrupt held-files record reads as none rather than throwing', async () => {
    await cache.setMeta('draft_held_files:1', 'not json');
    await cache.setMeta('draft_held_files:2', '{"a":1}');
    await cache.setMeta('draft_held_files:3', '[1,"x",2.5,3]');
    expect(await getHeldFiles(cache, 1)).toEqual([]);
    expect(await getHeldFiles(cache, 2)).toEqual([]);
    expect(await getHeldFiles(cache, 3)).toEqual([1, 3]);
  });

  it('ofw_list_drafts and ofw_status carry heldFiles and the held-aware revision', async () => {
    const f = fakeOfw();
    await seedPrivateFile(f, 1, 'a.jpg');
    setup(f.client);
    const d = (await call('ofw_save_draft', { subject: 's', body: 'b', myFileIDs: [1] })).body;
    await call('ofw_save_draft', { subject: 'other', body: 'b' });
    const list = (await call('ofw_list_drafts', { verify: false })).body;
    const row = list.drafts.find((x: { id: number }) => x.id === d.id);
    expect(row).toMatchObject({ heldFiles: [1], revision: d.revision });
    expect(list.drafts.find((x: { id: number }) => x.id !== d.id).heldFiles).toBeUndefined();
    vi.spyOn(syncModule, 'syncAll').mockResolvedValue({ refreshed: ['drafts'], notRefreshed: [], syncComplete: true } as never);
    const status = (await call('ofw_status', {})).body;
    const sRow = status.drafts.find((x: { id: number }) => x.id === d.id);
    expect(sRow).toMatchObject({ heldFiles: [1], revision: d.revision });
    expect(status.drafts.find((x: { id: number }) => x.id !== d.id).heldFiles).toBeUndefined();
  });

});

describe('recipients and draft identity', () => {
  it('a replace that passes no recipientIds keeps the draft\'s own recipients', async () => {
    const f = fakeOfw();
    setup(f.client);
    const first = (await call('ofw_save_draft', { subject: 's', body: 'v1', recipientIds: [COPARENT] })).body;
    // The fake echoes no recipients on drafts; seed what OFW kept, as observed live.
    f.messages.get(first.id)!.recipients = [{ user: { userId: COPARENT, name: 'Pat Doe' } }];
    await call('ofw_save_draft', { subject: 's', body: 'v2', messageId: first.id, expectedRevision: draftRevision({ subject: 's', body: 'v1', recipients: [{ userId: COPARENT, name: 'Pat Doe', viewedAt: null }], replyToId: null }) });
    const posts = messagePosts(f) as unknown as Array<{ recipientIds: number[] }>;
    expect(posts[1]!.recipientIds).toEqual([COPARENT]);
  });

  it('explicit recipientIds on a replace still win', async () => {
    const f = fakeOfw();
    setup(f.client);
    const first = (await call('ofw_save_draft', { subject: 's', body: 'v1' })).body;
    f.messages.get(first.id)!.recipients = [{ user: { userId: COPARENT, name: 'Pat Doe' } }];
    await call('ofw_save_draft', { subject: 's', body: 'v2', messageId: first.id, recipientIds: [], force: true });
    expect((messagePosts(f) as unknown as Array<{ recipientIds: number[] }>)[1]!.recipientIds).toEqual([]);
  });

  it('a draft with no known lineage says why its draftKey is null; an inferred one says so', async () => {
    const f = fakeOfw();
    setup(f.client);
    await cache.upsertDraft({ id: 77, subject: 's', body: 'b', recipients: [], replyToId: null, modifiedAt: '2026-11-06T09:00:00', listData: {} });
    const plain = parse((await handlers.get('ofw_get_message')!({ messageId: '77' })).content[0].text);
    expect(plain.draftKey).toBeNull();
    expect(plain.draftKeyReason).toMatch(/not saved through this server|another session|web app/);
    await cache.recordDraftLineage({ id: 77, draftKey: 'dk_x', previousId: 70, recordedAt: '2026-11-06T09:00:00' });
    await cache.setMeta('draft_key_inferred:77', '1');
    const inferred = parse((await handlers.get('ofw_get_message')!({ messageId: '77' })).content[0].text);
    expect(inferred).toMatchObject({ draftKey: 'dk_x', draftKeyInferred: true });
    expect(inferred.draftKeyReason).toBeUndefined();
    const list = (await call('ofw_list_drafts', { verify: false })).body;
    expect(list.drafts.find((d: { id: number }) => d.id === 77)).toMatchObject({ draftKey: 'dk_x', draftKeyInferred: true });
    vi.spyOn(syncModule, 'syncAll').mockResolvedValue({ refreshed: ['drafts'], notRefreshed: [], syncComplete: true } as never);
    const status = (await call('ofw_status', {})).body;
    expect(status.drafts.find((d: { id: number }) => d.id === 77)).toMatchObject({ draftKey: 'dk_x', draftKeyInferred: true });
  });
});
