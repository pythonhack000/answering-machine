// Timer plan of the call page (design 5.8). The reducer never sets a timer. The shell compares
// successive plans and arms or clears whatever changed.

import { HAUNT_TICK_MS, IDLE_HANGUP_MS } from '../constants';
import { waitingForCaller } from './derive';
import type { Model } from './types';

export interface TimerPlan {
  /** HAUNT_TICK_MS while hauntWait && waitingForCaller, else null. */
  readonly tickMs: number | null;
  /** IDLE_HANGUP_MS while waitingForCaller && !hauntWait, else null. */
  readonly idleMs: number | null;
  /** live.activity, so an interaction restarts the idle timer. 0 outside the live stage. */
  readonly epoch: number;
}

const NONE: TimerPlan = Object.freeze({ tickMs: null, idleMs: null, epoch: 0 });

export function timersFor(m: Model): TimerPlan {
  if (m.stage.tag !== 'live') return NONE;
  const live = m.stage.live;
  const waiting = waitingForCaller(live);
  return {
    tickMs: waiting && live.hauntWait ? HAUNT_TICK_MS : null,
    idleMs: waiting && !live.hauntWait ? IDLE_HANGUP_MS : null,
    epoch: live.activity,
  };
}
