// Daily housekeeping (US-30, privacy.md section 4, worker-api design 10).
// Every cut is computed from the `nowMs` argument, so tests inject the clock and
// this module never reads the system time (lint:worker).

import { RETENTION_DAYS } from '../shared/retention';
import { utcDay } from './budget';
import type { Log } from './log';

/** Most `calls` rows one DELETE statement removes, to stay inside the free D1 limits. */
export const RETENTION_BATCH = 500;

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// The longest rate-limit window is 1 h, so a window that started over 2 h ago has ended.
const RATE_LIMIT_KEEP_MS = 2 * HOUR_MS;
const USAGE_KEEP_MS = 7 * DAY_MS;
const DEFAULT_BUDGET_MS = 8_000;

export interface RetentionOptions {
  readonly batch?: number;
  readonly budgetMs?: number;
  /** Elapsed-time source for the budget. Without it the loop runs until no row is left. */
  readonly clock?: () => number;
  readonly log?: Log;
}

export interface RetentionCounts {
  readonly calls: number;
  readonly sessions: number;
  readonly rateLimit: number;
  readonly usageDaily: number;
  /** False when old `calls` rows are left, so the next run continues. */
  readonly done: boolean;
}

async function deleteCount(stmt: D1PreparedStatement): Promise<number> {
  const result = await stmt.run();
  return result.meta.changes;
}

// Oldest first, so a run cut short by the time budget leaves the newest rows for the next one.
function deleteBatch(db: D1Database, cutoff: number, batch: number): Promise<number> {
  return deleteCount(
    db
      .prepare(
        'DELETE FROM calls WHERE id IN (SELECT id FROM calls WHERE created_at < ?1 ORDER BY created_at LIMIT ?2)',
      )
      .bind(cutoff, batch),
  );
}

async function oldRowsLeft(db: D1Database, cutoff: number): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS one FROM calls WHERE created_at < ?1 LIMIT 1')
    .bind(cutoff)
    .first<{ one: number }>();
  return row !== null;
}

export async function runRetention(
  db: D1Database,
  nowMs: number,
  opts: RetentionOptions = {},
): Promise<RetentionCounts> {
  const batch = Math.max(1, Math.floor(opts.batch ?? RETENTION_BATCH));
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const clock = opts.clock;
  // Strict comparison below: a row exactly at the cutoff is kept.
  const cutoff = nowMs - RETENTION_DAYS * DAY_MS;

  let calls = 0;
  let done = true;
  const start = clock === undefined ? 0 : clock();
  for (;;) {
    const removed = await deleteBatch(db, cutoff, batch);
    calls += removed;
    if (removed < batch) break;
    if (clock !== undefined && clock() - start >= budgetMs) {
      done = !(await oldRowsLeft(db, cutoff));
      break;
    }
  }

  // The small tables are cleaned on every run, also when the time budget is spent.
  const sessions = await deleteCount(
    db.prepare('DELETE FROM sessions WHERE expires_at < ?1').bind(nowMs),
  );
  const rateLimit = await deleteCount(
    db.prepare('DELETE FROM rate_limit WHERE window_start < ?1').bind(nowMs - RATE_LIMIT_KEEP_MS),
  );
  const usageDaily = await deleteCount(
    db.prepare('DELETE FROM usage_daily WHERE day < ?1').bind(utcDay(nowMs - USAGE_KEEP_MS)),
  );

  const counts: RetentionCounts = { calls, sessions, rateLimit, usageDaily, done };
  opts.log?.('retention', { calls, sessions, rateLimit, usageDaily });
  return counts;
}
