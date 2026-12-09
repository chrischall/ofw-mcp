import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { parseLenient } from '@chrischall/mcp-utils';
import type { OFWClient } from '../client.js';
import { getAllowMarkRead, getConfirmMarkRead, getWriteMode } from '../config.js';
import { jsonErrorResponse, jsonResponse, requestWrite, UnconfirmedWriteError, unconfirmedWriteResponse } from './_shared.js';
import { CONFIRM_NOTE, confirmTokenParam, confirmWrite, stateRevision } from './_confirm.js';
import { familyMeta } from './hints.js';
import { readingBlockedToday } from '../read-days.js';

// OurFamilyWizard's Decision Log (reverse-engineered from the web app bundle,
// 2026-12-09; the endpoints answer live, but no account available had a
// decision in it, so the item shape below is the web app's, not a capture):
//   GET   /pub/v1/decisions                          {active: [...], archived: [...]}
//   GET   /pub/v1/decisions/{id}                     one decision, with history
//   POST  /pub/v1/decisions                          {title, description, childrenIds?}
//   PATCH /pub/v1/decisions/{id}/agreement           {action: AGREE|WITHDRAW, reason?}
//   PATCH /pub/v1/decisions/{id}/archive-status      {action: ARCHIVE|RESTORE, reason?}
//   GET   /pub/v1/decisions/report?includeArchived&includeHistory   (PDF)
// Each parent has a per-decision state: NOT_VIEWED, VIEWED or AGREED.
//
// Reading a decision's DETAIL is a write to the record: the web app refetches
// the list after a detail GET whenever the states it got back differ from the
// list's, i.e. opening a decision flips the reader from NOT_VIEWED to VIEWED,
// and the co-parent sees it. The LIST does not. So the list is the free read,
// and ofw_get_decision is gated by the same deployment settings as opening an
// unread message (OFW_ALLOW_MARK_READ ceiling, OFW_CONFIRM_MARK_READ prompt).

export const DECISION_TITLE_MAX = 200;
export const DECISION_TEXT_MAX = 1000;

const userRef = z.looseObject({ userId: z.number() });
const decisionSchema = z.looseObject({
  id: z.number(),
  title: z.string(),
  archived: z.boolean(),
  states: z.array(z.looseObject({ user: userRef, state: z.string() })),
});
const listSchema = z.looseObject({
  active: z.array(decisionSchema),
  archived: z.array(decisionSchema),
});

type Rec = Record<string, unknown>;

const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function personName(u: unknown): string | null {
  if (!isRec(u)) return null;
  return str(u.name) ?? str(u.firstName);
}

function dateTimeOf(v: unknown): string | null {
  return isRec(v) ? str(v.dateTime) : str(v);
}

/** Who has seen / agreed to it, by name. A missing name stays null, never guessed. */
function agreementOf(d: Rec): Array<{ userId: number | null; name: string | null; state: string | null }> {
  return arr(d.states).map((s) => {
    const r = isRec(s) ? s : {};
    const u = isRec(r.user) ? r.user : {};
    return { userId: typeof u.userId === 'number' ? u.userId : null, name: personName(u), state: str(r.state) };
  });
}

/** The fields a caller acts on; `view: "full"` returns OFW's item as sent. */
export function compactDecision(d: Rec): Rec {
  const out: Rec = { id: d.id, title: d.title ?? null };
  if ('description' in d) out.description = d.description ?? null;
  out.archived = d.archived ?? null;
  const agreement = agreementOf(d);
  out.agreement = agreement;
  out.agreedByAll = agreement.length > 0 && agreement.every((s) => s.state === 'AGREED');
  const children = arr(d.children).map(personName).filter((n): n is string => n !== null);
  if (children.length) out.children = children;
  if (Array.isArray(d.history)) {
    out.history = d.history.map((h) => {
      const r = isRec(h) ? h : {};
      const entry: Rec = {
        by: personName(r.changingUser),
        action: str(r.action),
        displayAction: str(r.displayAction),
        occurredAt: dateTimeOf(r.dateTime),
      };
      if (str(r.reason)) entry.reason = r.reason;
      return entry;
    });
  }
  return out;
}

const viewParam = z.enum(['compact', 'full']).describe('compact (default): id, title, description when present, archived, agreement by parent (NOT_VIEWED | VIEWED | AGREED), agreedByAll, children, history. full: OurFamilyWizard\'s payload as sent').optional();

async function readDecisionList(client: OFWClient): Promise<{ active: Rec[]; archived: Rec[] }> {
  const raw = await client.request('GET', '/pub/v1/decisions');
  const parsed = parseLenient(listSchema, raw, { label: 'ofw-mcp', context: 'GET /pub/v1/decisions' }) as unknown;
  const p = isRec(parsed) ? parsed : {};
  return { active: arr(p.active).filter(isRec), archived: arr(p.archived).filter(isRec) };
}

async function findDecision(client: OFWClient, id: number): Promise<Rec | null> {
  const { active, archived } = await readDecisionList(client);
  return [...active, ...archived].find((d) => d.id === id) ?? null;
}

function notFound(id: number): ReturnType<typeof jsonErrorResponse> {
  return jsonErrorResponse({
    error: 'DECISION_NOT_FOUND',
    decisionId: id,
    message: `Decision ${id} is not in the OurFamilyWizard Decision Log (active or archived). Use ofw_list_decisions for the ids.`,
  });
}

/** What a human approves: the decision by title and who stands where — never a bare id. */
function describeDecision(d: Rec): Rec {
  const c = compactDecision(d);
  return {
    title: c.title,
    ...('description' in c ? { description: c.description } : {}),
    archived: c.archived,
    agreement: c.agreement,
  };
}

export function registerDecisionTools(server: McpServer, client: OFWClient): void {
  // Every Decision Log write is co-parent-visible and on the record.
  const allowWrites = getWriteMode() === 'all';

  server.registerTool('ofw_list_decisions', {
    _meta: familyMeta('lookup', { aliases: ['decision log', 'decisions', 'agreements', 'agreed'] }),
    description: 'List the OurFamilyWizard Decision Log: decisions the co-parents recorded, each with its title, whether it is archived, and each parent\'s state (NOT_VIEWED, VIEWED or AGREED). Reading the list does not mark anything viewed. Returns active and archived decisions with their counts; `include` narrows it. Use ofw_get_decision for one decision\'s history (opening it marks it Viewed).',
    annotations: { readOnlyHint: true, openWorldHint: true },
    inputSchema: z.object({
      include: z.enum(['all', 'active', 'archived']).describe('Which decisions (default all)').optional(),
      view: viewParam,
    }),
  }, async (args) => {
    const include = args.include ?? 'all';
    const { active, archived } = await readDecisionList(client);
    const shape = (rows: Rec[]) => (args.view === 'full' ? rows : rows.map(compactDecision));
    return jsonResponse({
      complete: true,
      activeCount: active.length,
      archivedCount: archived.length,
      ...(include !== 'archived' ? { active: shape(active) } : {}),
      ...(include !== 'active' ? { archived: shape(archived) } : {}),
    });
  });

  server.registerTool('ofw_get_decision', {
    _meta: familyMeta('lookup'),
    description: 'Read one OurFamilyWizard Decision Log entry with its full history (who created, viewed, agreed, withdrew or archived it, when, and any reason given). Opening a decision you have not viewed marks it VIEWED on OurFamilyWizard, which the co-parent can see — the same as opening an unread message — so this follows the server\'s mark-read settings: refused under OFW_ALLOW_MARK_READ=false or on a no-read day (OFW_READ_DAYS / OFW_NO_READ_DAYS), and confirmed first under OFW_CONFIRM_MARK_READ=true, whenever any parent is still NOT_VIEWED (OurFamilyWizard does not say which parent is you). ofw_list_decisions reads without marking anything.',
    // Destructive like ofw_get_message: marking a decision VIEWED cannot be undone.
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: z.object({
      decisionId: z.number().int().describe('The decision id from ofw_list_decisions'),
      view: viewParam,
      confirmToken: confirmTokenParam,
    }),
  }, async (args, ctx) => {
    const listed = await findDecision(client, args.decisionId);
    // An id the list does not hold is refused rather than fetched: whether the
    // GET would mark it viewed is exactly what cannot be known without it.
    if (!listed) return notFound(args.decisionId);
    const wouldMarkViewed = agreementOf(listed).some((s) => s.state === 'NOT_VIEWED');
    if (wouldMarkViewed) {
      if (!getAllowMarkRead()) {
        return jsonErrorResponse({
          error: 'MARK_VIEWED_BLOCKED',
          decisionId: args.decisionId,
          decision: compactDecision(listed),
          message: 'Opening this decision would mark it VIEWED on OurFamilyWizard (a parent is still NOT_VIEWED), and this server is configured with OFW_ALLOW_MARK_READ=false. The listing above is everything readable without marking it; open it in OurFamilyWizard to read the rest.',
        });
      }
      // A no-read day is a ceiling too: it exists to keep the account holder
      // from leaving a co-parent-visible "seen" mark, which this would be.
      const blocked = readingBlockedToday();
      if (blocked) {
        return jsonErrorResponse({
          ...blocked,
          decisionId: args.decisionId,
          decision: compactDecision(listed),
          message: 'Opening this decision would mark it VIEWED on OurFamilyWizard (a parent is still NOT_VIEWED), and today is a no-read day (OFW_READ_DAYS / OFW_NO_READ_DAYS). The listing above is everything readable without marking it; nextReadableDay says when it can be opened.',
        });
      }
      if (getConfirmMarkRead()) {
        const gate = await confirmWrite(ctx, {
          args,
          tool: 'ofw_get_decision',
          action: 'ofw.decision.view',
          message: `Opening the OurFamilyWizard decision "${String(listed.title)}" marks it Viewed, which the co-parent can see. Open it?`,
          target: `decision:${args.decisionId}`,
          revision: stateRevision(describeDecision(listed)),
          payload: { decisionId: args.decisionId },
          preview: {
            action: 'Open an OurFamilyWizard decision (marks it Viewed)',
            decisionId: args.decisionId,
            decision: describeDecision(listed),
            warning: 'The co-parent sees that you viewed it.',
          },
          confirmToken: args.confirmToken,
        });
        if (gate) return gate;
      }
    }
    const raw = await client.request('GET', `/pub/v1/decisions/${args.decisionId}`);
    const detail = parseLenient(decisionSchema, raw, { label: 'ofw-mcp', context: `GET /pub/v1/decisions/${args.decisionId}` }) as unknown;
    const d = isRec(detail) ? detail : {};
    return jsonResponse({
      ...(wouldMarkViewed ? { markedViewed: true, note: 'This decision was NOT_VIEWED by at least one parent; if that was you, opening it marked it VIEWED on OurFamilyWizard.' } : {}),
      decision: args.view === 'full' ? d : compactDecision(d),
    });
  });

  if (!allowWrites) return;

  server.registerTool('ofw_create_decision', {
    _meta: familyMeta('change', { aliases: ['decision log', 'record a decision'] }),
    // Destructive by the inverse test: it lands on the shared record and
    // OurFamilyWizard has no delete for a decision (only archive).
    description: `Add a decision to the OurFamilyWizard Decision Log. It is visible to the co-parent at once, who can then agree to it; it cannot be deleted afterwards, only archived. Title up to ${DECISION_TITLE_MAX} characters, description up to ${DECISION_TEXT_MAX}; optionally tag children (userIds from ofw_get_profile). If the request fails without a definitive answer the result is DECISION_UNCONFIRMED: check ofw_list_decisions before retrying. ` + CONFIRM_NOTE,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: z.object({
      title: z.string().trim().min(1).max(DECISION_TITLE_MAX).describe('What was decided, in a line'),
      description: z.string().trim().min(1).max(DECISION_TEXT_MAX).describe('The decision in full'),
      childrenIds: z.array(z.number().int()).describe('Child userIds the decision is about (optional)').optional(),
      confirmToken: confirmTokenParam,
    }),
  }, async (args, ctx) => {
    const payload: Rec = { title: args.title, description: args.description };
    if (args.childrenIds?.length) payload.childrenIds = args.childrenIds;
    const gate = await confirmWrite(ctx, {
      args,
      tool: 'ofw_create_decision',
      action: 'ofw.decision.create',
      message: `Review and confirm adding "${args.title}" to the OurFamilyWizard Decision Log. The co-parent sees it at once, and it cannot be deleted, only archived.`,
      target: 'decision:new',
      payload,
      preview: {
        action: 'Add a decision to the OurFamilyWizard Decision Log',
        title: args.title,
        description: args.description,
        ...(args.childrenIds?.length ? { childrenIds: args.childrenIds } : {}),
        warning: 'Visible to the co-parent at once; part of the court-visible record. Cannot be deleted, only archived.',
      },
      confirmToken: args.confirmToken,
    });
    if (gate) return gate;
    let created: unknown;
    try {
      created = await requestWrite(client, 'POST', '/pub/v1/decisions', payload);
    } catch (e) {
      if (!(e instanceof UnconfirmedWriteError)) throw e;
      return unconfirmedWriteResponse(e, {
        result: 'DECISION_UNCONFIRMED',
        what: 'add this decision',
        checkWith: 'ofw_list_decisions (look for this title)',
      });
    }
    return jsonResponse({ note: 'Decision added to the Decision Log.', decision: isRec(created) ? compactDecision(created) : created });
  });

  server.registerTool('ofw_set_decision_agreement', {
    _meta: familyMeta('change'),
    description: `Agree to an OurFamilyWizard decision, or withdraw your agreement (with an optional reason, up to ${DECISION_TEXT_MAX} characters). The co-parent sees the change and it is kept in the decision's history. Not available on an archived decision. If the request fails without a definitive answer the result is DECISION_UNCONFIRMED: check ofw_list_decisions before retrying. ` + CONFIRM_NOTE,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: z.object({
      decisionId: z.number().int().describe('The decision id from ofw_list_decisions'),
      action: z.enum(['AGREE', 'WITHDRAW']).describe('AGREE, or WITHDRAW an agreement you gave'),
      reason: z.string().trim().max(DECISION_TEXT_MAX).describe('Why, for WITHDRAW only (optional)').optional(),
      confirmToken: confirmTokenParam,
    }),
  }, async (args, ctx) => {
    if (args.reason && args.action !== 'WITHDRAW') {
      return jsonErrorResponse({ error: 'INVALID_ARGUMENT', message: 'reason is only sent with action WITHDRAW; OurFamilyWizard records no reason for an agreement.' });
    }
    const listed = await findDecision(client, args.decisionId);
    if (!listed) return notFound(args.decisionId);
    if (listed.archived === true) {
      return jsonErrorResponse({
        error: 'DECISION_ARCHIVED',
        decisionId: args.decisionId,
        decision: compactDecision(listed),
        message: 'This decision is archived; OurFamilyWizard only allows agreeing or withdrawing on an active decision. Restore it first with ofw_set_decision_archived.',
      });
    }
    const payload: Rec = { action: args.action, ...(args.reason ? { reason: args.reason } : {}) };
    const verb = args.action === 'AGREE' ? 'agreeing to' : 'withdrawing your agreement to';
    const gate = await confirmWrite(ctx, {
      args,
      tool: 'ofw_set_decision_agreement',
      action: args.action === 'AGREE' ? 'ofw.decision.agree' : 'ofw.decision.withdraw',
      message: `Review and confirm ${verb} the OurFamilyWizard decision "${String(listed.title)}". The co-parent sees it, and it stays in the decision's history.`,
      target: `decision:${args.decisionId}`,
      revision: stateRevision(describeDecision(listed)),
      payload,
      preview: {
        action: args.action === 'AGREE' ? 'Agree to an OurFamilyWizard decision' : 'Withdraw agreement to an OurFamilyWizard decision',
        decisionId: args.decisionId,
        decision: describeDecision(listed),
        ...(args.reason ? { reason: args.reason } : {}),
        warning: 'The co-parent sees this; it is kept in the decision\'s history.',
      },
      confirmToken: args.confirmToken,
    });
    if (gate) return gate;
    let updated: unknown;
    try {
      updated = await requestWrite(client, 'PATCH', `/pub/v1/decisions/${args.decisionId}/agreement`, payload);
    } catch (e) {
      if (!(e instanceof UnconfirmedWriteError)) throw e;
      return unconfirmedWriteResponse(e, {
        result: 'DECISION_UNCONFIRMED',
        what: `${args.action === 'AGREE' ? 'agree to' : 'withdraw agreement to'} decision ${args.decisionId}`,
        checkWith: 'ofw_list_decisions (this decision\'s agreement states)',
      });
    }
    return jsonResponse({
      note: args.action === 'AGREE' ? 'Agreement recorded.' : 'Agreement withdrawn.',
      decision: isRec(updated) ? compactDecision(updated) : updated,
    });
  });

  server.registerTool('ofw_set_decision_archived', {
    _meta: familyMeta('change'),
    description: `Archive an OurFamilyWizard decision, or restore an archived one (with an optional reason, up to ${DECISION_TEXT_MAX} characters). Archiving applies for both parents and is kept in the decision's history; nothing is deleted. If the request fails without a definitive answer the result is DECISION_UNCONFIRMED: check ofw_list_decisions before retrying. ` + CONFIRM_NOTE,
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: z.object({
      decisionId: z.number().int().describe('The decision id from ofw_list_decisions'),
      archived: z.boolean().describe('true = archive it; false = restore it'),
      reason: z.string().trim().max(DECISION_TEXT_MAX).describe('Why (optional)').optional(),
      confirmToken: confirmTokenParam,
    }),
  }, async (args, ctx) => {
    const listed = await findDecision(client, args.decisionId);
    if (!listed) return notFound(args.decisionId);
    if (listed.archived === args.archived) {
      return jsonErrorResponse({
        error: 'NO_CHANGE',
        decisionId: args.decisionId,
        decision: compactDecision(listed),
        message: `This decision is already ${args.archived ? 'archived' : 'active'}; nothing was sent.`,
      });
    }
    const action = args.archived ? 'ARCHIVE' : 'RESTORE';
    const payload: Rec = { action, ...(args.reason ? { reason: args.reason } : {}) };
    const gate = await confirmWrite(ctx, {
      args,
      tool: 'ofw_set_decision_archived',
      action: args.archived ? 'ofw.decision.archive' : 'ofw.decision.restore',
      message: `Review and confirm ${args.archived ? 'archiving' : 'restoring'} the OurFamilyWizard decision "${String(listed.title)}". This applies for both parents and is kept in its history.`,
      target: `decision:${args.decisionId}`,
      revision: stateRevision(describeDecision(listed)),
      payload,
      preview: {
        action: args.archived ? 'Archive an OurFamilyWizard decision' : 'Restore an archived OurFamilyWizard decision',
        decisionId: args.decisionId,
        decision: describeDecision(listed),
        ...(args.reason ? { reason: args.reason } : {}),
        warning: 'Applies for both parents; the co-parent sees it.',
      },
      confirmToken: args.confirmToken,
    });
    if (gate) return gate;
    let updated: unknown;
    try {
      updated = await requestWrite(client, 'PATCH', `/pub/v1/decisions/${args.decisionId}/archive-status`, payload);
    } catch (e) {
      if (!(e instanceof UnconfirmedWriteError)) throw e;
      return unconfirmedWriteResponse(e, {
        result: 'DECISION_UNCONFIRMED',
        what: `${action.toLowerCase()} decision ${args.decisionId}`,
        checkWith: 'ofw_list_decisions (whether it is listed as active or archived)',
      });
    }
    return jsonResponse({
      note: args.archived ? 'Decision archived.' : 'Decision restored.',
      decision: isRec(updated) ? compactDecision(updated) : updated,
    });
  });
}
