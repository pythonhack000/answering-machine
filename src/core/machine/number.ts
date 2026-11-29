// Callback number flow (design 5.4, 5.5; US-09). Owns `ask_number`, `readback` and
// `keypad`, plus `digits_typed` in every state.
//
// Two rules shape this file. A number is saved only after an explicit yes, so an
// unclear spoken answer counts as "no". And typed digits always beat transcribed
// ones, so a transcript never changes a typed number.

import { assertNever } from '../assert-never';
import { normalisePhone } from '../phone/normalise';
import { chooseNumber } from '../phone/choose-number';
import { matchesAny } from '../text/match-phrase';
import { parseYesNo } from '../text/confirm';
import { PHRASES } from '../text/phrases';
import type { E164 } from '../types';
import { closingEntry } from './closing';
import type { StepResult } from './closing';
import type { StepContext } from './context';
import type { Effect } from './effects';
import type { CallEvent } from './events';
import type { CallData, CallState, FlagReason } from './state';

function addFlag(flags: readonly FlagReason[], reason: FlagReason): readonly FlagReason[] {
  return flags.includes(reason) ? flags : [...flags, reason];
}

// Same tag and tag-specific fields, new data.
function withData(state: CallState, data: CallData): CallState {
  return { ...state, data };
}

function readbackStep(data: CallData, number: E164): StepResult {
  return {
    state: { tag: 'readback', data, candidate: number },
    effects: [{ tag: 'readback', number, lang: data.lang }],
  };
}

function askAgainEffects(data: CallData): readonly Effect[] {
  return [
    { tag: 'speak', say: { kind: 'template', key: 'readback_retry', lang: data.lang }, counted: false },
    { tag: 'listen' },
    { tag: 'show_keypad' },
  ];
}

// Picks the next state after screening (design 5.4). The number question is spoken
// only here, which keeps "never asked earlier" checkable (US-09.14).
export function enterNumberPhase(data: CallData, ctx: StepContext): StepResult {
  if (data.confirmedNumber !== null || data.numberRefused) {
    return closingEntry(data, ctx);
  }
  if (data.typedNumber !== null) {
    return readbackStep(data, data.typedNumber);
  }
  return {
    state: { tag: 'ask_number', data },
    effects: [
      { tag: 'speak', say: { kind: 'template', key: 'ask_number', lang: data.lang }, counted: false },
      { tag: 'listen' },
      { tag: 'show_keypad' },
    ],
  };
}

function refuse(data: CallData, ctx: StepContext): StepResult {
  const next: CallData = {
    ...data,
    numberRefused: true,
    flags: addFlag(data.flags, 'number_refused'),
  };
  const closing = closingEntry(next, ctx);
  return {
    state: closing.state,
    effects: [
      { tag: 'save_number', value: 'refused' },
      { tag: 'flag_track', reason: 'number_refused' },
      ...closing.effects,
    ],
  };
}

// Voice parse failed: first time ask again, second time hand over to the keypad.
function failedParse(data: CallData): StepResult {
  if (data.numberParseFailures === 0) {
    return {
      state: { tag: 'ask_number', data: { ...data, numberParseFailures: 1 } },
      effects: askAgainEffects(data),
    };
  }
  return {
    state: { tag: 'keypad', data: { ...data, numberParseFailures: 2 } },
    effects: [
      { tag: 'speak', say: { kind: 'template', key: 'readback_retry', lang: data.lang }, counted: false },
      { tag: 'show_keypad' },
    ],
  };
}

export function handleAskNumber(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag !== 'ask_number') {
    return { state, effects: [] };
  }
  const data = state.data;
  switch (event.tag) {
    case 'speech_done':
      return { state, effects: [{ tag: 'listen' }] };
    case 'refused_number':
      return refuse(data, ctx);
    case 'silence':
      return failedParse(data);
    case 'caller_turn': {
      const counted: CallData = {
        ...data,
        audioMs: data.audioMs + event.audioMs,
        callerTurns: data.callerTurns + 1,
      };
      if (matchesAny(event.transcript, PHRASES[data.lang].refusal)) {
        return refuse(counted, ctx);
      }
      const chosen = chooseNumber(data.typedNumber, event.transcript, data.lang, ctx.numberConfig);
      if (chosen.number === null) {
        return failedParse(counted);
      }
      return readbackStep(
        chosen.source === 'transcribed' ? { ...counted, heardNumber: chosen.number } : counted,
        chosen.number,
      );
    }
    default:
      return { state, effects: [] };
  }
}

function confirmNumber(data: CallData, candidate: E164, ctx: StepContext): StepResult {
  const closing = closingEntry({ ...data, confirmedNumber: candidate }, ctx);
  return {
    state: closing.state,
    effects: [{ tag: 'save_number', value: candidate }, ...closing.effects],
  };
}

// "No", or any answer that is not a clear yes.
function rejectNumber(data: CallData): StepResult {
  const cleared: CallData = { ...data, heardNumber: null, typedNumber: null };
  if (data.readbackRetries === 0) {
    return {
      state: { tag: 'ask_number', data: { ...cleared, readbackRetries: 1 } },
      effects: askAgainEffects(data),
    };
  }
  return {
    state: { tag: 'keypad', data: cleared },
    effects: [{ tag: 'show_keypad' }],
  };
}

export function handleReadback(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag !== 'readback') {
    return { state, effects: [] };
  }
  const { data, candidate } = state;
  switch (event.tag) {
    case 'speech_done':
      return { state, effects: [{ tag: 'listen' }] };
    case 'confirm_yes':
      return confirmNumber(data, candidate, ctx);
    case 'confirm_no':
      return rejectNumber(data);
    case 'caller_turn': {
      const counted: CallData = {
        ...data,
        audioMs: data.audioMs + event.audioMs,
        callerTurns: data.callerTurns + 1,
      };
      return parseYesNo(event.transcript, data.lang) === 'yes'
        ? confirmNumber(counted, candidate, ctx)
        : rejectNumber(counted);
    }
    default:
      return { state, effects: [] };
  }
}

export function handleKeypad(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag !== 'keypad') {
    return { state, effects: [] };
  }
  const data = state.data;
  switch (event.tag) {
    case 'digits_typed':
      return handleTypedDigits(state, event, ctx);
    case 'refused_number':
      return refuse(data, ctx);
    case 'caller_turn': {
      const counted: CallData = {
        ...data,
        audioMs: data.audioMs + event.audioMs,
        callerTurns: data.callerTurns + 1,
      };
      if (matchesAny(event.transcript, PHRASES[data.lang].refusal)) {
        return refuse(counted, ctx);
      }
      // A transcript never overrides a typed number, and a heard number is not read
      // back by voice here (US-09.11).
      return { state: { tag: 'keypad', data: counted }, effects: [] };
    }
    default:
      return { state, effects: [] };
  }
}

// `digits_typed` in any state (design 5.5).
export function handleTypedDigits(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (event.tag !== 'digits_typed') {
    return { state, effects: [] };
  }
  const number = normalisePhone(event.digits, state.data.lang, ctx.numberConfig);
  switch (state.tag) {
    case 'idle':
    case 'greeting':
    case 'listening':
    case 'thinking':
    case 'asking':
      // Stored for later, so the number question can be skipped.
      return number === null
        ? { state, effects: [] }
        : { state: withData(state, { ...state.data, typedNumber: number }), effects: [] };
    case 'ask_number':
    case 'readback':
    case 'keypad':
      if (number === null) {
        return { state: { tag: 'keypad', data: state.data }, effects: [{ tag: 'show_keypad' }] };
      }
      // The typed number replaces any heard one.
      return readbackStep({ ...state.data, typedNumber: number, heardNumber: null }, number);
    case 'closing':
    case 'haunt':
    case 'ended':
      // Haunt never handles a real number (US-12.6).
      return { state, effects: [] };
    default:
      return assertNever(state);
  }
}
