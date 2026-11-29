// @project worker
// W44 (US-07.1, 07.4, design 3, 5.1). Red until W45 adds `src/worker/db/usage.ts`.
//
// Pins the shape of `db/usage.ts` (W45). The day is the `usage_daily` key, a
// `YYYY-MM-DD` UTC string made by `utcDay` in `budget.ts`:
//
//   addNeurons(db: D1Database, day: string, neurons: number): Promise<void>
//   markQuotaHit(db: D1Database, day: string): Promise<void>
//   readBudget(db: D1Database, day: string):
//     Promise<{ neurons: number; quotaHit: boolean; state: BudgetState }>
//
// `addNeurons` makes the day row if it is missing, then adds with one atomic
// `UPDATE ... SET neurons = neurons + ?`, never a read followed by a write.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  BUDGET_LOW,
  BUDGET_SPENT,
  utcDay,
} from '../../src/worker/budget';
import {
  addNeurons,
  markQuotaHit,
  readBudget,
} from '../../src/worker/db/usage';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('usage.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants. `utcDay` is the production way to make the key.
const DAY = utcDay(Date.UTC(2026, 10, 15, 12, 0, 0)); // 2026-11-15
const NEXT_DAY = utcDay(Date.UTC(2026, 10, 16, 0, 0, 0)); // 2026-11-16

interface UsageRow {
  day: string;
  neurons: number;
  quota_hit: number;
}

async function rowFor(day: string): Promise<UsageRow | null> {
  return db
    .prepare('SELECT day, neurons, quota_hit FROM usage_daily WHERE day = ?')
    .bind(day)
    .first<UsageRow>();
}

async function rowCount(): Promise<number> {
  const r = await db
    .prepare('SELECT COUNT(*) AS n FROM usage_daily')
    .first<{ n: number }>();
  return r?.n ?? -1;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM usage_daily').run();
});

describe('addNeurons', () => {
  it('creates the day row, then adds to it', async () => {
    expect(await rowFor(DAY)).toBeNull();

    await addNeurons(db, DAY, 24);

    const row = await rowFor(DAY);
    expect(row).not.toBeNull();
    expect(row?.day).toBe(DAY);
    expect(row?.neurons).toBe(24);
    expect(row?.quota_hit).toBe(0);
  });

  it('adds up across calls and keeps one row per day', async () => {
    await addNeurons(db, DAY, 10);
    await addNeurons(db, DAY, 13);
    await addNeurons(db, DAY, 53);

    expect((await rowFor(DAY))?.neurons).toBe(76);
    expect(await rowCount()).toBe(1);
  });

  it('keeps fractional Neurons (the column is REAL)', async () => {
    await addNeurons(db, DAY, 10.25);
    await addNeurons(db, DAY, 0.5);

    expect((await rowFor(DAY))?.neurons).toBeCloseTo(10.75, 9);
  });

  it('adds nothing for zero and still makes the row', async () => {
    await addNeurons(db, DAY, 0);

    const row = await rowFor(DAY);
    expect(row?.neurons).toBe(0);
  });

  it('sums two concurrent adds exactly (Promise.all)', async () => {
    await Promise.all([addNeurons(db, DAY, 30), addNeurons(db, DAY, 12)]);

    expect((await rowFor(DAY))?.neurons).toBe(42);
    expect(await rowCount()).toBe(1);
  });

  it('sums many concurrent adds on a day that has no row yet', async () => {
    // 20 adds race to create the row. None may be lost and none may fail on
    // the primary key.
    const adds = Array.from({ length: 20 }, () => addNeurons(db, DAY, 1.5));
    await Promise.all(adds);

    expect((await rowFor(DAY))?.neurons).toBeCloseTo(30, 9);
    expect(await rowCount()).toBe(1);
  });

  it('sums concurrent adds on a day that already has a row', async () => {
    await addNeurons(db, DAY, 100);

    await Promise.all(Array.from({ length: 10 }, () => addNeurons(db, DAY, 7)));

    expect((await rowFor(DAY))?.neurons).toBe(170);
  });

  it('does not touch the quota flag', async () => {
    await markQuotaHit(db, DAY);
    await addNeurons(db, DAY, 5);

    const row = await rowFor(DAY);
    expect(row?.neurons).toBe(5);
    expect(row?.quota_hit).toBe(1);
  });
});

describe('markQuotaHit', () => {
  it('sets the flag on an existing day and keeps its Neurons', async () => {
    await addNeurons(db, DAY, 321);

    await markQuotaHit(db, DAY);

    const row = await rowFor(DAY);
    expect(row?.quota_hit).toBe(1);
    expect(row?.neurons).toBe(321);
  });

  it('creates the day row at 0 Neurons when none exists', async () => {
    await markQuotaHit(db, DAY);

    const row = await rowFor(DAY);
    expect(row).not.toBeNull();
    expect(row?.quota_hit).toBe(1);
    expect(row?.neurons).toBe(0);
  });

  it('is idempotent', async () => {
    await markQuotaHit(db, DAY);
    await markQuotaHit(db, DAY);

    expect((await rowFor(DAY))?.quota_hit).toBe(1);
    expect(await rowCount()).toBe(1);
  });

  it('flags only the day it was given', async () => {
    await markQuotaHit(db, DAY);
    await addNeurons(db, NEXT_DAY, 1);

    expect((await rowFor(NEXT_DAY))?.quota_hit).toBe(0);
  });
});

describe('readBudget', () => {
  it('returns ok with zero Neurons for a day with no row', async () => {
    const b = await readBudget(db, DAY);

    expect(b).toEqual({ neurons: 0, quotaHit: false, state: 'ok' });
  });

  it('does not create a row when it reads a missing day', async () => {
    await readBudget(db, DAY);

    expect(await rowFor(DAY)).toBeNull();
  });

  it('returns the stored total and the state for it', async () => {
    await addNeurons(db, DAY, 190);

    expect(await readBudget(db, DAY)).toEqual({
      neurons: 190,
      quotaHit: false,
      state: 'ok',
    });
  });

  it('turns low at BUDGET_LOW and spent at BUDGET_SPENT', async () => {
    await addNeurons(db, DAY, BUDGET_LOW - 1);
    expect((await readBudget(db, DAY)).state).toBe('ok');

    await addNeurons(db, DAY, 1);
    expect((await readBudget(db, DAY)).state).toBe('low');

    await addNeurons(db, DAY, BUDGET_SPENT - 1 - BUDGET_LOW);
    expect((await readBudget(db, DAY)).state).toBe('low');

    await addNeurons(db, DAY, 1);
    const b = await readBudget(db, DAY);
    expect(b.neurons).toBe(BUDGET_SPENT);
    expect(b.state).toBe('spent');
  });

  it('is spent after markQuotaHit whatever the estimate says', async () => {
    await addNeurons(db, DAY, 12);
    await markQuotaHit(db, DAY);

    expect(await readBudget(db, DAY)).toEqual({
      neurons: 12,
      quotaHit: true,
      state: 'spent',
    });
  });

  it('is spent after markQuotaHit on a day with no earlier row', async () => {
    await markQuotaHit(db, DAY);

    expect(await readBudget(db, DAY)).toEqual({
      neurons: 0,
      quotaHit: true,
      state: 'spent',
    });
  });
});

describe('a new UTC day', () => {
  it('starts at 0 and ok, whatever the day before spent', async () => {
    await addNeurons(db, DAY, BUDGET_SPENT + 100);
    await markQuotaHit(db, DAY);
    expect((await readBudget(db, DAY)).state).toBe('spent');

    expect(await readBudget(db, NEXT_DAY)).toEqual({
      neurons: 0,
      quotaHit: false,
      state: 'ok',
    });
  });

  it('counts each day on its own row', async () => {
    await addNeurons(db, DAY, 40);
    await addNeurons(db, NEXT_DAY, 2);

    expect((await readBudget(db, DAY)).neurons).toBe(40);
    expect((await readBudget(db, NEXT_DAY)).neurons).toBe(2);
    expect(await rowCount()).toBe(2);
  });

  it('keys on the UTC date: the last and first second of a day differ', async () => {
    const lastSecond = utcDay(Date.UTC(2026, 10, 15, 23, 59, 59));
    const firstSecond = utcDay(Date.UTC(2026, 10, 16, 0, 0, 0));

    await addNeurons(db, lastSecond, 9_000);

    expect((await readBudget(db, lastSecond)).state).toBe('low');
    expect(await readBudget(db, firstSecond)).toEqual({
      neurons: 0,
      quotaHit: false,
      state: 'ok',
    });
  });
});
