# Tasks: call core (pure functions)

Sources: `requirements.md` (US-01 to US-14) and `design.md` (sections 1 to 10). Scope is `src/core/` and `test/core/` only.

## How to work through this list

- **One file per task.** A task creates or edits exactly one file. A test and its implementation are always separate tasks.
- **Test first, in module groups.** Inside a group the test tasks come before the implementation task. The group's tests are red until its last implementation task lands. Do not start the next group until `npx vitest run` is green. Every group ends with a **Gate**.
- **Exceptions to test-first.** Type-only files, test helpers, fixtures and one-line files have no test of their own. Each says which test exercises it.
- **Vitest stays green** because `passWithNoTests` is on from T03, and no group starts while the previous one is red. `tsc --noEmit` has no input files until T04, so it only passes from T04.
- **Imports.** Tests import from the implementation path and from `vitest` explicitly (no globals).
- **Test data.** Invented numbers only, in the `+992 90 000 0000` style (`privacy.md` section 7).
- **Native review.** Any Russian or Tajik word list written without a native speaker carries `TODO(native review)`. T86 lists them in the README.
- **Property runs.** Property tests use `RUNS` from `test/core/helpers/fc-runs.ts` (300 locally, 1 000 under `npm run check`). Failing seeds are copied into the test as regression cases.

Deviations from `design.md`, all small and made to keep one file per task:

1. `test/core/helpers/arbitraries.ts` is split into `phone-arbitraries.ts`, `classifier-arbitraries.ts` and `machine-arbitraries.ts`.
2. `fixtures/classifier/*.txt` becomes one `fixtures/classifier/raw.ts` that exports named strings.
3. `src/core/phone/e164.ts` is added so the parser and the normaliser share one E.164 check. Only `normalise.ts` and `e164.ts` create `E164` values.
4. `machine.test.ts` is split into one scenario test per handler file.
5. `runEvents` takes the step function as a parameter, so helpers do not depend on `step.ts`.
6. Dev dependencies are `typescript`, `vitest`, `fast-check` only. `vite`, `wrangler` and `@cloudflare/workers-types` arrive with the specs that need them.

---

## Phase 0: scaffold

- [x] **T01** `package.json` (config). `"type": "module"`, `private`, licence MIT. Dev dependencies: `typescript`, `vitest`, `fast-check`. No runtime dependencies. Scripts: `test` = `vitest run`, `test:watch`, `typecheck` = `tsc --noEmit`, `lint:core` = a `grep -rnE "Date\.now|Math\.random|fetch\(|console\.|document\." src/core` that fails when it finds a match, `check` = typecheck, lint:core, then `FC_RUNS=1000 vitest run`. Refs: `tech.md` (Kiro hooks, conventions), design 8.6. After this task run `npm install` (creates the lock file; it is not a task file).
- [x] **T02** `tsconfig.json` (config). `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noEmit`, target ES2022, module ESNext, `moduleResolution` Bundler, `types: []`. Include `src/core/**/*` and `test/core/**/*`. `vitest.config.ts` stays outside the include list. Refs: `tech.md` Stack.
- [x] **T03** `vitest.config.ts` (config). `include: ['test/**/*.test.ts']`, `environment: 'node'`, `passWithNoTests: true`, and `define: { __FC_RUNS__: Number(process.env.FC_RUNS ?? 300) }`. Refs: design 8.1.
- **Gate 0:** `npx vitest run` exits 0 with no tests.

## Phase 1: shared types and constants

- [x] **T04** `src/core/types.ts` (impl, types only). `Lang`, `Result`, branded `E164`, `CallerRule`, `TemplateKey`, `FallbackKey`, `StallIndex`. Refs: design 3, US-06. Exercised by `tsc`. `npm run typecheck` is green from here.
- [x] **T05** `src/core/assert-never.ts` (impl, one line). `assertNever(x: never): never`, the only allowed `throw`. Exercised by the exhaustive switches in the machine group.
- [x] **T06** `test/core/limits.test.ts` (test). `DEFAULT_LIMITS` has `questionCap` 4, `audioCapMs` 60 000, `readbackRetries` 1, `hauntCapMs` 600 000, `hauntConfidence` 0.85, `hauntDropExtraQuestions` 0, word limits 25 and 20, `stallCount` 12, `longDigitRun` 6. The object is frozen. Refs: US-08, US-12, design 3, D1, D2.
- [x] **T07** `src/core/limits.ts` (impl). `Limits` interface, `DEFAULT_LIMITS`, field bounds for parsed strings (reason 200, summary 400, callerName 60, turn text 300, brief transcript 8 000). Makes T06 green.
- [x] **T08** `test/core/helpers/fc-runs.ts` (helper). `declare const __FC_RUNS__: number; export const RUNS = __FC_RUNS__;`. Used by every property test.
- **Gate 1:** vitest green, typecheck green.

## Phase 2: text basics

- [x] **T09** `test/core/sanitise.test.ts` (test). `stripControl` removes C0 and C1 controls but keeps normal text; `bound` cuts at a word boundary and never exceeds the max; `scrubDigitRuns` replaces runs of the minimum length or longer with `[number]` and leaves shorter runs alone. Refs: US-13.12, US-08.11, `privacy.md` section 3 (scrubbing).
- [x] **T10** `src/core/text/sanitise.ts` (impl). `stripControl`, `bound`, `scrubDigitRuns`. Makes T09 green.
- [x] **T11** `test/core/phrases.test.ts` (test). For each of `en`, `ru`, `tg`: lists `real`, `distress`, `emergency`, `refusal`, `yes`, `no`, `verdict`, `promise` exist and are non-empty. `real` contains every phrase named in `voice.md` (English, Russian, Tajik). Lists are lower-case with no punctuation. Refs: US-12.12, US-12.13, US-09.12, US-11.3, US-08.12.
- [x] **T12** `src/core/text/phrases.ts` (impl, data). `PHRASES` per `Lang`. Tajik and Russian entries carry `TODO(native review)`. Makes T11 green.
- [x] **T13** `test/core/match-phrase.test.ts` (test). `normaliseForMatch` lower-cases, removes punctuation, folds `ё` to `е`, collapses spaces. `matchesAny` matches a phrase inside a longer sentence, ignores case and punctuation, and does not match a partial word. Refs: US-12.12.
- [x] **T14** `src/core/text/match-phrase.ts` (impl). `normaliseForMatch`, `matchesAny(text, phrases)`. Makes T13 green.
- **Gate 2:** vitest green.

## Phase 3: phone number

- [x] **T15** `test/core/e164.test.ts` (test). `asE164` accepts `+992900000000` and rejects `0`, `+0123456`, `+12345` (too short), 16 digits, text with spaces. Refs: US-01.1, US-01.7.
- [x] **T16** `src/core/phone/e164.ts` (impl). `E164_PATTERN = /^\+[1-9]\d{6,14}$/`, `asE164(s): E164 | null`. Makes T15 green.
- [x] **T17** `test/core/digit-words.test.ts` (test). Example checks per language (US-02.1 to 02.3, 02.7) and property P-N8: each word maps to one digit; no digit word equals a repeat word, a filler word or a plus word across the tables a language accepts together; Tajik repeat table may be empty; `SPOKEN_DIGIT` has ten distinct words for `en` and `ru`. Refs: US-02.8, US-03.3, D15.
- [x] **T18** `src/core/phone/digit-words.ts` (impl, data). `TABLES`, `SPOKEN_DIGIT`, `tablesFor(lang)` (`en`: en; `ru`: ru and tg; `tg`: tg and ru). Tajik and Russian entries carry `TODO(native review)`. Makes T17 green.
- [x] **T19** `test/core/helpers/spoken.ts` (helper). `spokenOf(digits, lang, opts)` renders digits as words, with optional `double` and `triple` runs and optional numeral groups. Test-only, independent of the normaliser. Used by T23, T24 and the read-back tests.
- [x] **T20** `test/core/helpers/phone-arbitraries.ts` (helper). `arbLang`, `arbE164`, `arbNumberConfig`, `arbJunkString`, `arbMessyNumberInput` as listed in design 8.2. Used by phone property tests.
- [x] **T21** `test/core/tokenise.test.ts` (test). Tokens for `+992 90 000 0000`, `nine zero`, `двадцать`-style unknown words, `два раза` as one repeat token, `ё` and `е` folding, Tajik `ӯ`/`у` and `ҷ`/`ч` variants, separators `- . ( ) ,` dropped, fillers recognised, words of a non-accepted language become `unknown`. Refs: US-01.10, US-02.2 to 02.7, US-03.2.
- [x] **T22** `src/core/phone/tokenise.ts` (impl). `tokenise(input, lang): Token[]` with `digits`, `word`, `plus`, `repeat`, `filler`, `unknown`. Makes T21 green.
- [x] **T23** `test/core/normalise.test.ts` (test). One row per acceptance criterion of US-01, US-02, US-03: typed, spaced and spoken `+992 90 000 0000` in all three languages; `00992…`; national format with trunk prefix config; calling code without plus; ambiguous reading returns `null`; too short, too long, no digits return `null`; `double five`, `дважды пять`, `five double` (null), trailing `double` (null), `double five five` gives three fives; unknown word between digits gives `null`; Tajik "double" gives `null`; mixed Russian and Tajik words; numerals mixed with words.
- [x] **T24** `test/core/normalise.property.test.ts` (test, property). P-N1 range, P-N2 idempotent, P-N3 keypad round trip, P-N4 spoken round trip per language (with `double` and `triple` where the table has them), P-N5 purity, P-N6 no invention, P-N7 hidden gap, P-N9 repeat. Refs: US-01.1, 01.12 to 01.15, US-02.8, US-03.6.
- [x] **T25** `src/core/phone/normalise.ts` (impl). `NumberConfig`, `CountryConfig`, `normalisePhone` following design 4.2. Makes T23 and T24 green.
- [x] **T26** `test/core/choose-number.test.ts` (test). Typed valid beats transcribed valid; typed invalid with valid transcribed returns the transcribed one with source `transcribed`; both invalid returns `{ number: null, source: 'none' }`; empty and `null` inputs. Refs: US-04.1 to 04.3.
- [x] **T27** `test/core/choose-number.property.test.ts` (test, property). P-C1 typed wins, P-C2 typed wins when both valid and differ, P-C3 result is one of the two normalised inputs or `null`, never mixed. Refs: US-04.1, 04.4, 04.5.
- [x] **T28** `src/core/phone/choose-number.ts` (impl). `chooseNumber`. Makes T26 and T27 green.
- [x] **T29** `test/core/readback.test.ts` (test). Examples in `en`, `ru`, `tg` for `+992900000000`: spoken text starts with the plus word, uses single digit words, chunks joined by commas; `display` is `+992 90 000 0000`-style; `tg` uses Russian digit words; `renderReadbackSentence` replaces only `{digits}`. Refs: US-05.1 to 05.8.
- [x] **T30** `test/core/readback.property.test.ts` (test, property). P-R1 total over valid E.164 and every language, P-R2 chunks and display rebuild the number, P-R3 spoken words map back to the digits, P-R4 `normalisePhone(spoken)` returns the number, P-R5 `display` matches `^\+?[0-9 ]+$` and `spoken` has no numerals. Refs: US-05.1, 05.6, 05.8 to 05.11.
- [x] **T31** `src/core/phone/readback.ts` (impl). `Readback`, `buildReadback`, `renderReadbackSentence`, chunking by known calling-code lengths (design 4.4). Makes T29 and T30 green.
- **Gate 3:** vitest green. All US-01 to US-05 criteria have a test.

## Phase 4: text shaping and filters

- [x] **T32** `test/core/shape-turn.test.ts` (test). Rejects empty, more than one `?`, more words than the limit; strips markdown characters, quotes and control characters; keeps at most 2 sentences; returns `null` instead of cutting mid-sentence; accepts a plain 1-sentence question. Refs: US-08.14.
- [x] **T33** `test/core/shape-turn.property.test.ts` (test, property). P-S1 output is `null` or has at most `maxWords` words, at most one `?`, no control, markdown or quote characters; P-S2 idempotent. Refs: US-08.14.
- [x] **T34** `src/core/text/shape-turn.ts` (impl). `shapeTurn(text, maxWords)`. The verdict and promise check (US-11.3) is done by the machine with `PHRASES`, see T76. Makes T32 and T33 green.
- [x] **T35** `test/core/haunt-filter.test.ts` (test). Rejects `123`, `1 2 3`, a URL with scheme, `www.`, a dotted host, an email, a 16-digit card with spaces or dashes, and three spoken digit words in a row in `en`, `ru` and `tg`. Accepts "The tape is slipping." and a single digit word. Refs: US-12.19, D8.
- [x] **T36** `test/core/haunt-filter.property.test.ts` (test, property). P-H10: any string with an injected 3+ digit run, URL, email or card-like number returns `null`; any returned string matches none of the patterns and has no run of 3 digit words. Refs: US-12.19.
- [x] **T37** `src/core/text/haunt-filter.ts` (impl). `filterHauntOutput`, using the tokeniser tables for spelled digits. Makes T35 and T36 green.
- [x] **T38** `test/core/lang-script.test.ts` (test). Cyrillic text passes for `ru` and `tg` and fails for `en`; Latin text passes for `en`; digits, punctuation and quoted phrases are ignored; `ru` and `tg` are not distinguished. Refs: US-13.19.
- [x] **T39** `src/core/text/lang-script.ts` (impl). `looksLikeLang`, with a comment stating that it is a script test and not a language detector. Makes T38 green.
- [x] **T40** `test/core/confirm.test.ts` (test). `parseYesNo` returns `yes` for "yes", "да", and the Tajik yes word, `no` for "no", "нет", and the Tajik no word, `unclear` for anything else, including a sentence that holds both. Refs: D12, US-09.5, 09.6.
- [x] **T41** `src/core/text/confirm.ts` (impl). `parseYesNo` using `PHRASES` and `matchesAny`. Makes T40 green.
- **Gate 4:** vitest green.

## Phase 5: classifier and turn parsers

- [x] **T42** `src/core/classifier/schema.ts` (impl, types and constants). `ClassKind`, `Tick`, `Classification`, `ParseError`, `CLASSIFIER_JSON_SCHEMA` (design 7.2), field bounds re-exported from `limits.ts`. Exercised by T43 to T52.
- [x] **T43** `test/core/helpers/classifier-validator.ts` (helper). `validateClassification(x: unknown): boolean`, written independently from the JSON schema, not shared with the parser. Used by P-P2.
- [x] **T44** `test/core/helpers/classifier-arbitraries.ts` (helper). `arbClassification` within bounds, respecting the cross-field rules (SCAM has no number; a number and `numberRefused` never both set), plus `arbWireObject` (snake_case) and a key shuffler.
- [x] **T45** `test/core/fixtures/classifier/raw.ts` (fixture). Named invented strings: clean answer, fenced answer, prose before and after, Russian summary for an English owner, truncated JSON, empty string, SCAM with a number, lower-case `"scam"`, two objects, `confidence` as `"0.9"`, braces inside strings.
- [x] **T46** `test/core/extract-json.test.ts` (test). First balanced object; braces and escaped quotes inside strings; code fences; unbalanced input returns `null`; a second object is ignored. Refs: US-13.4 to 13.6.
- [x] **T47** `src/core/classifier/extract-json.ts` (impl). `extractFirstObject`. Makes T46 green.
- [x] **T48** `test/core/serialise.test.ts` (test). `serialiseClassification` writes snake_case wire keys, drops nothing the parser needs, and its output is JSON-safe. Refs: US-13.22, design 6.3.
- [x] **T49** `src/core/classifier/serialise.ts` (impl). Makes T48 green.
- [ ] **T50** `test/core/parse-classifier.test.ts` (test). One test per criterion of US-13.3 to 13.20 using T45 fixtures: error codes `empty`, `no_json`, `bad_json`; `bad_shape` and `out_of_range` fields; no default kind; no clamping; reason required; summary truncation; control stripping; number rules (invalid string becomes `null`, valid number with `numberRefused` is `bad_shape`, SCAM drops the number); ticks dedupe and unknown drop; `claims_real` default; `looksLikeLang` failure gives `bad_shape summary`; injection text stays plain text.
- [ ] **T51** `test/core/parse-classifier.property.test.ts` (test, property). P-P1 never throws (including 100 000 character strings, unbalanced braces), P-P2 soundness against T43, P-P3 stray text and fences, P-P4 braces in strings, P-P5 key order, P-P6 unknown fields, P-P7 round trip, P-P8 never defaults kind, P-P9 bad confidence values written as raw text, P-P10 first object wins, P-P11 injection text does not change other fields. Refs: US-13.1, 13.2, 13.5, 13.8, 13.9, 13.12, 13.13, 13.21, 13.22.
- [ ] **T52** `src/core/classifier/parse.ts` (impl). `parseClassifierOutput(raw, ownerLang)` in the check order of design 7.3. One `try/catch` around `JSON.parse` only. Makes T50 and T51 green.
- [ ] **T53** `src/core/turn/schema.ts` (impl, types). `HauntMove`, `ScreeningTurn`, `HauntTurn`. Exercised by T54 to T56.
- [ ] **T54** `test/core/parse-turn.test.ts` (test). Valid screening and Haunt turns; fences and stray text; unknown `intent` or `move` gives `bad_shape`; `assessment` may be `null`; text bounded and control characters stripped; non-boolean flags rejected. Refs: design 6.1, 6.2, `tech.md` (model answers untrusted).
- [ ] **T55** `test/core/parse-turn.property.test.ts` (test, property). Never throws; `ok` results are sound; unknown `intent` or `move` never gives `ok`. Refs: design 8.4 (turn parsers).
- [ ] **T56** `src/core/turn/parse-turn.ts` (impl). `parseScreeningTurn`, `parseHauntTurn`, reusing `extractFirstObject`. Makes T54 and T55 green.
- [ ] **T57** `src/core/prompt-io.ts` (impl, types only). `DialogueLine`, `ScreeningTurnInput`, `HauntTurnInput`, `ClassifierInput`, `CheckMessageInput`. No owner data fields. Refs: design 6.1 to 6.5, `tech.md` (Haunt prompt has no owner data). Exercised by `tsc`.
- **Gate 5:** vitest green.

## Phase 6: state machine

Handler signature for all handler files: `(state, event, ctx) => { state: CallState; effects: readonly Effect[] }`, narrowed to the tags the file owns.

- [ ] **T58** `test/core/state.test.ts` (test). `initialState(lang, quietHours)` returns tag `idle` with zero counters, empty arrays, `null` numbers, all `said` flags false. The value survives `JSON.parse(JSON.stringify(x))` unchanged. Refs: US-06.2.
- [ ] **T59** `src/core/machine/state.ts` (impl). `CallData`, `CallState`, `EndReason`, `FlagReason`, `initialState`. Makes T58 green.
- [ ] **T60** `src/core/machine/effects.ts` (impl, types). `SpeakSpec`, `Effect`. Exercised by `tsc`.
- [ ] **T61** `src/core/machine/events.ts` (impl, types). `CallEvent` (design 5.1, including `speech_done` and `model_turn` with `turn: null`). Exercised by `tsc`.
- [ ] **T62** `src/core/machine/context.ts` (impl, types). `StepContext`, `HauntPolicy`. Exercised by `tsc`.
- [ ] **T63** `test/core/helpers/machine-fixtures.ts` (helper). `defaultCtx(overrides)` with the test `NumberConfig` for `+992`, `stateAt(tag, dataOverrides)` builders, `ev` shortcuts for events, `keysOf(effects)`.
- [ ] **T64** `test/core/helpers/run.ts` (helper). `runEvents(stepFn, initial, events, ctxFor)` returns `Trace`. `ctxFor(i)` gives `nowMs` that never decreases. The step function is a parameter.
- [ ] **T65** `test/core/helpers/invariants.ts` (helper). `checkTrace(trace)` asserts the invariants of P-M1 to P-M20 and P-H1 to P-H8 that can be checked from one trace (design 8.3). Used by every machine test.
- [ ] **T66** `test/core/helpers/machine-arbitraries.ts` (helper). `arbTranscript`, `arbModelTurn`, `arbCtx`, `arbCallEvent`, `arbGuidedRun` with the named prefixes of design 8.2 (happy path, silence twice, refused number, double `confirm_no`, early typed digits, scam then Haunt, Haunt then "I am a real buyer").

### 6a Fallback and stall picking

- [ ] **T67** `test/core/fallback.test.ts` (test). `nextFallback(used)` returns `ask_who`, `ask_reason`, `ask_more` in order and `null` after three; it never returns `ask_number`. `pickStall(seed, last, count)` is in `[0, count)` and differs from `last` when `count > 1` (property P-H9). Refs: US-08.10, US-12.5, P-H9.
- [ ] **T68** `src/core/machine/fallback.ts` (impl). `nextFallback`, `pickStall`. Makes T67 green.

### 6b Closing and ending

- [ ] **T69** `test/core/closing.test.ts` (test). Closing entry emits `speak closing` then `classify` once; `speech_done` in `closing` emits `finish(completed)` and moves to `ended`; `hangup` after a caller turn emits `classify` once then `finish(hangup)` with no `speak`; `hangup` with no caller turn gives `finish(no_message)` and no `classify`; `classify` is never repeated after closing; `finish` is the last effect; `ended` ignores every event. Refs: US-10.1 to 10.6, US-06.4.
- [ ] **T70** `src/core/machine/closing.ts` (impl). `closingEntry`, `handleClosing`, `endCall` helper (sets `classifyEmitted`, orders `finish` last, computes `finish.urgent` as flagged urgent and not quiet hours, D13). Makes T69 green.

### 6c Number flow

- [ ] **T71** `test/core/number.test.ts` (test). One scenario per row of design 5.4 and 5.5: `enterNumberPhase` (confirmed or refused goes to `closing`; typed goes to `readback`; otherwise `ask_number` with `speak ask_number`, `listen`, `show_keypad`); voice number goes to `readback`; failed parse then `readback_retry`; second failure goes to `keypad`; `confirm_yes` saves and closes; first `confirm_no` goes back to `ask_number` with one retry used; second `confirm_no` goes to `keypad`; unclear spoken answer is not a yes; typed digits replace a heard number; invalid typed digits stay in `keypad`; a transcript in `keypad` never overrides a typed number; `refused_number` saves `refused` and flags `number_refused`; `digits_typed` is ignored in `closing`, `haunt`, `ended`. Refs: US-09.1 to 09.14.
- [ ] **T72** `src/core/machine/number.ts` (impl). `enterNumberPhase`, `handleAskNumber`, `handleReadback`, `handleKeypad`, `handleTypedDigits`. Uses `chooseNumber`, `normalisePhone`, `buildReadback` data via the `readback` effect, `parseYesNo`, `PHRASES.refusal`. Makes T71 green.

### 6d Haunt

- [ ] **T73** `test/core/haunt.test.ts` (test). Entry rules (needs `questionsAsked >= 1`, not after drop-back, `ctx.haunt.enabled` or `rule = haunt` or `owner_haunt`; `owner_haunt` with zero questions is ignored); the first line is a stall template; cap at `nowMs - startedAtMs >= hauntCapMs` ends with `haunt_end`, `classify`, `finish(haunt_cap)`; `owner_stop`; `hangup` with no `speak`; "I am real" phrases in `en`, `ru`, `tg` and `model_turn.claimsReal` drop back to `asking` with `haunt_drop` and the flag; distress phrases drop back; generated line passes `filterHauntOutput` and `shapeTurn(_, 20)` or a stall is used; repeated `move` uses a stall; invalid output once gives a repair, twice gives a stall; `tg` never emits `ask_model`; `rate_limited` and `budget_spent` set `aiOff` and stall on templates; no `save_number`, `readback` or `heard_before` in Haunt; no second Haunt after drop-back except `owner_haunt`; `hauntElapsedMs` bounds. Refs: US-12.1 to 12.19, D3, D6, D7, D9.
- [ ] **T74** `src/core/machine/haunt.ts` (impl). `enterHaunt`, `handleHaunt`, `hauntElapsedMs`. Makes T73 green.

### 6e Screening

- [ ] **T75** `test/core/screening.test.ts` (test). One scenario per row of design 5.3: start with `answer`, `not_now` (`snoozed` once, nothing revealing), `ignore` and `never` (`not_taking_calls`, no `listen`, no `ask_model`), `haunt`; `heard_before` once for a flagged device; personal greeting spoken as written; quiet hours leave spoken lines unchanged; `speech_done` leads to `listening`; caller turn leads to `ask_model(question)`; audio total reaching 60 000 ms goes to the number phase; fifth turn after four questions goes to the number phase; `done` with name and reason skips ahead; silence once gives `didnt_catch` (not counted), silence twice moves on and counts; invalid output once repairs, twice uses fallbacks in order; shaping failure, verdict word or promise phrase in a model question falls back (US-11.3); `intent` `says_machine` and `cant_answer` speak fixed templates; digit run of 6 or more gives `not_secrets` once and is not offered as a callback number; emergency gives one `emergency` and `flag_track urgent`; language switch, unsupported language gives `language_note`; model SCAM above threshold enters Haunt only when allowed. Refs: US-07.1 to 07.7, US-08.1 to 08.14, US-11.1 to 11.3.
- [ ] **T76** `src/core/machine/screening.ts` (impl). `handleIdle`, `handleGreeting`, `handleListening`, `handleThinking`, `handleAsking`, the turn scan (language, emergency, secrets), and the verdict and promise check. Calls `enterHaunt`, `enterNumberPhase`, `closingEntry`. Makes T75 green.

### 6f Dispatcher

- [ ] **T77** `test/core/step.test.ts` (test). Global guards G0 to G5 of design 5.2: `ended` is inert; `hangup` in every state; `budget_spent` speaks `out_of_tape` and finishes; `rate_limited` ends silently; neither emits `ask_model` afterwards; the Haunt cap check runs on any event; `owner_stop` outside Haunt does nothing. Refs: US-06.3, US-06.4, US-07.6, US-10.2, US-12.7.
- [ ] **T78** `test/core/machine.property.test.ts` (test, property). P-M1 to P-M20 over `arbGuidedRun` and `arbCallEvent`, each run checked by `checkTrace`. Refs: US-06.1 to 06.5, US-07.2 to 07.6, US-08.3 to 08.12, US-09.8 to 09.14, US-10.4 to 10.6, US-11.1, 11.2, US-12.16.
- [ ] **T79** `test/core/machine-haunt.property.test.ts` (test, property). P-H1 to P-H9 and P-H11: never early, only by rule, cap holds, elapsed bounds, no data effects, drop-back for every phrase in every language with random case and punctuation, no second Haunt, `tg` templates only, generated lines pass the filter. Refs: US-12.1 to 12.18.
- [ ] **T80** `test/core/reachability.test.ts` (test). Over 500 `arbGuidedRun` runs, every state tag (`readback`, `keypad`, `closing`, `haunt`) and every `ended` reason is reached at least once. Fails when coverage drops, so Haunt properties cannot pass vacuously. Refs: design 8.5.
- [ ] **T81** `src/core/machine/step.ts` (impl). `step`: apply G0 to G5, then dispatch on `state.tag` to the handlers, then the final pass (set `classifyEmitted`, put `finish` last). Makes T77 to T80 green and finishes the machine group.
- **Gate 6:** vitest green, `npm run typecheck` green, `npm run lint:core` finds nothing.

## Phase 7: brief

- [ ] **T82** `test/core/brief.test.ts` (test). One example per row of the design 7.4 table: REAL with a confirmed number, REAL without one (`refused` and `withheld`), SALES, SCAM (reason first, nothing tappable), parse error and `'failed_twice'` (UNCLASSIFIED with `could_not_classify`), `tg` marker, quiet hours drops the `urgent` tick, haunted fields, `claimedRealWhileHaunted` from the model flag or the machine flag, `check_message` gives `withheld`. Refs: US-14.1 to 14.12.
- [ ] **T83** `test/core/brief.property.test.ts` (test, property). P-B1 phone comes from `CallFacts` only, P-B2 failure is `UNCLASSIFIED` with no call-back, P-B3 SCAM is never callable or tappable, P-B4 marker if and only if `tg`, P-B5 quiet hours, P-B6 confidence changes only `confidence`, P-B7 keys within `BRIEF_KEYS`, P-B8 serialisable. Refs: US-14.2, 14.5, 14.7, 14.9, 14.10, 14.13, 14.14.
- [ ] **T84** `src/core/classifier/brief.ts` (impl). `Brief`, `CallFacts`, `PhoneStatus`, `BRIEF_KEYS`, `buildBrief`. Makes T82 and T83 green.
- **Gate 7:** vitest green.

## Phase 8: public surface and wrap-up

- [ ] **T85** `src/core/index.ts` (impl). Named re-exports of the public API: `normalisePhone`, `chooseNumber`, `buildReadback`, `renderReadbackSentence`, `step`, `initialState`, `hauntElapsedMs`, `shapeTurn`, `filterHauntOutput`, `parseYesNo`, `looksLikeLang`, `parseClassifierOutput`, `serialiseClassification`, `parseScreeningTurn`, `parseHauntTurn`, `buildBrief`, `DEFAULT_LIMITS`, and the public types. No default export. Exercised by `tsc`.
- [ ] **T86** `README.md` (edit). Add a "Native review needed" section listing every `TODO(native review)` item: Russian and Tajik digit words, repeat words, plus words, yes and no words, "I am real", distress, emergency, refusal, verdict and promise phrase lists, and the Tajik read-back. Add a short "Testing" note about `FC_RUNS` and the manual mutation spot checks of design 8.5. Refs: `voice.md` (Template lines), design 9 D15.
- **Final gate:** `npm run check` passes (typecheck, `lint:core`, full suite at 1 000 runs per property). Then do the manual mutation spot checks once: remove the question cap check, let the parser clamp `confidence`, skip the Haunt filter, and confirm the matching property fails each time. Restore each change.

## Open decisions that change tasks

These are D1 to D16 of `design.md`. Three affect the task list if they flip:

- **D1** (does the number question count toward the 4?). If yes, set `questionCap` to 3 in T07 and adjust T75.
- **D2** (`hauntConfidence` 0.85). One constant in T07, used by T73.
- **D10** (`kind` or `type` on the wire). If `type` wins, change T42, T44, T45, T48, T50 and T52 together.
