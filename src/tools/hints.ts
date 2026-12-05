import { mintMeta } from '@chrischall/mcp-utils/mint';
import { formatInstant, parseTimestampValue } from '../timestamps.js';

/**
 * Context-group hints, published on each tool as `_meta.mint` (mcp-host's
 * context-groups contract, held by `@chrischall/mcp-utils/mint`). Every OFW
 * tool is in the `family` group. No OFW tool takes a per-child argument, so no
 * hint here declares a `subject`.
 */
export const familyMeta = mintMeta('family');

/**
 * An OFW date or timestamp for a `view: "brief"` line's date slot. OFW-specific
 * on purpose (the library's `briefDate` keeps a date only): the brief lines
 * here have always carried the full instant, documented in the tool
 * descriptions as "sent time (ISO-8601)". A bare `YYYY-MM-DD` stays a date (an
 * all-day item has no time to invent), a naive wall clock is read in `tz` and
 * gains its offset, and anything else is `null` (the line then says "no date").
 */
export function briefDate(value: unknown, tz: string): string | null {
  if (typeof value !== 'string') return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const instant = parseTimestampValue('date', value, tz);
  return instant ? formatInstant(instant, tz).iso : null;
}
