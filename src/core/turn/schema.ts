// Types for the model's per-turn output (design 6.1, 6.2). Wire JSON is snake_case,
// these types are camelCase. The hand-written parsers in parse-turn.ts are the
// authority: model output is untrusted until parsed.

import type { ClassKind } from '../classifier/schema';

// The allowed Haunt moves, from voice.md. An unknown move is a parse error.
export type HauntMove =
  | 'mishear'
  | 'ask_repeat'
  | 'wander'
  | 'irrelevant_question'
  | 'almost_code'
  | 'spooky'
  | 'narrate'
  | 'start_over';

// One follow-up question in screening mode.
export interface ScreeningTurn {
  readonly text: string; // one question, shaped later by shapeTurn
  readonly done: boolean; // enough gathered to move on to the number question
  readonly haveName: boolean;
  readonly haveReason: boolean;
  // `says_machine` and `cant_answer` make the machine speak a fixed template
  // instead of the model's own wording (design D5).
  readonly intent: 'ask' | 'says_machine' | 'cant_answer';
  readonly claimsReal: boolean;
  // An input to the Haunt decision, never the decision itself (US-12.2).
  readonly assessment: {
    readonly kind: ClassKind;
    readonly confidence: number; // finite, 0..1
  } | null;
}

// One stalling line in Haunt mode. The parser does not apply filterHauntOutput;
// the state machine does, so the filter and the stall fallback live in one place.
export interface HauntTurn {
  readonly text: string;
  readonly move: HauntMove;
  readonly claimsReal: boolean;
  readonly distress: boolean;
}
