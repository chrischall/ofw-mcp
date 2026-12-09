import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { OFWClient } from '../client.js';
import { jsonResponse, jsonText, requestWrite, textResponse, UnconfirmedWriteError, unconfirmedWriteResponse } from './_shared.js';
import { CONFIRM_NOTE, confirmTokenParam, confirmWrite, stateRevision } from './_confirm.js';
import { getAttachmentsDir, getCalendarWritesAllowed } from '../config.js';
import { parseLenient } from '@chrischall/mcp-utils';
import { blobStoreFromEnv } from '@chrischall/mcp-utils/export';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { NodeAttachmentIO, resolveSaveDest, type AttachmentIO } from './attachments.js';
import { buildCalendarIcs, CALENDAR_ITEM_TYPES, filterCalendarTypes } from './calendar-ics.js';
import { formatInstant, resolveTimeZoneArg } from '../timestamps.js';
import { briefLine, briefResult, isRecord } from '@chrischall/mcp-utils';
import { briefDate, familyMeta } from './hints.js';

// OFW's real event-write API (reverse-engineered from the web app bundle):
//   POST   /pub/v3/events                       create — 201 with the full event
//   GET    /pub/v3/events/{eventRecurrenceId}   detail
//   PUT    /pub/v3/events/{eventRecurrenceId}   update — full payload, not a patch
//   DELETE /pub/v3/events/{eventRecurrenceId}?includeFuture=<bool>
// The id in every URL is `eventRecurrenceId` — the same value calendar
// listings expose as `id`. (`eventId` in the response is a different,
// internal identifier; never put it in a URL.)
// Payload gotchas: dates are `YYYY-MM-DD` with separate `HH:mm` times;
// privacy is `publicFlag` (true = shared with co-parent); parent ids must be
// OMITTED when unset — the web form's "0" placeholders draw a 409
// "Must be a parent" from the API.

const ofwDate = z.looseObject({ dateTime: z.string() });
const userRef = z.looseObject({ userId: z.number() });
const eventDetailSchema = z.looseObject({
  eventRecurrenceId: z.number(),
  title: z.string(),
  allDay: z.boolean(),
  publicFlag: z.boolean(),
  startDate: ofwDate,
  endDate: ofwDate,
  location: z.string().nullish(),
  notes: z.string().nullish(),
  reminderMinutes: z.number().nullish(),
  children: z.array(userRef).nullish(),
  eventParent: userRef.nullish(),
  dropOffParent: userRef.nullish(),
  pickUpParent: userRef.nullish(),
});
type EventDetail = z.output<typeof eventDetailSchema>;

const eventWriteFields = {
  startDate: z.string().describe('Start date YYYY-MM-DD'),
  endDate: z.string().describe('End date YYYY-MM-DD (default: startDate)').optional(),
  startTime: z.string().describe('Start time HH:mm, 24-hour (required unless allDay)').optional(),
  endTime: z.string().describe('End time HH:mm, 24-hour (required unless allDay)').optional(),
  allDay: z.boolean().optional(),
  privateEvent: z.boolean().describe('true = visible only to you; default false = shared with co-parent').optional(),
  location: z.string().optional(),
  notes: z.string().optional(),
  reminderMinutes: z.number().int().min(0).optional(),
  children: z.array(z.number()).describe('Child userIds to tag (see ofw_get_profile)').optional(),
  eventParentId: z.number().describe("userId of the parent the event is 'for'").optional(),
  dropOffParentId: z.number().describe('userId of the drop-off parent').optional(),
  pickUpParentId: z.number().describe('userId of the pick-up parent').optional(),
};

interface EventWriteArgs {
  title: string;
  startDate: string;
  endDate?: string;
  startTime?: string;
  endTime?: string;
  allDay?: boolean;
  privateEvent?: boolean;
  location?: string;
  notes?: string;
  reminderMinutes?: number;
  children?: number[];
  eventParentId?: number;
  dropOffParentId?: number;
  pickUpParentId?: number;
}

function buildEventPayload(a: EventWriteArgs): Record<string, unknown> {
  const allDay = a.allDay ?? false;
  if (!allDay && (!a.startTime || !a.endTime)) {
    throw new Error('startTime and endTime (HH:mm) are required unless allDay is true');
  }
  const payload: Record<string, unknown> = {
    title: a.title,
    startDate: a.startDate,
    endDate: a.endDate ?? a.startDate,
    // The web form always sends times; for all-day events it uses 01:00/02:00
    // placeholders that OFW ignores.
    startTime: a.startTime ?? '01:00',
    endTime: a.endTime ?? '02:00',
    allDay,
    publicFlag: !(a.privateEvent ?? false),
  };
  if (a.location) payload.location = a.location;
  if (a.notes) payload.notes = a.notes;
  if (a.reminderMinutes !== undefined) payload.reminderMinutes = String(a.reminderMinutes);
  // Omitted `children` PRESERVES existing tags on PUT; an explicit [] CLEARS
  // them (verified live 2026-07-13) — so send the array whenever it's defined.
  if (a.children !== undefined) payload.children = a.children;
  if (a.eventParentId !== undefined) payload.eventParentId = String(a.eventParentId);
  if (a.dropOffParentId !== undefined) payload.dropOffParentId = String(a.dropOffParentId);
  if (a.pickUpParentId !== undefined) payload.pickUpParentId = String(a.pickUpParentId);
  return payload;
}

// Map a detail response back onto write-args so ofw_update_event can send the
// full payload OFW's PUT expects while the caller only names the changes.
function detailToWriteArgs(d: EventDetail): EventWriteArgs {
  const [startDate, startClock] = d.startDate.dateTime.split('T');
  const [endDate, endClock] = d.endDate.dateTime.split('T');
  return {
    title: d.title,
    startDate,
    endDate,
    startTime: (startClock ?? '01:00:00').slice(0, 5),
    endTime: (endClock ?? '02:00:00').slice(0, 5),
    allDay: d.allDay,
    privateEvent: !d.publicFlag,
    location: d.location ?? undefined,
    notes: d.notes ?? undefined,
    reminderMinutes: d.reminderMinutes ?? undefined,
    // Untagged (nullish or empty) → undefined, so the merged PUT omits the
    // field (omission preserves; only a CALLER-supplied [] should clear).
    children: d.children?.length ? d.children.map((c) => c.userId) : undefined,
    eventParentId: d.eventParent?.userId,
    dropOffParentId: d.dropOffParent?.userId,
    pickUpParentId: d.pickUpParent?.userId,
  };
}

const SHARED = 'shared with co-parent';
const PRIVATE = 'private (only you)';

/**
 * The human-readable form of an event for a confirmation preview: the fields
 * a person checks (title, when, where, who sees it), with tagged users named
 * wherever OFW's own event detail named them. An id OFW gave no name for is
 * reported with `name: null` — never an invented one.
 */
function describeEvent(a: EventWriteArgs, names: ReadonlyMap<number, string> = new Map()): Record<string, unknown> {
  const who = (id: number) => ({ userId: id, name: names.get(id) ?? null });
  const out: Record<string, unknown> = {
    title: a.title,
    startDate: a.startDate,
    endDate: a.endDate ?? a.startDate,
    ...(a.allDay ? { allDay: true } : { startTime: a.startTime, endTime: a.endTime }),
    visibility: a.privateEvent ? PRIVATE : SHARED,
  };
  if (a.location) out.location = a.location;
  if (a.notes) out.notes = a.notes;
  if (a.children !== undefined) out.children = a.children.map((id) => who(id));
  if (a.eventParentId !== undefined) out.eventParent = who(a.eventParentId);
  if (a.dropOffParentId !== undefined) out.dropOffParent = who(a.dropOffParentId);
  if (a.pickUpParentId !== undefined) out.pickUpParent = who(a.pickUpParentId);
  return out;
}

/** userId → name for every tagged person the event detail names. */
function namesIn(d: EventDetail): Map<number, string> {
  const names = new Map<number, string>();
  for (const ref of [...(d.children ?? []), d.eventParent, d.dropOffParent, d.pickUpParent]) {
    const name = (ref as { name?: unknown } | null | undefined)?.name;
    if (ref && typeof name === 'string' && name) names.set(ref.userId, name);
  }
  return names;
}

const calendarRangeFields = {
  startDate: z.string().describe('Start date YYYY-MM-DD'),
  endDate: z.string().describe('End date YYYY-MM-DD'),
  types: z.array(z.enum(CALENDAR_ITEM_TYPES)).describe('Keep only these: EVENT, CONNECTED_EVENT (from a subscribed outside calendar), TRANSITION (custody handoffs; in .ics they become "Parenting time" periods), SCHEDULE (the per-day custody grid, JSON only). Default: everything').optional(),
  timeZone: z.string().describe("IANA zone of the user's OFW account, e.g. America/Chicago. OFW reports wall-clock times with no zone; this is the zone they are read and shown in. Default: the server's DISPLAY_TZ").optional(),
};

// GET /pub/v1/calendar/detailed, verified live 2026-10-28. Loose and lenient:
// only what the .ics builder reads, so a drift warns on stderr instead of
// quietly yielding an empty calendar. (The basic variant is a different shape
// and is passed through unvalidated, as it always was.)
const detailedCalendarSchema = z.looseObject({
  calendarItems: z.array(z.looseObject({ type: z.string(), startDate: z.looseObject({ dateTime: z.string() }) })),
});

async function readDetailedCalendar(client: OFWClient, startDate: string, endDate: string): Promise<unknown> {
  const path = `/pub/v1/calendar/detailed?startDate=${encodeURIComponent(startDate)}&endDate=${encodeURIComponent(endDate)}`;
  return parseLenient(detailedCalendarSchema, await client.request('GET', path), { label: 'ofw-mcp', context: 'GET /pub/v1/calendar/detailed' });
}

/** Detail reads one ofw_list_events call may spend to answer `visibility`. */
export const MAX_VISIBILITY_LOOKUPS = 100;
const VISIBILITY_CONCURRENCY = 5;

/**
 * Who can see each EVENT in a detailed calendar read. Neither calendar list
 * endpoint carries privacy (verified live 2026-12-09: the detailed EVENT item
 * has id/title/dates/parent/children/conflict/repeating/emailImport and no
 * flag), so it costs one GET /pub/v3/events/{id} per event — a plain read that
 * marks nothing. An event whose detail could not be read, or past the lookup
 * cap, is reported `visibility: null` and is NEVER dropped by a filter: a
 * filtered list that silently lost the events it could not check would read
 * as "these are all of them".
 */
async function withVisibility(client: OFWClient, data: unknown, want: 'show' | 'private' | 'shared'): Promise<unknown> {
  if (!isRecord(data) || !Array.isArray(data.calendarItems)) return data;
  const events = data.calendarItems.filter((i): i is Record<string, unknown> => isRecord(i) && i.type === 'EVENT' && typeof i.id === 'number');
  const toCheck = events.slice(0, MAX_VISIBILITY_LOOKUPS);
  const found = new Map<unknown, 'private' | 'shared' | null>();
  for (let i = 0; i < toCheck.length; i += VISIBILITY_CONCURRENCY) {
    await Promise.all(toCheck.slice(i, i + VISIBILITY_CONCURRENCY).map(async (ev) => {
      let v: 'private' | 'shared' | null = null;
      try {
        const d = await client.request('GET', `/pub/v3/events/${encodeURIComponent(String(ev.id))}`);
        if (isRecord(d) && typeof d.publicFlag === 'boolean') v = d.publicFlag ? 'shared' : 'private';
      } catch { /* reported as unknown below */ }
      found.set(ev, v);
    }));
  }
  const items: unknown[] = [];
  for (const item of data.calendarItems) {
    if (!events.includes(item as Record<string, unknown>)) {
      if (want === 'show') items.push(item);
      continue;
    }
    const visibility = found.get(item) ?? null;
    if (want === 'show' || visibility === null || visibility === want) items.push({ ...(item as Record<string, unknown>), visibility });
  }
  const unknown = events.filter((e) => (found.get(e) ?? null) === null).length;
  const counts = { private: 0, shared: 0 };
  for (const v of found.values()) if (v) counts[v]++;
  const notes: string[] = [];
  if (events.length > MAX_VISIBILITY_LOOKUPS) notes.push(`Only the first ${MAX_VISIBILITY_LOOKUPS} of ${events.length} events were checked; narrow the date range for the rest.`);
  if (unknown) notes.push(`${unknown} event(s) have visibility null (not checked or unreadable)${want === 'show' ? '' : ' and are kept in the list, not filtered out'}.`);
  if (want !== 'show') notes.push(`Only ${want} events are listed; custody handoffs, outside-calendar events and the custody grid are left out.`);
  return {
    visibility: { privateEvents: counts.private, sharedEvents: counts.shared, unknown, ...(notes.length ? { note: notes.join(' ') } : {}) },
    ...data,
    calendarItems: items,
    ...(want === 'show' ? {} : { guardianData: undefined }),
  };
}

// The JSON block every .ics delivery leads with. Counts come first, so a reader
// that stops early still learns what the calendar holds and what it dropped.
function icsSummary(
  built: ReturnType<typeof buildCalendarIcs>,
  args: { startDate: string; endDate: string; types?: readonly string[] },
  timeZone: string,
) {
  return {
    format: 'ics',
    events: built.counts.events,
    custodyPeriods: built.counts.custodyPeriods,
    omittedCount: built.counts.omitted,
    startDate: args.startDate,
    endDate: args.endDate,
    timeZone,
    ...(args.types?.length ? { types: args.types } : {}),
    ...(built.omitted.length ? { omitted: built.omitted } : {}),
    snapshot: 'Static: it does not update when OurFamilyWizard changes. Re-importing a later export updates events in place.',
  };
}

/**
 * The calendar as brief lines (`view: "brief"`, the context-group canonical
 * whats-on): one line per item of `calendarItems`, in OFW's order. The
 * `guardianData` custody grid is not an item list and is never included.
 */
export function calendarBriefLines(data: unknown, timeZone: string): string[] {
  const items = isRecord(data) && Array.isArray(data.calendarItems) ? data.calendarItems : [];
  return items.filter(isRecord).map((item) => {
    const start = isRecord(item.startDate) ? item.startDate.dateTime : undefined;
    if (item.type === 'TRANSITION') {
      const to = isRecord(item.transitionEndParent) ? item.transitionEndParent.name : undefined;
      return briefLine({ title: typeof to === 'string' && to ? `Custody handoff to ${to}` : 'Custody handoff', date: briefDate(start, timeZone), status: 'handoff' });
    }
    const title = typeof item.title === 'string' ? item.title : '';
    if (item.allDay === true) {
      return briefLine({ title, date: briefDate(typeof start === 'string' ? start.slice(0, 10) : undefined, timeZone), status: 'all day' });
    }
    return briefLine({ title, date: briefDate(start, timeZone), status: item.type === 'CONNECTED_EVENT' ? 'outside calendar' : 'event' });
  });
}

export function registerCalendarTools(
  server: McpServer,
  client: OFWClient,
  attachmentIO: AttachmentIO = new NodeAttachmentIO(),
): void {
  // Calendar writes land on the court-visible record with no draft stage, but
  // events are reversible — 'all' mode, or 'drafts' + OFW_CALENDAR_WRITES=true.
  const allowWrites = getCalendarWritesAllowed();

  server.registerTool('ofw_list_events', {
    _meta: familyMeta('whats-on', {
      canonical: true,
      when: { start: 'startDate', end: 'endDate' },
      aliases: ['custody', 'parenting time', 'calendar', 'schedule', 'pickup', 'drop off', 'handoff', 'kids'],
    }),
    description: "List OurFamilyWizard calendar items in a date range: events, connected (subscribed outside-calendar) events, custody handoffs (TRANSITION) and the per-day custody grid (guardianData, type SCHEDULE). Pass `types` to keep only some of them — the custody grid is most of a response's weight, so leave SCHEDULE out unless you need who-has-the-children per day. Times are OFW wall clock in the account's zone, rendered with an offset in `timeZone` (default: the server's DISPLAY_TZ). format:\"ics\" returns an iCalendar (.ics) text you can show or save — events, all-day events, and each custody period as a \"Parenting time\" event — after a short JSON summary of what was included and what was left out. To get a file or download link instead, use ofw_save_calendar_ics. The listing does not say whether an event is private or shared with the co-parent: pass `visibility` for that.",
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: z.object({
      ...calendarRangeFields,
      detailed: z.boolean().describe('Return full event details (default false). Ignored for format:"ics", which always reads the detailed calendar').optional(),
      format: z.enum(['json', 'ics']).describe('json (default): the OFW payload. ics: a summary block, then the iCalendar text').optional(),
      visibility: z.enum(['show', 'private', 'shared']).describe(`Who can see each event (OurFamilyWizard's private/shared setting), which the calendar listing itself does not carry: show = add visibility ("private" | "shared" | null) to every event; private / shared = list only those events. Costs one read per event (at most ${MAX_VISIBILITY_LOOKUPS}); marks nothing. JSON only — not with format:"ics" or view:"brief". To share a private event use ofw_update_event with privateEvent:false`).optional(),
      view: z.enum(['full', 'brief']).describe('full (default): the response `format` asks for. brief: one line per calendar item (the custody grid is never included), inside an untrusted-data envelope ({untrusted_content, note, data: string[]}) — title — start (ISO-8601, a bare date for all-day items) — event|all day|outside calendar|handoff; a title starting with "-- " or "\\" gains one leading "\\"; an empty range answers "-- none". Overrides format and detailed').optional(),
    }),
  }, async (args) => {
    const timeZone = resolveTimeZoneArg(args.timeZone);
    if (args.visibility) {
      if (args.view === 'brief' || args.format === 'ics') {
        throw new Error('visibility works with the JSON listing only; leave out view:"brief" and format:"ics".');
      }
      const data = filterCalendarTypes(await readDetailedCalendar(client, args.startDate, args.endDate), args.types);
      return jsonResponse(await withVisibility(client, data, args.visibility), timeZone);
    }
    if (args.view === 'brief') {
      const data = filterCalendarTypes(await readDetailedCalendar(client, args.startDate, args.endDate), args.types);
      return briefResult(calendarBriefLines(data, timeZone), {
        whoWrote: 'Event titles and parent names are written by your co-parent, other OurFamilyWizard users or an outside calendar.',
      });
    }
    const ics = args.format === 'ics';
    const raw = await (ics || args.detailed
      ? readDetailedCalendar(client, args.startDate, args.endDate)
      : client.request('GET', `/pub/v1/calendar/basic?startDate=${encodeURIComponent(args.startDate)}&endDate=${encodeURIComponent(args.endDate)}`));
    const data = filterCalendarTypes(raw, args.types);
    if (ics) {
      const built = buildCalendarIcs(data, { timeZone });
      return {
        content: [
          { type: 'text' as const, text: jsonText(icsSummary(built, args, timeZone), timeZone) },
          { type: 'text' as const, text: built.ics },
        ],
      };
    }
    return jsonResponse(data, timeZone);
  });

  // File delivery lives on its own tool so ofw_list_events stays read-only:
  // hosts auto-approve a read, and a tool that MAY write a file is not one.
  server.registerTool('ofw_save_calendar_ics', {
    _meta: familyMeta('other'),
    description: "Save an OurFamilyWizard date range as an iCalendar (.ics) file the user can import into Google, Apple or Outlook calendar — events, all-day events, and each custody period as a \"Parenting time\" event (OFW's own export leaves the parenting schedule out). Same filters as ofw_list_events. On a hosted connector the file is uploaded and you get a private download link that expires (default 1 hour); locally it is written inside the attachments directory (OFW_ATTACHMENTS_DIR, default ~/Downloads/ofw-mcp) and you get its path. Never overwrites an existing file. The file is a snapshot: it does not update when OFW changes, and re-importing a later export updates events in place (stable UIDs).",
    // Additive: it adds a new local file (or a new uploaded object) and never
    // replaces one. Nothing reaches OFW.
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: z.object({
      ...calendarRangeFields,
      saveTo: z.string().describe('Local installs only: path or directory (trailing /) INSIDE the attachments directory; relative paths resolve against it. Default: <attachments dir>/ofw-calendar-<start>_<end>-<time>.ics. Ignored on a hosted connector').optional(),
      linkMinutes: z.number().int().min(1).max(1440).describe('Hosted connector only: how long the download link works, in minutes (default 60, max 1440)').optional(),
    }),
  }, async (args) => {
    const timeZone = resolveTimeZoneArg(args.timeZone);
    const data = filterCalendarTypes(await readDetailedCalendar(client, args.startDate, args.endDate), args.types);
    const now = new Date();
    const built = buildCalendarIcs(data, { timeZone, now });
    const summary = icsSummary(built, args, timeZone);
    const fileName = `ofw-calendar-${args.startDate}_${args.endDate}-${now.toISOString().replace(/[-:]/g, '').slice(0, 15)}Z.ics`;

    // mcp-host hands a hosted child its blob store; its disk is the runner's,
    // which nobody can open, so the link is the deliverable there. A local
    // install has no blob store and writes to disk.
    const blob = blobStoreFromEnv();
    if (blob) {
      // The random segment keeps the link unguessable; the readable last
      // segment is the name a browser saves the download under.
      const key = `calendar/${randomUUID()}/${fileName}`;
      await blob.put(key, built.ics, 'text/calendar');
      const link = blob.signGetUrl(key, { ttlMs: (args.linkMinutes ?? 60) * 60_000 });
      return jsonResponse({
        delivered: 'link',
        url: link.url,
        expiresAt: formatInstant(new Date(link.expiresAtMs), timeZone).iso,
        ...summary,
        note: `Private link to the .ics — anyone holding it can download the file until it expires, so give it only to the user.${args.saveTo ? ' saveTo is ignored on a hosted connector.' : ''}`,
      }, timeZone);
    }
    if (!attachmentIO.supportsDisk) {
      return {
        content: [
          { type: 'text' as const, text: jsonText({ delivered: 'inline', forcedInline: true, ...summary, note: 'No disk or download store on this deployment, so the calendar is returned inline instead.' }, timeZone) },
          { type: 'text' as const, text: built.ics },
        ],
      };
    }
    const root = resolve(getAttachmentsDir());
    const path = resolveSaveDest(root, args.saveTo, fileName);
    try {
      await attachmentIO.writeDownload(path, Buffer.from(built.ics, 'utf8'), { root, overwrite: false });
    } catch (e) {
      // writeDownload's refusal names the download tool's force:true, which
      // this tool does not have — an export never replaces a file.
      if (e instanceof Error && /already exists/.test(e.message)) {
        throw new Error(`Refusing to overwrite ${path}: a file already exists there. Choose another saveTo, or omit it for a fresh timestamped name.`);
      }
      throw e;
    }
    return jsonResponse({ delivered: 'disk', path, ...summary }, timeZone);
  });

  if (allowWrites) server.registerTool('ofw_create_event', {
    _meta: familyMeta('change'),
    description: 'Create a calendar event in OurFamilyWizard. Unless privateEvent is true, the event is immediately visible to the co-parent — there is no draft stage — so a shared event is confirmed first (a private one is not). If the request fails without a definitive answer the result is EVENT_UNCONFIRMED: the event may already exist, so do NOT retry until ofw_list_events shows it did not land. ' + CONFIRM_NOTE,
    // Destructive by the inverse test: a shared event is on the co-parent's
    // calendar the moment it lands, and ofw_delete_event removes it but cannot
    // un-show it. (A private one would be additive; the hint is per tool.)
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: z.object({
      title: z.string(),
      ...eventWriteFields,
      confirmToken: confirmTokenParam,
    }),
  }, async (args, ctx) => {
    const { confirmToken, ...fields } = args;
    const payload = buildEventPayload(fields as EventWriteArgs);
    if (!fields.privateEvent) {
      const gate = await confirmWrite(ctx, {
        args,
        tool: 'ofw_create_event',
        action: 'ofw.event.create',
        message: 'Review and confirm this OurFamilyWizard calendar event. It is shared with the co-parent and appears on their calendar immediately.',
        target: 'event:new',
        payload,
        preview: {
          action: 'Create shared OurFamilyWizard calendar event',
          event: describeEvent(fields as EventWriteArgs),
          warning: 'Visible to the co-parent immediately; part of the court-visible record.',
        },
        confirmToken,
      });
      if (gate) return gate;
    }
    let raw: unknown;
    try {
      raw = await requestWrite(client, 'POST', '/pub/v3/events', payload);
    } catch (e) {
      if (!(e instanceof UnconfirmedWriteError)) throw e;
      return unconfirmedWriteResponse(e, {
        result: 'EVENT_UNCONFIRMED',
        what: 'create this event',
        checkWith: `ofw_list_events for ${fields.startDate} (look for "${fields.title}")`,
      });
    }
    const event = parseLenient(eventDetailSchema, raw, { label: 'ofw-mcp', context: 'POST /pub/v3/events', mode: 'strict' });
    return jsonResponse({
      note: `Event created. Use eventRecurrenceId ${event.eventRecurrenceId} as eventId for ofw_update_event/ofw_delete_event.`,
      event,
    });
  });

  if (allowWrites) server.registerTool('ofw_update_event', {
    _meta: familyMeta('change'),
    description: 'Update an existing OurFamilyWizard calendar event. Fetches the event, applies the given changes, and writes the merged result back (OFW has no partial update). A change to an event the co-parent can see (shared before or after the change) is confirmed first; the confirmation is bound to the event exactly as read, so if it changes on OFW in between (say the co-parent edited it) the update is refused instead of overwriting their edit. If the write fails without a definitive answer, or lands but cannot be re-read to confirm it, the result is EVENT_UNCONFIRMED: the change may already be on OFW, so do NOT retry until ofw_list_events shows whether it landed. ' + CONFIRM_NOTE,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: z.object({
      eventId: z.string().describe('Event id — the `id` from ofw_list_events / eventRecurrenceId from ofw_create_event'),
      title: z.string().optional(),
      startDate: eventWriteFields.startDate.optional(),
      endDate: eventWriteFields.endDate,
      startTime: eventWriteFields.startTime,
      endTime: eventWriteFields.endTime,
      allDay: eventWriteFields.allDay,
      privateEvent: eventWriteFields.privateEvent,
      location: eventWriteFields.location,
      notes: eventWriteFields.notes,
      reminderMinutes: eventWriteFields.reminderMinutes,
      children: z.array(z.number()).describe('Child userIds to tag; pass [] to remove all child tags (omit to keep current tags)').optional(),
      eventParentId: eventWriteFields.eventParentId,
      dropOffParentId: eventWriteFields.dropOffParentId,
      pickUpParentId: eventWriteFields.pickUpParentId,
      confirmToken: confirmTokenParam,
    }),
  }, async (args, ctx) => {
    const { eventId, confirmToken, ...changes } = args;
    const id = encodeURIComponent(eventId);
    // Re-read on EVERY call (phase 1 and phase 2 alike): the merge base and
    // the confirmation's revision both come from this read.
    const rawDetail = await client.request('GET', `/pub/v3/events/${id}`);
    const current = parseLenient(eventDetailSchema, rawDetail, { label: 'ofw-mcp', context: `GET /pub/v3/events/${eventId}`, mode: 'strict' });
    const defined = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
    const base = detailToWriteArgs(current);
    const merged: EventWriteArgs = { ...base, ...defined };
    const payload = buildEventPayload(merged);
    if (current.publicFlag || !merged.privateEvent) {
      const names = namesIn(current);
      const gate = await confirmWrite(ctx, {
        args,
        tool: 'ofw_update_event',
        action: 'ofw.event.update',
        message: `Review and confirm this change to the OurFamilyWizard event "${current.title}". The co-parent sees the updated event on their calendar.`,
        target: `event:${eventId}`,
        revision: stateRevision(base),
        payload,
        preview: {
          action: 'Update OurFamilyWizard calendar event',
          eventId,
          before: describeEvent(base, names),
          after: describeEvent(merged, names),
          warning: 'The co-parent sees this change; part of the court-visible record.',
        },
        confirmToken,
      });
      if (gate) return gate;
    }
    try {
      await requestWrite(client, 'PUT', `/pub/v3/events/${id}`, payload);
    } catch (e) {
      if (!(e instanceof UnconfirmedWriteError)) throw e;
      return unconfirmedWriteResponse(e, {
        result: 'EVENT_UNCONFIRMED',
        what: `update event ${eventId}`,
        checkWith: 'ofw_list_events for this event and date range',
      });
    }
    // PUT responses aren't documented — re-fetch the detail as authoritative state.
    // Once PUT succeeded, even a definitive rejection of this GET is not a
    // rejection of the write. Do not present a failed verification as a safe retry.
    try {
      const rawAfter = await client.request('GET', `/pub/v3/events/${id}`);
      const event = parseLenient(eventDetailSchema, rawAfter, { label: 'ofw-mcp', context: `GET /pub/v3/events/${eventId} (post-update)`, mode: 'strict' });
      return jsonResponse({ note: 'Event updated; returning re-fetched event state.', event });
    } catch (e) {
      return unconfirmedWriteResponse(new UnconfirmedWriteError(null, e), {
        result: 'EVENT_UNCONFIRMED',
        what: `verify the update to event ${eventId}`,
        checkWith: 'ofw_list_events for this event and date range',
      });
    }
  });

  if (allowWrites) server.registerTool('ofw_delete_event', {
    _meta: familyMeta('change'),
    description: 'Delete an OurFamilyWizard calendar event. Reads the event first; deleting one the co-parent can see is confirmed first, with a preview of exactly which event (title, date, time) is removed, and is refused if the event changed on OFW after that preview. If the request fails without a definitive answer the result is EVENT_UNCONFIRMED: the event may already be gone, so do NOT retry until ofw_list_events shows whether it is still there. ' + CONFIRM_NOTE,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: z.object({
      eventId: z.string().describe('Event id — the `id` from ofw_list_events / eventRecurrenceId from ofw_create_event'),
      includeFuture: z.boolean().describe('For repeating events: also delete future occurrences (default false)').optional(),
      confirmToken: confirmTokenParam,
    }),
  }, async (args, ctx) => {
    const includeFuture = args.includeFuture ?? false;
    const id = encodeURIComponent(args.eventId);
    const rawDetail = await client.request('GET', `/pub/v3/events/${id}`);
    const current = parseLenient(eventDetailSchema, rawDetail, { label: 'ofw-mcp', context: `GET /pub/v3/events/${args.eventId}`, mode: 'strict' });
    if (current.publicFlag) {
      const base = detailToWriteArgs(current);
      const gate = await confirmWrite(ctx, {
        args,
        tool: 'ofw_delete_event',
        action: 'ofw.event.delete',
        message: `Review and confirm deleting the OurFamilyWizard event "${current.title}". It disappears from the co-parent's calendar.`,
        target: `event:${args.eventId}`,
        revision: stateRevision(base),
        payload: { eventId: args.eventId, includeFuture },
        preview: {
          action: 'Delete shared OurFamilyWizard calendar event',
          eventId: args.eventId,
          event: describeEvent(base, namesIn(current)),
          includeFuture,
          ...(includeFuture ? { note: 'Future occurrences of this repeating event are deleted too.' } : {}),
          warning: 'Removed from the co-parent\'s calendar.',
        },
        confirmToken: args.confirmToken,
      });
      if (gate) return gate;
    }
    try {
      await requestWrite(client, 'DELETE', `/pub/v3/events/${id}?includeFuture=${includeFuture}`);
    } catch (e) {
      if (!(e instanceof UnconfirmedWriteError)) throw e;
      return unconfirmedWriteResponse(e, {
        result: 'EVENT_UNCONFIRMED',
        what: `delete event ${args.eventId}${includeFuture ? ' and its future occurrences' : ''}`,
        checkWith: 'ofw_list_events for this event and date range (including future occurrences if requested)',
      });
    }
    return textResponse(`Event ${args.eventId} ("${current.title}") deleted`);
  });
}
