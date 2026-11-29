// Ending a call from a drained server response (design 5.4 `finishCall`, 5.6).
// Pure: no DOM, no timers. The shell executes the returned commands.

import type { EndKind } from '../../shared/api';
import type { Cmd, EndScreen, Live, Model } from './types';

// Longer waits are not shown to the caller (US-17.4, design 6.2).
const MAX_WAIT_SEC = 3600;

/** Whole minutes to wait, rounded up, or null when absent, not positive, not finite, or over an hour. */
function waitMinutes(retryAfterSec: number | null): number | null {
  if (retryAfterSec === null || !Number.isFinite(retryAfterSec)) return null;
  if (retryAfterSec <= 0 || retryAfterSec > MAX_WAIT_SEC) return null;
  return Math.ceil(retryAfterSec / 60);
}

/** Maps the server's `endKind` to an end screen. `retryAfterSec` matters for `rate_limited` only. */
export function endScreenFor(endKind: EndKind, retryAfterSec: number | null): EndScreen {
  switch (endKind) {
    case 'done':
      return { kind: 'done' };
    case 'not_taking_calls':
      return { kind: 'not_taking_calls' };
    case 'out_of_tape':
      return { kind: 'out_of_tape' };
    case 'rate_limited':
      return { kind: 'rate_limited', waitMin: waitMinutes(retryAfterSec) };
  }
}

/**
 * Moves a live call to the ended stage once the last line has finished. Keeps the last line and
 * the confirmed number (never the keypad value) for the end screen. Emits `release_mic` once.
 */
export function finishCall(
  model: Model,
  live: Live,
  endKind: EndKind,
): { readonly model: Model; readonly cmds: readonly Cmd[] } {
  return {
    model: {
      ...model,
      stage: {
        tag: 'ended',
        end: endScreenFor(endKind, live.retryAfterSec),
        line: live.line,
        number: live.confirmedDisplay,
        tail: null,
      },
    },
    cmds: [{ tag: 'release_mic' }],
  };
}
