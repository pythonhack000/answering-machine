// Property 4 (Requirements 3.1, 3.10): the unread count is the number of tracks with
// `read === false`, capped at 999. `formatCounterDigits` turns a count into the three
// digits shown on the counter, zero padded, and caps at 999 too.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { TrackSummary } from '../../../../src/shared/api';
import {
  formatCounterDigits,
  unreadCount,
} from '../../../../src/web/deck/view/unread-count';
import { arbTrackList, arbTrackSummary, RUNS } from '../helpers/arbitraries';

function withRead(base: TrackSummary, read: boolean, id: string): TrackSummary {
  return { ...base, read, id };
}

describe('Property 4: unread count is capped and exact', () => {
  it('equals the number of unread tracks, capped at 999, and stays in 0 to 999', () => {
    fc.assert(
      fc.property(arbTrackList, (tracks) => {
        const expected = Math.min(tracks.filter((t) => !t.read).length, 999);
        const n = unreadCount(tracks);
        expect(n).toBe(expected);
        expect(Number.isInteger(n)).toBe(true);
        expect(n).toBeGreaterThanOrEqual(0);
        expect(n).toBeLessThanOrEqual(999);
      }),
      { numRuns: RUNS },
    );
  });

  it('is capped for long lists of unread tracks', () => {
    fc.assert(
      fc.property(arbTrackSummary, fc.integer({ min: 999, max: 1300 }), (base, size) => {
        const tracks = Array.from({ length: size }, (_, i) => withRead(base, false, `t${i}`));
        expect(unreadCount(tracks)).toBe(999);
      }),
      { numRuns: Math.min(RUNS, 50) },
    );
  });

  it('is exact below the cap for any mix of read and unread tracks', () => {
    fc.assert(
      fc.property(arbTrackSummary, fc.array(fc.boolean(), { maxLength: 200 }), (base, flags) => {
        const tracks = flags.map((read, i) => withRead(base, read, `t${i}`));
        expect(unreadCount(tracks)).toBe(flags.filter((read) => !read).length);
      }),
      { numRuns: RUNS },
    );
  });

  it('does not change when the order of the tracks changes', () => {
    fc.assert(
      fc.property(arbTrackList, (tracks) => {
        expect(unreadCount([...tracks].reverse())).toBe(unreadCount(tracks));
      }),
      { numRuns: RUNS },
    );
  });

  it('never goes down when an unread track is added', () => {
    fc.assert(
      fc.property(arbTrackList, arbTrackSummary, (tracks, extra) => {
        const more = [...tracks, { ...extra, read: false }];
        expect(unreadCount(more)).toBeGreaterThanOrEqual(unreadCount(tracks));
      }),
      { numRuns: RUNS },
    );
  });

  it('is 0 for an empty list and for a list of read tracks', () => {
    expect(unreadCount([])).toBe(0);
    fc.assert(
      fc.property(arbTrackList, (tracks) => {
        expect(unreadCount(tracks.map((t) => ({ ...t, read: true })))).toBe(0);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('formatCounterDigits', () => {
  it('pads 0 to three digits', () => {
    expect(formatCounterDigits(0)).toEqual(['0', '0', '0']);
  });

  it('pads 7 to three digits', () => {
    expect(formatCounterDigits(7)).toEqual(['0', '0', '7']);
  });

  it('shows 999 as it is', () => {
    expect(formatCounterDigits(999)).toEqual(['9', '9', '9']);
  });

  it('caps 1200 at 999', () => {
    expect(formatCounterDigits(1200)).toEqual(['9', '9', '9']);
  });

  it('splits two and three digit counts into hundreds, tens and ones', () => {
    expect(formatCounterDigits(42)).toEqual(['0', '4', '2']);
    expect(formatCounterDigits(100)).toEqual(['1', '0', '0']);
  });

  it('always returns three single digits that read back as the capped count', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 5000 }), (count) => {
        const digits = formatCounterDigits(count);
        expect(digits).toHaveLength(3);
        for (const d of digits) expect(d).toMatch(/^[0-9]$/);
        expect(Number(digits.join(''))).toBe(Math.min(count, 999));
      }),
      { numRuns: RUNS },
    );
  });

  it('agrees with unreadCount for any list', () => {
    fc.assert(
      fc.property(arbTrackList, (tracks) => {
        expect(Number(formatCounterDigits(unreadCount(tracks)).join(''))).toBe(
          unreadCount(tracks),
        );
      }),
      { numRuns: RUNS },
    );
  });
});
