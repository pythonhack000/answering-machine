// @project worker
// W82 (US-15.1 to 15.6, worker-api design 6.2). Red until W83 adds
// `src/worker/call/load.ts`.
//
// Pins the shape of `call/load.ts` (W83). `withCall` is the one place that takes the
// per-call lock, loads and validates the stored row, runs a handler, and saves with a
// compare-and-set. Every call route (turn, event, sweep) goes through it, so the 401,
// `stale` and `busy` answers and the lock release live in one function.
//
//   export const TURN_LOCK_MS = 30_000;
//
//   interface LoadedCall {
//     readonly row: CallRow;               // the row as locked: row.version is the seq
//     readonly tokenHash: Uint8Array;      // SHA-256 of the token, so a save can keep it
//     readonly state: CallState;           // validated, never raw JSON
//     readonly ctx: CtxSnapshot;           // validated ctx_json
//     readonly meta: CallMeta;             // validated meta_json
//     readonly lines: readonly StoredLine[];   // a damaged column gives the readable lines
//     readonly flags: readonly FlagReason[];   // a damaged column gives []
//   }
//   interface CallWork<T> { readonly save: CallSave; readonly value: T }
//   type LoadError = 'unauthorized' | 'stale' | 'busy';   // the route maps them to 401, 409, 409
//
//   withCall<T>(
//     deps: Deps,
//     token: string,                       // the raw call token, hashed with SHA-256 inside
//     seq: number,
//     fn: (call: LoadedCall) => Promise<CallWork<T>>,
//   ): Promise<Result<T, LoadError>>
//
// Order of work, with `now = deps.now()` read once:
//   1. `lockAndLoad(db, sha256(token), seq, now, TURN_LOCK_MS)`. A lock error returns that
//      error. `fn` is not called, nothing is written and no AI call happens.
//   2. Validate the row with `parseRow`. When `state`, `ctx` or `meta` is unusable, `fn` is
//      not called. The call is ended as `hangup`: a save with status 'done', token hash
//      null, `ended_at = now`, `end_reason = 'hangup'`, the stored JSON left as it was,
//      the lock cleared and the version raised by 1. The log gets the event `bad_state`.
//      The result is 'unauthorized', because the token is dead from now on. The track
//      shows as UNCLASSIFIED through `parseRow` (design 5.2).
//   3. `fn(call)`. If it throws, the lock is released (`releaseLock` with the loaded
//      version) and the error is rethrown, so the router answers 500.
//   4. `saveCas(db, row.id, row.version, work.save, now)`. True gives `{ ok: true, value }`.
//      A lost race gives 'stale'. The save clears the lock and raises the version by 1.
//
// The lock lasts `TURN_LOCK_MS` from `now`. The module never reads `Date.now()` and never
// calls the AI itself.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { initialState } from '../../src/core';
import type { CallState } from '../../src/core';
import { sha256 } from '../../src/worker/crypto';
import { insertCall, lockAndLoad, saveCas } from '../../src/worker/db/calls';
import type { CallSave } from '../../src/worker/db/calls';
import type { CtxSnapshot, CallMeta, StoredLine } from '../../src/worker/db/rows';
import type { Deps } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { apiError } from '../../src/worker/http';
import { TURN_LOCK_MS, withCall } from '../../src/worker/call/load';
import type { CallWork, LoadedCall } from '../../src/worker/call/load';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('load.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants and token. Not real credentials.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const TOKEN = 'invented-call-token-aaaaaaaa';
const OTHER_TOKEN = 'invented-call-token-bbbbbbbb';
const ID = 'call-aaaaaaaaaaaaaaaa1';
const OTHER_ID = 'call-aaaaaaaaaaaaaaaa2';

const CTX: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: { defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null } },
};
const META: CallMeta = { haveName: false, haveReason: false, lastHauntMove: null };
const LINES: readonly StoredLine[] = [
  { r: 'm', say: { kind: 'template', key: 'greeting', lang: 'en' }, at: T0, p: 'screen' },
  { r: 'c', t: 'Hello, I saw the listing.', at: T0 + 1_000, p: 'screen' },
];

interface Harness {
  readonly deps: Deps;
  readonly ai: ReturnType<typeof createFakeAi>;
  readonly clock: ReturnType<typeof createFakeClock>;
  readonly logs: string[];
}

function harness(): Harness {
  const ai = createFakeAi();
  const clock = createFakeClock(T0 + 5_000);
  const logs: string[] = [];
  const deps: Deps = {
    db,
    ai,
    // withCall never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('load.test: withCall must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: (n) => new Uint8Array(n),
    secrets: null,
    log: makeLog((line) => {
      logs.push(line);
    }),
    waitUntil: () => undefined,
    origin: 'https://answering-machine.example',
  };
  return { deps, ai, clock, logs };
}

async function seed(
  overrides: {
    id?: string;
    token?: string;
    stateJson?: string;
    ctxJson?: string;
    metaJson?: string;
    dialogueJson?: string;
  } = {},
): Promise<void> {
  await insertCall(
    db,
    {
      id: overrides.id ?? ID,
      tokenHash: await sha256(overrides.token ?? TOKEN),
      page: 'default',
      callerLang: 'en',
      stateJson: overrides.stateJson ?? JSON.stringify(initialState('en', false)),
      ctxJson: overrides.ctxJson ?? JSON.stringify(CTX),
      metaJson: overrides.metaJson ?? JSON.stringify(META),
      dialogueJson: overrides.dialogueJson ?? JSON.stringify(LINES),
      deviceHash: null,
    },
    T0,
  );
}

// A save that keeps the loaded row as it is, with the given changes on top.
function keep(call: LoadedCall, overrides: Partial<CallSave> = {}): CallSave {
  return {
    stateJson: call.row.state_json,
    dialogueJson: call.row.dialogue_json,
    flagsJson: call.row.flags_json,
    metaJson: call.row.meta_json,
    phoneE164: call.row.phone_e164,
    phoneStatus: call.row.phone_status,
    phoneHash: null,
    haunted: false,
    hauntStartedAt: null,
    hauntMs: null,
    modelCalls: 0,
    hauntModelCalls: 0,
    audioBytes: 0,
    pendingCmd: null,
    status: 'live',
    tokenHash: call.tokenHash,
    endedAt: null,
    endReason: null,
    urgent: false,
    ...overrides,
  };
}

function work<T>(call: LoadedCall, value: T, overrides: Partial<CallSave> = {}): CallWork<T> {
  return { save: keep(call, overrides), value };
}

async function raw(id: string = ID): Promise<Record<string, unknown>> {
  const row = await db
    .prepare('SELECT * FROM calls WHERE id = ?')
    .bind(id)
    .first<Record<string, unknown>>();
  if (row === null) throw new Error(`load.test: no row ${id}`);
  return row;
}

function events(logs: readonly string[]): string[] {
  return logs.map((line) => (JSON.parse(line) as { event: string }).event);
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
});

describe('TURN_LOCK_MS', () => {
  it('is 30 seconds (design 6.2)', () => {
    expect(TURN_LOCK_MS).toBe(30_000);
  });
});

describe('withCall: unknown or finished token (US-15.2, US-11.2)', () => {
  it('gives unauthorized for an unknown token without calling fn or the AI', async () => {
    const h = harness();
    await seed();
    let called = false;

    const result = await withCall(h.deps, OTHER_TOKEN, 1, async (call) => {
      called = true;
      return work(call, 'x');
    });

    expect(result).toEqual({ ok: false, error: 'unauthorized' });
    expect(apiError('unauthorized').status).toBe(401);
    expect(called).toBe(false);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('gives unauthorized on an empty table', async () => {
    const h = harness();

    const result = await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'));

    expect(result).toEqual({ ok: false, error: 'unauthorized' });
  });

  it('gives unauthorized for a finished call, even with the right seq', async () => {
    const h = harness();
    await seed();
    await withCall(h.deps, TOKEN, 1, async (call) =>
      work(call, 'x', { status: 'done', tokenHash: null, endedAt: h.clock.now(), endReason: 'completed' }),
    );

    const again = await withCall(h.deps, TOKEN, 2, async (call) => work(call, 'y'));

    expect(again).toEqual({ ok: false, error: 'unauthorized' });
  });

  it('gives the same answer for an unknown and a finished token', async () => {
    const h = harness();
    await seed();
    await db.prepare("UPDATE calls SET status = 'done'").run();

    const finished = await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'));
    const unknown = await withCall(h.deps, OTHER_TOKEN, 1, async (call) => work(call, 'x'));

    expect(finished).toEqual(unknown);
  });

  it('writes nothing for an unauthorized request', async () => {
    const h = harness();
    await seed();
    const before = await raw();

    await withCall(h.deps, OTHER_TOKEN, 1, async (call) => work(call, 'x'));

    expect(await raw()).toEqual(before);
  });
});

describe('withCall: stale seq (US-15.3, US-11.2)', () => {
  it('gives stale for a wrong seq without calling fn or the AI', async () => {
    const h = harness();
    await seed();
    let called = false;

    const result = await withCall(h.deps, TOKEN, 2, async (call) => {
      called = true;
      return work(call, 'x');
    });

    expect(result).toEqual({ ok: false, error: 'stale' });
    expect(apiError('stale').status).toBe(409);
    expect(called).toBe(false);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('gives stale for seq 0 and for a negative seq', async () => {
    const h = harness();
    await seed();

    expect(await withCall(h.deps, TOKEN, 0, async (call) => work(call, 'x'))).toEqual({
      ok: false,
      error: 'stale',
    });
    expect(await withCall(h.deps, TOKEN, -1, async (call) => work(call, 'x'))).toEqual({
      ok: false,
      error: 'stale',
    });
  });

  it('takes no lock and changes nothing on a stale seq', async () => {
    const h = harness();
    await seed();
    const before = await raw();

    await withCall(h.deps, TOKEN, 9, async (call) => work(call, 'x'));

    expect(await raw()).toEqual(before);
  });

  it('gives stale for a replayed seq after a successful request', async () => {
    const h = harness();
    await seed();
    await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'first'));

    const replay = await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'again'));

    expect(replay).toEqual({ ok: false, error: 'stale' });
  });
});

describe('withCall: held lock (US-15.3)', () => {
  it('gives busy while another request holds the lock, without calling fn or the AI', async () => {
    const h = harness();
    await seed();
    let inner: unknown = null;
    let innerCalled = false;

    const outer = await withCall(h.deps, TOKEN, 1, async (call) => {
      inner = await withCall(h.deps, TOKEN, 1, async (c) => {
        innerCalled = true;
        return work(c, 'inner');
      });
      return work(call, 'outer');
    });

    expect(inner).toEqual({ ok: false, error: 'busy' });
    expect(apiError('busy').status).toBe(409);
    expect(innerCalled).toBe(false);
    expect(outer).toEqual({ ok: true, value: 'outer' });
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('holds the lock for TURN_LOCK_MS from the clock read at the start', async () => {
    const h = harness();
    await seed();
    const start = h.clock.now();
    let busyUntil: unknown = null;

    await withCall(h.deps, TOKEN, 1, async (call) => {
      busyUntil = (await raw())['busy_until'];
      return work(call, 'x');
    });

    expect(busyUntil).toBe(start + TURN_LOCK_MS);
  });

  it('gives busy for a lock another process took, and loads the row once it has expired', async () => {
    const h = harness();
    await seed();
    const lock = await lockAndLoad(db, await sha256(TOKEN), 1, h.clock.now(), TURN_LOCK_MS);
    expect(lock.ok).toBe(true);

    expect(await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'))).toEqual({
      ok: false,
      error: 'busy',
    });

    h.clock.advance(TURN_LOCK_MS + 1);

    expect(await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'))).toEqual({
      ok: true,
      value: 'x',
    });
  });

  it('leaves the first request lock alone when the second one is refused', async () => {
    const h = harness();
    await seed();
    const start = h.clock.now();
    let busyUntilAfterRefusal: unknown = null;

    await withCall(h.deps, TOKEN, 1, async (call) => {
      h.clock.advance(1_000);
      await withCall(h.deps, TOKEN, 1, async (c) => work(c, 'inner'));
      busyUntilAfterRefusal = (await raw())['busy_until'];
      return work(call, 'outer');
    });

    expect(busyUntilAfterRefusal).toBe(start + TURN_LOCK_MS);
  });
});

describe('withCall: loaded call (US-15.1, US-15.2)', () => {
  it('hands fn the row, the token hash and the validated state, ctx, meta, lines and flags', async () => {
    const h = harness();
    await seed();
    await db.prepare("UPDATE calls SET flags_json = '[\"urgent\"]'").run();
    let seen: LoadedCall | null = null;

    await withCall(h.deps, TOKEN, 1, async (call) => {
      seen = call;
      return work(call, null);
    });

    const call = seen as LoadedCall | null;
    expect(call).not.toBeNull();
    if (call === null) return;
    expect(call.row.id).toBe(ID);
    expect(call.row.version).toBe(1);
    expect(call.row.status).toBe('live');
    expect(Array.from(call.tokenHash)).toEqual(Array.from(await sha256(TOKEN)));
    const state: CallState = call.state;
    expect(state).toEqual(initialState('en', false));
    expect(call.ctx).toEqual(CTX);
    expect(call.meta).toEqual(META);
    expect(call.lines).toEqual(LINES);
    expect(call.flags).toEqual(['urgent']);
  });

  it('shows fn a row that is already locked', async () => {
    const h = harness();
    await seed();
    let lockedRow: unknown = null;

    await withCall(h.deps, TOKEN, 1, async (call) => {
      lockedRow = call.row.busy_until;
      return work(call, null);
    });

    expect(lockedRow).toBe(h.clock.now() + TURN_LOCK_MS);
  });

  it('reads the clock once: deps.now is not called again after the lock', async () => {
    const h = harness();
    await seed();
    let reads = 0;
    const deps: Deps = {
      ...h.deps,
      now: () => {
        reads += 1;
        return h.clock.now();
      },
    };

    await withCall(deps, TOKEN, 1, async (call) => work(call, null));

    expect(reads).toBe(1);
  });

  it('gives the readable lines when the dialogue column is damaged, and no flags when flags are', async () => {
    const h = harness();
    const damaged = JSON.stringify([LINES[0], { r: 'x' }, LINES[1]]);
    await seed({ dialogueJson: damaged });
    await db.prepare("UPDATE calls SET flags_json = 'not json'").run();
    let seen: LoadedCall | null = null;

    const result = await withCall(h.deps, TOKEN, 1, async (call) => {
      seen = call;
      return work(call, 'ok');
    });

    expect(result).toEqual({ ok: true, value: 'ok' });
    const call = seen as LoadedCall | null;
    expect(call?.lines).toEqual(LINES);
    expect(call?.flags).toEqual([]);
  });
});

describe('withCall: success saves with compare-and-set (US-15.4)', () => {
  it('returns the value of fn and writes the save', async () => {
    const h = harness();
    await seed();
    const next = JSON.stringify(initialState('ru', true));

    const result = await withCall(h.deps, TOKEN, 1, async (call) =>
      work(call, { answer: 42 }, { stateJson: next, modelCalls: 2, audioBytes: 700, urgent: true }),
    );

    expect(result).toEqual({ ok: true, value: { answer: 42 } });
    const row = await raw();
    expect(row['state_json']).toBe(next);
    expect(row['model_calls']).toBe(2);
    expect(row['audio_bytes']).toBe(700);
    expect(row['urgent']).toBe(1);
    expect(row['status']).toBe('live');
  });

  it('raises the version by 1, clears the lock and stamps last_activity_at', async () => {
    const h = harness();
    await seed();

    await withCall(h.deps, TOKEN, 1, async (call) => work(call, null));

    const row = await raw();
    expect(row['version']).toBe(2);
    expect(row['busy_until']).toBe(0);
    expect(row['last_activity_at']).toBe(h.clock.now());
  });

  it('raises the version by exactly 1 per request across several requests', async () => {
    const h = harness();
    await seed();

    for (let seq = 1; seq <= 5; seq += 1) {
      h.clock.advance(1_000);
      const result = await withCall(h.deps, TOKEN, seq, async (call) => work(call, seq));
      expect(result).toEqual({ ok: true, value: seq });
      expect((await raw())['version']).toBe(seq + 1);
    }
  });

  it('accepts the new seq on the next request and refuses the old one', async () => {
    const h = harness();
    await seed();
    await withCall(h.deps, TOKEN, 1, async (call) => work(call, null));

    expect(await withCall(h.deps, TOKEN, 1, async (call) => work(call, null))).toEqual({
      ok: false,
      error: 'stale',
    });
    expect((await withCall(h.deps, TOKEN, 2, async (call) => work(call, null))).ok).toBe(true);
  });

  it('keeps the token working when the save keeps the token hash', async () => {
    const h = harness();
    await seed();

    await withCall(h.deps, TOKEN, 1, async (call) => work(call, null));

    expect(Array.from(await tokenHashOf())).toEqual(Array.from(await sha256(TOKEN)));
  });

  it('ends the call when the save clears the token hash', async () => {
    const h = harness();
    await seed();

    await withCall(h.deps, TOKEN, 1, async (call) =>
      work(call, null, {
        status: 'classifying',
        tokenHash: null,
        endedAt: h.clock.now(),
        endReason: 'completed',
      }),
    );

    const row = await raw();
    expect(row['status']).toBe('classifying');
    expect(row['token_hash']).toBeNull();
    expect(row['ended_at']).toBe(h.clock.now());
    expect(row['end_reason']).toBe('completed');
    expect(await withCall(h.deps, TOKEN, 2, async (call) => work(call, null))).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('changes only the call the token belongs to', async () => {
    const h = harness();
    await seed({ id: ID, token: TOKEN });
    await seed({ id: OTHER_ID, token: OTHER_TOKEN });
    const other = await raw(OTHER_ID);

    await withCall(h.deps, TOKEN, 1, async (call) => work(call, null));

    expect(await raw(OTHER_ID)).toEqual(other);
  });

  it('makes no AI call of its own', async () => {
    const h = harness();
    await seed();

    await withCall(h.deps, TOKEN, 1, async (call) => work(call, null));

    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });
});

async function tokenHashOf(id: string = ID): Promise<Uint8Array> {
  const row = await raw(id);
  const value = row['token_hash'];
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value.map((n) => Number(n)));
  throw new Error('load.test: token_hash is not a BLOB');
}

describe('withCall: a lost race gives stale (US-15.4)', () => {
  it('gives stale when another save moved the version while fn ran', async () => {
    const h = harness();
    await seed();

    const result = await withCall(h.deps, TOKEN, 1, async (call) => {
      // Simulates a request that got in after this one's lock expired.
      const won = await saveCas(
        db,
        call.row.id,
        call.row.version,
        keep(call, { stateJson: JSON.stringify(initialState('ru', false)) }),
        h.clock.now(),
      );
      expect(won).toBe(true);
      return work(call, 'late', { stateJson: JSON.stringify(initialState('tg', false)) });
    });

    expect(result).toEqual({ ok: false, error: 'stale' });
    expect(apiError('stale').status).toBe(409);
    const row = await raw();
    expect(row['state_json']).toBe(JSON.stringify(initialState('ru', false)));
    expect(row['version']).toBe(2);
  });

  it('does not add the loser counters', async () => {
    const h = harness();
    await seed();

    await withCall(h.deps, TOKEN, 1, async (call) => {
      await saveCas(db, call.row.id, call.row.version, keep(call), h.clock.now());
      return work(call, 'late', { modelCalls: 3, audioBytes: 999 });
    });

    const row = await raw();
    expect(row['model_calls']).toBe(0);
    expect(row['audio_bytes']).toBe(0);
  });

  it('gives exactly one winner when two requests with the same seq run together', async () => {
    const h = harness();
    await seed();

    const results = await Promise.all([
      withCall(h.deps, TOKEN, 1, async (call) => work(call, 'a')),
      withCall(h.deps, TOKEN, 1, async (call) => work(call, 'b')),
    ]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect((await raw())['version']).toBe(2);
  });
});

describe('withCall: fn throws (US-15.5)', () => {
  it('releases the lock and rethrows the error', async () => {
    const h = harness();
    await seed();

    await expect(
      withCall(h.deps, TOKEN, 1, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    const row = await raw();
    expect(row['busy_until']).toBe(0);
    expect(row['version']).toBe(1);
  });

  it('lets the caller retry the same seq right away', async () => {
    const h = harness();
    await seed();
    await expect(
      withCall(h.deps, TOKEN, 1, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow();

    const retry = await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'retried'));

    expect(retry).toEqual({ ok: true, value: 'retried' });
    expect((await raw())['version']).toBe(2);
  });

  it('writes nothing else when fn throws', async () => {
    const h = harness();
    await seed();
    const before = await raw();

    await expect(
      withCall(h.deps, TOKEN, 1, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow();

    expect(await raw()).toEqual({ ...before, busy_until: 0, last_activity_at: h.clock.now() });
  });

  it('does not free a lock that a newer request holds', async () => {
    const h = harness();
    await seed();
    let newerBusyUntil = 0;

    await expect(
      withCall(h.deps, TOKEN, 1, async (call) => {
        // A newer request saved version 2 and now holds a fresh lock on it.
        await saveCas(db, call.row.id, call.row.version, keep(call), h.clock.now());
        const newer = await lockAndLoad(db, call.tokenHash, 2, h.clock.now(), TURN_LOCK_MS);
        if (!newer.ok) throw new Error('load.test: setup lock failed');
        newerBusyUntil = newer.value.busy_until;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect((await raw())['busy_until']).toBe(newerBusyUntil);
  });

  it('does not log the error text', async () => {
    const h = harness();
    await seed();

    await expect(
      withCall(h.deps, TOKEN, 1, async () => {
        throw new Error('secret transcript text');
      }),
    ).rejects.toThrow();

    expect(h.logs.join('\n')).not.toContain('secret transcript text');
  });
});

describe('withCall: invalid stored state ends the call as hangup (US-15.6)', () => {
  it('does not call fn, ends the call and gives unauthorized', async () => {
    const h = harness();
    await seed({ stateJson: '{"tag":"nonsense"}' });
    let called = false;

    const result = await withCall(h.deps, TOKEN, 1, async (call) => {
      called = true;
      return work(call, 'x');
    });

    expect(result).toEqual({ ok: false, error: 'unauthorized' });
    expect(called).toBe(false);
    const row = await raw();
    expect(row['status']).toBe('done');
    expect(row['token_hash']).toBeNull();
    expect(row['ended_at']).toBe(h.clock.now());
    expect(row['end_reason']).toBe('hangup');
    expect(row['busy_until']).toBe(0);
    expect(row['version']).toBe(2);
    expect(row['last_activity_at']).toBe(h.clock.now());
  });

  it('keeps the stored JSON as it was', async () => {
    const h = harness();
    await seed({ stateJson: '{"tag":"nonsense"}' });

    await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'));

    const row = await raw();
    expect(row['state_json']).toBe('{"tag":"nonsense"}');
    expect(row['dialogue_json']).toBe(JSON.stringify(LINES));
    expect(row['ctx_json']).toBe(JSON.stringify(CTX));
    expect(row['meta_json']).toBe(JSON.stringify(META));
  });

  it('logs the event bad_state and nothing from the row', async () => {
    const h = harness();
    await seed({ stateJson: '{"tag":"nonsense"}' });

    await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'));

    expect(events(h.logs)).toContain('bad_state');
    const text = h.logs.join('\n');
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain('nonsense');
    expect(text).not.toContain('listing');
  });

  it('treats state that is not JSON the same way', async () => {
    const h = harness();
    await seed({ stateJson: 'not json at all' });

    const result = await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'));

    expect(result).toEqual({ ok: false, error: 'unauthorized' });
    expect((await raw())['end_reason']).toBe('hangup');
    expect(events(h.logs)).toContain('bad_state');
  });

  it('ends the call when ctx_json or meta_json is unusable, because fn cannot run without them', async () => {
    for (const bad of [{ ctxJson: '{}' }, { metaJson: '[]' }]) {
      await db.prepare('DELETE FROM calls').run();
      const h = harness();
      await seed(bad);
      let called = false;

      const result = await withCall(h.deps, TOKEN, 1, async (call) => {
        called = true;
        return work(call, 'x');
      });

      expect(result).toEqual({ ok: false, error: 'unauthorized' });
      expect(called).toBe(false);
      expect((await raw())['end_reason']).toBe('hangup');
      expect(events(h.logs)).toContain('bad_state');
    }
  });

  it('kills the token: the next request is unauthorized, not stale', async () => {
    const h = harness();
    await seed({ stateJson: '{"tag":"nonsense"}' });
    await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'));

    expect(await withCall(h.deps, TOKEN, 2, async (call) => work(call, 'y'))).toEqual({
      ok: false,
      error: 'unauthorized',
    });
    expect(await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'y'))).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('makes no AI call', async () => {
    const h = harness();
    await seed({ stateJson: '{"tag":"nonsense"}' });

    await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'));

    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('does not log bad_state for a valid row', async () => {
    const h = harness();
    await seed();

    await withCall(h.deps, TOKEN, 1, async (call) => work(call, 'x'));

    expect(events(h.logs)).not.toContain('bad_state');
  });
});
