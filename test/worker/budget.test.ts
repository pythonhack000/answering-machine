// @project core
import { describe, expect, it } from 'vitest';
import {
  BUDGET_LOW,
  BUDGET_SPENT,
  budgetState,
  secondsToUtcMidnight,
  utcDay,
} from '../../src/worker/budget';

// W41 (US-07.2, 07.3, 07.10, design 3). Pins the shape of budget.ts (W43):
//
//   BUDGET_LOW = 8_000, BUDGET_SPENT = 9_500
//   budgetState(estimate: number, quotaHit: boolean): 'ok' | 'low' | 'spent'
//   utcDay(nowMs: number): string                 // YYYY-MM-DD, UTC
//   secondsToUtcMidnight(nowMs: number): number   // in (0, 86 400]
//
// Whole-second instants only, so the tests do not depend on how the
// implementation rounds a fractional second.

const at = (h: number, m: number, s: number, day = 15): number =>
  Date.UTC(2026, 10, day, h, m, s);

describe('budget constants', () => {
  it('start at 8 000 and 9 500 (US-07.2)', () => {
    expect(BUDGET_LOW).toBe(8_000);
    expect(BUDGET_SPENT).toBe(9_500);
  });
});

describe('budgetState', () => {
  it('is ok at 0', () => {
    expect(budgetState(0, false)).toBe('ok');
  });

  it('is ok at 7 999, one below BUDGET_LOW', () => {
    expect(budgetState(7_999, false)).toBe('ok');
  });

  it('is low at exactly 8 000', () => {
    expect(budgetState(8_000, false)).toBe('low');
  });

  it('is low at 9 499, one below BUDGET_SPENT', () => {
    expect(budgetState(9_499, false)).toBe('low');
  });

  it('is spent at exactly 9 500', () => {
    expect(budgetState(9_500, false)).toBe('spent');
  });

  it('stays spent above 9 500', () => {
    expect(budgetState(10_000, false)).toBe('spent');
    expect(budgetState(1_000_000, false)).toBe('spent');
  });

  it('is spent with quotaHit, even at 0', () => {
    expect(budgetState(0, true)).toBe('spent');
  });

  it('is spent with quotaHit at every boundary', () => {
    for (const n of [7_999, 8_000, 9_499, 9_500]) {
      expect(budgetState(n, true)).toBe('spent');
    }
  });
});

describe('utcDay', () => {
  it('formats the UTC date as YYYY-MM-DD', () => {
    expect(utcDay(at(12, 0, 0))).toBe('2026-11-15');
  });

  it('is the same day at 00:00:00 and at 23:59:59', () => {
    expect(utcDay(at(0, 0, 0))).toBe('2026-11-15');
    expect(utcDay(at(23, 59, 59))).toBe('2026-11-15');
  });

  it('changes the day one second after 23:59:59', () => {
    expect(utcDay(at(23, 59, 59) + 1_000)).toBe('2026-11-16');
  });

  it('changes the day one millisecond before midnight and at midnight', () => {
    const midnight = at(0, 0, 0, 16);
    expect(utcDay(midnight - 1)).toBe('2026-11-15');
    expect(utcDay(midnight)).toBe('2026-11-16');
  });

  it('rolls over a month and a year end', () => {
    expect(utcDay(Date.UTC(2026, 10, 30, 23, 59, 59) + 1_000)).toBe('2026-12-01');
    expect(utcDay(Date.UTC(2026, 11, 31, 23, 59, 59) + 1_000)).toBe('2027-01-01');
  });

  it('handles the Unix epoch', () => {
    expect(utcDay(0)).toBe('1970-01-01');
  });
});

describe('secondsToUtcMidnight', () => {
  it('is a full day at 00:00:00 (never 0)', () => {
    expect(secondsToUtcMidnight(at(0, 0, 0))).toBe(86_400);
  });

  it('is 1 at 23:59:59', () => {
    expect(secondsToUtcMidnight(at(23, 59, 59))).toBe(1);
  });

  it('is 43 200 at 12:00:00', () => {
    expect(secondsToUtcMidnight(at(12, 0, 0))).toBe(43_200);
  });

  it('is 3 600 at 23:00:00 and 86 399 at 00:00:01', () => {
    expect(secondsToUtcMidnight(at(23, 0, 0))).toBe(3_600);
    expect(secondsToUtcMidnight(at(0, 0, 1))).toBe(86_399);
  });

  it('does not depend on the day', () => {
    expect(secondsToUtcMidnight(at(12, 0, 0, 1))).toBe(43_200);
    expect(secondsToUtcMidnight(at(12, 0, 0, 30))).toBe(43_200);
  });
});
