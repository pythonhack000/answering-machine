// Shared types for src/core. Types only: no runtime code lives here.

export type Lang = 'en' | 'ru' | 'tg';

// Pure code returns Result values instead of throwing (tech.md, error handling).
export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

// Branded so an unvalidated string cannot reach save_number, readback or Brief.phone.
// Only phone/normalise.ts and phone/e164.ts create values. The brand is erased at
// runtime, so serialisation stays plain JSON.
export type E164 = string & { readonly __e164: unique symbol };

export type CallerRule = 'answer' | 'ignore' | 'haunt' | 'not_now' | 'never';

// Spoken template keys from the i18n table (voice.md). Core emits keys, never text.
// `i_am_machine` and `cant_answer` are chosen by the model's `intent` flag, but the
// words always come from the table (design D5).
export type TemplateKey =
  | 'greeting'
  | 'didnt_catch'
  | 'ask_who'
  | 'ask_reason'
  | 'ask_more'
  | 'ask_number'
  | 'readback'
  | 'readback_retry'
  | 'closing'
  | 'not_secrets'
  | 'i_am_machine'
  | 'cant_answer'
  | 'emergency'
  | 'snoozed'
  | 'heard_before'
  | 'haunt_drop'
  | 'haunt_end'
  | 'out_of_tape'
  | 'not_taking_calls';

// Fixed fallback questions, used in this order. `ask_number` is deliberately absent:
// the number question is never a fallback.
export type FallbackKey = 'ask_who' | 'ask_reason' | 'ask_more';

// Index into the i18n stall list, 0..stallCount-1 (key `stall_{n}`).
export type StallIndex = number;
