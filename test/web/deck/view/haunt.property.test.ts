// Property 11: Haunt counter is capped, monotonic under elapsed time, and round-trips
// through its formatter (Requirements 9.11, 9.12, 9.18, 9.19, 9.20).
//
// Contract assumed from the design (Components and Interfaces, haunt.ts):
//   displayedHauntMs(serverHauntMs, elapsedSinceResponseMs) => number   (capped at 600 000)
//   formatHauntText(ms, i18n) => string                                 ("m:ss" in the template)
//   parseFormattedSeconds(text) => number                               (round-trip check)
// `i18n` is a lookup `(key, vars?) => string`. The fake echoes the key and the variables,
// so the tests can find the `m:ss` text without depending on the wording of any language.
// All values are invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { I18nKey } from '../../../../src/shared/i18n/index';
import {
  displayedHauntMs,
  formatHauntText,
  parseFormattedSeconds,
} from '../../../../src/web/deck/view/haunt';
import { RUNS } from '../helpers/arbitraries';

type Vars = Readonly<Record<string, string | number>>;

const CAP_MS = 600_000;

const fakeI18n = (key: I18nKey, vars?: Vars): string => {
  const parts = Object.entries(vars ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${String(v)}`);
  return `[${[key, ...parts].join('|')}]`;
};

// A template like the English one, to check the formatter fills the `{time}` slot only.
const templateI18n = (_key: I18nKey, vars?: Vars): string =>
  `You wasted ${String(vars?.['time'])} of a scammer's time`;

// Values above the cap and far beyond it are included on purpose: the server value may be
// stale or large, and the elapsed time keeps growing while a poll is delayed.
const arbMs: fc.Arbitrary<number> = fc.oneof(
  fc.integer({ min: 0, max: CAP_MS }),
  fc.integer({ min: 0, max: 10_000_000 }),
  fc.constantFrom(0, 1, 999, 1000, 1001, 59_999, 60_000, 599_999, CAP_MS, CAP_MS + 1),
);

const arbInRange: fc.Arbitrary<number> = fc.oneof(
  fc.integer({ min: 0, max: CAP_MS }),
  fc.constantFrom(0, 999, 1000, 59_999, 60_000, 372_000, 599_999, CAP_MS),
);

describe('Property 11: Haunt counter', () => {
  it('never exceeds 600 000 ms and is never negative', () => {
    fc.assert(
      fc.property(arbMs, arbMs, (server, elapsed) => {
        const shown = displayedHauntMs(server, elapsed);
        expect(shown).toBeGreaterThanOrEqual(0);
        expect(shown).toBeLessThanOrEqual(CAP_MS);
        expect(Number.isFinite(shown)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('does not decrease while the elapsed time grows and the server value stays the same', () => {
    fc.assert(
      fc.property(arbMs, arbMs, arbMs, (server, a, b) => {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        expect(displayedHauntMs(server, hi)).toBeGreaterThanOrEqual(displayedHauntMs(server, lo));
      }),
      { numRuns: RUNS },
    );
  });

  it('equals server plus elapsed below the cap, and replaces the old value on a new response', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 300_000 }),
        fc.integer({ min: 0, max: 299_999 }),
        fc.integer({ min: 0, max: 600_000 }),
        (server, elapsed, nextServer) => {
          expect(displayedHauntMs(server, elapsed)).toBe(server + elapsed);
          // A fresh response restarts the elapsed time at 0, so the server value is shown.
          expect(displayedHauntMs(nextServer, 0)).toBe(nextServer);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('formats as m:ss with seconds from 00 to 59 and no more than 10:00', () => {
    fc.assert(
      fc.property(arbMs, arbMs, (server, elapsed) => {
        const text = formatHauntText(displayedHauntMs(server, elapsed), templateI18n);
        const m = /(\d+):(\d{2})/.exec(text);
        expect(m).not.toBeNull();
        const minutes = Number(m?.[1]);
        const seconds = Number(m?.[2]);
        expect(seconds).toBeGreaterThanOrEqual(0);
        expect(seconds).toBeLessThanOrEqual(59);
        expect(minutes * 60 + seconds).toBeLessThanOrEqual(600);
      }),
      { numRuns: RUNS },
    );
  });

  it('round-trips: parsing the formatter output gives the input rounded down to a second', () => {
    fc.assert(
      fc.property(arbInRange, (ms) => {
        const seconds = parseFormattedSeconds(formatHauntText(ms, templateI18n));
        expect(seconds).toBe(Math.floor(ms / 1000));
      }),
      { numRuns: RUNS },
    );
  });

  it('passes the deck_haunt_counter key and a single `time` variable to the lookup', () => {
    fc.assert(
      fc.property(arbInRange, (ms) => {
        const text = formatHauntText(ms, fakeI18n);
        expect(text).toMatch(/^\[deck_haunt_counter\|time=\d+:\d{2}\]$/);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('haunt counter examples', () => {
  it('shows the server value when no time has elapsed', () => {
    expect(displayedHauntMs(372_000, 0)).toBe(372_000);
  });

  it('adds the elapsed time to the server value', () => {
    expect(displayedHauntMs(372_000, 4_000)).toBe(376_000);
  });

  it('caps at 600 000 ms', () => {
    expect(displayedHauntMs(599_000, 5_000)).toBe(CAP_MS);
    expect(displayedHauntMs(CAP_MS, 0)).toBe(CAP_MS);
    expect(displayedHauntMs(9_999_999, 9_999_999)).toBe(CAP_MS);
  });

  it('formats 6:12 for 372 000 ms', () => {
    expect(formatHauntText(372_000, fakeI18n)).toBe('[deck_haunt_counter|time=6:12]');
    expect(formatHauntText(372_000, templateI18n)).toBe("You wasted 6:12 of a scammer's time");
  });

  it('formats the edges', () => {
    expect(formatHauntText(0, fakeI18n)).toBe('[deck_haunt_counter|time=0:00]');
    expect(formatHauntText(999, fakeI18n)).toBe('[deck_haunt_counter|time=0:00]');
    expect(formatHauntText(1_000, fakeI18n)).toBe('[deck_haunt_counter|time=0:01]');
    expect(formatHauntText(59_999, fakeI18n)).toBe('[deck_haunt_counter|time=0:59]');
    expect(formatHauntText(60_000, fakeI18n)).toBe('[deck_haunt_counter|time=1:00]');
    expect(formatHauntText(CAP_MS, fakeI18n)).toBe('[deck_haunt_counter|time=10:00]');
  });

  it('parses the formatted text back to whole seconds', () => {
    expect(parseFormattedSeconds('You wasted 6:12 of a scammer\'s time')).toBe(372);
    expect(parseFormattedSeconds('0:00')).toBe(0);
    expect(parseFormattedSeconds('10:00')).toBe(600);
  });
});
