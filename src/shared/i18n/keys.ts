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
  | 'btn_backspace'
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

// Owner deck strings (owner-deck design, "i18n"; Requirements 14.9, 18.2). All carry the
// `deck_` prefix. Placeholders are written `{name}` in the values. The ones in use:
// {time} (m:ss or a clock time), {n}, {name}, {count}, {max}, {seconds}, {days},
// {caller}, {owner}.
export type DeckKey =
  // PIN gate (R1)
  | 'deck_pin_title'
  | 'deck_pin_label'
  | 'deck_pin_submit'
  | 'deck_pin_invalid'
  | 'deck_pin_wrong'
  | 'deck_pin_wait' // {seconds}
  | 'deck_logout'
  // Filters and Tape_Index (R2, R3, R9.15, R10, R11.10)
  | 'deck_filter_label'
  | 'deck_filter_all'
  | 'deck_filter_real'
  | 'deck_filter_sales'
  | 'deck_filter_scam'
  | 'deck_filter_unsorted'
  | 'deck_kind_real'
  | 'deck_kind_sales'
  | 'deck_kind_scam'
  | 'deck_kind_unsorted'
  | 'deck_tape_empty'
  | 'deck_tape_loading'
  | 'deck_tape_more'
  | 'deck_marker_live'
  | 'deck_marker_sorting'
  | 'deck_marker_unread'
  | 'deck_marker_haunted'
  | 'deck_marker_message'
  | 'deck_unknown_caller'
  | 'deck_heard_name'
  | 'deck_call_n' // {n}
  | 'deck_repeat_busy' // {name}, {n}
  | 'deck_ghost_label' // {time}
  | 'deck_counter_label' // {count}
  // Message counter, read state, delete (R3)
  | 'deck_mark_read'
  | 'deck_mark_unread'
  | 'deck_erase'
  | 'deck_erase_confirm' // {caller}, {time}
  | 'deck_erase_yes'
  | 'deck_erase_no'
  // Slip (R4, R5)
  | 'deck_slip_title'
  | 'deck_slip_from'
  | 'deck_slip_phone'
  | 'deck_slip_language'
  | 'deck_slip_reason'
  | 'deck_phone_confirmed'
  | 'deck_phone_refused'
  | 'deck_phone_withheld'
  | 'deck_language_line' // {caller}, {owner}
  | 'deck_lang_en'
  | 'deck_lang_ru'
  | 'deck_lang_tg'
  | 'deck_tick_please_call'
  | 'deck_tick_will_call_again'
  | 'deck_tick_wants_to_meet'
  | 'deck_tick_urgent'
  | 'deck_tick_on'
  | 'deck_tick_off'
  | 'deck_could_not_classify'
  | 'deck_transcript_show'
  | 'deck_transcript_hide'
  | 'deck_transcript_caller'
  | 'deck_transcript_machine'
  | 'deck_transcript_marker'
  | 'deck_stamp'
  | 'deck_call_back'
  | 'deck_copy_number'
  | 'deck_copied'
  | 'deck_copy_manual'
  | 'deck_block_caller'
  | 'deck_name_and_rule'
  // Playback and sound (R12, R13)
  | 'deck_play'
  | 'deck_playing'
  | 'deck_skip'
  | 'deck_sound'
  | 'deck_no_voice'
  // Haunt and live (R9, R17.7)
  | 'deck_haunt_start'
  | 'deck_haunt_requested'
  | 'deck_haunt_stop'
  | 'deck_haunt_stop_requested'
  | 'deck_haunt_counter' // {time}
  | 'deck_haunt_line' // {time}
  | 'deck_haunt_claimed_real'
  | 'deck_call_ended'
  | 'deck_announce_live'
  | 'deck_announce_haunt_done'
  // Rule form and Callers panel (R8)
  | 'deck_rule_title'
  | 'deck_rule_name'
  | 'deck_rule_rule'
  | 'deck_rule_snooze'
  | 'deck_rule_greeting'
  | 'deck_rule_greeting_count' // {count}, {max}
  | 'deck_rule_haunt_allow'
  | 'deck_rule_answer'
  | 'deck_rule_answer_help'
  | 'deck_rule_ignore'
  | 'deck_rule_ignore_help'
  | 'deck_rule_haunt'
  | 'deck_rule_haunt_help'
  | 'deck_rule_not_now'
  | 'deck_rule_not_now_help'
  | 'deck_rule_never'
  | 'deck_rule_never_help'
  | 'deck_snooze_1h'
  | 'deck_snooze_tonight'
  | 'deck_snooze_until_cleared'
  | 'deck_rule_save'
  | 'deck_rule_cancel'
  | 'deck_rule_note'
  | 'deck_rule_secret_note'
  | 'deck_rule_err_name'
  | 'deck_rule_err_snooze'
  | 'deck_rule_err_greeting'
  | 'deck_callers_title'
  | 'deck_callers_empty'
  | 'deck_callers_undo'
  | 'deck_callers_edit'
  | 'deck_callers_snooze_until' // {time}
  | 'deck_callers_snooze_ended'
  | 'deck_callers_greeting_set'
  // Settings (R14, R3.8)
  | 'deck_settings_title'
  | 'deck_settings_lang'
  | 'deck_settings_default_rule'
  | 'deck_settings_haunt'
  | 'deck_settings_quiet'
  | 'deck_settings_quiet_start'
  | 'deck_settings_quiet_end'
  | 'deck_settings_timezone'
  | 'deck_settings_country'
  | 'deck_settings_retention' // {days}
  | 'deck_settings_quiet_note'
  | 'deck_settings_haunt_note'
  | 'deck_settings_save'
  | 'deck_settings_saved'
  | 'deck_settings_err_time'
  | 'deck_settings_err_timezone'
  | 'deck_settings_invalid'
  | 'deck_erase_all'
  | 'deck_erase_all_word'
  | 'deck_erase_all_prompt' // {word}
  | 'deck_erase_all_confirm'
  // Check a message (R11)
  | 'deck_check_title'
  | 'deck_check_label'
  | 'deck_check_count' // {count}, {max}
  | 'deck_check_button'
  | 'deck_check_pending'
  | 'deck_check_err_empty'
  | 'deck_check_err_too_long'
  | 'deck_check_invalid'
  // Error lines (R15), the targets of `errorKeyFor`
  | 'deck_error_network'
  | 'deck_error_internal'
  | 'deck_error_rate_limited' // {seconds}
  | 'deck_error_ai_unavailable' // {seconds}
  | 'deck_error_invalid_input'
  | 'deck_error_unauthorized'
  | 'deck_error_forbidden'
  | 'deck_error_not_found'
  | 'deck_error_not_live'
  | 'deck_error_busy'
  | 'deck_error_stale'
  | 'deck_error_setup_closed'
  // Demo deck banner
  | 'deck_demo_banner';

export type I18nKey = TemplateI18nKey | PageKey | UiKey | DeckKey;

export type Table = Readonly<Record<I18nKey, string>>;
