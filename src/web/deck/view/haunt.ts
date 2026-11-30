// Haunt counter (Requirements 9.11, 9.12, 9.18, 9.19, 9.20).
//
// Pure: the shell passes in the elapsed time from its monotonic clock. Nothing here reads
// a clock, so the counter can never show a value taken from the owner's wall clock.

import type { I18nKey } from '../../../shared/i18n/index';

type Vars = Readonly<Record<string, string | number>>;
type Lookup = (key: I18nKey, vars?: Vars) => string;

// Same as the Haunt time cap the Worker enforces (10 minutes).
const HAUNT_CAP_MS = 600_000;

// Bad input (NaN, negative, infinite) counts as 0, so the display never breaks.
const nonNegative = (n: number): number => (Number.isFinite(n) && n > 0 ? n : 0);

export function displayedHauntMs(serverHauntMs: number, elapsedSinceResponseMs: number): number {
  const total = nonNegative(serverHauntMs) + nonNegative(elapsedSinceResponseMs);
  return Math.min(HAUNT_CAP_MS, total);
}

export function formatHauntText(ms: number, i18n: Lookup): string {
  const seconds = Math.floor(Math.min(HAUNT_CAP_MS, nonNegative(ms)) / 1000);
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  const time = `${String(minutes)}:${String(rest).padStart(2, '0')}`;
  return i18n('deck_haunt_counter', { time });
}

// Reads the first `m:ss` in the text. Returns 0 when there is none; used to check the
// formatter round-trip, not to read server data.
export function parseFormattedSeconds(text: string): number {
  const match = /(\d+):(\d{2})/.exec(text);
  if (match === null) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
}
