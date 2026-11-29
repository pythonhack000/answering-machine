// Prompt input types (design 6.1 to 6.5). Types only: the prompt wording lives in
// src/worker/prompts.ts. None of these types has a field for owner data (name, number,
// address, schedule, listing details), so a prompt built from them cannot leak it
// (tech.md: the Haunt prompt has no owner data in it).

import type { Lang } from './types';
import type { HauntMove } from './turn/schema';

// One line of dialogue. The shell bounds `text` and scrubs digit runs before it gets here.
export interface DialogueLine {
  readonly role: 'machine' | 'caller';
  readonly text: string;
}

// Page config contributes only which page the link came from, never owner details.
export interface PromptPage {
  readonly from: 'default' | 'page100';
}

// Carries the previous parse error code and field name only, never the model's
// previous text, so hostile output is not echoed back (design 6.5).
export interface RepairHint {
  readonly code: string;
  readonly field: string | null;
}

export interface ScreeningTurnInput {
  readonly callLang: Lang; // the model must answer in this language
  readonly dialogue: readonly DialogueLine[]; // at most the last 8 lines
  readonly questionsAsked: number;
  readonly questionsLeft: number; // 0..4
  // In the priority order of voice.md.
  readonly slotsMissing: readonly ('name' | 'reason' | 'subject' | 'source')[];
  readonly page: PromptPage;
  readonly transcriptMayHaveErrors: boolean; // true for tg
  readonly repair: {
    readonly code: 'bad_json' | 'bad_shape' | 'too_long' | 'empty';
    readonly field: string | null;
  } | null;
}

export interface HauntTurnInput {
  readonly callLang: 'en' | 'ru'; // never 'tg': Tajik Haunt turns are fixed templates (D9)
  readonly lastCallerText: string; // bounded to 300 chars, digit runs scrubbed
  readonly avoidMove: HauntMove | null; // the previous move, so it is not repeated
  readonly turnIndex: number;
  readonly repair: RepairHint | null;
}

export interface ClassifierInput {
  readonly ownerLang: Lang; // brief language, a fixed instruction
  readonly callerLang: Lang;
  readonly turns: readonly DialogueLine[]; // full dialogue, bounded to 8 000 chars total
  // Status only. The model never receives the callback number.
  readonly numberStatus: 'confirmed' | 'refused' | 'withheld';
  readonly transcriptMayHaveErrors: boolean; // true when callerLang is 'tg'
  readonly page: PromptPage;
  readonly repair: RepairHint | null;
}

export interface CheckMessageInput {
  readonly ownerLang: Lang;
  readonly text: string; // pasted text or transcribed voice, bounded to 4 000 chars
  readonly source: 'text' | 'voice';
  readonly transcriptMayHaveErrors: boolean;
  readonly repair: RepairHint | null;
}
