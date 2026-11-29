import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { nextFallback, pickStall } from '../../src/core/machine/fallback';
import { DEFAULT_LIMITS } from '../../src/core/limits';
import type { FallbackKey } from '../../src/core/types';
import { RUNS } from './helpers/fc-runs';

describe('nextFallback', () => {
  it('starts with ask_who when nothing is used', () => {
    expect(nextFallback([])).toBe('ask_who');
  });

  it('returns ask_reason after ask_who', () => {
    expect(nextFallback(['ask_who'])).toBe('ask_reason');
  });

  it('returns ask_more after ask_who and ask_reason', () => {
    expect(nextFallback(['ask_who', 'ask_reason'])).toBe('ask_more');
  });

  it('returns null after all three are used', () => {
    expect(nextFallback(['ask_who', 'ask_reason', 'ask_more'])).toBeNull();
  });

  it('walks the whole list in order, then stops', () => {
    const used: FallbackKey[] = [];
    const seen: Array<FallbackKey | null> = [];
    for (let i = 0; i < 4; i += 1) {
      const key = nextFallback(used);
      seen.push(key);
      if (key !== null) used.push(key);
    }
    expect(seen).toEqual(['ask_who', 'ask_reason', 'ask_more', null]);
  });

  it('never returns ask_number for any prefix of used keys', () => {
    const all: FallbackKey[] = ['ask_who', 'ask_reason', 'ask_more'];
    for (let n = 0; n <= all.length; n += 1) {
      expect(nextFallback(all.slice(0, n)) as string | null).not.toBe('ask_number');
    }
  });
});

describe('pickStall', () => {
  it('returns an index in [0, count) for a few fixed seeds', () => {
    for (const seed of [0, 1, 7, 11, 12, 999, 123_456_789]) {
      const idx = pickStall(seed, null, DEFAULT_LIMITS.stallCount);
      expect(Number.isInteger(idx)).toBe(true);
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(idx).toBeLessThan(DEFAULT_LIMITS.stallCount);
    }
  });

  it('differs from the last stall when count is 2', () => {
    expect(pickStall(0, 0, 2)).toBe(1);
    expect(pickStall(0, 1, 2)).toBe(0);
  });

  it('returns 0 when count is 1', () => {
    expect(pickStall(5, null, 1)).toBe(0);
    expect(pickStall(5, 0, 1)).toBe(0);
  });

  it('is deterministic for the same inputs', () => {
    expect(pickStall(42, 3, 12)).toBe(pickStall(42, 3, 12));
  });

  // P-H9
  it('P-H9: stays in [0, count) and differs from last when count > 1', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2_147_483_647 }),
        fc.integer({ min: 1, max: 50 }),
        fc.option(fc.nat(), { nil: null }),
        (seed, count, lastRaw) => {
          const last = lastRaw === null ? null : lastRaw % count;
          const idx = pickStall(seed, last, count);
          expect(Number.isInteger(idx)).toBe(true);
          expect(idx).toBeGreaterThanOrEqual(0);
          expect(idx).toBeLessThan(count);
          if (count > 1) expect(idx).not.toBe(last);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('P-H9: also holds for negative seeds', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -2_147_483_648, max: -1 }),
        fc.integer({ min: 2, max: 50 }),
        fc.nat(),
        (seed, count, lastRaw) => {
          const last = lastRaw % count;
          const idx = pickStall(seed, last, count);
          expect(idx).toBeGreaterThanOrEqual(0);
          expect(idx).toBeLessThan(count);
          expect(idx).not.toBe(last);
        },
      ),
      { numRuns: RUNS },
    );
  });
});
