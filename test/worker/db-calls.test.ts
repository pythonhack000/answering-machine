// @project worker
// W62 (US-15.3, US-15.4, US-10.5, US-24.2, US-27.3, design 6.2). Red until W63 adds
// `src/worker/db/calls.ts`.
//
// Pins the shape of `db/calls.ts` (W63): the writes, the lock and the compare-and-set of
// the message row. The listing, detail and ghost queries are W64/W65 (`calls-query.ts`).
// Every function takes the clock value as an argument, so the module never reads
// `Date.now()`. Hashes are `Uint8Array` values, as `crypto.ts` (W26) produces them. The
// module never computes a hash and never sees a token: the route hashes the call token and
// the device id, then passes the bytes in.
//
//   interface NewCall {                 // a live call, written at /api/call/start
//     readonly id: string;
//     readonly tokenHash: Uint8Array;   // SHA-256 of the call token
//     readonly page: string;
//     readonly callerLang: Lang;
//     readonly stateJson: string;
//     readonly ctxJson: string;
//     readonly metaJson: string;
//     readonly dialogueJson: string;
//     readonly deviceHash: Uint8Array | null;
//   }
//   interface CallSave {                // the columns of the save statement, design 6.2
//     readonly stateJson: string;
//     readonly dialogueJson: string;
//     readonly flagsJson: string;
//     readonly metaJson: string;
//     readonly phoneE164: string | null;
//     readonly phoneStatus: 'confirmed' | 'refused' | 'withheld';
//     readonly phoneHash: Uint8Array | null;
//     readonly haunted: boolean;
//     readonly hauntStartedAt: number | null;
//     readonly hauntMs: number | null;
//     readonly modelCalls: number;        // deltas: added to the stored counters
//     readonly hauntModelCalls: number;
//     readonly audioBytes: number;
//     readonly pendingCmd: 'haunt' | 'stop' | null;
//     readonly status: 'live' | 'classifying' | 'done';
//     readonly tokenHash: Uint8Array | null;   // null clears it: the call is over
//     readonly endedAt: number | null;
//     readonly endReason: string | null;
//     readonly urgent: boolean;
//   }
//   type LockError = 'busy' | 'stale' | 'unauthorized';
//
//   insertCall(db, input: NewCall, nowMs): Promise<void>
//     // status 'live', source 'call', version 1, created_at = last_activity_at = nowMs,
//     // busy_until 0, flags '[]', phone_status 'withheld', counters 0. A duplicate id or
//     // token hash rejects and leaves the first row alone.
//   lockAndLoad(db, tokenHash: Uint8Array, seq: number, nowMs, lockMs: number):
//     Promise<Result<CallRow, LockError>>
//     // One UPDATE ... RETURNING * (design 6.2): busy_until = nowMs + lockMs and
//     // last_activity_at = nowMs, only when the token matches, status is 'live',
//     // version = seq and busy_until <= nowMs. `lockMs` is a parameter because
//     // `TURN_LOCK_MS` lives in `call/load.ts` (W83), which this module must not import.
//     // When no row changes, one SELECT decides the error, in this order:
//     //   no row, or status not 'live'  -> 'unauthorized'  (the same value for both)
//     //   version != seq                -> 'stale'
//     //   otherwise                     -> 'busy'
//     // A failed lock writes nothing.
//   saveCas(db, id, version: number, save: CallSave, nowMs): Promise<boolean>
//     // UPDATE ... WHERE id = ? AND version = ?. Sets version = version + 1,
//     // busy_until = 0, last_activity_at = nowMs, adds the three deltas. True when one
//     // row changed, false on a lost race.
//   releaseLock(db, id, version): Promise<void>
//     // UPDATE calls SET busy_until = 0 WHERE id = ? AND version = ?. Nothing else changes.
//   deleteCall(db, id): Promise<boolean>              // false: no such id
//   deviceFlaggedScam(db, hash: Uint8Array): Promise<boolean>
//     // A live query on the rows, never stored: true only while a row with this
//     // device_hash and kind 'SCAM' exists.
//   setPendingCmd(db, id, cmd: 'haunt' | 'stop'): Promise<boolean>
//     // Compare-and-set: WHERE id = ? AND status = 'live' AND pending_cmd IS NULL.
//     // It does not bump version and does not touch last_activity_at, so an owner tap
//     // neither invalidates the caller's `seq` nor keeps an abandoned call alive.
//   selectStaleLive(db, cutMs, limit): Promise<string[]>
//     // ids with status 'live' and last_activity_at < cutMs, oldest first, at most `limit`
//   selectStaleClassifying(db, cutMs, limit): Promise<string[]>
//     // ids with status 'classifying' and ended_at < cutMs, oldest ended_at first
//
// The cut times are computed by the caller (`now - ABANDON_AFTER_MS`, `now - 300000`) and
// the comparison is strict, so a row exactly at the cut is kept.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  deleteCall,
  deviceFlaggedScam,
  insertCall,
  lockAndLoad,
  releaseLock,
  saveCas,
  selectStaleClassifying,
  selectStaleLive,
  setPendingCmd,
} from '../../src/worker/db/calls';
import type { CallSave, NewCall } from '../../src/worker/db/calls';
import type { CallRow } from '../../src/worker/db/rows';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('db-calls.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const T1 = T0 + 1_000;
const T2 = T0 + 60_000;
const LOCK_MS = 30_000;

// Invented byte values. They are not real hashes.
function bytes(fill: number, length = 32): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

const TOKEN_A = bytes(0x11);
const TOKEN_B = bytes(0x22);
const DEVICE_A = bytes(0xa1);
const DEVICE_B = bytes(0xb2);
const PHONE_A = bytes(0xc3);

// Ids are 22-character base64url strings in production. Invented fixed ones here.
const ID_1 = 'call-aaaaaaaaaaaaaaaa1';
const ID_2 = 'call-aaaaaaaaaaaaaaaa2';
const ID_3 = 'call-aaaaaaaaaaaaaaaa3';
const ID_4 = 'call-aaaaaaaaaaaaaaaa4';

function make(overrides: Partial<NewCall> = {}): NewCall {
  return {
    id: ID_1,
    tokenHash: TOKEN_A,
    page: 'default',
    callerLang: 'en',
    stateJson: '{"tag":"state-one"}',
    ctxJson: '{"ctx":1}',
    metaJson: '{"meta":1}',
    dialogueJson: '[]',
    deviceHash: DEVICE_A,
    ...overrides,
  };
}

function save(overrides: Partial<CallSave> = {}): CallSave {
  return {
    stateJson: '{"tag":"state-two"}',
    dialogueJson: '[{"line":2}]',
    flagsJson: '["urgent"]',
    metaJson: '{"meta":2}',
    phoneE164: null,
    phoneStatus: 'withheld',
    phoneHash: null,
    haunted: false,
    hauntStartedAt: null,
    hauntMs: null,
    modelCalls: 0,
    hauntModelCalls: 0,
    audioBytes: 0,
    pendingCmd: null,
    status: 'live',
    tokenHash: TOKEN_A,
    endedAt: null,
    endReason: null,
    urgent: false,
    ...overrides,
  };
}

// D1 hands a BLOB back as a number array or as an ArrayBuffer, depending on the
// runtime, so the raw reads normalise both.
function toArray(value: unknown): number[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.map((n) => Number(n));
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return [];
}

async function raw(id: string): Promise<Record<string, unknown> | null> {
  return db.prepare('SELECT * FROM calls WHERE id = ?').bind(id).first<Record<string, unknown>>();
}

async function mustRaw(id: string): Promise<Record<string, unknown>> {
  const row = await raw(id);
  if (row === null) throw new Error(`db-calls.test: no row ${id}`);
  return row;
}

async function callCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return r?.n ?? -1;
}

// Sets columns the module has no writer for in this task, so each test starts from a
// known row without going through the function under test.
async function setColumns(id: string, sql: string, ...values: unknown[]): Promise<void> {
  await db
    .prepare(`UPDATE calls SET ${sql} WHERE id = ?`)
    .bind(...values, id)
    .run();
}

async function lockedRow(
  token: Uint8Array,
  seq: number,
  nowMs: number,
): Promise<CallRow> {
  const r = await lockAndLoad(db, token, seq, nowMs, LOCK_MS);
  if (!r.ok) throw new Error(`db-calls.test: lock failed with ${r.error}`);
  return r.value;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
});

describe('insertCall', () => {
  it('stores a live call with version 1 and the start defaults', async () => {
    await insertCall(db, make(), T0);

    const row = await mustRaw(ID_1);
    expect(row['status']).toBe('live');
    expect(row['source']).toBe('call');
    expect(row['version']).toBe(1);
    expect(row['created_at']).toBe(T0);
    expect(row['last_activity_at']).toBe(T0);
    expect(row['busy_until']).toBe(0);
    expect(row['ended_at']).toBeNull();
    expect(row['pending_cmd']).toBeNull();
    expect(row['flags_json']).toBe('[]');
    expect(row['phone_status']).toBe('withheld');
    expect(row['phone_e164']).toBeNull();
    expect(row['phone_hash']).toBeNull();
    expect(row['caller_id']).toBeNull();
    expect(row['kind']).toBeNull();
    expect(row['brief_json']).toBeNull();
    expect(row['haunted']).toBe(0);
    expect(row['haunt_started_at']).toBeNull();
    expect(row['model_calls']).toBe(0);
    expect(row['haunt_model_calls']).toBe(0);
    expect(row['audio_bytes']).toBe(0);
    expect(row['read']).toBe(0);
    expect(row['urgent']).toBe(0);
  });

  it('stamps created_at and last_activity_at with the clock it was given', async () => {
    await insertCall(db, make(), T2);

    const row = await mustRaw(ID_1);
    expect(row['created_at']).toBe(T2);
    expect(row['last_activity_at']).toBe(T2);
  });

  it('stores the page, language and the three JSON columns as given', async () => {
    await insertCall(
      db,
      make({
        page: 'page100',
        callerLang: 'ru',
        stateJson: '{"s":"x"}',
        ctxJson: '{"c":"y"}',
        metaJson: '{"m":"z"}',
        dialogueJson: '[{"r":"c"}]',
      }),
      T0,
    );

    const row = await mustRaw(ID_1);
    expect(row['page']).toBe('page100');
    expect(row['caller_lang']).toBe('ru');
    expect(row['state_json']).toBe('{"s":"x"}');
    expect(row['ctx_json']).toBe('{"c":"y"}');
    expect(row['meta_json']).toBe('{"m":"z"}');
    expect(row['dialogue_json']).toBe('[{"r":"c"}]');
  });

  it('stores the token hash and the device hash as given', async () => {
    await insertCall(db, make(), T0);

    const row = await mustRaw(ID_1);
    expect(toArray(row['token_hash'])).toEqual(Array.from(TOKEN_A));
    expect(toArray(row['device_hash'])).toEqual(Array.from(DEVICE_A));
  });

  it('stores NULL when there is no device hash', async () => {
    await insertCall(db, make({ deviceHash: null }), T0);

    expect((await mustRaw(ID_1))['device_hash']).toBeNull();
  });

  it('rejects a second call with the same id and keeps the first', async () => {
    await insertCall(db, make({ page: 'default' }), T0);

    await expect(
      insertCall(db, make({ tokenHash: TOKEN_B, page: 'page100' }), T1),
    ).rejects.toThrow();

    expect((await mustRaw(ID_1))['page']).toBe('default');
    expect(await callCount()).toBe(1);
  });

  it('rejects a second call with the same token hash', async () => {
    await insertCall(db, make({ id: ID_1 }), T0);

    await expect(insertCall(db, make({ id: ID_2 }), T1)).rejects.toThrow();

    expect(await callCount()).toBe(1);
  });

  it('keeps SQL text in a column as plain data', async () => {
    const dialogue = `[{"t":"x'); DROP TABLE calls; --"}]`;

    await insertCall(db, make({ dialogueJson: dialogue }), T0);

    expect(await callCount()).toBe(1);
    expect((await mustRaw(ID_1))['dialogue_json']).toBe(dialogue);
  });
});

describe('lockAndLoad', () => {
  it('returns the row and sets busy_until and last_activity_at', async () => {
    await insertCall(db, make(), T0);

    const result = await lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.id).toBe(ID_1);
    expect(result.value.version).toBe(1);
    expect(result.value.status).toBe('live');
    expect(result.value.state_json).toBe('{"tag":"state-one"}');
    expect(result.value.busy_until).toBe(T1 + LOCK_MS);
    expect(result.value.last_activity_at).toBe(T1);

    const stored = await mustRaw(ID_1);
    expect(stored['busy_until']).toBe(T1 + LOCK_MS);
    expect(stored['last_activity_at']).toBe(T1);
  });

  it('does not change the version or the state', async () => {
    await insertCall(db, make(), T0);

    await lockedRow(TOKEN_A, 1, T1);

    const stored = await mustRaw(ID_1);
    expect(stored['version']).toBe(1);
    expect(stored['state_json']).toBe('{"tag":"state-one"}');
    expect(stored['status']).toBe('live');
  });

  it('returns busy for a second lock while the first is held', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    const second = await lockAndLoad(db, TOKEN_A, 1, T1 + 1, LOCK_MS);

    expect(second).toEqual({ ok: false, error: 'busy' });
  });

  it('leaves the first lock alone when the second one fails', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    await lockAndLoad(db, TOKEN_A, 1, T1 + 5_000, LOCK_MS);

    const stored = await mustRaw(ID_1);
    expect(stored['busy_until']).toBe(T1 + LOCK_MS);
    expect(stored['last_activity_at']).toBe(T1);
  });

  it('gives exactly one winner when two locks race', async () => {
    await insertCall(db, make(), T0);

    const results = await Promise.all([
      lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS),
      lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS),
    ]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: 'busy' }]);
  });

  it('lets a lock through once busy_until has passed', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    const later = await lockAndLoad(db, TOKEN_A, 1, T1 + LOCK_MS + 1, LOCK_MS);

    expect(later.ok).toBe(true);
  });

  it('lets a lock through exactly at busy_until', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    const atEdge = await lockAndLoad(db, TOKEN_A, 1, T1 + LOCK_MS, LOCK_MS);

    expect(atEdge.ok).toBe(true);
  });

  it('keeps a lock held one millisecond before busy_until', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    const early = await lockAndLoad(db, TOKEN_A, 1, T1 + LOCK_MS - 1, LOCK_MS);

    expect(early).toEqual({ ok: false, error: 'busy' });
  });

  it('returns stale for a seq that is not the stored version', async () => {
    await insertCall(db, make(), T0);

    expect(await lockAndLoad(db, TOKEN_A, 2, T1, LOCK_MS)).toEqual({ ok: false, error: 'stale' });
    expect(await lockAndLoad(db, TOKEN_A, 0, T1, LOCK_MS)).toEqual({ ok: false, error: 'stale' });
  });

  it('takes no lock on a stale seq', async () => {
    await insertCall(db, make(), T0);

    await lockAndLoad(db, TOKEN_A, 7, T1, LOCK_MS);

    const stored = await mustRaw(ID_1);
    expect(stored['busy_until']).toBe(0);
    expect(stored['last_activity_at']).toBe(T0);
  });

  it('answers stale before busy when the seq is wrong on a held lock', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    expect(await lockAndLoad(db, TOKEN_A, 2, T1 + 1, LOCK_MS)).toEqual({
      ok: false,
      error: 'stale',
    });
  });

  it('accepts the new seq after a save bumped the version', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);
    await saveCas(db, ID_1, 1, save(), T1);

    expect(await lockAndLoad(db, TOKEN_A, 1, T2, LOCK_MS)).toEqual({ ok: false, error: 'stale' });
    const row = await lockedRow(TOKEN_A, 2, T2);
    expect(row.version).toBe(2);
    expect(row.state_json).toBe('{"tag":"state-two"}');
  });

  it('returns unauthorized for an unknown token', async () => {
    await insertCall(db, make(), T0);

    expect(await lockAndLoad(db, TOKEN_B, 1, T1, LOCK_MS)).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('returns unauthorized on an empty table', async () => {
    expect(await lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS)).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('returns unauthorized for a finished call whose token hash was cleared', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);
    await saveCas(db, ID_1, 1, save({ status: 'done', tokenHash: null, endedAt: T1 }), T1);

    expect(await lockAndLoad(db, TOKEN_A, 2, T2, LOCK_MS)).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('returns unauthorized for a call that is no longer live even if the token hash is set', async () => {
    await insertCall(db, make(), T0);
    await setColumns(ID_1, "status = 'classifying'");

    expect(await lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS)).toEqual({
      ok: false,
      error: 'unauthorized',
    });

    await setColumns(ID_1, "status = 'done'");

    expect(await lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS)).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('gives the same value for an unknown and a finished token', async () => {
    await insertCall(db, make(), T0);
    await setColumns(ID_1, "status = 'done'");

    const finished = await lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS);
    const unknown = await lockAndLoad(db, TOKEN_B, 1, T1, LOCK_MS);

    expect(finished).toEqual(unknown);
  });

  it('answers unauthorized, not stale, for a finished call with a wrong seq', async () => {
    await insertCall(db, make(), T0);
    await setColumns(ID_1, "status = 'done'");

    expect(await lockAndLoad(db, TOKEN_A, 99, T1, LOCK_MS)).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });

  it('locks only the call that owns the token', async () => {
    await insertCall(db, make({ id: ID_1, tokenHash: TOKEN_A }), T0);
    await insertCall(db, make({ id: ID_2, tokenHash: TOKEN_B, deviceHash: DEVICE_B }), T0);

    const row = await lockedRow(TOKEN_B, 1, T1);

    expect(row.id).toBe(ID_2);
    expect((await mustRaw(ID_1))['busy_until']).toBe(0);
    expect((await mustRaw(ID_2))['busy_until']).toBe(T1 + LOCK_MS);
  });

  it('does not match a token hash that only shares a prefix', async () => {
    await insertCall(db, make(), T0);
    const nearMiss = TOKEN_A.slice();
    nearMiss[31] = 0x12;

    expect(await lockAndLoad(db, nearMiss, 1, T1, LOCK_MS)).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });
});

describe('saveCas', () => {
  it('writes every column of the save and reports true', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    const ok = await saveCas(
      db,
      ID_1,
      1,
      save({
        phoneE164: '+992900000000',
        phoneStatus: 'confirmed',
        phoneHash: PHONE_A,
        haunted: true,
        hauntStartedAt: T1,
        hauntMs: 4_000,
        pendingCmd: null,
        urgent: true,
        flagsJson: '["urgent","number_refused"]',
      }),
      T2,
    );

    expect(ok).toBe(true);
    const row = await mustRaw(ID_1);
    expect(row['state_json']).toBe('{"tag":"state-two"}');
    expect(row['dialogue_json']).toBe('[{"line":2}]');
    expect(row['flags_json']).toBe('["urgent","number_refused"]');
    expect(row['meta_json']).toBe('{"meta":2}');
    expect(row['phone_e164']).toBe('+992900000000');
    expect(row['phone_status']).toBe('confirmed');
    expect(toArray(row['phone_hash'])).toEqual(Array.from(PHONE_A));
    expect(row['haunted']).toBe(1);
    expect(row['haunt_started_at']).toBe(T1);
    expect(row['haunt_ms']).toBe(4_000);
    expect(row['urgent']).toBe(1);
    expect(row['status']).toBe('live');
  });

  it('raises the version by 1, clears the lock and stamps last_activity_at', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    await saveCas(db, ID_1, 1, save(), T2);

    const row = await mustRaw(ID_1);
    expect(row['version']).toBe(2);
    expect(row['busy_until']).toBe(0);
    expect(row['last_activity_at']).toBe(T2);
  });

  it('succeeds once and fails on the old version', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    const first = await saveCas(db, ID_1, 1, save({ stateJson: '{"tag":"first"}' }), T1);
    const second = await saveCas(db, ID_1, 1, save({ stateJson: '{"tag":"second"}' }), T2);

    expect(first).toBe(true);
    expect(second).toBe(false);
    const row = await mustRaw(ID_1);
    expect(row['state_json']).toBe('{"tag":"first"}');
    expect(row['version']).toBe(2);
  });

  it('changes nothing when the version is lost', async () => {
    await insertCall(db, make(), T0);
    await saveCas(db, ID_1, 1, save(), T1);
    const before = await mustRaw(ID_1);

    const lost = await saveCas(db, ID_1, 1, save({ stateJson: '{"tag":"late"}', modelCalls: 5 }), T2);

    expect(lost).toBe(false);
    expect(await mustRaw(ID_1)).toEqual(before);
  });

  it('gives exactly one winner when two saves race on the same version', async () => {
    await insertCall(db, make(), T0);

    const results = await Promise.all([
      saveCas(db, ID_1, 1, save({ stateJson: '{"tag":"a"}' }), T1),
      saveCas(db, ID_1, 1, save({ stateJson: '{"tag":"b"}' }), T1),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await mustRaw(ID_1))['version']).toBe(2);
  });

  it('returns false for a version that is ahead of the stored one', async () => {
    await insertCall(db, make(), T0);

    expect(await saveCas(db, ID_1, 5, save(), T1)).toBe(false);
    expect((await mustRaw(ID_1))['version']).toBe(1);
  });

  it('returns false for an unknown id and creates no row', async () => {
    expect(await saveCas(db, 'no-such-call-id-0000000', 1, save(), T1)).toBe(false);
    expect(await callCount()).toBe(0);
  });

  it('adds the counter deltas to the stored counters', async () => {
    await insertCall(db, make(), T0);

    await saveCas(db, ID_1, 1, save({ modelCalls: 2, hauntModelCalls: 0, audioBytes: 1_000 }), T1);
    await saveCas(db, ID_1, 2, save({ modelCalls: 1, hauntModelCalls: 3, audioBytes: 500 }), T2);

    const row = await mustRaw(ID_1);
    expect(row['model_calls']).toBe(3);
    expect(row['haunt_model_calls']).toBe(3);
    expect(row['audio_bytes']).toBe(1_500);
  });

  it('leaves the counters alone when the deltas are zero', async () => {
    await insertCall(db, make(), T0);
    await saveCas(db, ID_1, 1, save({ modelCalls: 4, hauntModelCalls: 2, audioBytes: 9 }), T1);

    await saveCas(db, ID_1, 2, save(), T2);

    const row = await mustRaw(ID_1);
    expect(row['model_calls']).toBe(4);
    expect(row['haunt_model_calls']).toBe(2);
    expect(row['audio_bytes']).toBe(9);
  });

  it('stores and clears the pending command', async () => {
    await insertCall(db, make(), T0);

    await saveCas(db, ID_1, 1, save({ pendingCmd: 'haunt' }), T1);
    expect((await mustRaw(ID_1))['pending_cmd']).toBe('haunt');

    await saveCas(db, ID_1, 2, save({ pendingCmd: null }), T2);
    expect((await mustRaw(ID_1))['pending_cmd']).toBeNull();
  });

  it('finishes a call: clears the token hash and records the end', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    await saveCas(
      db,
      ID_1,
      1,
      save({
        status: 'classifying',
        tokenHash: null,
        endedAt: T2,
        endReason: 'completed',
        hauntMs: 0,
      }),
      T2,
    );

    const row = await mustRaw(ID_1);
    expect(row['status']).toBe('classifying');
    expect(row['token_hash']).toBeNull();
    expect(row['ended_at']).toBe(T2);
    expect(row['end_reason']).toBe('completed');
    expect(row['haunt_ms']).toBe(0);
  });

  it('keeps the token hash when the save passes it again', async () => {
    await insertCall(db, make(), T0);

    await saveCas(db, ID_1, 1, save({ tokenHash: TOKEN_A }), T1);

    expect(toArray((await mustRaw(ID_1))['token_hash'])).toEqual(Array.from(TOKEN_A));
    expect((await lockAndLoad(db, TOKEN_A, 2, T2, LOCK_MS)).ok).toBe(true);
  });

  it('does not touch the columns the save does not name', async () => {
    await insertCall(db, make(), T0);

    await saveCas(db, ID_1, 1, save(), T1);

    const row = await mustRaw(ID_1);
    expect(row['created_at']).toBe(T0);
    expect(row['page']).toBe('default');
    expect(row['caller_lang']).toBe('en');
    expect(row['ctx_json']).toBe('{"ctx":1}');
    expect(row['source']).toBe('call');
    expect(toArray(row['device_hash'])).toEqual(Array.from(DEVICE_A));
    expect(row['read']).toBe(0);
    expect(row['kind']).toBeNull();
  });

  it('touches only the call it names', async () => {
    await insertCall(db, make({ id: ID_1, tokenHash: TOKEN_A }), T0);
    await insertCall(db, make({ id: ID_2, tokenHash: TOKEN_B }), T0);

    await saveCas(db, ID_1, 1, save({ stateJson: '{"tag":"only-one"}' }), T1);

    const other = await mustRaw(ID_2);
    expect(other['state_json']).toBe('{"tag":"state-one"}');
    expect(other['version']).toBe(1);
  });

  it('keeps text with SQL in a column as plain data', async () => {
    await insertCall(db, make(), T0);
    const dialogue = `[{"t":"'; DELETE FROM calls; --"}]`;

    await saveCas(db, ID_1, 1, save({ dialogueJson: dialogue }), T1);

    expect(await callCount()).toBe(1);
    expect((await mustRaw(ID_1))['dialogue_json']).toBe(dialogue);
  });
});

describe('releaseLock', () => {
  it('clears busy_until so the next lock succeeds', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    await releaseLock(db, ID_1, 1);

    expect((await mustRaw(ID_1))['busy_until']).toBe(0);
    expect((await lockAndLoad(db, TOKEN_A, 1, T1 + 1, LOCK_MS)).ok).toBe(true);
  });

  it('changes nothing else', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);
    const before = await mustRaw(ID_1);

    await releaseLock(db, ID_1, 1);

    expect(await mustRaw(ID_1)).toEqual({ ...before, busy_until: 0 });
  });

  it('does nothing when the version has moved on', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);
    await saveCas(db, ID_1, 1, save(), T1);
    const second = await lockedRow(TOKEN_A, 2, T2);
    expect(second.busy_until).toBe(T2 + LOCK_MS);

    // A handler that failed on version 1 must not free the lock a newer request holds.
    await releaseLock(db, ID_1, 1);

    expect((await mustRaw(ID_1))['busy_until']).toBe(T2 + LOCK_MS);
  });

  it('is harmless for an unknown id and when no lock is held', async () => {
    await insertCall(db, make(), T0);

    await expect(releaseLock(db, 'no-such-call-id-0000000', 1)).resolves.toBeUndefined();
    await expect(releaseLock(db, ID_1, 1)).resolves.toBeUndefined();

    expect((await mustRaw(ID_1))['busy_until']).toBe(0);
    expect(await callCount()).toBe(1);
  });
});

describe('deleteCall', () => {
  it('removes the row and reports true', async () => {
    await insertCall(db, make(), T0);

    expect(await deleteCall(db, ID_1)).toBe(true);

    expect(await raw(ID_1)).toBeNull();
    expect(await callCount()).toBe(0);
  });

  it('reports false for an unknown id and changes nothing', async () => {
    await insertCall(db, make(), T0);

    expect(await deleteCall(db, 'no-such-call-id-0000000')).toBe(false);

    expect(await callCount()).toBe(1);
  });

  it('reports false the second time', async () => {
    await insertCall(db, make(), T0);
    await deleteCall(db, ID_1);

    expect(await deleteCall(db, ID_1)).toBe(false);
  });

  it('removes only the named call', async () => {
    await insertCall(db, make({ id: ID_1, tokenHash: TOKEN_A }), T0);
    await insertCall(db, make({ id: ID_2, tokenHash: TOKEN_B }), T0);

    await deleteCall(db, ID_1);

    expect(await raw(ID_1)).toBeNull();
    expect(await raw(ID_2)).not.toBeNull();
  });

  it('ends a live call: the token no longer locks (US-24.1)', async () => {
    await insertCall(db, make(), T0);

    await deleteCall(db, ID_1);

    expect(await lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS)).toEqual({
      ok: false,
      error: 'unauthorized',
    });
  });
});

describe('deviceFlaggedScam', () => {
  it('is false when there are no rows', async () => {
    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });

  it('is false for a row with this device hash and no kind yet', async () => {
    await insertCall(db, make(), T0);

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });

  it('is true while a SCAM row with that hash exists', async () => {
    await insertCall(db, make(), T0);
    await setColumns(ID_1, "kind = 'SCAM'");

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(true);
  });

  it('is false for REAL, SALES and UNCLASSIFIED rows', async () => {
    const kinds = ['REAL', 'SALES', 'UNCLASSIFIED'] as const;
    for (const [i, kind] of kinds.entries()) {
      await insertCall(db, make({ id: `call-kind-${i}`, tokenHash: bytes(0x40 + i) }), T0);
      await setColumns(`call-kind-${i}`, 'kind = ?', kind);
    }

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });

  it('is false for a different device hash', async () => {
    await insertCall(db, make(), T0);
    await setColumns(ID_1, "kind = 'SCAM'");

    expect(await deviceFlaggedScam(db, DEVICE_B)).toBe(false);
  });

  it('does not match a SCAM row that has no device hash', async () => {
    await insertCall(db, make({ deviceHash: null }), T0);
    await setColumns(ID_1, "kind = 'SCAM'");

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });

  it('does not match on the number hash column', async () => {
    await insertCall(db, make({ deviceHash: DEVICE_B }), T0);
    await setColumns(ID_1, "kind = 'SCAM'");
    await setColumns(ID_1, 'phone_hash = ?', PHONE_A.slice().buffer);

    expect(await deviceFlaggedScam(db, PHONE_A)).toBe(false);
  });

  it('turns false after the only SCAM row is deleted', async () => {
    await insertCall(db, make(), T0);
    await setColumns(ID_1, "kind = 'SCAM'");
    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(true);

    await deleteCall(db, ID_1);

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });

  it('stays true while another SCAM row from the same device remains', async () => {
    await insertCall(db, make({ id: ID_1, tokenHash: TOKEN_A }), T0);
    await insertCall(db, make({ id: ID_2, tokenHash: TOKEN_B }), T1);
    await setColumns(ID_1, "kind = 'SCAM'");
    await setColumns(ID_2, "kind = 'SCAM'");

    await deleteCall(db, ID_1);
    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(true);

    await deleteCall(db, ID_2);
    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });

  it('stays false when deleting a non-SCAM row from the device', async () => {
    await insertCall(db, make({ id: ID_1, tokenHash: TOKEN_A }), T0);
    await setColumns(ID_1, "kind = 'REAL'");

    await deleteCall(db, ID_1);

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });

  it('follows the kind column on every read and keeps no flag of its own', async () => {
    await insertCall(db, make(), T0);
    await setColumns(ID_1, "kind = 'SCAM'");
    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(true);

    await setColumns(ID_1, "kind = 'REAL'");

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });
});

describe('setPendingCmd', () => {
  it('stores the command on a live call and reports true', async () => {
    await insertCall(db, make(), T0);

    expect(await setPendingCmd(db, ID_1, 'haunt')).toBe(true);

    expect((await mustRaw(ID_1))['pending_cmd']).toBe('haunt');
  });

  it('accepts stop as well as haunt', async () => {
    await insertCall(db, make(), T0);

    expect(await setPendingCmd(db, ID_1, 'stop')).toBe(true);

    expect((await mustRaw(ID_1))['pending_cmd']).toBe('stop');
  });

  it('is compare-and-set: a second call loses and keeps the first command', async () => {
    await insertCall(db, make(), T0);

    const first = await setPendingCmd(db, ID_1, 'haunt');
    const second = await setPendingCmd(db, ID_1, 'stop');

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect((await mustRaw(ID_1))['pending_cmd']).toBe('haunt');
  });

  it('gives exactly one winner when two taps race', async () => {
    await insertCall(db, make(), T0);

    const results = await Promise.all([
      setPendingCmd(db, ID_1, 'haunt'),
      setPendingCmd(db, ID_1, 'haunt'),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await mustRaw(ID_1))['pending_cmd']).toBe('haunt');
  });

  it('can be set again after the save cleared it', async () => {
    await insertCall(db, make(), T0);
    await setPendingCmd(db, ID_1, 'haunt');
    await saveCas(db, ID_1, 1, save({ pendingCmd: null }), T1);

    expect(await setPendingCmd(db, ID_1, 'stop')).toBe(true);
    expect((await mustRaw(ID_1))['pending_cmd']).toBe('stop');
  });

  it('does not bump the version, so the caller seq stays valid', async () => {
    await insertCall(db, make(), T0);

    await setPendingCmd(db, ID_1, 'haunt');

    expect((await mustRaw(ID_1))['version']).toBe(1);
    expect((await lockAndLoad(db, TOKEN_A, 1, T1, LOCK_MS)).ok).toBe(true);
  });

  it('does not touch last_activity_at or the lock', async () => {
    await insertCall(db, make(), T0);
    await lockedRow(TOKEN_A, 1, T1);

    await setPendingCmd(db, ID_1, 'haunt');

    const row = await mustRaw(ID_1);
    expect(row['last_activity_at']).toBe(T1);
    expect(row['busy_until']).toBe(T1 + LOCK_MS);
  });

  it('is visible on the row the next lock returns', async () => {
    await insertCall(db, make(), T0);
    await setPendingCmd(db, ID_1, 'stop');

    const row = await lockedRow(TOKEN_A, 1, T1);

    expect(row.pending_cmd).toBe('stop');
  });

  it('reports false for a call that is classifying or done', async () => {
    await insertCall(db, make({ id: ID_1, tokenHash: TOKEN_A }), T0);
    await insertCall(db, make({ id: ID_2, tokenHash: TOKEN_B }), T0);
    await setColumns(ID_1, "status = 'classifying'");
    await setColumns(ID_2, "status = 'done'");

    expect(await setPendingCmd(db, ID_1, 'haunt')).toBe(false);
    expect(await setPendingCmd(db, ID_2, 'haunt')).toBe(false);

    expect((await mustRaw(ID_1))['pending_cmd']).toBeNull();
    expect((await mustRaw(ID_2))['pending_cmd']).toBeNull();
  });

  it('reports false for an unknown id and creates no row', async () => {
    expect(await setPendingCmd(db, 'no-such-call-id-0000000', 'haunt')).toBe(false);
    expect(await callCount()).toBe(0);
  });

  it('touches only the call it names', async () => {
    await insertCall(db, make({ id: ID_1, tokenHash: TOKEN_A }), T0);
    await insertCall(db, make({ id: ID_2, tokenHash: TOKEN_B }), T0);

    await setPendingCmd(db, ID_1, 'haunt');

    expect((await mustRaw(ID_2))['pending_cmd']).toBeNull();
  });
});

describe('selectStaleLive', () => {
  // `cut` is the first instant that is NOT stale: a row is stale when it is older.
  const CUT = T0 + 120_000;

  async function live(id: string, tokenFill: number, lastActivity: number): Promise<void> {
    await insertCall(db, make({ id, tokenHash: bytes(tokenFill) }), T0);
    await setColumns(id, 'last_activity_at = ?', lastActivity);
  }

  it('returns an empty list when there are no rows', async () => {
    expect(await selectStaleLive(db, CUT, 20)).toEqual([]);
  });

  it('returns a live call idle for longer than the cut', async () => {
    await live(ID_1, 0x31, CUT - 1);

    expect(await selectStaleLive(db, CUT, 20)).toEqual([ID_1]);
  });

  it('leaves a live call that is still recent', async () => {
    await live(ID_1, 0x31, CUT + 1);

    expect(await selectStaleLive(db, CUT, 20)).toEqual([]);
  });

  it('keeps a row exactly at the cut', async () => {
    await live(ID_1, 0x31, CUT);

    expect(await selectStaleLive(db, CUT, 20)).toEqual([]);
  });

  it('reads the cut it was given, not a fixed age', async () => {
    await live(ID_1, 0x31, T0 + 10_000);

    expect(await selectStaleLive(db, T0 + 10_000, 20)).toEqual([]);
    expect(await selectStaleLive(db, T0 + 10_001, 20)).toEqual([ID_1]);
  });

  it('returns the oldest first', async () => {
    await live(ID_2, 0x32, T0 + 2_000);
    await live(ID_3, 0x33, T0 + 3_000);
    await live(ID_1, 0x31, T0 + 1_000);

    expect(await selectStaleLive(db, CUT, 20)).toEqual([ID_1, ID_2, ID_3]);
  });

  it('stops at the batch limit and keeps the oldest rows', async () => {
    await live(ID_1, 0x31, T0 + 1_000);
    await live(ID_2, 0x32, T0 + 2_000);
    await live(ID_3, 0x33, T0 + 3_000);
    await live(ID_4, 0x34, T0 + 4_000);

    expect(await selectStaleLive(db, CUT, 2)).toEqual([ID_1, ID_2]);
    expect(await selectStaleLive(db, CUT, 1)).toEqual([ID_1]);
  });

  it('returns every stale row when the limit is larger', async () => {
    await live(ID_1, 0x31, T0 + 1_000);
    await live(ID_2, 0x32, T0 + 2_000);

    expect(await selectStaleLive(db, CUT, 20)).toHaveLength(2);
  });

  it('skips calls that are classifying or done, however old', async () => {
    await live(ID_1, 0x31, T0 + 1_000);
    await live(ID_2, 0x32, T0 + 1_000);
    await live(ID_3, 0x33, T0 + 1_000);
    await setColumns(ID_2, "status = 'classifying'");
    await setColumns(ID_3, "status = 'done'");

    expect(await selectStaleLive(db, CUT, 20)).toEqual([ID_1]);
  });

  it('does not change any row', async () => {
    await live(ID_1, 0x31, T0 + 1_000);
    const before = await mustRaw(ID_1);

    await selectStaleLive(db, CUT, 20);

    expect(await mustRaw(ID_1)).toEqual(before);
  });

  it('stops listing a call once a save moved last_activity_at past the cut', async () => {
    await live(ID_1, 0x31, T0 + 1_000);
    expect(await selectStaleLive(db, CUT, 20)).toEqual([ID_1]);

    await saveCas(db, ID_1, 1, save(), CUT + 5_000);

    expect(await selectStaleLive(db, CUT, 20)).toEqual([]);
  });

  it('stops listing a call once it was finished, so a second sweep finds nothing', async () => {
    await live(ID_1, 0x31, T0 + 1_000);

    await saveCas(
      db,
      ID_1,
      1,
      save({ status: 'done', tokenHash: null, endedAt: CUT, endReason: 'hangup' }),
      T0 + 1_000,
    );

    expect(await selectStaleLive(db, CUT, 20)).toEqual([]);
  });
});

describe('selectStaleClassifying', () => {
  const CUT = T0 + 300_000;

  async function classifying(id: string, tokenFill: number, endedAt: number): Promise<void> {
    await insertCall(db, make({ id, tokenHash: bytes(tokenFill) }), T0);
    await setColumns(id, "status = 'classifying', ended_at = ?", endedAt);
  }

  it('returns an empty list when there are no rows', async () => {
    expect(await selectStaleClassifying(db, CUT, 20)).toEqual([]);
  });

  it('returns a classifying call that ended before the cut', async () => {
    await classifying(ID_1, 0x31, CUT - 1);

    expect(await selectStaleClassifying(db, CUT, 20)).toEqual([ID_1]);
  });

  it('leaves a classifying call that ended after the cut', async () => {
    await classifying(ID_1, 0x31, CUT + 1);

    expect(await selectStaleClassifying(db, CUT, 20)).toEqual([]);
  });

  it('keeps a row that ended exactly at the cut', async () => {
    await classifying(ID_1, 0x31, CUT);

    expect(await selectStaleClassifying(db, CUT, 20)).toEqual([]);
  });

  it('reads the cut it was given, not a fixed age', async () => {
    await classifying(ID_1, 0x31, T0 + 10_000);

    expect(await selectStaleClassifying(db, T0 + 10_000, 20)).toEqual([]);
    expect(await selectStaleClassifying(db, T0 + 10_001, 20)).toEqual([ID_1]);
  });

  it('returns the oldest ended first', async () => {
    await classifying(ID_2, 0x32, T0 + 2_000);
    await classifying(ID_3, 0x33, T0 + 3_000);
    await classifying(ID_1, 0x31, T0 + 1_000);

    expect(await selectStaleClassifying(db, CUT, 20)).toEqual([ID_1, ID_2, ID_3]);
  });

  it('stops at the batch limit and keeps the oldest rows', async () => {
    await classifying(ID_1, 0x31, T0 + 1_000);
    await classifying(ID_2, 0x32, T0 + 2_000);
    await classifying(ID_3, 0x33, T0 + 3_000);
    await classifying(ID_4, 0x34, T0 + 4_000);

    expect(await selectStaleClassifying(db, CUT, 3)).toEqual([ID_1, ID_2, ID_3]);
    expect(await selectStaleClassifying(db, CUT, 1)).toEqual([ID_1]);
  });

  it('skips live and done calls, however old', async () => {
    await classifying(ID_1, 0x31, T0 + 1_000);
    await insertCall(db, make({ id: ID_2, tokenHash: bytes(0x32) }), T0);
    await setColumns(ID_2, 'last_activity_at = ?, ended_at = ?', T0 + 1_000, T0 + 1_000);
    await insertCall(db, make({ id: ID_3, tokenHash: bytes(0x33) }), T0);
    await setColumns(ID_3, "status = 'done', ended_at = ?", T0 + 1_000);

    expect(await selectStaleClassifying(db, CUT, 20)).toEqual([ID_1]);
  });

  it('is not confused by last_activity_at: only ended_at counts', async () => {
    await classifying(ID_1, 0x31, CUT + 1_000);
    await setColumns(ID_1, 'last_activity_at = ?', T0);

    expect(await selectStaleClassifying(db, CUT, 20)).toEqual([]);
  });

  it('does not change any row', async () => {
    await classifying(ID_1, 0x31, T0 + 1_000);
    const before = await mustRaw(ID_1);

    await selectStaleClassifying(db, CUT, 20);

    expect(await mustRaw(ID_1)).toEqual(before);
  });

  it('is kept apart from selectStaleLive: a row is in at most one list', async () => {
    await classifying(ID_1, 0x31, T0 + 1_000);
    await insertCall(db, make({ id: ID_2, tokenHash: bytes(0x32) }), T0);
    await setColumns(ID_2, 'last_activity_at = ?', T0 + 1_000);

    expect(await selectStaleLive(db, CUT, 20)).toEqual([ID_2]);
    expect(await selectStaleClassifying(db, CUT, 20)).toEqual([ID_1]);
  });
});
