// Requirements 1.3, 1.9, 15.1, 15.2, 15.4, 15.5, 16.2: the Api_Client sends the right
// request for every owner route, returns a `Result` and never throws, times out after
// 15 s, reads `Retry-After`, never exposes the server's `message` text, and only ever
// requests same-origin `/api/owner/` paths. All data is invented.
//
// Contract assumed from the design (Components and Interfaces, Api_Client) and
// tasks.md D36. `src/web/deck/api/client.ts` exports:
//
//   createApiClient(deps: { fetch: typeof fetch }): ApiClient
//
// `ApiClient` has the sixteen functions listed in design.md. Each one calls
// `deps.fetch(url: string, init: RequestInit)` once, with a relative `/api/owner/...`
// url, the HTTP method in `init.method`, a JSON string in `init.body` (only when the
// route has a body) with `content-type: application/json`, and an `AbortSignal` in
// `init.signal` that fires after 15 s. Ids in a path are percent-encoded. The result is
// `{ ok: true, value } | { ok: false, error: { code, retryAfterSec } }`.
//
//   204 or `{ ok: true }` on a route that returns nothing -> value `{ ok: true }`
//   non-2xx with `{ error: { code, message } }`           -> error.code from the body
//   non-2xx with a body that is not an error body         -> error.code 'internal'
//   2xx with a body that fails validate.ts                -> 'invalid_response'
//   fetch rejects, or 15 s pass                           -> 'network'
//
// The tests do not fix the order of query parameters or the exact headers beyond
// content-type.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiClient } from '../../../../src/web/deck/api/client';
import type { ApiClient } from '../../../../src/web/deck/api/client';

// ---------------------------------------------------------------------------
// Invented fixtures. Typed as `unknown` JSON because they model wire bodies.
// ---------------------------------------------------------------------------

const BRIEF: Record<string, unknown> = {
  kind: 'REAL',
  confidence: 0.9,
  reason: 'Asked about the listing.',
  reasonKey: null,
  summary: 'Saw the listing. Can come on Saturday.',
  callerName: 'Test Caller',
  phone: { status: 'confirmed', e164: '+992900000000' },
  callerLang: 'en',
  ownerLang: 'en',
  ticks: ['please_call'],
  urgent: false,
  callbackAllowed: true,
  doNotCallBack: false,
  phoneTappable: true,
  reasonFirst: false,
  transcriptMarker: null,
  haunted: false,
  hauntMs: null,
  claimedRealWhileHaunted: false,
};

const LIVE_INFO = {
  phase: 'haunt',
  hauntStartedAtMs: 1_000,
  hauntMs: 5_000,
  serverNowMs: 6_000,
  pendingOwnerCommand: null,
};

const SUMMARY: Record<string, unknown> = {
  id: 'trk_1',
  createdAt: 1_000,
  status: 'done',
  source: 'call',
  page: 'default',
  read: false,
  held: false,
  brief: BRIEF,
  flags: [],
  caller: null,
  repeatCount: 1,
  ghostIds: [],
  live: null,
};

const DETAIL = {
  ...SUMMARY,
  brief: { ...BRIEF, transcript: 'Hello, is the car still for sale?' },
  lines: [],
};

const CALLER = {
  id: 'cal_1',
  name: 'Aziz',
  rule: 'answer',
  snoozeUntilMs: null,
  personalGreeting: null,
  hauntEnabled: null,
  createdAt: 1_000,
  lastSeenAt: null,
  matchesDevice: true,
  matchesNumber: false,
};

const SETTINGS = {
  ownerLang: 'en',
  defaultRule: 'answer',
  hauntEnabled: true,
  quietHours: { enabled: false, start: '22:00', end: '07:00', tz: 'Asia/Dushanbe' },
  defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
  retentionDays: 30,
  hasGreetingClip: false,
};

const SERVER_MESSAGE = 'Server text that the deck must never show 7f3a';

// ---------------------------------------------------------------------------
// Fake fetch
// ---------------------------------------------------------------------------

interface Seen {
  readonly url: string;
  readonly init: RequestInit;
}

interface Reply {
  readonly status: number;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly headers?: Record<string, string>;
}

function reply(r: Reply): Response {
  const noBody = r.status === 204;
  const text = r.rawBody ?? (r.body === undefined ? '' : JSON.stringify(r.body));
  return new Response(noBody ? null : text, {
    status: r.status,
    headers: { 'content-type': 'application/json', ...(r.headers ?? {}) },
  });
}

function makeFetch(r: Reply): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fake = (url: unknown, init?: RequestInit): Promise<Response> => {
    seen.push({ url: String(url), init: init ?? {} });
    return Promise.resolve(reply(r));
  };
  return { fetch: fake as typeof fetch, seen };
}

// Never answers, but rejects with an AbortError when the client aborts the request.
function hangingFetch(): { fetch: typeof fetch; seen: Seen[] } {
  const seen: Seen[] = [];
  const fake = (url: unknown, init?: RequestInit): Promise<Response> => {
    seen.push({ url: String(url), init: init ?? {} });
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) {
        const abort = (): void => reject(new DOMException('aborted', 'AbortError'));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort);
      }
    });
  };
  return { fetch: fake as typeof fetch, seen };
}

function only(seen: readonly Seen[]): Seen {
  expect(seen).toHaveLength(1);
  const first = seen[0];
  if (first === undefined) throw new Error('no request');
  return first;
}

function parsed(url: string): URL {
  return new URL(url, 'https://deck.test');
}

function bodyOf(s: Seen): unknown {
  expect(typeof s.init.body).toBe('string');
  return JSON.parse(String(s.init.body));
}

// ---------------------------------------------------------------------------
// Routes: path, method, body and result for every owner route
// ---------------------------------------------------------------------------

interface RouteCase {
  readonly name: string;
  readonly call: (c: ApiClient) => Promise<unknown>;
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly reply: Reply;
  readonly value: unknown;
}

const ROUTES: readonly RouteCase[] = [
  {
    name: 'getSettings',
    call: (c) => c.getSettings(),
    method: 'GET',
    path: '/api/owner/settings',
    body: undefined,
    reply: { status: 200, body: SETTINGS },
    value: SETTINGS,
  },
  {
    name: 'login',
    call: (c) => c.login('tok_abc', '123456'),
    method: 'POST',
    path: '/api/owner/login',
    body: { link: 'tok_abc', pin: '123456' },
    reply: { status: 200, body: { ok: true } },
    value: { ok: true },
  },
  {
    name: 'logout',
    call: (c) => c.logout(),
    method: 'POST',
    path: '/api/owner/logout',
    body: undefined,
    reply: { status: 204 },
    value: { ok: true },
  },
  {
    name: 'getTrack',
    call: (c) => c.getTrack('trk_1'),
    method: 'GET',
    path: '/api/owner/tracks/trk_1',
    body: undefined,
    reply: { status: 200, body: DETAIL },
    value: DETAIL,
  },
  {
    name: 'patchTrack',
    call: (c) => c.patchTrack('trk_1', { read: true }),
    method: 'PATCH',
    path: '/api/owner/tracks/trk_1',
    body: { read: true },
    reply: { status: 200, body: { ...SUMMARY, read: true } },
    value: { ...SUMMARY, read: true },
  },
  {
    name: 'deleteTrack',
    call: (c) => c.deleteTrack('trk_1'),
    method: 'DELETE',
    path: '/api/owner/tracks/trk_1',
    body: undefined,
    reply: { status: 204 },
    value: { ok: true },
  },
  {
    name: 'deleteAllTracks',
    call: (c) => c.deleteAllTracks(),
    method: 'DELETE',
    path: '/api/owner/tracks',
    body: { confirm: 'delete-all' },
    reply: { status: 200, body: { deleted: { tracks: 3, callers: 1, clip: 0, sessions: 1 } } },
    value: { deleted: { tracks: 3, callers: 1, clip: 0, sessions: 1 } },
  },
  {
    name: 'putCaller',
    call: (c) => c.putCaller('trk_1', { name: 'Aziz', rule: 'answer', snoozeFor: '1h' }),
    method: 'PUT',
    path: '/api/owner/tracks/trk_1/caller',
    body: { name: 'Aziz', rule: 'answer', snoozeFor: '1h' },
    reply: { status: 200, body: CALLER },
    value: CALLER,
  },
  {
    name: 'listCallers',
    call: (c) => c.listCallers(),
    method: 'GET',
    path: '/api/owner/callers',
    body: undefined,
    reply: { status: 200, body: { callers: [CALLER] } },
    value: { callers: [CALLER] },
  },
  {
    name: 'putCallerRecord',
    call: (c) => c.putCallerRecord('cal_1', { personalGreeting: 'I am in class.' }),
    method: 'PUT',
    path: '/api/owner/callers/cal_1',
    body: { personalGreeting: 'I am in class.' },
    reply: { status: 200, body: CALLER },
    value: CALLER,
  },
  {
    name: 'deleteCaller',
    call: (c) => c.deleteCaller('cal_1'),
    method: 'DELETE',
    path: '/api/owner/callers/cal_1',
    body: undefined,
    reply: { status: 204 },
    value: { ok: true },
  },
  {
    name: 'putSettings',
    call: (c) => c.putSettings({ hauntEnabled: false }),
    method: 'PUT',
    path: '/api/owner/settings',
    body: { hauntEnabled: false },
    reply: { status: 200, body: { ...SETTINGS, hauntEnabled: false } },
    value: { ...SETTINGS, hauntEnabled: false },
  },
  {
    name: 'haunt start (live track)',
    call: (c) => c.haunt('trk_1', 'start'),
    method: 'POST',
    path: '/api/owner/tracks/trk_1/haunt',
    body: { action: 'start' },
    reply: { status: 202, body: LIVE_INFO },
    value: LIVE_INFO,
  },
  {
    name: 'haunt start (remember only)',
    call: (c) => c.haunt('trk_1', 'start', true),
    method: 'POST',
    path: '/api/owner/tracks/trk_1/haunt',
    body: { action: 'start', remember: true },
    reply: { status: 200, body: { ok: true } },
    value: { ok: true },
  },
  {
    name: 'haunt stop',
    call: (c) => c.haunt('trk_1', 'stop'),
    method: 'POST',
    path: '/api/owner/tracks/trk_1/haunt',
    body: { action: 'stop' },
    reply: { status: 202, body: { ...LIVE_INFO, pendingOwnerCommand: 'stop' } },
    value: { ...LIVE_INFO, pendingOwnerCommand: 'stop' },
  },
  {
    name: 'getLive',
    call: (c) => c.getLive(),
    method: 'GET',
    path: '/api/owner/live',
    body: undefined,
    reply: { status: 200, body: { serverNowMs: 6_000, calls: [SUMMARY] } },
    value: { serverNowMs: 6_000, calls: [SUMMARY] },
  },
  {
    name: 'checkMessage',
    call: (c) => c.checkMessage('Your card is blocked, send the SMS code.'),
    method: 'POST',
    path: '/api/owner/check',
    body: { text: 'Your card is blocked, send the SMS code.' },
    reply: { status: 200, body: DETAIL },
    value: DETAIL,
  },
];

describe('ApiClient routes (Requirements 1.3, 1.9, 15.4, 16.2)', () => {
  for (const r of ROUTES) {
    it(`${r.name}: ${r.method} ${r.path}`, async () => {
      const { fetch: f, seen } = makeFetch(r.reply);
      const result = await r.call(createApiClient({ fetch: f }));
      const s = only(seen);

      expect(s.init.method).toBe(r.method);
      expect(parsed(s.url).pathname).toBe(r.path);
      expect(parsed(s.url).search).toBe('');

      if (r.body === undefined) {
        expect(s.init.body === undefined || s.init.body === null).toBe(true);
      } else {
        expect(bodyOf(s)).toEqual(r.body);
        const headers = new Headers(s.init.headers);
        expect(headers.get('content-type')).toMatch(/^application\/json/);
      }

      expect(result).toEqual({ ok: true, value: r.value });
    });
  }

  it('listTracks sends the query built by buildTracksQuery', async () => {
    const { fetch: f, seen } = makeFetch({ status: 200, body: { tracks: [SUMMARY], nextCursor: 'c2' } });
    const result = await createApiClient({ fetch: f }).listTracks({ kind: 'SCAM', limit: 30, cursor: 'c1' });
    const s = only(seen);
    const url = parsed(s.url);

    expect(s.init.method).toBe('GET');
    expect(url.pathname).toBe('/api/owner/tracks');
    expect(url.searchParams.get('kind')).toBe('SCAM');
    expect(url.searchParams.get('limit')).toBe('30');
    expect(url.searchParams.get('cursor')).toBe('c1');
    expect(result).toEqual({ ok: true, value: { tracks: [SUMMARY], nextCursor: 'c2' } });
  });

  it('listTracks leaves out kind and cursor when they are null', async () => {
    const { fetch: f, seen } = makeFetch({ status: 200, body: { tracks: [], nextCursor: null } });
    await createApiClient({ fetch: f }).listTracks({ kind: null, limit: 30, cursor: null });
    const url = parsed(only(seen).url);

    expect(url.searchParams.has('kind')).toBe(false);
    expect(url.searchParams.has('cursor')).toBe(false);
    expect(url.searchParams.get('limit')).toBe('30');
  });

  it('percent-encodes a hostile cursor so it stays one query value', async () => {
    const { fetch: f, seen } = makeFetch({ status: 200, body: { tracks: [], nextCursor: null } });
    await createApiClient({ fetch: f }).listTracks({ kind: null, limit: 5, cursor: 'a&kind=SCAM#x' });
    const url = parsed(only(seen).url);

    expect(url.searchParams.get('cursor')).toBe('a&kind=SCAM#x');
    expect(url.searchParams.has('kind')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Same-origin /api/owner/ only (Requirement 16.2)
// ---------------------------------------------------------------------------

describe('same-origin owner paths only (Requirement 16.2)', () => {
  const HOSTILE_IDS = ['../../../etc/passwd', '//evil.example/x', 'https://evil.example/', 'a/b?x=1#y', '..', ''];

  it('every route requests a relative path under /api/owner/ on the same origin', async () => {
    for (const r of ROUTES) {
      const { fetch: f, seen } = makeFetch(r.reply);
      await r.call(createApiClient({ fetch: f }));
      const s = only(seen);
      const url = parsed(s.url);

      expect(s.url.startsWith('/api/owner/')).toBe(true);
      expect(url.origin).toBe('https://deck.test');
      expect(url.pathname.startsWith('/api/owner/')).toBe(true);
    }
  });

  it('a hostile id cannot leave /api/owner/ or change the origin', async () => {
    for (const id of HOSTILE_IDS) {
      const calls: ReadonlyArray<(c: ApiClient) => Promise<unknown>> = [
        (c) => c.getTrack(id),
        (c) => c.patchTrack(id, { read: true }),
        (c) => c.deleteTrack(id),
        (c) => c.putCaller(id, { name: 'Aziz' }),
        (c) => c.putCallerRecord(id, { name: 'Aziz' }),
        (c) => c.deleteCaller(id),
        (c) => c.haunt(id, 'stop'),
      ];
      for (const call of calls) {
        const { fetch: f, seen } = makeFetch({ status: 404, body: { error: { code: 'not_found', message: 'x' } } });
        const result = await call(createApiClient({ fetch: f }));
        expect(result).toBeDefined();

        // A hostile id may be refused before any request, or sent encoded. Either is fine.
        for (const s of seen) {
          const url = parsed(s.url);
          expect(url.origin).toBe('https://deck.test');
          expect(url.pathname.startsWith('/api/owner/')).toBe(true);
          expect(url.pathname.split('/').includes('..')).toBe(false);
          expect(url.search).toBe('');
          expect(url.hash).toBe('');
        }
      }
    }
  });

  it('does not send credentials to another origin', async () => {
    const { fetch: f, seen } = makeFetch({ status: 200, body: SETTINGS });
    await createApiClient({ fetch: f }).getSettings();
    const credentials = only(seen).init.credentials;

    expect(credentials === undefined || credentials === 'same-origin').toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Errors (Requirements 15.1, 15.4, 15.5)
// ---------------------------------------------------------------------------

describe('errors return a Result and never throw (Requirement 15.1)', () => {
  const STATUS_CASES: ReadonlyArray<readonly [number, string]> = [
    [400, 'bad_request'],
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [409, 'not_live'],
    [413, 'payload_too_large'],
    [415, 'unsupported_media_type'],
    [429, 'rate_limited'],
    [500, 'internal'],
    [503, 'ai_unavailable'],
  ];

  for (const [status, code] of STATUS_CASES) {
    it(`${status} with code ${code} returns that code`, async () => {
      const { fetch: f } = makeFetch({ status, body: { error: { code, message: SERVER_MESSAGE } } });
      const result = await createApiClient({ fetch: f }).getSettings();

      expect(result).toEqual({ ok: false, error: { code, retryAfterSec: null } });
    });
  }

  it('the same holds on every route for a 4xx', async () => {
    for (const r of ROUTES) {
      const { fetch: f } = makeFetch({ status: 404, body: { error: { code: 'not_found', message: SERVER_MESSAGE } } });
      const result = await r.call(createApiClient({ fetch: f }));
      expect(result).toEqual({ ok: false, error: { code: 'not_found', retryAfterSec: null } });
    }
  });

  it('the same holds on every route for a 5xx', async () => {
    for (const r of ROUTES) {
      const { fetch: f } = makeFetch({ status: 500, body: { error: { code: 'internal', message: SERVER_MESSAGE } } });
      const result = await r.call(createApiClient({ fetch: f }));
      expect(result).toEqual({ ok: false, error: { code: 'internal', retryAfterSec: null } });
    }
  });

  it('a 5xx with a body that is not an error body is `internal`', async () => {
    for (const rawBody of ['<html>Bad gateway</html>', '', 'null', '[]', '{"error":"text"}']) {
      const { fetch: f } = makeFetch({ status: 502, rawBody });
      const result = await createApiClient({ fetch: f }).getSettings();

      expect(result).toEqual({ ok: false, error: { code: 'internal', retryAfterSec: null } });
    }
  });

  it('an unknown error code from the server becomes `internal`', async () => {
    const { fetch: f } = makeFetch({ status: 400, body: { error: { code: 'brand_new_code', message: SERVER_MESSAGE } } });
    const result = await createApiClient({ fetch: f }).getSettings();

    expect(result).toEqual({ ok: false, error: { code: 'internal', retryAfterSec: null } });
  });

  it('a network error (fetch rejects) is `network`', async () => {
    const f = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch;
    const result = await createApiClient({ fetch: f }).getSettings();

    expect(result).toEqual({ ok: false, error: { code: 'network', retryAfterSec: null } });
  });

  it('a fetch that throws synchronously is `network`', async () => {
    const f = (() => {
      throw new Error('boom');
    }) as typeof fetch;
    const result = await createApiClient({ fetch: f }).getSettings();

    expect(result).toEqual({ ok: false, error: { code: 'network', retryAfterSec: null } });
  });

  it('a 2xx body that fails validation is `invalid_response`', async () => {
    const cases: ReadonlyArray<{ call: (c: ApiClient) => Promise<unknown>; body: unknown }> = [
      { call: (c) => c.getSettings(), body: { ownerLang: 'en' } },
      { call: (c) => c.getTrack('trk_1'), body: { ...DETAIL, status: 'weird' } },
      { call: (c) => c.listTracks({ kind: null, limit: 30, cursor: null }), body: { tracks: 'no', nextCursor: null } },
      { call: (c) => c.listCallers(), body: { callers: [{ id: 'x' }] } },
      { call: (c) => c.getLive(), body: { calls: [] } },
      { call: (c) => c.login('t', '123456'), body: { ok: 'yes' } },
    ];
    for (const { call, body } of cases) {
      const { fetch: f } = makeFetch({ status: 200, body });
      const result = await call(createApiClient({ fetch: f }));

      expect(result).toEqual({ ok: false, error: { code: 'invalid_response', retryAfterSec: null } });
    }
  });

  it('a 2xx body that is not JSON is `invalid_response`', async () => {
    const { fetch: f } = makeFetch({ status: 200, rawBody: 'not json at all' });
    const result = await createApiClient({ fetch: f }).getSettings();

    expect(result).toEqual({ ok: false, error: { code: 'invalid_response', retryAfterSec: null } });
  });

  it('never exposes the server `message` text, in any error result (Requirement 15.5)', async () => {
    const codes = ['bad_request', 'unauthorized', 'rate_limited', 'not_found', 'internal', 'ai_unavailable'];
    for (const code of codes) {
      const { fetch: f } = makeFetch({
        status: code === 'internal' ? 500 : 400,
        body: { error: { code, message: SERVER_MESSAGE } },
        headers: { 'retry-after': '9' },
      });
      const result = await createApiClient({ fetch: f }).getSettings();

      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(SERVER_MESSAGE);
      expect(JSON.stringify(result)).not.toContain('7f3a');
      if (!result.ok) expect(Object.keys(result.error).sort()).toEqual(['code', 'retryAfterSec']);
    }
  });
});

// ---------------------------------------------------------------------------
// Retry-After (Requirements 1.3, 15.7)
// ---------------------------------------------------------------------------

describe('retryAfterSec from Retry-After', () => {
  it('reads whole seconds from a 429', async () => {
    const { fetch: f } = makeFetch({
      status: 429,
      body: { error: { code: 'rate_limited', message: SERVER_MESSAGE } },
      headers: { 'Retry-After': '42' },
    });
    const result = await createApiClient({ fetch: f }).login('tok_abc', '123456');

    expect(result).toEqual({ ok: false, error: { code: 'rate_limited', retryAfterSec: 42 } });
  });

  it('is null when the header is absent', async () => {
    const { fetch: f } = makeFetch({ status: 429, body: { error: { code: 'rate_limited', message: 'x' } } });
    const result = await createApiClient({ fetch: f }).login('tok_abc', '123456');

    expect(result).toEqual({ ok: false, error: { code: 'rate_limited', retryAfterSec: null } });
  });

  it('is null when the header is not a non-negative whole number', async () => {
    for (const value of ['soon', '-5', '', '1.5', 'Wed, 21 Oct 2026 07:28:00 GMT']) {
      const { fetch: f } = makeFetch({
        status: 429,
        body: { error: { code: 'rate_limited', message: 'x' } },
        headers: { 'Retry-After': value },
      });
      const result = await createApiClient({ fetch: f }).login('tok_abc', '123456');

      expect(result).toEqual({ ok: false, error: { code: 'rate_limited', retryAfterSec: null } });
    }
  });

  it('is read on other error statuses too', async () => {
    const { fetch: f } = makeFetch({
      status: 503,
      body: { error: { code: 'ai_unavailable', message: 'x' } },
      headers: { 'Retry-After': '120' },
    });
    const result = await createApiClient({ fetch: f }).checkMessage('hello');

    expect(result).toEqual({ ok: false, error: { code: 'ai_unavailable', retryAfterSec: 120 } });
  });
});

// ---------------------------------------------------------------------------
// Timeout (Requirement 15.2)
// ---------------------------------------------------------------------------

describe('15 second timeout (Requirement 15.2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports `network` after 15 s and aborts the request', async () => {
    const { fetch: f, seen } = hangingFetch();
    let settled = false;
    const promise = createApiClient({ fetch: f })
      .getSettings()
      .then((r) => {
        settled = true;
        return r;
      });

    await vi.advanceTimersByTimeAsync(14_999);
    expect(settled).toBe(false);
    expect(only(seen).init.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;

    expect(only(seen).init.signal?.aborted).toBe(true);
    expect(result).toEqual({ ok: false, error: { code: 'network', retryAfterSec: null } });
  });

  it('applies to every route', async () => {
    for (const r of ROUTES) {
      const { fetch: f } = hangingFetch();
      const promise = r.call(createApiClient({ fetch: f }));
      await vi.advanceTimersByTimeAsync(15_000);

      expect(await promise).toEqual({ ok: false, error: { code: 'network', retryAfterSec: null } });
    }
  });

  it('does not time out a request that answers in time', async () => {
    const f = ((_url: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve) => {
        setTimeout(() => {
          if (init?.signal?.aborted !== true) resolve(reply({ status: 200, body: SETTINGS }));
        }, 10_000);
      })) as typeof fetch;
    const promise = createApiClient({ fetch: f }).getSettings();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await promise).toEqual({ ok: true, value: SETTINGS });
  });

  it('clears its timer once the response is in, so nothing is left pending', async () => {
    const { fetch: f } = makeFetch({ status: 200, body: SETTINGS });
    await createApiClient({ fetch: f }).getSettings();

    expect(vi.getTimerCount()).toBe(0);
  });
});
