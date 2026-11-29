// @project core
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { windowStart } from '../../src/worker/rate-limit';
import { RUNS } from '../core/helpers/fc-runs';

// W46 (US-06.7). Properties of the pure fixed-window helper:
//
//   windowStart(nowMs: number, windowMs: number): number
//
// The result is the start of the window that contains `nowMs`.

// Any instant from the epoch to about the year 2100, whole milliseconds.
const nowArb = fc.integer({ min: 0, max: 4_102_444_800_000 });

// Any positive whole-millisecond window up to one day, plus the real window
// sizes from the LIMITS table of US-06.3 (10 min, 15 min, 1 h).
const windowArb = fc.oneof(
  fc.integer({ min: 1, max: 86_400_000 }),
  fc.constantFrom(600_000, 900_000, 3_600_000),
);

const opts = { numRuns: RUNS };

describe('windowStart properties (US-06.7)', () => {
  it('is a multiple of the window size', () => {
    fc.assert(
      fc.property(nowArb, windowArb, (now, w) => {
        expect(windowStart(now, w) % w).toBe(0);
      }),
      opts,
    );
  });

  it('is not after now', () => {
    fc.assert(
      fc.property(nowArb, windowArb, (now, w) => {
        expect(windowStart(now, w)).toBeLessThanOrEqual(now);
      }),
      opts,
    );
  });

  it('is less than one window before now: now - result < w', () => {
    fc.assert(
      fc.property(nowArb, windowArb, (now, w) => {
        const diff = now - windowStart(now, w);
        expect(diff).toBeGreaterThanOrEqual(0);
        expect(diff).toBeLessThan(w);
      }),
      opts,
    );
  });

  it('is idempotent: the start of a window starts the same window', () => {
    fc.assert(
      fc.property(nowArb, windowArb, (now, w) => {
        const start = windowStart(now, w);
        expect(windowStart(start, w)).toBe(start);
      }),
      opts,
    );
  });

  it('gives the same start for every instant inside one window', () => {
    fc.assert(
      fc.property(nowArb, windowArb, fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }), (now, w, f) => {
        const start = windowStart(now, w);
        const inside = start + Math.floor(f * w);
        expect(windowStart(inside, w)).toBe(start);
      }),
      opts,
    );
  });

  it('is monotonic in now', () => {
    fc.assert(
      fc.property(nowArb, nowArb, windowArb, (a, b, w) => {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        expect(windowStart(lo, w)).toBeLessThanOrEqual(windowStart(hi, w));
      }),
      opts,
    );
  });
});
