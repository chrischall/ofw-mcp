import type { CacheStore, MessageRow } from '../cache/store.js';
import { displayTimeZone, formatInstant, parseTimestampValue } from '../timestamps.js';
import { deriveRead } from './_shared.js';
import { senderOf } from './project.js';

/**
 * Every unread inbox message, from the CACHE alone (issue #475).
 *
 * A sync used to report only what it cached on that call (`newMessages`,
 * `newUnreadInbox`). An inbox message an EARLIER sync cached unread — without
 * its body, because fetching the body is what marks it read — never appeared
 * in a later sync's response while it stayed unread. A real message went
 * unreported that way for about 41 hours: the caller read each sync's
 * new-this-call fields as the whole unread picture.
 *
 * So every sync now also reports the whole set, however old. It is derived
 * here from the cache with no request at all: nothing in this module can fetch
 * a body, so nothing in it can stamp a "First Viewed" time. The set is the
 * rows `isUnreadInbox` would match (`folder === 'inbox' && !deriveRead`),
 * narrowed first in SQL to inbox rows never opened (`fetched_body_at IS NULL`)
 * — an opened inbox body always counts as read, so that is a safe superset —
 * then by `deriveRead` itself, so a message read in the web app (the list
 * `read` flag) or with a recorded view time drops out.
 */
export async function listUnreadInboxRows(cache: CacheStore): Promise<MessageRow[]> {
  const unopened = await cache.listMessages({ folder: 'inbox', unopenedInboxOnly: true, page: 1, size: 100_000 });
  return unopened.filter((row) => !deriveRead(row));
}

/** Ids of every cached unread inbox message (see {@link listUnreadInboxRows}). */
export async function unreadInboxIds(cache: CacheStore): Promise<number[]> {
  return (await listUnreadInboxRows(cache)).map((row) => row.id);
}

/** The most entries one sync response lists in `pendingUnread`. */
export const PENDING_UNREAD_CAP = 50;

/**
 * One still-unread inbox message as a sync reports it. Subject, sender and
 * time only — NEVER a body or a preview, so a no-read day has nothing to
 * withhold here and the entry cannot disclose what the message says.
 */
export interface PendingUnreadHint {
  id: number;
  from: string | null;
  subject: string;
  sentAt: string;
  /** How long since it was SENT, e.g. "41h" (issue #479); null if sentAt is unreadable. */
  unreadFor: string | null;
  /** When this server first cached it; null for rows cached before schema v4. */
  firstSeenByServerAt: string | null;
}

export interface PendingUnreadReport {
  /** Every cached unread inbox message, before the cap. */
  pendingUnreadCount: number;
  /** True when `pendingUnread` holds only the newest PENDING_UNREAD_CAP. */
  pendingUnreadTruncated: boolean;
  /** Newest first, capped at PENDING_UNREAD_CAP. */
  pendingUnread: PendingUnreadHint[];
  /** The OLDEST UNREAD note line, when the oldest is past the threshold. */
  oldestUnreadNote?: string;
}

/** The instant a message was sent (sentAt is OFW's naive wall clock in DISPLAY_TZ). */
function sentInstant(sentAt: string): Date | null {
  return parseTimestampValue('sentAt', sentAt, displayTimeZone());
}

/**
 * Elapsed time as a short label: minutes under an hour, hours under three
 * days ("41h" — the scale on which an unanswered co-parent message matters),
 * then days and hours. A future time (clock skew) reads as "0m".
 */
export function formatAge(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 72) return `${hours}h`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** How long a message has waited since it was sent, or null when sentAt cannot be placed. */
export function unreadForOf(sentAt: string, now: number): string | null {
  const instant = sentInstant(sentAt);
  return instant === null ? null : formatAge(now - instant.getTime());
}

/**
 * The age fields for unread inbox rows (issue #479): `unreadFor` from sentAt —
 * what a person cares about — and `firstSeenByServerAt` from when this cache
 * first stored the row. Rows cached before that was recorded get null, never
 * a guess. One cache query for the whole batch.
 */
export async function unreadAgeFields(
  cache: CacheStore,
  rows: MessageRow[],
  now: number,
): Promise<Map<number, { unreadFor: string | null; firstSeenByServerAt: string | null }>> {
  const firstSeen = new Map((await cache.getFirstCachedAt(rows.map((r) => r.id))).map((r) => [r.id, r.firstCachedAt]));
  return new Map(rows.map((row) => [row.id, {
    unreadFor: unreadForOf(row.sentAt, now),
    firstSeenByServerAt: firstSeen.get(row.id) ?? null,
  }]));
}

/** Past this, the oldest unread message is called out in the sync note. */
export const OLDEST_UNREAD_THRESHOLD_HOURS = 12;

/** The OLDEST UNREAD note line, or undefined when nothing is that old. */
export function oldestUnreadNote(rows: MessageRow[], now: number): string | undefined {
  const oldest = rows.at(-1);
  if (oldest === undefined) return undefined;
  const instant = sentInstant(oldest.sentAt);
  if (instant === null || now - instant.getTime() < OLDEST_UNREAD_THRESHOLD_HOURS * 3_600_000) return undefined;
  const from = senderOf(oldest);
  return `OLDEST UNREAD: "${oldest.subject}"${from === null ? '' : ` from ${from}`}, sent ${formatAge(now - instant.getTime())} ago (${formatInstant(instant).display}), is still unread on OurFamilyWizard (id ${oldest.id}).`;
}

/** Build the `pendingUnread*` fields from the cache as it stands now. */
export async function pendingUnreadReport(cache: CacheStore, now: number = Date.now()): Promise<PendingUnreadReport> {
  // Newest first, so the last row is the oldest unread message.
  const rows = await listUnreadInboxRows(cache);
  const shown = rows.slice(0, PENDING_UNREAD_CAP);
  const ages = await unreadAgeFields(cache, shown, now);
  const oldest = oldestUnreadNote(rows, now);
  return {
    pendingUnreadCount: rows.length,
    pendingUnreadTruncated: rows.length > PENDING_UNREAD_CAP,
    pendingUnread: shown.map((row) => ({
      id: row.id, from: senderOf(row), subject: row.subject, sentAt: row.sentAt, ...ages.get(row.id)!,
    })),
    ...(oldest !== undefined ? { oldestUnreadNote: oldest } : {}),
  };
}

/** The sync note line naming how many inbox messages are still unread. */
export function pendingUnreadNote(count: number): string {
  return `UNREAD INBOX: ${count} message${count === 1 ? ' is' : 's are'} still unread on OurFamilyWizard (pendingUnread lists ${count === 1 ? 'it' : 'them'}, however long ago ${count === 1 ? 'it was' : 'they were'} first synced). newUnreadInbox lists only those first cached by THIS call. Reading one with ofw_get_message(id) marks it read.`;
}

/**
 * The recipients who have not viewed a SENT message — the one rule
 * `ofw_get_unread_sent` lists by, and the one every unread-sent count uses
 * (issue #482), so a count and the list it summarises can never disagree.
 * A recipient with no recorded view time counts as not having viewed it.
 */
export function unreadByOf(row: Pick<MessageRow, 'recipients'>): string[] {
  return row.recipients.filter((r) => r.viewedAt === null).map((r) => r.name);
}

export interface UnreadSentSummary {
  /** Cached sent messages with at least one recipient who has not viewed them. */
  unreadSentCount: number;
  /**
   * Per recipient name, how many of those messages that recipient has not
   * viewed — so the co-parent's count stands apart from stale ones (a child
   * or the parenting coordinator on an old thread). Largest count first.
   */
  unreadSentByRecipient: Record<string, number>;
}

/** Count unread-sent messages over the rows given (see {@link unreadByOf}). */
export function summarizeUnreadSent(rows: Array<Pick<MessageRow, 'recipients'>>): UnreadSentSummary {
  let unreadSentCount = 0;
  const byName = new Map<string, number>();
  for (const row of rows) {
    const names = new Set(unreadByOf(row));
    if (names.size === 0) continue;
    unreadSentCount += 1;
    for (const name of names) byName.set(name, (byName.get(name) ?? 0) + 1);
  }
  const ordered = [...byName].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  return { unreadSentCount, unreadSentByRecipient: Object.fromEntries(ordered) };
}

/**
 * The unread-sent counts over EVERY cached sent message, from the cache alone:
 * no request, no body fetched, nothing marked read. A sent message's view
 * times belong to its recipients, so reading them here cannot stamp anything.
 */
export async function unreadSentSummary(cache: CacheStore): Promise<UnreadSentSummary> {
  return summarizeUnreadSent(await cache.listMessages({ folder: 'sent', page: 1, size: 100_000 }));
}

/** The sync note line naming how many sent messages a recipient has not opened. */
export function unreadSentNote(summary: UnreadSentSummary): string {
  const n = summary.unreadSentCount;
  const by = Object.entries(summary.unreadSentByRecipient).map(([name, count]) => `${name} ${count}`).join(', ');
  return `UNREAD SENT: ${n} sent message${n === 1 ? ' has' : 's have'} not been opened by at least one recipient (by recipient: ${by}). ofw_get_unread_sent lists them. These counts come from cached view times, which move only when a sync refreshes the sent folder.`;
}
