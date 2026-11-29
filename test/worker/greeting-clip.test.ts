// @project worker
// W106 (US-20.3, worker-api design 4.1, O-1). Red until W107 adds
// `src/worker/routes/greeting-clip.ts`.
//
// Pins the shape of `routes/greeting-clip.ts` (W107). The handler is called with a
// `ParsedRequest` and fake `Deps` (task deviation 7). The one test of the rate limit goes
// through `createRouter`, because the router applies limits, not the handler.
//
//   export const GREETING_CLIP_BUCKET: BucketName;   // 'call_start' (US-20.3)
//   export function handleGreetingClip(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// `GET /api/call/greeting-clip` (the owner's Tajik greeting, O-1):
//   - A clip exists: 200, the stored bytes unchanged, `Content-Type` equal to the stored mime
//     type (parameters such as `;codecs=opus` kept), `Cache-Control: no-store`.
//   - No clip: 404 `not_found`, the fixed JSON error body, `Cache-Control: no-store`.
//   - No session is needed: the call page plays it for a stranger. No cookie is read or set.
//   - The handler needs no salts, no AI and no ASSETS. It reads D1 only.
//   - Rate limit: the route is limited as `call_start`. `GREETING_CLIP_BUCKET` names that
//     bucket, so `routes/index.ts` (W128) and this test share one value. Behind the router,
//     the 11th request from one IP in the window is 429 with `Retry-After`, another IP is not
//     limited, and a 404 counts like a 200.
//
// The bytes are invented and are not a real recording.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiError } from '../../src/shared/api';
import { deleteClip, putClip } from '../../src/worker/db/clip';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { LIMITS } from '../../src/worker/rate-limit';
import { GREETING_CLIP_BUCKET, handleGreetingClip } from '../../src/worker/routes/greeting-clip';
import { createRouter } from '../../src/worker/router';
import type { ParsedRequest, Route } from '../../src/worker/router';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('greeting-clip.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const PATH = '/api/call/greeting-clip';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};

// A non-uniform pattern, so a truncated or shifted copy cannot pass by accident.
function pattern(length: number, seed = 3): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 7 + seed) % 256;
  return out;
}

const WEBM = { mime: 'audio/webm;codecs=opus', bytes: pattern(1_000) };
const MP4 = { mime: 'audio/mp4', bytes: pattern(400, 91) };
const MAX_CLIP_BYTES = 262_144;

function makeDeps(overrides: Partial<Deps> = {}): Deps {
  const clock = createFakeClock(T0);
  return {
    db,
    // The handler must not use the model or the assets.
    ai: createFakeAi(),
    assets: {
      fetch: () => {
        throw new Error('greeting-clip.test: the clip route must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: (n) => new Uint8Array(n).map((_, i) => (i * 5 + 1) % 256),
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
    ...overrides,
  };
}

function getRequest(headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${PATH}`, { method: 'GET', headers });
}

function parsed(headers: Record<string, string> = {}): ParsedRequest {
  const request = getRequest(headers);
  return { request, url: new URL(request.url), params: {}, body: null };
}

async function bytesOf(res: Response): Promise<number[]> {
  return Array.from(new Uint8Array(await res.arrayBuffer()));
}

// The route as `routes/index.ts` (W128) must register it: no auth, no body, the shared bucket.
const ROUTE: Route = {
  method: 'GET',
  pattern: PATH,
  auth: 'none',
  body: 'none',
  maxBytes: 0,
  bucket: GREETING_CLIP_BUCKET,
  handler: handleGreetingClip,
};

beforeEach(async () => {
  await deleteClip(db);
  await db.prepare('DELETE FROM rate_limit').run();
  await db.prepare('DELETE FROM sessions').run();
});

describe('GET /api/call/greeting-clip: a clip exists', () => {
  it('returns 200 with the stored bytes unchanged', async () => {
    await putClip(db, WEBM, T0);
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.status).toBe(200);
    expect(await bytesOf(res)).toEqual(Array.from(WEBM.bytes));
  });

  it('sets Content-Type to the stored mime type, parameters included', async () => {
    await putClip(db, WEBM, T0);
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.headers.get('Content-Type')).toBe('audio/webm;codecs=opus');
  });

  it('sets Cache-Control: no-store', async () => {
    await putClip(db, WEBM, T0);
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('returns the newest clip after a replacement, with the new mime type', async () => {
    await putClip(db, WEBM, T0);
    await putClip(db, MP4, T0 + 1_000);
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('audio/mp4');
    expect(await bytesOf(res)).toEqual(Array.from(MP4.bytes));
  });

  it('returns a clip of the largest allowed size without loss', async () => {
    const big = { mime: 'audio/webm', bytes: pattern(MAX_CLIP_BYTES, 17) };
    await putClip(db, big, T0);
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.status).toBe(200);
    const got = new Uint8Array(await res.arrayBuffer());
    expect(got.length).toBe(MAX_CLIP_BYTES);
    expect(got.every((b, i) => b === big.bytes[i])).toBe(true);
  });

  it('sets no cookie', async () => {
    await putClip(db, WEBM, T0);
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.headers.get('Set-Cookie')).toBeNull();
  });
});

describe('GET /api/call/greeting-clip: no clip', () => {
  it('returns 404 not_found with the fixed JSON error body', async () => {
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.status).toBe(404);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const body = await res.json<ApiError>();
    expect(body.error.code).toBe('not_found');
    expect(typeof body.error.message).toBe('string');
  });

  it('sets Cache-Control: no-store on the 404 too', async () => {
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('returns 404 after the clip is deleted', async () => {
    await putClip(db, WEBM, T0);
    await deleteClip(db);
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.status).toBe(404);
  });

  it('creates no clip row by reading', async () => {
    await handleGreetingClip(parsed(), makeDeps());
    const row = await db.prepare('SELECT COUNT(*) AS n FROM greeting_clip').first<{ n: number }>();
    expect(row?.n).toBe(0);
  });
});

describe('GET /api/call/greeting-clip: no session needed', () => {
  it('serves the clip with no cookie and no session row', async () => {
    await putClip(db, WEBM, T0);
    const res = await handleGreetingClip(parsed(), makeDeps());
    expect(res.status).toBe(200);
  });

  it('serves the clip with no salts configured, because it reads D1 only', async () => {
    await putClip(db, WEBM, T0);
    const res = await handleGreetingClip(parsed(), makeDeps({ secrets: null }));
    expect(res.status).toBe(200);
  });

  it('ignores a bogus session cookie', async () => {
    await putClip(db, WEBM, T0);
    const res = await handleGreetingClip(
      parsed({ Cookie: '__Host-session=not-a-real-session' }),
      makeDeps(),
    );
    expect(res.status).toBe(200);
  });

  it('serves through the router with auth none and no cookie', async () => {
    await putClip(db, WEBM, T0);
    const route = createRouter([ROUTE]);
    const res = await route(getRequest({ 'CF-Connecting-IP': '203.0.113.7' }), makeDeps());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('audio/webm;codecs=opus');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await bytesOf(res)).toEqual(Array.from(WEBM.bytes));
  });
});

describe('GET /api/call/greeting-clip: rate limit as call_start', () => {
  it('uses the call_start bucket', () => {
    expect(GREETING_CLIP_BUCKET).toBe('call_start');
  });

  it('allows the limit, then answers 429 with Retry-After', async () => {
    await putClip(db, WEBM, T0);
    const route = createRouter([ROUTE]);
    const deps = makeDeps();
    const headers = { 'CF-Connecting-IP': '203.0.113.20' };
    const limit = LIMITS.call_start.limit;

    for (let i = 0; i < limit; i += 1) {
      const ok = await route(getRequest(headers), deps);
      expect(ok.status).toBe(200);
    }
    const blocked = await route(getRequest(headers), deps);
    expect(blocked.status).toBe(429);
    const retry = Number(blocked.headers.get('Retry-After'));
    expect(Number.isInteger(retry)).toBe(true);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(LIMITS.call_start.windowMs / 1000);
    const body = await blocked.json<ApiError>();
    expect(body.error.code).toBe('rate_limited');
  });

  it('does not limit a different IP', async () => {
    await putClip(db, WEBM, T0);
    const route = createRouter([ROUTE]);
    const deps = makeDeps();
    for (let i = 0; i <= LIMITS.call_start.limit; i += 1) {
      await route(getRequest({ 'CF-Connecting-IP': '203.0.113.30' }), deps);
    }
    const other = await route(getRequest({ 'CF-Connecting-IP': '203.0.113.31' }), deps);
    expect(other.status).toBe(200);
  });

  it('counts a 404 like a 200', async () => {
    const route = createRouter([ROUTE]);
    const deps = makeDeps();
    const headers = { 'CF-Connecting-IP': '203.0.113.40' };
    for (let i = 0; i < LIMITS.call_start.limit; i += 1) {
      const res = await route(getRequest(headers), deps);
      expect(res.status).toBe(404);
    }
    const blocked = await route(getRequest(headers), deps);
    expect(blocked.status).toBe(429);
  });

  it('starts a new window after the window ends', async () => {
    await putClip(db, WEBM, T0);
    const route = createRouter([ROUTE]);
    const headers = { 'CF-Connecting-IP': '203.0.113.50' };
    const first = makeDeps();
    for (let i = 0; i <= LIMITS.call_start.limit; i += 1) {
      await route(getRequest(headers), first);
    }
    const later = makeDeps({ now: () => T0 + LIMITS.call_start.windowMs });
    const res = await route(getRequest(headers), later);
    expect(res.status).toBe(200);
  });
});
