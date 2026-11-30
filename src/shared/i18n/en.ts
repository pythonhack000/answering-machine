// English caller-facing text (voice.md template lines, call-page US-23.4, design 4.2).
// Typed as `Table`, so a missing key is a compile error.
//
// Rules for every value: calm and polite, no exclamation marks, no emoji, no claim to be
// human, no promise on the owner's behalf, no verdict. Stall lines carry no digit, URL,
// name or instruction, and stay within 20 words (voice.md, Haunt hard rules).

import type { Table } from './keys';

export const EN: Table = {
  // Template lines (voice.md "Template lines"). `notice` follows open point C-1 as assumed
  // in the requirements: the full recording notice, with `notice_machine` shown as its own
  // element and `notice_number` as the sentence about the callback number.
  greeting: "Hello. You've reached the answering machine. Who's calling, and what's it about?",
  didnt_catch: "I didn't catch that. Could you say it again?",
  ask_who: 'Who is calling, please?',
  ask_reason: 'What is it about, in a few words?',
  ask_more: 'Is there anything else you want me to pass on?',
  ask_number: 'What number can the owner call you back on?',
  readback: 'I heard: {digits}. Is that right?',
  readback_retry: 'Sorry. Please say the number again, or type it.',
  closing: 'Message recorded. Goodbye.',
  not_secrets: "Please don't tell me that. I don't need it.",
  i_am_machine: "I'm an automated answering machine.",
  cant_answer: "I can't answer that. I'll pass your question on.",
  emergency:
    'This is an answering machine. If it is an emergency, please call your local emergency number.',
  snoozed: "He can't talk right now. I'll pass it on.",
  heard_before: "I've heard your voice before.",
  haunt_drop: "I'm sorry, my tape was slipping. Let's start again. What is this about?",
  haunt_end: 'The tape has run out. Goodbye.',
  out_of_tape: 'The machine is out of tape for today. Please try again tomorrow.',
  not_taking_calls: 'This line is not taking calls.',

  // Haunt stall lines, 12 in total (STALL_COUNT).
  stall_0: 'Sorry, the tape is slipping. Could you say that again, slowly?',
  stall_1: 'Hold on. The tape is slipping. Where was I?',
  stall_2: 'Click. Whirr. One moment, please.',
  stall_3: 'Is it raining where you are?',
  stall_4: 'Do you know how to fix a reel?',
  stall_5: 'The tape is making that noise again.',
  stall_6: 'I am sorry, I lost the beginning. Who did you say you were?',
  stall_7: 'Did you hear someone breathing? No? Oh, that is only the machine.',
  stall_8: 'One moment. I think it was on the other tape.',
  stall_9: 'Sorry, what was that? The tape is slipping.',
  stall_10: 'Please say that once more. The reel is very slow today.',
  stall_11: 'Wait. Let me find the right tape.',

  // Page copy. The default page is generic (open point C-2). The Page 100 copy comes from
  // docs/design/call.html.
  page_default_tape: 'Answering machine',
  page_default_title: "You're calling an answering machine.",
  page_default_sub:
    'An answering machine picks up. It asks a few questions and writes down what you say for the owner.',
  page_default_greeting: "Hello. You've reached the answering machine. Who's calling, and what's it about?",
  page_default_ended_sub: 'The owner has your message.',

  page_page100_tape: 'Page 100: station line',
  page_page100_title: "You've reached the Page 100 station line.",
  page_page100_sub:
    'Leave a message for the teletext station: a correction, an idea for a page, or something you saw on 666.',
  page_page100_greeting:
    "Page one hundred station line. The transmitter is unattended. Who's calling, and what did you see?",
  page_page100_ended_sub: 'The station has your message.',

  // Notices, shown before the microphone opens (privacy.md section 1).
  notice_machine: 'You are talking to an automated answering machine.',
  notice:
    'You are talking to an automated answering machine. What you say is kept as text for the owner. No audio is stored.',
  notice_number: 'If you leave a callback number, the owner may keep it.',
  tajik_note:
    'No Tajik voice is available. The greeting is a recording. Questions appear as text and are read by a Russian voice.',
  no_voice:
    "No voice for this language is available on this device. The machine's lines appear as text.",
  cant_record:
    'This browser cannot record from the microphone. Please open this page in Chrome or Safari.',
  mic_blocked:
    'The microphone is blocked or missing. Allow it in your browser settings, then tap Call again.',

  // Buttons.
  btn_call: 'Call',
  btn_talk: 'Hold to talk',
  btn_release: 'Release when done',
  btn_yes: "Yes, that's right",
  btn_no: "No, that's wrong",
  btn_type_number: 'Type the number',
  btn_use_number: 'Use this number',
  btn_no_number: 'I do not want to leave a number',
  btn_back: 'Back',
  btn_backspace: 'Delete last digit',
  btn_hangup: 'Hang up',
  btn_call_again: 'Call again',

  // Hints, errors and end screens.
  hold_hint: 'Hold the button while you talk. Let go when you are done.',
  send_failed: 'That did not go through. Please hold the button and say it again.',
  number_invalid: 'That does not look like a phone number. Please check it and try again.',
  number_noted: 'Noted.',
  unavailable: 'The machine is not answering right now. Please try again later.',
  too_many_calls: 'Too many calls from this connection. Please try again later.',
  line_dropped: 'The line dropped. Please call again.',
  hung_up: 'Call ended.',
  ended_sub: 'The owner has your message.',
  ended_number: 'Your number: {digits}',
  greeting_clip_playing: 'Playing the recorded greeting.',
  privacy_link: 'Privacy',

  // Status line, one per state (US-19.4).
  status_connecting: 'Connecting.',
  status_speaking: 'The machine is speaking.',
  status_your_turn: 'Your turn. Speak after the beep.',
  status_recording: 'Recording. Release when done.',
  status_thinking: 'One moment.',
  status_ended: 'The call has ended.',

  // Owner deck (owner-deck R14.9). Placeholders in braces: {time}, {n}, {name}, {count},
  // {max}, {seconds}, {days}, {caller}, {owner}, {word}.

  // PIN gate (R1). The wrong-PIN line is fixed and does not say whether the link or the
  // PIN was wrong (R1.4).
  deck_pin_title: 'Enter your PIN',
  deck_pin_label: 'PIN',
  deck_pin_submit: 'Open the deck',
  deck_pin_invalid: 'The PIN is 6 to 12 digits.',
  deck_pin_wrong: 'That did not work. Check the link and the PIN, then try again.',
  deck_pin_wait: 'Too many tries. Please wait {seconds} seconds.',
  deck_logout: 'Log out',

  // Filters and Tape_Index (R2, R9.15, R10, R11.10).
  deck_filter_label: 'Filter the tape',
  deck_filter_all: 'All',
  deck_filter_real: 'Real',
  deck_filter_sales: 'Sales',
  deck_filter_scam: 'Scam',
  deck_filter_unsorted: 'Unsorted',
  deck_kind_real: 'Real',
  deck_kind_sales: 'Sales',
  deck_kind_scam: 'Scam',
  deck_kind_unsorted: 'Unsorted',
  deck_tape_empty: 'The tape is empty for this filter.',
  deck_tape_loading: 'Rewinding',
  deck_tape_more: 'More tape',
  deck_marker_live: 'Live',
  deck_marker_sorting: 'Sorting',
  deck_marker_unread: 'Unread',
  deck_marker_haunted: 'Haunted',
  deck_marker_message: 'Message',
  deck_unknown_caller: 'Unknown caller',
  deck_heard_name: 'heard',
  deck_call_n: 'Call {n}',
  deck_repeat_busy: '{name} called {n} times while you were busy',
  deck_ghost_label: 'Earlier call from the same device, {time}',
  deck_counter_label: '{count} unread messages',

  // Mark as read and erase (R3).
  deck_mark_read: 'Mark as read',
  deck_mark_unread: 'Mark as unread',
  deck_erase: 'Erase',
  deck_erase_confirm: 'Erase the message from {caller}, {time}? This cannot be undone.',
  deck_erase_yes: 'Erase it',
  deck_erase_no: 'Keep it',

  // Slip (R4, R5).
  deck_slip_title: 'While you were out',
  deck_slip_from: 'From',
  deck_slip_phone: 'Phone',
  deck_slip_language: 'Language',
  deck_slip_reason: 'Reason',
  deck_phone_confirmed: 'confirmed, read back',
  deck_phone_refused: 'Refused to leave a number',
  deck_phone_withheld: 'Withheld',
  deck_language_line: '{caller}, brief in {owner}',
  deck_lang_en: 'English',
  deck_lang_ru: 'Russian',
  deck_lang_tg: 'Tajik',
  deck_tick_please_call: 'Please call',
  deck_tick_will_call_again: 'Will call again',
  deck_tick_wants_to_meet: 'Wants to meet',
  deck_tick_urgent: 'Urgent',
  deck_tick_on: 'checked',
  deck_tick_off: 'not checked',
  deck_could_not_classify: 'The call could not be classified. Read the transcript below.',
  deck_transcript_show: 'Show transcript',
  deck_transcript_hide: 'Hide transcript',
  deck_transcript_caller: 'Caller',
  deck_transcript_machine: 'Machine',
  deck_transcript_marker: 'auto-transcribed, check the wording',
  deck_stamp: 'Do not call back',
  deck_call_back: 'Call back',
  deck_copy_number: 'Copy number',
  deck_copied: 'Number copied.',
  deck_copy_manual: 'Copying did not work. The number is selected, copy it by hand.',
  deck_block_caller: 'Block this caller',
  deck_name_and_rule: 'Name and rule',

  // Playback and sound (R12, R13).
  deck_play: 'Play message',
  deck_playing: 'Playing',
  deck_skip: 'Skip',
  deck_sound: 'Sound',
  deck_no_voice: 'No voice is available. The lines are shown as text.',

  // Haunt and live (R9, R17.7).
  deck_haunt_start: 'Haunt this caller',
  deck_haunt_requested: 'Haunt requested',
  deck_haunt_stop: 'Stop haunting',
  deck_haunt_stop_requested: 'Stop requested',
  deck_haunt_counter: "You wasted {time} of a scammer's time",
  deck_haunt_line: 'The machine stalled the caller for {time}.',
  deck_haunt_claimed_real: 'Caller said they were real while being haunted',
  deck_call_ended: 'The call has already ended',
  deck_announce_live: 'A new call is coming in.',
  deck_announce_haunt_done: 'The haunt has ended.',

  // Rule form and Callers panel (R8).
  deck_rule_title: 'Name and rule',
  deck_rule_name: 'Name',
  deck_rule_rule: 'Rule',
  deck_rule_snooze: 'Snooze for',
  deck_rule_greeting: 'Personal greeting',
  deck_rule_greeting_count: '{count} of {max}',
  deck_rule_haunt_allow: 'Allow Haunt for this caller',
  deck_rule_answer: 'Answer',
  deck_rule_answer_help: 'The machine screens the call and writes a brief.',
  deck_rule_ignore: 'Ignore',
  deck_rule_ignore_help: 'The machine does not pick up. Nothing reaches the deck.',
  deck_rule_haunt: 'Haunt',
  deck_rule_haunt_help: 'The machine keeps this caller busy with slow, confused answers.',
  deck_rule_not_now: 'Not now',
  deck_rule_not_now_help: 'The machine takes a message and stays quiet on the deck until the snooze ends.',
  deck_rule_never: 'Never',
  deck_rule_never_help: 'Ignored for good. You can undo it in the Callers panel.',
  deck_snooze_1h: '1 hour',
  deck_snooze_tonight: 'Until tonight',
  deck_snooze_until_cleared: 'Until I clear it',
  deck_rule_save: 'Save',
  deck_rule_cancel: 'Cancel',
  deck_rule_note:
    'Ignore and Never apply to the same device at its next call. A rule saved for a confirmed number only names the caller and notifies you, because the number is not known when the call starts.',
  deck_rule_secret_note: 'The caller never learns that a rule applies.',
  deck_rule_err_name: 'The name must be 1 to 60 characters.',
  deck_rule_err_snooze: 'Choose how long to snooze.',
  deck_rule_err_greeting: 'The greeting can be at most 200 characters.',
  deck_callers_title: 'Callers',
  deck_callers_empty: 'No callers named yet.',
  deck_callers_undo: 'Undo',
  deck_callers_edit: 'Edit',
  deck_callers_snooze_until: 'Snoozed until {time}',
  deck_callers_snooze_ended: 'Snooze ended',
  deck_callers_greeting_set: 'Personal greeting set',

  // Settings (R14, R3.8).
  deck_settings_title: 'Settings',
  deck_settings_lang: 'Your language',
  deck_settings_default_rule: 'Default rule for everyone',
  deck_settings_haunt: 'Allow Haunt',
  deck_settings_quiet: 'Quiet hours',
  deck_settings_quiet_start: 'Quiet hours start (HH:MM)',
  deck_settings_quiet_end: 'Quiet hours end (HH:MM)',
  deck_settings_timezone: 'Time zone',
  deck_settings_country: 'Default country',
  deck_settings_retention: 'Messages are deleted after {days} days.',
  deck_settings_quiet_note: 'Messages taken in quiet hours are marked not urgent.',
  deck_settings_haunt_note:
    'Haunt starts only on a high-confidence scam, or when you tap Haunt this caller.',
  deck_settings_save: 'Save settings',
  deck_settings_saved: 'Settings saved.',
  deck_settings_err_time: 'Use the form HH:MM, for example 22:00.',
  deck_settings_err_timezone: 'Enter a time zone, for example Asia/Dushanbe.',
  deck_settings_invalid: 'The settings were not accepted. Check the values and try again.',
  deck_erase_all: 'Erase all tapes',
  deck_erase_all_word: 'ERASE',
  deck_erase_all_prompt: 'To erase every message, type {word}.',
  deck_erase_all_confirm: 'Erase all tapes',

  // Check a message (R11).
  deck_check_title: 'Check a message',
  deck_check_label: 'Paste a text or messenger message',
  deck_check_count: '{count} of {max}',
  deck_check_button: 'Check',
  deck_check_pending: 'Checking.',
  deck_check_err_empty: 'Paste a message first.',
  deck_check_err_too_long: 'The message is too long.',
  deck_check_invalid: 'The message was not accepted. Check the text and try again.',

  // Error lines (R15), the targets of `errorKeyFor`. The server message is never shown.
  deck_error_network: 'Cannot reach the machine.',
  deck_error_internal: 'Something went wrong inside the machine. Please try again.',
  deck_error_rate_limited: 'Too many requests. Please wait {seconds} seconds.',
  deck_error_ai_unavailable: 'The machine is out of tape for today. Try again in {seconds} seconds.',
  deck_error_invalid_input: 'That was not accepted. Check it and try again.',
  deck_error_unauthorized: 'Please enter your PIN again.',
  deck_error_forbidden: 'That is not allowed.',
  deck_error_not_found: 'That message is no longer on the tape.',
  deck_error_not_live: 'The call has already ended',
  deck_error_busy: 'The machine is busy. Please try again in a moment.',
  deck_error_stale: 'This changed while you were looking. The tape was refreshed.',
  deck_error_setup_closed: 'Setup is already closed.',

  // Demo deck banner.
  deck_demo_banner: 'Demo deck: two recorded sample calls. Nothing you do here is saved.',
};
