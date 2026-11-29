// The one entry point of the conversation machine (design 5.2). `step` applies the
// global guards G0 to G5, dispatches on `state.tag` to the handlers, and finishes
// with a pass that keeps `classifyEmitted` and the effect order consistent.

import { assertNever } from '../assert-never';
import { endCall, handleClosing } from './closing';
import type { StepResult } from './closing';
import type { StepContext } from './context';
import type { Effect } from './effects';
import type { CallEvent } from './events';
import { handleHaunt, enterHaunt } from './haunt';
import { handleAskNumber, handleKeypad, handleReadback, handleTypedDigits } from './number';
import {
  handleAsking,
  handleGreeting,
  handleIdle,
  handleListening,
  handleThinking,
} from './screening';
import type { CallState } from './state';

// G1 to G3 and G5. Returns null when no global guard decides the step.
function applyGuards(state: CallState, event: CallEvent, ctx: StepContext): StepResult | null {
  // G0: an ended call ignores everything.
  if (state.tag === 'ended') {
    return { state, effects: [] };
  }

  // Haunt owns its own hangup, cap (G4) and budget handling, because those need the
  // Haunt clock. Its handler runs the cap check before any other event.
  if (state.tag === 'haunt') {
    return null;
  }

  switch (event.tag) {
    case 'hangup':
      // G1: classify only when the caller said something and it was not asked yet.
      return state.data.callerTurns >= 1
        ? endCall(state.data, ctx, 'hangup', null, true)
        : endCall(state.data, ctx, 'no_message', null, false);
    case 'budget_spent': {
      // G2: no AI is left, so nothing is classified. The shell stores an UNCLASSIFIED brief.
      const ended = endCall(state.data, ctx, 'budget_spent', null, false);
      const say: Effect = {
        tag: 'speak',
        say: { kind: 'template', key: 'out_of_tape', lang: state.data.lang },
        counted: false,
      };
      return { state: ended.state, effects: [say, ...ended.effects] };
    }
    case 'rate_limited':
      // G3: silent end.
      return endCall(state.data, ctx, 'rate_limited', null, false);
    case 'owner_stop':
      // G5: stop applies only to Haunt.
      return { state, effects: [] };
    default:
      return null;
  }
}

function dispatch(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag === 'haunt') {
    return handleHaunt(state, event, ctx);
  }

  // Both are valid from several states, so they are routed before the per-tag handlers.
  if (event.tag === 'owner_haunt') {
    const entered = enterHaunt(state, event, ctx);
    if (entered.state.tag === 'haunt') {
      return entered;
    }
  }
  if (event.tag === 'digits_typed') {
    return handleTypedDigits(state, event, ctx);
  }

  switch (state.tag) {
    case 'idle':
      return handleIdle(state, event, ctx);
    case 'greeting':
      return handleGreeting(state, event, ctx);
    case 'listening':
      return handleListening(state, event, ctx);
    case 'thinking':
      return handleThinking(state, event, ctx);
    case 'asking':
      return handleAsking(state, event, ctx);
    case 'ask_number':
      return handleAskNumber(state, event, ctx);
    case 'readback':
      return handleReadback(state, event, ctx);
    case 'keypad':
      return handleKeypad(state, event, ctx);
    case 'closing':
      return handleClosing(state, event, ctx);
    case 'ended':
      return { state, effects: [] };
    default:
      return assertNever(state);
  }
}

// Final pass: `classify` at most once per call, with the flag set on the new state,
// and `finish` always last.
function finalPass(before: CallState, result: StepResult): StepResult {
  const seen = before.data.classifyEmitted;
  const effects: Effect[] = [];
  let classified = seen;
  for (const e of result.effects) {
    if (e.tag === 'classify') {
      if (classified) {
        continue;
      }
      classified = true;
    }
    effects.push(e);
  }
  const finishes = effects.filter((e) => e.tag === 'finish');
  const ordered = [...effects.filter((e) => e.tag !== 'finish'), ...finishes.slice(0, 1)];

  const state =
    classified && !result.state.data.classifyEmitted
      ? ({ ...result.state, data: { ...result.state.data, classifyEmitted: true } } as CallState)
      : result.state;
  return { state, effects: ordered };
}

// After a drop-back from a Haunt that ran out of AI (`aiOff`), screening must not call
// the model again (design 5.6, D6: "no later ask_model"). A model request is resolved
// at once as if the model had failed twice, so the next line is a fixed fallback or
// the number phase. The turn-scan effects before the request are kept.
function withoutModel(result: StepResult, ctx: StepContext): StepResult {
  const { state } = result;
  if (state.tag !== 'thinking' || !state.data.aiOff) {
    return result;
  }
  if (!result.effects.some((e) => e.tag === 'ask_model')) {
    return result;
  }
  const kept = result.effects.filter((e) => e.tag !== 'ask_model');
  const next = handleThinking(state, { tag: 'model_invalid_twice' }, ctx);
  return { state: next.state, effects: [...kept, ...next.effects] };
}

export function step(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  const guarded = applyGuards(state, event, ctx);
  const result = guarded ?? withoutModel(dispatch(state, event, ctx), ctx);
  return finalPass(state, result);
}
