// @project worker
// W95 (US-30.1 to 30.7, privacy.md section 4, worker-api design 10). Red until W97 adds
// `src/worker/retention.ts`. The property test for the same function is W96.
//
// Pins the shape of `retention.ts` (W97):
//
//   export const RETENTION_BATCH: number              // 500, rows per DELETE statement
//   export interface RetentionOptions {
//     readonly batch?: number;                        // default RETENTION_BATCH
//     readonly budgetMs?: number;                     // default 8_000
//     // Elapsed-time source for the budget. The module never reads `Date.now()`
//     // (lint:worker), so the caller injects it. It is read once before the first batch of
//     // `calls` and once after each batch. Without it the loop runs until no row is left.
//     readonly clock?: () => number;
//     readonly log?: Log;                             // `makeLog(...)` from `log.ts`
//   }
//   export interface RetentionCounts {                // rows removed by this run
//     readonly calls: number;
//     readonly sessions: number;
//     readonly rateLimit: number;
//     readonly usageDaily: number;
//     readonly done: boolean;                         // false: old `calls` rows are left
//   }
//   export function runRetention(db: D1Database, nowMs: number, opts?: RetentionOptions):
//     Promise<RetentionCounts>
//
// What one run does (design 10), every cut computed from the `nowMs` argument:
//   calls        DELETE rows with created_at < nowMs - RETENTION_DAYS * 86_400_000, in
//                statements of at most `batch` rows, oldest first, whatever the status.
//                It repeats until none match or `clock() - start >= budgetMs`. A row
//                exactly at the cutoff is kept (strict comparison).
//   sessions     DELETE expires_at < nowMs (strict).
//   rate_limit   DELETE window_start < nowMs - 2 h (strict).
//   usage_daily  DELETE day < utcDay(nowMs - 7 days) (strict, day strings compare in order).
// The three small tables are cleaned on every run, also when the time budget is spent.
// `callers` (O-8), `greeting_clip`, `owner` and `settings` are never touched. Deleting a
// `calls` row removes its device hash with it, so `deviceFlaggedScam` turns false once the
// last SCAM row is gone. When a run ends with `done: false`, the next run continues.
//
// Logging: with `opts.log` set, one line `retention` with the four counts, nothing else.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { utcDay } from '../../src/worker/budget';
import { createCaller } from '../../src/worker/db/callers';
import { getClip, putClip } from '../../src/worker/db/clip';
import { deviceFlaggedScam, insertCall } from '../../src/worker/db/calls';
import { makeLog } from '../../src/worker/log';
import { RETENTION_BATCH, runRetention } from '../../src/worker/retention';
import type { RetentionOptions } from '../../src/worker/retention';
import { RETENTION_DAYS } from '../../src/shared/retention';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('retention.test: the worker project must bind DB (W04).');
}

const db = getDb();

const DAY = 86_400_000;
const HOUR = 3_600_000;
// Invented instant.
const NOW = Date.UTC(2026, 10, 15, 3, 0, 0);
const CUTOFF = NOW - RETENTION_DAYS * DAY;

function bytes(fill: number, length = 32): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

const DEVICE_A = bytes(0xa1);

let nextId = 0;
function freshId(): string {
  nextId += 1;
  return `call-retention-${String(nextId).padStart(6, '0')}`;
}

// Inserts one call row through the real writer, then sets the columns it has no writer for.
async function addCall(
  createdAt: number,
  extra: { id?: string; kind?: string; status?: string; deviceHash?: Uint8Array | null } = {},
): Promise<string> {
  const id = extra.id ?? freshId();
  const token = new Uint8Array(32);
  token.set(new TextEncoder().encode(id).slice(0, 32));
  await insertCall(
    db,
    {
      id,
      tokenHash: token,
      page: 'default',
      callerLang: 'en',
      stateJson: '{"tag":"x"}',
      ctxJson: '{}',
      metaJson: '{}',
      dialogueJson: '[]',
      deviceHash: extra.deviceHash === undefined ? null : extra.deviceHash,
    },
    createdAt,
  );
  if (extra.kind !== undefined) {
    await db.prepare('UPDATE calls SET kind = ? WHERE id = ?').bind(extra.kind, id).run();
  }
  if (extra.status !== undefined) {
    await db.prepare('UPDATE calls SET status = ? WHERE id = ?').bind(extra.status, id).run();
  }
  return id;
}

async function callIds(): Promise<string[]> {
  const r = await db.prepare('SELECT id FROM calls ORDER BY id').all<{ id: string }>();
  return r.results.map((row) => row.id);
}

async function count(table: string): Promise<number> {
  // Fixed table names from this file only, never input.
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return r?.n ?? -1;
}

async function addSession(fill: number, expiresAt: number): Promise<void> {
  await db
    .prepare('INSERT INTO sessions (token_hash, expires_at) VALUES (?, ?)')
    .bind(bytes(fill).buffer, expiresAt)
    .run();
}

async function addWindow(fill: number, windowStart: number): Promise<void> {
  await db
    .prepare('INSERT INTO rate_limit (bucket, key_hash, window_start, count) VALUES (?, ?, ?, 1)')
    .bind('call_start', bytes(fill).buffer, windowStart)
    .run();
}

async function addDay(day: string): Promise<void> {
  await db.prepare('INSERT INTO usage_daily (day, neurons, quota_hit) VALUES (?, 5, 0)').bind(day).run();
}

async function days(): Promise<string[]> {
  const r = await db.prepare('SELECT day FROM usage_daily ORDER BY day').all<{ day: string }>();
  return r.results.map((row) => row.day);
}

// Inserts `n` call rows in one statement, all created at `createdAt`.
async function bulkCalls(n: number, createdAt: number): Promise<void> {
  await db
    .prepare(
      `WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM seq WHERE i < ?1)
       INSERT INTO calls
         (id, created_at, last_activity_at, status, source, page, caller_lang,
          state_json, ctx_json, meta_json, version, dialogue_json)
       SELECT 'bulk-' || i, ?2, ?2, 'done', 'call', 'default', 'en', '{}', '{}', '{}', 1, '[]'
         FROM seq`,
    )
    .bind(n, createdAt)
    .run();
}

// A clock that moves `step` ms on every read.
function steppingClock(step: number): () => number {
  let t = 0;
  return () => {
    const now = t;
    t += step;
    return now;
  };
}

function spyDb(real: D1Database, statements: string[]): D1Database {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql: string) => {
          statements.push(sql);
          return target.prepare(sql);
        };
      }
      const value: unknown = Reflect.get(target, prop);
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function run(opts: RetentionOptions = {}, nowMs: number = NOW) {
  return runRetention(db, nowMs, opts);
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM sessions').run();
  await db.prepare('DELETE FROM rate_limit').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await db.prepare('DELETE FROM greeting_clip').run();
});

describe('the retention period', () => {
  it('is 30 days in src/shared/retention.ts', () => {
    expect(RETENTION_DAYS).toBe(30);
  });

  it('is read from src/shared/retention.ts, not copied into the job', async () => {
    vi.resetModules();
    vi.doMock('../../src/shared/retention', () => ({ RETENTION_DAYS: 7 }));
    try {
      const mod = await import('../../src/worker/retention');
      const cut = NOW - 7 * DAY;
      const older = await addCall(cut - 1);
      const atCut = await addCall(cut);
      const newer = await addCall(cut + DAY);

      await mod.runRetention(db, NOW);

      const left = await callIds();
      expect(left).not.toContain(older);
      expect(left).toContain(atCut);
      expect(left).toContain(newer);
    } finally {
      vi.doUnmock('../../src/shared/retention');
      vi.resetModules();
    }
  });
});

describe('message rows', () => {
  it('deletes a row older than 30 days', async () => {
    const old = await addCall(CUTOFF - DAY);

    const counts = await run();

    expect(await callIds()).not.toContain(old);
    expect(counts.calls).toBe(1);
  });

  it('keeps a row 29 days old', async () => {
    const recent = await addCall(NOW - 29 * DAY);

    const counts = await run();

    expect(await callIds()).toEqual([recent]);
    expect(counts.calls).toBe(0);
  });

  it('keeps a row exactly at the cutoff and deletes one a millisecond older', async () => {
    const atCut = await addCall(CUTOFF);
    const justOlder = await addCall(CUTOFF - 1);

    await run();

    const left = await callIds();
    expect(left).toContain(atCut);
    expect(left).not.toContain(justOlder);
  });

  it('computes the cutoff from the nowMs it is given', async () => {
    const id = await addCall(CUTOFF);

    await run({}, NOW);
    expect(await callIds()).toEqual([id]);

    await run({}, NOW + 1);
    expect(await callIds()).toEqual([]);
  });

  it('deletes old rows of every status and keeps the new ones', async () => {
    await addCall(CUTOFF - DAY, { status: 'live' });
    await addCall(CUTOFF - DAY, { status: 'classifying' });
    await addCall(CUTOFF - DAY, { status: 'done', kind: 'REAL' });
    const keep = await addCall(NOW - DAY, { status: 'done', kind: 'REAL' });

    await run();

    expect(await callIds()).toEqual([keep]);
  });

  it('removes the row, not hides it', async () => {
    await addCall(CUTOFF - DAY);

    await run();

    expect(await count('calls')).toBe(0);
  });

  it('removes an old row that is linked to a caller and leaves the caller', async () => {
    await createCaller(
      db,
      {
        id: 'caller-aaaaaaaaaaaaaaaa1',
        name: 'Aziz',
        deviceHash: null,
        phoneHash: null,
        rule: 'answer',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
      },
      NOW,
    );
    const id = await addCall(CUTOFF - DAY);
    await db.prepare('UPDATE calls SET caller_id = ? WHERE id = ?').bind('caller-aaaaaaaaaaaaaaaa1', id).run();

    await run();

    expect(await count('calls')).toBe(0);
    expect(await count('callers')).toBe(1);
  });

  it('changes nothing on an empty database', async () => {
    const counts = await run();

    expect(counts).toEqual({ calls: 0, sessions: 0, rateLimit: 0, usageDaily: 0, done: true });
  });
});

describe('the device flag', () => {
  it('clears when the only SCAM row from the device is deleted', async () => {
    await addCall(CUTOFF - DAY, { kind: 'SCAM', deviceHash: DEVICE_A });
    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(true);

    await run();

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(false);
  });

  it('stays while a newer SCAM row from the same device remains', async () => {
    await addCall(CUTOFF - DAY, { kind: 'SCAM', deviceHash: DEVICE_A });
    await addCall(NOW - DAY, { kind: 'SCAM', deviceHash: DEVICE_A });

    await run();

    expect(await deviceFlaggedScam(db, DEVICE_A)).toBe(true);
  });
});

describe('housekeeping tables', () => {
  it('deletes expired sessions and keeps the others', async () => {
    await addSession(0x01, NOW - 1);
    await addSession(0x02, NOW);
    await addSession(0x03, NOW + HOUR);

    const counts = await run();

    expect(counts.sessions).toBe(1);
    expect(await count('sessions')).toBe(2);
  });

  it('deletes rate_limit windows older than 2 h and keeps the rest', async () => {
    await addWindow(0x01, NOW - 2 * HOUR - 1);
    await addWindow(0x02, NOW - 2 * HOUR);
    await addWindow(0x03, NOW - HOUR);

    const counts = await run();

    expect(counts.rateLimit).toBe(1);
    expect(await count('rate_limit')).toBe(2);
  });

  it('deletes usage_daily rows older than 7 days and keeps the rest', async () => {
    const cut = utcDay(NOW - 7 * DAY);
    const before = utcDay(NOW - 8 * DAY);
    const recent = utcDay(NOW - DAY);
    await addDay(before);
    await addDay(cut);
    await addDay(recent);

    const counts = await run();

    expect(counts.usageDaily).toBe(1);
    expect(await days()).toEqual([cut, recent].sort());
  });

  it('keeps the usage row of the day the job runs', async () => {
    await addDay(utcDay(NOW));

    await run();

    expect(await days()).toEqual([utcDay(NOW)]);
  });
});

describe('what stays', () => {
  it('keeps caller rules however old they are', async () => {
    await createCaller(
      db,
      {
        id: 'caller-aaaaaaaaaaaaaaaa1',
        name: 'Aziz',
        deviceHash: bytes(0x11),
        phoneHash: bytes(0x22),
        rule: 'never',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
      },
      NOW - 365 * DAY,
    );

    await run();

    expect(await count('callers')).toBe(1);
  });

  it('keeps the greeting clip however old it is', async () => {
    await putClip(db, { mime: 'audio/webm', bytes: bytes(0x07, 16) }, NOW - 365 * DAY);

    await run();

    const clip = await getClip(db);
    expect(clip).not.toBeNull();
    expect(clip?.mime).toBe('audio/webm');
    expect(clip?.bytes.length).toBe(16);
  });

  it('keeps the owner and the settings rows', async () => {
    await db
      .prepare(
        'INSERT INTO owner (id, pin_hash, pin_salt, pin_iter, link_hash, created_at) VALUES (1, ?, ?, 1, ?, ?)',
      )
      .bind(bytes(1).buffer, bytes(2).buffer, bytes(3).buffer, NOW - 365 * DAY)
      .run();
    await db
      .prepare(
        "INSERT INTO settings (id, quiet_json, country_json, updated_at) VALUES (1, '{}', '{}', ?)",
      )
      .bind(NOW - 365 * DAY)
      .run();

    await run();

    expect(await count('owner')).toBe(1);
    expect(await count('settings')).toBe(1);
    await db.prepare('DELETE FROM owner').run();
    await db.prepare('DELETE FROM settings').run();
  });
});

describe('batches and the time budget', () => {
  it('uses a batch of 500 by default', () => {
    expect(RETENTION_BATCH).toBe(500);
  });

  it('removes more rows than one default batch in one run', async () => {
    await bulkCalls(RETENTION_BATCH + 1, CUTOFF - DAY);

    const counts = await run();

    expect(counts.calls).toBe(RETENTION_BATCH + 1);
    expect(counts.done).toBe(true);
    expect(await count('calls')).toBe(0);
  });

  it('deletes in statements of at most the batch size', async () => {
    for (let i = 0; i < 7; i += 1) await addCall(CUTOFF - DAY - i);
    const statements: string[] = [];

    const counts = await runRetention(spyDb(db, statements), NOW, { batch: 3 });

    expect(counts.calls).toBe(7);
    expect(await count('calls')).toBe(0);
    const callDeletes = statements.filter((s) => /DELETE\s+FROM\s+calls/i.test(s));
    // 7 rows at 3 per statement need at least 3 statements.
    expect(callDeletes.length).toBeGreaterThanOrEqual(3);
  });

  it('deletes the oldest rows first', async () => {
    const oldest = await addCall(CUTOFF - 5 * DAY);
    const middle = await addCall(CUTOFF - 3 * DAY);
    const newest = await addCall(CUTOFF - DAY);
    // One batch of 1 and a clock that is over budget after the first read pair.
    const counts = await run({ batch: 1, budgetMs: 1, clock: steppingClock(10) });

    expect(counts.calls).toBe(1);
    const left = await callIds();
    expect(left).not.toContain(oldest);
    expect(left).toContain(middle);
    expect(left).toContain(newest);
  });

  it('stops when the time budget is spent and reports done: false', async () => {
    for (let i = 0; i < 10; i += 1) await addCall(CUTOFF - DAY - i);

    // The clock moves 60 ms per read and the budget is 100 ms, so only a few batches fit.
    const counts = await run({ batch: 2, budgetMs: 100, clock: steppingClock(60) });

    expect(counts.done).toBe(false);
    expect(counts.calls).toBeGreaterThanOrEqual(2);
    expect(counts.calls).toBeLessThan(10);
    expect(counts.calls % 2).toBe(0);
    expect(await count('calls')).toBe(10 - counts.calls);
  });

  it('continues in the next run until nothing is left', async () => {
    for (let i = 0; i < 10; i += 1) await addCall(CUTOFF - DAY - i);
    const first = await run({ batch: 2, budgetMs: 100, clock: steppingClock(60) });
    expect(first.done).toBe(false);

    let removed = first.calls;
    let rounds = 0;
    while (rounds < 10) {
      const next = await run({ batch: 2, budgetMs: 100, clock: steppingClock(60) });
      removed += next.calls;
      rounds += 1;
      if (next.done) break;
    }

    expect(removed).toBe(10);
    expect(await count('calls')).toBe(0);
  });

  it('keeps new rows through every partial run', async () => {
    const keep = await addCall(NOW - DAY);
    for (let i = 0; i < 6; i += 1) await addCall(CUTOFF - DAY - i);

    await run({ batch: 2, budgetMs: 100, clock: steppingClock(60) });

    expect(await callIds()).toContain(keep);
  });

  it('cleans sessions, windows and usage days even when the budget is spent', async () => {
    for (let i = 0; i < 6; i += 1) await addCall(CUTOFF - DAY - i);
    await addSession(0x01, NOW - 1);
    await addWindow(0x01, NOW - 3 * HOUR);
    await addDay(utcDay(NOW - 10 * DAY));

    const counts = await run({ batch: 2, budgetMs: 1, clock: steppingClock(10) });

    expect(counts.done).toBe(false);
    expect(counts.sessions).toBe(1);
    expect(counts.rateLimit).toBe(1);
    expect(counts.usageDaily).toBe(1);
    expect(await count('sessions')).toBe(0);
    expect(await count('rate_limit')).toBe(0);
    expect(await count('usage_daily')).toBe(0);
  });

  it('without a clock it runs until no row is left', async () => {
    for (let i = 0; i < 9; i += 1) await addCall(CUTOFF - DAY - i);

    const counts = await run({ batch: 2 });

    expect(counts.calls).toBe(9);
    expect(counts.done).toBe(true);
  });
});

describe('a second run', () => {
  it('finds nothing to do', async () => {
    await addCall(CUTOFF - DAY);
    await addSession(0x01, NOW - 1);
    await run();

    const again = await run();

    expect(again).toEqual({ calls: 0, sessions: 0, rateLimit: 0, usageDaily: 0, done: true });
  });
});

describe('logging', () => {
  it('writes one line with the event name and integer counts only', async () => {
    const id = await addCall(CUTOFF - DAY, { kind: 'SCAM', deviceHash: DEVICE_A });
    await addSession(0x01, NOW - 1);
    await addWindow(0x01, NOW - 3 * HOUR);
    await addDay(utcDay(NOW - 10 * DAY));
    const lines: string[] = [];

    const counts = await run({ log: makeLog((line) => lines.push(line)) });

    expect(lines).toHaveLength(1);
    const parsed: unknown = JSON.parse(lines[0] ?? '');
    expect(parsed).toEqual({
      event: 'retention',
      calls: counts.calls,
      sessions: counts.sessions,
      rateLimit: counts.rateLimit,
      usageDaily: counts.usageDaily,
    });
    expect(lines[0]).not.toContain(id);
  });

  it('logs the counts of a run that removed nothing', async () => {
    const lines: string[] = [];

    await run({ log: makeLog((line) => lines.push(line)) });

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toEqual({
      event: 'retention',
      calls: 0,
      sessions: 0,
      rateLimit: 0,
      usageDaily: 0,
    });
  });

  it('does not require a logger', async () => {
    await addCall(CUTOFF - DAY);

    await expect(run()).resolves.toBeDefined();
  });
});
