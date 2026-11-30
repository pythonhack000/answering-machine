// Unread counter (Requirements 3.1, 3.10).
//
// Pure: counts unread tracks and turns a count into the three digits on the counter.
// The counter has three digits, so both functions cap at 999.

import type { TrackSummary } from '../api/types';

const COUNTER_MAX = 999;

export function unreadCount(tracks: readonly TrackSummary[]): number {
  let n = 0;
  for (const t of tracks) {
    if (!t.read) n += 1;
  }
  return Math.min(n, COUNTER_MAX);
}

export function formatCounterDigits(count: number): readonly [string, string, string] {
  // A non-finite or negative count is a programmer error upstream. Show 000 instead of garbage.
  const safe = Number.isFinite(count) ? Math.min(Math.max(Math.trunc(count), 0), COUNTER_MAX) : 0;
  const text = String(safe).padStart(3, '0');
  return [text.charAt(0), text.charAt(1), text.charAt(2)];
}
