import type { CacheStore, MessageRow } from '../cache/store.js';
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
}

export interface PendingUnreadReport {
  /** Every cached unread inbox message, before the cap. */
  pendingUnreadCount: number;
  /** True when `pendingUnread` holds only the newest PENDING_UNREAD_CAP. */
  pendingUnreadTruncated: boolean;
  /** Newest first, capped at PENDING_UNREAD_CAP. */
  pendingUnread: PendingUnreadHint[];
}

export function pendingUnreadHint(row: MessageRow): PendingUnreadHint {
  return { id: row.id, from: senderOf(row), subject: row.subject, sentAt: row.sentAt };
}

/** Build the `pendingUnread*` fields from the cache as it stands now. */
export async function pendingUnreadReport(cache: CacheStore): Promise<PendingUnreadReport> {
  const rows = await listUnreadInboxRows(cache);
  return {
    pendingUnreadCount: rows.length,
    pendingUnreadTruncated: rows.length > PENDING_UNREAD_CAP,
    pendingUnread: rows.slice(0, PENDING_UNREAD_CAP).map(pendingUnreadHint),
  };
}

/** The sync note line naming how many inbox messages are still unread. */
export function pendingUnreadNote(count: number): string {
  return `UNREAD INBOX: ${count} message${count === 1 ? ' is' : 's are'} still unread on OurFamilyWizard (pendingUnread lists ${count === 1 ? 'it' : 'them'}, however long ago ${count === 1 ? 'it was' : 'they were'} first synced). newUnreadInbox lists only those first cached by THIS call. Reading one with ofw_get_message(id) marks it read.`;
}
