# Requirements: call core (pure functions)

Scope: the pure core in `src/core/` only. This covers the phone number normaliser, the read-back text builder, the conversation state machine, and the classifier output parser. It does not cover the Worker, D1, the call page, the deck, Web Audio, or prompt text. Those get their own specs (proxy, deck, classifier prompts).

Sources: `BRIEF.md` (source of truth), `.kiro/steering/tech.md`, `voice.md`, `privacy.md`, and the design references `docs/design/call.html`, `deck.html`, `tape-sound.js`.

Model check, 2026-11-29, Cloudflare Free account: `@cf/meta/llama-3.1-8b-instruct` returns chat completions (it classified a fake bank call as SCAM in JSON), and `@cf/openai/whisper-large-v3-turbo` transcribes Russian with language detection. Neither returns 403. The Worker uses the `AI` binding, so no API key exists. The core never calls these models. It only receives their output as strings and events, and treats that output as untrusted.

## Conventions

- **EARS patterns.** Ubiquitous: "The X shall Y." Event-driven: "When E, the X shall Y." State-driven: "While S, the X shall Y." Unwanted behaviour: "If C, then the X shall Y." Optional feature: "Where F, the X shall Y."
- **Purity.** Every function in this spec is pure. Time, randomness and IDs arrive as arguments. No `Date.now()`, `Math.random()`, `fetch`, D1 or DOM access in `src/core/`.
- **Errors.** Pure code returns `Result` values. It throws only for programmer errors (for example an exhaustiveness check on a union).
- **Languages.** `Lang = 'en' | 'ru' | 'tg'`.
- **Property tests.** Properties are written with fast-check. Each property below is an acceptance criterion, marked **(PBT)**. Example-based tests cover the rest.
- **Native review.** Russian and Tajik digit words, the "double" words, and the "plus" words are written by a person who speaks the language. Any machine-drafted entry carries `TODO(native review)` and is listed in the README (`voice.md`).
- **Test data.** All numbers in fixtures use invented or reserved ranges, such as `+992 90 000 0000`. No real person's number appears (`privacy.md` section 7).

## Shared types (informative)

```ts
type Lang = 'en' | 'ru' | 'tg';
type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };
type E164 = string; // matches ^\+[1-9]\d{6,14}$

type NumberConfig = {
  defaultCountry: { callingCode: string; nationalLength: readonly number[]; trunkPrefix: string | null };
};
```

---

## 1. Phone number normaliser

### US-01 Normalise a spoken or typed number to E.164

As the owner, I want the callback number the caller says to become a dialable E.164 number, so that the Call back button dials the right person without me fixing digits by hand.

**Interface:** `normalisePhone(input: string, lang: Lang, config: NumberConfig): E164 | null`

**Acceptance criteria**

1. The normaliser shall return either `null` or a string that matches `^\+[1-9]\d{6,14}$`. **(PBT)**
2. When the input contains a leading "+" followed by digits, the normaliser shall treat the digits as a full international number and shall not prepend the default country code.
3. When the input starts with the international prefix "00" followed by digits, the normaliser shall treat it as "+" followed by the remaining digits.
4. When the input is a national number in a format listed for the default country (for example nine digits for `+992`, with spaces, dashes, dots or parentheses as separators), the normaliser shall prepend the default calling code.
5. Where the default country config defines a trunk prefix (for example a leading "0" or "8"), the normaliser shall remove exactly one trunk prefix from a national-format number before prepending the calling code.
6. When the input already starts with the default calling code without a "+" and has a total length that is valid for that country, the normaliser shall treat it as an international number.
7. If the digit count after normalisation is below 7 or above 15, then the normaliser shall return `null`.
8. If the input contains no digits, or contains a digit sequence whose length is valid for no interpretation above, then the normaliser shall return `null`.
9. The normaliser shall never invent, pad, repeat or guess a missing digit. If the caller's digits are incomplete, the result is `null`.
10. The normaliser shall ignore separators and filler: spaces, "-", ".", "(", ")", commas, and filler words such as "my number is", "it's", "number" in en, ru and tg. Filler words that are not digit words shall not produce digits.
11. If the input contains letters or words that are neither digit words, "plus", repeat words, nor listed filler, and those words sit between digit words, then the normaliser shall return `null` instead of skipping them. Reason: a skipped word may hide a dropped digit.
12. The normaliser shall be idempotent on its own output: for every input `x` where `normalisePhone(x)` is a string `n`, `normalisePhone(n)` shall equal `n`. **(PBT)**
13. For any E164 string `n`, formatting `n` as typed keypad digits (the digits with an optional leading "+") and normalising the result shall return `n`. **(PBT: keypad round trip)**
14. For any list of digits `d` with a valid length, rendering `d` as spoken words in language `L` (using the word tables of US-02) and normalising with language `L` shall give the same result as normalising the digits typed on the keypad. **(PBT: spoken round trip, per language)**
15. The normaliser shall not depend on the order of calls or on any global state: the same arguments always give the same result. **(PBT)**

### US-02 Spoken digits in English, Russian and Tajik

As a caller, I want to say my number the way I would say it to a friend, in my own language, so that I do not have to switch to the keypad.

**Acceptance criteria**

1. When `lang` is `en`, the normaliser shall accept digit words "zero", "oh", "o", "one" to "nine", and the word "plus".
2. When `lang` is `ru`, the normaliser shall accept "ноль", "нуль", "один", "два", "три", "четыре", "пять", "шесть", "семь", "восемь", "девять", and "плюс". The match shall be case-insensitive and shall treat "ё" and "е" as equal.
3. When `lang` is `tg`, the normaliser shall accept the Tajik digit words in Cyrillic script ("сифр", "нол", "як", "ду", "се", "чор", "панҷ", "шаш", "ҳафт", "ҳашт", "нӯҳ") and "плюс". `TODO(native review)`: the full list, including spelling variants Whisper produces ("ӯ" and "у", "ҷ" and "ч").
4. Where the caller mixes Tajik and Russian digit words in one number, the normaliser shall accept the mix when `lang` is `tg`, and when `lang` is `ru` shall accept Tajik digit words as well. Reason: Tajik callers often mix the two (`voice.md`).
5. When the input mixes spoken words and numerals (for example "plus 992 nine zero 000 0000"), the normaliser shall accept the mix.
6. When Whisper returns a number as numerals in groups (for example "992 90 000 0000"), the normaliser shall treat the groups as digits and handle them as in US-01.
7. When the word is a digit word of another supported language than `lang`, the normaliser shall accept it only in the cases of criterion 4. Otherwise it shall return `null`.
8. Every digit word listed in a table shall map to exactly one digit. **(PBT: tables are functions, no word maps to two digits, no digit word is a prefix-collision with a repeat word.)**

### US-03 Repeat words ("double five")

As a caller, I want to say "double five" or "triple seven" as people do, so that long numbers are quick to say.

**Acceptance criteria**

1. When `lang` is `en` and the input has "double" followed by a digit word or numeral, the normaliser shall output that digit twice. "triple" shall output it three times.
2. When `lang` is `ru`, the normaliser shall accept "дважды" and "трижды" (and the colloquial "два раза") followed by a digit word. `TODO(native review)`.
3. When `lang` is `tg`, the normaliser shall accept the Tajik repeat words for twice and three times followed by a digit word. `TODO(native review)`: the words are not fixed until reviewed. Until then the table may be empty, and "double five" style input in Tajik shall return `null`, never a guess.
4. If a repeat word is followed by anything other than a single digit word or numeral, then the normaliser shall return `null`.
5. If a repeat word is the last token, then the normaliser shall return `null`.
6. For any digit `d` and any supported repeat count `k` in {2, 3}, "repeat-word(k) d" in language `L` shall normalise to the same digits as `d` written `k` times. **(PBT)**
7. A repeat word shall apply to one digit only. "double five five" yields three fives, not four.

### US-04 Typed digits win over transcribed digits

As a caller, I want the digits I type on the keypad to be used instead of what the machine heard, so that a misheard word never ends up as my number.

**Interface:** `chooseNumber(typed: string | null, transcribed: string | null, lang: Lang, config: NumberConfig): { number: E164 | null; source: 'typed' | 'transcribed' | 'none' }`

**Acceptance criteria**

1. When `typed` normalises to a valid E164, the function shall return it with source `typed`, whatever `transcribed` contains. **(PBT)**
2. When `typed` is empty, `null`, or does not normalise, and `transcribed` normalises, the function shall return the transcribed number with source `transcribed`.
3. If `typed` is non-empty and does not normalise, then the function shall not fall back to `transcribed` silently. It shall return `{ number: null, source: 'none' }` only when `transcribed` also fails, and shall return the transcribed result with source `transcribed` when it is valid. The state machine (US-09) decides whether to read it back.
4. When both are valid and differ, the function shall return the typed one. **(PBT)**
5. The function shall never combine digits from `typed` and `transcribed`.

---

## 2. Read-back text

### US-05 Read the number back digit by digit

As a caller, I want the machine to read my number back slowly, digit by digit, in my language, so that I can hear a mistake before it is saved.

**Interface:** `buildReadback(number: E164, lang: Lang): { spoken: string; display: string; chunks: readonly string[] }`

**Acceptance criteria**

1. The builder shall produce `spoken` text that says "plus" and then every digit of the E164 number as a single digit word, in the order of the number, in `lang`. **(PBT: the word sequence maps back to exactly the input digits.)**
2. The builder shall never read digits as grouped numbers ("ninety") in `spoken`.
3. When `lang` is `en`, the zero digit shall be read "zero". `display` shall be the number with spaces between groups for large on-screen text.
4. When `lang` is `ru`, `spoken` shall use the Russian digit words and the word "плюс", so the Russian `speechSynthesis` voice reads it clearly.
5. When `lang` is `tg`, `spoken` shall use the Russian digit words and "плюс", because the machine reads Tajik questions with a Russian voice (`voice.md`, Tajik fallback). `display` shall show the digits as numerals in large type. The question text around the digits stays Tajik. `TODO(native review)`.
6. The builder shall split the digits into chunks (for example country code, then groups of two or three) and separate chunks with a comma, so that the speech engine pauses between them. Chunking shall not change the digit order or count. **(PBT)**
7. Where the full sentence is built from the i18n `readback` template (`I heard: {digits}. Is that right?`), the builder shall insert `spoken` as `{digits}` and shall not alter the rest of the template.
8. `display` shall contain only digits, "+", and spaces. It shall not contain markup. The shell renders it with `textContent`.
9. The builder shall be total over valid E164 input: for every string matching `^\+[1-9]\d{6,14}$` and every `Lang`, it returns a non-empty result. **(PBT)**
10. Round trip: for every E164 `n` and every `Lang L`, `normalisePhone(buildReadback(n, L).spoken, L, config)` shall return `n`, provided the default country config is irrelevant because the text starts with "plus". **(PBT: read-back to normaliser round trip)**
11. `display` with spaces removed shall equal `n`. **(PBT)**

---

## 3. Conversation state machine

### US-06 Model of states, events and effects

As a developer, I want the call flow to be one pure function, so that the Worker and the call page enforce the same rules and the rules are testable without a browser.

**Interface:** `step(state: CallState, event: CallEvent, ctx: StepContext): { state: CallState; effects: readonly Effect[] }`

`ctx` carries injected values: `nowMs`, the owner's rules for this caller (US-07 of the owner rules is outside this spec, the resolved rule arrives as `ctx.rule`), quiet-hours flag, the language list, and limits. Limits come from one constants object: 4 questions, 60 000 ms of caller audio, 10 minutes of Haunt, 1 read-back retry.

**States (discriminated union on `tag`):** `idle`, `greeting`, `listening`, `thinking`, `asking` (question n of 4), `ask_number`, `readback`, `keypad`, `closing`, `haunt`, `ended` (with `reason`). `ended` is the only terminal state.

**Events:** `start`, `greeting_done`, `caller_turn` (transcript, detected language, audio ms, optional `claimsReal` flag from the model), `silence` (no or unclear audio), `model_turn` (valid or invalid), `model_invalid_twice`, `digits_typed`, `confirm_yes`, `confirm_no`, `keypad_opened`, `owner_haunt`, `owner_stop`, `haunt_tick` (carries `nowMs`), `hangup`, `refused_number`, `rate_limited`, `budget_spent`.

**Effects (plain data):** `speak` (template key or generated text, lang), `listen`, `ask_model` (kind: `question` | `stall`), `show_keypad`, `readback` (text), `save_number`, `flag_track` (reason), `classify`, `finish` (reason), `play_closing`.

**Acceptance criteria**

1. The state machine shall be a total function: for every state and every event it returns a state in the declared union and a list of effects. It shall not throw for any event in any state. **(PBT)**
2. The state and every effect shall be plain serialisable data (no functions, no class instances, no `undefined` values under `exactOptionalPropertyTypes`). **(PBT: `JSON.parse(JSON.stringify(x))` equals `x`.)**
3. The function shall not read a clock. Elapsed time is computed only from timestamps carried in `ctx` or in the event.
4. If the state is `ended`, then every event shall return the same state and no effects. **(PBT: terminal states stay terminal.)**
5. For the same `(state, event, ctx)`, the function shall return the same output. **(PBT: determinism.)**

### US-07 Greeting and start

As a caller, I want the machine to pick up with a fixed greeting, so that I know what it is before I speak.

**Acceptance criteria**

1. When `start` arrives in `idle` and `ctx.rule` is `answer`, the machine shall go to `greeting` and emit `speak` with the template key `greeting` (or the page config's greeting key, or the owner's personal line for a known caller) and no `ask_model`.
2. The greeting shall be a template key, never generated text. **(PBT: the first `speak` effect of every run has a template key.)**
3. If `ctx.rule` is `ignore` or `never`, then the machine shall go to `ended` with reason `not_taking_calls`, emit `speak` with key `not_taking_calls`, and emit no `listen` and no `ask_model`.
4. When the caller is snoozed (`ctx.rule` is `not_now`), the machine shall continue as for `answer` and shall add the `snoozed` template line once. It shall not emit any effect or text that says the caller is snoozed, blocked or classified.
5. Where `ctx.quietHours` is true, the machine shall take the message the same way as for `answer` and shall add `urgent: false` to the `finish` effect. No spoken line changes.
6. When `rate_limited` or `budget_spent` arrives in any non-terminal state, the machine shall go to `ended`, emit `speak` with key `out_of_tape` (for budget) or end silently with reason `rate_limited`, and shall not emit `ask_model` in a loop. **(PBT: after one of these events, no later effect is `ask_model`.)**
7. When `greeting_done` arrives in `greeting`, the machine shall emit `listen` and go to `listening`.

### US-08 Up to 4 follow-up questions and 60 s of audio

As the owner, I want every call capped at 4 machine questions and 60 seconds of caller audio, so that the free AI quota lasts.

**Assumption to confirm:** the 4-question cap counts follow-up questions only. The callback-number question and the read-back are not counted. This follows `voice.md` ("Up to 4 follow-up questions", then "Callback number"). If the cap must include the number question, change `QUESTION_CAP` semantics, not the structure.

**Acceptance criteria**

1. When a `caller_turn` arrives in `listening`, the machine shall add its `audioMs` to the call's audio total and emit `ask_model` with kind `question`.
2. The machine shall count a question when it emits `speak` for a follow-up question (generated or fallback). It shall not count the greeting, `didnt_catch`, `not_secrets`, the number question, read-back lines or the closing line.
3. The question count in any reachable state shall never exceed 4. **(PBT: for arbitrary event sequences, `questionsAsked <= 4`.)**
4. The accumulated caller audio shall never be reduced by any event. **(PBT: monotonic.)**
5. If the accumulated caller audio would exceed 60 000 ms, then the machine shall stop asking questions and go to `ask_number` (or `closing` if a number is already confirmed or refused). **(PBT: after the cap, no further follow-up question effect.)**
6. When 4 questions have been asked and the next `caller_turn` arrives, the machine shall go to `ask_number` and not emit another question.
7. When the model signals it has enough (a `done` field in a valid `model_turn`) and a name and a reason are already known, the machine may skip the remaining questions and go to `ask_number`.
8. When `silence` arrives for the first time in a turn, the machine shall emit `speak` with key `didnt_catch` and `listen`, and shall not count a question.
9. When `silence` arrives a second time in the same turn, the machine shall move on to the next question and count it.
10. When the model returns invalid output once, the shell retries once (an `ask_model` effect with `repair: true`). When it returns invalid output twice (`model_invalid_twice`), the machine shall emit `speak` with the next unused fixed fallback question in order `ask_who`, `ask_reason`, `ask_more`, and shall count it. The fixed list shall never emit `ask_number` as a counted question. **(PBT: a fallback key never repeats within one call.)**
11. If the transcript contains a long digit run (6 or more digits, spoken or written) before the number question, then the machine shall emit `speak` with key `not_secrets` once per call and shall then continue with the next question. The line shall not be repeated, and the digit run shall not be passed on as the callback number. **(PBT: `not_secrets` appears at most once per call.)**
12. When the caller says an emergency phrase (a short phrase list per language, matched in code), the machine shall emit `speak` with key `emergency` once, shall emit `flag_track` with reason `urgent`, and shall continue taking the message.
13. When the caller switches to another supported language and `caller_turn` carries that detected language, the machine shall switch the call language for later `speak` effects. If the detected language is unsupported, the machine shall keep the call language and emit `flag_track` with reason `language_note`.
14. The machine shall never emit a `speak` effect that is both a generated question and has more than one `?`, and shall never emit generated text above 25 words. These rules are enforced by a pure `shapeTurn(text, maxWords)` helper that returns the trimmed text or `null`. If `shapeTurn` returns `null`, the fallback list is used. **(PBT: `shapeTurn` output has at most `maxWords` words, no control characters, no markdown characters, and at most one question mark.)**

### US-09 Callback number, read-back, retry and keypad

As a caller, I want to give my number by voice or on the keypad and hear it read back, so that the owner can call me on the right number.

**Acceptance criteria**

1. When the machine reaches `ask_number`, it shall emit `speak` with key `ask_number`, `listen` and `show_keypad`. The keypad is available from this state on, and in every state after `greeting_done`.
2. When the caller has already typed a valid number before this state, the machine shall skip the question and go straight to `readback`.
3. When a `caller_turn` arrives in `ask_number`, the machine shall pass the transcript to the normaliser (US-01) through `chooseNumber` (US-04). If a valid number results, the machine shall go to `readback` and emit `readback` with the text from `buildReadback` (US-05).
4. If the transcript yields no valid number, then the machine shall emit `speak` with key `readback_retry` and `show_keypad`, and shall go to `keypad` if this is already the second failure.
5. When `confirm_yes` arrives in `readback`, the machine shall emit `save_number` with the confirmed E164 number and go to `closing`.
6. When `confirm_no` arrives in `readback` for the first time, the machine shall emit `speak` with key `readback_retry`, `listen` and `show_keypad`, and go back to `ask_number` with `retries = 1`.
7. When `confirm_no` arrives in `readback` for the second time, the machine shall go to `keypad` and shall not read a number back again by voice.
8. The read-back retry count shall never exceed 1. **(PBT: for arbitrary events, `retries <= 1`.)**
9. When `digits_typed` arrives in any state from `ask_number` on, and the digits normalise, the typed number shall replace any transcribed number. The machine shall read it back once (`readback`) and shall accept `confirm_yes`. **(PBT: if a typed number is valid, the saved number equals the typed one regardless of the transcripts before it.)**
10. When `digits_typed` arrives and the digits do not normalise, the machine shall stay in `keypad`, emit `show_keypad`, and shall not save a number. The shell shows the error in the call page's own text.
11. In `keypad`, the machine shall wait for typed digits, `refused_number` or `hangup`. A spoken transcript shall not override a typed valid number. **(PBT.)**
12. When `refused_number` arrives (the caller says they do not want to leave a number, matched in code from a short phrase list per language, or taps "No number"), the machine shall emit `save_number` with `refused`, `flag_track` with reason `number_refused`, and go to `closing`.
13. The machine shall never emit `save_number` with a value that did not pass the normaliser. **(PBT: every saved number matches `^\+[1-9]\d{6,14}$` or is `refused` or absent.)**
14. The machine shall not ask for any personal data beyond name, reason and callback number. The callback number shall be asked only from `ask_number` on, never earlier. **(PBT: `ask_number` is never spoken before the state `ask_number`.)**

### US-10 Closing and ending

As a caller, I want a clear end to the call, so that I know the message was recorded.

**Acceptance criteria**

1. When the machine enters `closing` after a normal screening call, it shall emit `speak` with key `closing`, then `classify`, then `finish` with reason `completed`, and go to `ended`.
2. When `hangup` arrives in any non-terminal state, the machine shall go to `ended`, emit `classify` if at least one `caller_turn` was received, and emit `finish` with reason `hangup`. It shall not emit `speak` for a caller who has left.
3. If no `caller_turn` was received before `hangup`, then the machine shall emit `finish` with reason `no_message` and no `classify`.
4. The machine shall emit `classify` at most once per call. **(PBT.)**
5. The machine shall emit `finish` exactly once per call, and it shall be the last effect of the last step before `ended`. **(PBT: terminal states stay terminal, `finish` count is 1 in every run that reaches `ended`.)**
6. For every sequence of events, the number of steps with effects after `ended` shall be zero. **(PBT.)**

### US-11 Never reveal the verdict, never promise (voice rules in the machine)

As a caller, I want the machine to sound the same to everybody, so that I cannot learn how I was classified.

**Acceptance criteria**

1. The set of spoken template keys the machine can emit in `screening` mode shall be a fixed, finite list. No key refers to a verdict (REAL, SALES, SCAM), to snooze, or to block, except `snoozed` and `not_taking_calls` as defined in US-07. **(PBT: every `speak` key in screening is a member of the allowed list.)**
2. The sequence of spoken template keys until the number question shall not depend on the classifier result. The state machine shall not receive a classifier result in screening before `closing`. **(PBT: the same event sequence with different classifier outputs yields the same spoken keys until the closing line.)**
3. If the model's question contains the strings of a verdict word or a promise ("will call you back", "he agrees") in any supported language, then `shapeTurn` shall reject it and the fallback list is used. `TODO(native review)`: phrase lists for ru and tg.

### US-12 Haunt branch

As the owner, I want the machine to stall a scammer, and stop at once if the caller says they are real, so that a wrongly flagged real caller is not stalled.

**Acceptance criteria**

1. The machine shall enter `haunt` only from `closing` or from a screening state after at least one question has been asked (the honest screening questions come first). It shall never enter `haunt` from `idle` or `greeting`. **(PBT: no run reaches `haunt` with `questionsAsked = 0`.)**
2. When `model_turn` carries `type: 'SCAM'` with `confidence >= HAUNT_CONFIDENCE` (a constant, 0.85 as a starting value, one place to change), the machine shall emit `ask_model` with kind `stall` and go to `haunt` only if `ctx.haunt.enabled` is true (the owner allows Haunt for this caller). The model's confidence is an input to this rule, never a decision on its own. **(PBT: with `ctx.haunt.enabled = false`, no run reaches `haunt` except through `owner_haunt`.)**
3. When `owner_haunt` arrives in any non-terminal screening state after at least one question, the machine shall go to `haunt`, regardless of the confidence.
4. When the machine enters `haunt`, it shall record `hauntStartedAt = ctx.nowMs` in the state.
5. While in `haunt`, every `ask_model` effect shall have kind `stall`. The machine shall also be able to emit `speak` with a fixed stall key (from the stall list, at least 12 per language) when `rate_limited`, `budget_spent` or `model_invalid_twice` arrives, or as filler. The caller is not told.
6. While in `haunt`, the machine shall not emit any template key that carries real data, and shall not emit `save_number`. **(PBT: no `save_number` or `readback` effect after entering `haunt`.)**
7. When `haunt_tick` or any event arrives in `haunt` with `ctx.nowMs - hauntStartedAt >= HAUNT_CAP_MS` (600 000 ms), the machine shall emit `speak` with key `haunt_end`, emit `classify`, emit `finish` with reason `haunt_cap` and `hauntMs`, and go to `ended`. **(PBT: for every sequence, the `hauntMs` reported never exceeds `HAUNT_CAP_MS` plus one tick interval constant; no `haunt` state exists with elapsed time above the cap after a step.)**
8. The Haunt elapsed time shall be computed only from `ctx.nowMs` values that come from stored Worker timestamps. The machine shall never use a client clock value. The shell is responsible for passing the Worker time. **(PBT: elapsed is a function of `hauntStartedAt` and `nowMs` only.)**
9. When `owner_stop` arrives in `haunt`, the machine shall emit `speak` with key `haunt_end`, `finish` with reason `owner_stop`, and `hauntMs`, and go to `ended`.
10. When `hangup` arrives in `haunt`, the machine shall emit `finish` with reason `hangup` and `hauntMs` and go to `ended`, with no `speak`.
11. When a `caller_turn` in `haunt` has `claimsReal: true`, or the transcript matches the "I am real" phrase list for the call language (code matching, either signal is enough), the machine shall emit `flag_track` with reason `caller_said_real_while_haunted`, emit `speak` with key `haunt_drop`, and go back to screening in state `asking`. **(PBT: for every phrase in the list, in every supported language, drop-back happens in the same step.)**
12. The "I am real" phrase list shall include the English, Russian and Tajik phrases named in `voice.md`, matched case-insensitively with punctuation removed. The Tajik list `TODO(native review)`.
13. The distress rule: when the transcript in `haunt` matches a distress phrase list (someone scared, asking for help, a relative), the machine shall drop back to screening as in criterion 11. When the match is uncertain, the machine drops back. `TODO(native review)`.
14. After a drop-back, the total questions asked in the call (before Haunt and after) shall not exceed 4, unless the state machine's constant `HAUNT_DROP_EXTRA_QUESTIONS` is raised in code. Default is 0. **(PBT: `questionsAsked <= 4 + HAUNT_DROP_EXTRA_QUESTIONS` always.)** If the cap is already reached at drop-back, the machine goes to `ask_number`.
15. After a drop-back, the machine shall not enter `haunt` again in the same call, even on a high-confidence SCAM, unless `owner_haunt` arrives. **(PBT.)**
16. The machine shall emit `heard_before` at most once per call, only when `ctx.deviceFlaggedScam` is true, and only as the first spoken effect of the call or after the greeting. It shall never emit it in a position that follows a threat, and shall not emit it after a drop-back. **(PBT: `heard_before` count <= 1.)**
17. The Haunt total shall be exposed as a pure function `hauntElapsedMs(hauntStartedAt, endedAtMs)` that returns `max(0, endedAtMs - hauntStartedAt)` capped at `HAUNT_CAP_MS`. **(PBT: result is in `[0, HAUNT_CAP_MS]`, and is monotonic in `endedAtMs`.)**
18. In Tajik, Haunt turns shall use only fixed stall templates (no `ask_model` of kind `stall` when the call language is `tg`). **(PBT: for `lang = tg`, no `ask_model` effect is emitted in `haunt`.)**
19. Haunt output filter, `filterHauntOutput(text)`: the function shall return `null` when the text has a digit run of 3 or more, a URL, an email-like string, or a payment-card-like pattern (13 to 19 digits with optional spaces or dashes). The machine shall then use a stall template. **(PBT: for any generated string that contains any of these patterns, the result is `null`; for the returned strings, none of the patterns match.)**

---

## 4. Classifier output parsing

### US-13 Parse classifier JSON without throwing

As a developer, I want a total parser for the model's classifier answer, so that malformed or hostile output never crashes the Worker and never becomes a wrong verdict.

**Interface:** `parseClassifierOutput(raw: string, ownerLang: Lang): Result<Classification, ParseError>`

```ts
type Classification = {
  kind: 'REAL' | 'SALES' | 'SCAM';
  confidence: number;        // 0..1 inclusive
  reason: string;            // one sentence, observed behaviour
  summary: string;           // at most 2 sentences, in the owner's language
  callerName: string | null;
  callbackNumber: E164 | null;
  numberRefused: boolean;
  ticks: readonly ('please_call' | 'will_call_again' | 'wants_to_meet' | 'urgent')[];
  claimsReal: boolean;
  callerLang: Lang | null;
};
type ParseError =
  | { code: 'empty' } | { code: 'no_json' } | { code: 'bad_json' }
  | { code: 'bad_shape'; field: string } | { code: 'out_of_range'; field: string };
```

**Acceptance criteria**

1. The parser shall never throw, for any input string. **(PBT: for arbitrary strings, including very long strings, unicode, and unbalanced braces, it returns a `Result`.)**
2. The parser shall return either `{ ok: true, value }` with a value that passes the schema, or `{ ok: false, error }`. **(PBT: `ok` implies the schema validator accepts the value.)**
3. When the raw text is valid JSON that matches the schema, the parser shall return it.
4. When the raw text has the JSON inside a code fence (` ```json ... ``` ` or ` ``` ... ``` `), the parser shall extract and parse it.
5. When the raw text has stray text before or after the JSON object, the parser shall extract the first balanced top-level object and parse it. Braces inside JSON strings shall not break the balance. **(PBT: for any valid classification `c` and any prefix and suffix strings that contain no "{", `parse(prefix + JSON.stringify(c) + suffix)` returns `c`.)**
6. When the raw text has more than one JSON object, the parser shall use the first one and ignore the rest.
7. If the text is empty or whitespace, then the parser shall return `{ code: 'empty' }`. If there is no object, `{ code: 'no_json' }`. If the object does not parse, `{ code: 'bad_json' }`.
8. If `kind` is missing, is not one of `REAL`, `SALES`, `SCAM` (exact match after trimming and upper-casing), or is not a string, then the parser shall return `bad_shape` for `kind`. It shall never default the kind. **(PBT: a result with `ok: true` always has a kind from the three values.)**
9. If `confidence` is not a finite number in `[0, 1]`, then the parser shall return `out_of_range` for `confidence`. The parser shall not clamp. A numeric string such as "0.9" is a `bad_shape`. `NaN`, `Infinity` and negative values are rejected. **(PBT: for every `ok` result, `0 <= confidence <= 1` and it is finite.)**
10. If `reason` is missing, empty after trimming, or is not a string, then the parser shall return `bad_shape` for `reason`. Reason: a verdict without a stated behaviour cannot be shown to the owner.
11. If `summary` is missing or not a string, then the parser shall return `bad_shape` for `summary`. When `summary` has more than 2 sentences or exceeds the length bound, the parser shall truncate to the bound at a sentence or word boundary rather than reject.
12. The parser shall strip control characters from every string field and bound each string field to a maximum length (a constant per field). **(PBT: no `ok` result contains a control character, and every string field is within its bound.)**
13. The parser shall ignore unknown fields. **(PBT: adding arbitrary extra fields to a valid object does not change the result.)**
14. The parser shall accept `callbackNumber` only if it is `null`, absent, or a string that already matches `^\+[1-9]\d{6,14}$`. If it is another string, it is set to `null` and `numberRefused` is not inferred. The parser shall not repair, guess or complete a number. The confirmed number from the state machine overrides it (US-14).
15. When `numberRefused` is absent, it shall default to `false`. When it is present and not a boolean, the parser shall return `bad_shape`.
16. When `callbackNumber` is a valid number and `numberRefused` is `true`, the parser shall return `bad_shape` for `numberRefused`. The two cannot both hold.
17. `ticks`, when present, shall contain only the listed values with no duplicates. Unknown tick values shall be dropped. When absent, `ticks` shall be an empty array.
18. If `kind` is `SCAM`, then the parser shall set `callbackNumber` to `null`. Reason: a scam brief shows no tappable number (`voice.md`). The value is not carried into the `Classification`. **(PBT: for every `ok` result with `kind = SCAM`, `callbackNumber` is `null`.)**
19. The parser shall check that `summary` and `reason` are written in the owner's language by a pure script check `looksLikeLang(text, ownerLang)`: Cyrillic letters for `ru` and `tg`, Latin letters for `en`, ignoring digits, punctuation and quoted phrases. When the check fails, the parser shall return `bad_shape` for the field `summary`, so the shell retries once with the repair instruction (`tech.md`). The check is a script test, not a language detector. It is stated in the code comment. `TODO`: distinguishing `ru` from `tg` is not attempted here.
20. The parser shall treat the text inside every field as data. It shall not evaluate, link or render anything, and it shall not turn URLs or phone-like strings in `summary` into structured values. Links and numbers in text fields are left as plain text for the shell to describe ("contains a link").
21. The parser shall not depend on the order of fields in the JSON. **(PBT: shuffling the keys of a valid object does not change the result.)**
22. Round trip: for any valid `Classification` `c`, `parse(JSON.stringify(serialise(c)))` shall equal `c` (after the SCAM number rule of criterion 18 and the length bounds). **(PBT.)**

### US-14 Merge classifier output with the call result and fall back safely

As the owner, I want the brief to use the number the caller confirmed and to say plainly when the call could not be classified, so that I never get a wrong Call back button or a made-up verdict.

**Interface:** `buildBrief(parsed: Result<Classification, ParseError> | 'failed_twice', call: CallFacts, ownerLang: Lang): Brief`

`CallFacts` carries the confirmed number (or `refused` or `withheld`), the caller language, the haunted flag and `hauntMs`, the `claimedRealWhileHaunted` flag, `quietHours`, and the transcript.

**Acceptance criteria**

1. When the classifier output is valid, the brief shall carry `kind`, `confidence`, `reason`, `summary`, `ticks`, `callerName`, the caller language and the owner language ("Russian, brief in English" as structured fields, not a free string).
2. The brief's `phone` field shall come from the state machine's confirmed number, not from the model. If the model's `callbackNumber` differs from the confirmed one, the confirmed one wins. **(PBT: for any classifier number and any confirmed number, `brief.phone` equals the confirmed number, or `refused` or `withheld` when none.)**
3. If the caller refused to leave a number, then the brief shall say so with `phone: 'refused'`.
4. If no number was given and the call ended before the number question, then the brief shall use `phone: 'withheld'`.
5. If the classifier output is invalid (after the single repair retry in the shell, which arrives as `'failed_twice'`), then the brief shall have `kind: 'UNCLASSIFIED'`, no call-back action, a transcript, and a fixed i18n key for "could not be classified" in the owner's language. It shall never default to `REAL` with a call-back action, and shall never default to `SCAM`. **(PBT: for any error input, `brief.kind === 'UNCLASSIFIED'`, `brief.callbackAllowed === false`.)**
6. When `kind` is `REAL` and a confirmed number exists, the brief shall set `callbackAllowed: true`.
7. When `kind` is `SCAM`, the brief shall set `callbackAllowed: false`, `doNotCallBack: true`, `phoneTappable: false`, and shall put the reason first in the display order. **(PBT: for every brief of kind SCAM, none of `callbackAllowed`, `phoneTappable` is true.)**
8. When `kind` is `SALES`, the brief shall set `callbackAllowed: false`.
9. When the call language is `tg`, the code (not the model) shall set `transcriptMarker: 'auto_transcribed_check_wording'`. **(PBT: for every brief with caller language `tg`, the marker is present; for `en` and `ru` it is absent.)**
10. When `quietHours` is true, the brief shall set `urgent: false` and shall drop the `urgent` tick even if the model returned it.
11. When the call was haunted, the brief shall carry `haunted: true`, `hauntMs` (from the state machine, from stored timestamps), and `claimedRealWhileHaunted`.
12. When the model's `claimsReal` is true or the phrase list matched, `claimedRealWhileHaunted` shall be true, even when the kind is SCAM.
13. The brief shall carry only data that the deck needs. No field copies instructions from the caller into an "action" field. **(PBT: the set of keys of a brief is a subset of a fixed key list.)**
14. The confidence value shall not by itself change `kind`. The brief shall show the kind the model gave, and the Haunt decision is made only by the state machine (US-12). **(PBT: `buildBrief` for the same kind and different confidence differs only in the `confidence` field and in nothing else.)**

---

## 5. Cross-cutting property tests (summary)

These restate the properties above as a test checklist. Each one maps to one fast-check test file in `test/core/`.

| Property | Covers | File |
|---|---|---|
| Normaliser output is `null` or matches `^\+[1-9]\d{6,14}$` | US-01.1 | `normalise.property.test.ts` |
| Normaliser is idempotent on its own output | US-01.12 | same |
| Keypad digits round trip | US-01.13 | same |
| Spoken digits round trip, per language | US-01.14, US-02.8, US-03.6 | same |
| Typed beats transcribed | US-04.1, 04.4 | `choose-number.property.test.ts` |
| Read-back words map back to the digits | US-05.1, 05.10, 05.11 | `readback.property.test.ts` |
| Read-back is total over valid E164 | US-05.9 | same |
| `step` is total, deterministic and serialisable | US-06.1, 06.2, 06.5 | `machine.property.test.ts` |
| Terminal state stays terminal | US-06.4, US-10.6 | same |
| Questions never exceed 4 (plus the constant) | US-08.3, US-12.14 | same |
| Caller audio total is monotonic and capped | US-08.4, 08.5 | same |
| Read-back retries never exceed 1 | US-09.8 | same |
| Saved number is always valid, `refused` or absent | US-09.13 | same |
| `classify` and `finish` at most / exactly once | US-10.4, 10.5 | same |
| Haunt: never from zero questions, cap holds, no data effects | US-12.1, 12.6, 12.7 | same |
| Haunt: "I am real" phrases always drop back | US-12.11 | same |
| Haunt output filter rejects digits, URLs, emails, card patterns | US-12.19 | `haunt-filter.property.test.ts` |
| `shapeTurn` bounds words, characters and question marks | US-08.14 | `shape-turn.property.test.ts` |
| Parser never throws and always returns a `Result` | US-13.1, 13.2 | `parse-classifier.property.test.ts` |
| Parser tolerates fences and stray text | US-13.4, 13.5 | same |
| Parser output is within bounds, has no control characters | US-13.9, 13.12 | same |
| Parser ignores unknown fields and key order | US-13.13, 13.21 | same |
| Parser round trip | US-13.22 | same |
| Brief phone comes from the confirmed number | US-14.2 | `brief.property.test.ts` |
| Failure never yields REAL or SCAM with call-back | US-14.5, 14.7 | same |

## Open points to confirm before design

1. **Question cap scope.** Whether the number question counts toward the 4 (US-08, assumption). `voice.md` lists `ask_number` in the fallback list, which suggests it might.
2. **`HAUNT_CONFIDENCE` value.** 0.85 is a placeholder. The brief says "high confidence" without a number.
3. **Default country.** The config is an argument, so the core does not fix it. The deck setting must supply `+992` or another code, and the trunk prefix rules per country.
4. **Tajik word tables.** Digit words, repeat words, "I am real" and distress phrases need a native speaker before release. Placeholders are marked `TODO(native review)` and must be listed in the README.
5. **Language check (US-13.19).** A script-level check cannot separate Russian from Tajik. If that matters, the owner brief language is verified by the prompt and the schema only.
