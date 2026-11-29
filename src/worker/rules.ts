// Pure rule helpers: caller rule resolution, quiet hours and the next local midnight
// (US-10.1, US-10.3, US-25.2, worker-api design 3). No I/O. Time comes in as an argument.
// Local time comes from Intl.DateTimeFormat in the owner's IANA zone, so DST days follow the zone.

import type { CallerRule } from '../core';
import type { QuietHours } from '../shared/api';
import type { CallerRow, SettingsRow } from './db/rows';

const DAY_MS = 86_400_000;
// A local day is at most 25 h long in real zones. The extra hour is slack for the search bound.
const SEARCH_SPAN_MS = 27 * 3_600_000;

/**
 * The rule that applies to a caller at `nowMs`.
 * A `not_now` snooze that has ended counts as the owner's default rule. The row is not rewritten.
 * A null `snooze_until` on `not_now` means "until cleared". Other rules are returned as stored.
 */
export function resolveRule(
  caller: CallerRow | null,
  settings: SettingsRow,
  nowMs: number,
): CallerRule {
  if (caller === null) return settings.default_rule;
  if (caller.rule !== 'not_now') return caller.rule;
  if (caller.snooze_until === null || caller.snooze_until > nowMs) return 'not_now';
  return settings.default_rule;
}

// ---------------------------------------------------------------------------
// Local time through Intl
// ---------------------------------------------------------------------------

interface LocalParts {
  readonly dayNumber: number; // local calendar day as days since 1970-01-01
  readonly minuteOfDay: number; // 0 to 1439
}

// Building a formatter is slow, so keep one per zone.
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(tz: string): Intl.DateTimeFormat {
  const hit = formatters.get(tz);
  if (hit !== undefined) return hit;
  const made = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  });
  formatters.set(tz, made);
  return made;
}

// An unknown zone is rejected when settings are saved (US-26.3). If one still gets here,
// fall back to UTC instead of throwing from a pure helper.
function localParts(nowMs: number, tz: string): LocalParts {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = formatterFor(tz);
  } catch {
    formatter = formatterFor('UTC');
  }
  const got = new Map<string, number>();
  for (const part of formatter.formatToParts(new Date(nowMs))) {
    if (part.type !== 'literal') got.set(part.type, Number(part.value));
  }
  const year = got.get('year') ?? 1970;
  const month = got.get('month') ?? 1;
  const day = got.get('day') ?? 1;
  const hour = (got.get('hour') ?? 0) % 24; // some engines print midnight as 24
  const minute = got.get('minute') ?? 0;
  return {
    dayNumber: Math.floor(Date.UTC(year, month - 1, day) / DAY_MS),
    minuteOfDay: hour * 60 + minute,
  };
}

function minutesOf(hhmm: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (m === null) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/**
 * True while the local time in `q.tz` is inside the range. Start is inclusive and end is
 * exclusive. A range may cross midnight. Equal start and end, or `enabled: false`, is off.
 */
export function inQuietHours(nowMs: number, q: QuietHours): boolean {
  if (!q.enabled) return false;
  const start = minutesOf(q.start);
  const end = minutesOf(q.end);
  if (start === null || end === null || start === end) return false;
  const { minuteOfDay } = localParts(nowMs, q.tz);
  return start < end
    ? minuteOfDay >= start && minuteOfDay < end
    : minuteOfDay >= start || minuteOfDay < end;
}

/**
 * The first instant after `nowMs` at which the local calendar day in `tz` has changed.
 * At exactly local midnight it returns the following midnight. A search on the local day
 * number follows DST: the day is 23 or 25 hours long when the zone says so.
 */
export function nextLocalMidnight(nowMs: number, tz: string): number {
  const today = localParts(nowMs, tz).dayNumber;
  let lo = nowMs; // local day is still `today`
  let hi = nowMs + SEARCH_SPAN_MS;
  // Widen only if a zone ever has a day longer than the span. Real zones never do.
  while (localParts(hi, tz).dayNumber <= today) hi += SEARCH_SPAN_MS;
  // Invariant: day(lo) == today, day(hi) > today. Find the first millisecond of the new day.
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (localParts(mid, tz).dayNumber > today) hi = mid;
    else lo = mid;
  }
  return hi;
}
