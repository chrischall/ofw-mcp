import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { OFWClient } from '../../src/client.js';
import { compactDecision, registerDecisionTools } from '../../src/tools/decisions.js';
import { callConfirmed, callPreview, type GatedHandler, type ToolResultLike } from './_confirm-helpers.js';

// Synthetic shapes, following the OurFamilyWizard web app's Decision Log code.
const parentA = { userId: 101, name: 'Parent A', firstName: 'Parent' };
const parentB = { userId: 102, name: 'Parent B', firstName: 'Parent' };
const child = { userId: 201, firstName: 'Kid', color: '#fff' };

function decision(over: Record<string, unknown> = {}) {
  return {
    id: 7,
    title: 'Bedtime 8pm',
    description: 'School nights',
    archived: false,
    children: [child],
    states: [{ user: parentA, state: 'AGREED' }, { user: parentB, state: 'VIEWED' }],
    ...over,
  };
}

const ENV = ['OFW_WRITE_MODE', 'OFW_ALLOW_MARK_READ', 'OFW_CONFIRM_MARK_READ', 'OFW_NO_READ_DAYS'] as const;
let saved: Record<string, string | undefined>;
let handlers: Map<string, GatedHandler>;
let configs: Map<string, { description: string; annotations: Record<string, unknown> }>;
let request: ReturnType<typeof vi.fn>;

function setup(...responses: unknown[]) {
  const client = new OFWClient();
  request = vi.fn();
  for (const r of responses) {
    if (r instanceof Error) request.mockRejectedValueOnce(r);
    else request.mockResolvedValueOnce(r);
  }
  vi.spyOn(client, 'request').mockImplementation(request as never);
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  handlers = new Map();
  configs = new Map();
  vi.spyOn(server, 'registerTool').mockImplementation((name: string, config: unknown, cb: unknown) => {
    handlers.set(name, cb as GatedHandler);
    configs.set(name, config as never);
    return undefined as never;
  });
  registerDecisionTools(server, client);
}

const body = (r: ToolResultLike) => JSON.parse(r.content[0].text);
const call = (name: string, args: Record<string, unknown>) => handlers.get(name)!(args, {});

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

describe('compactDecision', () => {
  it('names each parent\'s state and the children, and flags agreement by all', () => {
    const c = compactDecision(decision({ states: [{ user: parentA, state: 'AGREED' }, { user: parentB, state: 'AGREED' }] }));
    expect(c).toEqual({
      id: 7, title: 'Bedtime 8pm', description: 'School nights', archived: false,
      agreement: [{ userId: 101, name: 'Parent A', state: 'AGREED' }, { userId: 102, name: 'Parent B', state: 'AGREED' }],
      agreedByAll: true,
      children: ['Kid'],
    });
  });

  it('maps history, keeps a reason only when one was given, and never guesses a missing value', () => {
    const c = compactDecision({
      id: 1,
      history: [
        { changingUser: parentA, action: 'CREATE', displayAction: 'created', dateTime: { dateTime: '2026-12-01T09:00:00' } },
        { changingUser: { userId: 3 }, action: 'WITHDRAW', displayAction: 'withdrew', dateTime: '2026-12-02T10:00:00', reason: 'changed my mind' },
        'junk',
      ],
      states: [{ user: 'junk' }, 'junk'],
    });
    expect(c).toMatchObject({ title: null, archived: null, agreedByAll: false });
    expect(c).not.toHaveProperty('description');
    expect(c).not.toHaveProperty('children');
    expect(c.agreement).toEqual([{ userId: null, name: null, state: null }, { userId: null, name: null, state: null }]);
    expect(c.history).toEqual([
      { by: 'Parent A', action: 'CREATE', displayAction: 'created', occurredAt: '2026-12-01T09:00:00' },
      { by: null, action: 'WITHDRAW', displayAction: 'withdrew', occurredAt: '2026-12-02T10:00:00', reason: 'changed my mind' },
      { by: null, action: null, displayAction: null, occurredAt: null },
    ]);
  });

  it('is not agreed by all when there are no states, and keeps a null description', () => {
    const c = compactDecision({ id: 1, states: [], description: null, children: [{}] });
    expect(c.agreedByAll).toBe(false);
    expect(c.description).toBeNull();
    expect(c).not.toHaveProperty('children');
  });
});

describe('ofw_list_decisions', () => {
  it('lists active and archived decisions with counts, compact by default, from the list endpoint only', async () => {
    setup({ active: [decision()], archived: [decision({ id: 8, archived: true })] });
    const out = body(await call('ofw_list_decisions', {}));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('GET', '/pub/v1/decisions');
    expect(out).toMatchObject({ complete: true, activeCount: 1, archivedCount: 1 });
    expect(out.active[0]).toMatchObject({ id: 7, agreement: [{ name: 'Parent A', state: 'AGREED' }, { name: 'Parent B', state: 'VIEWED' }] });
    expect(out.archived[0]).toMatchObject({ id: 8, archived: true });
    expect(configs.get('ofw_list_decisions')!.annotations).toMatchObject({ readOnlyHint: true });
  });

  it('narrows by include and returns the payload as sent with view full', async () => {
    setup({ active: [decision()], archived: [] }, { active: [decision()], archived: [decision({ id: 8, archived: true })] });
    const active = body(await call('ofw_list_decisions', { include: 'active', view: 'full' }));
    expect(active).not.toHaveProperty('archived');
    expect(active.active[0]).toEqual(decision());
    const archived = body(await call('ofw_list_decisions', { include: 'archived' }));
    expect(archived).not.toHaveProperty('active');
    expect(archived.activeCount).toBe(1);
  });

  it('degrades to empty lists, with a warning, when OurFamilyWizard sends an unexpected shape', async () => {
    const warn = vi.spyOn(console, 'error').mockImplementation(() => {});
    setup('nope');
    const out = body(await call('ofw_list_decisions', {}));
    expect(out).toMatchObject({ activeCount: 0, archivedCount: 0, active: [], archived: [] });
    expect(warn).toHaveBeenCalled();
  });
});

describe('ofw_get_decision', () => {
  const list = (d = decision()) => ({ active: [d], archived: [] });

  it('reads the detail when no parent is still NOT_VIEWED, with no marked-viewed note', async () => {
    setup(list(), { ...decision(), history: [] });
    const out = body(await call('ofw_get_decision', { decisionId: 7 }));
    expect(request).toHaveBeenLastCalledWith('GET', '/pub/v1/decisions/7');
    expect(out).not.toHaveProperty('markedViewed');
    expect(out.decision).toMatchObject({ id: 7, history: [] });
  });

  it('returns the detail as sent with view full', async () => {
    setup(list(), decision());
    expect(body(await call('ofw_get_decision', { decisionId: 7, view: 'full' })).decision).toEqual(decision());
  });

  it('refuses an id the list does not hold, without fetching it', async () => {
    setup(list());
    const r = await call('ofw_get_decision', { decisionId: 99 });
    expect(r.isError).toBe(true);
    expect(body(r).error).toBe('DECISION_NOT_FOUND');
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('says it may have marked the decision viewed when a parent was NOT_VIEWED', async () => {
    const unseen = decision({ states: [{ user: parentA, state: 'AGREED' }, { user: parentB, state: 'NOT_VIEWED' }] });
    setup(list(unseen), unseen);
    const out = body(await call('ofw_get_decision', { decisionId: 7 }));
    expect(out.markedViewed).toBe(true);
    expect(out.note).toMatch(/VIEWED/);
  });

  it('is refused under OFW_ALLOW_MARK_READ=false when it would mark it viewed, returning what the list holds', async () => {
    process.env.OFW_ALLOW_MARK_READ = 'false';
    const unseen = decision({ states: [{ user: parentA, state: 'NOT_VIEWED' }] });
    setup(list(unseen));
    const r = await call('ofw_get_decision', { decisionId: 7 });
    expect(r.isError).toBe(true);
    expect(body(r)).toMatchObject({ error: 'MARK_VIEWED_BLOCKED', decision: { title: 'Bedtime 8pm' } });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('is refused on a no-read day when it would mark it viewed, but reads a decision everyone has viewed', async () => {
    process.env.OFW_NO_READ_DAYS = 'mon,tue,wed,thu,fri,sat,sun';
    const unseen = decision({ states: [{ user: parentA, state: 'NOT_VIEWED' }] });
    setup(list(unseen), list(), decision());
    const r = await call('ofw_get_decision', { decisionId: 7 });
    expect(r.isError).toBe(true);
    expect(body(r)).toMatchObject({ error: 'READING_BLOCKED', decisionId: 7, decision: { title: 'Bedtime 8pm' } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(body(await call('ofw_get_decision', { decisionId: 7 })).decision).toMatchObject({ id: 7 });
  });

  it('confirms first under OFW_CONFIRM_MARK_READ=true, then opens it', async () => {
    process.env.OFW_CONFIRM_MARK_READ = 'true';
    const unseen = decision({ states: [{ user: parentA, state: 'NOT_VIEWED' }] });
    setup(list(unseen), list(unseen), unseen);
    const h = handlers.get('ofw_get_decision')!;
    const preview = await callPreview(h, { decisionId: 7 });
    expect(preview.preview).toMatchObject({ decision: { title: 'Bedtime 8pm' } });
    expect(request).toHaveBeenCalledTimes(1);
    const out = body(await h({ decisionId: 7, confirmToken: preview.confirmToken }, {
      mcpReq: { envelope: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
    }));
    expect(out.markedViewed).toBe(true);
    expect(request).toHaveBeenLastCalledWith('GET', '/pub/v1/decisions/7');
  });

  it('degrades to an empty decision when the detail is not an object', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setup(list(), 'nope');
    expect(body(await call('ofw_get_decision', { decisionId: 7 })).decision).toMatchObject({ title: null });
  });
});

describe('Decision Log writes', () => {
  it('are not registered below OFW_WRITE_MODE=all', () => {
    for (const mode of ['drafts', 'none']) {
      process.env.OFW_WRITE_MODE = mode;
      setup();
      expect([...handlers.keys()].sort()).toEqual(['ofw_get_decision', 'ofw_list_decisions']);
    }
    process.env.OFW_WRITE_MODE = 'all';
    setup();
    expect([...handlers.keys()]).toEqual(expect.arrayContaining(['ofw_create_decision', 'ofw_set_decision_agreement', 'ofw_set_decision_archived']));
    for (const name of ['ofw_create_decision', 'ofw_set_decision_agreement', 'ofw_set_decision_archived']) {
      expect(configs.get(name)!.description).toMatch(/MCP_CONFIRM_MODE/);
    }
  });
});

describe('ofw_create_decision', () => {
  it('previews the decision, then posts it with its children', async () => {
    setup({ ...decision(), id: 9 });
    const h = handlers.get('ofw_create_decision')!;
    const preview = await callPreview(h, { title: 'Bedtime 8pm', description: 'School nights', childrenIds: [201] });
    expect(preview.preview).toMatchObject({ title: 'Bedtime 8pm', description: 'School nights', childrenIds: [201] });
    expect(request).not.toHaveBeenCalled();
    const out = body(await callConfirmed(h, { title: 'Bedtime 8pm', description: 'School nights', childrenIds: [201] }));
    expect(request).toHaveBeenCalledWith('POST', '/pub/v1/decisions', { title: 'Bedtime 8pm', description: 'School nights', childrenIds: [201] });
    expect(out.decision).toMatchObject({ id: 9, title: 'Bedtime 8pm' });
  });

  it('omits an empty childrenIds and passes a non-object response through', async () => {
    setup(undefined);
    const out = body(await callConfirmed(handlers.get('ofw_create_decision')!, { title: 'T', description: 'D', childrenIds: [] }));
    expect(request).toHaveBeenCalledWith('POST', '/pub/v1/decisions', { title: 'T', description: 'D' });
    expect(out.decision).toBeUndefined();
  });

  it('reports DECISION_UNCONFIRMED when the outcome is unknown, and rethrows a definitive rejection', async () => {
    setup(new Error('fetch failed'));
    const r = await callConfirmed(handlers.get('ofw_create_decision')!, { title: 'T', description: 'D' });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/DECISION_UNCONFIRMED/);
    setup(Object.assign(new Error('OFW API error: 400 Bad Request'), { status: 400 }));
    await expect(callConfirmed(handlers.get('ofw_create_decision')!, { title: 'T', description: 'D' })).rejects.toThrow(/400/);
  });
});

describe('ofw_set_decision_agreement', () => {
  const list = (d = decision()) => ({ active: [d], archived: [] });

  it('previews by title and states, then agrees', async () => {
    setup(list(), list(), decision({ states: [{ user: parentA, state: 'AGREED' }, { user: parentB, state: 'AGREED' }] }));
    const h = handlers.get('ofw_set_decision_agreement')!;
    const preview = await callPreview(h, { decisionId: 7, action: 'AGREE' });
    expect(preview.preview).toMatchObject({ decision: { title: 'Bedtime 8pm' } });
    const out = body(await h({ decisionId: 7, action: 'AGREE', confirmToken: preview.confirmToken }, {
      mcpReq: { envelope: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } },
    }));
    expect(request).toHaveBeenLastCalledWith('PATCH', '/pub/v1/decisions/7/agreement', { action: 'AGREE' });
    expect(out).toMatchObject({ note: 'Agreement recorded.', decision: { agreedByAll: true } });
  });

  it('withdraws with a reason, previewing a decision listed without a description', async () => {
    const bare = decision();
    delete (bare as Record<string, unknown>).description;
    setup(list(bare), list(bare), 'ok');
    expect((await callPreview(handlers.get('ofw_set_decision_agreement')!, { decisionId: 7, action: 'WITHDRAW', reason: 'new school' })).preview.decision)
      .not.toHaveProperty('description');
    setup(list(bare), list(bare), 'ok');
    const out = body(await callConfirmed(handlers.get('ofw_set_decision_agreement')!, { decisionId: 7, action: 'WITHDRAW', reason: 'new school' }));
    expect(request).toHaveBeenLastCalledWith('PATCH', '/pub/v1/decisions/7/agreement', { action: 'WITHDRAW', reason: 'new school' });
    expect(out).toMatchObject({ note: 'Agreement withdrawn.', decision: 'ok' });
  });

  it('refuses a reason on AGREE, an unknown id, and an archived decision without writing', async () => {
    setup(list(), list(decision({ archived: true })));
    const h = (args: Record<string, unknown>) => call('ofw_set_decision_agreement', args);
    expect(body(await h({ decisionId: 7, action: 'AGREE', reason: 'x' })).error).toBe('INVALID_ARGUMENT');
    expect(body(await h({ decisionId: 99, action: 'AGREE' })).error).toBe('DECISION_NOT_FOUND');
    expect(body(await h({ decisionId: 7, action: 'AGREE' })).error).toBe('DECISION_ARCHIVED');
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).not.toHaveBeenCalledWith('PATCH', expect.anything(), expect.anything());
  });

  it('reports DECISION_UNCONFIRMED for either action, and rethrows a definitive rejection', async () => {
    for (const action of ['AGREE', 'WITHDRAW']) {
      setup(list(), list(), new Error('socket hang up'));
      const r = await callConfirmed(handlers.get('ofw_set_decision_agreement')!, { decisionId: 7, action });
      expect(r.content[0].text).toMatch(/DECISION_UNCONFIRMED/);
    }
    setup(list(), list(), Object.assign(new Error('OFW API error: 409'), { status: 409 }));
    await expect(callConfirmed(handlers.get('ofw_set_decision_agreement')!, { decisionId: 7, action: 'AGREE' })).rejects.toThrow(/409/);
  });
});

describe('ofw_set_decision_archived', () => {
  it('archives with a reason, and restores', async () => {
    setup({ active: [decision()], archived: [] }, { active: [decision()], archived: [] }, decision({ archived: true }));
    const out = body(await callConfirmed(handlers.get('ofw_set_decision_archived')!, { decisionId: 7, archived: true, reason: 'outdated' }));
    expect(request).toHaveBeenLastCalledWith('PATCH', '/pub/v1/decisions/7/archive-status', { action: 'ARCHIVE', reason: 'outdated' });
    expect(out).toMatchObject({ note: 'Decision archived.', decision: { archived: true } });

    const arch = { active: [], archived: [decision({ archived: true })] };
    setup(arch, arch, null);
    const restored = body(await callConfirmed(handlers.get('ofw_set_decision_archived')!, { decisionId: 7, archived: false }));
    expect(request).toHaveBeenLastCalledWith('PATCH', '/pub/v1/decisions/7/archive-status', { action: 'RESTORE' });
    expect(restored).toMatchObject({ note: 'Decision restored.', decision: null });
  });

  it('refuses an unknown id and a no-op without writing', async () => {
    const arch = { active: [], archived: [decision({ archived: true })] };
    setup({ active: [decision()], archived: [] }, { active: [decision()], archived: [] }, arch);
    expect(body(await call('ofw_set_decision_archived', { decisionId: 99, archived: true })).error).toBe('DECISION_NOT_FOUND');
    expect(body(await call('ofw_set_decision_archived', { decisionId: 7, archived: false })).message).toMatch(/already active/);
    expect(body(await call('ofw_set_decision_archived', { decisionId: 7, archived: true })).message).toMatch(/already archived/);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('reports DECISION_UNCONFIRMED when the outcome is unknown, and rethrows a definitive rejection', async () => {
    const l = { active: [decision()], archived: [] };
    setup(l, l, new Error('timeout'));
    expect((await callConfirmed(handlers.get('ofw_set_decision_archived')!, { decisionId: 7, archived: true })).content[0].text).toMatch(/DECISION_UNCONFIRMED/);
    setup(l, l, Object.assign(new Error('OFW API error: 403'), { status: 403 }));
    await expect(callConfirmed(handlers.get('ofw_set_decision_archived')!, { decisionId: 7, archived: true })).rejects.toThrow(/403/);
  });
});
