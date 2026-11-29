// Harness that folds a step function over a list of events (design 8.3).
//
// Test-only. The step function is a parameter, so this file does not import
// `step.ts` and the helpers stay independent of the implementation.

import type { StepContext } from '../../../src/core/machine/context';
import type { Effect } from '../../../src/core/machine/effects';
import type { CallEvent } from '../../../src/core/machine/events';
import type { CallState } from '../../../src/core/machine/state';

export interface StepResult {
  readonly state: CallState;
  readonly effects: readonly Effect[];
}

export type StepFn = (state: CallState, event: CallEvent, ctx: StepContext) => StepResult;

export interface TraceStep {
  readonly index: number;
  readonly before: CallState;
  readonly event: CallEvent;
  readonly ctx: StepContext;
  readonly after: CallState;
  readonly effects: readonly Effect[];
}

export type Trace = readonly TraceStep[];

// `ctxFor(i)` gives the context for step i. Its `nowMs` must never decrease from one
// step to the next, because the Worker clock does not run backwards. A generator that
// breaks this would make the Haunt cap properties meaningless, so it fails loudly.
export function runEvents(
  stepFn: StepFn,
  initial: CallState,
  events: readonly CallEvent[],
  ctxFor: (i: number) => StepContext,
): Trace {
  const trace: TraceStep[] = [];
  let state = initial;
  let lastNowMs = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i];
    if (event === undefined) {
      throw new Error(`run: missing event at index ${i}`);
    }
    const ctx = ctxFor(i);
    if (ctx.nowMs < lastNowMs) {
      throw new Error(`run: ctx.nowMs went backwards at step ${i} (${lastNowMs} to ${ctx.nowMs})`);
    }
    lastNowMs = ctx.nowMs;
    const result = stepFn(state, event, ctx);
    trace.push({ index: i, before: state, event, ctx, after: result.state, effects: result.effects });
    state = result.state;
  }
  return trace;
}
