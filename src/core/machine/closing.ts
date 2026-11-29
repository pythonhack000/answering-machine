// Closing and ending (design 5.2 G1, 5.4; US-10). `closing` and `ended` are owned here,
// and `endCall` is the one place that builds a terminal step, so `classify` is emitted
// at most once and `finish` is always the last effect.

import type { StepContext } from './context';
import type { Effect } from './effects';
import type { CallEvent } from './events';
import type { CallData, CallState, EndReason } from './state';

export interface StepResult {
  readonly state: CallState;
  readonly effects: readonly Effect[];
}

// Ends the call. `wantClassify` is false only when the caller never spoke, because
// there is nothing to classify. `classify` is skipped when it was already emitted.
// `finish.urgent` is "flagged urgent and not quiet hours" (D13).
export function endCall(
  data: CallData,
  ctx: StepContext,
  reason: EndReason,
  hauntMs: number | null,
  wantClassify: boolean,
): StepResult {
  const classify = wantClassify && !data.classifyEmitted;
  const quiet = ctx.quietHours || data.quietHours;
  const urgent = data.flags.includes('urgent') && !quiet;
  const effects: Effect[] = [];
  if (classify) {
    effects.push({ tag: 'classify' });
  }
  effects.push({ tag: 'finish', reason, urgent, hauntMs });
  return {
    state: {
      tag: 'ended',
      data: classify ? { ...data, classifyEmitted: true } : data,
      reason,
    },
    effects,
  };
}

// Entry into `closing`: say the closing line, then ask for classification once.
export function closingEntry(data: CallData, _ctx: StepContext): StepResult {
  const classify = !data.classifyEmitted;
  const effects: Effect[] = [
    { tag: 'speak', say: { kind: 'template', key: 'closing', lang: data.lang }, counted: false },
  ];
  if (classify) {
    effects.push({ tag: 'classify' });
  }
  return {
    state: { tag: 'closing', data: classify ? { ...data, classifyEmitted: true } : data },
    effects,
  };
}

// Takes any CallState so the dispatcher and the tests can pass the state as is. Only
// `closing` acts. `ended` and every other tag are returned unchanged.
export function handleClosing(
  state: CallState,
  event: CallEvent,
  ctx: StepContext,
): StepResult {
  if (state.tag !== 'closing') {
    return { state, effects: [] };
  }
  switch (event.tag) {
    case 'speech_done':
      return endCall(state.data, ctx, 'completed', null, false);
    case 'hangup':
      return state.data.callerTurns >= 1
        ? endCall(state.data, ctx, 'hangup', null, true)
        : endCall(state.data, ctx, 'no_message', null, false);
    default:
      return { state, effects: [] };
  }
}
