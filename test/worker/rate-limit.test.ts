// @project worker
// W47 (US-06.1 to 06.9, design 3, 5.1, D8, D9). Red until W48 adds
// `src/worker/rate-limit.ts`.
//
// Pins the shape of `rate-limit.ts` (W48). W46 already pins `windowStart`.
//
//   LIMITS: Record<BucketName, { limit: number; windowMs: number }>
//   windowStart(nowMs: number, windowMs: number): number
//   ipKey(ip: string | null, salt: Uint8Array): Promise<Uint8Array>
//     HMAC-SHA-256(salt, ip). A null IP (no `CF-Connecting-IP`) hashes one
//     fixed string, so a missing header is limited as one shared visitor.
//   hit(db: D1Database, bucket: BucketName, keyHash: Uint8Array, nowMs: number):
//     Promise<{ allowed: boolean; count: number; retryAfterSec: number }>
//     One atomic upsert with `RETURNING count`. `allowed` is `count <= limit`.
//     `retryAfterSec` is the whole seconds left in the window, rounded up:
//     ceil((windowStart + windowMs - nowMs) / 1000). It is never 0.
//     A D1 failure rejects. `hit` never fails open (US-06.9). The caller maps
//     the rejection to 503 for AI routes and 500 otherwise.
//
// LIMITS holds the seven buckets of the US-06.3 table plus `pin_global` from
// design D9 (20 link-valid PIN failures per 15 minutes). If the requirement
// text wins over D9, drop `pin_global` here, in W48, W108 and W110.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { sha256 } from '../../src/worker/crypto';
import {
  hit,
  ipKey,
  LIMITS,
  windowStart,
  type BucketName,
} from '../../src/worker/rate-limit';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('rate-limit.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented values. 203.0.113.x is the reserved documentation range.
const SALT = new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256);
const OTHER_SALT = new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256);
const IP_A = '203.0.113.7';
const IP_B = '203.0.113.8';
const NOW = 1_795_000_000_000;

const encoder = new TextEncoder();

interface RateRow {
  bucket: string;
  key_hash: unknown;
  window_start: number;
  count: number;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value as number[]);
  // Programmer error: D1 returned a BLOB shape this test does not know.
  throw new Error('rate-limit.test: unexpected BLOB shape from D1.');
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

async function rows(): Promise<RateRow[]> {
  const r = await db
    .prepare('SELECT bucket, key_hash, window_start, count FROM rate_limit ORDER BY bucket, window_start')
    .all<RateRow>();
  return r.results;
}

async function countFor(bucket: string, windowStartMs: number): Promise<number | null> {
  const r = await db
    .prepare('SELECT count FROM rate_limit WHERE bucket = ? AND window_start = ?')
    .bind(bucket, windowStartMs)
    .first<{ count: number }>();
  return r?.count ?? null;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM rate_limit').run();
});

describe('LIMITS (US-06.3, design D9)', () => {
  it('equals the table', () => {
    expect(LIMITS).toEqual({
      call_start: { limit: 10, windowMs: 3_600_000 },
      call_turn: { limit: 90, windowMs: 600_000 },
      call_event: { limit: 240, windowMs: 600_000 },
      call_tts: { limit: 40, windowMs: 60_000 },
      check_message: { limit: 10, windowMs: 3_600_000 },
      owner_login: { limit: 5, windowMs: 900_000 },
      owner_api: { limit: 300, windowMs: 600_000 },
      setup: { limit: 5, windowMs: 3_600_000 },
      pin_global: { limit: 20, windowMs: 900_000 },
    });
  });

  it('has only whole positive limits and windows', () => {
    for (const { limit, windowMs } of Object.values(LIMITS)) {
      expect(Number.isInteger(limit)).toBe(true);
      expect(limit).toBeGreaterThan(0);
      expect(Number.isInteger(windowMs)).toBe(true);
      expect(windowMs).toBeGreaterThan(0);
    }
  });

  it('keeps every window at one hour or less, so the cron can prune after 2 h', () => {
    for (const { windowMs } of Object.values(LIMITS)) {
      expect(windowMs).toBeLessThanOrEqual(3_600_000);
    }
  });
});

describe('hit: counting', () => {
  it('counts 1 then 2 for the same bucket, key and window', async () => {
    const key = await ipKey(IP_A, SALT);

    const first = await hit(db, 'call_start', key, NOW);
    const second = await hit(db, 'call_start', key, NOW + 1_000);

    expect(first.count).toBe(1);
    expect(first.allowed).toBe(true);
    expect(second.count).toBe(2);
    expect(second.allowed).toBe(true);
  });

  it('keeps one row per bucket, key and window', async () => {
    const key = await ipKey(IP_A, SALT);

    await hit(db, 'call_turn', key, NOW);
    await hit(db, 'call_turn', key, NOW + 5_000);
    await hit(db, 'call_turn', key, NOW + 10_000);

    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]?.bucket).toBe('call_turn');
    expect(all[0]?.count).toBe(3);
    expect(all[0]?.window_start).toBe(windowStart(NOW, LIMITS.call_turn.windowMs));
  });

  it('allows exactly `limit` hits and refuses the next one', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit } = LIMITS.owner_login;

    for (let i = 1; i <= limit; i += 1) {
      const r = await hit(db, 'owner_login', key, NOW);
      expect(r.count).toBe(i);
      expect(r.allowed).toBe(true);
    }
    const over = await hit(db, 'owner_login', key, NOW);

    expect(over.count).toBe(limit + 1);
    expect(over.allowed).toBe(false);
  });

  it('keeps refusing, and keeps counting, after the limit', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit } = LIMITS.setup;
    for (let i = 0; i < limit; i += 1) await hit(db, 'setup', key, NOW);

    const a = await hit(db, 'setup', key, NOW);
    const b = await hit(db, 'setup', key, NOW);
    const c = await hit(db, 'setup', key, NOW);

    expect([a.allowed, b.allowed, c.allowed]).toEqual([false, false, false]);
    expect([a.count, b.count, c.count]).toEqual([limit + 1, limit + 2, limit + 3]);
  });

  it('refuses the first excess for every bucket', async () => {
    const key = await ipKey(IP_A, SALT);
    const names = Object.keys(LIMITS) as BucketName[];

    for (const name of names) {
      const { limit } = LIMITS[name];
      // One batch of statements per bucket keeps the 240-hit bucket quick.
      for (let i = 0; i < limit; i += 1) {
        const r = await hit(db, name, key, NOW);
        expect(r.allowed).toBe(true);
      }
      const over = await hit(db, name, key, NOW);
      expect(over.allowed).toBe(false);
      expect(over.count).toBe(limit + 1);
    }
  });
});

describe('hit: retryAfterSec', () => {
  it('is the seconds left in the window for a refused call', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit, windowMs } = LIMITS.owner_login;
    const start = windowStart(NOW, windowMs);
    const now = start + 100_000; // 100 s into a 900 s window
    for (let i = 0; i < limit; i += 1) await hit(db, 'owner_login', key, now);

    const over = await hit(db, 'owner_login', key, now);

    expect(over.allowed).toBe(false);
    expect(over.retryAfterSec).toBe(800);
  });

  it('shrinks as the window runs down', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit, windowMs } = LIMITS.owner_login;
    const start = windowStart(NOW, windowMs);
    for (let i = 0; i < limit; i += 1) await hit(db, 'owner_login', key, start);

    const early = await hit(db, 'owner_login', key, start + 60_000);
    const late = await hit(db, 'owner_login', key, start + 840_000);

    expect(early.retryAfterSec).toBe(840);
    expect(late.retryAfterSec).toBe(60);
  });

  it('is the whole window at the first millisecond of a window', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit, windowMs } = LIMITS.setup;
    const start = windowStart(NOW, windowMs);
    for (let i = 0; i < limit; i += 1) await hit(db, 'setup', key, start);

    const over = await hit(db, 'setup', key, start);

    expect(over.retryAfterSec).toBe(windowMs / 1000);
  });

  it('rounds a part second up, and is never 0 in the last millisecond', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit, windowMs } = LIMITS.owner_login;
    const start = windowStart(NOW, windowMs);
    for (let i = 0; i < limit; i += 1) await hit(db, 'owner_login', key, start);

    const partial = await hit(db, 'owner_login', key, start + 100_500); // 799.5 s left
    const lastMs = await hit(db, 'owner_login', key, start + windowMs - 1); // 0.001 s left

    expect(partial.retryAfterSec).toBe(800);
    expect(lastMs.retryAfterSec).toBe(1);
  });

  it('uses the window of the bucket that was hit', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit, windowMs } = LIMITS.check_message; // one hour
    const start = windowStart(NOW, windowMs);
    const now = start + 600_000; // 10 minutes in
    for (let i = 0; i < limit; i += 1) await hit(db, 'check_message', key, now);

    const over = await hit(db, 'check_message', key, now);

    expect(over.retryAfterSec).toBe(3_000);
  });
});

describe('hit: separate buckets and keys', () => {
  it('does not share counts between buckets for one key', async () => {
    const key = await ipKey(IP_A, SALT);

    await hit(db, 'call_start', key, NOW);
    await hit(db, 'call_start', key, NOW);
    const other = await hit(db, 'check_message', key, NOW);

    expect(other.count).toBe(1);
  });

  it('does not share counts between keys in one bucket', async () => {
    const a = await ipKey(IP_A, SALT);
    const b = await ipKey(IP_B, SALT);

    await hit(db, 'call_start', a, NOW);
    await hit(db, 'call_start', a, NOW);
    const forB = await hit(db, 'call_start', b, NOW);
    const forA = await hit(db, 'call_start', a, NOW);

    expect(forB.count).toBe(1);
    expect(forA.count).toBe(3);
  });

  it('keeps one visitor over the limit from blocking another', async () => {
    const a = await ipKey(IP_A, SALT);
    const b = await ipKey(IP_B, SALT);
    for (let i = 0; i < LIMITS.owner_login.limit; i += 1) await hit(db, 'owner_login', a, NOW);
    expect((await hit(db, 'owner_login', a, NOW)).allowed).toBe(false);

    const forB = await hit(db, 'owner_login', b, NOW);

    expect(forB.allowed).toBe(true);
    expect(forB.count).toBe(1);
  });

  it('stores one row for each bucket and key pair', async () => {
    const a = await ipKey(IP_A, SALT);
    const b = await ipKey(IP_B, SALT);

    await hit(db, 'call_start', a, NOW);
    await hit(db, 'call_start', b, NOW);
    await hit(db, 'call_turn', a, NOW);

    expect(await rows()).toHaveLength(3);
  });
});

describe('hit: windows', () => {
  it('starts a new window at 1', async () => {
    const key = await ipKey(IP_A, SALT);
    const { windowMs } = LIMITS.call_turn;
    const start = windowStart(NOW, windowMs);
    await hit(db, 'call_turn', key, start);
    await hit(db, 'call_turn', key, start + 1);
    expect((await hit(db, 'call_turn', key, start + windowMs - 1)).count).toBe(3);

    const next = await hit(db, 'call_turn', key, start + windowMs);

    expect(next.count).toBe(1);
    expect(next.allowed).toBe(true);
  });

  it('lets a visitor who was over the limit through in the next window', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit, windowMs } = LIMITS.owner_login;
    const start = windowStart(NOW, windowMs);
    for (let i = 0; i <= limit; i += 1) await hit(db, 'owner_login', key, start);
    expect((await hit(db, 'owner_login', key, start + 1)).allowed).toBe(false);

    const next = await hit(db, 'owner_login', key, start + windowMs);

    expect(next.allowed).toBe(true);
    expect(next.count).toBe(1);
  });

  it('keeps the old window row, with its own count', async () => {
    const key = await ipKey(IP_A, SALT);
    const { windowMs } = LIMITS.call_turn;
    const start = windowStart(NOW, windowMs);
    await hit(db, 'call_turn', key, start);
    await hit(db, 'call_turn', key, start);
    await hit(db, 'call_turn', key, start + windowMs);

    expect(await countFor('call_turn', start)).toBe(2);
    expect(await countFor('call_turn', start + windowMs)).toBe(1);
  });

  it('counts the first and last instant of a window together', async () => {
    const key = await ipKey(IP_A, SALT);
    const { windowMs } = LIMITS.call_event;
    const start = windowStart(NOW, windowMs);

    const first = await hit(db, 'call_event', key, start);
    const last = await hit(db, 'call_event', key, start + windowMs - 1);

    expect(first.count).toBe(1);
    expect(last.count).toBe(2);
  });

  it('gives each bucket its own window size', async () => {
    const key = await ipKey(IP_A, SALT);
    // 15 minutes later: owner_login (15 min) has moved on, call_start (1 h) has not.
    const start = windowStart(NOW, 3_600_000);
    await hit(db, 'owner_login', key, start);
    await hit(db, 'call_start', key, start);

    const login = await hit(db, 'owner_login', key, start + 900_000);
    const callStart = await hit(db, 'call_start', key, start + 900_000);

    expect(login.count).toBe(1);
    expect(callStart.count).toBe(2);
  });
});

describe('hit: concurrency (atomic upsert)', () => {
  it('gives counts 1 and 2 for two concurrent hits on a new window', async () => {
    const key = await ipKey(IP_A, SALT);

    const results = await Promise.all([
      hit(db, 'call_start', key, NOW),
      hit(db, 'call_start', key, NOW),
    ]);

    expect(results.map((r) => r.count).sort((x, y) => x - y)).toEqual([1, 2]);
    expect(await rows()).toHaveLength(1);
  });

  it('gives counts 3 and 4 for two concurrent hits on an existing window', async () => {
    const key = await ipKey(IP_A, SALT);
    await hit(db, 'call_start', key, NOW);
    await hit(db, 'call_start', key, NOW);

    const results = await Promise.all([
      hit(db, 'call_start', key, NOW),
      hit(db, 'call_start', key, NOW),
    ]);

    expect(results.map((r) => r.count).sort((x, y) => x - y)).toEqual([3, 4]);
  });

  it('loses no hit and repeats no count across many concurrent hits', async () => {
    const key = await ipKey(IP_A, SALT);
    const n = 15;

    const results = await Promise.all(
      Array.from({ length: n }, () => hit(db, 'call_turn', key, NOW)),
    );

    const counts = results.map((r) => r.count).sort((x, y) => x - y);
    expect(counts).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    expect(await countFor('call_turn', windowStart(NOW, LIMITS.call_turn.windowMs))).toBe(n);
    expect(await rows()).toHaveLength(1);
  });

  it('refuses the right number of concurrent hits past the limit', async () => {
    const key = await ipKey(IP_A, SALT);
    const { limit } = LIMITS.owner_login;

    const results = await Promise.all(
      Array.from({ length: limit + 3 }, () => hit(db, 'owner_login', key, NOW)),
    );

    expect(results.filter((r) => r.allowed)).toHaveLength(limit);
    expect(results.filter((r) => !r.allowed)).toHaveLength(3);
  });
});

describe('ipKey', () => {
  it('is deterministic for one IP and salt', async () => {
    const a = await ipKey(IP_A, SALT);
    const b = await ipKey(IP_A, SALT);

    expect(sameBytes(a, b)).toBe(true);
  });

  it('is 32 bytes, the size of an HMAC-SHA-256', async () => {
    expect((await ipKey(IP_A, SALT)).length).toBe(32);
    expect((await ipKey(null, SALT)).length).toBe(32);
  });

  it('differs between IPs', async () => {
    expect(sameBytes(await ipKey(IP_A, SALT), await ipKey(IP_B, SALT))).toBe(false);
  });

  it('differs between salts', async () => {
    expect(sameBytes(await ipKey(IP_A, SALT), await ipKey(IP_A, OTHER_SALT))).toBe(false);
  });

  it('is not the IP bytes and not the SHA-256 of the IP', async () => {
    const key = await ipKey(IP_A, SALT);

    expect(sameBytes(key, encoder.encode(IP_A))).toBe(false);
    expect(sameBytes(key, await sha256(IP_A))).toBe(false);
  });
});

describe('a missing CF-Connecting-IP (US-06.2)', () => {
  it('maps to one fixed key for the same salt', async () => {
    const a = await ipKey(null, SALT);
    const b = await ipKey(null, SALT);

    expect(sameBytes(a, b)).toBe(true);
  });

  it('is not the key of a real IP', async () => {
    const missing = await ipKey(null, SALT);

    expect(sameBytes(missing, await ipKey(IP_A, SALT))).toBe(false);
    expect(sameBytes(missing, await ipKey(IP_B, SALT))).toBe(false);
  });

  it('shares one count between all callers without the header', async () => {
    const first = await hit(db, 'call_start', await ipKey(null, SALT), NOW);
    const second = await hit(db, 'call_start', await ipKey(null, SALT), NOW);
    const third = await hit(db, 'call_start', await ipKey(null, SALT), NOW);

    expect([first.count, second.count, third.count]).toEqual([1, 2, 3]);
    expect(await rows()).toHaveLength(1);
  });

  it('is limited like any other visitor, so it is no way round the limit', async () => {
    const { limit } = LIMITS.call_start;
    for (let i = 0; i < limit; i += 1) {
      expect((await hit(db, 'call_start', await ipKey(null, SALT), NOW)).allowed).toBe(true);
    }

    const over = await hit(db, 'call_start', await ipKey(null, SALT), NOW);

    expect(over.allowed).toBe(false);
  });

  it('does not use up the count of a visitor who sent the header', async () => {
    for (let i = 0; i < 4; i += 1) await hit(db, 'call_start', await ipKey(null, SALT), NOW);

    const real = await hit(db, 'call_start', await ipKey(IP_A, SALT), NOW);

    expect(real.count).toBe(1);
  });
});

describe('what is stored (US-06.1, US-31.2)', () => {
  it('stores the HMAC key, not the IP and not its SHA-256', async () => {
    const key = await ipKey(IP_A, SALT);
    await hit(db, 'call_start', key, NOW);

    const all = await rows();
    expect(all).toHaveLength(1);
    const stored = toBytes(all[0]?.key_hash);

    expect(sameBytes(stored, key)).toBe(true);
    expect(sameBytes(stored, encoder.encode(IP_A))).toBe(false);
    expect(sameBytes(stored, await sha256(IP_A))).toBe(false);
  });

  it('keeps the IP text out of every stored column', async () => {
    await hit(db, 'call_start', await ipKey(IP_A, SALT), NOW);

    const r = await db
      .prepare(
        "SELECT COUNT(*) AS n FROM rate_limit WHERE CAST(key_hash AS TEXT) LIKE '%' || ? || '%' OR bucket LIKE '%' || ? || '%'",
      )
      .bind(IP_A, IP_A)
      .first<{ n: number }>();

    expect(r?.n).toBe(0);
  });

  it('stores only bucket, key hash, window start and count', async () => {
    const info = await db.prepare('PRAGMA table_info(rate_limit)').all<{ name: string }>();

    expect(info.results.map((c) => c.name).sort()).toEqual(
      ['bucket', 'count', 'key_hash', 'window_start'].sort(),
    );
  });

  it('stores a window start that is a multiple of the window size', async () => {
    await hit(db, 'owner_login', await ipKey(IP_A, SALT), NOW + 12_345);

    const all = await rows();
    expect(all[0]?.window_start).toBe(windowStart(NOW + 12_345, LIMITS.owner_login.windowMs));
    expect((all[0]?.window_start ?? 1) % LIMITS.owner_login.windowMs).toBe(0);
  });
});

describe('a D1 failure (US-06.9)', () => {
  function failingDb(mode: 'prepare' | 'run'): D1Database {
    const boom = (): Promise<never> => Promise.reject(new Error('D1_ERROR: simulated'));
    const statement = {
      bind: () => statement,
      first: boom,
      run: boom,
      all: boom,
      raw: boom,
    };
    const fake = {
      prepare: () => {
        if (mode === 'prepare') throw new Error('D1_ERROR: simulated');
        return statement;
      },
      batch: boom,
      exec: boom,
    };
    return fake as unknown as D1Database;
  }

  it('rejects when the statement fails, instead of letting the request through', async () => {
    const key = await ipKey(IP_A, SALT);

    await expect(hit(failingDb('run'), 'call_start', key, NOW)).rejects.toThrow();
  });

  it('rejects when the statement cannot be prepared', async () => {
    const key = await ipKey(IP_A, SALT);

    await expect(hit(failingDb('prepare'), 'call_start', key, NOW)).rejects.toThrow();
  });

  it('rejects for every bucket, so no route fails open', async () => {
    const key = await ipKey(IP_A, SALT);

    for (const name of Object.keys(LIMITS) as BucketName[]) {
      await expect(hit(failingDb('run'), name, key, NOW)).rejects.toThrow();
    }
  });

  it('does not echo the D1 error text through a resolved value', async () => {
    const key = await ipKey(IP_A, SALT);

    const outcome = await hit(failingDb('run'), 'call_start', key, NOW).then(
      (v) => ({ ok: true as const, v }),
      (e: unknown) => ({ ok: false as const, e }),
    );

    expect(outcome.ok).toBe(false);
  });
});
