// @project worker
// W118 (US-27, worker-api design 6.9). Red until W119 adds
// `src/worker/routes/owner-haunt.ts`.
//
// Pins the shape of `routes/owner-haunt.ts` (W119). The handler is called with a `ParsedRequest`
// and fake `Deps` (task deviation 7), so the router, the session gate and the JSON body parse
// are not exercised here. `ParsedRequest.body` already holds the parsed value and
// `ParsedRequest.params.id` holds the path id.
//
//   export function handleTrackHaunt(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Contract the tests rely on.
//
//   `POST /api/owner/tracks/:id/haunt`, body `HauntRequest` `{ action, remember? }`.
//   - The track id is checked first: a malformed or unknown id gives 404 `not_found`, even when
//     the body is bad. Then the body goes through `validateHauntRequest`: any failure is 400
//     `bad_request` and nothing is written.
//   - Live track (`status = 'live'`): `start` stores `pending_cmd = 'haunt'` and `stop` stores
//     `'stop'`, through `setPendingCmd` (compare-and-set). The response is 202 with a
//     `LiveInfo` built at `deps.now()`: `phase` from the stored state, `hauntStartedAtMs` and
//     `hauntMs` from `haunt_started_at` (`hauntElapsedMs`), `serverNowMs`, and
//     `pendingOwnerCommand` set to the command now stored.
//   - Two taps give one command. The second tap does not overwrite the first. It still gets 202,
//     and its `LiveInfo.pendingOwnerCommand` shows the command that is stored (the first one).
//   - The route never runs the core and never calls the model. It does not change `state_json`,
//     `version`, `busy_until`, `last_activity_at`, `dialogue_json`, `flags_json`, `haunted`,
//     `haunt_started_at`, `status` or the call token. The caller's `seq` stays valid.
//   - A track that is not live (`classifying` or `done`) gives 409 `not_live` for `start` and
//     for `stop`, and `pending_cmd` stays NULL. The one exception is `start` with
//     `remember: true`.
//   - `start` with `remember: true` on a track that is not live sets the rule of the caller
//     linked to the track (`calls.caller_id`) to `haunt` and returns 200 `{ ok: true }`. It
//     changes no other caller field and no other caller. When the track has no caller it gives
//     400 `bad_request` with the message "Name the caller first", and writes nothing. (The
//     message is the one place the route does not use the fixed text of `apiError`.)
//
// No response carries a hash, a hash column name, a token or a verdict. Nothing is sent to the
// caller about the owner's tap (US-27.6): the route has no caller-facing output at all.
//
// All data is invented. The hashes are not real, and the salts are not real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { hauntElapsedMs } from '../../src/core';
import type { ApiError, LiveInfo } from '../../src/shared/api';
import { createCaller, getCaller } from '../../src/worker/db/callers';
import { insertCall } from '../../src/worker/db/calls';
import type { CallMeta, CtxSnapshot } from '../../src/worker/db/rows';
import { insertDefaults } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { handleTrackHaunt } from '../../src/worker/routes/owner-haunt';
import type { ParsedRequest } from '../../src/worker/router';
import { TEST_NUMBER_CONFIG, stateAt } from '../core/helpers/machine-fixtures';
import { createFakeAi, type FakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('owner-haunt.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const NOW = T0 + 1_000_000;

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};

let ai: FakeAi = createFakeAi();

function makeDeps(): Deps {
  const clock = createFakeClock(NOW);
  return {
    db,
    // The route must not use the model. An unscripted call throws, and `ai.calls` is checked.
    ai,
    assets: {
      fetch: () => {
        throw new Error('owner-haunt.test: the Haunt route must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: (n) => new Uint8Array(n).map((_, i) => (i * 5 + 1) % 256),
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
  };
}

function haunt(id: string, body: unknown): ParsedRequest {
  const request = new Request(`${ORIGIN}/api/owner/tracks/${id}/haunt`, {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '203.0.113.7' },
  });
  return { request, url: new URL(request.url), params: { id }, body };
}

const start = (id: string, extra: Record<string, unknown> = {}) => haunt(id, { action: 'start', ...extra });
const stop = (id: string) => haunt(id, { action: 'stop' });

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CTX: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: TEST_NUMBER_CONFIG,
};

const META: CallMeta = { haveName: true, haveReason: true, lastHauntMove: null };

function idOf(n: number): string {
  return `trk-${String(n).padStart(18, '0')}`;
}

function tokenOf(n: number): Uint8Array {
  const t = new Uint8Array(32).fill(0x55);
  t[0] = n & 0xff;
  return t;
}

interface TrackSpec {
  readonly n: number;
  readonly status?: 'live' | 'classifying' | 'done';
  readonly inHaunt?: boolean;
  readonly hauntStartedAt?: number;
  readonly callerId?: string;
}

// A track made through `insertCall`, then moved to the wanted status with one statement.
async function addTrack(spec: TrackSpec): Promise<string> {
  const id = idOf(spec.n);
  const state = spec.inHaunt === true
    ? stateAt('haunt', {}, { startedAtMs: spec.hauntStartedAt ?? NOW - 372_000 })
    : stateAt('asking');
  await insertCall(
    db,
    {
      id,
      tokenHash: tokenOf(spec.n),
      page: 'default',
      callerLang: 'en',
      stateJson: JSON.stringify(state),
      ctxJson: JSON.stringify(CTX),
      metaJson: JSON.stringify(META),
      dialogueJson: '[]',
      deviceHash: null,
    },
    T0 + spec.n * 1_000,
  );
  const status = spec.status ?? 'live';
  if (status !== 'live') {
    await db.prepare('UPDATE calls SET status = ?, token_hash = NULL WHERE id = ?').bind(status, id).run();
  }
  if (spec.inHaunt === true) {
    await db
      .prepare('UPDATE calls SET haunted = 1, haunt_started_at = ? WHERE id = ?')
      .bind(spec.hauntStartedAt ?? NOW - 372_000, id)
      .run();
  }
  if (spec.callerId !== undefined) {
    await db.prepare('UPDATE calls SET caller_id = ? WHERE id = ?').bind(spec.callerId, id).run();
  }
  return id;
}

let nextId = 0;
function id22(prefix: string): string {
  nextId += 1;
  return `${prefix}${String(nextId).padStart(22 - prefix.length, '0')}`;
}

async function addCaller(
  overrides: Partial<Parameters<typeof createCaller>[1]> = {},
): Promise<string> {
  const id = id22('caller');
  await createCaller(
    db,
    {
      id,
      name: 'Aziz',
      deviceHash: null,
      phoneHash: null,
      rule: 'answer',
      snoozeUntilMs: null,
      personalGreeting: null,
      hauntEnabled: null,
      ...overrides,
    },
    T0,
  );
  return id;
}

interface CallColumns {
  readonly state_json: string;
  readonly version: number;
  readonly busy_until: number;
  readonly last_activity_at: number;
  readonly dialogue_json: string;
  readonly flags_json: string;
  readonly haunted: number;
  readonly haunt_started_at: number | null;
  readonly haunt_ms: number | null;
  readonly status: string;
  readonly model_calls: number;
  readonly haunt_model_calls: number;
  readonly audio_bytes: number;
  readonly ended_at: number | null;
  readonly end_reason: string | null;
  readonly has_token: number;
  readonly pending_cmd: 'haunt' | 'stop' | null;
}

async function columns(id: string): Promise<CallColumns> {
  const row = await db
    .prepare(
      `SELECT state_json, version, busy_until, last_activity_at, dialogue_json, flags_json,
              haunted, haunt_started_at, haunt_ms, status, model_calls, haunt_model_calls,
              audio_bytes, ended_at, end_reason, (token_hash IS NOT NULL) AS has_token, pending_cmd
         FROM calls WHERE id = ?`,
    )
    .bind(id)
    .first<CallColumns>();
  if (row === null) throw new Error('owner-haunt.test: track row is missing');
  return row;
}

// Every column except `pending_cmd`: what the route must leave alone.
function withoutPending(row: CallColumns): Omit<CallColumns, 'pending_cmd'> {
  const { pending_cmd: _pending, ...rest } = row;
  return rest;
}

async function pendingOf(id: string): Promise<'haunt' | 'stop' | null> {
  return (await columns(id)).pending_cmd;
}

async function callerRowCount(): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM callers').first<{ n: number }>();
  return row?.n ?? 0;
}

async function errorOf(res: Response): Promise<ApiError['error']> {
  return (await res.json<ApiError>()).error;
}

const LIVE_KEYS = ['hauntMs', 'hauntStartedAtMs', 'pendingOwnerCommand', 'phase', 'serverNowMs'];
const HASH_WORDS = ['device_hash', 'phone_hash', 'token_hash', 'deviceHash', 'phoneHash', 'tokenHash'];

beforeEach(async () => {
  ai = createFakeAi();
  // Calls first: `calls.caller_id` points at `callers`.
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, T0 - 10_000);
});

// ---------------------------------------------------------------------------
// A live track
// ---------------------------------------------------------------------------

describe('POST /api/owner/tracks/:id/haunt: a live track', () => {
  it('start stores the pending command and returns 202 with LiveInfo', async () => {
    const id = await addTrack({ n: 1 });
    const res = await handleTrackHaunt(start(id), makeDeps());

    expect(res.status).toBe(202);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect(await res.json<LiveInfo>()).toEqual({
      phase: 'screening',
      hauntStartedAtMs: null,
      hauntMs: 0,
      serverNowMs: NOW,
      pendingOwnerCommand: 'haunt',
    });
    expect(await pendingOf(id)).toBe('haunt');
  });

  it('stop stores the pending command and returns 202 with LiveInfo', async () => {
    const id = await addTrack({ n: 1, inHaunt: true, hauntStartedAt: NOW - 372_000 });
    const res = await handleTrackHaunt(stop(id), makeDeps());

    expect(res.status).toBe(202);
    const info = await res.json<LiveInfo>();
    expect(info.pendingOwnerCommand).toBe('stop');
    expect(info.phase).toBe('haunt');
    expect(info.serverNowMs).toBe(NOW);
    expect(await pendingOf(id)).toBe('stop');
  });

  it('computes hauntMs from the stored start and the Worker clock', async () => {
    const startedAt = NOW - 372_000;
    const id = await addTrack({ n: 1, inHaunt: true, hauntStartedAt: startedAt });
    const info = await (await handleTrackHaunt(stop(id), makeDeps())).json<LiveInfo>();
    expect(info.hauntStartedAtMs).toBe(startedAt);
    expect(info.hauntMs).toBe(hauntElapsedMs(startedAt, NOW));
    expect(info.hauntMs).toBe(372_000);
  });

  it('caps hauntMs at 600 000', async () => {
    const id = await addTrack({ n: 1, inHaunt: true, hauntStartedAt: NOW - 3_000_000 });
    const info = await (await handleTrackHaunt(stop(id), makeDeps())).json<LiveInfo>();
    expect(info.hauntMs).toBe(600_000);
  });

  it('returns exactly the LiveInfo keys and no hash', async () => {
    const id = await addTrack({ n: 1 });
    const res = await handleTrackHaunt(start(id), makeDeps());
    const text = await res.clone().text();
    for (const word of HASH_WORDS) expect(text, word).not.toContain(word);
    expect(Object.keys(await res.json<LiveInfo>()).sort()).toEqual(LIVE_KEYS);
  });

  it('ignores a field it does not know', async () => {
    const id = await addTrack({ n: 1 });
    const res = await handleTrackHaunt(haunt(id, { action: 'start', kind: 'SCAM', rule: 'never' }), makeDeps());
    expect(res.status).toBe(202);
    expect(await pendingOf(id)).toBe('haunt');
  });

  it('does not touch another track', async () => {
    const one = await addTrack({ n: 1 });
    const two = await addTrack({ n: 2 });
    await handleTrackHaunt(start(one), makeDeps());
    expect(await pendingOf(one)).toBe('haunt');
    expect(await pendingOf(two)).toBeNull();
  });
});

describe('POST /api/owner/tracks/:id/haunt: two taps give one command', () => {
  it('keeps the first command when a second tap follows', async () => {
    const id = await addTrack({ n: 1 });
    expect((await handleTrackHaunt(start(id), makeDeps())).status).toBe(202);

    const second = await handleTrackHaunt(stop(id), makeDeps());
    expect(second.status).toBe(202);
    // The response shows the command that is stored, not the one that lost.
    expect((await second.json<LiveInfo>()).pendingOwnerCommand).toBe('haunt');
    expect(await pendingOf(id)).toBe('haunt');
  });

  it('keeps stop when start follows it', async () => {
    const id = await addTrack({ n: 1, inHaunt: true });
    await handleTrackHaunt(stop(id), makeDeps());
    const second = await handleTrackHaunt(start(id), makeDeps());
    expect(second.status).toBe(202);
    expect((await second.json<LiveInfo>()).pendingOwnerCommand).toBe('stop');
    expect(await pendingOf(id)).toBe('stop');
  });

  it('gives one command for the same tap twice', async () => {
    const id = await addTrack({ n: 1 });
    const a = await handleTrackHaunt(start(id), makeDeps());
    const b = await handleTrackHaunt(start(id), makeDeps());
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(await pendingOf(id)).toBe('haunt');
  });

  it('gives one command for two taps at once', async () => {
    const id = await addTrack({ n: 1 });
    const [a, b] = await Promise.all([
      handleTrackHaunt(start(id), makeDeps()),
      handleTrackHaunt(stop(id), makeDeps()),
    ]);
    expect([a.status, b.status]).toEqual([202, 202]);
    const stored = await pendingOf(id);
    expect(stored === 'haunt' || stored === 'stop').toBe(true);
    // Both answers report the one command that won.
    expect((await a.json<LiveInfo>()).pendingOwnerCommand).toBe(stored);
    expect((await b.json<LiveInfo>()).pendingOwnerCommand).toBe(stored);
  });
});

describe('POST /api/owner/tracks/:id/haunt: the route never runs the core', () => {
  it('changes only pending_cmd, for start and for stop', async () => {
    for (const [n, make] of [
      [1, start],
      [2, stop],
    ] as const) {
      const id = await addTrack({ n, inHaunt: n === 2 });
      const before = withoutPending(await columns(id));
      await handleTrackHaunt(make(id), makeDeps());
      expect(withoutPending(await columns(id))).toEqual(before);
    }
  });

  it('keeps the caller seq valid: the version does not move', async () => {
    const id = await addTrack({ n: 1 });
    const before = await columns(id);
    await handleTrackHaunt(start(id), makeDeps());
    const after = await columns(id);
    expect(after.version).toBe(before.version);
    expect(after.busy_until).toBe(0);
    expect(after.has_token).toBe(1);
  });

  it('does not enter Haunt, add a line or end the call', async () => {
    const id = await addTrack({ n: 1 });
    await handleTrackHaunt(start(id), makeDeps());
    const after = await columns(id);
    expect(after.haunted).toBe(0);
    expect(after.haunt_started_at).toBeNull();
    expect(after.dialogue_json).toBe('[]');
    expect(after.status).toBe('live');
    expect(after.ended_at).toBeNull();
    expect(JSON.parse(after.state_json)).toEqual(stateAt('asking'));
  });

  it('does not keep an abandoned call alive: last_activity_at stays', async () => {
    const id = await addTrack({ n: 1 });
    const before = (await columns(id)).last_activity_at;
    await handleTrackHaunt(start(id), makeDeps());
    expect((await columns(id)).last_activity_at).toBe(before);
  });

  it('makes no model call and no speech-to-text call', async () => {
    const id = await addTrack({ n: 1 });
    await handleTrackHaunt(start(id), makeDeps());
    await handleTrackHaunt(stop(id), makeDeps());
    expect(ai.calls.chat).toHaveLength(0);
    expect(ai.calls.transcribe).toBe(0);
    expect(ai.neurons).toBe(0);
  });

  it('writes no usage row', async () => {
    const id = await addTrack({ n: 1 });
    await handleTrackHaunt(start(id), makeDeps());
    const row = await db.prepare('SELECT COUNT(*) AS n FROM usage_daily').first<{ n: number }>();
    expect(row?.n).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// A track that is not live
// ---------------------------------------------------------------------------

describe('POST /api/owner/tracks/:id/haunt: a track that is not live', () => {
  for (const status of ['classifying', 'done'] as const) {
    for (const make of [start, stop] as const) {
      const label = make === start ? 'start' : 'stop';
      it(`${label} on a ${status} track gives 409 not_live and stores nothing`, async () => {
        const id = await addTrack({ n: 1, status });
        const before = await columns(id);
        const res = await handleTrackHaunt(make(id), makeDeps());
        expect(res.status).toBe(409);
        expect((await errorOf(res)).code).toBe('not_live');
        expect(await columns(id)).toEqual(before);
        expect(await pendingOf(id)).toBeNull();
      });
    }
  }

  it('start with remember false on a done track is still 409 not_live', async () => {
    const id = await addTrack({ n: 1, status: 'done' });
    const res = await handleTrackHaunt(start(id, { remember: false }), makeDeps());
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('not_live');
  });

  it('stop with remember true on a done track is still 409 not_live', async () => {
    const id = await addTrack({ n: 1, status: 'done', callerId: await addCaller() });
    const res = await handleTrackHaunt(haunt(id, { action: 'stop', remember: true }), makeDeps());
    expect(res.status).toBe(409);
    expect((await errorOf(res)).code).toBe('not_live');
  });

  it('makes no model call', async () => {
    const id = await addTrack({ n: 1, status: 'done' });
    await handleTrackHaunt(start(id), makeDeps());
    expect(ai.calls.chat).toHaveLength(0);
    expect(ai.calls.transcribe).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// remember: true
// ---------------------------------------------------------------------------

describe('POST /api/owner/tracks/:id/haunt: start with remember on a track that is not live', () => {
  for (const status of ['classifying', 'done'] as const) {
    it(`sets the caller rule to haunt on a ${status} track and returns 200`, async () => {
      const callerId = await addCaller({ name: 'Spammer', rule: 'answer' });
      const id = await addTrack({ n: 1, status, callerId });

      const res = await handleTrackHaunt(start(id, { remember: true }), makeDeps());

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('application/json');
      expect(await res.json()).toEqual({ ok: true });
      expect((await getCaller(db, callerId))?.rule).toBe('haunt');
    });
  }

  it('changes no other caller field', async () => {
    const callerId = await addCaller({
      name: 'Spammer',
      rule: 'answer',
      personalGreeting: 'Hello.',
      hauntEnabled: true,
      snoozeUntilMs: null,
    });
    const id = await addTrack({ n: 1, status: 'done', callerId });
    const before = await getCaller(db, callerId);
    await handleTrackHaunt(start(id, { remember: true }), makeDeps());
    const after = await getCaller(db, callerId);
    expect(after).toEqual({ ...before, rule: 'haunt' });
  });

  it('changes no other caller', async () => {
    const callerId = await addCaller({ name: 'Spammer' });
    const otherId = await addCaller({ name: 'Dilya' });
    const id = await addTrack({ n: 1, status: 'done', callerId });
    await handleTrackHaunt(start(id, { remember: true }), makeDeps());
    expect((await getCaller(db, otherId))?.rule).toBe('answer');
    expect(await callerRowCount()).toBe(2);
  });

  it('is repeatable: a second call keeps the rule and returns 200', async () => {
    const callerId = await addCaller({ name: 'Spammer' });
    const id = await addTrack({ n: 1, status: 'done', callerId });
    expect((await handleTrackHaunt(start(id, { remember: true }), makeDeps())).status).toBe(200);
    expect((await handleTrackHaunt(start(id, { remember: true }), makeDeps())).status).toBe(200);
    expect((await getCaller(db, callerId))?.rule).toBe('haunt');
  });

  it('leaves the track row alone and stores no pending command', async () => {
    const callerId = await addCaller({ name: 'Spammer' });
    const id = await addTrack({ n: 1, status: 'done', callerId });
    const before = await columns(id);
    await handleTrackHaunt(start(id, { remember: true }), makeDeps());
    expect(await columns(id)).toEqual(before);
  });

  it('gives 400 "Name the caller first" when the track has no caller, and writes nothing', async () => {
    const id = await addTrack({ n: 1, status: 'done' });
    const before = await columns(id);

    const res = await handleTrackHaunt(start(id, { remember: true }), makeDeps());

    expect(res.status).toBe(400);
    const error = await errorOf(res);
    expect(error.code).toBe('bad_request');
    expect(error.message).toBe('Name the caller first');
    expect(await callerRowCount()).toBe(0);
    expect(await columns(id)).toEqual(before);
  });

  it('gives the same 400 on a classifying track with no caller', async () => {
    const id = await addTrack({ n: 1, status: 'classifying' });
    const res = await handleTrackHaunt(start(id, { remember: true }), makeDeps());
    expect(res.status).toBe(400);
    expect((await errorOf(res)).message).toBe('Name the caller first');
    expect(await callerRowCount()).toBe(0);
  });

  it('returns no hash in any response', async () => {
    const callerId = await addCaller({ name: 'Spammer' });
    const id = await addTrack({ n: 1, status: 'done', callerId });
    for (const target of [id, idOf(99)]) {
      const text = await (await handleTrackHaunt(start(target, { remember: true }), makeDeps())).text();
      for (const word of HASH_WORDS) expect(text, word).not.toContain(word);
    }
  });
});

// ---------------------------------------------------------------------------
// ids and bodies
// ---------------------------------------------------------------------------

describe('POST /api/owner/tracks/:id/haunt: ids and bodies', () => {
  it('returns 404, checked before the body, for an unknown or malformed id', async () => {
    await addTrack({ n: 1 });
    for (const id of [idOf(99), 'short', '', '../../etc/passwd']) {
      const good = await handleTrackHaunt(start(id), makeDeps());
      expect(good.status, JSON.stringify(id)).toBe(404);
      expect((await errorOf(good)).code).toBe('not_found');
      const bad = await handleTrackHaunt(haunt(id, { action: 'pause' }), makeDeps());
      expect(bad.status, JSON.stringify(id)).toBe(404);
      const remember = await handleTrackHaunt(start(id, { remember: true }), makeDeps());
      expect(remember.status, JSON.stringify(id)).toBe(404);
    }
  });

  const BAD_BODIES: ReadonlyArray<[string, unknown]> = [
    ['a missing action', {}],
    ['an unknown action', { action: 'pause' }],
    ['an upper-case action', { action: 'START' }],
    ['an action that is a number', { action: 1 }],
    ['an action that is null', { action: null }],
    ['a remember that is a string', { action: 'start', remember: 'yes' }],
    ['a remember that is a number', { action: 'start', remember: 1 }],
    ['a remember that is null', { action: 'start', remember: null }],
    ['null', null],
    ['a string', 'start'],
    ['an array', [{ action: 'start' }]],
  ];

  for (const [label, body] of BAD_BODIES) {
    it(`returns 400 for ${label} and writes nothing`, async () => {
      const id = await addTrack({ n: 1 });
      const before = await columns(id);
      const res = await handleTrackHaunt(haunt(id, body), makeDeps());
      expect(res.status).toBe(400);
      expect((await errorOf(res)).code).toBe('bad_request');
      expect(await columns(id)).toEqual(before);
    });
  }

  it('checks the body before the live state: a bad body on a done track is 400, not 409', async () => {
    const id = await addTrack({ n: 1, status: 'done' });
    const res = await handleTrackHaunt(haunt(id, { action: 'pause' }), makeDeps());
    expect(res.status).toBe(400);
  });
});
