// @project core
import { describe, expect, it } from 'vitest';
import { inQuietHours, nextLocalMidnight, resolveRule } from '../../src/worker/rules';
import type { CallerRow, SettingsRow } from '../../src/worker/db/rows';
import type { QuietHours } from '../../src/shared/api';

// W51 (US-10.1, 10.3, US-25.2, design 3). Pins the shape of rules.ts (W53):
//
//   resolveRule(caller: CallerRow | null, settings: SettingsRow, nowMs: number): CallerRule
//   inQuietHours(nowMs: number, q: QuietHours): boolean
//   nextLocalMidnight(nowMs: number, tz: string): number   // strictly after nowMs, ms UTC
//
// Rules pinned here:
// - No caller row: the settings default rule.
// - `not_now` is a snooze. While `snooze_until` is null (until cleared) or in the future it stays
//   `not_now`. At `snooze_until` and after, the caller counts as the settings default rule.
// - Every other caller rule (answer, ignore, haunt, never) is returned as stored. A leftover
//   `snooze_until` on those rows changes nothing.
// - Quiet hours: start inclusive, end exclusive, a range may cross midnight, equal start and
//   end is off, a disabled flag is off. Local time comes from `tz`, so DST days follow the zone.
// All data is invented.

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const HOUR = 3_600_000;

function caller(over: Partial<CallerRow> = {}): CallerRow {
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

function settings(defaultRule: SettingsRow['default_rule'] = 'answer'): SettingsRow {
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

function quiet(start: string, end: string, tz: string, enabled = true): QuietHours {
  return { enabled, start, end, tz };
}

const utc = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0): number =>
  Date.UTC(y, mo - 1, d, h, mi, s, ms);

// ---------------------------------------------------------------------------
// resolveRule
// ---------------------------------------------------------------------------

describe('resolveRule: no caller', () => {
  it('gives the settings default rule', () => {
    expect(resolveRule(null, settings('answer'), NOW)).toBe('answer');
    expect(resolveRule(null, settings('ignore'), NOW)).toBe('ignore');
    expect(resolveRule(null, settings('haunt'), NOW)).toBe('haunt');
  });
});

describe('resolveRule: not_now', () => {
  it('stays not_now while the snooze is in the future', () => {
    const c = caller({ rule: 'not_now', snooze_until: NOW + HOUR });
    expect(resolveRule(c, settings('answer'), NOW)).toBe('not_now');
  });

  it('stays not_now one millisecond before the end', () => {
    const c = caller({ rule: 'not_now', snooze_until: NOW + 1 });
    expect(resolveRule(c, settings('answer'), NOW)).toBe('not_now');
  });

  it('gives the default rule exactly at the end', () => {
    const c = caller({ rule: 'not_now', snooze_until: NOW });
    expect(resolveRule(c, settings('answer'), NOW)).toBe('answer');
    expect(resolveRule(c, settings('haunt'), NOW)).toBe('haunt');
    expect(resolveRule(c, settings('ignore'), NOW)).toBe('ignore');
  });

  it('gives the default rule after the end', () => {
    const c = caller({ rule: 'not_now', snooze_until: NOW - 1 });
    expect(resolveRule(c, settings('haunt'), NOW)).toBe('haunt');
    const old = caller({ rule: 'not_now', snooze_until: NOW - 30 * 24 * HOUR });
    expect(resolveRule(old, settings('answer'), NOW)).toBe('answer');
  });

  it('stays not_now when the snooze is null (until cleared), at any time', () => {
    const c = caller({ rule: 'not_now', snooze_until: null });
    expect(resolveRule(c, settings('answer'), NOW)).toBe('not_now');
    expect(resolveRule(c, settings('haunt'), 0)).toBe('not_now');
    expect(resolveRule(c, settings('answer'), Number.MAX_SAFE_INTEGER)).toBe('not_now');
  });

  it('does not rewrite the caller row', () => {
    const c = caller({ rule: 'not_now', snooze_until: NOW - 1 });
    resolveRule(c, settings('answer'), NOW);
    expect(c.rule).toBe('not_now');
    expect(c.snooze_until).toBe(NOW - 1);
  });
});

describe('resolveRule: other caller rules stay as stored', () => {
  it('ignore stays ignore, whatever the default', () => {
    const c = caller({ rule: 'ignore' });
    expect(resolveRule(c, settings('answer'), NOW)).toBe('ignore');
    expect(resolveRule(c, settings('haunt'), NOW)).toBe('ignore');
  });

  it('never stays never, whatever the default', () => {
    const c = caller({ rule: 'never' });
    expect(resolveRule(c, settings('answer'), NOW)).toBe('never');
    expect(resolveRule(c, settings('haunt'), NOW)).toBe('never');
  });

  it('ignore and never stay with a snooze time in the past', () => {
    expect(resolveRule(caller({ rule: 'ignore', snooze_until: NOW - HOUR }), settings('answer'), NOW)).toBe(
      'ignore',
    );
    expect(resolveRule(caller({ rule: 'never', snooze_until: NOW - HOUR }), settings('answer'), NOW)).toBe(
      'never',
    );
  });

  it('answer and haunt on a caller override the settings default', () => {
    expect(resolveRule(caller({ rule: 'answer' }), settings('ignore'), NOW)).toBe('answer');
    expect(resolveRule(caller({ rule: 'haunt' }), settings('answer'), NOW)).toBe('haunt');
  });
});

// ---------------------------------------------------------------------------
// inQuietHours
// ---------------------------------------------------------------------------

// Asia/Dushanbe is UTC+5 all year, so local time is easy to read off.
const DUSHANBE = 'Asia/Dushanbe';

describe('inQuietHours: simple range (09:00 to 17:00, Asia/Dushanbe)', () => {
  const q = quiet('09:00', '17:00', DUSHANBE);

  it('is on in the middle of the range', () => {
    expect(inQuietHours(utc(2026, 11, 15, 7, 0), q)).toBe(true); // 12:00 local
  });

  it('is off outside the range', () => {
    expect(inQuietHours(utc(2026, 11, 15, 2, 0), q)).toBe(false); // 07:00 local
    expect(inQuietHours(utc(2026, 11, 15, 15, 0), q)).toBe(false); // 20:00 local
  });

  it('includes the start: 09:00 local is on, one ms earlier is off', () => {
    expect(inQuietHours(utc(2026, 11, 15, 4, 0), q)).toBe(true);
    expect(inQuietHours(utc(2026, 11, 15, 4, 0, 0, 0) - 1, q)).toBe(false);
  });

  it('excludes the end: 17:00 local is off, one ms earlier is on', () => {
    expect(inQuietHours(utc(2026, 11, 15, 12, 0), q)).toBe(false);
    expect(inQuietHours(utc(2026, 11, 15, 12, 0) - 1, q)).toBe(true);
  });

  it('reads the local time from tz, not from UTC', () => {
    // 04:00 UTC is 09:00 in Dushanbe but 04:00 in UTC itself.
    expect(inQuietHours(utc(2026, 11, 15, 4, 0), quiet('09:00', '17:00', 'UTC'))).toBe(false);
    expect(inQuietHours(utc(2026, 11, 15, 4, 0), q)).toBe(true);
  });
});

describe('inQuietHours: range crossing midnight (22:00 to 07:00, Asia/Dushanbe)', () => {
  const q = quiet('22:00', '07:00', DUSHANBE);

  it('is on late in the evening and early in the morning', () => {
    expect(inQuietHours(utc(2026, 11, 15, 18, 0), q)).toBe(true); // 23:00 local
    expect(inQuietHours(utc(2026, 11, 15, 19, 0), q)).toBe(true); // 00:00 local
    expect(inQuietHours(utc(2026, 11, 15, 0, 0), q)).toBe(true); // 05:00 local
  });

  it('is off during the day', () => {
    expect(inQuietHours(utc(2026, 11, 15, 7, 0), q)).toBe(false); // 12:00 local
    expect(inQuietHours(utc(2026, 11, 15, 14, 0), q)).toBe(false); // 19:00 local
  });

  it('includes the start 22:00 local and excludes the end 07:00 local', () => {
    expect(inQuietHours(utc(2026, 11, 15, 17, 0), q)).toBe(true); // 22:00 local
    expect(inQuietHours(utc(2026, 11, 15, 17, 0) - 1, q)).toBe(false); // 21:59:59.999
    expect(inQuietHours(utc(2026, 11, 15, 2, 0), q)).toBe(false); // 07:00 local
    expect(inQuietHours(utc(2026, 11, 15, 2, 0) - 1, q)).toBe(true); // 06:59:59.999
  });

  it('treats 00:00 local as inside', () => {
    expect(inQuietHours(utc(2026, 11, 14, 19, 0), q)).toBe(true);
  });
});

describe('inQuietHours: a range that starts at midnight', () => {
  it('00:00 to 06:00 is on at 00:00 and off at 06:00 local', () => {
    const q = quiet('00:00', '06:00', DUSHANBE);
    expect(inQuietHours(utc(2026, 11, 14, 19, 0), q)).toBe(true); // 00:00 local
    expect(inQuietHours(utc(2026, 11, 14, 19, 0) - 1, q)).toBe(false); // 23:59:59.999 local
    expect(inQuietHours(utc(2026, 11, 15, 1, 0), q)).toBe(false); // 06:00 local
  });
});

describe('inQuietHours: equal start and end is off', () => {
  it('is off at the start time and at any other time', () => {
    const q = quiet('08:00', '08:00', DUSHANBE);
    expect(inQuietHours(utc(2026, 11, 15, 3, 0), q)).toBe(false); // 08:00 local
    expect(inQuietHours(utc(2026, 11, 15, 12, 0), q)).toBe(false);
    expect(inQuietHours(utc(2026, 11, 15, 23, 0), q)).toBe(false);
  });

  it('is off for 00:00 to 00:00 too', () => {
    const q = quiet('00:00', '00:00', DUSHANBE);
    expect(inQuietHours(utc(2026, 11, 14, 19, 0), q)).toBe(false);
    expect(inQuietHours(utc(2026, 11, 15, 7, 0), q)).toBe(false);
  });
});

describe('inQuietHours: disabled flag', () => {
  it('is off when enabled is false, even inside the range', () => {
    const q = quiet('09:00', '17:00', DUSHANBE, false);
    expect(inQuietHours(utc(2026, 11, 15, 7, 0), q)).toBe(false);
  });

  it('is off when disabled for a midnight-crossing range too', () => {
    const q = quiet('22:00', '07:00', DUSHANBE, false);
    expect(inQuietHours(utc(2026, 11, 15, 19, 0), q)).toBe(false);
  });
});

describe('inQuietHours: DST change days in Europe/London', () => {
  // 2026-03-29: clocks go forward at 01:00 UTC (01:00 GMT becomes 02:00 BST).
  // 2026-10-25: clocks go back at 01:00 UTC (02:00 BST becomes 01:00 GMT).
  const LONDON = 'Europe/London';

  it('spring forward: 22:00 to 07:00 ends at 06:00 UTC, which is 07:00 BST', () => {
    const q = quiet('22:00', '07:00', LONDON);
    expect(inQuietHours(utc(2026, 3, 29, 0, 30), q)).toBe(true); // 00:30 GMT
    expect(inQuietHours(utc(2026, 3, 29, 5, 59, 59, 999), q)).toBe(true); // 06:59:59.999 BST
    expect(inQuietHours(utc(2026, 3, 29, 6, 0), q)).toBe(false); // 07:00 BST, end excluded
  });

  it('spring forward: the skipped hour. 01:00 to 03:00 local covers 01:00 to 02:00 UTC', () => {
    const q = quiet('01:00', '03:00', LONDON);
    expect(inQuietHours(utc(2026, 3, 29, 0, 59, 59, 999), q)).toBe(false); // 00:59:59.999 GMT
    expect(inQuietHours(utc(2026, 3, 29, 1, 0), q)).toBe(true); // 02:00 BST
    expect(inQuietHours(utc(2026, 3, 29, 1, 59, 59, 999), q)).toBe(true); // 02:59:59.999 BST
    expect(inQuietHours(utc(2026, 3, 29, 2, 0), q)).toBe(false); // 03:00 BST
  });

  it('spring forward: the day before and the day after use their own offset', () => {
    const q = quiet('22:00', '07:00', LONDON);
    expect(inQuietHours(utc(2026, 3, 28, 6, 59), q)).toBe(true); // 06:59 GMT
    expect(inQuietHours(utc(2026, 3, 28, 7, 0), q)).toBe(false); // 07:00 GMT
    expect(inQuietHours(utc(2026, 3, 30, 5, 59), q)).toBe(true); // 06:59 BST
    expect(inQuietHours(utc(2026, 3, 30, 6, 0), q)).toBe(false); // 07:00 BST
  });

  it('fall back: 01:00 to 02:00 local happens twice, and both passes are on', () => {
    const q = quiet('01:00', '02:00', LONDON);
    expect(inQuietHours(utc(2026, 10, 24, 23, 59, 59, 999), q)).toBe(false); // 00:59:59.999 BST
    expect(inQuietHours(utc(2026, 10, 25, 0, 0), q)).toBe(true); // 01:00 BST, first pass
    expect(inQuietHours(utc(2026, 10, 25, 0, 30), q)).toBe(true); // 01:30 BST
    expect(inQuietHours(utc(2026, 10, 25, 1, 0), q)).toBe(true); // 01:00 GMT, second pass
    expect(inQuietHours(utc(2026, 10, 25, 1, 59, 59, 999), q)).toBe(true); // 01:59:59.999 GMT
    expect(inQuietHours(utc(2026, 10, 25, 2, 0), q)).toBe(false); // 02:00 GMT
  });

  it('fall back: 22:00 to 07:00 ends at 07:00 UTC, which is 07:00 GMT', () => {
    const q = quiet('22:00', '07:00', LONDON);
    expect(inQuietHours(utc(2026, 10, 25, 6, 59, 59, 999), q)).toBe(true);
    expect(inQuietHours(utc(2026, 10, 25, 7, 0), q)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// nextLocalMidnight
// ---------------------------------------------------------------------------

describe('nextLocalMidnight: Asia/Dushanbe (UTC+5, no DST)', () => {
  it('gives the next 00:00 local, which is 19:00 UTC', () => {
    // 2026-11-15 12:00 UTC is 17:00 local. Next local midnight is 2026-11-16 00:00 +05.
    expect(nextLocalMidnight(utc(2026, 11, 15, 12, 0), DUSHANBE)).toBe(utc(2026, 11, 15, 19, 0));
  });

  it('just after local midnight gives a full day ahead', () => {
    // 2026-11-15 19:00:01 UTC is 00:00:01 local on the 16th.
    expect(nextLocalMidnight(utc(2026, 11, 15, 19, 0, 1), DUSHANBE)).toBe(utc(2026, 11, 16, 19, 0));
  });

  it('exactly at local midnight gives the following midnight, not now', () => {
    const midnight = utc(2026, 11, 15, 19, 0);
    expect(nextLocalMidnight(midnight, DUSHANBE)).toBe(midnight + 24 * HOUR);
  });

  it('one ms before local midnight gives that midnight', () => {
    const midnight = utc(2026, 11, 15, 19, 0);
    expect(nextLocalMidnight(midnight - 1, DUSHANBE)).toBe(midnight);
  });

  it('uses the local date, not the UTC date', () => {
    // 2026-11-15 22:00 UTC is already 03:00 local on the 16th. Next midnight is the 17th 00:00 local.
    expect(nextLocalMidnight(utc(2026, 11, 15, 22, 0), DUSHANBE)).toBe(utc(2026, 11, 16, 19, 0));
  });

  it('crosses a month and a year end', () => {
    expect(nextLocalMidnight(utc(2026, 12, 31, 12, 0), DUSHANBE)).toBe(utc(2026, 12, 31, 19, 0));
    expect(nextLocalMidnight(utc(2026, 12, 31, 20, 0), DUSHANBE)).toBe(utc(2027, 1, 1, 19, 0));
  });
});

describe('nextLocalMidnight: Europe/London', () => {
  const LONDON = 'Europe/London';

  it('in winter (GMT) local midnight is 00:00 UTC', () => {
    expect(nextLocalMidnight(utc(2026, 11, 15, 12, 0), LONDON)).toBe(utc(2026, 11, 16, 0, 0));
  });

  it('in summer (BST) local midnight is 23:00 UTC the evening before', () => {
    expect(nextLocalMidnight(utc(2026, 6, 15, 12, 0), LONDON)).toBe(utc(2026, 6, 15, 23, 0));
  });

  it('on the spring-forward day the local day is 23 hours long', () => {
    // From 2026-03-29 00:00 GMT to 2026-03-30 00:00 BST (= 2026-03-29 23:00 UTC).
    const start = utc(2026, 3, 29, 0, 0);
    const next = nextLocalMidnight(start, LONDON);
    expect(next).toBe(utc(2026, 3, 29, 23, 0));
    expect(next - start).toBe(23 * HOUR);
  });

  it('on the fall-back day the local day is 25 hours long', () => {
    // From 2026-10-25 00:00 BST (= 2026-10-24 23:00 UTC) to 2026-10-26 00:00 GMT.
    const start = utc(2026, 10, 24, 23, 0);
    const next = nextLocalMidnight(start, LONDON);
    expect(next).toBe(utc(2026, 10, 26, 0, 0));
    expect(next - start).toBe(25 * HOUR);
  });

  it('is strictly after now at the exact boundary', () => {
    const midnight = utc(2026, 11, 15, 0, 0);
    expect(nextLocalMidnight(midnight, LONDON)).toBe(midnight + 24 * HOUR);
  });
});
