// Key types for the i18n table (call-page design 4.2). A language file typed as `Table`
// fails to compile when it misses a key. `import type` keeps the cycle with pages.ts
// harmless: nothing here is loaded at runtime except STALL_COUNT.

import type { TemplateKey } from '../../core';
import type { PageId } from '../pages';

// Minimum number of stall lines per language (voice.md). Read by the core's stall check
// and by tests.
export const STALL_COUNT = 12;

type StallIdx = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;
export type StallKey = `stall_${StallIdx}`;

// The core's template keys (voice.md "Template lines", minus `notice`, which is a UiKey)
// and the stall lines.
export type TemplateI18nKey = TemplateKey | StallKey;

export type PageKey = `page_${PageId}_${'tape' | 'title' | 'sub' | 'greeting' | 'ended_sub'}`;

// Page-only strings (US-23.4). `call_title` and `call_sub` are the `page_default_title`
// and `page_default_sub` page keys (design 4.1, R-10), so they are not repeated here.
export type UiKey =
  | 'notice_machine'
  | 'notice'
  | 'notice_number'
  | 'tajik_note'
  | 'no_voice'
  | 'cant_record'
  | 'mic_blocked'
  | 'btn_call'
  | 'btn_talk'
  | 'btn_release'
  | 'btn_yes'
  | 'btn_no'
  | 'btn_type_number'
  | 'btn_use_number'
  | 'btn_no_number'
  | 'btn_back'
  | 'btn_hangup'
  | 'btn_call_again'
  | 'hold_hint'
  | 'send_failed'
  | 'number_invalid'
  | 'number_noted'
  | 'unavailable'
  | 'too_many_calls'
  | 'line_dropped'
  | 'hung_up'
  | 'ended_sub'
  | 'ended_number'
  | 'greeting_clip_playing'
  | 'privacy_link'
  | 'status_connecting'
  | 'status_speaking'
  | 'status_your_turn'
  | 'status_recording'
  | 'status_thinking'
  | 'status_ended';

export type I18nKey = TemplateI18nKey | PageKey | UiKey;

export type Table = Readonly<Record<I18nKey, string>>;
