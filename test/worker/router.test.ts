// @project worker
// W98 (US-02.1 to 02.8, US-03, US-06.5, design 2). Red until W99 adds
// `src/worker/router.ts`.
//
// Pins the shape of `router.ts` (W99). The router takes its route table as an
// argument, so this file uses stub routes (task deviation 4). `routes/index.ts`
// (W128) builds the real table.
//
//   export interface Route {
//     readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
//     readonly pattern: string;                   // '/api/owner/tracks/:id'
//     readonly auth: 'none' | 'call-token' | 'session' | 'setup';
//     readonly body: 'none' | 'json' | 'audio';
//     readonly maxBytes: number;                  // cap for this route's body
//     readonly bucket: BucketName | null;         // null: no rate-limit write
//     readonly handler: (req: ParsedRequest, deps: Deps) => Promise<Response>;
//   }
//   export interface ParsedRequest {
//     readonly request: Request;                  // the original, for headers
//     readonly url: URL;
//     readonly params: Readonly<Record<string, string>>;   // ':id' -> params.id
//     readonly body: unknown;                     // json: the parsed value
//                                                 // audio: Uint8Array
//                                                 // none: null
//   }
//   export function createRouter(routes: readonly Route[]):
//     (request: Request, deps: Deps) => Promise<Response>;
//
// The returned function never rejects and never throws. Pipeline order
// (design 2). A request that fails a step does not reach the next one:
//
//   1. match path:       unknown path             -> 404 `not_found` (JSON)
//   2. match method:     wrong method             -> 405 + `Allow`
//   3. Origin check:     POST/PUT/PATCH/DELETE with a foreign Origin -> 403
//   4. Content-Type:     json routes need application/json (parameters
//                        allowed); audio routes need `audioContentType`; wrong
//                        or missing                                 -> 415
//   5. Content-Length:   missing or above `maxBytes` on a body route -> 413,
//                        without reading the body. A body that passes the cap
//                        while streaming (a lying header) is 413 too.
//   6. rate limit:       `hit(db, bucket, ipKey(CF-Connecting-IP), now)`, before
//                        the body is read and before the handler. Over the limit
//                        -> 429 with `Retry-After`. `bucket: null` writes nothing.
//   7. session:          auth 'session' without a valid `__Host-session` -> 401
//   8. body:             json is parsed (invalid JSON -> 400 `bad_request`),
//                        audio is read with `readBodyLimited`
//   9. handler(parsed, deps)
//  10. `withSecurityHeaders(response, isApi)` on every response, errors
//      included. `isApi` is true for paths under `/api/`.
//
// A handler that throws (or rejects) gives 500 `internal`. The log gets the
// event `unhandled` and nothing from the error. Auth 'call-token' and 'setup'
// are checked by the handler, not by the router.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { json } from '../../src/worker/http';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { LIMITS, windowStart } from '../../src/worker/rate-limit';
import { createRouter } from '../../src/worker/router';
import type { ParsedRequest, Route } from '../../src/worker/router';
import { createSession, SESSION_TTL_MS } from '../../src/worker/session';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('router.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};
const ALWAYS = ['X-Content-Type-Options', 'Referrer-Policy', 'X-Frame-Options', 'Permissions-Policy'];

interface Harness {
  readonly deps: Deps;
  readonly clock: ReturnType<typeof createFakeClock>;
  readonly logs: string[];
}

function harness(): Harness {
  const clock = createFakeClock(T0);
  const logs: string[] = [];
  const deps: Deps = {
    db,
    ai: createFakeAi(),
    // The router never uses ASSETS. Only the deck-page handler does.
    assets: {
      fetch: () => {
        throw new Error('router.test: the router must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: (n) => new Uint8Array(n),
    secrets: SECRETS,
    log: makeLog((line) => {
      logs.push(line);
    }),
    waitUntil: () => undefined,
    origin: ORIGIN,
  };
  return { deps, clock, logs };
}

// A stub handler that counts its calls and keeps what it was given.
interface Stub {
  calls: number;
  last: ParsedRequest | null;
  readonly handler: Route['handler'];
}

function stub(response: () => Response = () => json({ ok: true })): Stub {
  const s: Stub = {
    calls: 0,
    last: null,
    handler: (req) => {
      s.calls += 1;
      s.last = req;
      return Promise.resolve(response());
    },
  };
  return s;
}

const startStub = stub();
const turnStub = stub();
const freeStub = stub();
const gatedStub = stub();
const tracksStub = stub();
const trackStub = stub();
const deckStub = stub(
  () => new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
);
const boomStub: Stub = {
  calls: 0,
  last: null,
  handler: () => {
    boomStub.calls += 1;
    return Promise.reject(new Error('secret transcript text 4111 1111 1111 1111'));
  },
};
const throwSyncStub: Stub = {
  calls: 0,
  last: null,
  handler: () => {
    throwSyncStub.calls += 1;
    throw new Error('secret sync failure');
  },
};

const STUBS = [
  startStub,
  turnStub,
  freeStub,
  gatedStub,
  tracksStub,
  trackStub,
  deckStub,
  boomStub,
  throwSyncStub,
];

const ROUTES: readonly Route[] = [
  { method: 'POST', pattern: '/api/call/start', auth: 'none', body: 'json', maxBytes: 4_096, bucket: 'call_start', handler: startStub.handler },
  { method: 'POST', pattern: '/api/call/turn', auth: 'call-token', body: 'audio', maxBytes: 100, bucket: 'call_turn', handler: turnStub.handler },
  { method: 'GET', pattern: '/api/free', auth: 'none', body: 'none', maxBytes: 0, bucket: null, handler: freeStub.handler },
  // 'setup' has the smallest limit (5 an hour). It lets one test show that the
  // limit runs before the session check.
  { method: 'GET', pattern: '/api/gated', auth: 'session', body: 'none', maxBytes: 0, bucket: 'setup', handler: gatedStub.handler },
  { method: 'GET', pattern: '/api/owner/tracks', auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: tracksStub.handler },
  { method: 'POST', pattern: '/api/owner/tracks', auth: 'session', body: 'json', maxBytes: 4_096, bucket: 'owner_api', handler: tracksStub.handler },
  { method: 'GET', pattern: '/api/owner/tracks/:id', auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: trackStub.handler },
  { method: 'GET', pattern: '/d/:token', auth: 'none', body: 'none', maxBytes: 0, bucket: null, handler: deckStub.handler },
  { method: 'GET', pattern: '/api/boom', auth: 'none', body: 'none', maxBytes: 0, bucket: null, handler: boomStub.handler },
  { method: 'GET', pattern: '/api/boom-sync', auth: 'none', body: 'none', maxBytes: 0, bucket: null, handler: throwSyncStub.handler },
];

const route = createRouter(ROUTES);

interface Opts {
  readonly headers?: Record<string, string>;
  readonly body?: string | Uint8Array;
  readonly ip?: string | null;
  // Adds a correct Content-Length for `body`. On by default.
  readonly length?: boolean | string;
}

function req(method: string, path: string, opts: Opts = {}): Request {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.ip !== null) headers['CF-Connecting-IP'] = opts.ip ?? '203.0.113.7';
  const init: RequestInit & { duplex?: 'half' } = { method, headers };
  if (opts.body !== undefined) {
    const bytes = typeof opts.body === 'string' ? new TextEncoder().encode(opts.body) : opts.body;
    init.body = bytes as BodyInit;
    if (opts.length === undefined || opts.length === true) headers['Content-Length'] = String(bytes.byteLength);
    else if (typeof opts.length === 'string') headers['Content-Length'] = opts.length;
  }
  return new Request(`${ORIGIN}${path}`, init);
}

// A streamed body has no Content-Length unless the test sets one.
function streamed(
  method: string,
  path: string,
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
): Request {
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[i];
      i += 1;
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
  });
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers: { 'CF-Connecting-IP': '203.0.113.7', ...headers },
    body,
    duplex: 'half',
  };
  return new Request(`${ORIGIN}${path}`, init);
}

const JSON_HEADERS = { 'Content-Type': 'application/json' };
const AUDIO_HEADERS = { 'Content-Type': 'audio/webm;codecs=opus' };

async function errorCode(res: Response): Promise<unknown> {
  const body = (await res.clone().json()) as { error?: { code?: unknown } };
  return body.error?.code;
}

async function rateRows(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM rate_limit').first<{ n: number }>();
  return r?.n ?? -1;
}

function resetStubs(): void {
  for (const s of STUBS) {
    s.calls = 0;
    s.last = null;
  }
}

function totalHandlerCalls(): number {
  return STUBS.reduce((sum, s) => sum + s.calls, 0);
}

function expectSecurityHeaders(res: Response, isApi: boolean): void {
  for (const name of ALWAYS) expect(res.headers.get(name), name).not.toBeNull();
  if (isApi) expect(res.headers.get('Cache-Control')).toBe('no-store');
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] ?? '';
}

beforeEach(async () => {
  resetStubs();
  await db.prepare('DELETE FROM rate_limit').run();
  await db.prepare('DELETE FROM sessions').run();
});

describe('unknown paths (US-01.7, US-02)', () => {
  it('returns 404 JSON for an unknown /api/ path', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/nope'), deps);

    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(await errorCode(res)).toBe('not_found');
    expect(totalHandlerCalls()).toBe(0);
  });

  it('returns 404 for a path with extra segments, never an HTML page', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/owner/tracks/abc/extra'), deps);

    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(trackStub.calls).toBe(0);
  });

  it('does not echo the requested path in the body', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/unique-marker-zzq'), deps);

    expect(await res.text()).not.toContain('unique-marker-zzq');
  });

  it('writes nothing to D1 for an unknown path', async () => {
    const { deps } = harness();

    await route(req('GET', '/api/nope'), deps);

    expect(await rateRows()).toBe(0);
  });
});

describe('path parameters', () => {
  it('passes :id to the handler as params.id', async () => {
    const { deps } = harness();
    const cookie = cookiePair(await createSession(db, T0));

    const res = await route(req('GET', '/api/owner/tracks/abc123', { headers: { Cookie: cookie } }), deps);

    expect(res.status).toBe(200);
    expect(trackStub.last?.params).toEqual({ id: 'abc123' });
  });

  it('passes the original request and URL', async () => {
    const { deps } = harness();

    await route(req('GET', '/api/free?x=1'), deps);

    expect(freeStub.last?.url.pathname).toBe('/api/free');
    expect(freeStub.last?.url.searchParams.get('x')).toBe('1');
    expect(freeStub.last?.request.method).toBe('GET');
  });

  it('gives a route without parameters an empty params object', async () => {
    const { deps } = harness();

    await route(req('GET', '/api/free'), deps);

    expect(freeStub.last?.params).toEqual({});
  });

  it('calls the handler with the Deps it was given', async () => {
    let seen: Deps | null = null;
    const r = createRouter([
      {
        method: 'GET',
        pattern: '/api/dep',
        auth: 'none',
        body: 'none',
        maxBytes: 0,
        bucket: null,
        handler: (_req, d) => {
          seen = d;
          return Promise.resolve(json({}));
        },
      },
    ]);
    const { deps } = harness();

    await r(req('GET', '/api/dep'), deps);

    expect(seen).toBe(deps);
  });
});

describe('method matching (US-02.2)', () => {
  it('returns 405 with an Allow header for a wrong method', async () => {
    const { deps } = harness();

    const res = await route(req('DELETE', '/api/call/start'), deps);

    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
    expect(startStub.calls).toBe(0);
  });

  it('lists every allowed method for a path with several routes', async () => {
    const { deps } = harness();

    const res = await route(req('PUT', '/api/owner/tracks'), deps);

    expect(res.status).toBe(405);
    const allowed = (res.headers.get('Allow') ?? '').split(',').map((m) => m.trim()).sort();
    expect(allowed).toEqual(['GET', 'POST']);
  });

  it('returns 405 for OPTIONS, and sets no CORS header', async () => {
    const { deps } = harness();

    const res = await route(req('OPTIONS', '/api/call/start'), deps);

    expect(res.status).toBe(405);
    for (const [name] of res.headers) expect(name.toLowerCase().startsWith('access-control-')).toBe(false);
  });

  it('returns 405 as an ApiError body', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/call/start'), deps);

    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(typeof body.error.code).toBe('string');
    expect(typeof body.error.message).toBe('string');
  });

  it('checks the method before the Origin, so a foreign Origin on a wrong method is 405', async () => {
    const { deps } = harness();

    const res = await route(req('DELETE', '/api/call/start', { headers: { Origin: 'https://evil.example' } }), deps);

    expect(res.status).toBe(405);
  });

  it('writes nothing to D1 for a wrong method', async () => {
    const { deps } = harness();

    await route(req('DELETE', '/api/call/start'), deps);

    expect(await rateRows()).toBe(0);
  });
});

describe('Origin check (US-03.4)', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    '%s with a foreign Origin gives 403',
    async (method) => {
      const r = createRouter([
        {
          method,
          pattern: '/api/thing',
          auth: 'none',
          body: 'none',
          maxBytes: 0,
          bucket: 'owner_api',
          handler: startStub.handler,
        },
      ]);
      const { deps } = harness();

      const res = await r(req(method, '/api/thing', { headers: { Origin: 'https://evil.example' } }), deps);

      expect(res.status).toBe(403);
      expect(await errorCode(res)).toBe('forbidden');
      expect(startStub.calls).toBe(0);
    },
  );

  it('gives 403 before the Content-Type check', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/start', {
        headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
        body: '{}',
      }),
      deps,
    );

    expect(res.status).toBe(403);
  });

  it('gives 403 before the Content-Length check', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/start', {
        headers: { Origin: 'https://evil.example', ...JSON_HEADERS },
        body: '{}',
        length: '999999',
      }),
      deps,
    );

    expect(res.status).toBe(403);
  });

  it('gives 403 before the rate limit, and counts nothing', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/start', {
        headers: { Origin: 'https://evil.example', ...JSON_HEADERS },
        body: '{}',
      }),
      deps,
    );

    expect(res.status).toBe(403);
    expect(await rateRows()).toBe(0);
  });

  it('gives 403 before the session check', async () => {
    const r = createRouter([
      { method: 'POST', pattern: '/api/s', auth: 'session', body: 'none', maxBytes: 0, bucket: null, handler: gatedStub.handler },
    ]);
    const { deps } = harness();

    const res = await r(req('POST', '/api/s', { headers: { Origin: 'https://evil.example' } }), deps);

    expect(res.status).toBe(403);
  });

  it('rejects the literal Origin "null"', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/start', { headers: { Origin: 'null', ...JSON_HEADERS }, body: '{}' }), deps);

    expect(res.status).toBe(403);
  });

  it('lets a request with our own Origin through', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/start', { headers: { Origin: ORIGIN, ...JSON_HEADERS }, body: '{}' }),
      deps,
    );

    expect(res.status).toBe(200);
    expect(startStub.calls).toBe(1);
  });

  it('lets a request with no Origin through', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), deps);

    expect(res.status).toBe(200);
  });

  it('does not apply to GET', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/free', { headers: { Origin: 'https://evil.example' } }), deps);

    expect(res.status).toBe(200);
  });
});

describe('Content-Type gate (US-02.3)', () => {
  it('gives 415 for a JSON route with another type', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/start', { headers: { 'Content-Type': 'text/plain' }, body: '{}' }), deps);

    expect(res.status).toBe(415);
    expect(await errorCode(res)).toBe('unsupported_media_type');
    expect(startStub.calls).toBe(0);
  });

  it('gives 415 for a JSON route with no Content-Type', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/start', { body: '{}' }), deps);

    expect(res.status).toBe(415);
  });

  it('accepts application/json with a charset parameter', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/start', { headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: '{}' }),
      deps,
    );

    expect(res.status).toBe(200);
  });

  it('gives 415 for an audio route with a JSON type', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/turn', { headers: JSON_HEADERS, body: new Uint8Array(10) }), deps);

    expect(res.status).toBe(415);
    expect(turnStub.calls).toBe(0);
  });

  it.each(['audio/webm', 'audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg', 'audio/mpeg'])(
    'accepts %s on an audio route',
    async (type) => {
      const { deps } = harness();

      const res = await route(
        req('POST', '/api/call/turn', { headers: { 'Content-Type': type }, body: new Uint8Array(10) }),
        deps,
      );

      expect(res.status).toBe(200);
    },
  );

  it('gives 415 for audio/wav, which is not on the list', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/turn', { headers: { 'Content-Type': 'audio/wav' }, body: new Uint8Array(10) }),
      deps,
    );

    expect(res.status).toBe(415);
  });

  it('gives 415 before the Content-Length check', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/start', { headers: { 'Content-Type': 'text/plain' }, body: '{}', length: '999999' }),
      deps,
    );

    expect(res.status).toBe(415);
  });

  it('gives 415 before the rate limit, and counts nothing', async () => {
    const { deps } = harness();

    await route(req('POST', '/api/call/start', { headers: { 'Content-Type': 'text/plain' }, body: '{}' }), deps);

    expect(await rateRows()).toBe(0);
  });

  it('does not check the type on a route with no body', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/free', { headers: { 'Content-Type': 'text/plain' } }), deps);

    expect(res.status).toBe(200);
  });
});

describe('Content-Length gate (US-02.4)', () => {
  it('gives 413 when Content-Length is above the route cap, without reading the body', async () => {
    const { deps } = harness();
    const request = req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', length: '4097' });

    const res = await route(request, deps);

    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe('payload_too_large');
    expect(request.bodyUsed).toBe(false);
    expect(startStub.calls).toBe(0);
  });

  it('gives 413 when Content-Length is missing on a body route, without reading the body', async () => {
    const { deps } = harness();
    const request = streamed('POST', '/api/call/start', [new TextEncoder().encode('{}')], JSON_HEADERS);

    const res = await route(request, deps);

    expect(res.status).toBe(413);
    expect(request.bodyUsed).toBe(false);
    expect(startStub.calls).toBe(0);
  });

  it('accepts a body of exactly the cap', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/turn', { headers: AUDIO_HEADERS, body: new Uint8Array(100) }),
      deps,
    );

    expect(res.status).toBe(200);
  });

  it('gives 413 for a body one byte over the cap', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/turn', { headers: AUDIO_HEADERS, body: new Uint8Array(101) }),
      deps,
    );

    expect(res.status).toBe(413);
  });

  it('gives 413 when the stream passes the cap although Content-Length said less', async () => {
    const { deps } = harness();
    const chunks = Array.from({ length: 50 }, () => new Uint8Array(10)); // 500 bytes
    const request = streamed('POST', '/api/call/turn', chunks, { ...AUDIO_HEADERS, 'Content-Length': '5' });

    const res = await route(request, deps);

    expect(res.status).toBe(413);
    expect(turnStub.calls).toBe(0);
  });

  it('gives 413 before the rate limit, and counts nothing', async () => {
    const { deps } = harness();

    await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', length: '99999' }), deps);

    expect(await rateRows()).toBe(0);
  });

  it('does not ask for Content-Length on a route with no body', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/free'), deps);

    expect(res.status).toBe(200);
  });
});

describe('rate limit before the body and the handler (US-06.5)', () => {
  it('counts a request in the bucket of the route', async () => {
    const { deps } = harness();

    await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), deps);

    const row = await db
      .prepare('SELECT bucket, count FROM rate_limit')
      .first<{ bucket: string; count: number }>();
    expect(row).toEqual({ bucket: 'call_start', count: 1 });
  });

  it('gives 429 with Retry-After after the limit, and the handler is not called again', async () => {
    const { deps } = harness();
    const { limit, windowMs } = LIMITS.call_start;

    for (let i = 0; i < limit; i += 1) {
      const ok = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), deps);
      expect(ok.status).toBe(200);
    }
    const over = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), deps);

    expect(over.status).toBe(429);
    expect(await errorCode(over)).toBe('rate_limited');
    const start = windowStart(T0, windowMs);
    expect(over.headers.get('Retry-After')).toBe(String(Math.ceil((start + windowMs - T0) / 1000)));
    expect(startStub.calls).toBe(limit);
  });

  it('does not read the body of a request over the limit', async () => {
    const { deps } = harness();
    const { limit } = LIMITS.call_start;
    for (let i = 0; i < limit; i += 1) {
      await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), deps);
    }
    const request = req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' });

    const res = await route(request, deps);

    expect(res.status).toBe(429);
    expect(request.bodyUsed).toBe(false);
  });

  it('gives 429 for a body that is not valid JSON, because the limit runs first', async () => {
    const { deps } = harness();
    const { limit } = LIMITS.call_start;
    for (let i = 0; i < limit; i += 1) {
      await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), deps);
    }

    const res = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{not json' }), deps);

    expect(res.status).toBe(429);
  });

  it('counts a request that later fails body validation', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{not json' }), deps);

    expect(res.status).toBe(400);
    const row = await db.prepare('SELECT count FROM rate_limit').first<{ count: number }>();
    expect(row?.count).toBe(1);
  });

  it('keeps one visitor over the limit from blocking another IP', async () => {
    const { deps } = harness();
    const { limit } = LIMITS.call_start;
    for (let i = 0; i < limit + 1; i += 1) {
      await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', ip: '203.0.113.7' }), deps);
    }

    const other = await route(
      req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', ip: '203.0.113.8' }),
      deps,
    );

    expect(other.status).toBe(200);
  });

  it('limits a request with no CF-Connecting-IP as one shared visitor', async () => {
    const { deps } = harness();
    const { limit } = LIMITS.call_start;
    for (let i = 0; i < limit; i += 1) {
      const ok = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', ip: null }), deps);
      expect(ok.status).toBe(200);
    }

    const over = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', ip: null }), deps);

    expect(over.status).toBe(429);
  });

  it('stores no raw IP', async () => {
    const { deps } = harness();

    await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', ip: '203.0.113.99' }), deps);

    const r = await db
      .prepare("SELECT COUNT(*) AS n FROM rate_limit WHERE CAST(key_hash AS TEXT) LIKE '%203.0.113.99%'")
      .first<{ n: number }>();
    expect(r?.n).toBe(0);
  });

  it('gives 429 before the session check on a session route', async () => {
    const { deps } = harness();
    const { limit } = LIMITS.setup;

    // No session: the first `limit` requests count and are refused with 401.
    for (let i = 0; i < limit; i += 1) {
      const res = await route(req('GET', '/api/gated'), deps);
      expect(res.status).toBe(401);
    }
    const over = await route(req('GET', '/api/gated'), deps);

    expect(over.status).toBe(429);
    expect(gatedStub.calls).toBe(0);
  });
});

describe('bucket: null (US-06)', () => {
  it('writes nothing to D1 and still calls the handler', async () => {
    const { deps } = harness();

    for (let i = 0; i < 3; i += 1) {
      const res = await route(req('GET', '/api/free'), deps);
      expect(res.status).toBe(200);
    }

    expect(freeStub.calls).toBe(3);
    expect(await rateRows()).toBe(0);
  });

  it('is never limited, however many requests come', async () => {
    const { deps } = harness();

    for (let i = 0; i < 40; i += 1) {
      const res = await route(req('GET', '/api/free'), deps);
      expect(res.status).toBe(200);
    }
  });

  it('works when the salts are missing, because no key is needed', async () => {
    const { deps } = harness();
    const noSecrets: Deps = { ...deps, secrets: null };

    const res = await route(req('GET', '/api/free'), noSecrets);

    expect(res.status).toBe(200);
  });
});

describe('owner routes and the session (US-21.8, design 2 step 7)', () => {
  it('gives 401 without a cookie', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/owner/tracks'), deps);

    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('unauthorized');
    expect(tracksStub.calls).toBe(0);
  });

  it('gives 401 for a malformed cookie', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/owner/tracks', { headers: { Cookie: '__Host-session=not-a-token' } }), deps);

    expect(res.status).toBe(401);
  });

  it('gives 401 for a well-formed token that was never issued', async () => {
    const { deps } = harness();
    const cookie = `__Host-session=${'A'.repeat(43)}`;

    const res = await route(req('GET', '/api/owner/tracks', { headers: { Cookie: cookie } }), deps);

    expect(res.status).toBe(401);
  });

  it('lets a valid session through to the handler', async () => {
    const { deps } = harness();
    const cookie = cookiePair(await createSession(db, T0));

    const res = await route(req('GET', '/api/owner/tracks', { headers: { Cookie: cookie } }), deps);

    expect(res.status).toBe(200);
    expect(tracksStub.calls).toBe(1);
  });

  it('gives 401 for an expired session', async () => {
    const { deps, clock } = harness();
    const cookie = cookiePair(await createSession(db, T0));
    clock.advance(SESSION_TTL_MS + 1);

    const res = await route(req('GET', '/api/owner/tracks', { headers: { Cookie: cookie } }), deps);

    expect(res.status).toBe(401);
    expect(tracksStub.calls).toBe(0);
  });

  it('does not read the body of an unauthenticated request', async () => {
    const { deps } = harness();
    const request = req('POST', '/api/owner/tracks', { headers: JSON_HEADERS, body: '{}' });

    const res = await route(request, deps);

    expect(res.status).toBe(401);
    expect(request.bodyUsed).toBe(false);
  });

  it('does not ask for a session on a route with auth "none"', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), deps);

    expect(res.status).toBe(200);
  });

  it('leaves call-token auth to the handler, so the router lets the request through', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/turn', { headers: AUDIO_HEADERS, body: new Uint8Array(4) }), deps);

    expect(res.status).toBe(200);
    expect(turnStub.calls).toBe(1);
  });
});

describe('body parsing (design 2 step 8)', () => {
  it('passes the parsed JSON to the handler', async () => {
    const { deps } = harness();

    await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{"lang":"ru","n":3}' }), deps);

    expect(startStub.last?.body).toEqual({ lang: 'ru', n: 3 });
  });

  it('gives 400 for invalid JSON, and the handler is not called', async () => {
    const { deps } = harness();

    const res = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{"lang":' }), deps);

    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    expect(startStub.calls).toBe(0);
  });

  it('gives 400 for a body that is not valid UTF-8', async () => {
    const { deps } = harness();

    const res = await route(
      req('POST', '/api/call/start', { headers: JSON_HEADERS, body: new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]) }),
      deps,
    );

    expect(res.status).toBe(400);
  });

  it('passes the audio bytes to the handler as a Uint8Array', async () => {
    const { deps } = harness();
    const bytes = new Uint8Array([9, 8, 7, 6, 5]);

    await route(req('POST', '/api/call/turn', { headers: AUDIO_HEADERS, body: bytes }), deps);

    const body = turnStub.last?.body;
    expect(body).toBeInstanceOf(Uint8Array);
    expect(Array.from(body as Uint8Array)).toEqual([9, 8, 7, 6, 5]);
  });

  it('passes null as the body of a route with no body', async () => {
    const { deps } = harness();

    await route(req('GET', '/api/free'), deps);

    expect(freeStub.last?.body).toBeNull();
  });

  it('keeps the request headers readable by the handler', async () => {
    const { deps } = harness();

    await route(
      req('POST', '/api/call/turn', {
        headers: { ...AUDIO_HEADERS, 'X-Call-Token': 'abc', 'X-Call-Seq': '3', 'X-Audio-Ms': '1200' },
        body: new Uint8Array(4),
      }),
      deps,
    );

    const headers = turnStub.last?.request.headers;
    expect(headers?.get('X-Call-Token')).toBe('abc');
    expect(headers?.get('X-Call-Seq')).toBe('3');
    expect(headers?.get('X-Audio-Ms')).toBe('1200');
  });
});

describe('a handler that fails (US-02.8)', () => {
  it('gives 500 internal when the handler rejects', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/boom'), deps);

    expect(res.status).toBe(500);
    expect(await errorCode(res)).toBe('internal');
  });

  it('gives 500 internal when the handler throws synchronously', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/boom-sync'), deps);

    expect(res.status).toBe(500);
    expect(await errorCode(res)).toBe('internal');
  });

  it('logs the event "unhandled"', async () => {
    const { deps, logs } = harness();

    await route(req('GET', '/api/boom'), deps);

    const events = logs.map((line) => (JSON.parse(line) as { event: string }).event);
    expect(events).toContain('unhandled');
  });

  it('logs and returns nothing from the error', async () => {
    const { deps, logs } = harness();

    const res = await route(req('GET', '/api/boom'), deps);

    const text = await res.text();
    for (const secret of ['secret transcript', '4111', 'Error']) {
      expect(text).not.toContain(secret);
      expect(logs.join('\n')).not.toContain(secret);
    }
  });

  it('keeps working for the next request', async () => {
    const { deps } = harness();
    await route(req('GET', '/api/boom'), deps);

    const res = await route(req('GET', '/api/free'), deps);

    expect(res.status).toBe(200);
  });

  it('never rejects, even when the Deps are broken', async () => {
    const { deps } = harness();
    const broken: Deps = {
      ...deps,
      db: {
        prepare: () => {
          throw new Error('D1_ERROR: simulated');
        },
      } as unknown as D1Database,
    };

    const res = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), broken);

    expect([500, 503]).toContain(res.status);
    expect(startStub.calls).toBe(0);
    expectSecurityHeaders(res, true);
  });

  it('refuses a request that needs a salt when the salts are missing', async () => {
    const { deps } = harness();
    const noSecrets: Deps = { ...deps, secrets: null };

    const res = await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), noSecrets);

    expect([500, 503]).toContain(res.status);
    expect(startStub.calls).toBe(0);
  });
});

describe('security headers on every response (US-03.1, 03.2)', () => {
  it('are set on a 200 API response', async () => {
    const { deps } = harness();

    expectSecurityHeaders(await route(req('GET', '/api/free'), deps), true);
  });

  it('are set on every error the router can produce', async () => {
    const { deps } = harness();
    const cookie = cookiePair(await createSession(db, T0));
    const responses: Array<[string, Response]> = [];

    responses.push(['404', await route(req('GET', '/api/nope'), deps)]);
    responses.push(['405', await route(req('DELETE', '/api/call/start'), deps)]);
    responses.push([
      '403',
      await route(req('POST', '/api/call/start', { headers: { Origin: 'https://evil.example', ...JSON_HEADERS }, body: '{}' }), deps),
    ]);
    responses.push(['415', await route(req('POST', '/api/call/start', { headers: { 'Content-Type': 'text/plain' }, body: '{}' }), deps)]);
    responses.push(['413', await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', length: '99999' }), deps)]);
    responses.push(['400', await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{bad' }), deps)]);
    responses.push(['401', await route(req('GET', '/api/owner/tracks'), deps)]);
    responses.push(['500', await route(req('GET', '/api/boom'), deps)]);
    responses.push(['200', await route(req('GET', '/api/owner/tracks', { headers: { Cookie: cookie } }), deps)]);
    for (let i = 0; i < LIMITS.call_start.limit; i += 1) {
      await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', ip: '203.0.113.50' }), deps);
    }
    responses.push([
      '429',
      await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}', ip: '203.0.113.50' }), deps),
    ]);

    for (const [label, res] of responses) {
      for (const name of ALWAYS) expect(res.headers.get(name), `${label} ${name}`).not.toBeNull();
      expect(res.headers.get('Cache-Control'), `${label} cache`).toBe('no-store');
      for (const [header] of res.headers) {
        expect(header.toLowerCase().startsWith('access-control-'), `${label} ${header}`).toBe(false);
      }
    }
    expect(responses.map(([label]) => Number(label))).toEqual(responses.map(([, r]) => r.status));
  });

  it('sets the CSP on an HTML response from /d/*, and not no-store', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/d/some-private-token'), deps);

    expect(res.status).toBe(200);
    expectSecurityHeaders(res, false);
    expect(res.headers.get('Content-Security-Policy')).toContain("script-src 'self'");
    expect(deckStub.last?.params).toEqual({ token: 'some-private-token' });
  });

  it('does not set a CSP on a JSON response', async () => {
    const { deps } = harness();

    const res = await route(req('GET', '/api/free'), deps);

    expect(res.headers.get('Content-Security-Policy')).toBeNull();
  });

  it('sets no cookie of its own', async () => {
    const { deps } = harness();

    for (const res of [
      await route(req('GET', '/api/free'), deps),
      await route(req('GET', '/api/nope'), deps),
      await route(req('POST', '/api/call/start', { headers: JSON_HEADERS, body: '{}' }), deps),
    ]) {
      expect(res.headers.get('Set-Cookie')).toBeNull();
    }
  });

  it('keeps a cookie the handler set', async () => {
    const cookie = '__Host-session=abc; HttpOnly; Secure; SameSite=Strict; Path=/';
    const r = createRouter([
      {
        method: 'POST',
        pattern: '/api/login',
        auth: 'none',
        body: 'none',
        maxBytes: 0,
        bucket: null,
        handler: () => Promise.resolve(new Response('{}', { headers: { 'Content-Type': 'application/json', 'Set-Cookie': cookie } })),
      },
    ]);
    const { deps } = harness();

    const res = await r(req('POST', '/api/login'), deps);

    expect(res.headers.get('Set-Cookie')).toBe(cookie);
    expectSecurityHeaders(res, true);
  });

  it('keeps the status and body the handler produced', async () => {
    const r = createRouter([
      {
        method: 'GET',
        pattern: '/api/teapot',
        auth: 'none',
        body: 'none',
        maxBytes: 0,
        bucket: null,
        handler: () => Promise.resolve(json({ tea: true }, 418)),
      },
    ]);
    const { deps } = harness();

    const res = await r(req('GET', '/api/teapot'), deps);

    expect(res.status).toBe(418);
    expect(await res.json()).toEqual({ tea: true });
  });
});
