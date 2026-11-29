// Builders shared by the state machine tests (design 8.3).
//
// Test-only. Numbers are invented, in the +992 90 000 0000 style (privacy.md section 7).
// This file has no test of its own: every machine test exercises it.

import { DEFAULT_LIMITS } from '../../../src/core/limits';
import type { CallEvent } from '../../../src/core/machine/events';
import type { Effect, SpeakSpec } from '../../../src/core/machine/effects';
import type { StepContext } from '../../../src/core/machine/context';
import { initialState } from '../../../src/core/machine/state';
import type { CallData, CallState, EndReason } from '../../../src/core/machine/state';
import { asE164 } from '../../../src/core/phone/e164';
import type { NumberConfig } from '../../../src/core/phone/normalise';
import type { HauntMove, HauntTurn, ScreeningTurn } from '../../../src/core/turn/schema';
import type { E164, StallIndex } from '../../../src/core/types';

// Tajikistan: calling code 992, nine national digits, no trunk prefix.
export const TEST_NUMBER_CONFIG: NumberConfig = {
  defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
};

function mustE164(s: string): E164 {
  const n = asE164(s);
  if (n === null) {
    throw new Error(`machine-fixtures: invalid test number ${s}`);
  }
  return n;
}

// Two different valid numbers, so tests can tell "typed" from "heard".
export const TEST_NUMBER: E164 = mustE164('+992900000000');
export const OTHER_TEST_NUMBER: E164 = mustE164('+992900000001');

export function defaultCtx(overrides: Partial<StepContext> = {}): StepContext {
  return {
    nowMs: 0,
    seed: 0,
    rule: 'answer',
    quietHours: false,
    haunt: { enabled: false },
    deviceFlaggedScam: false,
    greeting: { kind: 'standard', key: 'greeting' },
    numberConfig: TEST_NUMBER_CONFIG,
    limits: DEFAULT_LIMITS,
    ...overrides,
  };
}

export type StateTag = CallState['tag'];

// Fields that live on the state itself rather than in `data`.
export interface StateExtras {
  readonly candidate?: E164;
  readonly startedAtMs?: number;
  readonly phase?: 'speaking' | 'listening' | 'thinking';
  readonly lastMove?: HauntMove | null;
  readonly lastStall?: StallIndex | null;
  readonly hauntInvalidInTurn?: 0 | 1;
  readonly endReason?: EndReason;
}

// A state of the given tag on top of a fresh `initialState` (lang en, no quiet hours).
// `dataOverrides` replaces fields of `data`. `extras` sets tag-specific fields, and each
// has a plain default: readback candidate TEST_NUMBER, Haunt started at 0 and
// speaking, ended with reason 'completed'. The Haunt tag also sets `hauntEntered`.
export function stateAt(
  tag: StateTag,
  dataOverrides: Partial<CallData> = {},
  extras: StateExtras = {},
): CallState {
  const base = initialState('en', false).data;
  const data: CallData = {
    ...base,
    ...(tag === 'haunt' ? { hauntEntered: true } : {}),
    ...dataOverrides,
  };
  switch (tag) {
    case 'idle':
    case 'greeting':
    case 'listening':
    case 'thinking':
    case 'asking':
    case 'ask_number':
    case 'keypad':
    case 'closing':
      return { tag, data };
    case 'readback':
      return { tag, data, candidate: extras.candidate ?? TEST_NUMBER };
    case 'haunt':
      return {
        tag,
        data,
        startedAtMs: extras.startedAtMs ?? 0,
        phase: extras.phase ?? 'speaking',
        lastMove: extras.lastMove ?? null,
        lastStall: extras.lastStall ?? null,
        invalidInTurn: extras.hauntInvalidInTurn ?? 0,
      };
    case 'ended':
      return { tag, data, reason: extras.endReason ?? 'completed' };
  }
}

export interface CallerTurnOpts {
  readonly detectedLang?: string | null;
  readonly audioMs?: number;
}

// Event shortcuts. Each call returns a fresh object.
export const ev = {
  start: (): CallEvent => ({ tag: 'start' }),
  speechDone: (): CallEvent => ({ tag: 'speech_done' }),
  callerTurn: (transcript: string, opts: CallerTurnOpts = {}): CallEvent => ({
    tag: 'caller_turn',
    transcript,
    detectedLang: opts.detectedLang ?? null,
    audioMs: opts.audioMs ?? 1_000,
  }),
  silence: (): CallEvent => ({ tag: 'silence' }),
  modelTurn: (turn: ScreeningTurn | HauntTurn): CallEvent => ({ tag: 'model_turn', turn }),
  // Invalid model output.
  modelNull: (): CallEvent => ({ tag: 'model_turn', turn: null }),
  modelInvalidTwice: (): CallEvent => ({ tag: 'model_invalid_twice' }),
  digitsTyped: (digits: string): CallEvent => ({ tag: 'digits_typed', digits }),
  confirmYes: (): CallEvent => ({ tag: 'confirm_yes' }),
  confirmNo: (): CallEvent => ({ tag: 'confirm_no' }),
  keypadOpened: (): CallEvent => ({ tag: 'keypad_opened' }),
  refusedNumber: (): CallEvent => ({ tag: 'refused_number' }),
  ownerHaunt: (): CallEvent => ({ tag: 'owner_haunt' }),
  ownerStop: (): CallEvent => ({ tag: 'owner_stop' }),
  hauntTick: (): CallEvent => ({ tag: 'haunt_tick' }),
  hangup: (): CallEvent => ({ tag: 'hangup' }),
  rateLimited: (): CallEvent => ({ tag: 'rate_limited' }),
  budgetSpent: (): CallEvent => ({ tag: 'budget_spent' }),
};

// One readable key per effect, so a test can compare a whole step in one line:
//   speak           -> 'speak:<template key>', 'speak:stall:<n>', 'speak:generated',
//                      'speak:personal'
//   ask_model       -> 'ask_model:question' or 'ask_model:stall', plus ':repair'
//   flag_track      -> 'flag_track:<reason>'
//   save_number     -> 'save_number' (value is checked separately)
//   finish          -> 'finish:<reason>'
//   everything else -> the effect tag ('listen', 'show_keypad', 'readback', 'classify')
function speakKey(say: SpeakSpec): string {
  switch (say.kind) {
    case 'template':
      return `speak:${say.key}`;
    case 'stall':
      return `speak:stall:${say.index}`;
    case 'generated':
      return 'speak:generated';
    case 'personal':
      return 'speak:personal';
  }
}

export function keysOf(effects: readonly Effect[]): string[] {
  return effects.map((e): string => {
    switch (e.tag) {
      case 'speak':
        return speakKey(e.say);
      case 'ask_model':
        return `ask_model:${e.kind}${e.repair ? ':repair' : ''}`;
      case 'flag_track':
        return `flag_track:${e.reason}`;
      case 'finish':
        return `finish:${e.reason}`;
      case 'listen':
      case 'show_keypad':
      case 'readback':
      case 'save_number':
      case 'classify':
        return e.tag;
    }
  });
}
