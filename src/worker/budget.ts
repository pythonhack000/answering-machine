// Daily Neuron budget helpers (US-07, design 3). Pure: the clock comes in as an
// argument. The D1 reads and writes of `usage_daily` live in `db/usage.ts`.

// The Free plan allows 10 000 Neurons a day. These two lines sit below it so the
// estimate, which can run behind the real count, still leaves a margin.
/** From this estimate on, new calls and checks are refused and Haunt uses templates only. */
export const BUDGET_LOW = 8_000;
/** From this estimate on, nothing calls Whisper or the LLM any more. */
export const BUDGET_SPENT = 9_500;

/** Most LLM turns one Haunt may use (US-07.12). Past it the Worker uses fixed stall lines. */
export const HAUNT_MAX_MODEL_TURNS = 40;

export type BudgetState = 'ok' | 'low' | 'spent';

const MS_PER_DAY = 86_400_000;

/** A day is `spent` once the adapter has reported `quota`, whatever the estimate says. */
export function budgetState(estimate: number, quotaHit: boolean): BudgetState {
  if (quotaHit || estimate >= BUDGET_SPENT) return 'spent';
  if (estimate >= BUDGET_LOW) return 'low';
  return 'ok';
}

/** The UTC date, `YYYY-MM-DD`, which is the key of `usage_daily`. */
export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/** Whole seconds until the next UTC midnight, in (0, 86 400]. Rounds up, so a retry never comes early. */
export function secondsToUtcMidnight(nowMs: number): number {
  const intoDay = ((nowMs % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
  return Math.ceil((MS_PER_DAY - intoDay) / 1000);
}
