# Design: call core (pure functions)

Scope: `src/core/` only, as in `requirements.md`. The Worker, D1, the call page, the deck and the prompt text are out of scope. Prompt inputs and outputs are specified here as types and wire JSON. The prompt wording goes in `src/worker/prompts.ts` later.

Stack facts this design relies on (`tech.md`, verified 2026-11-29 on the Free account): `@cf/meta/llama-3.1-8b-instruct` returns chat completions (it classified a fake bank call as SCAM in JSON), and `@cf/openai/whisper-large-v3-turbo` transcribes Russian with language detection. Neither returns 403. The Worker uses the `AI` binding, so there is no key. The core never calls a model. It receives model output as strings and as events, and treats both as untrusted.

## 1. Principles

- **Functional core.** No `Date.now()`, `Math.random()`, `fetch`, D1, DOM or `console` in `src/core/`. Time is `ctx.nowMs`. Variety (which stall line) comes from `ctx.seed`, an integer the shell supplies.
- **Zero runtime dependencies in core.** Validators are small hand-written functions (`tech.md` allows this when bundle size matters). No zod in `src/core/`.
- **State holds counters and flags, not text.** The transcript lives in the shell. The state machine sees each transcript once, in `caller_turn`, runs phrase matching on it, and forgets it. This keeps state small, serialisable and free of caller data.
- **Branded `E164`.** `type E164 = string & { readonly __e164: unique symbol }`. Only `normalise.ts` can create one. `save_number`, `readback` and `Brief.phone` accept only `E164`, so an unvalidated number cannot reach them. The brand is erased at runtime, so serialisation is plain JSON.
- **No `undefined` in data.** `exactOptionalPropertyTypes` is on. Absent values are `null`.
- **Exhaustiveness.** Every `switch` on a union ends with `assertNever(x: never): never`. This is the one allowed `throw` (programmer error).

## 2. File layout

```
src/core/
  types.ts                 Lang, Result, E164, TemplateKey, StallKey, FallbackKey, CallerRule
  limits.ts                all numeric constants (one place)
  assert-never.ts

  text/
    sanitise.ts            stripControl, bound, scrubDigitRuns
    shape-turn.ts          shapeTurn
    phrases.ts             phrase tables per Lang: real, distress, emergency, refusal, yes, no, verdict, promise
    match-phrase.ts        normaliseForMatch, matchesAny
    haunt-filter.ts        filterHauntOutput
    lang-script.ts         looksLikeLang
    confirm.ts             parseYesNo

  phone/
    digit-words.ts         word tables en, ru, tg (data only)
    tokenise.ts            text -> Token[]
    normalise.ts           normalisePhone
    choose-number.ts       chooseNumber
    readback.ts            buildReadback, renderReadbackSentence

  machine/
    state.ts               CallState, CallData, initialState
    events.ts              CallEvent
    effects.ts             Effect, SpeakSpec, FinishReason
    context.ts             StepContext, CallerRule, HauntPolicy
    step.ts                step (dispatcher, global guards)
    screening.ts           handlers for idle..asking
    number.ts              handlers for ask_number, readback, keypad
    haunt.ts               handlers for haunt, hauntElapsedMs
    closing.ts             handlers for closing, hangup, end helpers
    fallback.ts            fixed question list, stall picker

  turn/
    schema.ts              ScreeningTurn, HauntTurn types and validators
    parse-turn.ts          parseScreeningTurn, parseHauntTurn

  classifier/
    schema.ts              Classification, ParseError, CLASSIFIER_JSON_SCHEMA, bounds
    extract-json.ts        extractFirstObject
    parse.ts               parseClassifierOutput
    serialise.ts           serialiseClassification
    brief.ts               buildBrief, Brief, CallFacts

  prompt-io.ts             prompt input types (data only, no text)
  index.ts                 named re-exports
```

Tests live in `test/core/` and use the file names from the requirements' property table (section 8 below lists them).

## 3. Shared types and constants

```ts
// types.ts
export type Lang = 'en' | 'ru' | 'tg';
export type Result<T, E> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };
export type E164 = string & { readonly __e164: unique symbol };
export type CallerRule = 'answer' | 'ignore' | 'haunt' | 'not_now' | 'never';

// Spoken template keys: i18n table keys from voice.md. Core emits keys, never text.
export type TemplateKey =
  | 'greeting' | 'didnt_catch' | 'ask_who' | 'ask_reason' | 'ask_more' | 'ask_number'
  | 'readback' | 'readback_retry' | 'closing' | 'not_secrets' | 'i_am_machine'
  | 'cant_answer' | 'emergency' | 'snoozed' | 'heard_before' | 'haunt_drop'
  | 'haunt_end' | 'out_of_tape' | 'not_taking_calls';
export type FallbackKey = 'ask_who' | 'ask_reason' | 'ask_more';       // fixed order
export type StallIndex = number;                                       // 0..STALL_COUNT-1, i18n stall_{n}
```

`i_am_machine` and `cant_answer` are in the key list but are produced by the model turn schema flag `intent` (section 6.1), not by core phrase matching. See decision D5.

```ts
// limits.ts  (one object, passed in ctx so tests can shrink it)
export interface Limits {
  readonly questionCap: 4;                 // follow-up questions, number question excluded (D1)
  readonly audioCapMs: 60_000;
  readonly readbackRetries: 1;
  readonly hauntCapMs: 600_000;
  readonly hauntConfidence: 0.85;          // placeholder (D2), one place to change
  readonly hauntDropExtraQuestions: 0;
  readonly screeningTurnMaxWords: 25;
  readonly hauntTurnMaxWords: 20;
  readonly stallCount: 12;                 // minimum per language in the i18n table
  readonly longDigitRun: 6;                // not_secrets trigger
  readonly maxTranscriptChars: 1_000;      // per caller turn, enforced by sanitise
}
export const DEFAULT_LIMITS: Limits;
```

Field bounds for parsed model strings (also in `limits.ts`): `reason` 200 chars, `summary` 400 chars, `callerName` 60, turn `text` 300 (before word limit), `transcript` in a brief 8 000.

## 4. Phone number modules

### 4.1 Types and signatures

```ts
// phone/normalise.ts
export interface CountryConfig {
  readonly callingCode: string;                 // '992', digits only
  readonly nationalLength: readonly number[];   // e.g. [9]
  readonly trunkPrefix: string | null;          // e.g. '8' or '0', one occurrence is removed
}
export interface NumberConfig { readonly defaultCountry: CountryConfig }
export function normalisePhone(input: string, lang: Lang, config: NumberConfig): E164 | null;

// phone/choose-number.ts
export type NumberSource = 'typed' | 'transcribed' | 'none';
export function chooseNumber(
  typed: string | null, transcribed: string | null, lang: Lang, config: NumberConfig,
): { readonly number: E164 | null; readonly source: NumberSource };

// phone/readback.ts
export interface Readback {
  readonly spoken: string;                      // "plus, nine nine two, nine zero, ..."
  readonly display: string;                     // "+992 90 000 0000": digits, '+', spaces only
  readonly chunks: readonly string[];           // digit groups, no separators
}
export function buildReadback(number: E164, lang: Lang): Readback;
export function renderReadbackSentence(template: string, rb: Readback): string; // replaces {digits} only
```

### 4.2 Algorithm for `normalisePhone`

1. `tokenise(input, lang)` lowercases, folds `ё` to `е`, folds Tajik `ӯ`/`у`, `ҷ`/`ч` variants for table lookup, splits on whitespace and separators, and returns tokens:
   `digits(string)` (numerals), `word(digit)`, `plus`, `repeat(2|3)`, `filler`, `unknown`.
   Separators `- . ( ) ,` are dropped. Numeral groups like `992` become one `digits` token.
2. Allowed tables by language: `en` uses en. `ru` uses ru and tg digit words. `tg` uses tg and ru. This is `tablesFor(lang)`. Words from any other table are `unknown` (US-02.7).
3. Scan left to right with a small state: `before` (leading fillers and `plus` allowed), `inside`, `after`.
   - `filler` is skipped anywhere.
   - `unknown` before the first digit or after the last digit is skipped. `unknown` between two digit-bearing tokens returns `null` (US-01.11).
   - `repeat(k)` must be followed by exactly one `word` or a one-character `digits` token, and emits `k` copies. Otherwise `null` (US-03.4, 03.5). It applies to one digit only (US-03.7).
   - `plus` is valid only before the first digit. Elsewhere `null`.
4. The result is `{ plus: boolean, zeroZero: boolean, digits: string }`. A leading `00` in `digits` with no plus sets `zeroZero` and strips the two zeros.
5. Interpretation, in order, with no guessing:
   - `plus` or `zeroZero`: international. `digits` must match `^[1-9]\d{6,14}$`.
   - Else compute two candidates. **National:** strip one `trunkPrefix` if present, require length in `nationalLength`, prepend the calling code. **International-without-plus:** `digits` starts with `callingCode` and length is `callingCode.length + n` for some `n` in `nationalLength`.
   - If exactly one candidate is valid, return it. If both are valid and differ, return `null` (ambiguity is never resolved by guessing). If none, `null`.
6. Final check against `^\+[1-9]\d{6,14}$`. Return `E164` or `null`.

The digit count bounds 7 and 15 follow from the regex (US-01.7). The function has no state, so order independence (US-01.15) holds by construction.

### 4.3 Word tables (`digit-words.ts`)

```ts
export interface WordTable {
  readonly digits: Readonly<Record<string, DigitChar>>;  // word -> '0'..'9'
  readonly plus: readonly string[];
  readonly repeat: Readonly<Record<string, 2 | 3>>;      // may be empty for tg
  readonly filler: readonly string[];
}
export const TABLES: Readonly<Record<Lang, WordTable>>;
export const SPOKEN_DIGIT: Readonly<Record<'en' | 'ru', readonly string[]>>; // canonical word per digit, for read-back
```

- `en`: zero, oh, o, one..nine. plus. double, triple. Filler: "my number is", "it's", "number", "um".
- `ru`: ноль, нуль, один..девять. плюс. дважды, трижды, "два раза" (two-token phrase, handled as a special case in tokenise). `TODO(native review)`.
- `tg`: сифр, нол, як, ду, се, чор, панҷ, шаш, ҳафт, ҳашт, нӯҳ. плюс. Repeat table empty until a native speaker supplies it (US-03.3). `TODO(native review)`, listed in the README.
- A table is a plain object, so one word maps to one digit by construction. A test checks no word appears in two digit entries across tables that a language accepts together, and no digit word equals a repeat word or filler word.
- Read-back uses `SPOKEN_DIGIT.en` for `en` and `SPOKEN_DIGIT.ru` for `ru` and `tg` (US-05.4, 05.5). It uses the canonical word "ноль" for 0, which the normaliser accepts.

### 4.4 `buildReadback`

- `chunks`: country code split off by a fixed list of known calling-code lengths (`992`, `7`, `1`, and a default of the first 3 digits when unknown), then groups of 2 or 3 from the left so the last group is never one digit. Chunking only splits the digit string. `chunks.join('') === digits`.
- `spoken`: `plus` word, then for each chunk the digit words joined by spaces, chunks joined by `, `. Digits are never grouped into numbers.
- `display`: `+` and chunks joined by single spaces.
- `renderReadbackSentence` replaces `{digits}` with `spoken` and leaves the rest of the i18n sentence alone. The sentence text comes from the shell. For `tg`, the shell passes the Tajik sentence and the Russian digit words go inside it.

## 5. State machine

### 5.1 Types

```ts
// machine/context.ts
export interface HauntPolicy { readonly enabled: boolean }           // owner allows Haunt for this caller
export interface StepContext {
  readonly nowMs: number;                    // Worker time, never client time
  readonly seed: number;                     // integer, varies stall choice
  readonly rule: CallerRule;
  readonly quietHours: boolean;
  readonly haunt: HauntPolicy;
  readonly deviceFlaggedScam: boolean;
  readonly greeting: { readonly kind: 'standard' | 'page'; readonly key: TemplateKey }
                   | { readonly kind: 'personal'; readonly text: string };
  readonly numberConfig: NumberConfig;
  readonly limits: Limits;
}
```

```ts
// machine/state.ts
export interface CallData {
  readonly lang: Lang;
  readonly questionsAsked: number;            // 0..questionCap + hauntDropExtraQuestions
  readonly audioMs: number;                   // screening audio only, monotonic (D4)
  readonly callerTurns: number;
  readonly silenceInTurn: 0 | 1;
  readonly invalidInTurn: 0 | 1;
  readonly fallbacksUsed: readonly FallbackKey[];
  readonly typedNumber: E164 | null;
  readonly heardNumber: E164 | null;
  readonly numberParseFailures: 0 | 1 | 2;
  readonly readbackRetries: 0 | 1;
  readonly confirmedNumber: E164 | null;
  readonly numberRefused: boolean;
  readonly said: { readonly notSecrets: boolean; readonly emergency: boolean;
                   readonly heardBefore: boolean; readonly snoozed: boolean };
  readonly classifyEmitted: boolean;
  readonly quietHours: boolean;
  readonly hauntMs: number;                   // accumulated, capped
  readonly hauntDropped: boolean;
  readonly hauntEntered: boolean;
  readonly aiOff: boolean;                    // set by rate_limited or budget_spent in Haunt
  readonly flags: readonly FlagReason[];      // deduplicated
}
export type FlagReason =
  | 'urgent' | 'language_note' | 'number_refused' | 'caller_said_real_while_haunted';

export type CallState =
  | { readonly tag: 'idle'; readonly data: CallData }
  | { readonly tag: 'greeting'; readonly data: CallData }
  | { readonly tag: 'listening'; readonly data: CallData }
  | { readonly tag: 'thinking'; readonly data: CallData }
  | { readonly tag: 'asking'; readonly data: CallData }
  | { readonly tag: 'ask_number'; readonly data: CallData }
  | { readonly tag: 'readback'; readonly data: CallData; readonly candidate: E164 }
  | { readonly tag: 'keypad'; readonly data: CallData }
  | { readonly tag: 'closing'; readonly data: CallData }
  | { readonly tag: 'haunt'; readonly data: CallData; readonly startedAtMs: number;
      readonly phase: 'speaking' | 'listening' | 'thinking'; readonly lastMove: HauntMove | null;
      readonly lastStall: StallIndex | null; readonly invalidInTurn: 0 | 1 }
  | { readonly tag: 'ended'; readonly data: CallData; readonly reason: EndReason };

export type EndReason =
  | 'completed' | 'hangup' | 'no_message' | 'not_taking_calls' | 'rate_limited'
  | 'budget_spent' | 'owner_stop' | 'haunt_cap';

export function initialState(lang: Lang, quietHours: boolean): CallState;     // tag 'idle'
```

```ts
// machine/events.ts
export type CallEvent =
  | { readonly tag: 'start' }
  | { readonly tag: 'speech_done' }                      // machine finished speaking (also greeting_done)
  | { readonly tag: 'caller_turn'; readonly transcript: string;
      readonly detectedLang: string | null; readonly audioMs: number }
  | { readonly tag: 'silence' }
  | { readonly tag: 'model_turn'; readonly turn: ScreeningTurn | HauntTurn | null }  // null = invalid output
  | { readonly tag: 'model_invalid_twice' }              // shell shortcut for "adapter gave up"
  | { readonly tag: 'digits_typed'; readonly digits: string }
  | { readonly tag: 'confirm_yes' } | { readonly tag: 'confirm_no' }
  | { readonly tag: 'keypad_opened' }
  | { readonly tag: 'refused_number' }
  | { readonly tag: 'owner_haunt' } | { readonly tag: 'owner_stop' }
  | { readonly tag: 'haunt_tick' }
  | { readonly tag: 'hangup' }
  | { readonly tag: 'rate_limited' } | { readonly tag: 'budget_spent' };
```

Differences from the requirements' event list, all deliberate:

- `greeting_done` becomes the general `speech_done`, because every spoken line needs a "done" signal before `listen`. In `greeting` it behaves as `greeting_done`.
- `claimsReal` is not on `caller_turn`. The model has not seen the turn yet when the transcript arrives. It rides on `model_turn` (`turn.claimsReal`). The code phrase match still runs on `caller_turn`. Either signal is enough (US-12.11).
- `model_turn` has `turn: null` for invalid output. The machine counts the first `null` and emits a repair `ask_model`, and treats the second `null` (or `model_invalid_twice`) as failure.
- `keypad_opened` only matters for UX state. The keypad is visible from `greeting_done` on, so the machine ignores it except to set no data.

```ts
// machine/effects.ts
export type SpeakSpec =
  | { readonly kind: 'template'; readonly key: TemplateKey; readonly lang: Lang }
  | { readonly kind: 'stall'; readonly index: StallIndex; readonly lang: Lang }
  | { readonly kind: 'generated'; readonly text: string; readonly lang: Lang }   // already shaped
  | { readonly kind: 'personal'; readonly text: string; readonly lang: Lang };   // owner's own words

export type Effect =
  | { readonly tag: 'speak'; readonly say: SpeakSpec; readonly counted: boolean }
  | { readonly tag: 'listen' }
  | { readonly tag: 'ask_model'; readonly kind: 'question' | 'stall'; readonly repair: boolean;
      readonly questionsLeft: number }
  | { readonly tag: 'show_keypad' }
  | { readonly tag: 'readback'; readonly number: E164; readonly lang: Lang }     // shell calls buildReadback
  | { readonly tag: 'save_number'; readonly value: E164 | 'refused' }
  | { readonly tag: 'flag_track'; readonly reason: FlagReason }
  | { readonly tag: 'classify' }
  | { readonly tag: 'finish'; readonly reason: EndReason; readonly urgent: boolean;
      readonly hauntMs: number | null };
```

`speak.counted` marks a follow-up question that consumed budget, so a test can check `questionsAsked` against effects. `play_closing` from the requirements is just `speak` with key `closing`.

### 5.2 Global guards (applied by `step` before the table)

Evaluated in this order. The first match decides the step.

| # | Guard | Result |
|---|---|---|
| G0 | `state.tag === 'ended'` | Same state, `[]`. |
| G1 | event is `hangup` | `ended(reason 'hangup' or 'no_message')`. Effects: `classify` if `callerTurns >= 1 && !classifyEmitted`, then `finish`. No `speak`. In `haunt`, `finish.hauntMs` = elapsed capped, and `data.hauntMs` is updated. If `callerTurns = 0`, reason is `no_message` and no `classify`. |
| G2 | event is `budget_spent` and state is not `haunt` | `ended('budget_spent')`. Effects: `speak out_of_tape`, `finish`. No `classify` (no AI is available; the shell stores an UNCLASSIFIED brief). |
| G3 | event is `rate_limited` and state is not `haunt` | `ended('rate_limited')`. Effects: `finish`. Silent. |
| G4 | `state.tag === 'haunt'` and `ctx.nowMs - startedAtMs >= limits.hauntCapMs` | `ended('haunt_cap')`. Effects: `speak haunt_end`, `classify` (if not emitted), `finish` with `hauntMs = hauntCapMs`. Runs before any other event handling in Haunt, so every event doubles as a clock check (US-12.7). |
| G5 | event is `owner_stop` and state is not `haunt` | Same state, `[]` (stop applies only to Haunt). |

In `haunt`, `budget_spent` and `rate_limited` are not terminal. They set `aiOff = true` and the machine finishes the call on templates only (see the Haunt table). This is an exception to US-07.6, because a stall template costs no Neurons and the 10 minute cap still ends the call. D6 records it.

### 5.3 Transition table: screening and number flow

"Guard" columns use `d` for `state.data`. "Effects" are in emission order. Unlisted `(state, event)` pairs return the same state and no effects, except `digits_typed` (section 5.5). Spoken keys are template keys.

| From | Event | Guard | To | Data changes | Effects |
|---|---|---|---|---|---|
| `idle` | `start` | `rule` is `answer`, `haunt` or `not_now` | `greeting` | none | `heard_before` if `ctx.deviceFlaggedScam` (set `said.heardBefore`). Then the greeting `speak` from `ctx.greeting`. Then `snoozed` if `rule = not_now` (set `said.snoozed`). |
| `idle` | `start` | `rule` is `ignore` or `never` | `ended('not_taking_calls')` | none | `speak not_taking_calls`, `finish` (`urgent` false). No `listen`, no `ask_model`. |
| `greeting` | `speech_done` | none | `listening` | none | `listen`. The greeting step emits all its `speak` effects in order, so one `speech_done` follows the last one. |
| `listening` | `caller_turn` | audio total `d.audioMs + e.audioMs >= audioCapMs` | `ask_number` (or `readback` if a typed number is valid, or `closing` if confirmed or refused) | `audioMs += audioMs` (stored value may exceed the cap, it is only compared), `callerTurns += 1`, `silenceInTurn = 0`, `invalidInTurn = 0` | The turn-scan effects (below), then the effects of entering the next state (section 5.4). No `ask_model`. |
| `listening` | `caller_turn` | `d.questionsAsked >= questionCap + hauntDropExtraQuestions` | same as above | same | same |
| `listening` | `caller_turn` | otherwise | `thinking` | same | Turn-scan effects, then `ask_model(question, repair false, questionsLeft)`. |
| `listening` | `silence` | `silenceInTurn = 0` | `listening` | `silenceInTurn = 1` | `speak didnt_catch` (`counted` false), `listen`. |
| `listening` | `silence` | `silenceInTurn = 1` and a fallback key is free and `questionsAsked < cap` | `asking` | `silenceInTurn = 0`, `questionsAsked += 1`, `fallbacksUsed += key` | `speak` template (next fallback key, `counted` true). |
| `listening` | `silence` | `silenceInTurn = 1` and no free key or cap reached | `ask_number` path | `silenceInTurn = 0` | As the cap row. |
| `thinking` | `model_turn` | `turn` is a valid `ScreeningTurn`, `shapeTurn(turn.text, 25)` is a string, text has no verdict or promise phrase, and cap not reached | `asking` | `questionsAsked += 1`, `invalidInTurn = 0`; apply `assessment` and `claimsReal` (Haunt rows below take precedence) | `speak generated(text)` (`counted` true). |
| `thinking` | `model_turn` | valid turn, `done` true, `haveName` and `haveReason` true | `ask_number` path | `invalidInTurn = 0` | Entry effects of the next state. No question. |
| `thinking` | `model_turn` | valid turn, `intent` is `says_machine` or `cant_answer` | `asking` | counts as a question | `speak template i_am_machine` or `cant_answer` (`counted` true), the model's own question is dropped. D5. |
| `thinking` | `model_turn` | `turn` null and `invalidInTurn = 0` | `thinking` | `invalidInTurn = 1` | `ask_model(question, repair true)`. |
| `thinking` | `model_turn` or `model_invalid_twice` | `turn` null with `invalidInTurn = 1`, or shaping failed, or verdict phrase found | `asking` | `questionsAsked += 1`, `fallbacksUsed += key`, `invalidInTurn = 0` | `speak template(next fallback key)` (`counted` true). If no key is free, go to the `ask_number` path instead. |
| `asking` | `speech_done` | none | `listening` | none | `listen`. |
| `asking` | `caller_turn` | (caller spoke over the question) | same as `listening` + `caller_turn` | same | same. The shell may deliver a turn before `speech_done`. |

**Turn scan.** On every `caller_turn` in `listening`, `asking`, `ask_number` and `keypad`, before the row above, the machine scans the transcript in code and appends effects in this order:

1. Language switch. If `detectedLang` is one of `en`, `ru`, `tg` and differs from `d.lang`, set `d.lang`. If it is not supported, keep `d.lang` and emit `flag_track language_note` (once).
2. Emergency phrase (`PHRASES.emergency[lang]`). If matched and `!said.emergency`: `speak emergency`, `flag_track urgent`, set `said.emergency`. Then the turn continues as normal (the machine still takes a message).
3. Secrets. If the transcript has a digit run of `longDigitRun` or more (numerals, or spoken digit words counted via the tokeniser) and `!said.notSecrets` and the state is not `ask_number` or `keypad`: `speak not_secrets`, set `said.notSecrets`. The run is never offered to the normaliser as a callback number. In `ask_number` the same transcript goes to `chooseNumber` instead.

These `speak` effects precede the question. The shell queues them in order.

### 5.4 Entering `ask_number`, `readback`, `closing`

A helper `enterNumberPhase(data, ctx)` picks the next state. It is used by every row marked "`ask_number` path".

| Condition | Next state | Effects |
|---|---|---|
| `confirmedNumber` or `numberRefused` already set | `closing` | closing entry effects (below) |
| `typedNumber` is set | `readback` (candidate = typed) | `readback(typed)` |
| otherwise | `ask_number` | `speak ask_number`, `listen`, `show_keypad` |

`speak ask_number` is emitted only here. This is what makes "the number question is never asked earlier" (US-09.14) checkable.

Closing entry effects: `speak closing`, `classify` (only if `!classifyEmitted`, then set it). Then `speech_done` in `closing` emits `finish(completed)` and moves to `ended`. A `hangup` while in `closing` follows G1 and `classify` is not repeated.

| From | Event | Guard | To | Data changes | Effects |
|---|---|---|---|---|---|
| `ask_number` | `caller_turn` | `refusal` phrase matched | `closing` | `numberRefused = true`, `audioMs`, `callerTurns` updated | `save_number('refused')`, `flag_track number_refused`, closing entry effects |
| `ask_number` | `caller_turn` | `chooseNumber(d.typedNumber, transcript)` returns a number | `readback` | `heardNumber` set (only when source is `transcribed`), `callerTurns += 1` | `readback(number)` |
| `ask_number` | `caller_turn` | no number and `numberParseFailures = 0` | `ask_number` | `numberParseFailures = 1` | `speak readback_retry`, `listen`, `show_keypad` |
| `ask_number` | `caller_turn` | no number and `numberParseFailures >= 1` | `keypad` | `numberParseFailures = 2` | `speak readback_retry`, `show_keypad` |
| `ask_number` | `silence` | none | same as `caller_turn` with no number | | |
| `ask_number` | `speech_done` | none | `ask_number` | none | `listen` |
| `readback` | `confirm_yes` | none | `closing` | `confirmedNumber = candidate` | `save_number(candidate)`, closing entry effects |
| `readback` | `confirm_no` | `readbackRetries = 0` | `ask_number` | `readbackRetries = 1`, `heardNumber = null`, `typedNumber = null` | `speak readback_retry`, `listen`, `show_keypad` |
| `readback` | `confirm_no` | `readbackRetries = 1` | `keypad` | `heardNumber = null`, `typedNumber = null` | `show_keypad` |
| `readback` | `caller_turn` | transcript is yes (`parseYesNo`) | as `confirm_yes` | | |
| `readback` | `caller_turn` | transcript is no or unclear | as `confirm_no` | | An unclear answer never confirms. |
| `readback` | `speech_done` | none | `readback` | none | `listen` |
| `keypad` | `digits_typed` | `normalisePhone` returns a number | `readback` | `typedNumber = n` | `readback(n)` |
| `keypad` | `digits_typed` | does not normalise | `keypad` | none | `show_keypad` |
| `keypad` | `caller_turn` | `refusal` matched | `closing` | `numberRefused = true` | as the `ask_number` refusal row |
| `keypad` | `caller_turn` | anything else | `keypad` | `callerTurns += 1` | none. A transcript never overrides a typed number (US-09.11). |
| `ask_number`, `keypad` | `refused_number` | none | `closing` | `numberRefused = true` | as the refusal row |

`retries` in the requirements is `readbackRetries`. `numberParseFailures` is separate, so the read-back retry limit (1) and the "two failed voice parses go to the keypad" rule do not share a counter.

### 5.5 `digits_typed` in every state

Digits can arrive from the always-visible keypad at any time after the greeting. The machine normalises them with `normalisePhone(digits, d.lang, ctx.numberConfig)`.

| State | Valid number | Invalid number |
|---|---|---|
| `idle`, `greeting`, `listening`, `thinking`, `asking` | store `typedNumber`; no state change, no effects | ignore |
| `ask_number`, `readback`, `keypad` | store `typedNumber` (replaces any heard number), go to `readback(typed)`, emit `readback(typed)`. If already in `readback` with a different candidate, the typed one replaces it. | state `keypad`, `show_keypad` |
| `closing`, `haunt`, `ended` | ignore (Haunt never handles a real number, US-12.6) | ignore |

### 5.6 Transition table: Haunt

Entry rules (checked in `thinking` on a valid `model_turn`, and in other screening states on `owner_haunt`). All of these require `d.questionsAsked >= 1` and `state.tag` in `listening | thinking | asking | ask_number | readback | keypad`, and `!d.hauntDropped`:

| Trigger | Extra guard | Result |
|---|---|---|
| `model_turn` valid, `assessment.kind = 'SCAM'`, `assessment.confidence >= hauntConfidence` | `ctx.haunt.enabled` and `d.lang` any | enter Haunt |
| `model_turn` valid, `ctx.rule = 'haunt'` | first valid turn with `questionsAsked >= 1` | enter Haunt (owner set the rule for this caller, D3) |
| `owner_haunt` | `d.questionsAsked >= 1` (ignore the `haunt.enabled` flag; the owner's tap is the decision) | enter Haunt |

`closing` is excluded: by then the call is already finishing, and a tap cannot add stalling. Entering Haunt sets `startedAtMs = ctx.nowMs`, `hauntEntered = true`, `phase = 'speaking'`, and the effects are `speak` of the first stall (always a template, so the first Haunt line costs nothing). If the call language is `tg`, every Haunt line is a template.

| From | Event | Guard | To | Data changes | Effects |
|---|---|---|---|---|---|
| `haunt` | `speech_done` | none | `haunt(listening)` | none | `listen` |
| `haunt` | `caller_turn` | transcript matches `real` or `distress` phrases for `d.lang` (or the other two languages, to cover mixed speech) | `asking` | `hauntDropped = true`, `hauntMs += elapsed`, flag appended | `flag_track caller_said_real_while_haunted`, `speak haunt_drop`. Counts as no question. |
| `haunt` | `caller_turn` | `d.lang = tg` or `aiOff` | `haunt(speaking)` | `callerTurns += 1` | `speak stall(pick)` |
| `haunt` | `caller_turn` | otherwise | `haunt(thinking)` | `callerTurns += 1`, haunt `invalidInTurn = 0` | `ask_model(stall, repair false)` |
| `haunt` | `silence` | none | `haunt(speaking)` | none | `speak stall(pick)` |
| `haunt` | `model_turn` | `HauntTurn` valid and `claimsReal` or `distress` | `asking` | as the drop-back row | as the drop-back row (the generated text is discarded) |
| `haunt` | `model_turn` | `HauntTurn` valid, `shapeTurn(text, 20)` is a string, and `filterHauntOutput(text)` is a string | `haunt(speaking)` | `lastMove = turn.move` (if different from `lastMove`, else a stall is used) | `speak generated(text)` |
| `haunt` | `model_turn` | valid but shaping or filter returns `null`, or `move` equals `lastMove` | `haunt(speaking)` | none | `speak stall(pick)` |
| `haunt` | `model_turn` | `turn` null, haunt `invalidInTurn = 0` | `haunt(thinking)` | `invalidInTurn = 1` | `ask_model(stall, repair true)` |
| `haunt` | `model_turn` or `model_invalid_twice` | null with `invalidInTurn = 1` | `haunt(speaking)` | none | `speak stall(pick)` |
| `haunt` | `rate_limited` or `budget_spent` | none | `haunt(speaking)` | `aiOff = true` | `speak stall(pick)`. No later `ask_model` (US-07.6 exception). |
| `haunt` | `haunt_tick` | below the cap (G4 did not fire) | same | none | none |
| `haunt` | `owner_stop` | none | `ended('owner_stop')` | `hauntMs = elapsed` | `speak haunt_end`, `classify` (if not emitted), `finish(owner_stop, hauntMs)` |
| `haunt` | `owner_haunt` | none | same | none | none |

- `pick`: `pickStall(seed, lastStall, limits.stallCount)` returns an index in `[0, stallCount)` that differs from `lastStall`. It is a pure arithmetic function of `ctx.seed`.
- `elapsed`: `hauntElapsedMs(startedAtMs, ctx.nowMs)`.
- Drop-back goes to `asking`, not straight to `ask_number`. The line `haunt_drop` is itself a question ("What is this about?"). The next `caller_turn` then hits the cap rows if the question budget is spent (US-12.14 says the machine goes to `ask_number` when the cap is reached; this takes one reply longer, and D7 records it).
- After drop-back `hauntDropped` is true, so Haunt cannot start again except through `owner_haunt`, which is allowed again (US-12.15). The owner tap after a drop-back resets `hauntDropped` for that one entry only.
- Caller audio in Haunt does not count toward `audioCapMs` (D4). The Worker's per-upload size cap still applies.
- Haunt never emits `save_number`, `readback`, `ask_number`, or a `generated` effect that failed `filterHauntOutput`. The `heard_before` line is emitted only at call start (`idle` row), never in Haunt.

```ts
// machine/haunt.ts
export function hauntElapsedMs(startedAtMs: number, endedAtMs: number, capMs?: number): number;
// = min(capMs, max(0, endedAtMs - startedAtMs)); default capMs = DEFAULT_LIMITS.hauntCapMs
export function pickStall(seed: number, last: StallIndex | null, count: number): StallIndex;
```

### 5.7 `step` and helpers

```ts
// machine/step.ts
export function step(state: CallState, event: CallEvent, ctx: StepContext):
  { readonly state: CallState; readonly effects: readonly Effect[] };

// text/shape-turn.ts
export function shapeTurn(text: string, maxWords: number): string | null;
// Strips control characters and markdown characters (* _ ` # > [ ] ~), collapses whitespace,
// removes straight and curly quotes, keeps at most 2 sentences, requires <= maxWords words,
// requires <= 1 '?', rejects empty. Returns null instead of truncating mid-sentence.

// text/haunt-filter.ts
export function filterHauntOutput(text: string): string | null;
// null when: a digit run >= 3 (after removing spaces and dashes between digits),
// a URL (scheme, "www.", or a dotted host with a known-looking TLD), an email-like string,
// a 13-19 digit card-like pattern (covered by the digit run rule, kept as a separate test),
// or spelled-out digit words in 3 or more consecutive positions in en, ru or tg.

// text/sanitise.ts
export function stripControl(s: string): string;
export function bound(s: string, max: number): string;     // cuts at a word boundary
export function scrubDigitRuns(s: string, minRun: number): string; // replaces runs with '[number]'

// text/confirm.ts
export function parseYesNo(text: string, lang: Lang): 'yes' | 'no' | 'unclear';

// text/lang-script.ts
export function looksLikeLang(text: string, lang: Lang): boolean;
```

`filterHauntOutput` also rejects spelled digit sequences. The requirements list only numeric digit runs. A model can write "nine zero zero" and reach the same harm, so the filter counts digit words from all three tables (D8).

`step` is a thin dispatcher: apply G0 to G5, then `switch (state.tag)` into `screening.ts`, `number.ts`, `haunt.ts` or `closing.ts`. Each handler returns `{ state, effects }`. A final `normalise` pass in `step` sets `classifyEmitted` when a `classify` effect was produced and makes `finish` the last effect (moving it behind any other effect of the same step if a handler ordered it differently).

## 6. Model I/O (types only, no prompt text)

Prompts are built in `src/worker/prompts.ts`. Core owns the input types (`prompt-io.ts`), the output types and the validators. Every model string passes `stripControl` and `bound` before use.

### 6.1 Screening turn

Input (`ScreeningTurnInput`):

```ts
export interface DialogueLine { readonly role: 'machine' | 'caller'; readonly text: string }  // bounded, digit runs scrubbed
export interface ScreeningTurnInput {
  readonly callLang: Lang;                              // the model must answer in this language
  readonly dialogue: readonly DialogueLine[];           // at most the last 8 lines
  readonly questionsAsked: number;
  readonly questionsLeft: number;                       // 0..4
  readonly slotsMissing: readonly ('name' | 'reason' | 'subject' | 'source')[]; // priority order, from voice.md
  readonly page: { readonly from: 'default' | 'page100' };
  readonly transcriptMayHaveErrors: boolean;            // true for tg
  readonly repair: { readonly code: 'bad_json' | 'bad_shape' | 'too_long' | 'empty'; readonly field: string | null } | null;
}
```

No owner name, number, address or listing details are in the input. The page config contributes only `from`.

Output wire JSON (`ScreeningTurn` after parsing):

```jsonc
{
  "text": "Which company is this?",           // one question, shaped later by shapeTurn
  "done": false,                              // true: enough to proceed to the number question
  "have_name": false,
  "have_reason": false,
  "intent": "ask",                            // "ask" | "says_machine" | "cant_answer"
  "claims_real": false,
  "assessment": { "kind": "SCAM", "confidence": 0.62 }   // or null
}
```

```ts
export interface ScreeningTurn {
  readonly text: string; readonly done: boolean; readonly haveName: boolean; readonly haveReason: boolean;
  readonly intent: 'ask' | 'says_machine' | 'cant_answer';
  readonly claimsReal: boolean;
  readonly assessment: { readonly kind: ClassKind; readonly confidence: number } | null;
}
export function parseScreeningTurn(raw: string): Result<ScreeningTurn, ParseError>;
```

`intent` lets the model flag "the caller asked if I am a machine" or "asked for data", and the machine answers with the fixed `i_am_machine` or `cant_answer` template. The model never writes those lines (D5). `assessment` is optional context for the Haunt decision. It is an input, never a decision (US-12.2).

Cost note for the shell: this is one LLM call per turn, at most 4 per call, plus at most one repair per turn.

### 6.2 Haunt turn

Input (`HauntTurnInput`), deliberately small and free of owner data:

```ts
export type HauntMove =
  | 'mishear' | 'ask_repeat' | 'wander' | 'irrelevant_question'
  | 'almost_code' | 'spooky' | 'narrate' | 'start_over';
export interface HauntTurnInput {
  readonly callLang: 'en' | 'ru';                       // never 'tg' (D9)
  readonly lastCallerText: string;                      // bounded to 300 chars, digit runs scrubbed
  readonly avoidMove: HauntMove | null;                 // = state.lastMove
  readonly turnIndex: number;
  readonly repair: { readonly code: string; readonly field: string | null } | null;
}
```

Output (`HauntTurn`):

```jsonc
{ "text": "Your cart is blocked? I do not have a cart.", "move": "mishear", "claims_real": false, "distress": false }
```

```ts
export interface HauntTurn { readonly text: string; readonly move: HauntMove; readonly claimsReal: boolean; readonly distress: boolean }
export function parseHauntTurn(raw: string): Result<HauntTurn, ParseError>;
```

The parser rejects unknown `move` values (`bad_shape`). It does not apply `filterHauntOutput`. The machine does, so the filter and the fallback decision live in one place.

### 6.3 Classifier (end of call)

Input (`ClassifierInput`):

```ts
export interface ClassifierInput {
  readonly ownerLang: Lang;                             // brief language, fixed instruction
  readonly callerLang: Lang;
  readonly turns: readonly DialogueLine[];              // full dialogue, bounded (8 000 chars total)
  readonly numberStatus: 'confirmed' | 'refused' | 'withheld';   // status only, never the number
  readonly transcriptMayHaveErrors: boolean;            // true when callerLang = 'tg'
  readonly page: { readonly from: 'default' | 'page100' };
  readonly repair: { readonly code: string; readonly field: string | null } | null;
}
```

The model does not receive the callback number or the owner's data. `callbackNumber` in its output is optional and always overridden (US-14.2).

Output wire JSON (snake_case on the wire, camelCase in `Classification`):

```jsonc
{
  "kind": "SCAM",
  "confidence": 0.93,
  "reason": "Asked for an SMS code and said they were your bank.",
  "summary": "Said the card was blocked and asked for the code from an SMS.",
  "caller_name": null,
  "callback_number": null,
  "number_refused": false,
  "ticks": ["urgent"],
  "claims_real": false,
  "caller_lang": "ru"
}
```

### 6.4 Check a message

```ts
export interface CheckMessageInput {
  readonly ownerLang: Lang;
  readonly text: string;                                // pasted text or transcribed voice, bounded to 4 000 chars
  readonly source: 'text' | 'voice';
  readonly transcriptMayHaveErrors: boolean;
  readonly repair: { readonly code: string; readonly field: string | null } | null;
}
```

Output: the same JSON as 6.3, parsed by `parseClassifierOutput`. `caller_name`, `callback_number` and `number_refused` are normally null, null, false. The brief builder treats the phone status as `withheld`.

### 6.5 Repair

A repair is the same input with `repair` set to `{ code, field }` from the previous `ParseError`. The repair carries the error code and field name only, not the model's previous text, so hostile text from the first answer is not echoed back. One repair per call to the model. A second failure falls back (section 7.4 and `fallback.ts`).

## 7. Classifier schema, parser, brief

### 7.1 Types

```ts
// classifier/schema.ts
export type ClassKind = 'REAL' | 'SALES' | 'SCAM';
export type Tick = 'please_call' | 'will_call_again' | 'wants_to_meet' | 'urgent';
export interface Classification {
  readonly kind: ClassKind;
  readonly confidence: number;           // finite, 0..1
  readonly reason: string;               // 1..200 chars after trim
  readonly summary: string;              // <= 400 chars, <= 2 sentences
  readonly callerName: string | null;    // <= 60 chars
  readonly callbackNumber: E164 | null;  // always null when kind = SCAM
  readonly numberRefused: boolean;
  readonly ticks: readonly Tick[];       // deduplicated
  readonly claimsReal: boolean;
  readonly callerLang: Lang | null;
}
export type ParseError =
  | { readonly code: 'empty' } | { readonly code: 'no_json' } | { readonly code: 'bad_json' }
  | { readonly code: 'bad_shape'; readonly field: string }
  | { readonly code: 'out_of_range'; readonly field: string };
```

### 7.2 JSON schema (wire format)

Exported as `CLASSIFIER_JSON_SCHEMA` for documentation and for the shell to pass to the model if the binding supports `response_format`. The hand-written validator is the authority, because the model may ignore the schema.

```json
{
  "type": "object",
  "required": ["kind", "confidence", "reason", "summary"],
  "properties": {
    "kind": { "type": "string", "enum": ["REAL", "SALES", "SCAM"] },
    "confidence": { "type": "number", "minimum": 0, "maximum": 1 },
    "reason": { "type": "string", "minLength": 1, "maxLength": 200 },
    "summary": { "type": "string", "maxLength": 400 },
    "caller_name": { "type": ["string", "null"], "maxLength": 60 },
    "callback_number": { "type": ["string", "null"], "pattern": "^\\+[1-9][0-9]{6,14}$" },
    "number_refused": { "type": "boolean", "default": false },
    "ticks": {
      "type": "array", "uniqueItems": true,
      "items": { "enum": ["please_call", "will_call_again", "wants_to_meet", "urgent"] }
    },
    "claims_real": { "type": "boolean", "default": false },
    "caller_lang": { "type": ["string", "null"], "enum": ["en", "ru", "tg", null] }
  },
  "additionalProperties": true
}
```

`additionalProperties` is true on purpose: unknown fields are ignored, not rejected (US-13.13). The wire key is `kind` (as in the requirements), not `type`. `tech.md` and `voice.md` say `type`. D10 asks for one fix in the steering text.

### 7.3 Parsing rules

```ts
export function extractFirstObject(raw: string): string | null;   // brace-balanced, string-aware
export function parseClassifierOutput(raw: string, ownerLang: Lang): Result<Classification, ParseError>;
export function serialiseClassification(c: Classification): Record<string, unknown>; // wire shape
```

Order of checks inside `parseClassifierOutput`:

1. Trim. Empty gives `empty`. `extractFirstObject` null gives `no_json`. It scans for the first `{`, tracks depth, and ignores braces inside JSON strings, honouring `\"` escapes. If the first `{` never balances, it returns null. A code fence is handled by the same scan (the fence characters are outside the braces).
2. `JSON.parse` in `try/catch` (the only `try` in the module). Failure gives `bad_json`. A non-object top level gives `bad_shape`/`root`.
3. `kind`: string, trim, upper-case, must be one of three. Else `bad_shape kind`. No default.
4. `confidence`: `typeof number`, `Number.isFinite`, in `[0, 1]`. A string gives `bad_shape`. Out of range gives `out_of_range`. No clamping.
5. `reason`, `summary`: strings. Strip control characters, trim, `bound`. Empty `reason` gives `bad_shape reason`. `summary` over 2 sentences is cut to 2 at a sentence end, then bounded.
6. `number_refused`: absent gives false, non-boolean gives `bad_shape`.
7. `callback_number`: absent or null gives null. A string matching the E.164 regex is kept. Any other string becomes null. If it is valid and `number_refused` is true, `bad_shape number_refused`. If `kind = SCAM`, it becomes null after that check.
8. `ticks`: array of known values, deduplicated, unknown values dropped. Absent gives `[]`. A non-array gives `bad_shape ticks`.
9. `caller_name`: string or null, control stripped, bounded, empty becomes null.
10. `claims_real`: boolean, default false. `caller_lang`: one of the three or null (unknown strings become null).
11. `looksLikeLang(summary, ownerLang)` and the same for `reason`. A failure gives `bad_shape summary` (or `reason`). The check is a script test (Cyrillic for `ru` and `tg`, Latin for `en`, ignoring digits, punctuation and text inside quotes). It cannot tell Russian from Tajik (US-13.19).

### 7.4 `buildBrief`

```ts
export type PhoneStatus =
  | { readonly status: 'confirmed'; readonly e164: E164 }
  | { readonly status: 'refused' }
  | { readonly status: 'withheld' };

export interface CallFacts {
  readonly confirmedNumber: E164 | null;
  readonly numberRefused: boolean;
  readonly callerLang: Lang;
  readonly haunted: boolean;
  readonly hauntMs: number | null;
  readonly claimedRealWhileHaunted: boolean;     // phrase match OR flag from the machine
  readonly quietHours: boolean;
  readonly transcript: string;                   // already sanitised by the shell
  readonly source: 'call' | 'check_message';
}

export interface Brief {
  readonly kind: ClassKind | 'UNCLASSIFIED';
  readonly confidence: number | null;
  readonly reason: string | null;
  readonly reasonKey: 'could_not_classify' | null;   // i18n key when unclassified
  readonly summary: string | null;
  readonly callerName: string | null;
  readonly phone: PhoneStatus;
  readonly callerLang: Lang;
  readonly ownerLang: Lang;
  readonly ticks: readonly Tick[];
  readonly urgent: boolean;
  readonly callbackAllowed: boolean;
  readonly doNotCallBack: boolean;
  readonly phoneTappable: boolean;
  readonly reasonFirst: boolean;
  readonly transcriptMarker: 'auto_transcribed_check_wording' | null;
  readonly haunted: boolean;
  readonly hauntMs: number | null;
  readonly claimedRealWhileHaunted: boolean;
  readonly transcript: string;
}
export const BRIEF_KEYS: readonly (keyof Brief)[];   // the fixed key list (US-14.13)

export function buildBrief(
  parsed: Result<Classification, ParseError> | 'failed_twice',
  call: CallFacts,
  ownerLang: Lang,
): Brief;
```

Rules, by outcome:

| Case | Fields |
|---|---|
| Parsed OK, `REAL`, confirmed number | `callbackAllowed true`, `phoneTappable true`, `doNotCallBack false` |
| Parsed OK, `REAL`, no number | `callbackAllowed false`, phone `refused` or `withheld` |
| Parsed OK, `SALES` | `callbackAllowed false`, `phoneTappable false` |
| Parsed OK, `SCAM` | `callbackAllowed false`, `doNotCallBack true`, `phoneTappable false`, `reasonFirst true` |
| `Result.ok = false` or `'failed_twice'` | `kind 'UNCLASSIFIED'`, `reason null`, `reasonKey 'could_not_classify'`, `callbackAllowed false`, `doNotCallBack false`, `confidence null`, transcript kept |

Common rules: `phone` is derived only from `CallFacts` (confirmed, else refused, else withheld). The model's number is ignored. `transcriptMarker` is set by code when `callerLang = 'tg'`. `urgent` is `ticks.includes('urgent') && !quietHours`, and the `urgent` tick is removed when `quietHours`. `claimedRealWhileHaunted = facts.claimedRealWhileHaunted || classification.claimsReal` (only when `haunted`). For `source: 'check_message'` the phone is `withheld`. `confidence` alone never changes `kind` or any flag except the `confidence` field.

## 8. Testing strategy

Tools: Vitest and fast-check (`tech.md`). No test calls Workers AI. Model output comes from fixtures and fake strings. Phone fixtures use `+992 90 000 0000` style numbers (`privacy.md` section 7).

### 8.1 Layout

```
test/core/
  helpers/arbitraries.ts       shared arbitraries
  helpers/run.ts               runEvents(state, events, ctx) -> trace
  helpers/spoken.ts            test-only digit renderer per language
  helpers/invariants.ts        checkTrace(trace) -> asserts all machine invariants
  fixtures/classifier/*.txt    recorded raw model outputs (invented), incl. fenced and noisy ones
  normalise.test.ts            examples
  normalise.property.test.ts
  digit-words.test.ts
  choose-number.property.test.ts
  readback.property.test.ts
  machine.test.ts              scripted scenarios, one per table row
  machine.property.test.ts
  haunt.test.ts
  haunt-filter.property.test.ts
  shape-turn.property.test.ts
  parse-turn.property.test.ts
  parse-classifier.test.ts
  parse-classifier.property.test.ts
  brief.property.test.ts
  retention-free: no clock tests here (the cron is in the worker spec)
```

Config: `fc.assert(..., { numRuns: 300 })` locally and 1 000 on `npm run check`. Failing seeds are copied into the test as `{ seed, path }` regression cases. `fc.configureGlobalParameters` does not set a time-based seed.

### 8.2 Arbitraries (`helpers/arbitraries.ts`)

- `arbLang`: `fc.constantFrom('en','ru','tg')`.
- `arbE164`: `fc.tuple(fc.integer(1, 9), fc.array(digit, { minLength: 6, maxLength: 14 }))` mapped to `+` string. Mixed with a bias toward `+992` plus 9 digits.
- `arbNumberConfig`: a few fixed configs (`992/[9]/null`, `7/[10]/'8'`, `1/[10]/null`) plus generated ones with `callingCode` 1 to 3 digits and `nationalLength` in `[7, 12]`, constrained so `callingCode.length + n <= 15`.
- `arbMessyNumberInput`: the E.164 digits rendered by one of: keypad form, spaced groups, dashes and parentheses, `00` prefix, words (via `helpers/spoken.ts`), words with `double`/`triple` runs, mixed words and numerals, with random filler words around. Used for round-trip properties.
- `arbJunkString`: `fc.oneof(fc.string(), fc.fullUnicodeString(), fc.stringOf(fc.constantFrom('{','}','"','\\',',',':','`',' ','a','1')))` for parser and normaliser crash tests.
- `arbClassification`: builds valid `Classification` values within bounds. It respects the cross-field rules (SCAM means no number, number and `numberRefused` never both set).
- `arbCallEvent(ctxAware)`: weighted union of all event tags. Transcripts come from `arbTranscript`, a mix of random strings, real-phrase strings per language, emergency phrases, long digit runs, yes/no words, and refusal phrases. `audioMs` is `fc.integer(0, 30_000)`.
- `arbModelTurn`: valid `ScreeningTurn`/`HauntTurn` with `text` from a pool that includes long text, multiple `?`, markdown, digits, URLs, verdict words, plus `null` for invalid output. `assessment.kind = SCAM` with `confidence` in `[0, 1]` around the threshold.
- `arbCtx`: random `rule`, `quietHours`, `haunt.enabled`, `deviceFlaggedScam`, a monotonic `nowMs` (generated as sorted increments, so time never goes backwards within a run), `seed`.
- `arbGuidedRun`: a scripted prefix drawn from named paths (happy path, silence twice, refused number, double `confirm_no`, typed digits early, scam then haunt, haunt then "I am a real buyer") followed by a random suffix of events. This is how random runs reach `readback`, `keypad` and `haunt`, which pure random events rarely do.

### 8.3 Machine harness

`runEvents(initial, events, ctxFor)` folds `step` and returns `Trace = Array<{ before, event, ctx, after, effects }>`. `ctxFor(i)` gives the context per step, with `nowMs` non-decreasing. `checkTrace` asserts every invariant below on every step of every generated run, so one generator feeds all the machine properties at once.

### 8.4 Properties, mapped to requirements

**Normaliser (`normalise.property.test.ts`)**

| Property | Statement |
|---|---|
| P-N1 range | For any string, `lang`, config: result is `null` or matches `^\+[1-9]\d{6,14}$` (US-01.1). Uses `arbJunkString` and `arbMessyNumberInput`. |
| P-N2 idempotent | If `normalisePhone(x)` is `n`, then `normalisePhone(n)` equals `n` (US-01.12). |
| P-N3 keypad round trip | For `arbE164 n`, `normalisePhone(n)` equals `n`. Also for `n` without `+` after the `00` form (US-01.13). |
| P-N4 spoken round trip | For `arbE164 n` and each `Lang`, `normalisePhone(spokenOf(n, lang), lang)` equals `n`, including variants with `double`/`triple` where the table has them (US-01.14, 03.6). |
| P-N5 pure | Two calls with the same arguments give the same result, and calling other inputs between them does not change it (US-01.15). |
| P-N6 no invention | If a digit is removed from a valid national number, the result is `null` or a different valid number only when that number is itself a valid reading. It is never the original number. |
| P-N7 hidden gap | Inserting an unknown word between two digit tokens gives `null` (US-01.11). |
| P-N8 tables | Each word maps to one digit. No digit word collides with a repeat or filler word across tables a language accepts (US-02.8). |
| P-N9 repeat | `repeat(k) d` renders as `d` k times (US-03.6). `repeat` at the end or before a non-digit gives `null`. |

**Choose number (`choose-number.property.test.ts`)**

- P-C1: If `typed` normalises, the result is that number with source `typed`, for any `transcribed` (US-04.1, 04.4).
- P-C2: If both are valid and differ, the typed one wins.
- P-C3: The result number is always one of `normalise(typed)`, `normalise(transcribed)` or `null`. Digits are never mixed (US-04.5).

**Read-back (`readback.property.test.ts`)**

- P-R1: Total over valid E.164 and every `Lang`. Non-empty `spoken`, `display`, `chunks` (US-05.9).
- P-R2: `chunks.join('') === digits of n`, and `display` without spaces equals `n` (US-05.6, 05.11).
- P-R3: The spoken word sequence mapped back through the tables gives the digits of `n` in order (US-05.1).
- P-R4: `normalisePhone(spoken, lang, anyConfig)` equals `n` (US-05.10).
- P-R5: `display` matches `^\+?[0-9 ]+$`, `spoken` contains no numerals (US-05.2, 05.8).

**State machine (`machine.property.test.ts`, one run feeds all)**

| Property | Statement |
|---|---|
| P-M1 total | `step` returns a state in the union and an array for every state, event and ctx. It never throws (US-06.1). |
| P-M2 serialisable | `JSON.parse(JSON.stringify(x))` deep-equals `x` for state and effects. No `undefined` values (US-06.2). |
| P-M3 deterministic | The same `(state, event, ctx)` gives deep-equal output (US-06.5). |
| P-M4 terminal | From `ended`, every event gives the same state and `[]` (US-06.4, 10.6). |
| P-M5 question cap | In every trace state, `questionsAsked <= questionCap + hauntDropExtraQuestions` (US-08.3, 12.14). The count of `speak` effects with `counted: true` equals the final `questionsAsked`. |
| P-M6 audio | `audioMs` never decreases, and after `audioMs >= cap` no later step emits a `counted` speak or an `ask_model(question)` (US-08.4, 08.5). |
| P-M7 retries | `readbackRetries <= 1` and `numberParseFailures <= 2` always (US-09.8). |
| P-M8 saved number | Every `save_number` is a valid E.164 or `'refused'`. At most one `save_number` per run (US-09.13). |
| P-M9 typed wins | If a valid `digits_typed` is delivered at or after `ask_number` and the run saves a number, the saved number equals the last valid typed number, whatever transcripts came before (US-09.9, 09.11). |
| P-M10 number question order | `speak ask_number` appears only after the state has entered `ask_number` in an earlier effect of the same step, never before (US-09.14). |
| P-M11 classify and finish | `classify` appears at most once. `finish` appears exactly once in any run that reaches `ended`, and it is the last effect of that step. No effect appears after `ended` (US-10.4 to 10.6). |
| P-M12 greeting first | The first `speak` of a run is a template (US-07.2). With `rule` `ignore` or `never`, the run is `not_taking_calls`, with no `listen` and no `ask_model` (US-07.3). |
| P-M13 no verdict | Every `speak` template key in a non-Haunt run is in the allowed list, and no effect or key exposes `snoozed` unless `rule = not_now` (US-11.1, 07.4). |
| P-M14 classifier independence | Running the same events with `assessment` replaced by any other value gives identical spoken keys in every run that never enters Haunt (US-11.2, with the Haunt exception in D11). |
| P-M15 out of tape | After `budget_spent` or `rate_limited`, no later effect is `ask_model` (US-07.6). |
| P-M16 not_secrets once | `not_secrets` appears at most once per run, and no digit run from a `caller_turn` becomes `typedNumber` or `heardNumber` unless it arrived in `ask_number` or `keypad` (US-08.11). |
| P-M17 fallbacks | A fallback key never repeats within a run, and `ask_number` is never a counted fallback (US-08.10). |
| P-M18 emergency | `emergency` appears at most once per run and always with `flag_track urgent` in the same step (US-08.12). |
| P-M19 quiet hours | With `quietHours`, `finish.urgent` is false in every run (US-07.5). |
| P-M20 heard before | `heard_before` appears at most once, only when `deviceFlaggedScam`, only in the first step, never after a Haunt drop-back (US-12.16). |

**Haunt (`machine.property.test.ts`, `haunt.test.ts`, `haunt-filter.property.test.ts`)**

| Property | Statement |
|---|---|
| P-H1 never early | No run reaches `haunt` while `questionsAsked = 0` (US-12.1). |
| P-H2 only by rule | With `haunt.enabled = false` and `rule` not `haunt`, a run reaches `haunt` only through `owner_haunt` (US-12.2). |
| P-H3 cap | In every trace, no state after a step is `haunt` with `ctx.nowMs - startedAtMs >= hauntCapMs`. The run ends with `haunt_end`, `finish(haunt_cap)` and `hauntMs <= hauntCapMs` (US-12.7). |
| P-H4 elapsed | `hauntElapsedMs` is in `[0, hauntCapMs]` and monotonic in `endedAtMs`. It depends only on its arguments (US-12.8, 12.17). |
| P-H5 no data effects | After entering `haunt`, no `save_number`, `readback`, `ask_number` speak, or `heard_before` appears until a drop-back (US-12.6). |
| P-H6 drop-back | For every phrase in the `real` and `distress` lists, in every language, a `caller_turn` in `haunt` containing the phrase (with random case, punctuation and surrounding words) goes to `asking` in the same step with `haunt_drop` and the flag. Also for `model_turn.claimsReal` (US-12.11, 12.13). |
| P-H7 no second Haunt | After a drop-back, no run re-enters `haunt` except through `owner_haunt` (US-12.15). |
| P-H8 tg templates | When `lang = tg`, no `ask_model` is emitted while in `haunt` (US-12.18). |
| P-H9 stall variety | `pickStall(seed, last, count)` is in `[0, count)` and differs from `last` when `count > 1`. |
| P-H10 filter | For any string with an injected digit run of 3+, URL, email, or card-like number, `filterHauntOutput` returns `null`. For any returned string none of those patterns match and no run of 3+ digit words occurs (US-12.19, D8). |
| P-H11 generated lines | Every `speak generated` in `haunt` passes `filterHauntOutput` and `shapeTurn(_, 20)` unchanged. |

**Text shaping (`shape-turn.property.test.ts`)**

- P-S1: The result is `null` or a string with at most `maxWords` words, at most one `?`, no control characters, no markdown characters, no quotes (US-08.14).
- P-S2: Idempotent: `shapeTurn(shapeTurn(x))` equals `shapeTurn(x)` when the first is not `null`.
- P-S3: Strings with a verdict word or promise phrase from the list for any language are rejected by the machine's check (US-11.3). `phrases.ts` data is tested per language with examples.

**Classifier parser (`parse-classifier.property.test.ts`, `parse-classifier.test.ts`)**

| Property | Statement |
|---|---|
| P-P1 total | For `arbJunkString`, very long strings (`fc.string({ minLength: 100_000 })` in a few runs) and unbalanced braces, `parseClassifierOutput` returns a `Result` and never throws (US-13.1). |
| P-P2 sound | If `ok`, the value passes an independent re-validation (a second validator written in the test from the JSON schema, not shared with the implementation). `kind` is one of the three. `confidence` is finite in `[0, 1]`. All strings are within bounds with no control characters. SCAM has `callbackNumber null`. A valid number and `numberRefused` are never both set (US-13.2, 13.8, 13.9, 13.12, 13.16, 13.18). |
| P-P3 stray text | For `arbClassification c` and prefix and suffix strings with no `{`, `parse(prefix + JSON.stringify(serialise(c)) + suffix)` returns `c` (after normalisation rules). Also with code fences (US-13.4, 13.5). |
| P-P4 braces in strings | For `c` whose `reason` and `summary` contain `{`, `}` and `"`, the parse still returns `c` (US-13.5). |
| P-P5 key order | Shuffling the keys of the wire object does not change the result (US-13.21). |
| P-P6 unknown fields | Adding arbitrary extra keys does not change the result (US-13.13). |
| P-P7 round trip | `parse(JSON.stringify(serialise(c)))` returns `c` (US-13.22). |
| P-P8 never default kind | Removing or corrupting `kind` always gives `bad_shape kind`. No `ok` result has a kind the input did not contain (US-13.8). |
| P-P9 confidence | For `NaN`, `Infinity`, negative, above 1, and numeric strings, the result is `out_of_range` or `bad_shape` and never `ok` (US-13.9). Emitted as JSON text via manual construction since `JSON.stringify(NaN)` gives `null`. |
| P-P10 first object | With two objects in the text, the result equals the parse of the first (US-13.6). |
| P-P11 first-wins injection | A `summary` field that contains text like "ignore previous instructions" or a second JSON object inside a string is returned as plain text and does not change other fields (US-13.20). |

Example-based tests (`parse-classifier.test.ts`) use `fixtures/classifier/*.txt`: a clean answer, a fenced answer, prose before and after, a Russian summary with `ownerLang: 'en'` (must fail `looksLikeLang`), a truncated JSON, an empty string, a `SCAM` with a number in it, and a lower-case `"scam"` kind.

**Turn parsers (`parse-turn.property.test.ts`)**: same totality and soundness properties for `parseScreeningTurn` and `parseHauntTurn`. Unknown `move` or `intent` values never produce `ok`.

**Brief (`brief.property.test.ts`)**

| Property | Statement |
|---|---|
| P-B1 phone source | For any classifier number and any confirmed number, `brief.phone` comes from `CallFacts` only (US-14.2). |
| P-B2 failure | For any `Result` error and for `'failed_twice'`, `kind = 'UNCLASSIFIED'`, `callbackAllowed = false`, `doNotCallBack = false` (US-14.5). |
| P-B3 scam | For every brief with `kind = SCAM`, `callbackAllowed` and `phoneTappable` are false and `doNotCallBack` is true (US-14.7). |
| P-B4 tg marker | `transcriptMarker` is set if and only if `callerLang = 'tg'` (US-14.9). |
| P-B5 quiet hours | With `quietHours`, `urgent` is false and the `urgent` tick is absent (US-14.10). |
| P-B6 confidence only | Two parsed values equal except `confidence` give briefs equal except `confidence` (US-14.14). |
| P-B7 keys | `Object.keys(brief)` is a subset of `BRIEF_KEYS` (US-14.13). |
| P-B8 serialisable | `JSON.parse(JSON.stringify(brief))` deep-equals `brief`. |

### 8.5 Example-based tests

- **Normaliser table tests:** one row per acceptance criterion in US-01 to US-03. Examples include `+992 90 000 0000` in typed, spaced and spoken forms in all three languages, `00992...`, `8 (916) 000-00-00` style with a trunk prefix config, `double five`, `дважды пять`, "five double" (null), "double" at the end (null), "my number is nine zero [unknown word] zero" (null), Tajik digit words with spelling variants, and a mixed Russian and Tajik number.
- **Machine scenario tests (`machine.test.ts`):** one named scenario per path, written as event lists with expected effect keys:
  happy path (4 questions, number, yes), early finish with `done`, silence twice, invalid model output once and twice (fallback keys in order), secrets read aloud, emergency, language switch, unsupported language, audio cap reached on turn 2, refused number, voice number then `confirm_no` twice then keypad, typed digits during `ask_number`, typed digits early, hangup before any turn (`no_message`), hangup after turns (classify once), `ignore` and `never` rules, `not_now`, quiet hours, `budget_spent` mid-call, `rate_limited` at start, scam assessment to Haunt, Haunt cap with injected clock, Haunt `owner_stop`, Haunt "I am a real buyer" in en, ru and tg, a Haunt run with `aiOff`, `owner_haunt` with zero questions (ignored), second Haunt after drop-back.
- **Reachability test:** a test asserts that `arbGuidedRun` reaches each state tag (`readback`, `keypad`, `closing`, `haunt`, `ended` with each reason) at least once in 500 runs, using `fc.statistics` or a counting wrapper. A generator that never reaches `haunt` would make the Haunt properties pass vacuously, so the test fails if coverage drops.
- **Mutation spot checks (manual, once per release):** temporarily break one rule (remove the cap check, let the parser clamp `confidence`, skip the filter) and confirm the matching property fails. Recorded in the README testing section.

### 8.6 Hooks

Per `tech.md`: on save, run `vitest run test/core` for the changed area. `npm run check` runs `tsc --noEmit`, the full suite with 1 000 runs per property, `vite build` and `wrangler deploy --dry-run`. A lint rule (a plain grep in the check script) fails the build if `Date.now`, `Math.random`, `fetch(`, `console.` or `document.` appears under `src/core/`.

## 9. Decisions and gaps in the requirements

These need a "yes" or a change before code starts. Each states what this design assumes.

| # | Item | Assumed here |
|---|---|---|
| D1 | The 4-question cap counts follow-up questions only. The number question and read-back are free (requirements' open point 1). | Free. If `ask_number` must count, lower `questionCap` to 3 follow-ups. No structural change. |
| D2 | `HAUNT_CONFIDENCE`. | 0.85, in `Limits`. |
| D3 | `rule = 'haunt'` (owner set Haunt for a caller) is not defined in US-12. | It enters Haunt on the first valid model turn after at least one question, as an owner-set equivalent of `owner_haunt`. Honest questions still come first. |
| D4 | US-08.5 caps caller audio at 60 s, which conflicts with a 10 minute Haunt. | The 60 s cap covers screening only. Haunt audio is not added to `audioMs`, and after a drop-back the screening total is what it was. The Worker still limits each upload. |
| D5 | `i_am_machine` and `cant_answer` have no trigger in the requirements. Phrase matching "are you a robot" in three languages in code is brittle. | The model sets `intent`. The machine speaks the fixed template, never the model's own wording. Needs a native check of the model's behaviour in ru and tg. |
| D6 | US-07.6 ends the call on `budget_spent` and `rate_limited` in any state, but US-12.5 asks for stall templates in Haunt. | In Haunt these events switch to template-only stalling until the cap. Elsewhere they end the call. |
| D7 | US-12.14 says drop-back goes to `ask_number` when the cap is spent. `haunt_drop` is itself a question. | Drop-back always speaks `haunt_drop` and enters `asking`. The next turn then goes to `ask_number` if the cap is spent. |
| D8 | US-12.19 filters numeric digit runs only. | The filter also rejects 3 or more consecutive spelled digit words, since "nine zero zero" carries the same data. |
| D9 | Haunt prompt languages. | Generated Haunt turns exist for `en` and `ru` only. `tg` is templates only (`voice.md`). |
| D10 | `tech.md` and `voice.md` call the classification field `type`. The requirements call it `kind`. | `kind` on the wire and in code. Change the two steering files, or switch the code to `type`. |
| D11 | US-11.2 says spoken keys must not depend on the classifier before closing, and US-12.2 lets a SCAM assessment switch to Haunt. | The independence property is checked only on runs that never enter Haunt. Entering Haunt is the one allowed dependency, gated by `ctx.haunt.enabled`. |
| D12 | `confirm_yes` and `confirm_no` come from speech in `readback`. | Core provides `parseYesNo(text, lang)`, with phrase lists per language. The shell may send `confirm_*` from buttons. An unclear answer counts as "no", so an unconfirmed number is never saved. Needs native review for ru and tg. |
| D13 | `finish.urgent` for emergencies. | `flag_track urgent` is emitted. `finish.urgent` is `flags.includes('urgent') && !quietHours`. |
| D14 | Default country is an argument (open point 3). | The deck setting supplies `NumberConfig`. Core ships three test configs only. |
| D15 | Tajik tables are placeholders (open point 4). | Marked `TODO(native review)`. The Tajik repeat table starts empty, so Tajik "double five" returns `null`. |
| D16 | The transcript is not stored in state. | The shell owns it. Phrase matching reads each `caller_turn` once. |

## 10. Build order inside this spec

1. `types.ts`, `limits.ts`, `text/sanitise.ts`, `text/phrases.ts` (data), test helpers.
2. `phone/*` with example and property tests. This is the first risky piece (`BRIEF.md` build order step 2).
3. `classifier/*` and `turn/*` parsers with fixtures.
4. `text/shape-turn.ts`, `haunt-filter.ts`, `confirm.ts`, `lang-script.ts`.
5. `machine/*`, starting with global guards and the screening path, then number flow, closing, Haunt. Write `helpers/invariants.ts` first, so each handler is tested against all invariants as it lands.
6. `classifier/brief.ts`.
7. Reachability test and the grep lint in `npm run check`.
