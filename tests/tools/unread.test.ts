import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { OFWCache } from '../../src/cache/node.js';
import {
  formatAge, oldestUnreadNote, OLDEST_UNREAD_THRESHOLD_HOURS, pendingUnreadReport, summarizeUnreadSent, unreadAgeFields, unreadByOf, unreadForOf,
  unreadSentNote, unreadSentSummary,
} from '../../src/tools/unread.js';
import { sampleMessageRow } from '../_fixtures.js';

// Unread age (issue #479). DISPLAY_TZ defaults to America/New_York, so the
// naive sentAt values below are New York wall clock.
const NOW = Date.parse('2026-12-12T14:28:00Z'); // 9:28 AM EST

let cache: OFWCache;
beforeEach(() => { cache = OFWCache.open(':memory:'); });
afterEach(() => { cache.close(); vi.restoreAllMocks(); });

const unread = (id: number, sentAt: string, extra: Record<string, unknown> = {}) => sampleMessageRow({
  id, folder: 'inbox', subject: `S${id}`, fromUser: '', sentAt, body: null, fetchedBodyAt: null, recipients: [],
  listData: { read: false, author: { name: 'Parent B' } }, ...extra,
});

describe('formatAge', () => {
  it('uses minutes under an hour, hours under three days, then days and hours', () => {
    expect(formatAge(-5_000)).toBe('0m');
    expect(formatAge(59 * 60_000)).toBe('59m');
    expect(formatAge(41 * 3_600_000 + 5 * 60_000)).toBe('41h');
    expect(formatAge(71 * 3_600_000)).toBe('71h');
    expect(formatAge(74 * 3_600_000)).toBe('3d 2h');
  });
});

describe('unreadForOf', () => {
  it('measures from sentAt in DISPLAY_TZ, and is null when sentAt cannot be placed', () => {
    // 12/10 4:28 PM EST → 12/12 9:28 AM EST is 41 hours.
    expect(unreadForOf('2026-12-10T16:28:00', NOW)).toBe('41h');
    expect(unreadForOf('sometime', NOW)).toBeNull();
  });
});

describe('oldestUnreadNote', () => {
  it('names the oldest message once it has waited past the threshold', () => {
    const rows = [unread(2, '2026-12-12T09:00:00'), unread(1, '2026-12-10T16:28:00')];
    expect(oldestUnreadNote(rows, NOW)).toBe('OLDEST UNREAD: "S1" from Parent B, sent 41h ago (Thu, Dec 10, 2026, 4:28 PM EST), is still unread on OurFamilyWizard (id 1).');
  });

  it('omits the sender when none is known', () => {
    const row = unread(1, '2026-12-10T16:28:00', { listData: { read: false } });
    expect(oldestUnreadNote([row], NOW)).toMatch(/^OLDEST UNREAD: "S1", sent 41h ago/);
  });

  it('says nothing when nothing is unread, nothing is that old, or the time is unreadable', () => {
    expect(oldestUnreadNote([], NOW)).toBeUndefined();
    const recent = NOW - (OLDEST_UNREAD_THRESHOLD_HOURS * 3_600_000 - 60_000);
    expect(oldestUnreadNote([unread(1, new Date(recent).toISOString())], NOW)).toBeUndefined();
    expect(oldestUnreadNote([unread(1, 'sometime')], NOW)).toBeUndefined();
  });
});

describe('unreadAgeFields / pendingUnreadReport', () => {
  it('reports firstSeenByServerAt from the cache, and null for a row cached before it was recorded', async () => {
    cache.core.upsertMessage(unread(1, '2026-12-10T16:28:00'));
    cache.core.upsertMessage(unread(2, '2026-12-12T09:00:00'));
    // Simulate a pre-v4 row: the column exists but was never written.
    vi.spyOn(cache, 'getFirstCachedAt').mockResolvedValue([{ id: 1, firstCachedAt: null }, { id: 2, firstCachedAt: '2026-12-12T14:05:00.000Z' }]);
    const rows = [cache.core.getMessage(2)!, cache.core.getMessage(1)!];
    const ages = await unreadAgeFields(cache, rows, NOW);
    expect(ages.get(1)).toEqual({ unreadFor: '41h', firstSeenByServerAt: null });
    expect(ages.get(2)).toEqual({ unreadFor: '28m', firstSeenByServerAt: '2026-12-12T14:05:00.000Z' });

    const report = await pendingUnreadReport(cache, NOW);
    expect(report.pendingUnread.map((p) => [p.id, p.unreadFor, p.firstSeenByServerAt])).toEqual([
      [2, '28m', '2026-12-12T14:05:00.000Z'],
      [1, '41h', null],
    ]);
    expect(report.oldestUnreadNote).toMatch(/^OLDEST UNREAD: "S1"/);
  });

  it('carries no oldestUnreadNote when nothing has waited past the threshold', async () => {
    cache.core.upsertMessage(unread(2, '2026-12-12T09:00:00'));
    const report = await pendingUnreadReport(cache, NOW);
    expect(report.pendingUnreadCount).toBe(1);
    expect(report).not.toHaveProperty('oldestUnreadNote');
  });
});

describe('unread sent (#482)', () => {
  const sent = (id: number, recipients: Array<{ name: string; viewedAt: string | null }>) => sampleMessageRow({
    id, folder: 'sent', recipients: recipients.map((r) => ({ userId: 2, ...r })),
  });

  it('unreadByOf lists the recipients with no view time', () => {
    expect(unreadByOf(sent(1, [{ name: 'A', viewedAt: null }, { name: 'B', viewedAt: '2026-12-01T00:00:00' }]))).toEqual(['A']);
    expect(unreadByOf(sent(1, []))).toEqual([]);
  });

  it('summarizeUnreadSent counts a message once per recipient, largest first, ties by name', () => {
    const summary = summarizeUnreadSent([
      sent(1, [{ name: 'B', viewedAt: null }, { name: 'B', viewedAt: null }]),
      sent(2, [{ name: 'A', viewedAt: null }]),
      sent(3, [{ name: 'C', viewedAt: null }, { name: 'A', viewedAt: null }]),
      sent(4, [{ name: 'A', viewedAt: '2026-12-01T00:00:00' }]),
    ]);
    expect(summary.unreadSentCount).toBe(3);
    expect(Object.entries(summary.unreadSentByRecipient)).toEqual([['A', 2], ['B', 1], ['C', 1]]);
  });

  it('unreadSentSummary reads every cached sent message and nothing else', async () => {
    for (let i = 1; i <= 60; i++) cache.core.upsertMessage(sent(i, [{ name: 'Co-parent', viewedAt: null }]));
    cache.core.upsertMessage(unread(100, '2026-12-12T09:00:00'));
    expect(await unreadSentSummary(cache)).toEqual({ unreadSentCount: 60, unreadSentByRecipient: { 'Co-parent': 60 } });
  });

  it('unreadSentNote is singular for one message', () => {
    expect(unreadSentNote({ unreadSentCount: 1, unreadSentByRecipient: { 'Co-parent': 1 } }))
      .toMatch(/^UNREAD SENT: 1 sent message has not been opened by at least one recipient \(by recipient: Co-parent 1\)\./);
  });
});
