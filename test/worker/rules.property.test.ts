// @project core
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { inQuietHours, nextLocalMidnight, resolveRule } from '../../src/worker/rules';
import type { CallerRow, SettingsRow } from '../../src/worker/db/rows';
import type { QuietHours } from '../../src/shared/api';
import { RUNS } from '../core/helpers/fc-runs';

// W52 (US-10.1, 10.3). Properties of the pure rule helpers, with the shapes pinned in W51
// (`rules.test.ts`):
//
//   resolveRule(caller: CallerRow | null, settings: SettingsRow, nowMs: number): CallerRule
//   inQuietHours(nowMs: number, q: QuietHours): boolean
//   nextLocalMidnight(nowMs: number, tz: string): number
// All data is invented.

const HOUR = 3_600_000;
const opts = { numRuns: RUNS };

// ---------------------------------------------------------------------------
// Fixtures and arbitraries
// ---------------------------------------------------------------------------

function caller(over: Partial<CallerRow>): CallerRow {
  return {
    id: 'AAAAAAAAAAAAAAAAAAAAAA',
    name: 'Test Caller',
    device_hash: null,
    phone_hash: null,
    rule: 'answer',
    snooze_until: null,
    personal_greeting: null,
    haunt_enabled: null,
    created_at: 0,
    last_seen_at: null,
    ...over,
  };
}

function settings(defaultRule: SettingsRow['default_rule']): SettingsRow {
  return {
    id: 1,
    owner_lang: 'en',
    default_rule: defaultRule,
    haunt_enabled: 1,
    quiet_json: '{}',
    country_json: '{}',
    updated_at: 0,
  };
}

const defaultRuleArb = fc.constantFrom<SettingsRow['default_rule']>('answer', 'ignore', 'haunt');
const lockedRuleArb = fc.constantFrom<CallerRow['rule']>('ignore', 'never');

// Whole milliseconds, 1970 to about 2100.
const nowArb = fc.integer({ min: 0, max: 4_102_444_800_000 });
// Instants in 2020 to 2035, so every sampled zone has its real DST rules.
const localEraArb = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) });
const snoozeArb = fc.oneof(fc.constant(null), nowArb);

// Zones with no DST, whole-hour DST, half-hour offset and half-hour DST shifts.
const tzArb = fc.constantFrom(
  'UTC',
  'Asia/Dushanbe',
  'Asia/Kolkata',
  'Europe/London',
  'America/New_York',
  'Pacific/Auckland',
  'Australia/Lord_Howe',
);

const pad = (n: number): string => String(n).padStart(2, '0');
const hhmmArb = fc
  .tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
  .map(([h, m]) => `${pad(h)}:${pad(m)}`);

const quiet = (start: string, end: string, tz: string, enabled = true): QuietHours => ({
  enabled,
  start,
  end,
  tz,
});

// ---------------------------------------------------------------------------
// resolveRule
// ---------------------------------------------------------------------------

describe('resolveRule properties (US-10.1)', () => {
  it('a snooze never applies at or after its end: the result is the default rule', () => {
    fc.assert(
      fc.property(
        nowArb,
        fc.integer({ min: 0, max: 10_000_000_000_000 }),
        defaultRuleArb,
        (end, after, def) => {
          const c = caller({ rule: 'not_now', snooze_until: end });
          const result = resolveRule(c, settings(def), end + after);
          expect(result).not.toBe('not_now');
          expect(result).toBe(def);
        },
      ),
      opts,
    );
  });

  it('a snooze still applies before its end', () => {
    fc.assert(
      fc.property(
        nowArb,
        fc.integer({ min: 1, max: 10_000_000_000_000 }),
        defaultRuleArb,
        (now, ahead, def) => {
          const c = caller({ rule: 'not_now', snooze_until: now + ahead });
          expect(resolveRule(c, settings(def), now)).toBe('not_now');
        },
      ),
      opts,
    );
  });

  it('ignore and never never resolve to answer, whatever the snooze, default or time', () => {
    fc.assert(
      fc.property(lockedRuleArb, snoozeArb, defaultRuleArb, nowArb, (rule, snooze, def, now) => {
        const result = resolveRule(caller({ rule, snooze_until: snooze }), settings(def), now);
        expect(result).not.toBe('answer');
        expect(result).toBe(rule);
      }),
      opts,
    );
  });

  it('resolveRule does not change the caller row', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<CallerRow['rule']>('answer', 'ignore', 'haunt', 'not_now', 'never'),
        snoozeArb,
        defaultRuleArb,
        nowArb,
        (rule, snooze, def, now) => {
          const c = caller({ rule, snooze_until: snooze });
          const before = JSON.stringify(c);
          resolveRule(c, settings(def), now);
          expect(JSON.stringify(c)).toBe(before);
        },
      ),
      opts,
    );
  });
});

// ---------------------------------------------------------------------------
// inQuietHours
// ---------------------------------------------------------------------------

describe('inQuietHours properties (US-10.3)', () => {
  it('a midnight-crossing range and its swapped complement partition the day', () => {
    fc.assert(
      fc.property(hhmmArb, hhmmArb, tzArb, localEraArb, (a, b, tz, now) => {
        // Crossing means start is later in the day than end. Swapping gives the complement.
        const [start, end] = a > b ? [a, b] : [b, a];
        fc.pre(start !== end);
        const crossing = inQuietHours(now, quiet(start, end, tz));
        const complement = inQuietHours(now, quiet(end, start, tz));
        expect(crossing).not.toBe(complement);
      }),
      opts,
    );
  });

  it('any range with distinct start and end partitions the day with its swap', () => {
    fc.assert(
      fc.property(hhmmArb, hhmmArb, tzArb, localEraArb, (start, end, tz, now) => {
        fc.pre(start !== end);
        const forward = inQuietHours(now, quiet(start, end, tz));
        const swapped = inQuietHours(now, quiet(end, start, tz));
        expect(forward).not.toBe(swapped);
      }),
      opts,
    );
  });

  it('equal start and end is off at any instant, in any zone', () => {
    fc.assert(
      fc.property(hhmmArb, tzArb, localEraArb, (t, tz, now) => {
        expect(inQuietHours(now, quiet(t, t, tz))).toBe(false);
      }),
      opts,
    );
  });

  it('a disabled range is off at any instant', () => {
    fc.assert(
      fc.property(hhmmArb, hhmmArb, tzArb, localEraArb, (start, end, tz, now) => {
        expect(inQuietHours(now, quiet(start, end, tz, false))).toBe(false);
      }),
      opts,
    );
  });

  it('never throws and always returns a boolean', () => {
    fc.assert(
      fc.property(hhmmArb, hhmmArb, tzArb, nowArb, fc.boolean(), (start, end, tz, now, enabled) => {
        expect(typeof inQuietHours(now, quiet(start, end, tz, enabled))).toBe('boolean');
      }),
      opts,
    );
  });
});

// ---------------------------------------------------------------------------
// nextLocalMidnight
// ---------------------------------------------------------------------------

describe('nextLocalMidnight properties (US-10.3)', () => {
  it('is greater than now and at most 25 hours ahead', () => {
    fc.assert(
      fc.property(localEraArb, tzArb, (now, tz) => {
        const next = nextLocalMidnight(now, tz);
        expect(Number.isInteger(next)).toBe(true);
        expect(next).toBeGreaterThan(now);
        expect(next - now).toBeLessThanOrEqual(25 * HOUR);
      }),
      opts,
    );
  });

  it('holds at every millisecond near a UTC hour boundary, where local midnights fall', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: Date.UTC(2020, 0, 1) / HOUR, max: Date.UTC(2035, 0, 1) / HOUR }),
        fc.integer({ min: -2, max: 2 }),
        tzArb,
        (hourIndex, offsetMs, tz) => {
          const now = hourIndex * HOUR + offsetMs;
          const next = nextLocalMidnight(now, tz);
          expect(next).toBeGreaterThan(now);
          expect(next - now).toBeLessThanOrEqual(25 * HOUR);
        },
      ),
      opts,
    );
  });

  it('is stable inside one local day: asking at the returned midnight gives a later one', () => {
    fc.assert(
      fc.property(localEraArb, tzArb, (now, tz) => {
        const first = nextLocalMidnight(now, tz);
        const second = nextLocalMidnight(first, tz);
        expect(second).toBeGreaterThan(first);
        expect(second - first).toBeLessThanOrEqual(25 * HOUR);
      }),
      opts,
    );
  });
});
