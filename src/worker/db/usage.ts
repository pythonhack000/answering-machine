// The `usage_daily` table: the Neuron estimate per UTC day (US-07.1, 07.4, design 5.1).
// All SQL is `prepare().bind()`. The day key comes from `utcDay` in `budget.ts`.

import { budgetState, type BudgetState } from '../budget';

export interface BudgetReading {
  readonly neurons: number;
  readonly quotaHit: boolean;
  readonly state: BudgetState;
}

interface UsageRow {
  readonly neurons: number;
  readonly quota_hit: number;
}

// Makes the day row if it is missing. A no-op when it exists, so concurrent
// callers cannot fail on the primary key.
function ensureDay(db: D1Database, day: string): D1PreparedStatement {
  return db
    .prepare('INSERT OR IGNORE INTO usage_daily (day, neurons, quota_hit) VALUES (?, 0, 0)')
    .bind(day);
}

/**
 * Adds to the day's Neuron total. The add is one `UPDATE ... SET neurons = neurons + ?`
 * so two requests racing on the same day never lose an add.
 */
export async function addNeurons(db: D1Database, day: string, neurons: number): Promise<void> {
  await db.batch([
    ensureDay(db, day),
    db.prepare('UPDATE usage_daily SET neurons = neurons + ? WHERE day = ?').bind(neurons, day),
  ]);
}

/** Flags the day as out of quota. Idempotent. Keeps the Neuron total. */
export async function markQuotaHit(db: D1Database, day: string): Promise<void> {
  await db.batch([
    ensureDay(db, day),
    db.prepare('UPDATE usage_daily SET quota_hit = 1 WHERE day = ?').bind(day),
  ]);
}

/** Reads the day's budget. A day with no row is `ok` at 0 Neurons, and no row is created. */
export async function readBudget(db: D1Database, day: string): Promise<BudgetReading> {
  const row = await db
    .prepare('SELECT neurons, quota_hit FROM usage_daily WHERE day = ?')
    .bind(day)
    .first<UsageRow>();
  const neurons = row?.neurons ?? 0;
  const quotaHit = (row?.quota_hit ?? 0) !== 0;
  return { neurons, quotaHit, state: budgetState(neurons, quotaHit) };
}
