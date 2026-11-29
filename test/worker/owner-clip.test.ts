// @project worker
// W124 (US-20.1, US-20.4, US-20.5, worker-api design 4.2, open point O-1). Red until W125 adds
// `src/worker/routes/owner-clip.ts`.
//
// Pins the shape of `routes/owner-clip.ts` (W125). Handlers are called with a `ParsedRequest`
// and fake `Deps` (task deviation 7). `ParsedRequest.body` already holds the audio as a
// `Uint8Array`, and the audio headers are read from `req.request.headers`. The type, size and
// session gates also run behind `createRouter`, with route entries built here from the exports.
//
//   export const MAX_CLIP_BYTES: number;                                   // 262 144 (256 KiB)
//   export function handlePutClip(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleDeleteClip(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Contract the tests rely on.
//
//   PUT     `PUT /api/owner/greeting-clip`, body: the clip bytes.
//     Accepts   `Content-Type` is one of the four audio types of US-02.3 (`audio/webm`,
//               `audio/mp4`, `audio/ogg`, `audio/mpeg`, parameters allowed), a non-empty body of
//               at most `MAX_CLIP_BYTES` (exactly that size is accepted), and `X-Audio-Ms` an
//               integer from 0 to 20 000 (exactly 20 000 is accepted, `parseAudioMs`).
//               The single clip row is replaced (bytes, mime, created time from `deps.now()`),
//               the answer is 204 with no body. The stored mime is the `Content-Type` as sent,
//               parameters kept, because `GET /api/call/greeting-clip` plays it back with it.
//     413       more than `MAX_CLIP_BYTES` bytes is `payload_too_large`. `X-Audio-Ms` above
//               20 000 is `audio_too_long`.
//     415       a missing type, or any type outside the list (`audio/wav`, `text/plain`, JSON),
//               is `unsupported_media_type`.
//     400       a missing, negative or non-integer `X-Audio-Ms`, or an empty body, is
//               `bad_request`.
//     A rejected PUT writes nothing: a clip stored before it is left as it was.
//     The clip is never counted as caller audio: no model call, no Whisper call.
//   DELETE  `DELETE /api/owner/greeting-clip`: removes the row and answers 204 with no body.
//           With no clip it is still 204. The caller route then answers 404.
//   Settings  `Settings.hasGreetingClip` (`handleGetSettings`) is true after a PUT and false
//           after a DELETE.
//   Router  entries `PUT` (`auth: 'session'`, `body: 'audio'`, `maxBytes: MAX_CLIP_BYTES`) and
//           `DELETE` (`auth: 'session'`, `body: 'none'`): no session, an unknown session or an
//           expired one is 401 and the stored clip is untouched. A `Content-Length` above
//           `MAX_CLIP_BYTES` is 413 before the body is read.
//
// The bytes are invented and are not a real recording. All data is invented. The salts are not
// real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiError, Settings } from '../../src/shared/api';
import { deleteClip, getClip, hasClip, putClip } from '../../src/worker/db/clip';
import { insertDefaults } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { handleDeleteClip, handlePutClip, MAX_CLIP_BYTES } from '../../src/worker/routes/owner-clip';
import { handleGetSettings } from '../../src/worker/routes/owner-settings';
import { createRouter } from '../../src/worker/router';
import type { ParsedRequest, Route } from '../../src/worker/router';
import { createSession } from '../../src/worker/session';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi } from './helpers/fake-ai';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('owner-clip.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const PATH = '/api/owner/greeting-clip';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const NOW = T0 + 5_000;
const MAX_CLIP_MS = 20_000;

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

const OLD = { mime: 'audio/mp4', bytes: pattern(300, 91) };

interface Harness {
  readonly deps: Deps;
  readonly ai: FakeAi;
}

function harness(now: number = NOW): Harness {
  const ai = createFakeAi();
  const deps: Deps = {
    db,
    ai,
    // A clip never touches assets. A call here is a bug in the route.
    assets: {
      fetch: () => {
        throw new Error('owner-clip.test: the clip routes must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: () => now,
    random: (n) => new Uint8Array(n).map((_, i) => (i * 5 + 1) % 256),
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
  };
  return { deps, ai };
}

// ---------------------------------------------------------------------------
// Handler-level requests: the router has already parsed the body
// ---------------------------------------------------------------------------

interface PutOptions {
  readonly type?: string | null;
  readonly audioMs?: string | null;
}

function putReq(body: unknown, opts: PutOptions = {}): ParsedRequest {
  const headers: Record<string, string> = { 'CF-Connecting-IP': '203.0.113.7' };
  const type = opts.type === undefined ? 'audio/webm;codecs=opus' : opts.type;
  if (type !== null) headers['Content-Type'] = type;
  const audioMs = opts.audioMs === undefined ? '8000' : opts.audioMs;
  if (audioMs !== null) headers['X-Audio-Ms'] = audioMs;
  const request = new Request(`${ORIGIN}${PATH}`, { method: 'PUT', headers });
  return { request, url: new URL(request.url), params: {}, body };
}

function deleteReq(): ParsedRequest {
  const request = new Request(`${ORIGIN}${PATH}`, {
    method: 'DELETE',
    headers: { 'CF-Connecting-IP': '203.0.113.7' },
  });
  return { request, url: new URL(request.url), params: {}, body: null };
}

function getSettingsReq(): ParsedRequest {
  const request = new Request(`${ORIGIN}/api/owner/settings`, {
    method: 'GET',
    headers: { 'CF-Connecting-IP': '203.0.113.7' },
  });
  return { request, url: new URL(request.url), params: {}, body: null };
}

async function errorCode(res: Response): Promise<string> {
  return (await res.json<ApiError>()).error.code;
}

async function clipCount(): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM greeting_clip').first<{ n: number }>();
  return row?.n ?? 0;
}

async function hasGreetingClipSetting(deps: Deps): Promise<boolean> {
  const res = await handleGetSettings(getSettingsReq(), deps);
  expect(res.status).toBe(200);
  return (await res.json<Settings>()).hasGreetingClip;
}

async function expectUntouched(): Promise<void> {
  const clip = await getClip(db);
  expect(clip?.mime).toBe(OLD.mime);
  expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(OLD.bytes));
  expect(clip?.createdAt).toBe(T0);
}

beforeEach(async () => {
  await db.prepare('DELETE FROM greeting_clip').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM sessions').run();
  await db.prepare('DELETE FROM rate_limit').run();
  await insertDefaults(db, T0 - 86_400_000);
});

// ---------------------------------------------------------------------------
// PUT: accepted
// ---------------------------------------------------------------------------

describe('PUT /api/owner/greeting-clip: a good clip (US-20.1)', () => {
  it('uses a 256 KiB cap', () => {
    expect(MAX_CLIP_BYTES).toBe(262_144);
  });

  it('stores the bytes and answers 204 with no body', async () => {
    const h = harness();
    const bytes = pattern(1_500);

    const res = await handlePutClip(putReq(bytes), h.deps);

    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    const clip = await getClip(db);
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(bytes));
  });

  it('stores the Content-Type as sent, parameters included, and the clock time', async () => {
    const h = harness();
    await handlePutClip(putReq(pattern(100), { type: 'audio/webm;codecs=opus' }), h.deps);
    const clip = await getClip(db);
    expect(clip?.mime).toBe('audio/webm;codecs=opus');
    expect(clip?.createdAt).toBe(NOW);
  });

  it.each(['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/mpeg', 'audio/ogg;codecs=opus', 'Audio/MP4'])(
    'accepts the type %s',
    async (type) => {
      const h = harness();
      const res = await handlePutClip(putReq(pattern(64), { type }), h.deps);
      expect(res.status).toBe(204);
      expect(await hasClip(db)).toBe(true);
    },
  );

  it('accepts a body of exactly MAX_CLIP_BYTES, stored without loss', async () => {
    const h = harness();
    const bytes = pattern(MAX_CLIP_BYTES, 17);

    const res = await handlePutClip(putReq(bytes), h.deps);

    expect(res.status).toBe(204);
    const stored = (await getClip(db))?.bytes ?? new Uint8Array(0);
    expect(stored.length).toBe(MAX_CLIP_BYTES);
    expect(stored.every((b, i) => b === bytes[i])).toBe(true);
  });

  it('accepts X-Audio-Ms of exactly 20 000, and of 0', async () => {
    const h = harness();
    expect((await handlePutClip(putReq(pattern(64), { audioMs: String(MAX_CLIP_MS) }), h.deps)).status).toBe(204);
    expect((await handlePutClip(putReq(pattern(64), { audioMs: '0' }), h.deps)).status).toBe(204);
  });

  it('stores a view over a larger buffer as only its own bytes', async () => {
    const h = harness();
    const backing = pattern(400, 5);
    const view = backing.subarray(100, 220);

    await handlePutClip(putReq(view), h.deps);

    expect(Array.from((await getClip(db))?.bytes ?? [])).toEqual(Array.from(backing.slice(100, 220)));
  });

  it('makes no model call and no Whisper call, and adds no usage row', async () => {
    const h = harness();
    await handlePutClip(putReq(pattern(2_000)), h.deps);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
    const usage = await db.prepare('SELECT COUNT(*) AS n FROM usage_daily').first<{ n: number }>();
    expect(usage?.n).toBe(0);
  });

  it('works with no salts configured, because it reads and writes D1 only', async () => {
    const h = harness();
    const res = await handlePutClip(putReq(pattern(64)), { ...h.deps, secrets: null });
    expect(res.status).toBe(204);
  });
});

describe('PUT /api/owner/greeting-clip: replacement (US-20.1)', () => {
  it('replaces the bytes, the mime type and the created time, and keeps one row', async () => {
    await putClip(db, OLD, T0);
    const h = harness();
    const next = pattern(900, 44);

    const res = await handlePutClip(putReq(next, { type: 'audio/webm' }), h.deps);

    expect(res.status).toBe(204);
    expect(await clipCount()).toBe(1);
    const clip = await getClip(db);
    expect(clip?.mime).toBe('audio/webm');
    expect(clip?.createdAt).toBe(NOW);
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(next));
  });

  it('keeps one row after several puts', async () => {
    const h = harness();
    for (let i = 0; i < 3; i += 1) await handlePutClip(putReq(pattern(100 + i)), h.deps);
    expect(await clipCount()).toBe(1);
  });

  it('serves the replacement to a caller through the stored row', async () => {
    await putClip(db, OLD, T0);
    const h = harness();
    await handlePutClip(putReq(pattern(50, 9), { type: 'audio/ogg' }), h.deps);
    const clip = await getClip(db);
    expect(clip?.mime).toBe('audio/ogg');
    expect(clip?.bytes.length).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// PUT: rejected
// ---------------------------------------------------------------------------

describe('PUT /api/owner/greeting-clip: too large or too long gives 413', () => {
  it('returns 413 payload_too_large for one byte over MAX_CLIP_BYTES, and stores nothing', async () => {
    const h = harness();
    const res = await handlePutClip(putReq(pattern(MAX_CLIP_BYTES + 1)), h.deps);
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe('payload_too_large');
    expect(await clipCount()).toBe(0);
  });

  it('returns 413 audio_too_long for X-Audio-Ms of 20 001, and stores nothing', async () => {
    const h = harness();
    const res = await handlePutClip(putReq(pattern(500), { audioMs: '20001' }), h.deps);
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe('audio_too_long');
    expect(await clipCount()).toBe(0);
  });

  it('returns 413 for a clip of 60 000 ms: the clip cap is 20 s, not the call cap', async () => {
    const h = harness();
    const res = await handlePutClip(putReq(pattern(500), { audioMs: '60000' }), h.deps);
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe('audio_too_long');
  });

  it('keeps the earlier clip when a larger one is refused', async () => {
    await putClip(db, OLD, T0);
    const h = harness();
    await handlePutClip(putReq(pattern(MAX_CLIP_BYTES + 1)), h.deps);
    await handlePutClip(putReq(pattern(500), { audioMs: '20001' }), h.deps);
    await expectUntouched();
  });
});

describe('PUT /api/owner/greeting-clip: wrong type gives 415', () => {
  it.each([
    ['audio/wav', 'audio/wav'],
    ['audio/x-m4a', 'audio/x-m4a'],
    ['text/plain', 'text/plain'],
    ['application/json', 'application/json'],
    ['application/octet-stream', 'application/octet-stream'],
    ['video/webm', 'video/webm'],
    ['an empty type', ''],
    ['a bare word', 'audio'],
  ])('returns 415 for %s', async (_label, type) => {
    await putClip(db, OLD, T0);
    const h = harness();
    const res = await handlePutClip(putReq(pattern(200), { type }), h.deps);
    expect(res.status).toBe(415);
    expect(await errorCode(res)).toBe('unsupported_media_type');
    await expectUntouched();
  });

  it('returns 415 when there is no Content-Type', async () => {
    const h = harness();
    const res = await handlePutClip(putReq(pattern(200), { type: null }), h.deps);
    expect(res.status).toBe(415);
    expect(await clipCount()).toBe(0);
  });
});

describe('PUT /api/owner/greeting-clip: bad request gives 400', () => {
  it.each([
    ['missing', null],
    ['negative', '-5'],
    ['a decimal', '12.5'],
    ['text', 'abc'],
    ['empty', ''],
    ['hex', '0x10'],
    ['an exponent', '1e3'],
  ])('returns 400 when X-Audio-Ms is %s', async (_label, audioMs) => {
    await putClip(db, OLD, T0);
    const h = harness();
    const res = await handlePutClip(putReq(pattern(200), { audioMs }), h.deps);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    await expectUntouched();
  });

  it('returns 400 for an empty body, and keeps the earlier clip', async () => {
    await putClip(db, OLD, T0);
    const h = harness();
    const res = await handlePutClip(putReq(new Uint8Array(0)), h.deps);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    await expectUntouched();
  });

  it.each([
    ['null', null],
    ['a string', 'bytes'],
    ['an object', { bytes: 1 }],
    ['an array', [1, 2, 3]],
  ])('returns 400 when the body is %s, not bytes', async (_label, body) => {
    const h = harness();
    const res = await handlePutClip(putReq(body), h.deps);
    expect(res.status).toBe(400);
    expect(await clipCount()).toBe(0);
  });

  it('returns a fixed error body that does not echo the input', async () => {
    const h = harness();
    const res = await handlePutClip(putReq(pattern(10), { audioMs: 'zzq-echo-me' }), h.deps);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('zzq-echo-me');
  });
});

// ---------------------------------------------------------------------------
// DELETE
// ---------------------------------------------------------------------------

describe('DELETE /api/owner/greeting-clip (US-20.4)', () => {
  it('removes the row and answers 204 with no body', async () => {
    await putClip(db, OLD, T0);
    const h = harness();

    const res = await handleDeleteClip(deleteReq(), h.deps);

    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(await clipCount()).toBe(0);
    expect(await getClip(db)).toBeNull();
  });

  it('answers 204 when there is no clip', async () => {
    const h = harness();
    const res = await handleDeleteClip(deleteReq(), h.deps);
    expect(res.status).toBe(204);
    expect(await clipCount()).toBe(0);
  });

  it('answers 204 again on a second delete', async () => {
    await putClip(db, OLD, T0);
    const h = harness();
    expect((await handleDeleteClip(deleteReq(), h.deps)).status).toBe(204);
    expect((await handleDeleteClip(deleteReq(), h.deps)).status).toBe(204);
  });

  it('lets a new clip be stored after a delete', async () => {
    await putClip(db, OLD, T0);
    const h = harness();
    await handleDeleteClip(deleteReq(), h.deps);
    const res = await handlePutClip(putReq(pattern(80)), h.deps);
    expect(res.status).toBe(204);
    expect(await hasClip(db)).toBe(true);
  });

  it('touches no other table: settings stay', async () => {
    await putClip(db, OLD, T0);
    const h = harness();
    await handleDeleteClip(deleteReq(), h.deps);
    const row = await db.prepare('SELECT COUNT(*) AS n FROM settings').first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it('works with no salts configured', async () => {
    await putClip(db, OLD, T0);
    const h = harness();
    const res = await handleDeleteClip(deleteReq(), { ...h.deps, secrets: null });
    expect(res.status).toBe(204);
  });
});

// ---------------------------------------------------------------------------
// hasGreetingClip follows (US-20.5)
// ---------------------------------------------------------------------------

describe('Settings.hasGreetingClip follows the clip (US-20.5)', () => {
  it('is false with no clip, true after a PUT, false after a DELETE', async () => {
    const h = harness();
    expect(await hasGreetingClipSetting(h.deps)).toBe(false);

    expect((await handlePutClip(putReq(pattern(300)), h.deps)).status).toBe(204);
    expect(await hasGreetingClipSetting(h.deps)).toBe(true);

    expect((await handleDeleteClip(deleteReq(), h.deps)).status).toBe(204);
    expect(await hasGreetingClipSetting(h.deps)).toBe(false);
  });

  it('stays true after a replacement', async () => {
    const h = harness();
    await handlePutClip(putReq(pattern(300)), h.deps);
    await handlePutClip(putReq(pattern(400, 8)), h.deps);
    expect(await hasGreetingClipSetting(h.deps)).toBe(true);
  });

  it('stays false after a rejected PUT', async () => {
    const h = harness();
    await handlePutClip(putReq(pattern(MAX_CLIP_BYTES + 1)), h.deps);
    await handlePutClip(putReq(pattern(100), { type: 'text/plain' }), h.deps);
    await handlePutClip(putReq(pattern(100), { audioMs: '20001' }), h.deps);
    expect(await hasGreetingClipSetting(h.deps)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Router level: session, type and size gates (US-02, US-21)
// ---------------------------------------------------------------------------

// The route table is W128's. These entries pin what it must keep for these handlers.
const ROUTES: readonly Route[] = [
  {
    method: 'PUT',
    pattern: PATH,
    auth: 'session',
    body: 'audio',
    maxBytes: MAX_CLIP_BYTES,
    bucket: 'owner_api',
    handler: handlePutClip,
  },
  {
    method: 'DELETE',
    pattern: PATH,
    auth: 'session',
    body: 'none',
    maxBytes: 0,
    bucket: 'owner_api',
    handler: handleDeleteClip,
  },
];

const route = createRouter(ROUTES);

interface Sent {
  readonly cookie?: string | null;
  readonly type?: string | null;
  readonly audioMs?: string;
  readonly length?: string;
}

function routedPut(bytes: Uint8Array, sent: Sent = {}): Request {
  const headers: Record<string, string> = {
    'Content-Length': sent.length ?? String(bytes.byteLength),
    'CF-Connecting-IP': '203.0.113.7',
    'X-Audio-Ms': sent.audioMs ?? '8000',
  };
  const type = sent.type === undefined ? 'audio/webm;codecs=opus' : sent.type;
  if (type !== null) headers['Content-Type'] = type;
  if (sent.cookie !== null && sent.cookie !== undefined) headers['Cookie'] = sent.cookie;
  return new Request(`${ORIGIN}${PATH}`, { method: 'PUT', headers, body: bytes as BodyInit });
}

function routedDelete(sent: Sent = {}): Request {
  const headers: Record<string, string> = { 'CF-Connecting-IP': '203.0.113.7' };
  if (sent.cookie !== null && sent.cookie !== undefined) headers['Cookie'] = sent.cookie;
  return new Request(`${ORIGIN}${PATH}`, { method: 'DELETE', headers });
}

async function signIn(): Promise<string> {
  const setCookie = await createSession(db, T0);
  return setCookie.split(';')[0] ?? '';
}

describe('the clip routes: session required (US-21)', () => {
  it('gives 401 to a PUT without a session, and stores nothing', async () => {
    const h = harness(T0);
    const res = await route(routedPut(pattern(200)), h.deps);
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('unauthorized');
    expect(await clipCount()).toBe(0);
  });

  it('gives 401 to a DELETE without a session, and keeps the clip', async () => {
    await putClip(db, OLD, T0);
    const h = harness(T0);
    const res = await route(routedDelete(), h.deps);
    expect(res.status).toBe(401);
    await expectUntouched();
  });

  it('gives 401 for a made-up, malformed or expired session, and keeps the clip', async () => {
    await putClip(db, OLD, T0);
    const h = harness(T0);
    for (const cookie of [`__Host-session=${'A'.repeat(43)}`, '__Host-session=short', 'session=abc', '']) {
      expect((await route(routedPut(pattern(200), { cookie }), h.deps)).status, cookie).toBe(401);
      expect((await route(routedDelete({ cookie }), h.deps)).status, cookie).toBe(401);
    }
    const cookie = await signIn();
    await db.prepare('UPDATE sessions SET expires_at = ?').bind(T0 - 1).run();
    expect((await route(routedPut(pattern(200), { cookie }), h.deps)).status).toBe(401);
    expect((await route(routedDelete({ cookie }), h.deps)).status).toBe(401);
    await expectUntouched();
  });

  it('stores a clip for a signed-in owner, and answers 204 with security headers', async () => {
    const h = harness(T0);
    const cookie = await signIn();
    const bytes = pattern(700, 21);

    const res = await route(routedPut(bytes, { cookie }), h.deps);

    expect(res.status).toBe(204);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const clip = await getClip(db);
    expect(clip?.mime).toBe('audio/webm;codecs=opus');
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(bytes));
  });

  it('deletes the clip for a signed-in owner, and the setting follows', async () => {
    await putClip(db, OLD, T0);
    const h = harness(T0);
    const cookie = await signIn();

    const res = await route(routedDelete({ cookie }), h.deps);

    expect(res.status).toBe(204);
    expect(await clipCount()).toBe(0);
    expect(await hasGreetingClipSetting(h.deps)).toBe(false);
  });
});

describe('the clip routes: type and size gates before the handler (US-02.3, US-02.4)', () => {
  it('gives 415 for a wrong content type, and keeps the earlier clip', async () => {
    await putClip(db, OLD, T0);
    const h = harness(T0);
    const cookie = await signIn();
    for (const type of ['audio/wav', 'text/plain', 'application/json', null]) {
      const res = await route(routedPut(pattern(200), { cookie, type }), h.deps);
      expect(res.status, String(type)).toBe(415);
    }
    await expectUntouched();
  });

  it('gives 413 when Content-Length is above MAX_CLIP_BYTES, before the body is read', async () => {
    await putClip(db, OLD, T0);
    const h = harness(T0);
    const cookie = await signIn();

    const res = await route(routedPut(pattern(MAX_CLIP_BYTES + 1), { cookie }), h.deps);

    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe('payload_too_large');
    await expectUntouched();
  });

  it('gives 413 when Content-Length is missing on the audio route', async () => {
    const h = harness(T0);
    const cookie = await signIn();
    const request = new Request(`${ORIGIN}${PATH}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'audio/webm',
        Cookie: cookie,
        'CF-Connecting-IP': '203.0.113.7',
        'X-Audio-Ms': '8000',
      },
    });
    const res = await route(request, h.deps);
    expect(res.status).toBe(413);
    expect(await clipCount()).toBe(0);
  });

  it('accepts a body of exactly MAX_CLIP_BYTES end to end', async () => {
    const h = harness(T0);
    const cookie = await signIn();
    const res = await route(routedPut(pattern(MAX_CLIP_BYTES, 29), { cookie }), h.deps);
    expect(res.status).toBe(204);
    expect((await getClip(db))?.bytes.length).toBe(MAX_CLIP_BYTES);
  });

  it('gives 413 audio_too_long end to end for X-Audio-Ms of 20 001', async () => {
    const h = harness(T0);
    const cookie = await signIn();
    const res = await route(routedPut(pattern(300), { cookie, audioMs: '20001' }), h.deps);
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe('audio_too_long');
    expect(await clipCount()).toBe(0);
  });

  it('gives 400 end to end for a missing X-Audio-Ms', async () => {
    const h = harness(T0);
    const cookie = await signIn();
    const request = new Request(`${ORIGIN}${PATH}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'audio/webm',
        'Content-Length': '3',
        Cookie: cookie,
        'CF-Connecting-IP': '203.0.113.7',
      },
      body: new Uint8Array([1, 2, 3]) as BodyInit,
    });
    const res = await route(request, h.deps);
    expect(res.status).toBe(400);
    expect(await clipCount()).toBe(0);
  });

  it('gives 405 with an Allow header for a GET on the owner route', async () => {
    const h = harness(T0);
    const res = await route(
      new Request(`${ORIGIN}${PATH}`, { method: 'GET', headers: { 'CF-Connecting-IP': '203.0.113.7' } }),
      h.deps,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toContain('PUT');
    expect(res.headers.get('Allow')).toContain('DELETE');
  });
});
