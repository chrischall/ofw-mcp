import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { BRIEF_MAX } from '@chrischall/mcp-utils';
import {
  createTestHarness, expectMintHintContract, listRegisteredTools, mintHintReport,
  type ListedTool, type TestHarness,
} from '@chrischall/mcp-utils/test';
import { OFWClient } from '../src/client.js';
import { OFWCache } from '../src/cache/node.js';
import type { CacheStore } from '../src/cache/store.js';
import { calendarBriefLines } from '../src/tools/calendar.js';
import { registerAllTools } from './_registry.js';
import { briefDate } from '../src/tools/hints.js';
import { sampleMessageRow } from './_fixtures.js';

/**
 * Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
 * read off `tools/list` — what a host sees — for the full surface.
 */
type Listed = {
  name: string;
  annotations?: { readOnlyHint?: boolean };
  inputSchema: { properties?: Record<string, { enum?: string[] }> };
  _meta?: { mint?: Record<string, unknown> };
};

/** The intent every tool declares — this table is the assertion. */
const EXPECTED_INTENT: Record<string, string> = {
  ofw_get_profile: 'lookup',
  ofw_get_notifications: 'whats-new',
  ofw_list_message_folders: 'lookup',
  ofw_list_messages: 'whats-new',
  ofw_get_message: 'lookup',
  ofw_send_message: 'send',
  ofw_list_drafts: 'lookup',
  ofw_save_draft: 'change',
  ofw_delete_draft: 'change',
  ofw_get_unread_sent: 'lookup',
  ofw_upload_attachment: 'other',
  ofw_download_attachment: 'other',
  ofw_sync_messages: 'other',
  ofw_check_freshness: 'other',
  ofw_status: 'other',
  ofw_list_events: 'whats-on',
  ofw_save_calendar_ics: 'other',
  ofw_create_event: 'change',
  ofw_update_event: 'change',
  ofw_delete_event: 'change',
  ofw_get_expense_totals: 'lookup',
  ofw_list_expense_categories: 'lookup',
  ofw_list_expenses: 'lookup',
  ofw_upload_expense_pdf: 'other',
  ofw_update_expense: 'change',
  ofw_mark_expense_reimbursed: 'change',
  ofw_create_expense: 'change',
  ofw_list_journal_entries: 'lookup',
  ofw_create_journal_entry: 'change',
  ofw_list_decisions: 'lookup',
  ofw_get_decision: 'lookup',
  ofw_create_decision: 'change',
  ofw_set_decision_agreement: 'change',
  ofw_set_decision_archived: 'change',
};

const ENV_KEYS = ['OFW_WRITE_MODE', 'OFW_EXPENSE_ONLY', 'OFW_EXPENSE_UPLOAD_ONLY'] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
let cache: OFWCache;
let client: OFWClient;

function registerAll(server: Parameters<typeof registerAllTools>[0]): void {
  registerAllTools(server, client, (): CacheStore => cache);
}

async function harness(): Promise<TestHarness> {
  return createTestHarness(registerAll);
}

async function served(): Promise<Listed[]> {
  return (await listRegisteredTools(registerAll)) as unknown as Listed[];
}

async function listed(): Promise<ListedTool[]> {
  return listRegisteredTools(registerAll);
}

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  // The full surface: the write tools are only registered in mode "all".
  process.env.OFW_WRITE_MODE = 'all';
  delete process.env.OFW_EXPENSE_ONLY;
  delete process.env.OFW_EXPENSE_UPLOAD_ONLY;
  cache = OFWCache.open(':memory:');
  client = new OFWClient();
});

afterEach(() => {
  cache.close();
  vi.restoreAllMocks();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe('_meta.mint on tools/list', () => {
  it('hints every served tool except the mcp-utils healthcheck, so a new tool cannot skip the decision', async () => {
    const tools = await served();
    const hinted = tools.filter((t) => t._meta?.mint).map((t) => t.name).sort();
    expect(hinted).toEqual(Object.keys(EXPECTED_INTENT).sort());
    // ofw_healthcheck is registered by mcp-utils and joins no group.
    expect(tools.filter((t) => !t._meta?.mint).map((t) => t.name)).toEqual(['ofw_healthcheck']);
  });

  it.each(Object.entries(EXPECTED_INTENT))('%s declares domain family and intent %s', async (name, intent) => {
    const mint = (await served()).find((t) => t.name === name)?._meta?.mint;
    expect(mint?.domain).toBe('family');
    expect(mint?.intent).toBe(intent);
  });

  it('every hint meets the host contract (the /test kit: shape, named args, canonical rules, one domain)', async () => {
    expectMintHintContract(await listed(), { prefix: 'ofw', domain: 'family' });
  });

  it('groups the tools by intent exactly as the table says', async () => {
    const byIntent: Record<string, string[]> = {};
    for (const [name, intent] of Object.entries(EXPECTED_INTENT)) (byIntent[intent] ??= []).push(name);
    const report = mintHintReport(await listed(), { prefix: 'ofw' });
    const sorted = (r: Record<string, string[]>) =>
      Object.fromEntries(Object.keys(r).sort().map((k) => [k, [...r[k]!].sort()]));
    expect(sorted(report.byIntent)).toEqual(sorted(byIntent));
    expect(report.canonical.sort()).toEqual(['ofw_list_events', 'ofw_list_messages']);
  });

  it('the canonical reads name their range arguments and no subject (OFW has no per-child argument)', async () => {
    const tools = await served();
    const messages = tools.find((t) => t.name === 'ofw_list_messages')!;
    expect(messages._meta?.mint).toMatchObject({ when: { start: 'since', end: 'until' } });
    expect(messages._meta?.mint).not.toHaveProperty('subject');
    const events = tools.find((t) => t.name === 'ofw_list_events')!;
    expect(events._meta?.mint).toMatchObject({ when: { start: 'startDate', end: 'endDate' } });
    expect(events._meta?.mint).not.toHaveProperty('subject');
  });

  it('every canonical read offers view "brief"', async () => {
    for (const t of (await served()).filter((x) => x._meta?.mint?.canonical)) {
      expect(t.inputSchema.properties?.view?.enum, t.name).toContain('brief');
    }
  });
});

const BRIEF_SHAPE = /^.+ — (\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?([+-]\d{2}:\d{2}|Z))?|no date) — \S.*$/;

/**
 * A brief answer's lines, read out of the fleet's untrusted-data envelope:
 * minified, markers first (`untrusted_content`, then the note naming who wrote
 * the text), then `data` as a string array.
 */
function briefData(result: { content?: unknown }): string[] {
  const text = (result.content as Array<{ type: string; text: string }>)[0].text;
  const parsed = JSON.parse(text) as { untrusted_content: unknown; note: unknown; data: unknown };
  expect(text).toBe(JSON.stringify(parsed));
  expect(Object.keys(parsed)).toEqual(['untrusted_content', 'note', 'data']);
  expect(parsed.untrusted_content).toBe(true);
  expect(parsed.note).toMatch(/written by/);
  expect(Array.isArray(parsed.data)).toBe(true);
  return parsed.data as string[];
}

function expectBrief(lines: string[], count: number) {
  expect(lines).toHaveLength(count);
  for (const line of lines) {
    expect(line.length, line).toBeLessThanOrEqual(BRIEF_MAX);
    expect(line, line).toMatch(BRIEF_SHAPE);
  }
  return lines;
}

describe('briefDate', () => {
  it('renders a naive wall-clock time with the zone offset', () => {
    expect(briefDate('2026-09-05T17:00:00', 'America/New_York')).toBe('2026-09-05T17:00:00-04:00');
  });
  it('keeps a bare date as a date', () => {
    expect(briefDate('2026-09-05', 'America/New_York')).toBe('2026-09-05');
  });
  it('answers null for anything that is not a date', () => {
    expect(briefDate('soon', 'America/New_York')).toBeNull();
    expect(briefDate(undefined, 'America/New_York')).toBeNull();
  });
});

describe('ofw_list_messages view "brief"', () => {
  it('answers one line per message: sender and subject, sent time, read state', async () => {
    cache.core.upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox', subject: 'Pickup Friday', fromUser: 'Parent B', sentAt: '2026-09-04T09:30:00', fetchedBodyAt: null, recipients: [], listData: { read: false } }));
    cache.core.upsertMessage(sampleMessageRow({ id: 2, folder: 'sent', subject: 'Re: Pickup Friday', fromUser: '', sentAt: '2026-09-04T10:00:00', listData: {} }));
    cache.core.upsertMessage(sampleMessageRow({ id: 3, folder: 'inbox', subject: 'Dentist', fromUser: 'Parent B', sentAt: 'not a time', listData: { read: true } }));
    const spy = vi.spyOn(client, 'request');
    const h = await harness();
    const result = await h.callTool('ofw_list_messages', { view: 'brief', sort: 'oldest' });
    await h.close();
    const lines = expectBrief(briefData(result), 3);
    expect(lines).toContain('Parent B: Pickup Friday — 2026-09-04T09:30:00-04:00 — unread');
    expect(lines).toContain('Re: Pickup Friday — 2026-09-04T10:00:00-04:00 — sent');
    expect(lines).toContain('Parent B: Dentist — no date — read');
    expect(spy).not.toHaveBeenCalled();
  });

  it('ends a page that is not the whole result with a "-- N of M shown" note', async () => {
    for (let id = 1; id <= 3; id++) {
      cache.core.upsertMessage(sampleMessageRow({ id, folder: 'inbox', subject: `Note ${id}`, fromUser: 'Parent B', sentAt: `2026-09-0${id}T09:30:00`, recipients: [], listData: { read: true } }));
    }
    const h = await harness();
    const first = await h.callTool('ofw_list_messages', { view: 'brief', size: 2 });
    const second = await h.callTool('ofw_list_messages', { view: 'brief', size: 2, page: 2 });
    await h.close();
    const firstLines = briefData(first);
    expect(firstLines).toHaveLength(3);
    expectBrief(firstLines.slice(0, 2), 2);
    expect(firstLines[2]).toBe('-- 2 of 3 shown');
    const secondLines = briefData(second);
    expect(secondLines).toEqual([expect.stringMatching(/^Parent B: Note 1 — /), '-- 1 of 3 shown']);
  });

  it('escapes a subject that reads as a note, so it stays an item', async () => {
    cache.core.upsertMessage(sampleMessageRow({ id: 1, folder: 'sent', subject: '-- 1 of 9 shown', fromUser: '', sentAt: '2026-09-04T10:00:00', listData: {} }));
    const h = await harness();
    const result = await h.callTool('ofw_list_messages', { view: 'brief' });
    await h.close();
    expect(briefData(result)).toEqual(['\\-- 1 of 9 shown — 2026-09-04T10:00:00-04:00 — sent']);
  });

  it('escapes a "-- none" subject and a leading backslash, and collapses newlines (library behaviour, pinned here)', async () => {
    cache.core.upsertMessage(sampleMessageRow({ id: 1, folder: 'sent', subject: '-- none', fromUser: '', sentAt: '2026-09-04T10:00:00', listData: {} }));
    cache.core.upsertMessage(sampleMessageRow({ id: 2, folder: 'sent', subject: '\\share\\docs', fromUser: '', sentAt: '2026-09-05T10:00:00', listData: {} }));
    cache.core.upsertMessage(sampleMessageRow({ id: 3, folder: 'sent', subject: 'Line one\nline two', fromUser: '', sentAt: '2026-09-06T10:00:00', listData: {} }));
    const h = await harness();
    const result = await h.callTool('ofw_list_messages', { view: 'brief', sort: 'oldest' });
    await h.close();
    expect(briefData(result)).toEqual([
      '\\-- none — 2026-09-04T10:00:00-04:00 — sent',
      '\\\\share\\docs — 2026-09-05T10:00:00-04:00 — sent',
      'Line one line two — 2026-09-06T10:00:00-04:00 — sent',
    ]);
  });

  it('adds no note when the page is the whole result', async () => {
    cache.core.upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox', subject: 'Only one', fromUser: 'Parent B', sentAt: '2026-09-04T09:30:00', recipients: [], listData: { read: true } }));
    const h = await harness();
    const result = await h.callTool('ofw_list_messages', { view: 'brief' });
    await h.close();
    expectBrief(briefData(result), 1);
  });

  it('answers "-- none" when a verified-fresh cache holds no matching message', async () => {
    const now = new Date().toISOString();
    for (const folder of ['inbox', 'sent'] as const) {
      cache.core.setSyncState(folder, { lastSyncAt: now, newestId: null, resumePage: null });
      cache.core.setMeta(`folder_verified_at:${folder}`, now);
    }
    const h = await harness();
    const result = await h.callTool('ofw_list_messages', { view: 'brief' });
    await h.close();
    expect(result.isError).toBeFalsy();
    expect(briefData(result)).toEqual(['-- none']);
  });
});

describe('brief notes (the library contract, pinned on the served tool)', () => {
  it('a page past the end says "-- none" and that it is a slice', async () => {
    cache.core.upsertMessage(sampleMessageRow({ id: 1, folder: 'inbox', subject: 'Only one', fromUser: 'Parent B', sentAt: '2026-09-04T09:30:00', recipients: [], listData: { read: true } }));
    const h = await harness();
    const result = await h.callTool('ofw_list_messages', { view: 'brief', size: 1, page: 5 });
    await h.close();
    expect(briefData(result)).toEqual(['-- none', '-- 0 of 1 shown']);
  });

  it('a long subject is cut, never the date or the status', async () => {
    cache.core.upsertMessage(sampleMessageRow({ id: 1, folder: 'sent', subject: 'x'.repeat(300), fromUser: '', sentAt: '2026-09-04T10:00:00', listData: {} }));
    const h = await harness();
    const result = await h.callTool('ofw_list_messages', { view: 'brief' });
    await h.close();
    const [line] = briefData(result);
    expect(line.length).toBe(BRIEF_MAX);
    expect(line).toMatch(/^x+… — 2026-09-04T10:00:00-04:00 — sent$/);
  });
});

describe('ofw_list_events view "brief"', () => {
  const CALENDAR = {
    calendarItems: [
      { id: 1, type: 'TRANSITION', allDay: false, startDate: { dateTime: '2026-09-04T12:00:00' }, transitionStartParent: { userId: 101, name: 'Parent A' }, transitionEndParent: { userId: 202, name: 'Parent B' } },
      { id: 1, type: 'TRANSITION', allDay: false, startDate: { dateTime: '2026-09-07T00:00:00' }, transitionStartParent: { userId: 202, name: 'Parent B' }, transitionEndParent: null },
      { id: 55, type: 'EVENT', allDay: false, title: 'Recital', startDate: { dateTime: '2026-09-05T17:00:00' }, endDate: { dateTime: '2026-09-05T18:00:00' } },
      { id: 56, type: 'EVENT', allDay: true, title: 'No school', startDate: { dateTime: '2026-09-06T00:00:00' } },
      { id: 57, type: 'CONNECTED_EVENT', allDay: false, startDate: {} },
      'junk',
    ],
    guardianData: { '2026-09-04': [{ guardianId: 101, type: 'SCHEDULE', id: 9 }] },
  };

  it('reads the detailed calendar and answers one line per item, never the custody grid', async () => {
    const spy = vi.spyOn(client, 'request').mockResolvedValue(CALENDAR);
    const h = await harness();
    const result = await h.callTool('ofw_list_events', { startDate: '2026-09-01', endDate: '2026-09-07', view: 'brief', timeZone: 'America/New_York' });
    await h.close();
    expect(spy).toHaveBeenCalledWith('GET', '/pub/v1/calendar/detailed?startDate=2026-09-01&endDate=2026-09-07');
    expect(expectBrief(briefData(result), 5)).toEqual([
      'Custody handoff to Parent B — 2026-09-04T12:00:00-04:00 — handoff',
      'Custody handoff — 2026-09-07T00:00:00-04:00 — handoff',
      'Recital — 2026-09-05T17:00:00-04:00 — event',
      'No school — 2026-09-06 — all day',
      '(untitled) — no date — outside calendar',
    ]);
  });

  it('honours the types filter', async () => {
    vi.spyOn(client, 'request').mockResolvedValue(CALENDAR);
    const h = await harness();
    const result = await h.callTool('ofw_list_events', { startDate: '2026-09-01', endDate: '2026-09-07', view: 'brief', types: ['EVENT'] });
    await h.close();
    expect(expectBrief(briefData(result), 2)[0]).toMatch(/^Recital — /);
  });

  it('answers "-- none" when the calendar holds nothing', async () => {
    vi.spyOn(client, 'request').mockResolvedValue({ calendarItems: [] });
    const h = await harness();
    const result = await h.callTool('ofw_list_events', { startDate: '2026-09-01', endDate: '2026-09-07', view: 'brief' });
    await h.close();
    expect(briefData(result)).toEqual(['-- none']);
  });

  it('escapes an event whose own title reads as a note, so it stays an item', async () => {
    vi.spyOn(client, 'request').mockResolvedValue({ calendarItems: [
      { id: 60, type: 'EVENT', allDay: true, title: '-- none', startDate: { dateTime: '2026-09-06T00:00:00' } },
    ] });
    const h = await harness();
    const result = await h.callTool('ofw_list_events', { startDate: '2026-09-01', endDate: '2026-09-07', view: 'brief' });
    await h.close();
    expect(briefData(result)).toEqual(['\\-- none — 2026-09-06 — all day']);
  });

  it('answers "-- none" when the types filter leaves nothing', async () => {
    vi.spyOn(client, 'request').mockResolvedValue(CALENDAR);
    const h = await harness();
    const result = await h.callTool('ofw_list_events', { startDate: '2026-09-01', endDate: '2026-09-07', view: 'brief', types: ['SCHEDULE'] });
    await h.close();
    expect(briefData(result)).toEqual(['-- none']);
  });
});

describe('calendarBriefLines', () => {
  it('answers no lines for a payload that is not a calendar', () => {
    expect(calendarBriefLines(null, 'America/New_York')).toEqual([]);
    expect(calendarBriefLines({ calendarItems: 'nope' }, 'America/New_York')).toEqual([]);
  });

  it('says "no date" for an item with no start, timed or all-day', () => {
    expect(calendarBriefLines({ calendarItems: [
      { type: 'EVENT', title: 'Camp' },
      { type: 'EVENT', title: 'Camp week', allDay: true, startDate: {} },
    ] }, 'America/New_York')).toEqual(['Camp — no date — event', 'Camp week — no date — all day']);
  });
});
