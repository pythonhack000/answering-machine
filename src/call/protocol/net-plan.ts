// Retry and failure policy for the caller routes (design 6.2). Pure: no fetch, no timers.
// api.ts runs `decide` in a loop. The Worker's caps are the real ones, this only keeps
// the page from hammering it: at most 1 + 1 + BUSY_RETRIES requests per send.

import { BUSY_RETRIES, NET_RETRY_DELAY_MS } from '../constants';
import type { ErrorCode } from '../../shared/api';

// Structural copies of the model types (model/types.ts, P38). They are kept local so
// this module has no dependency on the model, and they stay assignable to those types.
type Kind = 'start' | 'turn' | 'event' | 'tick';

type Screen =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'line_dropped' }
  | { readonly kind: 'rate_limited'; readonly waitMin: number | null };

type Failure =
  | { readonly tag: 'end'; readonly screen: Screen }
  | { readonly tag: 'recoverable'; readonly hint: 'hold_hint' | 'send_failed' };

export type Raw =
  | { readonly tag: 'ok' }
  | {
      readonly tag: 'http';
      readonly status: number;
      readonly code: ErrorCode | null;
      readonly retryAfterSec: number | null;
    }
  // fetch rejected, timeout, or the body could not be read
  | { readonly tag: 'network' };

export interface Attempts {
  readonly network: 0 | 1;
  readonly busy: 0 | 1 | 2;
}

export type Decision =
  | { readonly tag: 'ok' }
  | { readonly tag: 'retry'; readonly afterMs: number; readonly attempts: Attempts }
  | { readonly tag: 'fail'; readonly failure: Failure };

/** Longest Retry-After the page will show as a wait, in seconds (one hour). */
const MAX_WAIT_SEC = 3600;

const UNAVAILABLE: Failure = { tag: 'end', screen: { kind: 'unavailable' } };
const LINE_DROPPED: Failure = { tag: 'end', screen: { kind: 'line_dropped' } };
const SEND_FAILED: Failure = { tag: 'recoverable', hint: 'send_failed' };

function fail(failure: Failure): Decision {
  return { tag: 'fail', failure };
}

/** The failure for a request kind when nothing more specific applies. */
function generic(kind: Kind): Failure {
  if (kind === 'start') return UNAVAILABLE;
  if (kind === 'turn') return SEND_FAILED;
  return LINE_DROPPED;
}

function waitMinutes(retryAfterSec: number | null): number | null {
  if (retryAfterSec === null || !Number.isFinite(retryAfterSec)) return null;
  if (retryAfterSec < 0 || retryAfterSec > MAX_WAIT_SEC) return null;
  return Math.ceil(retryAfterSec / 60);
}

export function decide(kind: Kind, attempts: Attempts, raw: Raw): Decision {
  if (raw.tag === 'ok') return { tag: 'ok' };

  if (raw.tag === 'network') {
    // A start is never retried: the caller taps again (US-05.11).
    if (kind === 'start' || attempts.network >= 1) return fail(generic(kind));
    return {
      tag: 'retry',
      afterMs: NET_RETRY_DELAY_MS,
      attempts: { network: 1, busy: attempts.busy },
    };
  }

  const { status, code } = raw;

  if (status === 429) {
    return fail({ tag: 'end', screen: { kind: 'rate_limited', waitMin: waitMinutes(raw.retryAfterSec) } });
  }
  if (status === 503) return fail(UNAVAILABLE);

  if (status === 409 && code === 'busy') {
    if (kind === 'start' || attempts.busy >= BUSY_RETRIES) return fail(generic(kind));
    const busy: 1 | 2 = attempts.busy === 0 ? 1 : 2;
    return {
      tag: 'retry',
      afterMs: NET_RETRY_DELAY_MS,
      attempts: { network: attempts.network, busy },
    };
  }

  // The call is gone or out of step. Mid-call this ends it, at start it is a plain failure.
  if (status === 401 || (status === 409 && code === 'stale')) {
    return fail(kind === 'start' ? UNAVAILABLE : LINE_DROPPED);
  }

  if (status === 413 && code === 'audio_too_long' && kind === 'turn') {
    return fail({ tag: 'recoverable', hint: 'hold_hint' });
  }

  // 200 with an undecodable body, 400, other 413, 415, 500 and anything unexpected.
  return fail(generic(kind));
}
