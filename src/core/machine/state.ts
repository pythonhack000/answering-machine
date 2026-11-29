// Call state for the conversation machine. Plain data only: no functions, no
// undefined (exactOptionalPropertyTypes), so the state survives JSON unchanged.
// The transcript is deliberately not kept here. The shell owns it, and the machine
// reads each caller turn once (design D16).

import type { HauntMove } from '../turn/schema';
import type { E164, FallbackKey, Lang, StallIndex } from '../types';

export type FlagReason =
  | 'urgent'
  | 'language_note'
  | 'number_refused'
  | 'caller_said_real_while_haunted';

export type EndReason =
  | 'completed'
  | 'hangup'
  | 'no_message'
  | 'not_taking_calls'
  | 'rate_limited'
  | 'budget_spent'
  | 'owner_stop'
  | 'haunt_cap';

export interface CallData {
  readonly lang: Lang;
  readonly questionsAsked: number;
  readonly audioMs: number;
  readonly callerTurns: number;
  readonly silenceInTurn: 0 | 1;
  readonly invalidInTurn: 0 | 1;
  readonly fallbacksUsed: readonly FallbackKey[];
  readonly typedNumber: E164 | null;
  readonly heardNumber: E164 | null;
  // Separate from readbackRetries so "two failed voice parses go to the keypad"
  // and "one read-back retry" do not share a counter.
  readonly numberParseFailures: 0 | 1 | 2;
  readonly readbackRetries: 0 | 1;
  readonly confirmedNumber: E164 | null;
  readonly numberRefused: boolean;
  readonly said: {
    readonly notSecrets: boolean;
    readonly emergency: boolean;
    readonly heardBefore: boolean;
    readonly snoozed: boolean;
  };
  readonly classifyEmitted: boolean;
  readonly quietHours: boolean;
  readonly hauntMs: number;
  readonly hauntDropped: boolean;
  readonly hauntEntered: boolean;
  readonly aiOff: boolean;
  readonly flags: readonly FlagReason[];
}

export type CallState =
  | { readonly tag: 'idle'; readonly data: CallData }
  | { readonly tag: 'greeting'; readonly data: CallData }
  | { readonly tag: 'listening'; readonly data: CallData }
  | { readonly tag: 'thinking'; readonly data: CallData }
  | { readonly tag: 'asking'; readonly data: CallData }
  | { readonly tag: 'ask_number'; readonly data: CallData }
  | { readonly tag: 'readback'; readonly data: CallData; readonly candidate: E164 }
  | { readonly tag: 'keypad'; readonly data: CallData }
  | { readonly tag: 'closing'; readonly data: CallData }
  | {
      readonly tag: 'haunt';
      readonly data: CallData;
      readonly startedAtMs: number;
      readonly phase: 'speaking' | 'listening' | 'thinking';
      readonly lastMove: HauntMove | null;
      readonly lastStall: StallIndex | null;
      readonly invalidInTurn: 0 | 1;
    }
  | { readonly tag: 'ended'; readonly data: CallData; readonly reason: EndReason };

export function initialState(lang: Lang, quietHours: boolean): CallState {
  return {
    tag: 'idle',
    data: {
      lang,
      questionsAsked: 0,
      audioMs: 0,
      callerTurns: 0,
      silenceInTurn: 0,
      invalidInTurn: 0,
      fallbacksUsed: [],
      typedNumber: null,
      heardNumber: null,
      numberParseFailures: 0,
      readbackRetries: 0,
      confirmedNumber: null,
      numberRefused: false,
      said: { notSecrets: false, emergency: false, heardBefore: false, snoozed: false },
      classifyEmitted: false,
      quietHours,
      hauntMs: 0,
      hauntDropped: false,
      hauntEntered: false,
      aiOff: false,
      flags: [],
    },
  };
}
