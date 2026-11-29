// Events the shell feeds to `step` (design 5.1). Plain serialisable data.

import type { HauntTurn, ScreeningTurn } from '../turn/schema';

export type CallEvent =
  | { readonly tag: 'start' }
  // The machine finished speaking. Every spoken line needs this signal before
  // `listen`. In `greeting` it plays the role of `greeting_done`.
  | { readonly tag: 'speech_done' }
  | {
      readonly tag: 'caller_turn';
      readonly transcript: string;
      // Whisper's language code, or null when unknown. May be unsupported.
      readonly detectedLang: string | null;
      readonly audioMs: number;
    }
  // No or unclear audio.
  | { readonly tag: 'silence' }
  // `turn: null` means the model output was invalid. `claimsReal` rides on the
  // turn, because the model has not seen the transcript when `caller_turn` arrives.
  | { readonly tag: 'model_turn'; readonly turn: ScreeningTurn | HauntTurn | null }
  // Shell shortcut for "the adapter gave up after the repair retry".
  | { readonly tag: 'model_invalid_twice' }
  | { readonly tag: 'digits_typed'; readonly digits: string }
  | { readonly tag: 'confirm_yes' }
  | { readonly tag: 'confirm_no' }
  | { readonly tag: 'keypad_opened' }
  | { readonly tag: 'refused_number' }
  | { readonly tag: 'owner_haunt' }
  | { readonly tag: 'owner_stop' }
  | { readonly tag: 'haunt_tick' }
  | { readonly tag: 'hangup' }
  | { readonly tag: 'rate_limited' }
  | { readonly tag: 'budget_spent' };
