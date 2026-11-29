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
    "Page 100, station line. The transmitter is unattended. Who's calling, and what did you see?",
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
};
