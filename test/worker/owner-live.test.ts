// @project worker
// W120 (US-28, worker-api design 4.2 and 6.9). Red until W121 adds
// `src/worker/routes/owner-live.ts`.
//
// Pins the shape of `routes/owner-live.ts` (W121). The handler is called with a `ParsedRequest`
// and fake `Deps` (task deviation 7), so the router and the session gate are not exercised
// here.
//
//   export function handleLive(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Contract the tests rely on.
//
//   `GET /api/owner/live` answers 200 `LiveResponse` `{ serverNowMs, calls }`.
//   - `serverNowMs` is `deps.now()`, read once. Every `calls[i].live.serverNowMs` is the same
//     value.
//   - `calls` holds only rows with `status = 'live'`, through `liveCalls`, at most `LIVE_MAX`
//     (20), newest first. A `classifying` or `done` row never appears. A held row (snoozed
//     caller) is still listed: held is a list rule and does not apply here.
//   - Each entry is a `TrackSummary` from `toSummary` with `ownerLang` from the stored
//     settings. A live track has `brief: null` and a `live` object.
//   - `live.hauntMs` is `hauntElapsedMs(haunt_started_at, serverNowMs)`, capped at 600 000,
//     while the stored state is `haunt`. In screening it is 0 and `hauntStartedAtMs` is null,
//     whatever `haunt_started_at` holds. `live.pendingOwnerCommand` shows `pending_cmd`.
//   - The route only reads. It changes no column, makes no model call and writes no usage row.
//   - No response carries a hash, a hash column name or a token.
//   - Nothing about the Haunt counter reaches the caller (US-28.3): the caller-facing
//     response of a call that is in Haunt holds none of the `LiveInfo` keys.
//
// All data is invented. The hashes are not real, and the salts are not real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { hauntElapsedMs } from '../../src/core';
import type { CallResponse, LiveResponse } from '../../src/shared/api';
import { sha256 } from '../../src/worker/crypto';
import { insertCall } from '../../src/worker/db/calls';
import { LIVE_MAX } from '../../src/worker/db/calls-query';
import type { CallMeta, CtxSnapshot } from '../../src/worker/db/rows';
import { insertDefaults } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { handleCallEvent } from '../../src/worker/routes/call-event';
import { handleLive } from '../../src/worker/routes/owner-live';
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
  throw new Error('owner-live.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const NOW = T0 + 1_000_000;
const HAUNT_CAP_MS = 600_000;

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};

let ai: FakeAi = createFakeAi();

function makeDeps(nowMs: number = NOW): Deps {
  const clock = createFakeClock(nowMs);
  return {
    db,
    // The route must not use the model. An unscripted call throws, and `ai.calls` is checked.
    ai,
    assets: {
      fetch: () => {
        throw new Error('owner-live.test: the live route must not use ASSETS');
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

function liveRequest(query = ''): ParsedRequest {
  const request = new Request(`${ORIGIN}/api/owner/live${query}`, {
    method: 'GET',
    headers: { 'CF-Connecting-IP': '203.0.113.7' },
  });
  return { request, url: new URL(request.url), params: {}, body: null };
}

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

// A call token the caller side could present: 16 to 64 characters from [A-Za-z0-9_-].
function tokenOf(n: number): string {
  return `invented-token-${String(n).padStart(6, '0')}`;
}

interface TrackSpec {
  readonly n: number;
  readonly status?: 'live' | 'classifying' | 'done';
  readonly inHaunt?: boolean;
  readonly hauntStartedAt?: number;
  /** Written to `haunt_started_at` even when the state is not `haunt`. */
  readonly staleHauntStart?: number;
  readonly pending?: 'haunt' | 'stop';
  readonly notifyAfter?: number;
}

async function addTrack(spec: TrackSpec): Promise<string> {
  const id = idOf(spec.n);
  const startedAt = spec.hauntStartedAt ?? NOW - 372_000;
  const state = spec.inHaunt === true
    ? stateAt('haunt', {}, { startedAtMs: startedAt })
    : stateAt('asking');
  await insertCall(
    db,
    {
      id,
      tokenHash: await sha256(tokenOf(spec.n)),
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
      .bind(startedAt, id)
      .run();
  }
  if (spec.staleHauntStart !== undefined) {
    await db
      .prepare('UPDATE calls SET haunt_started_at = ? WHERE id = ?')
      .bind(spec.staleHauntStart, id)
      .run();
  }
  if (spec.pending !== undefined) {
    await db.prepare('UPDATE calls SET pending_cmd = ? WHERE id = ?').bind(spec.pending, id).run();
  }
  if (spec.notifyAfter !== undefined) {
    await db.prepare('UPDATE calls SET notify_after = ? WHERE id = ?').bind(spec.notifyAfter, id).run();
  }
  return id;
}

async function snapshot(): Promise<unknown[]> {
  const result = await db.prepare('SELECT * FROM calls ORDER BY id').all<Record<string, unknown>>();
  // A BLOB column comes back as an ArrayBuffer. Compare it as plain numbers.
  return result.results.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([k, v]) => [k, v instanceof ArrayBuffer ? Array.from(new Uint8Array(v)) : v]),
    ),
  );
}

async function fetchLive(nowMs: number = NOW): Promise<LiveResponse> {
  const res = await handleLive(liveRequest(), makeDeps(nowMs));
  expect(res.status).toBe(200);
  return res.json<LiveResponse>();
}

const HASH_WORDS = ['device_hash', 'phone_hash', 'token_hash', 'deviceHash', 'phoneHash', 'tokenHash'];
const LIVE_KEYS = ['hauntMs', 'hauntStartedAtMs', 'pendingOwnerCommand', 'phase', 'serverNowMs'];

beforeEach(async () => {
  ai = createFakeAi();
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, T0 - 10_000);
});

// ---------------------------------------------------------------------------
// Which calls are listed
// ---------------------------------------------------------------------------

describe('GET /api/owner/live: which calls', () => {
  it('returns an empty list and the Worker time when nothing is live', async () => {
    const res = await handleLive(liveRequest(), makeDeps());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect(await res.json<LiveResponse>()).toEqual({ serverNowMs: NOW, calls: [] });
  });

  it('lists only live calls', async () => {
    const live = await addTrack({ n: 1 });
    await addTrack({ n: 2, status: 'classifying' });
    await addTrack({ n: 3, status: 'done' });

    const body = await fetchLive();
    expect(body.calls.map((c) => c.id)).toEqual([live]);
    expect(body.calls.every((c) => c.status === 'live')).toBe(true);
  });

  it('lists live calls newest first', async () => {
    const a = await addTrack({ n: 1 });
    const b = await addTrack({ n: 2 });
    const c = await addTrack({ n: 3 });
    expect((await fetchLive()).calls.map((t) => t.id)).toEqual([c, b, a]);
  });

  it('returns at most LIVE_MAX calls, the newest ones', async () => {
    expect(LIVE_MAX).toBe(20);
    const ids: string[] = [];
    for (let n = 1; n <= LIVE_MAX + 5; n += 1) ids.push(await addTrack({ n }));

    const body = await fetchLive();
    expect(body.calls).toHaveLength(LIVE_MAX);
    expect(body.calls.map((c) => c.id)).toEqual(ids.slice(5).reverse());
  });

  it('still lists a live call whose caller is snoozed (held does not apply here)', async () => {
    const id = await addTrack({ n: 1, notifyAfter: NOW + 3_600_000 });
    const body = await fetchLive();
    expect(body.calls.map((c) => c.id)).toEqual([id]);
  });

  it('ignores query parameters', async () => {
    await addTrack({ n: 1 });
    await addTrack({ n: 2, status: 'done' });
    const res = await handleLive(liveRequest('?status=done&limit=1&held=1'), makeDeps());
    expect(res.status).toBe(200);
    expect((await res.json<LiveResponse>()).calls.map((c) => c.id)).toEqual([idOf(1)]);
  });

  it('maps each call to a TrackSummary: brief null, a live object, no verdict', async () => {
    await addTrack({ n: 1 });
    const [call] = (await fetchLive()).calls;
    expect(call).toBeDefined();
    expect(call?.status).toBe('live');
    expect(call?.brief).toBeNull();
    expect(call?.live).not.toBeNull();
    expect(call?.source).toBe('call');
    expect(call?.page).toBe('default');
    expect(call?.read).toBe(false);
    expect(call?.caller).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The Haunt counter
// ---------------------------------------------------------------------------

describe('GET /api/owner/live: hauntMs', () => {
  it('computes hauntMs from haunt_started_at and the Worker clock', async () => {
    const startedAt = NOW - 372_000;
    await addTrack({ n: 1, inHaunt: true, hauntStartedAt: startedAt });

    const [call] = (await fetchLive()).calls;
    expect(call?.live).toEqual({
      phase: 'haunt',
      hauntStartedAtMs: startedAt,
      hauntMs: hauntElapsedMs(startedAt, NOW),
      serverNowMs: NOW,
      pendingOwnerCommand: null,
    });
    expect(call?.live?.hauntMs).toBe(372_000);
  });

  it('follows the Worker clock: the same row gives a larger hauntMs a minute later', async () => {
    const startedAt = NOW - 120_000;
    await addTrack({ n: 1, inHaunt: true, hauntStartedAt: startedAt });

    const first = (await fetchLive(NOW)).calls[0]?.live;
    const later = (await fetchLive(NOW + 60_000)).calls[0]?.live;
    expect(first?.hauntMs).toBe(120_000);
    expect(later?.hauntMs).toBe(180_000);
    expect(later?.serverNowMs).toBe(NOW + 60_000);
  });

  it('caps hauntMs at 600 000', async () => {
    await addTrack({ n: 1, inHaunt: true, hauntStartedAt: NOW - 3_000_000 });
    expect((await fetchLive()).calls[0]?.live?.hauntMs).toBe(HAUNT_CAP_MS);
  });

  it('gives exactly the cap at the cap', async () => {
    await addTrack({ n: 1, inHaunt: true, hauntStartedAt: NOW - HAUNT_CAP_MS });
    expect((await fetchLive()).calls[0]?.live?.hauntMs).toBe(HAUNT_CAP_MS);
  });

  it('never goes above the cap for any age', async () => {
    for (const [n, age] of [
      [1, 0],
      [2, 1],
      [3, 599_999],
      [4, 600_001],
      [5, 86_400_000],
    ] as const) {
      await addTrack({ n, inHaunt: true, hauntStartedAt: NOW - age });
    }
    for (const call of (await fetchLive()).calls) {
      const ms = call.live?.hauntMs ?? -1;
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(ms).toBeLessThanOrEqual(HAUNT_CAP_MS);
    }
  });

  it('shows 0 and a null start while screening', async () => {
    await addTrack({ n: 1 });
    expect((await fetchLive()).calls[0]?.live).toEqual({
      phase: 'screening',
      hauntStartedAtMs: null,
      hauntMs: 0,
      serverNowMs: NOW,
      pendingOwnerCommand: null,
    });
  });

  it('shows 0 while screening even when haunt_started_at holds an old value', async () => {
    await addTrack({ n: 1, staleHauntStart: NOW - 500_000 });
    const live = (await fetchLive()).calls[0]?.live;
    expect(live?.phase).toBe('screening');
    expect(live?.hauntStartedAtMs).toBeNull();
    expect(live?.hauntMs).toBe(0);
  });

  it('computes each call on its own', async () => {
    await addTrack({ n: 1, inHaunt: true, hauntStartedAt: NOW - 60_000 });
    await addTrack({ n: 2 });
    await addTrack({ n: 3, inHaunt: true, hauntStartedAt: NOW - 200_000 });

    const byId = new Map((await fetchLive()).calls.map((c) => [c.id, c.live]));
    expect(byId.get(idOf(1))?.hauntMs).toBe(60_000);
    expect(byId.get(idOf(2))?.hauntMs).toBe(0);
    expect(byId.get(idOf(3))?.hauntMs).toBe(200_000);
  });

  it('shows the pending owner command', async () => {
    await addTrack({ n: 1, pending: 'haunt' });
    await addTrack({ n: 2, inHaunt: true, pending: 'stop' });
    await addTrack({ n: 3 });

    const byId = new Map((await fetchLive()).calls.map((c) => [c.id, c.live?.pendingOwnerCommand]));
    expect(byId.get(idOf(1))).toBe('haunt');
    expect(byId.get(idOf(2))).toBe('stop');
    expect(byId.get(idOf(3))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// serverNowMs
// ---------------------------------------------------------------------------

describe('GET /api/owner/live: serverNowMs', () => {
  it('is present and equals the Worker clock', async () => {
    await addTrack({ n: 1 });
    const body = await fetchLive();
    expect(typeof body.serverNowMs).toBe('number');
    expect(Number.isInteger(body.serverNowMs)).toBe(true);
    expect(body.serverNowMs).toBe(NOW);
  });

  it('is the same value on the envelope and on every live object', async () => {
    await addTrack({ n: 1 });
    await addTrack({ n: 2, inHaunt: true });
    const body = await fetchLive();
    expect(body.calls).toHaveLength(2);
    for (const call of body.calls) expect(call.live?.serverNowMs).toBe(body.serverNowMs);
  });

  it('is present when the list is empty', async () => {
    expect((await fetchLive()).serverNowMs).toBe(NOW);
  });

  it('reads the clock once, so a clock that moves between reads cannot split the values', async () => {
    await addTrack({ n: 1, inHaunt: true });
    await addTrack({ n: 2, inHaunt: true });
    let reads = 0;
    const deps: Deps = { ...makeDeps(), now: () => NOW + 1_000 * reads++ };
    const body = await (await handleLive(liveRequest(), deps)).json<LiveResponse>();
    expect(reads).toBe(1);
    expect(body.serverNowMs).toBe(NOW);
    for (const call of body.calls) expect(call.live?.serverNowMs).toBe(NOW);
  });
});

// ---------------------------------------------------------------------------
// Read only, no leaks
// ---------------------------------------------------------------------------

describe('GET /api/owner/live: read only and no leaks', () => {
  it('changes no row', async () => {
    await addTrack({ n: 1, pending: 'haunt' });
    await addTrack({ n: 2, inHaunt: true });
    await addTrack({ n: 3, status: 'done' });
    const before = await snapshot();
    await fetchLive();
    expect(await snapshot()).toEqual(before);
  });

  it('makes no model call and writes no usage row', async () => {
    await addTrack({ n: 1, inHaunt: true });
    await fetchLive();
    expect(ai.calls.chat).toHaveLength(0);
    expect(ai.calls.transcribe).toBe(0);
    expect(ai.neurons).toBe(0);
    const row = await db.prepare('SELECT COUNT(*) AS n FROM usage_daily').first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it('returns no hash, hash column name or token', async () => {
    await db.prepare('DELETE FROM calls').run();
    await addTrack({ n: 1, inHaunt: true });
    const res = await handleLive(liveRequest(), makeDeps());
    const text = await res.text();
    for (const word of HASH_WORDS) expect(text, word).not.toContain(word);
    expect(text).not.toContain(tokenOf(1));
  });

  it('degrades a damaged live row instead of failing the route', async () => {
    const id = await addTrack({ n: 1 });
    await db.prepare('UPDATE calls SET state_json = ? WHERE id = ?').bind('not json', id).run();
    const res = await handleLive(liveRequest(), makeDeps());
    expect(res.status).toBe(200);
    const [call] = (await res.json<LiveResponse>()).calls;
    expect(call?.id).toBe(id);
    expect(call?.live?.hauntMs).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Nothing about the counter reaches the caller
// ---------------------------------------------------------------------------

describe('the Haunt counter never reaches the caller (US-28.3)', () => {
  it('keeps every LiveInfo key out of a caller event response during Haunt', async () => {
    // The owner sees the counter on this call.
    const id = await addTrack({ n: 1, inHaunt: true, hauntStartedAt: NOW - 372_000 });
    const owner = (await fetchLive()).calls.find((c) => c.id === id);
    expect(Object.keys(owner?.live ?? {}).sort()).toEqual(LIVE_KEYS);

    // The caller's own request for the same call.
    const request = new Request(`${ORIGIN}/api/call/event`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.9', 'Content-Type': 'application/json' },
    });
    const req: ParsedRequest = {
      request,
      url: new URL(request.url),
      params: {},
      body: { token: tokenOf(1), seq: 1, event: { tag: 'haunt_tick' } },
    };
    const res = await handleCallEvent(req, makeDeps());
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as CallResponse;

    // The envelope is the caller shape and nothing more.
    expect(Object.keys(body).sort()).toEqual(
      ['actions', 'ended', 'endKind', 'retryAfterSec', 'seq', 'serverNowMs'].sort(),
    );
    for (const key of ['hauntMs', 'hauntStartedAtMs', 'pendingOwnerCommand', 'phase', 'live', 'wasted']) {
      expect(text, key).not.toContain(key);
    }
    expect(text).not.toContain('372000');
  });
});
