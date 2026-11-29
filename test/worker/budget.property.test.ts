// @project core
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { budgetState, secondsToUtcMidnight } from '../../src/worker/budget';
import type { BudgetState } from '../../src/worker/budget';
import { RUNS } from '../core/helpers/fc-runs';

// W42 (US-07.3). Properties of the pure budget helpers, with the shapes pinned
// in W41 (`budget.test.ts`):
//
//   budgetState(estimate: number, quotaHit: boolean): 'ok' | 'low' | 'spent'
//   secondsToUtcMidnight(nowMs: number): number   // in (0, 86 400]

const RANK: Readonly<Record<BudgetState, number>> = { ok: 0, low: 1, spent: 2 };

// Neuron estimates are non-negative and may be fractional (`usage_daily.neurons`
// is REAL). The upper bound is far above BUDGET_SPENT.
const estimateArb = fc.double({ min: 0, max: 1_000_000, noNaN: true });

// Any instant from the epoch to about the year 2100, whole milliseconds.
const nowArb = fc.integer({ min: 0, max: 4_102_444_800_000 });

const opts = { numRuns: RUNS };

describe('budgetState properties (US-07.3)', () => {
  it('is monotonic in the estimate: ok <= low <= spent', () => {
    fc.assert(
      fc.property(estimateArb, estimateArb, (a, b) => {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        expect(RANK[budgetState(lo, false)]).toBeLessThanOrEqual(RANK[budgetState(hi, false)]);
      }),
      opts,
    );
  });

  it('returns one of the three states for any estimate', () => {
    fc.assert(
      fc.property(estimateArb, fc.boolean(), (estimate, quotaHit) => {
        expect(['ok', 'low', 'spent']).toContain(budgetState(estimate, quotaHit));
      }),
      opts,
    );
  });

  it('is spent whenever quotaHit is true, whatever the estimate', () => {
    fc.assert(
      fc.property(estimateArb, (estimate) => {
        expect(budgetState(estimate, true)).toBe('spent');
      }),
      opts,
    );
  });

  it('never gives a lower state with quotaHit than without it', () => {
    fc.assert(
      fc.property(estimateArb, (estimate) => {
        expect(RANK[budgetState(estimate, true)]).toBeGreaterThanOrEqual(
          RANK[budgetState(estimate, false)],
        );
      }),
      opts,
    );
  });
});

describe('secondsToUtcMidnight properties (US-07.3)', () => {
  it('is in (0, 86 400] for any instant', () => {
    fc.assert(
      fc.property(nowArb, (nowMs) => {
        const s = secondsToUtcMidnight(nowMs);
        expect(Number.isFinite(s)).toBe(true);
        expect(s).toBeGreaterThan(0);
        expect(s).toBeLessThanOrEqual(86_400);
      }),
      opts,
    );
  });

  it('is in (0, 86 400] at every millisecond near a UTC midnight', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 50_000 }),
        fc.integer({ min: -2_000, max: 2_000 }),
        (dayIndex, offsetMs) => {
          const s = secondsToUtcMidnight(dayIndex * 86_400_000 + offsetMs + 2_000);
          expect(s).toBeGreaterThan(0);
          expect(s).toBeLessThanOrEqual(86_400);
        },
      ),
      opts,
    );
  });
});
