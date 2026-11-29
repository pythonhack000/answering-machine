// @project worker
// W64 (US-22, US-28.1, US-28.5, worker-api design 4.2, 5.1). Red until W65 adds
// `src/worker/db/calls-query.ts`.
//
// Pins the shape of `db/calls-query.ts` (W65): the read side of the `calls` table, for the
// deck. The writes, the lock and the compare-and-set are in `db/calls.ts` (W62, W63).
// Every function takes the clock as an argument, so the module never reads `Date.now()`.
// It never computes a hash and never takes one: all lookups are by columns it reads itself.
//
//   export const LIVE_MAX = 20;               // US-28.5
//   export const DEFAULT_LIST_LIMIT = 30;     // US-22.1
//   export const MAX_LIST_LIMIT = 100;        // US-22.1
//
//   // A message row as the deck's mapper (`db/tracks.ts`, W67) needs it. It is `CallRow`
//   // without the three hash columns, plus three derived fields. A hash never leaves this
//   // module (US-22.8), so W67 cannot leak one by mistake.
//   type TrackRow = Omit<CallRow, 'token_hash' | 'device_hash' | 'phone_hash'> & {
//     readonly caller_name: string | null;      // callers.name through caller_id, owner text
//     readonly repeat_count: number;            // see below
//     readonly ghost_ids: readonly string[];    // see below
//   };
//   interface TrackPage { readonly rows: readonly TrackRow[]; readonly nextCursor: string | null }
//
//   listTracks(db, query: ListTracksQuery, nowMs): Promise<Result<TrackPage, 'bad_request'>>
//   getTrack(db, id, nowMs?): Promise<TrackRow | null>     // null for an unknown or odd id
//   liveCalls(db): Promise<TrackRow[]>
//
// listTracks:
//   - Order: `created_at` descending, then `id` descending (the same order the cursor
//     encodes, `db/cursor.ts`). `nextCursor` is `encodeCursor(last.created_at, last.id)`
//     when more rows follow, and null when the page holds the last row.
//   - Filters, all optional and combined with AND: `kind`, `read` (true or false), `status`.
//     A live call has no kind yet, so a `kind` filter leaves it out.
//   - `held`: a row is held when `notify_after` is not null and is greater than `nowMs`.
//     Held rows are left out unless `query.held === true`. A row with `notify_after`
//     equal to `nowMs` is not held.
//   - `limit`: default 30, and a larger value is cut to 100. The route rejects more than
//     100 with 400 (W111), so the cap here is the second line of defence.
//   - A cursor that fails `decodeCursor` gives `{ ok: false, error: 'bad_request' }`.
//
// Derived fields, the same for listTracks, getTrack and liveCalls, and never changed by
// the filters, the held rule or the page size:
//   - `repeat_count`: the number of rows (any status, any kind, held or not) that share
//     this row's `caller_id` or this row's `device_hash`, this row included. A null value
//     never matches another null. A row with neither has a count of 1.
//   - `ghost_ids`: the ids of earlier rows with the same non-null `device_hash`, newest
//     first, at most 5. "Earlier" means before this row in the list order above. The
//     caller link does not make a ghost: only the device does. A null hash gives [].
//
// getTrack returns the same shape for one id, held rows included (the deck opens a held
// track by id), and null when no row has the id.
//
// liveCalls returns rows with status 'live', newest first, at most `LIVE_MAX`.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ListTracksQuery } from '../../src/shared/api';
import { insertCall } from '../../src/worker/db/calls';
import { createCaller } from '../../src/worker/db/callers';
import { decodeCursor, encodeCursor } from '../../src/worker/db/cursor';
import {
  DEFAULT_LIST_LIMIT,
  LIVE_MAX,
  MAX_LIST_LIMIT,
  getTrack,
  listTracks,
  liveCalls,
} from '../../src/worker/db/calls-query';
import type { TrackPage, TrackRow } from '../../src/worker/db/calls-query';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('db-calls-query.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants. Rows are created at T0 + a few seconds, and "now" is well after.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const NOW = T0 + 1_000_000;

// Invented byte values. They are not real hashes.
function bytes(fill: number, length = 32): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

const DEVICE_X = bytes(0xa1);
const DEVICE_Y = bytes(0xb2);
const PHONE_P = bytes(0xc3);

// Cursor ids are 22 characters from [A-Za-z0-9_-]. Invented fixed ones, ordered by n.
function idOf(n: number): string {
  return `trk-${String(n).padStart(18, '0')}`;
}

// A unique 32-byte token hash per n (the column is UNIQUE).
function tokenOf(n: number): Uint8Array {
  const t = new Uint8Array(32).fill(0x55);
  t[0] = n & 0xff;
  t[1] = (n >> 8) & 0xff;
  return t;
}

interface Spec {
  readonly n: number;
  readonly at: number;
  readonly device?: Uint8Array | null;
  readonly kind?: 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED';
  readonly read?: boolean;
  readonly status?: 'live' | 'classifying' | 'done';
  readonly notifyAfter?: number;
  readonly callerId?: string;
  readonly phone?: Uint8Array;
}

async function setColumns(id: string, sql: string, ...values: unknown[]): Promise<void> {
  await db
    .prepare(`UPDATE calls SET ${sql} WHERE id = ?`)
    .bind(...values, id)
    .run();
}

// Inserts through the real writer, then sets the columns that have no writer in this task.
async function add(spec: Spec): Promise<string> {
  const id = idOf(spec.n);
  await insertCall(
    db,
    {
      id,
      tokenHash: tokenOf(spec.n),
      page: 'default',
      callerLang: 'en',
      stateJson: '{}',
      ctxJson: '{}',
      metaJson: '{}',
      dialogueJson: '[]',
      deviceHash: spec.device ?? null,
    },
    spec.at,
  );
  if (spec.kind !== undefined) await setColumns(id, 'kind = ?', spec.kind);
  if (spec.read !== undefined) await setColumns(id, 'read = ?', spec.read ? 1 : 0);
  if (spec.status !== undefined) await setColumns(id, 'status = ?', spec.status);
  if (spec.notifyAfter !== undefined) await setColumns(id, 'notify_after = ?', spec.notifyAfter);
  if (spec.callerId !== undefined) await setColumns(id, 'caller_id = ?', spec.callerId);
  if (spec.phone !== undefined) await setColumns(id, 'phone_hash = ?', spec.phone.slice().buffer);
  return id;
}

// Rows 1..count, one second apart, oldest first by n.
async function addMany(count: number, extra: Partial<Spec> = {}): Promise<string[]> {
  const out: string[] = [];
  for (let n = 1; n <= count; n += 1) {
    out.push(await add({ n, at: T0 + n * 1_000, ...extra }));
  }
  return out;
}

async function page(query: ListTracksQuery = {}, nowMs = NOW): Promise<TrackPage> {
  const r = await listTracks(db, query, nowMs);
  if (!r.ok) throw new Error(`db-calls-query.test: listTracks failed with ${r.error}`);
  return r.value;
}

function ids(rows: readonly TrackRow[]): string[] {
  return rows.map((r) => r.id);
}

function must(rows: readonly TrackRow[], id: string): TrackRow {
  const row = rows.find((r) => r.id === id);
  if (row === undefined) throw new Error(`db-calls-query.test: no row ${id} in the result`);
  return row;
}

async function mustTrack(id: string): Promise<TrackRow> {
  const row = await getTrack(db, id, NOW);
  if (row === null) throw new Error(`db-calls-query.test: getTrack found no row ${id}`);
  return row;
}

// Every key of every nested object, so a hash column hiding anywhere is found.
function allKeys(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const v of value) allKeys(v, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      allKeys(v, out);
    }
  }
  return out;
}

// A BLOB would come back as an ArrayBuffer or a typed array.
function hasBinary(value: unknown): boolean {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return true;
  if (Array.isArray(value)) return value.some(hasBinary);
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).some(hasBinary);
  }
  return false;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
});

describe('constants', () => {
  it('uses the limits of US-22.1 and US-28.5', () => {
    expect(DEFAULT_LIST_LIMIT).toBe(30);
    expect(MAX_LIST_LIMIT).toBe(100);
    expect(LIVE_MAX).toBe(20);
  });
});

describe('listTracks: order', () => {
  it('returns an empty page and no cursor when there are no rows', async () => {
    expect(await page()).toEqual({ rows: [], nextCursor: null });
  });

  it('lists the newest first', async () => {
    await add({ n: 1, at: T0 + 1_000 });
    await add({ n: 2, at: T0 + 3_000 });
    await add({ n: 3, at: T0 + 2_000 });

    const { rows } = await page();

    expect(ids(rows)).toEqual([idOf(2), idOf(3), idOf(1)]);
  });

  it('breaks a tie on created_at by id, descending', async () => {
    await add({ n: 2, at: T0 + 5_000 });
    await add({ n: 1, at: T0 + 5_000 });
    await add({ n: 3, at: T0 + 5_000 });

    const { rows } = await page();

    expect(ids(rows)).toEqual([idOf(3), idOf(2), idOf(1)]);
  });

  it('returns the row columns the mapper needs, and the owner-given caller name', async () => {
    const caller = await createCaller(
      db,
      {
        id: 'caller-aaaaaaaaaaaaaa1',
        name: 'Aziz',
        deviceHash: null,
        phoneHash: null,
        rule: 'answer',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
      },
      T0,
    );
    await add({ n: 1, at: T0 + 1_000, callerId: caller.id });
    await add({ n: 2, at: T0 + 2_000 });

    const { rows } = await page();

    const named = must(rows, idOf(1));
    expect(named.caller_id).toBe(caller.id);
    expect(named.caller_name).toBe('Aziz');
    expect(must(rows, idOf(2)).caller_name).toBeNull();
    for (const key of [
      'id',
      'created_at',
      'status',
      'source',
      'page',
      'read',
      'kind',
      'notify_after',
      'state_json',
      'dialogue_json',
      'flags_json',
      'brief_json',
      'haunt_started_at',
      'pending_cmd',
      'repeat_count',
      'ghost_ids',
    ]) {
      expect(Object.keys(named)).toContain(key);
    }
  });

  it('changes no row', async () => {
    await addMany(3);
    const before = await db.prepare('SELECT * FROM calls ORDER BY id').all();

    await page();
    await liveCalls(db);
    await getTrack(db, idOf(1), NOW);

    const after = await db.prepare('SELECT * FROM calls ORDER BY id').all();
    expect(after.results).toEqual(before.results);
  });
});

describe('listTracks: filters', () => {
  it('filters by kind', async () => {
    await add({ n: 1, at: T0 + 1_000, kind: 'REAL' });
    await add({ n: 2, at: T0 + 2_000, kind: 'SCAM' });
    await add({ n: 3, at: T0 + 3_000, kind: 'SALES' });
    await add({ n: 4, at: T0 + 4_000, kind: 'UNCLASSIFIED' });
    await add({ n: 5, at: T0 + 5_000, kind: 'SCAM' });

    expect(ids((await page({ kind: 'SCAM' })).rows)).toEqual([idOf(5), idOf(2)]);
    expect(ids((await page({ kind: 'REAL' })).rows)).toEqual([idOf(1)]);
    expect(ids((await page({ kind: 'SALES' })).rows)).toEqual([idOf(3)]);
    expect(ids((await page({ kind: 'UNCLASSIFIED' })).rows)).toEqual([idOf(4)]);
  });

  it('leaves out a call with no kind yet when a kind is asked for', async () => {
    await add({ n: 1, at: T0 + 1_000 });
    await add({ n: 2, at: T0 + 2_000, kind: 'REAL' });

    expect(ids((await page({ kind: 'REAL' })).rows)).toEqual([idOf(2)]);
  });

  it('filters by read in both directions', async () => {
    await add({ n: 1, at: T0 + 1_000, read: true });
    await add({ n: 2, at: T0 + 2_000, read: false });
    await add({ n: 3, at: T0 + 3_000, read: true });

    expect(ids((await page({ read: true })).rows)).toEqual([idOf(3), idOf(1)]);
    expect(ids((await page({ read: false })).rows)).toEqual([idOf(2)]);
  });

  it('filters by status', async () => {
    await add({ n: 1, at: T0 + 1_000, status: 'live' });
    await add({ n: 2, at: T0 + 2_000, status: 'classifying' });
    await add({ n: 3, at: T0 + 3_000, status: 'done' });
    await add({ n: 4, at: T0 + 4_000, status: 'done' });

    expect(ids((await page({ status: 'live' })).rows)).toEqual([idOf(1)]);
    expect(ids((await page({ status: 'classifying' })).rows)).toEqual([idOf(2)]);
    expect(ids((await page({ status: 'done' })).rows)).toEqual([idOf(4), idOf(3)]);
  });

  it('combines filters with AND', async () => {
    await add({ n: 1, at: T0 + 1_000, kind: 'SCAM', read: false, status: 'done' });
    await add({ n: 2, at: T0 + 2_000, kind: 'SCAM', read: true, status: 'done' });
    await add({ n: 3, at: T0 + 3_000, kind: 'REAL', read: false, status: 'done' });
    await add({ n: 4, at: T0 + 4_000, kind: 'SCAM', read: false, status: 'classifying' });

    const { rows } = await page({ kind: 'SCAM', read: false, status: 'done' });

    expect(ids(rows)).toEqual([idOf(1)]);
  });

  it('returns every row when no filter is given', async () => {
    await add({ n: 1, at: T0 + 1_000, kind: 'SCAM' });
    await add({ n: 2, at: T0 + 2_000 });
    await add({ n: 3, at: T0 + 3_000, read: true, status: 'done' });

    expect((await page()).rows).toHaveLength(3);
  });
});

describe('listTracks: held rows', () => {
  it('leaves out a row whose notify_after is in the future', async () => {
    await add({ n: 1, at: T0 + 1_000 });
    await add({ n: 2, at: T0 + 2_000, notifyAfter: NOW + 1 });

    expect(ids((await page()).rows)).toEqual([idOf(1)]);
  });

  it('includes held rows only with held: true', async () => {
    await add({ n: 1, at: T0 + 1_000 });
    await add({ n: 2, at: T0 + 2_000, notifyAfter: NOW + 60_000 });

    expect(ids((await page({ held: true })).rows)).toEqual([idOf(2), idOf(1)]);
    expect(ids((await page({ held: false })).rows)).toEqual([idOf(1)]);
  });

  it('shows a row once the snooze has ended, at the instant and after', async () => {
    await add({ n: 1, at: T0 + 1_000, notifyAfter: NOW });
    await add({ n: 2, at: T0 + 2_000, notifyAfter: NOW - 1 });
    await add({ n: 3, at: T0 + 3_000, notifyAfter: NOW + 1 });

    expect(ids((await page()).rows)).toEqual([idOf(2), idOf(1)]);
  });

  it('reads the clock it was given, not a fixed time', async () => {
    await add({ n: 1, at: T0 + 1_000, notifyAfter: NOW + 5_000 });

    expect((await page({}, NOW)).rows).toHaveLength(0);
    expect((await page({}, NOW + 5_000)).rows).toHaveLength(1);
  });

  it('keeps a held row out of the filters too, and in with held: true', async () => {
    await add({ n: 1, at: T0 + 1_000, kind: 'REAL', notifyAfter: NOW + 1 });

    expect((await page({ kind: 'REAL' })).rows).toHaveLength(0);
    expect((await page({ kind: 'REAL', held: true })).rows).toHaveLength(1);
  });

  it('treats a notify_after of the far future (until cleared) as held', async () => {
    await add({ n: 1, at: T0 + 1_000, notifyAfter: Number.MAX_SAFE_INTEGER });

    expect((await page()).rows).toHaveLength(0);
    expect((await page({ held: true })).rows).toHaveLength(1);
  });
});

describe('listTracks: limit', () => {
  it('returns 30 rows by default and a cursor for the rest', async () => {
    await addMany(35);

    const first = await page();

    expect(first.rows).toHaveLength(DEFAULT_LIST_LIMIT);
    expect(first.nextCursor).not.toBeNull();
  });

  it('returns the number of rows asked for', async () => {
    await addMany(5);

    const first = await page({ limit: 2 });

    expect(first.rows).toHaveLength(2);
    expect(ids(first.rows)).toEqual([idOf(5), idOf(4)]);
  });

  it('cuts a larger limit to 100', async () => {
    await addMany(105);

    const first = await page({ limit: 500 });

    expect(first.rows).toHaveLength(MAX_LIST_LIMIT);
    expect(first.nextCursor).not.toBeNull();
  });

  it('accepts exactly 100', async () => {
    await addMany(100);

    const first = await page({ limit: 100 });

    expect(first.rows).toHaveLength(100);
    expect(first.nextCursor).toBeNull();
  });

  it('gives no cursor when the rows fit in one page', async () => {
    await addMany(3);

    expect((await page({ limit: 10 })).nextCursor).toBeNull();
  });

  it('gives no cursor when exactly a page of rows remains', async () => {
    await addMany(4);

    const first = await page({ limit: 4 });

    expect(first.rows).toHaveLength(4);
    expect(first.nextCursor).toBeNull();
  });
});

describe('listTracks: cursor', () => {
  it('encodes the last row of the page', async () => {
    await addMany(5);

    const first = await page({ limit: 2 });

    const last = first.rows.at(-1);
    expect(last).toBeDefined();
    if (last === undefined || first.nextCursor === null) throw new Error('expected a cursor');
    expect(first.nextCursor).toBe(encodeCursor(last.created_at, last.id));
    expect(decodeCursor(first.nextCursor).ok).toBe(true);
  });

  it('pages with no repeat and no gap, including rows that share a created_at', async () => {
    // Three rows share one instant, so the page boundary falls inside a tie.
    await add({ n: 1, at: T0 + 1_000 });
    await add({ n: 2, at: T0 + 2_000 });
    await add({ n: 3, at: T0 + 2_000 });
    await add({ n: 4, at: T0 + 2_000 });
    await add({ n: 5, at: T0 + 3_000 });
    await add({ n: 6, at: T0 + 4_000 });
    await add({ n: 7, at: T0 + 4_000 });
    const everything = ids((await page({ limit: 100 })).rows);
    expect(everything).toHaveLength(7);

    for (const size of [1, 2, 3, 4]) {
      const seen: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 20; i += 1) {
        const query: ListTracksQuery = cursor === undefined ? { limit: size } : { limit: size, cursor };
        const p = await page(query);
        expect(p.rows.length).toBeLessThanOrEqual(size);
        seen.push(...ids(p.rows));
        if (p.nextCursor === null) break;
        cursor = p.nextCursor;
      }
      expect(seen).toEqual(everything);
      expect(new Set(seen).size).toBe(seen.length);
    }
  });

  it('keeps the filters on every page', async () => {
    for (let n = 1; n <= 6; n += 1) {
      await add({ n, at: T0 + n * 1_000, kind: n % 2 === 0 ? 'SCAM' : 'REAL' });
    }

    const first = await page({ kind: 'SCAM', limit: 2 });
    expect(ids(first.rows)).toEqual([idOf(6), idOf(4)]);
    expect(first.nextCursor).not.toBeNull();
    if (first.nextCursor === null) return;

    const second = await page({ kind: 'SCAM', limit: 2, cursor: first.nextCursor });
    expect(ids(second.rows)).toEqual([idOf(2)]);
    expect(second.nextCursor).toBeNull();
  });

  it('starts after a cursor that points at a row which was deleted since', async () => {
    await addMany(5);
    const first = await page({ limit: 2 });
    if (first.nextCursor === null) throw new Error('expected a cursor');
    const last = first.rows.at(-1);
    if (last === undefined) throw new Error('expected rows');
    await db.prepare('DELETE FROM calls WHERE id = ?').bind(last.id).run();

    const second = await page({ limit: 10, cursor: first.nextCursor });

    expect(ids(second.rows)).toEqual([idOf(3), idOf(2), idOf(1)]);
  });

  it('answers bad_request for a cursor that does not decode', async () => {
    await addMany(2);

    for (const cursor of ['', 'not a cursor', '!!!!', 'MTox', encodeCursor(1, 'short').slice(0, 5)]) {
      expect(await listTracks(db, { cursor }, NOW)).toEqual({ ok: false, error: 'bad_request' });
    }
  });
});

describe('repeat_count', () => {
  it('is 1 for a row with no device and no caller', async () => {
    await add({ n: 1, at: T0 + 1_000 });

    expect((await mustTrack(idOf(1))).repeat_count).toBe(1);
  });

  it('counts every row of the same device, this one included', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_X });
    await add({ n: 4, at: T0 + 4_000, device: DEVICE_Y });

    const { rows } = await page({ limit: 100 });

    expect(must(rows, idOf(1)).repeat_count).toBe(3);
    expect(must(rows, idOf(2)).repeat_count).toBe(3);
    expect(must(rows, idOf(3)).repeat_count).toBe(3);
    expect(must(rows, idOf(4)).repeat_count).toBe(1);
  });

  it('joins the caller and the device: either one is a match', async () => {
    // The foreign key needs a real caller row.
    const caller = await createCaller(
      db,
      {
        id: 'caller-aaaaaaaaaaaaaa1',
        name: 'Aziz',
        deviceHash: null,
        phoneHash: null,
        rule: 'answer',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
      },
      T0,
    );
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, callerId: caller.id });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_Y, callerId: caller.id });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_X });
    await add({ n: 4, at: T0 + 4_000, device: DEVICE_Y });

    const { rows } = await page({ limit: 100 });

    // 1 matches 2 (caller) and 3 (device). 2 matches 1 (caller) and 4 (device).
    expect(must(rows, idOf(1)).repeat_count).toBe(3);
    expect(must(rows, idOf(2)).repeat_count).toBe(3);
    // 3 matches 1 (device). 4 matches 2 (device). Neither has a caller.
    expect(must(rows, idOf(3)).repeat_count).toBe(2);
    expect(must(rows, idOf(4)).repeat_count).toBe(2);
  });

  it('does not match a null device hash with another null', async () => {
    await add({ n: 1, at: T0 + 1_000 });
    await add({ n: 2, at: T0 + 2_000 });
    await add({ n: 3, at: T0 + 3_000 });

    const { rows } = await page({ limit: 100 });

    for (const row of rows) expect(row.repeat_count).toBe(1);
  });

  it('does not use the number hash', async () => {
    await add({ n: 1, at: T0 + 1_000, phone: PHONE_P });
    await add({ n: 2, at: T0 + 2_000, phone: PHONE_P });

    const { rows } = await page({ limit: 100 });

    expect(must(rows, idOf(1)).repeat_count).toBe(1);
    expect(must(rows, idOf(2)).repeat_count).toBe(1);
  });

  it('counts rows of any status, kind and held state', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, kind: 'SCAM', status: 'done' });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X, kind: 'REAL', status: 'done' });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_X, status: 'live' });
    await add({ n: 4, at: T0 + 4_000, device: DEVICE_X, status: 'done', notifyAfter: NOW + 1 });

    expect((await mustTrack(idOf(1))).repeat_count).toBe(4);
  });

  it('is not changed by the filters of the list', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, kind: 'SCAM' });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X, kind: 'REAL' });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_X, kind: 'REAL' });

    const { rows } = await page({ kind: 'SCAM' });

    expect(ids(rows)).toEqual([idOf(1)]);
    expect(must(rows, idOf(1)).repeat_count).toBe(3);
  });

  it('is not changed by the page size', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_X });

    const { rows } = await page({ limit: 1 });

    expect(ids(rows)).toEqual([idOf(3)]);
    expect(must(rows, idOf(3)).repeat_count).toBe(3);
  });
});

describe('ghost_ids', () => {
  it('is empty for a row that is alone on its device', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X });

    expect((await mustTrack(idOf(1))).ghost_ids).toEqual([]);
  });

  it('lists earlier rows of the same device, newest first, never itself', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_X });

    const { rows } = await page({ limit: 100 });

    expect(must(rows, idOf(3)).ghost_ids).toEqual([idOf(2), idOf(1)]);
    expect(must(rows, idOf(2)).ghost_ids).toEqual([idOf(1)]);
    expect(must(rows, idOf(1)).ghost_ids).toEqual([]);
  });

  it('holds at most 5 and keeps the newest of the earlier rows', async () => {
    await addMany(8, { device: DEVICE_X });

    const newest = await mustTrack(idOf(8));

    expect(newest.ghost_ids).toEqual([idOf(7), idOf(6), idOf(5), idOf(4), idOf(3)]);
    expect((await mustTrack(idOf(4))).ghost_ids).toEqual([idOf(3), idOf(2), idOf(1)]);
  });

  it('holds exactly 5 when exactly 5 earlier rows exist', async () => {
    await addMany(6, { device: DEVICE_X });

    expect((await mustTrack(idOf(6))).ghost_ids).toHaveLength(5);
  });

  it('uses only the same device', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_Y });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_Y });
    await add({ n: 4, at: T0 + 4_000, device: DEVICE_X });

    expect((await mustTrack(idOf(4))).ghost_ids).toEqual([idOf(2)]);
    expect((await mustTrack(idOf(3))).ghost_ids).toEqual([idOf(1)]);
  });

  it('is not made by a shared caller or number, only by the device', async () => {
    const caller = await createCaller(
      db,
      {
        id: 'caller-aaaaaaaaaaaaaa1',
        name: 'Aziz',
        deviceHash: null,
        phoneHash: null,
        rule: 'answer',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
      },
      T0,
    );
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, callerId: caller.id, phone: PHONE_P });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_Y, callerId: caller.id, phone: PHONE_P });

    expect((await mustTrack(idOf(2))).ghost_ids).toEqual([]);
  });

  it('is empty for a row with no device hash, even with other such rows', async () => {
    await add({ n: 1, at: T0 + 1_000 });
    await add({ n: 2, at: T0 + 2_000 });

    expect((await mustTrack(idOf(2))).ghost_ids).toEqual([]);
  });

  it('follows the list order for rows that share a created_at', async () => {
    await add({ n: 1, at: T0 + 5_000, device: DEVICE_X });
    await add({ n: 2, at: T0 + 5_000, device: DEVICE_X });

    // The list puts id 2 above id 1, so 1 is the earlier row.
    expect((await mustTrack(idOf(2))).ghost_ids).toEqual([idOf(1)]);
    expect((await mustTrack(idOf(1))).ghost_ids).toEqual([]);
  });

  it('includes held and unfinished earlier rows', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, notifyAfter: NOW + 1 });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X, status: 'classifying' });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_X });

    expect((await mustTrack(idOf(3))).ghost_ids).toEqual([idOf(2), idOf(1)]);
  });

  it('is not changed by the filters of the list', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, kind: 'REAL' });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X, kind: 'SCAM' });

    const { rows } = await page({ kind: 'SCAM' });

    expect(must(rows, idOf(2)).ghost_ids).toEqual([idOf(1)]);
  });
});

describe('getTrack', () => {
  it('returns the row with the derived fields', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X, kind: 'SCAM' });

    const row = await mustTrack(idOf(2));

    expect(row.id).toBe(idOf(2));
    expect(row.kind).toBe('SCAM');
    expect(row.repeat_count).toBe(2);
    expect(row.ghost_ids).toEqual([idOf(1)]);
    expect(row.caller_name).toBeNull();
  });

  it('returns a held row by id', async () => {
    await add({ n: 1, at: T0 + 1_000, notifyAfter: NOW + 60_000 });

    expect((await getTrack(db, idOf(1), NOW))?.id).toBe(idOf(1));
  });

  it('returns null for an unknown id and for odd strings', async () => {
    await add({ n: 1, at: T0 + 1_000 });

    expect(await getTrack(db, idOf(99), NOW)).toBeNull();
    expect(await getTrack(db, '', NOW)).toBeNull();
    expect(await getTrack(db, "x' OR '1'='1", NOW)).toBeNull();
  });

  it('matches the row that listTracks returns for the same id', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, kind: 'REAL', read: true });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X });

    const listed = must((await page()).rows, idOf(2));

    expect(await mustTrack(idOf(2))).toEqual(listed);
  });
});

describe('liveCalls', () => {
  it('returns an empty list when nothing is live', async () => {
    await add({ n: 1, at: T0 + 1_000, status: 'done' });
    await add({ n: 2, at: T0 + 2_000, status: 'classifying' });

    expect(await liveCalls(db)).toEqual([]);
  });

  it('returns only live calls, newest first', async () => {
    await add({ n: 1, at: T0 + 1_000, status: 'live' });
    await add({ n: 2, at: T0 + 2_000, status: 'done' });
    await add({ n: 3, at: T0 + 3_000, status: 'live' });
    await add({ n: 4, at: T0 + 4_000, status: 'classifying' });

    expect(ids(await liveCalls(db))).toEqual([idOf(3), idOf(1)]);
  });

  it('is limited to LIVE_MAX and keeps the newest', async () => {
    const total = LIVE_MAX + 5;
    await addMany(total);

    const rows = await liveCalls(db);

    expect(rows).toHaveLength(LIVE_MAX);
    expect(ids(rows)[0]).toBe(idOf(total));
    expect(ids(rows).at(-1)).toBe(idOf(total - LIVE_MAX + 1));
  });

  it('returns exactly LIVE_MAX when exactly that many are live', async () => {
    await addMany(LIVE_MAX);

    expect(await liveCalls(db)).toHaveLength(LIVE_MAX);
  });

  it('carries the derived fields and the pending command', async () => {
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, status: 'done' });
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X });
    await setColumns(idOf(2), "pending_cmd = 'haunt'");

    const [row] = await liveCalls(db);

    expect(row?.id).toBe(idOf(2));
    expect(row?.pending_cmd).toBe('haunt');
    expect(row?.repeat_count).toBe(2);
    expect(row?.ghost_ids).toEqual([idOf(1)]);
  });

  it('counts a held live call: held is a list rule, not a live rule', async () => {
    await add({ n: 1, at: T0 + 1_000, notifyAfter: NOW + 60_000 });

    expect(ids(await liveCalls(db))).toEqual([idOf(1)]);
  });
});

describe('no hash leaves the module (US-22.8)', () => {
  const HASH_KEYS = ['device_hash', 'token_hash', 'phone_hash'];

  async function seed(): Promise<void> {
    // Live rows have a token hash, and every row has a device and a number hash set, so
    // the check fails if the module returns `SELECT *`.
    await add({ n: 1, at: T0 + 1_000, device: DEVICE_X, phone: PHONE_P, kind: 'SCAM', status: 'done' });
    // A new row is live by default, so row 2 is set to done: only row 3 is live.
    await add({ n: 2, at: T0 + 2_000, device: DEVICE_X, phone: PHONE_P, status: 'done' });
    await add({ n: 3, at: T0 + 3_000, device: DEVICE_Y, phone: PHONE_P, status: 'live' });
    const stored = await db
      .prepare('SELECT COUNT(*) AS n FROM calls WHERE device_hash IS NOT NULL AND phone_hash IS NOT NULL')
      .first<{ n: number }>();
    expect(stored?.n).toBe(3);
  }

  it('listTracks returns no hash column and no binary value', async () => {
    await seed();

    const { rows } = await page({ held: true, limit: 100 });

    expect(rows).toHaveLength(3);
    const keys = allKeys(rows);
    for (const key of HASH_KEYS) expect(keys).not.toContain(key);
    expect(hasBinary(rows)).toBe(false);
  });

  it('getTrack returns no hash column and no binary value', async () => {
    await seed();

    for (const n of [1, 2, 3]) {
      const row = await mustTrack(idOf(n));
      const keys = allKeys(row);
      for (const key of HASH_KEYS) expect(keys).not.toContain(key);
      expect(hasBinary(row)).toBe(false);
    }
  });

  it('liveCalls returns no hash column and no binary value', async () => {
    await seed();

    const rows = await liveCalls(db);

    expect(rows).toHaveLength(1);
    const keys = allKeys(rows);
    for (const key of HASH_KEYS) expect(keys).not.toContain(key);
    expect(hasBinary(rows)).toBe(false);
  });

  it('keeps the hash bytes out of the serialised page as well', async () => {
    await seed();

    const text = JSON.stringify(await page({ held: true, limit: 100 }));

    // Raw bytes of the invented hashes, as they would print from a typed array.
    expect(text).not.toContain('161,161,161');
    expect(text).not.toContain('195,195,195');
    expect(text).not.toContain('85,85,85');
  });
});
