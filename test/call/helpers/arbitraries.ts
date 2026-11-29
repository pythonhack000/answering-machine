// Shared fast-check arbitraries for the call page model tests (P39, design 13.1).
// Used by the model, loopback and controller property tests (P50, P65, P67).
// Every value is plain data. Numbers use the +992 90 000 0000 style (privacy.md section 7).
// Unknown action tags, unknown say kinds and unknown template keys are generated on purpose:
// the pump has to skip them (US-07.8), and a generator that never made one would prove nothing.

import fc from 'fast-check';
import type { Lang } from '../../../src/core';
import type { ErrorCode } from '../../../src/shared/api';
import { MAX_ACTIONS } from '../../../src/call/constants';
import type { PadKey } from '../../../src/call/input/keypad';
import type { Attempts, Raw } from '../../../src/call/protocol/net-plan';
import type { DecodedResponse, WireAction, WireSay } from '../../../src/call/protocol/wire';
import type { CallerEvent, EndScreen, Failure, Input, RequestKind } from '../../../src/call/model/types';

export const arbLang: fc.Arbitrary<Lang> = fc.constantFrom<Lang>('en', 'ru', 'tg');

export const arbStyle: fc.Arbitrary<'normal' | 'possessed'> = fc.constantFrom<'normal' | 'possessed'>(
  'normal',
  'possessed',
);

// Keys the core emits (core TemplateKey). `readback` is included: the Worker never sends it as a
// speak, so it is a plausible "wrong but known" key for the pump to cope with.
const KNOWN_TEMPLATE_KEYS = [
  'greeting',
  'didnt_catch',
  'ask_who',
  'ask_reason',
  'ask_more',
  'ask_number',
  'readback',
  'readback_retry',
  'closing',
  'not_secrets',
  'i_am_machine',
  'cant_answer',
  'emergency',
  'snoozed',
  'heard_before',
  'haunt_drop',
  'haunt_end',
  'out_of_tape',
  'not_taking_calls',
] as const;

// Keys a newer Worker might send that this page has never heard of.
const UNKNOWN_TEMPLATE_KEYS = ['from_the_future', 'ask_colour', '', 'GREETING', 'stall_3', 'constructor'] as const;

type TemplateSay = Extract<WireSay, { readonly kind: 'template' }>;

const arbTemplateKey: fc.Arbitrary<TemplateSay['key']> = fc.oneof(
  { weight: 8, arbitrary: fc.constantFrom(...KNOWN_TEMPLATE_KEYS) },
  // The cast is the point: the decoder passes unknown keys through as data.
  { weight: 2, arbitrary: fc.constantFrom(...UNKNOWN_TEMPLATE_KEYS).map((k) => k as TemplateSay['key']) },
);

// Caller-facing text from the model: plain, markup, control characters, long, empty, emoji.
const arbSayText: fc.Arbitrary<string> = fc.oneof(
  { weight: 5, arbitrary: fc.string({ minLength: 1, maxLength: 80 }) },
  { weight: 1, arbitrary: fc.constantFrom('', '<b>bold</b>', '<img src=x onerror=alert(1)>', '\u0000\u0007x', 'ok 😀 ok') },
  { weight: 1, arbitrary: fc.string({ minLength: 290, maxLength: 320 }) },
  { weight: 1, arbitrary: fc.stringMatching(/^[А-Яа-яӢӣӮӯҚқҒғҲҳҶҷ ,.?]{1,60}$/) },
);

/** A `say` as the decoder returns it, including `unknown`, out-of-range stall indexes and unknown keys. */
export const arbSay: fc.Arbitrary<WireSay> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ kind: fc.constant('template' as const), key: arbTemplateKey, lang: arbLang }) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('stall' as const),
      // 0 to 11 are valid. -1, 12 and 999 must give "skip".
      index: fc.oneof({ weight: 4, arbitrary: fc.integer({ min: 0, max: 11 }) }, { weight: 1, arbitrary: fc.constantFrom(-1, 12, 999) }),
      lang: arbLang,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constantFrom('generated' as const, 'personal' as const),
      text: arbSayText,
      lang: arbLang,
    }),
  },
  { weight: 1, arbitrary: fc.constant<WireSay>({ kind: 'unknown' }) },
);

/** A `speak` action. */
export const arbSpeak: fc.Arbitrary<Extract<WireAction, { readonly tag: 'speak' }>> = fc.record({
  tag: fc.constant('speak' as const),
  say: arbSay,
  style: arbStyle,
});

const arbDigitString: fc.Arbitrary<string> = fc.stringMatching(/^[1-9][0-9]{6,14}$/);

const DIGIT_WORDS: Readonly<Record<string, string>> = {
  '0': 'zero',
  '1': 'one',
  '2': 'two',
  '3': 'three',
  '4': 'four',
  '5': 'five',
  '6': 'six',
  '7': 'seven',
  '8': 'eight',
  '9': 'nine',
};

/** A read-back action with display, spoken and number that agree with one another. */
export const arbReadback: fc.Arbitrary<Extract<WireAction, { readonly tag: 'readback' }>> = fc
  .record({ digits: arbDigitString, lang: arbLang })
  .map(({ digits, lang }) => {
    const words = digits.split('').map((d) => DIGIT_WORDS[d] ?? d);
    const chunks: string[] = [];
    for (let i = 0; i < digits.length; i += 3) chunks.push(digits.slice(i, i + 3));
    return {
      tag: 'readback' as const,
      number: `+${digits}`,
      spoken: `plus ${words.join(' ')}`,
      display: `+${chunks.join(' ')}`,
      chunks,
      lang,
    };
  });

/** Any action the page can be handed, including the `unknown` the decoder produces for a future tag. */
export const arbAction: fc.Arbitrary<WireAction> = fc.oneof(
  { weight: 6, arbitrary: arbSpeak },
  { weight: 3, arbitrary: fc.constant<WireAction>({ tag: 'listen' }) },
  { weight: 2, arbitrary: fc.constant<WireAction>({ tag: 'show_keypad' }) },
  { weight: 2, arbitrary: arbReadback },
  { weight: 2, arbitrary: fc.constant<WireAction>({ tag: 'unknown' }) },
);

const arbEndKind = fc.constantFrom('done' as const, 'not_taking_calls' as const, 'out_of_tape' as const, 'rate_limited' as const);

/**
 * A decoded response. `ended` is true for about a fifth of the values. `endKind` is set only
 * when `ended` is true, as the Worker does. `callToken` is present for about half of them, so
 * the same generator serves `start` and later responses (the reducer reads it only for `start`).
 */
export const arbResponse: fc.Arbitrary<DecodedResponse> = fc
  .record({
    seq: fc.integer({ min: 0, max: 1000 }),
    serverNowMs: fc.integer({ min: 0, max: 2_000_000_000_000 }),
    ended: fc.oneof({ weight: 4, arbitrary: fc.constant(false) }, { weight: 1, arbitrary: fc.constant(true) }),
    endKind: arbEndKind,
    retryAfterSec: fc.oneof(
      { weight: 2, arbitrary: fc.constant<number | null>(null) },
      { weight: 1, arbitrary: fc.integer({ min: 0, max: 86_400 }) },
    ),
    actions: fc.array(arbAction, { maxLength: MAX_ACTIONS }),
    token: fc.option(fc.stringMatching(/^[A-Za-z0-9_-]{16,32}$/), { nil: null }),
  })
  .map(({ seq, serverNowMs, ended, endKind, retryAfterSec, actions, token }): DecodedResponse => {
    const base = { seq, serverNowMs, ended, endKind: ended ? endKind : null, retryAfterSec, actions };
    return token === null ? base : { ...base, callToken: token };
  });

const arbError: fc.Arbitrary<ErrorCode | null> = fc.constantFrom<ErrorCode | null>(
  null,
  'bad_request',
  'unsupported_media_type',
  'payload_too_large',
  'audio_too_long',
  'rate_limited',
  'unauthorized',
  'not_found',
  'busy',
  'stale',
  'ai_unavailable',
  'internal',
);

/** HTTP and network outcomes for `decide`. The status and the code need not agree: the page must cope. */
export const arbRaw: fc.Arbitrary<Raw> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<Raw>({ tag: 'ok' }) },
  { weight: 2, arbitrary: fc.constant<Raw>({ tag: 'network' }) },
  {
    weight: 5,
    arbitrary: fc.record({
      tag: fc.constant('http' as const),
      status: fc.constantFrom(200, 400, 401, 404, 409, 413, 415, 429, 500, 502, 503),
      code: arbError,
      retryAfterSec: fc.oneof(
        { weight: 2, arbitrary: fc.constant<number | null>(null) },
        { weight: 1, arbitrary: fc.integer({ min: 0, max: 100_000 }) },
      ),
    }),
  },
);

export const arbAttempts: fc.Arbitrary<Attempts> = fc.record({
  network: fc.constantFrom<0 | 1>(0, 1),
  busy: fc.constantFrom<0 | 1 | 2>(0, 1, 2),
});

export const arbRequestKind: fc.Arbitrary<RequestKind> = fc.constantFrom<RequestKind>('start', 'turn', 'event', 'tick');

/** The events the page sends, as `InFlight.event` and `Input.response.event` carry them. */
export const arbCallerEvent: fc.Arbitrary<CallerEvent> = fc.oneof(
  fc.constant<CallerEvent>({ tag: 'speech_done' }),
  fc.constant<CallerEvent>({ tag: 'confirm_yes' }),
  fc.constant<CallerEvent>({ tag: 'confirm_no' }),
  fc.stringMatching(/^\+?[0-9]{1,15}$/).map((digits): CallerEvent => ({ tag: 'digits_typed', digits })),
  fc.constant<CallerEvent>({ tag: 'refused_number' }),
  fc.constant<CallerEvent>({ tag: 'haunt_tick' }),
  fc.constant<CallerEvent>({ tag: 'hangup' }),
);

const arbEndScreen: fc.Arbitrary<EndScreen> = fc.oneof(
  fc.constantFrom<EndScreen>(
    { kind: 'done' },
    { kind: 'hung_up' },
    { kind: 'not_taking_calls' },
    { kind: 'out_of_tape' },
    { kind: 'unavailable' },
    { kind: 'line_dropped' },
  ),
  fc.option(fc.integer({ min: 1, max: 60 }), { nil: null }).map((waitMin): EndScreen => ({ kind: 'rate_limited', waitMin })),
);

export const arbFailure: fc.Arbitrary<Failure> = fc.oneof(
  arbEndScreen.map((screen): Failure => ({ tag: 'end', screen })),
  fc.constantFrom<'hold_hint' | 'send_failed'>('hold_hint', 'send_failed').map((hint): Failure => ({ tag: 'recoverable', hint })),
);

const arbPadKey: fc.Arbitrary<PadKey> = fc.constantFrom<PadKey>(
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+', 'back',
);

// A hold: mostly real holds, some accidents below MIN_HOLD_MS, some at the cap.
const arbHeldMs: fc.Arbitrary<number> = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 400, max: 14_000 }) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 399 }) },
  { weight: 1, arbitrary: fc.constantFrom(14_000, 14_150, 20_000) },
);

const arbStartRequestKind = fc.constantFrom<RequestKind>('start');

/**
 * One page input. Weighted so that a random sequence still reaches the interesting states:
 * lots of responses and line_finished (they move the call along), fewer pagehide and
 * idle_timeout (they end it). A request result that matches nothing in flight is allowed,
 * the reducer has to ignore it.
 */
export const arbInput: fc.Arbitrary<Input> = fc.oneof(
  { weight: 2, arbitrary: arbLang.map((lang): Input => ({ tag: 'lang_picked', lang })) },
  { weight: 4, arbitrary: fc.constant<Input>({ tag: 'call_tapped' }) },
  {
    weight: 4,
    arbitrary: fc
      .constantFrom<'granted' | 'denied' | 'unavailable'>('granted', 'granted', 'granted', 'denied', 'unavailable')
      .map((result): Input => ({ tag: 'mic_result', result })),
  },
  {
    weight: 14,
    arbitrary: fc
      .record({ req: fc.oneof({ weight: 1, arbitrary: arbStartRequestKind }, { weight: 4, arbitrary: arbRequestKind }), event: fc.option(arbCallerEvent, { nil: null }), response: arbResponse })
      .map(({ req, event, response }): Input => ({ tag: 'response', req, event: req === 'start' || req === 'turn' ? null : event, response })),
  },
  {
    weight: 4,
    arbitrary: fc
      .record({ req: arbRequestKind, failure: arbFailure })
      .map(({ req, failure }): Input => ({ tag: 'request_failed', req, failure })),
  },
  // The id is usually a small number, so it often matches the current line and sometimes does not.
  { weight: 10, arbitrary: fc.integer({ min: 0, max: 6 }).map((id): Input => ({ tag: 'line_finished', id })) },
  { weight: 5, arbitrary: fc.constant<Input>({ tag: 'beep_done' }) },
  { weight: 6, arbitrary: fc.constant<Input>({ tag: 'press' }) },
  { weight: 6, arbitrary: arbHeldMs.map((heldMs): Input => ({ tag: 'release', heldMs })) },
  { weight: 5, arbitrary: fc.integer({ min: 0, max: 14_150 }).map((audioMs): Input => ({ tag: 'recording_ready', audioMs })) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'recording_failed' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'recording_cancelled' }) },
  { weight: 4, arbitrary: fc.constantFrom<'yes' | 'no'>('yes', 'no').map((answer): Input => ({ tag: 'confirm', answer })) },
  { weight: 3, arbitrary: fc.constant<Input>({ tag: 'keypad_open' }) },
  { weight: 6, arbitrary: arbPadKey.map((key): Input => ({ tag: 'keypad_key', key })) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'keypad_back' }) },
  { weight: 3, arbitrary: fc.constant<Input>({ tag: 'keypad_submit' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'no_number' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'hangup_tapped' }) },
  { weight: 4, arbitrary: fc.constant<Input>({ tag: 'tick' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'idle_timeout' }) },
  { weight: 2, arbitrary: fc.constant<Input>({ tag: 'interaction' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'hint_timeout' }) },
  { weight: 1, arbitrary: fc.constant<Input>({ tag: 'pagehide' }) },
  { weight: 1, arbitrary: fc.boolean().map((value): Input => ({ tag: 'reduced_motion', value })) },
);

/** A random input sequence. Property tests that need guided prefixes build them in loopback.ts (P66). */
export const arbInputSequence: fc.Arbitrary<readonly Input[]> = fc.array(arbInput, { maxLength: 60 });
