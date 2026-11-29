// Effects are plain data. The machine returns them and the shell executes them in
// order, so the core never touches the network, the DOM or the clock.

import type { E164, Lang, StallIndex, TemplateKey } from '../types';
import type { EndReason, FlagReason } from './state';

// Core never carries i18n text for fixed lines, only keys. `generated` text has
// already passed shapeTurn (and filterHauntOutput in Haunt). `personal` is the
// owner's own words, spoken as written.
export type SpeakSpec =
  | { readonly kind: 'template'; readonly key: TemplateKey; readonly lang: Lang }
  | { readonly kind: 'stall'; readonly index: StallIndex; readonly lang: Lang }
  | { readonly kind: 'generated'; readonly text: string; readonly lang: Lang }
  | { readonly kind: 'personal'; readonly text: string; readonly lang: Lang };

export type Effect =
  // `counted` marks a follow-up question that used question budget, so tests can
  // check questionsAsked against the effects.
  | { readonly tag: 'speak'; readonly say: SpeakSpec; readonly counted: boolean }
  | { readonly tag: 'listen' }
  | {
      readonly tag: 'ask_model';
      readonly kind: 'question' | 'stall';
      readonly repair: boolean;
      readonly questionsLeft: number;
    }
  | { readonly tag: 'show_keypad' }
  // The shell calls buildReadback, so the core stays free of i18n text.
  | { readonly tag: 'readback'; readonly number: E164; readonly lang: Lang }
  | { readonly tag: 'save_number'; readonly value: E164 | 'refused' }
  | { readonly tag: 'flag_track'; readonly reason: FlagReason }
  | { readonly tag: 'classify' }
  | {
      readonly tag: 'finish';
      readonly reason: EndReason;
      readonly urgent: boolean;
      readonly hauntMs: number | null;
    };
