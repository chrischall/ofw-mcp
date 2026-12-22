import { withCallSignal } from '@chrischall/mcp-utils';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { OFWClient } from '../src/client.js';
import { DEFAULT_OFW_USER_AGENT } from '../src/protocol.js';

const MOCK_TOKEN = 'test-token-abc';

interface MockResponse {
  status: number;
  body?: unknown;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
}

function mockFetch(responses: MockResponse[]) {
  let idx = 0;
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    const r = responses[idx++] ?? { status: 200, body: {} };
    const headerMap = r.headers ?? {};
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      statusText: String(r.status),
      headers: {
        get: (key: string) => headerMap[key.toLowerCase()] ?? null,
        getSetCookie: () => (headerMap['set-cookie'] ? [headerMap['set-cookie']] : []),
      },
      json: async () => r.body,
      text: async () => JSON.stringify(r.body),
      arrayBuffer: async () => (r.bytes ?? new Uint8Array()).buffer,
    } as unknown as Response;
  });
}

// Every login now makes 2 fetches: GET /ofw/login.form + POST /ofw/login
const LOGIN_INIT = {
  status: 303,
  headers: { 'set-cookie': 'SESSION=test-session; Path=/ofw; HttpOnly' },
};
const LOGIN_SUCCESS = {
  status: 200,
  body: { auth: MOCK_TOKEN, redirectUrl: '/app/home' },
  headers: { 'content-type': 'application/json' },
};

describe('OFWClient', () => {
  beforeEach(() => {
    process.env.OFW_USERNAME = 'test@example.com';
    process.env.OFW_PASSWORD = 'testpass';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs in on first request and sets token', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, body: { data: 'ok' } },
    ]);

    const client = new OFWClient();
    await client.request('GET', '/pub/v1/test');

    // 3 calls: GET /ofw/login.form, POST /ofw/login, GET /pub/v1/test
    expect(spy).toHaveBeenCalledTimes(3);
    expect((spy.mock.calls[0][0] as string)).toContain('/ofw/login.form');
    expect((spy.mock.calls[1][0] as string)).toContain('/ofw/login');
  });

  it('reuses token on subsequent requests', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, body: {} },
      { status: 200, body: {} },
    ]);

    const client = new OFWClient();
    await client.request('GET', '/pub/v1/a');
    await client.request('GET', '/pub/v1/b');

    // login (2) + 2 requests = 4 calls total
    expect(spy).toHaveBeenCalledTimes(4);
  });

  it('retries with fresh login on 401', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 401, body: {} },
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, body: { result: 'ok' } },
    ]);

    const client = new OFWClient();
    const result = await client.request<{ result: string }>('GET', '/pub/v1/test');

    expect(result.result).toBe('ok');
    expect(spy).toHaveBeenCalledTimes(6);
  });

  it('throws on second 401', async () => {
    mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 401, body: {} },
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 401, body: {} },
    ]);

    const client = new OFWClient();
    await expect(client.request('GET', '/pub/v1/test')).rejects.toThrow('401');
  });

  it('waits for Retry-After before replaying a sync request', async () => {
    vi.useFakeTimers();
    try {
      const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS,
        { status: 429, headers: { 'retry-after': '5' } },
        { status: 200, body: {} }]);
      const result = new OFWClient().request('GET', '/pub/v3/messages');
      await vi.advanceTimersByTimeAsync(4999);
      expect(spy).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      await result;
      expect(spy).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a long cooldown without retrying or exposing private headers', async () => {
    const until = new Date(Date.now() + 120000).toUTCString();
    const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS,
      { status: 429, headers: { 'retry-after': until, 'x-ratelimit-remaining': '0', 'set-cookie': 'private' } }]);
    await expect(new OFWClient().request('GET', '/pub/v3/messages?folders=private'))
      .rejects.toMatchObject({ message: `Rate limited by OFW API (429, GET /pub/v3/messages): retry-after: ${until}, x-ratelimit-remaining: 0` });
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('cancels the cooldown without sending another request', async () => {
    vi.useFakeTimers();
    try {
      const caller = new AbortController();
      const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS, { status: 429, headers: { 'retry-after': '30' } }]);
      const pending = withCallSignal(caller.signal, () => new OFWClient().request('GET', '/pub/v3/messages'));
      await vi.advanceTimersByTimeAsync(1);
      caller.abort();
      await expect(pending).rejects.toBe(caller.signal.reason);
      expect(vi.getTimerCount()).toBe(0);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('rate limits across several requests', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    const limited = (retryAfter?: string): MockResponse =>
      ({ status: 429, headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } });
    const OK: MockResponse = { status: 200, body: { ok: true } };
    /** Settle a promise into a value, so a rejection during a timer advance is never unhandled. */
    const settle = (p: Promise<unknown>) => p.then((v) => v, (e: Error) => e.message);

    it.each([
      ['a whole number', '5', 5_000],
      ['a decimal', '2.5', 2_500],
      ['zero', '0', 2_000],
      ['a negative number', '-5', 2_000],
      ['a past date', 'Wed, 21 Oct 2015 07:28:00 GMT', 2_000],
      ['text with a year in it', 'in 2050', 2_000],
      ['nothing', undefined, 2_000],
    ])('Retry-After of %s', async (_label, value, waitMs) => {
      const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS, limited(value), OK]);
      const result = settle(new OFWClient().request('GET', '/pub/v1/test'));
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(spy).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(await result).toEqual({ ok: true });
    });

    it('shares one 30s wait budget between the requests of a tool call', async () => {
      const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS, limited('30'), OK, limited('30')]);
      const client = new OFWClient();
      const started = Date.now();
      const call = withCallSignal(new AbortController().signal, async () => {
        const post = await settle(client.request('POST', '/pub/v3/messages', {}));
        return [post, await settle(client.request('GET', '/pub/v3/messages/1'))];
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await call).toEqual([
        { ok: true },
        'Rate limited by OFW API (429, GET /pub/v3/messages/:id): retry-after: 30',
      ]);
      expect(Date.now() - started).toBe(30_000);
      expect(spy).toHaveBeenCalledTimes(5);
    });

    it('gives the next tool call a fresh budget', async () => {
      mockFetch([LOGIN_INIT, LOGIN_SUCCESS, limited('30'), OK, limited('30'), OK]);
      const client = new OFWClient();
      for (let i = 0; i < 2; i++) {
        const call = withCallSignal(new AbortController().signal, () => settle(client.request('GET', '/pub/v1/test')));
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await call).toEqual({ ok: true });
      }
    });

    it('charges overlapping waits once', async () => {
      const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS, limited('20'), limited('20'), OK, OK]);
      const client = new OFWClient();
      const call = withCallSignal(new AbortController().signal, () => Promise.all([
        settle(client.request('GET', '/pub/v1/a')),
        settle(client.request('GET', '/pub/v1/b')),
      ]));
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await call).toEqual([{ ok: true }, { ok: true }]);
      expect(spy).toHaveBeenCalledTimes(6);
    });

    it('sends nothing during a cooldown it was told about, then resumes', async () => {
      const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS, limited('120'), OK]);
      const client = new OFWClient();
      expect(await settle(client.request('GET', '/pub/v1/a'))).toContain('retry-after: 120');
      for (let i = 0; i < 20; i++) {
        expect(await settle(client.request('GET', `/pub/v1/files/${i}`))).toBe(
          'Rate limited by OFW API (GET /pub/v1/files/:id was not sent): OFW asked this server to wait. Try again in 120 seconds.',
        );
      }
      expect(spy).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await settle(client.request('GET', '/pub/v1/a'))).toEqual({ ok: true });
    });

    it('remembers a short cooldown after a repeated 429 without Retry-After', async () => {
      const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS, limited(), limited()]);
      const client = new OFWClient();
      const first = settle(client.request('GET', '/pub/v1/a'));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await first).toContain('Rate limited by OFW API');
      expect(await settle(client.request('GET', '/pub/v1/b'))).toContain('was not sent');
      expect(spy).toHaveBeenCalledTimes(4);
    });

    it('does not let a later, shorter cooldown cut a longer one short', async () => {
      mockFetch([LOGIN_INIT, LOGIN_SUCCESS, limited('120'), limited('60')]);
      const client = new OFWClient();
      await Promise.all([settle(client.request('GET', '/pub/v1/a')), settle(client.request('GET', '/pub/v1/b'))]);
      expect(await settle(client.request('GET', '/pub/v1/c'))).toContain('Try again in 120 seconds');
    });

    it('forgets an absurdly long cooldown after 15 minutes', async () => {
      mockFetch([LOGIN_INIT, LOGIN_SUCCESS, limited('9'.repeat(400)), OK]);
      const client = new OFWClient();
      await settle(client.request('GET', '/pub/v1/a'));
      expect(await settle(client.request('GET', '/pub/v1/a'))).toContain('Try again in 900 seconds');
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(await settle(client.request('GET', '/pub/v1/a'))).toEqual({ ok: true });
    });
  });

  it('retries once on 429 after 2s delay', async () => {
    vi.useFakeTimers();
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 429, body: {} },
      { status: 200, body: { ok: true } },
    ]);

    const client = new OFWClient();
    const promise = client.request('GET', '/pub/v1/test');
    await vi.advanceTimersByTimeAsync(2000);
    const result = await promise;

    expect(result).toEqual({ ok: true });
    expect(spy).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it('retains initial quota headers when the second 429 omits them', async () => {
    vi.useFakeTimers();
    mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 429, headers: { 'x-ratelimit-remaining': '0' } },
      { status: 429, headers: { 'retry-after': '60' } },
    ]);

    const client = new OFWClient();
    const promise = client.request('GET', '/pub/v1/test');
    promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(2000);
    await expect(promise).rejects.toThrow('initial: x-ratelimit-remaining: 0; retry: retry-after: 60');
    vi.useRealTimers();
  });

  it('throws if credentials are missing and fetchproxy is disabled', async () => {
    delete process.env.OFW_USERNAME;
    delete process.env.OFW_PASSWORD;
    process.env.OFW_DISABLE_FETCHPROXY = '1';
    const client = new OFWClient();
    await expect(client.request('GET', '/pub/v1/test')).rejects.toThrow('OFW_USERNAME');
    delete process.env.OFW_DISABLE_FETCHPROXY;
  });

  it('a rejected password is not re-sent on every later tool call (BUG-1 latch)', async () => {
    const rejected = { status: 200, body: '<html>login</html>', headers: { 'content-type': 'text/html' } };
    const spy = mockFetch([LOGIN_INIT, rejected, LOGIN_INIT, rejected, LOGIN_INIT, rejected]);
    const client = new OFWClient();
    await expect(client.request('GET', '/pub/v1/a')).rejects.toThrow(/not accepted/);
    await expect(client.request('GET', '/pub/v1/b')).rejects.toThrow(/already rejected/);
    await expect(client.request('GET', '/pub/v1/c')).rejects.toThrow(/already rejected/);
    // One login attempt (GET form + POST) total, however many tools retried.
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('throws if login POST returns non-2xx', async () => {
    mockFetch([
      LOGIN_INIT,
      { status: 401, body: {}, headers: { 'content-type': 'application/json' } },
    ]);

    const client = new OFWClient();
    await expect(client.request('GET', '/pub/v1/test')).rejects.toThrow('OFW login failed');
  });

  it('throws if login returns non-JSON (e.g. redirect to login page)', async () => {
    // No content-type header → exercises the ?? '' fallback and the non-JSON branch
    mockFetch([
      LOGIN_INIT,
      { status: 200, body: '<html>login page</html>' },
    ]);

    const client = new OFWClient();
    await expect(client.request('GET', '/pub/v1/test')).rejects.toThrow('unexpected response');
  });

  it('proceeds without Cookie header when init response has no set-cookie', async () => {
    const spy = mockFetch([
      { status: 303, headers: {} }, // no set-cookie
      LOGIN_SUCCESS,
      { status: 200, body: { ok: true } },
    ]);

    const client = new OFWClient();
    await client.request('GET', '/pub/v1/test');

    const loginCall = spy.mock.calls[1][1] as RequestInit;
    const headers = loginCall.headers as Record<string, string>;
    expect(headers['Cookie']).toBeUndefined();
  });

  it('throws on non-2xx API response', async () => {
    mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 500, body: {} },
    ]);

    const client = new OFWClient();
    await expect(client.request('GET', '/pub/v1/test')).rejects.toThrow('500');
  });

  it('includes the (whitespace-collapsed) error body in the thrown message', async () => {
    mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 409, body: { validationErrors: [{ field: 'payerId', text: 'Must be a parent' }] } },
    ]);

    const client = new OFWClient();
    await expect(client.request('POST', '/pub/v2/expense', {})).rejects.toThrow(
      /OFW API error: 409 409 for POST \/pub\/v2\/expense — .*Must be a parent/,
    );
  });

  it('omits the separator when the error body is empty', async () => {
    const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS]);
    const client = new OFWClient();
    await client.request('GET', '/pub/v1/warmup');
    spy.mockResolvedValueOnce({
      ok: false,
      status: 502,
      statusText: 'Bad Gateway',
      headers: { get: () => null, getSetCookie: () => [] },
      text: async () => '   ',
    } as unknown as Response);
    await expect(client.request('GET', '/pub/v1/test')).rejects.toThrow(
      /^OFW API error: 502 Bad Gateway for GET \/pub\/v1\/test$/,
    );
  });

  it('sends Authorization header with token', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, body: {} },
    ]);

    const client = new OFWClient();
    await client.request('GET', '/pub/v1/test');

    const requestCall = spy.mock.calls[2];
    const init = requestCall[1] as RequestInit;
    expect((init.headers as Record<string, string>)['Authorization']).toBe(`Bearer ${MOCK_TOKEN}`);
  });

  it('sends JSON body when body is provided', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, body: {} },
    ]);

    const client = new OFWClient();
    await client.request('POST', '/pub/v1/test', { foo: 'bar' });

    const requestCall = spy.mock.calls[2];
    const init = requestCall[1] as RequestInit;
    expect(init.body).toBe(JSON.stringify({ foo: 'bar' }));
  });

  it('sends FormData body without Content-Type header', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, body: {} },
    ]);

    const form = new FormData();
    form.append('messageIds', '42');
    const client = new OFWClient();
    await client.request('DELETE', '/pub/v1/messages', form);

    const init = spy.mock.calls[2][1] as RequestInit;
    const h = init.headers as Record<string, string>;
    expect(h['Content-Type']).toBeUndefined();
    expect(init.body).toBe(form);
  });

  it('re-authenticates when the cached token enters the expiry skew window', async () => {
    // Six-hour TTL with a five-minute skew: once we're within five
    // minutes of expiry, the next request should trigger a fresh login
    // (init + login + api), not reuse the cached token.
    vi.useFakeTimers();
    try {
      const start = new Date('2026-06-01T00:00:00Z');
      vi.setSystemTime(start);

      const spy = mockFetch([
        LOGIN_INIT,
        LOGIN_SUCCESS,
        { status: 200, body: { ok: 1 } },
        // Second request, after expiry, triggers a fresh login pair:
        LOGIN_INIT,
        LOGIN_SUCCESS,
        { status: 200, body: { ok: 2 } },
      ]);

      const client = new OFWClient();
      await client.request('GET', '/pub/v1/test');
      expect(spy).toHaveBeenCalledTimes(3); // init + login + api

      // Move 5h 56m into the future — past the 5-min skew, so the token
      // is "expiring soon" and the client should re-auth on next call.
      vi.setSystemTime(new Date(start.getTime() + (5 * 60 + 56) * 60 * 1000));

      await client.request('GET', '/pub/v1/test');
      expect(spy).toHaveBeenCalledTimes(6); // re-init + re-login + api
    } finally {
      vi.useRealTimers();
    }
  });

  it('sends ofw-client and ofw-version headers', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, body: {} },
    ]);

    const client = new OFWClient();
    await client.request('GET', '/pub/v1/test');

    const init = spy.mock.calls[2][1] as RequestInit;
    const h = init.headers as Record<string, string>;
    expect(h['ofw-client']).toBe('WebApplication');
    expect(h['ofw-version']).toBe('1.0.0');
  });

  // Asserted on the fetch calls themselves, not the header helper: a call site
  // that stops using the helper must fail here (#488).
  it.each([
    ['the default', undefined, DEFAULT_OFW_USER_AGENT],
    ['an OFW_USER_AGENT override', 'CustomAgent/2.0', 'CustomAgent/2.0'],
  ])('sends %s User-Agent on sign-in, JSON, upload and download requests', async (_label, env, expected) => {
    vi.stubEnv('OFW_USER_AGENT', env);
    try {
      const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS]);
      const client = new OFWClient();
      await client.request('GET', '/pub/v1/test');
      await client.request('POST', '/pub/v1/upload', new FormData());
      await client.requestBinary('GET', '/pub/v1/download');

      const sent = spy.mock.calls.map(([url, init]) => [
        new URL(url as string).pathname,
        new Headers(init?.headers).get('user-agent'),
      ]);
      expect(sent).toEqual([
        ['/ofw/login.form', expected],
        ['/ofw/login', expected],
        ['/pub/v1/test', expected],
        ['/pub/v1/upload', expected],
        ['/pub/v1/download', expected],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  describe('response body timeout', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubEnv('OFW_REQUEST_TIMEOUT_MS', '100');
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    });

    function injectedClient() {
      return new OFWClient({ resolveAuth: async () => ({ token: MOCK_TOKEN, source: 'env' }) });
    }

    // Headers resolve immediately; only body I/O waits for fetch's signal.
    function stalledResponse(signal: AbortSignal, status: number, contentType: string) {
      const wait = vi.fn(() => new Promise<never>((_resolve, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      const response = {
        ok: status === 200, status, statusText: String(status),
        headers: new Headers({ 'content-type': contentType }),
        text: wait, arrayBuffer: wait,
        body: { cancel: vi.fn(async () => undefined) },
        clone: () => response,
      } as unknown as Response;
      return { response, wait };
    }

    it.each([
      ['JSON', 200, 'application/json', false],
      ['binary', 200, 'application/octet-stream', true],
      ['error', 500, 'application/json', false],
      ['429 edge probe', 429, 'text/html', false],
      ['401 edge probe', 401, 'text/html', false],
    ] as const)('bounds a stalled %s body after prompt headers', async (_name, status, contentType, binary) => {
      let signal!: AbortSignal;
      let wait!: ReturnType<typeof vi.fn>;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        signal = init!.signal!;
        const stalled = stalledResponse(signal, status, contentType);
        wait = stalled.wait;
        return stalled.response;
      });
      const client = injectedClient();
      let failure: unknown;
      const promise = (binary ? client.requestBinary('GET', '/pub/v1/stalled') : client.request('GET', '/pub/v1/stalled'))
        .catch((err) => { failure = err; });
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(wait).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      // Assert settlement without awaiting a forever-pending regression.
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('timed out after 100ms: GET /pub/v1/stalled');
      expect(signal.aborted).toBe(true);
      await promise;
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([401, 429])('bounds a stalled %s body release without retrying', async (status) => {
      const cancel = vi.fn(() => new Promise<void>(() => {}));
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: false, status, statusText: String(status),
        headers: new Headers({ 'content-type': 'application/json' }),
        body: { cancel },
      } as unknown as Response);
      let failure: unknown;
      const promise = injectedClient().request('GET', '/pub/v1/stalled').catch((err) => { failure = err; });
      await vi.advanceTimersByTimeAsync(0);
      expect(cancel).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('timed out after 100ms');
      await promise;
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([401, 429])('gives the replay after %s a fresh body deadline', async (status) => {
      const signals: AbortSignal[] = [];
      let finishRelease!: () => void;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        signals.push(init!.signal!);
        if (signals.length === 1) {
          return {
            ok: false, status, statusText: String(status),
            headers: new Headers({ 'content-type': 'application/json' }),
            body: { cancel: () => new Promise<void>((resolve) => { finishRelease = resolve; }) },
          } as unknown as Response;
        }
        return stalledResponse(init!.signal!, 200, 'application/json').response;
      });
      let failure: unknown;
      const promise = injectedClient().request('GET', '/pub/v1/stalled').catch((err) => { failure = err; });
      await vi.advanceTimersByTimeAsync(80);
      finishRelease();
      await vi.advanceTimersByTimeAsync(status === 429 ? 2000 : 0);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(signals[0].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(99);
      expect(failure).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).message).toContain('timed out after 100ms');
      await promise;
      expect(signals[1].aborted).toBe(true);
      expect(signals[0].aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each(['success', 'parse error', 'HTTP error', 'edge block', 'body failure'])('clears the timer after %s', async (kind) => {
      const status = kind === 'HTTP error' ? 500 : kind === 'edge block' ? 403 : 200;
      const response = new Response(kind === 'parse error' ? '{' : '{}', {
        status, headers: kind === 'edge block' ? { 'cf-mitigated': 'challenge' } : {},
      });
      if (kind === 'body failure') vi.spyOn(response, 'text').mockRejectedValue(new Error('broken body'));
      let signal!: AbortSignal;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        signal = init!.signal!;
        return response;
      });
      const promise = injectedClient().request('GET', '/pub/v1/test');
      if (kind === 'success') await expect(promise).resolves.toEqual({});
      else await expect(promise).rejects.toThrow();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(200);
      expect(signal.aborted).toBe(false);
    });

    it('rejects an already-aborted caller without starting fetch', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const caller = new AbortController();
      const reason = new Error('caller already left');
      caller.abort(reason);
      await expect(withCallSignal(caller.signal, () => injectedClient().request('GET', '/pub/v1/stalled'))).rejects.toBe(reason);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('preserves ambient cancellation during body reads without diagnosing a timeout', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) =>
        stalledResponse(init!.signal!, 200, 'application/json').response);
      const caller = new AbortController();
      const reason = new Error('caller went away');
      const promise = withCallSignal(caller.signal, () => injectedClient().request('GET', '/pub/v1/stalled'));
      const assertion = expect(promise).rejects.toBe(reason);
      await vi.advanceTimersByTimeAsync(0);
      caller.abort(reason);
      await assertion;
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('request timeout', () => {
    // Helper: handle the login fetches normally, then hang on subsequent
    // calls until the request's AbortSignal fires. This is the shape of a
    // stuck upstream — fetch never resolves, and prior to the timeout fix
    // it would burn the entire client-side budget.
    function mockLoginThenHang(): ReturnType<typeof vi.spyOn> {
      let call = 0;
      return vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
        call++;
        if (call === 1) {
          // LOGIN_INIT
          return Promise.resolve({
            ok: false, status: 303, statusText: '303',
            headers: {
              get: (k: string) => k.toLowerCase() === 'set-cookie' ? 'SESSION=x' : null,
              getSetCookie: () => ['SESSION=x'],
            },
            text: async () => '', json: async () => null,
          } as unknown as Response);
        }
        if (call === 2) {
          // LOGIN_SUCCESS
          return Promise.resolve({
            ok: true, status: 200, statusText: '200',
            headers: {
              get: (k: string) => k.toLowerCase() === 'content-type' ? 'application/json' : null,
              getSetCookie: () => [],
            },
            text: async () => JSON.stringify({ auth: MOCK_TOKEN }),
            json: async () => ({ auth: MOCK_TOKEN }),
          } as unknown as Response);
        }
        // Hang until aborted. Fetch contract: rejects with the signal's
        // reason (or a DOMException) when the signal aborts.
        return new Promise((_resolve, reject) => {
          const signal = (init as RequestInit | undefined)?.signal;
          if (!signal) return; // hang forever — test will time itself out
          signal.addEventListener('abort', () => {
            const err: Error & { name?: string } = new Error(
              (signal.reason as Error | undefined)?.message ?? 'aborted',
            );
            err.name = 'AbortError';
            reject(err);
          });
        });
      });
    }

    afterEach(() => {
      delete process.env.OFW_REQUEST_TIMEOUT_MS;
    });

    it('aborts a hung request after the default 30s timeout with a clear error', async () => {
      vi.useFakeTimers();
      try {
        mockLoginThenHang();
        const client = new OFWClient();
        const promise = client.request('GET', '/pub/v3/messages?folders=42&page=1&size=50');
        promise.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(promise).rejects.toThrow(
          /OFW API request timed out after 30000ms.*GET \/pub\/v3\/messages/,
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('respects OFW_REQUEST_TIMEOUT_MS override', async () => {
      process.env.OFW_REQUEST_TIMEOUT_MS = '5000';
      vi.useFakeTimers();
      try {
        mockLoginThenHang();
        const client = new OFWClient();
        const promise = client.request('GET', '/pub/v3/messages');
        promise.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(promise).rejects.toThrow(/timed out after 5000ms/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not fire the timeout when the request completes promptly', async () => {
      vi.useFakeTimers();
      try {
        mockFetch([
          LOGIN_INIT,
          LOGIN_SUCCESS,
          { status: 200, body: { ok: true } },
        ]);
        const client = new OFWClient();
        const result = await client.request<{ ok: boolean }>('GET', '/pub/v1/test');
        // Advance well past the default timeout to prove the timer is cleared.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(result).toEqual({ ok: true });
      } finally {
        vi.useRealTimers();
      }
    });

    it('binaries also respect the timeout', async () => {
      vi.useFakeTimers();
      try {
        mockLoginThenHang();
        const client = new OFWClient();
        const promise = client.requestBinary('GET', '/pub/v1/myfiles/1/data');
        promise.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(promise).rejects.toThrow(/timed out after 30000ms/);
      } finally {
        vi.useRealTimers();
      }
    });

    it('propagates non-abort fetch errors (e.g. ECONNREFUSED) unchanged', async () => {
      let call = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        call++;
        if (call === 1) {
          return {
            ok: false, status: 303, statusText: '303',
            headers: {
              get: (k: string) => k.toLowerCase() === 'set-cookie' ? 'SESSION=x' : null,
              getSetCookie: () => ['SESSION=x'],
            },
            text: async () => '', json: async () => null,
          } as unknown as Response;
        }
        if (call === 2) {
          return {
            ok: true, status: 200, statusText: '200',
            headers: {
              get: (k: string) => k.toLowerCase() === 'content-type' ? 'application/json' : null,
              getSetCookie: () => [],
            },
            text: async () => JSON.stringify({ auth: MOCK_TOKEN }),
            json: async () => ({ auth: MOCK_TOKEN }),
          } as unknown as Response;
        }
        throw new Error('connect ECONNREFUSED');
      });
      const client = new OFWClient();
      await expect(client.request('GET', '/pub/v1/test')).rejects.toThrow('connect ECONNREFUSED');
    });

    it('logs the timeout and error paths via OFW_DEBUG_LOG when enabled', async () => {
      const originalDebug = process.env.OFW_DEBUG_LOG;
      process.env.OFW_DEBUG_LOG = '1';
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.useFakeTimers();
      try {
        mockLoginThenHang();
        const client = new OFWClient();
        const promise = client.request('GET', '/pub/v1/timeout-check');
        promise.catch(() => undefined);
        await vi.advanceTimersByTimeAsync(30_000);
        await expect(promise).rejects.toThrow(/timed out after 30000ms/);

        const lines = errSpy.mock.calls.map((c) => String(c[0]));
        expect(lines.some((l) => l.includes('⏱ TIMEOUT after') && l.includes('/pub/v1/timeout-check'))).toBe(true);
      } finally {
        vi.useRealTimers();
        if (originalDebug === undefined) delete process.env.OFW_DEBUG_LOG;
        else process.env.OFW_DEBUG_LOG = originalDebug;
      }
    });

    describe('OFW_DEBUG_LOG body redaction on a hosted server', () => {
      const SENTINEL = 'co-parent-private-message-body';
      let saved: { debug?: string; dataDir?: string };
      beforeEach(() => {
        saved = { debug: process.env.OFW_DEBUG_LOG, dataDir: process.env.MCP_DATA_DIR };
        process.env.OFW_DEBUG_LOG = '1';
      });
      afterEach(() => {
        if (saved.debug === undefined) delete process.env.OFW_DEBUG_LOG;
        else process.env.OFW_DEBUG_LOG = saved.debug;
        if (saved.dataDir === undefined) delete process.env.MCP_DATA_DIR;
        else process.env.MCP_DATA_DIR = saved.dataDir;
      });

      async function debugLines(): Promise<string[]> {
        const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        mockFetch([LOGIN_INIT, LOGIN_SUCCESS, { status: 200, body: { text: SENTINEL } }]);
        const client = new OFWClient();
        await client.request('POST', '/pub/v3/messages', { body: SENTINEL });
        return errSpy.mock.calls.map((c) => String(c[0]));
      }

      it('logs request and response bodies in full locally', async () => {
        delete process.env.MCP_DATA_DIR;
        const lines = await debugLines();
        expect(lines.some((l) => l.includes('response body:') && l.includes(SENTINEL))).toBe(true);
        expect(lines.some((l) => l.includes('body:') && !l.includes('response') && l.includes(SENTINEL))).toBe(true);
      });

      it('elides request and response bodies when hosted (MCP_DATA_DIR set)', async () => {
        process.env.MCP_DATA_DIR = '/data';
        const lines = await debugLines();
        expect(lines.some((l) => l.includes(SENTINEL))).toBe(false);
        expect(lines.some((l) => l.includes('response body:') && l.includes('elided'))).toBe(true);
        expect(lines.some((l) => l.includes('→ POST'))).toBe(true);
      });
    });

    it('logs non-abort fetch errors via OFW_DEBUG_LOG when enabled', async () => {
      const originalDebug = process.env.OFW_DEBUG_LOG;
      process.env.OFW_DEBUG_LOG = '1';
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        let call = 0;
        vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
          call++;
          if (call === 1) {
            return {
              ok: false, status: 303, statusText: '303',
              headers: {
              get: (k: string) => k.toLowerCase() === 'set-cookie' ? 'SESSION=x' : null,
              getSetCookie: () => ['SESSION=x'],
            },
              text: async () => '', json: async () => null,
            } as unknown as Response;
          }
          if (call === 2) {
            return {
              ok: true, status: 200, statusText: '200',
              headers: {
              get: (k: string) => k.toLowerCase() === 'content-type' ? 'application/json' : null,
              getSetCookie: () => [],
            },
              text: async () => JSON.stringify({ auth: MOCK_TOKEN }),
              json: async () => ({ auth: MOCK_TOKEN }),
            } as unknown as Response;
          }
          throw new Error('socket hang up');
        });
        const client = new OFWClient();
        await expect(client.request('GET', '/pub/v1/err-check')).rejects.toThrow('socket hang up');

        const lines = errSpy.mock.calls.map((c) => String(c[0]));
        expect(lines.some((l) => l.includes('✗ socket hang up') && l.includes('/pub/v1/err-check'))).toBe(true);
      } finally {
        if (originalDebug === undefined) delete process.env.OFW_DEBUG_LOG;
        else process.env.OFW_DEBUG_LOG = originalDebug;
      }
    });
  });

  describe('OFW_DEBUG_LOG', () => {
    let originalDebug: string | undefined;
    let errSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      originalDebug = process.env.OFW_DEBUG_LOG;
      process.env.OFW_DEBUG_LOG = '1';
      errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
      if (originalDebug === undefined) delete process.env.OFW_DEBUG_LOG;
      else process.env.OFW_DEBUG_LOG = originalDebug;
    });

    it('logs request method/url/headers/body and response status+body when enabled', async () => {
      mockFetch([
        LOGIN_INIT,
        LOGIN_SUCCESS,
        { status: 200, body: { ok: true } },
      ]);
      const client = new OFWClient();
      await client.request('POST', '/pub/v3/messages', { foo: 'bar' });

      const lines = errSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      const debugLines = lines.filter((l: string) => l.startsWith('[ofw-debug]'));
      expect(debugLines.some((l: string) => l.includes('→ POST'))).toBe(true);
      expect(debugLines.some((l: string) => l.includes('"foo":"bar"'))).toBe(true);
      // Authorization header is redacted via mcp-utils redactSecrets — the
      // token never appears in the log, only the [REDACTED] placeholder
      // (mcp-utils >=2.4 masks the whole header value, scheme included).
      expect(debugLines.some((l: string) => l.includes('"Authorization":"[REDACTED]"'))).toBe(true);
      expect(debugLines.some((l: string) => l.includes(MOCK_TOKEN) && l.includes('headers:'))).toBe(false);
      expect(debugLines.some((l: string) => l.includes('← 200'))).toBe(true);
      expect(debugLines.some((l: string) => l.includes('response body:'))).toBe(true);
    });

    it('logs FormData payloads as a key summary, not the full multipart contents', async () => {
      mockFetch([
        LOGIN_INIT,
        LOGIN_SUCCESS,
        { status: 200, body: {} },
      ]);
      const form = new FormData();
      form.append('messageIds', '42');
      form.append('messageIds', '43');
      const client = new OFWClient();
      await client.request('DELETE', '/pub/v1/messages', form);

      const lines = errSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(lines.some((l: string) => l.includes('<FormData entries=messageIds,messageIds>'))).toBe(true);
    });

    it('logs <none> for a bodyless request', async () => {
      mockFetch([
        LOGIN_INIT,
        LOGIN_SUCCESS,
        { status: 200, body: {} },
      ]);
      const client = new OFWClient();
      await client.request('GET', '/pub/v1/test');

      const lines = errSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(lines.some((l: string) => l.includes('body: <none>'))).toBe(true);
    });

    it('marks retried requests in the log', async () => {
      mockFetch([
        LOGIN_INIT,
        LOGIN_SUCCESS,
        { status: 401, body: {} },
        LOGIN_INIT,
        LOGIN_SUCCESS,
        { status: 200, body: { ok: true } },
      ]);
      const client = new OFWClient();
      await client.request('GET', '/pub/v1/test');
      const lines = errSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(lines.some((l: string) => l.includes('(retry)'))).toBe(true);
    });

    it('logs <empty> when response body is genuinely empty', async () => {
      // Hand-stub the API call's text() to return '' so we exercise the
      // `text || '<empty>'` branch in client.ts (the shared mockFetch
      // JSON.stringifies its body, which never yields an empty string).
      let call = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        call++;
        if (call === 1) {
          return {
            ok: false, status: 303, statusText: '303',
            headers: {
              get: (k: string) => k.toLowerCase() === 'set-cookie' ? 'SESSION=x' : null,
              getSetCookie: () => ['SESSION=x'],
            },
            text: async () => '', json: async () => null,
          } as unknown as Response;
        }
        if (call === 2) {
          return {
            ok: true, status: 200, statusText: '200',
            headers: {
              get: (k: string) => k.toLowerCase() === 'content-type' ? 'application/json' : null,
              getSetCookie: () => [],
            },
            text: async () => JSON.stringify({ auth: MOCK_TOKEN }),
            json: async () => ({ auth: MOCK_TOKEN }),
          } as unknown as Response;
        }
        return {
          ok: true, status: 200, statusText: '200',
          headers: { get: () => null },
          text: async () => '',
        } as unknown as Response;
      });
      const client = new OFWClient();
      await client.request('GET', '/pub/v1/test');
      const lines = errSpy.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(lines.some((l: string) => l === '[ofw-debug] response body: <empty>')).toBe(true);
    });
  });
});

describe('OFWClient.requestBinary', () => {
  beforeEach(() => {
    process.env.OFW_USERNAME = 'test@example.com';
    process.env.OFW_PASSWORD = 'testpass';
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it('returns body as Buffer with content-type and parsed filename', async () => {
    mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, bytes: PNG_BYTES, headers: {
        'content-type': 'image/png',
        'content-disposition': 'attachment; filename="kid.png"',
      } },
    ]);

    const client = new OFWClient();
    const r = await client.requestBinary('GET', '/pub/v1/myfiles/1/data');

    expect(Buffer.isBuffer(r.body)).toBe(true);
    expect(r.body.equals(Buffer.from(PNG_BYTES))).toBe(true);
    expect(r.contentType).toBe('image/png');
    expect(r.suggestedFileName).toBe('kid.png');
  });

  it('sends Authorization, ofw-* headers, and Accept: application/octet-stream', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 200, bytes: PNG_BYTES },
    ]);

    const client = new OFWClient();
    await client.requestBinary('GET', '/pub/v1/myfiles/1/data');

    const init = spy.mock.calls[2][1] as RequestInit;
    const h = init.headers as Record<string, string>;
    expect(h['Authorization']).toBe(`Bearer ${MOCK_TOKEN}`);
    expect(h['Accept']).toBe('application/octet-stream');
    expect(h['ofw-client']).toBe('WebApplication');
    expect(h['ofw-version']).toBe('1.0.0');
    expect(h['Content-Type']).toBeUndefined();
  });

  it('re-logs in and retries on 401', async () => {
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 401, body: {} },
      LOGIN_INIT,
      { ...LOGIN_SUCCESS, body: { auth: 'new-token', redirectUrl: '/' } },
      { status: 200, bytes: PNG_BYTES },
    ]);

    const client = new OFWClient();
    const r = await client.requestBinary('GET', '/pub/v1/myfiles/1/data');
    expect(r.body.length).toBe(PNG_BYTES.length);
    expect(spy).toHaveBeenCalledTimes(6);
  });

  it('throws on a second 401', async () => {
    mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 401, body: {} },
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 401, body: {} },
    ]);

    const client = new OFWClient();
    await expect(client.requestBinary('GET', '/pub/v1/myfiles/1/data')).rejects.toThrow('401');
  });

  it('waits 2s and retries on 429', async () => {
    vi.useFakeTimers();
    const spy = mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 429, body: {} },
      { status: 200, bytes: PNG_BYTES },
    ]);

    const client = new OFWClient();
    const promise = client.requestBinary('GET', '/pub/v1/myfiles/1/data');
    await vi.advanceTimersByTimeAsync(2000);
    const r = await promise;

    expect(r.body.length).toBe(PNG_BYTES.length);
    expect(spy).toHaveBeenCalledTimes(4);
    vi.useRealTimers();
  });

  it('throws "Rate limited" on a second 429 (matches request() behavior)', async () => {
    vi.useFakeTimers();
    mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 429, body: {} },
      { status: 429, body: {} },
    ]);

    const client = new OFWClient();
    const promise = client.requestBinary('GET', '/pub/v1/myfiles/1/data');
    promise.catch(() => {});
    await vi.advanceTimersByTimeAsync(2000);
    await expect(promise).rejects.toThrow('Rate limited');
    vi.useRealTimers();
  });

  it('throws on non-2xx response', async () => {
    mockFetch([
      LOGIN_INIT,
      LOGIN_SUCCESS,
      { status: 500, body: {} },
    ]);

    const client = new OFWClient();
    await expect(client.requestBinary('GET', '/pub/v1/myfiles/1/data')).rejects.toThrow('500');
  });

  describe('Content-Disposition filename parsing', () => {
    async function downloadWithCD(cd: string | undefined): Promise<string | null> {
      const headers: Record<string, string> = { 'content-type': 'application/octet-stream' };
      if (cd !== undefined) headers['content-disposition'] = cd;
      mockFetch([
        LOGIN_INIT,
        LOGIN_SUCCESS,
        { status: 200, bytes: new Uint8Array([1, 2, 3]), headers },
      ]);
      const client = new OFWClient();
      const r = await client.requestBinary('GET', '/pub/v1/myfiles/1/data');
      return r.suggestedFileName;
    }

    it('decodes RFC 6266 filename*=UTF-8\'\'percent-encoded', async () => {
      expect(await downloadWithCD("attachment; filename*=UTF-8''Hello%20World.pdf")).toBe('Hello World.pdf');
    });

    it('decodes filename*= without the UTF-8\'\' prefix', async () => {
      expect(await downloadWithCD('attachment; filename*=Hello%20World.pdf')).toBe('Hello World.pdf');
    });

    it('prefers filename*= over legacy filename=', async () => {
      expect(await downloadWithCD(
        'attachment; filename="legacy.pdf"; filename*=UTF-8\'\'fancy%20name.pdf',
      )).toBe('fancy name.pdf');
    });

    it('matches legacy quoted filename', async () => {
      expect(await downloadWithCD('attachment; filename="legacy file.pdf"')).toBe('legacy file.pdf');
    });

    it('matches legacy unquoted filename', async () => {
      expect(await downloadWithCD('attachment; filename=legacy.pdf')).toBe('legacy.pdf');
    });

    it('falls back to the raw value when filename*= has broken percent-encoding', async () => {
      // %ZZ is invalid → decodeURIComponent throws → we keep the raw token.
      expect(await downloadWithCD("attachment; filename*=UTF-8''bad%ZZname.pdf")).toBe('bad%ZZname.pdf');
    });

    it('matches parameter names case-insensitively', async () => {
      expect(await downloadWithCD("attachment; FILENAME*=UTF-8''Up%20Case.pdf")).toBe('Up Case.pdf');
      expect(await downloadWithCD('attachment; FileName="Mixed.pdf"')).toBe('Mixed.pdf');
    });

    it('prefers a valid filename= over a filename*= with broken percent-encoding', async () => {
      expect(await downloadWithCD(
        "attachment; filename=\"good.pdf\"; filename*=UTF-8''bad%ZZname.pdf",
      )).toBe('good.pdf');
    });

    it('does not mistake a longer parameter name ending in filename for filename', async () => {
      expect(await downloadWithCD('attachment; xfilename="evil.pdf"')).toBeNull();
    });

    it('returns null when there is no Content-Disposition header', async () => {
      expect(await downloadWithCD(undefined)).toBeNull();
    });

    it('returns null when Content-Disposition has no filename', async () => {
      expect(await downloadWithCD('attachment')).toBeNull();
    });
  });
});

describe('OFWClient — config/auth fallback branches', () => {
  beforeEach(() => {
    process.env.OFW_USERNAME = 'test@example.com';
    process.env.OFW_PASSWORD = 'testpass';
  });
  afterEach(() => vi.restoreAllMocks());

  it('reads OFW_REQUEST_TIMEOUT_MS (valid → used, invalid → default)', async () => {
    const orig = process.env.OFW_REQUEST_TIMEOUT_MS;
    try {
      mockFetch([LOGIN_INIT, LOGIN_SUCCESS, { status: 200, body: {} }, { status: 200, body: {} }]);
      const client = new OFWClient();
      process.env.OFW_REQUEST_TIMEOUT_MS = '5000';
      await client.request('GET', '/pub/v1/a'); // valid number → `? n`
      process.env.OFW_REQUEST_TIMEOUT_MS = 'not-a-number';
      await client.request('GET', '/pub/v1/b'); // invalid → `: DEFAULT`
    } finally {
      if (orig === undefined) delete process.env.OFW_REQUEST_TIMEOUT_MS;
      else process.env.OFW_REQUEST_TIMEOUT_MS = orig;
    }
  });

  it('falls back to a TTL-based token expiry when resolveAuth returns no expiresAt', async () => {
    const auth = await import('../src/auth.js');
    const spy = vi.spyOn(auth, 'resolveAuth').mockResolvedValue({ token: 'tok', expiresAt: undefined, source: 'env' });
    mockFetch([{ status: 200, body: { data: 'ok' } }]); // resolveAuth mocked → no login fetches
    const client = new OFWClient();
    await client.request('GET', '/pub/v1/x');
    expect(spy).toHaveBeenCalled();
  });

  it('does not re-mint after a failed renewal', async () => {
    // OFW has no refresh grant: renewing IS logging in. So a failed renewal
    // must surface, not trigger the library's re-mint-on-revoked recovery,
    // which would repeat the exact call that just failed against a login
    // endpoint. (`isRefreshRevoked: () => false` is what turns that off.)
    const auth = await import('../src/auth.js');
    // The bootstrap must SUCCEED first — a failed bootstrap never reaches the
    // recovery path, so mocking a straight rejection would exercise nothing.
    // Hand back an already-expired token so the next request forces a renewal,
    // and fail that.
    const spy = vi
      .spyOn(auth, 'resolveAuth')
      .mockResolvedValueOnce({ token: 'expired', expiresAt: new Date(Date.now() - 1), source: 'env' })
      .mockRejectedValue(new Error('OFW login failed — check OFW_USERNAME/OFW_PASSWORD'));
    mockFetch([]);
    const client = new OFWClient();
    await expect(client.request('GET', '/pub/v1/x')).rejects.toThrow(/OFW login failed/);
    // Twice: the bootstrap, then the one failed renewal. A third would be the
    // re-mint this deliberately turns off.
    expect(spy).toHaveBeenCalledTimes(2);
  });
});

describe('OFWClient — injectable auth resolver', () => {
  afterEach(() => vi.restoreAllMocks());

  it('uses the injected resolver to supply the bearer token on requests', async () => {
    // No OFW_USERNAME/OFW_PASSWORD needed: the injected resolver is the sole
    // source of credentials. The mocked fetch has only ONE response (the API
    // call) — there are no login fetches because the global resolveAuth path
    // is never taken.
    delete process.env.OFW_USERNAME;
    delete process.env.OFW_PASSWORD;
    const injected = vi.fn(async () => ({
      token: 'injected-token-xyz',
      expiresAt: new Date(Date.now() + 3_600_000),
      source: 'env' as const,
    }));
    const spy = mockFetch([{ status: 200, body: { ok: true } }]);

    const client = new OFWClient({ resolveAuth: injected });
    await client.request('GET', '/pub/v1/test');

    expect(injected).toHaveBeenCalled();
    // Only the API fetch — no login round-trip.
    expect(spy).toHaveBeenCalledTimes(1);
    const init = spy.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer injected-token-xyz');
  });

  it('drives the global resolveAuth path when constructed with no args', async () => {
    process.env.OFW_USERNAME = 'test@example.com';
    process.env.OFW_PASSWORD = 'testpass';
    const auth = await import('../src/auth.js');
    const globalSpy = vi.spyOn(auth, 'resolveAuth').mockResolvedValue({
      token: 'global-token',
      expiresAt: undefined,
      source: 'env',
    });
    const spy = mockFetch([{ status: 200, body: { ok: true } }]);

    const client = new OFWClient();
    await client.request('GET', '/pub/v1/test');

    expect(globalSpy).toHaveBeenCalled();
    const init = spy.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer global-token');
  });
});

/**
 * The caller's cancellation reaching OFW (mcp-utils `cancel`).
 *
 * Until this the only thing that could stop an OFW request was the client's
 * own timeout, so a cancelled tool call held it open for the full budget
 * while the child burned the CPU mcp-host meters it on. Measured on that
 * fleet: claude.ai sent 101 cancellations in the week to 2026-09-20.
 */
describe('cancellation', () => {
  beforeEach(() => {
    process.env.OFW_USERNAME = 'test@example.com';
    process.env.OFW_PASSWORD = 'testpass';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hands fetch a signal the CALLER can trip, on the login legs and the request', async () => {
    // What changed is the signal reaching `fetch`; that an aborted signal
    // ends a request is fetch's own behaviour, covered in mcp-utils. Testing
    // it here through a hanging fetch only buys a timeout when some other
    // part of the login flow stalls, which is what the first cut did.
    const signals: (AbortSignal | null | undefined)[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      signals.push((init as RequestInit | undefined)?.signal);
      return {
        ok: true,
        status: 200,
        statusText: '200',
        headers: {
          get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null),
          getSetCookie: () => [],
        },
        json: async () => ({ auth: MOCK_TOKEN, redirectUrl: '/app/home', data: 'ok' }),
        text: async () => '{}',
      } as unknown as Response;
    });

    const controller = new AbortController();
    await withCallSignal(controller.signal, () => new OFWClient().request('GET', '/pub/v1/test'));

    // Every leg — both login fetches and the request itself.
    expect(signals.length).toBeGreaterThanOrEqual(3);
    for (const [i, signal] of signals.entries()) {
      expect(signal, `leg ${i} was given no signal`).toBeInstanceOf(AbortSignal);
    }
    // ...and they are the CALLER's, not just the client's own timeout: one
    // abort trips all of them.
    controller.abort(new Error('caller went away'));
    for (const [i, signal] of signals.entries()) {
      expect(signal!.aborted, `leg ${i} did not honour the caller`).toBe(true);
    }
  });
});

// What `ofw_healthcheck` reports. It used to call `resolveAuth()` itself — a
// full login (or a fresh browser bridge) on EVERY healthcheck, ignoring the
// six-hour token the client already held (chrischall/fleet-audit#881). It now
// asks the client, which answers from its TokenManager.
describe('OFWClient.credentialStatus', () => {
  beforeEach(() => {
    process.env.OFW_USERNAME = 'test@example.com';
    process.env.OFW_PASSWORD = 'testpass';
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports which path minted the token and when it expires, never the token', async () => {
    const expiresAt = new Date('2030-01-01T00:00:00.000Z');
    const client = new OFWClient({
      resolveAuth: async () => ({ token: MOCK_TOKEN, source: 'fetchproxy', expiresAt }),
    });
    const status = await client.credentialStatus();
    expect(status).toEqual({ source: 'fetchproxy', expiresAt });
    expect(JSON.stringify(status)).not.toContain(MOCK_TOKEN);
  });

  it('reuses the token the client already holds instead of logging in again', async () => {
    const resolve = vi.fn(async () => ({ token: MOCK_TOKEN, source: 'env' as const }));
    const client = new OFWClient({ resolveAuth: resolve });
    await client.credentialStatus();
    await client.credentialStatus();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('shares the token with real tool calls: a request after it does not log in again', async () => {
    const spy = mockFetch([LOGIN_INIT, LOGIN_SUCCESS, { status: 200, body: { profiles: [] } }]);
    const client = new OFWClient();
    const status = await client.credentialStatus();
    expect(status.source).toBe('env');
    await client.request('GET', '/pub/v2/profiles');
    // One login (GET form + POST) and one API call — not two logins.
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('says "cache" when the token came from the session cache, with no login at all', async () => {
    process.env.OFW_SESSION_CACHE = 'true';
    mockFetch([LOGIN_INIT, LOGIN_SUCCESS]);
    const first = await new OFWClient().credentialStatus();
    vi.restoreAllMocks();

    // A cold start: a new client, the same credentials, a cached token.
    const spy = mockFetch([]);
    const status = await new OFWClient().credentialStatus();
    expect(spy).not.toHaveBeenCalled();
    expect(status).toEqual({ source: 'cache', expiresAt: first.expiresAt });
  });

  it('propagates a failed mint unchanged, so the healthcheck can classify it', async () => {
    const client = new OFWClient({
      resolveAuth: async () => {
        throw new Error('OFW auth: ContextMint Bridge is down (x)');
      },
    });
    await expect(client.credentialStatus()).rejects.toThrow('OFW auth: ContextMint Bridge is down (x)');
  });
});
