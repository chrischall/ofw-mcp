import { describe, it, expect, beforeEach } from 'vitest';
import { annotationProblems, listRegisteredTools, restoreEnvAfterEach } from '@chrischall/mcp-utils/test';
import { registerAllTools } from './_registry.js';

/**
 * Every tool says what it is, and what it says is pinned.
 *
 * `destructiveHint` DEFAULTS TO TRUE whenever `readOnlyHint` is not true, so a
 * write that forgets it is published as destructive and nothing fails — a
 * considered `false` and a forgotten one leave identical annotations. The same
 * silence on `openWorldHint` leaves a host guessing whether the call leaves the
 * machine. The fleet lint (`audit-annotations.mjs --strict`) catches both on
 * the built server; this catches them before a build.
 *
 * The classification is the INVERSE TEST from the fleet builder skill:
 * `destructive: false` only when a later call in THIS tool set restores the
 * prior state. Anything the co-parent sees (a sent message, a shared event or
 * file, a "First Viewed" stamp, a last-seen update) has no inverse even when a
 * delete exists, because nothing un-shows it. The table below is that decision
 * per tool; changing a row should be a decision, not a side effect.
 *
 * The roster is read by REGISTERING, not by scanning source — the healthcheck
 * comes from a shared mcp-utils registrar no `registerTool('` grep can see.
 */
interface Ann { readOnlyHint?: unknown; destructiveHint?: unknown; openWorldHint?: unknown }

const served = () => listRegisteredTools((server) => registerAllTools(server));

type Kind = 'read' | 'additive' | 'destructive';
const kindOf = (a: Ann | undefined): Kind =>
  a?.readOnlyHint === true ? 'read' : a?.destructiveHint === false ? 'additive' : 'destructive';

const EXPECTED: Record<string, Kind> = {
  ofw_healthcheck: 'read',
  ofw_get_profile: 'read',
  // "updates your last-seen status" — co-parent-visible; nothing restores it.
  ofw_get_notifications: 'destructive',
  ofw_list_message_folders: 'read',
  ofw_list_messages: 'read',
  // An uncached unread inbox fetch stamps "First Viewed" — irreversible.
  ofw_get_message: 'destructive',
  ofw_send_message: 'destructive',
  // verify:true refreshes only the local drafts cache; drafts stamp nothing.
  ofw_list_drafts: 'additive',
  // Replacing a draft deletes the old one.
  ofw_save_draft: 'destructive',
  ofw_delete_draft: 'destructive',
  ofw_get_unread_sent: 'read',
  // shareClass:"SHARED" is co-parent-visible at once; no tool deletes a My Files upload.
  ofw_upload_attachment: 'destructive',
  // force:true replaces an existing local file; nothing restores it.
  ofw_download_attachment: 'destructive',
  // fetchUnreadBodies:true stamps "First Viewed" on every unread message it touches.
  ofw_sync_messages: 'destructive',
  // allowMarkRead:true probes unread inbox ids by fetching them, which stamps "First Viewed".
  ofw_check_freshness: 'destructive',
  ofw_status: 'destructive',
  ofw_list_events: 'read',
  // Adds a new local file or uploaded object; never replaces one, never reaches OFW.
  ofw_save_calendar_ics: 'additive',
  // A shared event is on the co-parent's calendar at once; ofw_delete_event cannot un-show it.
  ofw_create_event: 'destructive',
  ofw_update_event: 'destructive',
  ofw_delete_event: 'destructive',
  ofw_get_expense_totals: 'read',
  ofw_list_expense_categories: 'read',
  ofw_list_expenses: 'read',
  // Always uploaded SHARED (co-parent-visible); no tool deletes it.
  ofw_upload_expense_pdf: 'destructive',
  ofw_update_expense: 'destructive',
  ofw_mark_expense_reimbursed: 'destructive',
  ofw_create_expense: 'destructive',
  ofw_list_journal_entries: 'read',
  // Lands on the court-visible record; no tool edits or deletes a journal entry.
  ofw_create_journal_entry: 'destructive',
  ofw_list_decisions: 'read',
  ofw_get_decision: 'destructive',
  ofw_create_decision: 'destructive',
  ofw_set_decision_agreement: 'destructive',
  ofw_set_decision_archived: 'destructive',
};

describe('tool annotations', () => {
  restoreEnvAfterEach(['OFW_WRITE_MODE', 'OFW_EXPENSE_ONLY', 'OFW_EXPENSE_UPLOAD_ONLY']);
  beforeEach(() => {
    // The full surface: the write tools are only registered in mode "all".
    process.env.OFW_WRITE_MODE = 'all';
    delete process.env.OFW_EXPENSE_ONLY;
    delete process.env.OFW_EXPENSE_UPLOAD_ONLY;
  });

  it('registers the full surface (guards against a registrar being dropped here)', async () => {
    expect((await served()).map((t) => t.name).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it('meets the fleet annotation rules: boolean readOnly/openWorld, an explicit destructiveHint on every write, no destructive or non-idempotent read', async () => {
    expect(annotationProblems(await served())).toEqual([]);
  });

  it('sets openWorldHint true on every tool (all of them reach ourfamilywizard.com)', async () => {
    expect((await served()).filter((t) => t.annotations?.openWorldHint !== true).map((t) => t.name)).toEqual([]);
  });

  it('classifies each tool by the inverse test', async () => {
    const tools = await served();
    const actual = Object.fromEntries(tools.map((t) => [t.name, kindOf(t.annotations as Ann | undefined)]));
    expect(actual).toEqual(EXPECTED);
  });
});
