# Design: call page (caller side)

Scope: the caller's browser page, its pure view-model, the audio capture and speech modules, the keypad, the shared i18n table and page config, the typed tape sounds, the static privacy page, and how the page talks to the Worker's caller routes. Requirements are in `requirements.md` (US-01 to US-24, open points C-1 to C-11). The Worker, D1, prompts, the pure core and the owner deck are out of scope.

Sources: `BRIEF.md`, `.kiro/steering/*`, `.kiro/specs/call-core/*`, `.kiro/specs/worker-api/*`, `src/core/index.ts`, `docs/design/call.html`, `docs/design/tape-sound.js`.

Platform facts (Cloudflare Free plan, workers.dev subdomain `pythonhack000`): the page is served by the same Worker as the API at `https://answering-machine.pythonhack000.workers.dev/`. The page never calls Workers AI. Models are reached only by the Worker (`@cf/meta/llama-3.1-8b-instruct`, `@cf/openai/whisper-large-v3-turbo`, `AI` binding, no keys). The page holds no key and calls only same-origin `/api/call/*`. The owner deck is a separate spec (`.kiro/specs/owner-deck`). The deck API it reads is already defined in `worker-api` (section 4 and `src/shared/api.ts`). This page uses none of it.

## 1. Principles

- **Functional core, imperative shell, again.** The page is a pure reducer `reduce(model, input) => { model, cmds }` plus thin adapters. The reducer never touches the DOM, `fetch`, `speechSynthesis`, `MediaRecorder`, `AudioContext`, timers or `performance.now()`. Adapters execute `cmds` and feed results back as `input`. Everything that carries a rule is in the reducer or in a small pure module next to it. Everything that touches a browser API has no rule in it.
- **The server decides the call.** The page holds no conversation rule (`requirements.md`, "Thin shell"). It shows the server's actions in order and sends what the caller did. Where it mirrors a limit, the Worker's cap is the real one.
- **The screen is derived.** The visible phase (speaking, your turn, recording, thinking, ...) is computed from the model by `derivePhase`, never stored as a second flag. Two flags that can disagree cannot exist.
- **No second source of copy.** Every caller-visible string comes from `src/shared/i18n`. The reducer renders text itself (pure), so tests assert the exact string the caller sees.
- **Nothing leaks.** The page never receives a verdict, rule, flag, counter or Haunt marker, so there is nothing to hide. `style: 'possessed'` changes only the voice rate and pitch and the sound. It never reaches the view-model (a property test checks this).
- **Fail closed at load, fail soft in a call.** Missing browser features disable the Call button before any prompt. During a call, an unknown action or a failed speech line is skipped, never fatal.
- **Browser floor: Safari 15.** `tsconfig` for `src/call/` uses `lib: ["ES2020", "DOM"]`, so `Array.prototype.at`, `structuredClone`, `AbortSignal.timeout` and `crypto.randomUUID` fail type-checking. Vite `build.target` is `['es2020', 'safari15']`.

## 2. Decisions

D1 to D3 resolve conflicts between the request, the steering files and `requirements.md`. D4 onward are design choices. R-n entries in section 12 list the edits to `requirements.md` that these decisions need.

| # | Decision | Why |
|---|---|---|
| D1 | Page code lives in `src/call/`, tests in `test/call/`. `tech.md` and `requirements.md` section 7 say `src/web/` and `src/web/call/`. | The request names `src/call/`. The deck gets `src/deck/`. `src/web/` is dropped. R-1 updates the grep rules and the layout line in `tech.md`. |
| D2 | `index.html` and `privacy.html` sit at the repo root as thin Vite entries that load `/src/call/main.ts`. Assets build to `dist/`. | Vite's default root keeps `/` as the call page without a path prefix, which the Worker's static assets need. The deck spec adds its own entry. |
| D3 | `src/shared/i18n` is a folder (`index.ts`, `keys.ts`, `en.ts`, `ru.ts`, `tg.ts`), still imported as `shared/i18n`. | `worker-api` design names `src/shared/i18n.ts`. The import path is the same. One file per language lets a native reviewer open just theirs. |
| D4 | The reducer renders text. Commands carry final strings, not keys. | Tests assert exactly what the caller sees and hears. The shell stays free of copy. |
| D5 | Requests are serialised by the reducer (`inFlight`), but a background `haunt_tick` does not disable the talk button. A turn that finishes recording while a tick is in flight is queued and sent with the new `seq`. | Ticks are short, and a talk press that was ignored by a disabled button would lose the caller's words in Haunt. See R-11. |
| D6 | The page does not send `keypad_opened`. | The core ignores it. It costs a request, a rate-limit count and a race with `speech_done`. See R-3. |
| D7 | The microphone LED (`data-led="rec"`) is lit only while the microphone is hot. | A red light that means "recording" and nothing else is an honest cue. `call.html` also lights it during "your turn". See R-5. |
| D8 | The hold cap is 14 000 ms plus a 150 ms release tail. | Number-phase uploads are capped at 15 s on the Worker. 14 s plus the tail stays under it with Whisper's own duration rounding. See R-4. |
| D9 | Unlocking the `<audio>` element uses a silent WAV built in memory and played from a `blob:` URL. | The Worker's CSP is `media-src 'self' blob:`. A `data:` URI would be blocked. No audio file ships. |
| D10 | The test suite includes a loopback server that runs the real core `step` behind the same wire types. | It checks the page against the real event semantics (`speech_done`, `listen`, `readback`) instead of against hand-written fixtures that can drift. |
| D11 | `tryRenderSay` returns `null` for an unknown key. `renderSay` wraps it and returns `''`. | The page must skip unknown lines (US-07.8). The Worker wants a string. |

## 3. File layout

```
index.html                         call page entry (links /src/call/main.ts, no inline code)
privacy.html                       static privacy text, no script

src/call/
  main.ts                          composition root: probe, ports, controller, DOM wiring
  constants.ts                     the constants table of requirements.md, plus VOICE_STYLE, MIME_PREFERENCE
  tsconfig.json                    lib ES2020 + DOM, strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes

  model/                           PURE. No DOM, no fetch, no timers, no clock.
    types.ts                       Model, Stage, Live, Input, Cmd, ShownLine, EndScreen, Failure
    initial.ts                     initialModel(boot)
    reduce.ts                      reduce(model, input) -> { model, cmds }
    pump.ts                        executes a response's actions in order (section 5.4)
    derive.ts                      derivePhase, waitingForCaller
    timers.ts                      timersFor(model) -> TimerPlan
    view-model.ts                  toViewModel(model) -> ViewModel
    support.ts                     checkSupport(probe) -> Support

  protocol/                        PURE
    wire.ts                        decodeResponse, header and body builders, Retry-After parsing
    net-plan.ts                    decide(kind, attempts, raw) -> retry | ok | fail

  input/                           PURE
    keypad.ts                      pressKey, keyFromKeyboard, canSubmit
    hold.ts                        gesture reducer for the talk button

  speech/                          PURE
    voices.ts                      pickVoice, speechLang, planUtterance
    line.ts                        typedPrefix, lineTimings, LineRun reducer
    clip.ts                        ClipRun reducer, silentWav

  audio/
    mime.ts                        pickMime (PURE)
    tape-sound.ts                  TapeSound port and Web Audio implementation (section 8)
    capture.ts                     Capture: MediaRecorder, mic stream, track gating (shell)

  io/                              SHELL: browser adapters, no rules
    ports.ts                       Ports interfaces
    api.ts                         fetch adapter with the retry loop
    speech-port.ts                 speechSynthesis adapter
    clip-port.ts                   greeting clip fetch and audio element
    device-id.ts                   optional device id (off by default)
    clock.ts                       now, timers
    probe.ts                       reads window, navigator, MediaRecorder for checkSupport

  ui/                              SHELL
    controller.ts                  dispatch loop, command runner
    dom.ts                         applies a ViewModel to the document with textContent only
    animator.ts                    typing animation driver
    events.ts                      pointer, key, click wiring into Inputs
    announce.ts                    the two polite live regions
  styles/                          tokens.css, base.css, machine.css, controls.css, motion.css
  fonts/                           Michroma, Instrument Sans, Special Elite as WOFF2

src/shared/
  api.ts                           wire types (owned by worker-api), imported by the page
  pages.ts                         PAGES, PageId, PageConfig, pageFromSearch
  i18n/                            keys.ts, en.ts, ru.ts, tg.ts, index.ts (t, tryRenderSay, renderSay)
  retention.ts                     RETENTION_DAYS (owned by worker-api)

test/call/                         mirrors src/call, plus helpers/ (section 11)
```

The `deck` may reuse `audio/tape-sound.ts`. If it does, the deck spec moves it to a shared folder without changing the port interface.

## 4. Shared pieces the page owns

### 4.1 Page config (`src/shared/pages.ts`)

One object, no `if (page === 'page100')` anywhere else (US-04.2). The Worker imports the same file.

```ts
export interface PageConfig {
  readonly tapeLabelKey: I18nKey;
  readonly titleKey: I18nKey;
  readonly subKey: I18nKey;
  readonly greetingKey: I18nKey;       // text used when a speak action is template 'greeting'
  readonly endedSubKey: I18nKey;
  readonly greetingClip: boolean;      // the Tajik clip may replace the greeting on this page
}
export const PAGES = {
  default: { tapeLabelKey: 'page_default_tape', titleKey: 'page_default_title', subKey: 'page_default_sub',
             greetingKey: 'greeting', endedSubKey: 'page_default_ended_sub', greetingClip: true },
  page100: { tapeLabelKey: 'page_page100_tape', titleKey: 'page_page100_title', subKey: 'page_page100_sub',
             greetingKey: 'page_page100_greeting', endedSubKey: 'page_page100_ended_sub', greetingClip: false },
} as const satisfies Record<string, PageConfig>;
export type PageId = keyof typeof PAGES;                       // 'default' | 'page100', as core PromptPage.from
export function pageFromSearch(search: string): PageId;       // unknown or missing -> 'default'
```

`pageFromSearch` reads `from` through `URLSearchParams` and accepts only an own key of `PAGES` (`Object.hasOwn` is ES2022, so it uses `Object.prototype.hasOwnProperty.call`). `__proto__`, `constructor` and similar strings give `default`.

`greetingClip: false` for `page100` follows US-10.3 (the clip is the default page's greeting). The requirements' `call_title` and `call_sub` keys are the `page_default_title` and `page_default_sub` keys (R-10).

### 4.2 The i18n table (`src/shared/i18n/`)

```ts
// keys.ts
export const STALL_COUNT = 12;                                 // read by the core's stall check and by tests
type StallIdx = 0|1|2|3|4|5|6|7|8|9|10|11;
export type StallKey = `stall_${StallIdx}`;
export type TemplateI18nKey = TemplateKey | StallKey;
export type PageKey = `page_${PageId}_${'tape'|'title'|'sub'|'greeting'|'ended_sub'}`;
export type UiKey = 'notice_machine' | 'notice' | 'notice_number' | 'tajik_note' | 'no_voice' | 'cant_record'
  | 'mic_blocked' | 'btn_call' | /* ...every key of US-23.4... */ 'status_ended';
export type I18nKey = TemplateI18nKey | PageKey | UiKey;      // greeting, notice already in TemplateKey/UiKey
export type Table = Readonly<Record<I18nKey, string>>;

// en.ts, ru.ts, tg.ts each: export const EN: Table = { ... }   // a missing key is a compile error

// index.ts
export const I18N: Readonly<Record<Lang, Table>>;
export function t(lang: Lang, key: I18nKey): string;
export function tryRenderSay(say: SpeakSpec, lang: Lang, page: PageId): string | null;
export function renderSay(say: SpeakSpec, lang: Lang, page: PageId): string;   // tryRenderSay ?? ''
```

`tryRenderSay` rules:

- `template`: if `key === 'greeting'`, use `PAGES[page].greetingKey`. Otherwise use the key. A key not in the table gives `null` (a newer Worker than page).
- `stall`: key `stall_${index}`. An index outside `0..STALL_COUNT-1` gives `null`.
- `generated` and `personal`: the text itself, passed through `stripControl` and `bound` (300 chars). The Worker already shaped it. The page never trusts it as markup, and `dom.ts` writes it with `textContent` only.
- The language used is `say.lang`, not the page's picked language, so a language switch mid-call (US-03.4) is honoured.

`Record<I18nKey, string>` makes a key missing from one language a type error. A test (section 11) adds the checks the compiler cannot: non-empty values, matching `{placeholders}`, no `TODO` outside comments, no Latin letters in Tajik values except `{digits}`, stall lines pass `filterHauntOutput` and `shapeTurn(_, 20)` unchanged, and `RETENTION_DAYS` appears in each privacy text.

### 4.3 Wire types

The page imports `CallResponse`, `ClientAction`, `StartRequest`, `StartResponse`, `EndKind`, `ErrorCode` from `src/shared/api.ts` (owned by `worker-api`), and `SpeakSpec` and `Lang` from `src/core`. It adds one local type:

```ts
export type CallerEvent =
  | { readonly tag: 'speech_done' } | { readonly tag: 'confirm_yes' } | { readonly tag: 'confirm_no' }
  | { readonly tag: 'digits_typed'; readonly digits: string } | { readonly tag: 'refused_number' }
  | { readonly tag: 'haunt_tick' } | { readonly tag: 'hangup' };
```

This is the subset the page ever sends. `silence` and `keypad_opened` are allowed by the Worker and unused (the Worker feeds `silence` itself when a transcript is empty, `worker-api` US-11.6).

## 5. The pure model

### 5.1 Types (`model/types.ts`)

```ts
export type Support =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'insecure' | 'no_mic_api' | 'no_recorder' | 'no_mime' };

export interface ShownLine {
  readonly id: number;                 // increases by 1 per line, per page load
  readonly text: string;               // final text, already rendered
  readonly lang: Lang;                 // say.lang, drives the lang attribute and the voice
  readonly style: 'normal' | 'possessed';
  readonly clip: boolean;              // Tajik greeting clip path (US-10.3)
}

export type EndScreen =
  | { readonly kind: 'done' } | { readonly kind: 'hung_up' } | { readonly kind: 'not_taking_calls' }
  | { readonly kind: 'out_of_tape' } | { readonly kind: 'unavailable' } | { readonly kind: 'line_dropped' }
  | { readonly kind: 'rate_limited'; readonly waitMin: number | null };

export type Failure =                  // what net-plan decided after its retries (section 6.2)
  | { readonly tag: 'end'; readonly screen: EndScreen }
  | { readonly tag: 'recoverable'; readonly hint: 'hold_hint' | 'send_failed' };

export type RequestKind = 'start' | 'turn' | 'event' | 'tick';
export interface InFlight { readonly kind: RequestKind; readonly event: CallerEvent | null }

export interface Live {
  readonly wire: { readonly token: string; readonly seq: number };
  readonly inFlight: InFlight | null;
  readonly queue: readonly ClientAction[];          // actions not yet executed
  readonly respEnded: EndKind | null;               // the server ended the call, finish when the queue drains
  readonly speechDoneDue: boolean;                  // send speech_done when the queue drains
  readonly responseHadListen: boolean;
  readonly digitsResponse: boolean;                 // the response being executed answers digits_typed
  readonly line: ShownLine | null;                  // the current or last machine line
  readonly lineActive: boolean;
  readonly talk: 'off' | 'arming' | 'ready' | 'held' | 'stopping';
  readonly turnQueued: number | null;               // audioMs waiting for the in-flight request to finish
  readonly readback: { readonly display: string; readonly spoken: string } | null;
  readonly lastReadback: string | null;             // display of the last number read back, memory only
  readonly confirmedDisplay: string | null;         // set when the closing line follows a read-back
  readonly typeNumberVisible: boolean;
  readonly keypad: { readonly open: boolean; readonly value: string; readonly invalid: boolean };
  readonly hint: 'hold_hint' | 'send_failed' | 'number_noted' | null;
  readonly hauntWait: boolean;                      // the last executed speak had style 'possessed'
  readonly activity: number;                        // bumps on interaction, re-arms the idle timer
}

export type Stage =
  | { readonly tag: 'intro'; readonly support: Support; readonly micBlocked: boolean }
  | { readonly tag: 'connecting'; readonly step: 'mic' | 'start' }
  | { readonly tag: 'live'; readonly live: Live }
  | { readonly tag: 'ended'; readonly end: EndScreen; readonly line: ShownLine | null;
      readonly number: string | null; readonly tail: HangupTail | null };

export interface HangupTail { readonly token: string; readonly seq: number; readonly state: 'queued' | 'sent' }

export interface Model {
  readonly pickedLang: Lang;
  readonly chromeLang: Lang;                        // pickedLang, then the lang of the latest machine line
  readonly page: PageId;
  readonly reducedMotion: boolean;
  readonly stage: Stage;
  readonly nextLineId: number;
}
```

Everything is plain data. The token and `seq` live in `Live.wire` in memory only (US-01.7).

### 5.2 Inputs and commands

```ts
export type Input =
  | { tag: 'lang_picked'; lang: Lang }
  | { tag: 'call_tapped' }
  | { tag: 'mic_result'; result: 'granted' | 'denied' | 'unavailable' }
  | { tag: 'response'; req: RequestKind; event: CallerEvent | null; response: CallResponse }   // start also carries callToken, see below
  | { tag: 'request_failed'; req: RequestKind; failure: Failure }
  | { tag: 'line_finished'; id: number }            // typing and speech done, plus LINE_PAUSE_MS
  | { tag: 'beep_done' }
  | { tag: 'press' } | { tag: 'release'; heldMs: number }
  | { tag: 'recording_ready'; audioMs: number } | { tag: 'recording_failed' } | { tag: 'recording_cancelled' }
  | { tag: 'confirm'; answer: 'yes' | 'no' }
  | { tag: 'keypad_open' } | { tag: 'keypad_key'; key: PadKey } | { tag: 'keypad_back' }
  | { tag: 'keypad_submit' } | { tag: 'no_number' }
  | { tag: 'hangup_tapped' }
  | { tag: 'tick' } | { tag: 'idle_timeout' } | { tag: 'interaction' } | { tag: 'hint_timeout' }
  | { tag: 'pagehide' } | { tag: 'reduced_motion'; value: boolean };
```

`start` responses arrive as `{ tag: 'response', req: 'start', ... }` with `StartResponse` (`callToken`, `page`). The type is `CallResponse & { callToken?: string }` on the input, and `reduce` reads `callToken` only for `req: 'start'`.

```ts
export type Cmd =
  | { tag: 'sound'; name: 'clunk' | 'beep' }
  | { tag: 'unlock_speech' } | { tag: 'unlock_clip_audio' } | { tag: 'request_mic' } | { tag: 'release_mic' }
  | { tag: 'api_start'; lang: Lang; page: PageId }
  | { tag: 'api_event'; kind: 'event' | 'tick'; token: string; seq: number; event: CallerEvent }
  | { tag: 'api_turn'; token: string; seq: number; audioMs: number }
  | { tag: 'beacon_hangup'; token: string; seq: number }
  | { tag: 'show_line'; line: ShownLine }
  | { tag: 'cancel_line' }                           // stop typing, speech, clip, hiss
  | { tag: 'start_recording' } | { tag: 'stop_recording'; audioMs: number } | { tag: 'discard_recording' }
  | { tag: 'focus_screen' };
```

Every command is plain data. The `api_*` commands carry the token and `seq` they must use, so "the `seq` sent equals the `seq` of the last applied response" is checked on the reducer's output, not on the network adapter.

### 5.3 Transition rules

Rows are evaluated in order. "Ignore" means the same model and no commands. An input the table does not list for a stage is ignored. `reduce` is total.

**Intro and start**

| Stage | Input | Guard | Result |
|---|---|---|---|
| intro | `lang_picked` | any | `pickedLang = chromeLang = lang`. No commands. |
| intro | `call_tapped` | `support.ok` and not `connecting` | `connecting(mic)`. Commands in this order: `sound clunk`, `unlock_speech`, `unlock_clip_audio`, `request_mic`. The order is fixed because all four run inside the tap handler (US-05.3). |
| intro | `call_tapped` | `!support.ok` | Ignore (the button is disabled, US-05.2). |
| connecting(mic) | `mic_result granted` | | `connecting(start)`. Command: `api_start { lang: pickedLang, page }`. |
| connecting(mic) | `mic_result denied` or `unavailable` | | `intro` with `micBlocked = true`. Command: `release_mic`. |
| connecting(start) | `response` (start) with `ended = false` | | `live` with the token, `seq`, queue = actions, then `pump`. |
| connecting(start) | `response` (start) with `ended = true` | | Command `release_mic` first, then the same path as above. The queue still plays, so an ignored caller hears and sees the same code path (US-05.8, US-05.9). |
| connecting(start) | `request_failed` | `end` | `ended(screen)`. Command: `release_mic`. |
| connecting | `hangup_tapped` | | Not offered (the button appears with the first line). Ignore. |

**Live: callers' controls** (all of these are ignored when the stage is not `live`)

| Input | Guard | Result |
|---|---|---|
| `press` | `talk = ready`, `!keypad.open`, `!lineActive` | `talk = held`, `hint = null`. Command: `start_recording`. |
| `press` | otherwise | Ignore. |
| `release { heldMs }` | `talk = held`, `heldMs < MIN_HOLD_MS` | `talk = ready`, `hint = hold_hint`. Command: `discard_recording`. No request (US-12.10). |
| `release { heldMs }` | `talk = held`, otherwise | `talk = stopping`. Command: `stop_recording { audioMs: clamp(round(heldMs + RELEASE_TAIL_MS), 0, MAX_HOLD_MS + RELEASE_TAIL_MS) }`. The shell plays the clunk and waits `RELEASE_TAIL_MS` before it stops the recorder. |
| `recording_ready { audioMs }` | `talk = stopping`, `inFlight = null` | `talk = off`, `inFlight = turn`. Command: `api_turn { token, seq, audioMs }`. |
| `recording_ready { audioMs }` | `talk = stopping`, `inFlight` is a tick | `talk = off`, `turnQueued = audioMs`. No command yet (D5). |
| `recording_failed` | `talk` is `held` or `stopping` | `talk = ready`, `hint = send_failed`. |
| `recording_cancelled` | `talk` is `held` or `stopping` | `talk = ready`. Command: `discard_recording`. Used for `pagehide` and `visibilitychange` while recording (US-12.12). |
| `confirm { yes or no }` | `readback != null`, `inFlight = null`, `!lineActive` | `inFlight = event`. Commands: `sound clunk`, `api_event { event: confirm_yes or confirm_no }`. |
| `keypad_open` | `typeNumberVisible`, `!keypad.open` | `keypad.open = true`, `value = ''`, `invalid = false`. Command: `sound clunk`. If `talk` is `held`, first `recording_cancelled` semantics apply (`discard_recording`, `talk = ready`). |
| `keypad_key { key }` | `keypad.open` | `value = pressKey(value, key)`, `invalid = false`. Command: `sound clunk`. |
| `keypad_back` | `keypad.open` | `keypad = { open: false, value: '', invalid: false }`. |
| `keypad_submit` | `keypad.open`, `canSubmit(value)`, `inFlight = null`, `!lineActive` | `inFlight = event(digits_typed)`. Command: `api_event { event: { tag: 'digits_typed', digits: value } }`. The value is sent exactly as typed (US-15.5). |
| `no_number` | `keypad.open`, `inFlight = null`, `!lineActive` | `inFlight = event(refused_number)`. Command: `api_event { event: refused_number }`. |
| `hangup_tapped` | stage is `live` | Section 5.5. |
| `interaction` | | `activity += 1`. |
| `hint_timeout` | `hint != null` | `hint = null`. |

While `inFlight` is a tick, `confirm`, `keypad_submit` and `no_number` still wait for it. A tick is at most one short request, and the controls are re-enabled when its response is applied.

**Live: server results**

| Input | Result |
|---|---|
| `response` | `applyResponse` (section 5.4). |
| `request_failed` with `recoverable` | `inFlight = null`, `talk = ready` (no beep), `hint = failure.hint`. The audio is already discarded by the shell. If `turnQueued` was set, clear it. |
| `request_failed` with `end` | Stage `ended(screen)`. Commands: `cancel_line`, `release_mic`. |
| `line_finished { id }` | If `id === line.id` and `lineActive`: `lineActive = false`, then `pump`. Else ignore (a late callback of an old line, US-09.4). |
| `beep_done` | If `talk = arming`: `talk = ready`. |
| `tick` | Guard: `hauntWait`, `waitingForCaller(live)`, `inFlight = null`. Then `inFlight = tick`. Command: `api_event { kind: 'tick', event: haunt_tick }`. Else ignore. A tick that fires while the caller records or while a request is in flight does nothing. |
| `idle_timeout` | Guard: `waitingForCaller(live)`, `!hauntWait`, `inFlight = null`. Then section 5.5 with screen `hung_up`. |
| `pagehide` | If stage is `live`: command `beacon_hangup { token, seq }`, then `release_mic` and `cancel_line`, stage `ended(hung_up)`. If stage is `connecting`, command `release_mic`. |

**Other**

| Input | Result |
|---|---|
| `reduced_motion { value }` | `reducedMotion = value`. |
| `call_tapped` in `ended` with a Call button | Stage `intro` (same language and page), `micBlocked = false`. This is "Call again". Only for end screens that show the button (section 5.6). |

### 5.4 Executing a response (`pump.ts`)

`applyResponse(live, response, req, event)`:

1. `inFlight = null`, `wire.seq = response.seq`, `queue = response.actions`, `respEnded = response.ended ? response.endKind : null`.
2. `speechDoneDue = !response.ended && last(response.actions)?.tag` is `speak` or `readback`. The test uses the raw list, before unknown lines are skipped, because the core is waiting either way (R-2).
3. `responseHadListen = response.actions.some(a => a.tag === 'listen')`. `digitsResponse = event?.tag === 'digits_typed'`.
4. `talk = off`. If `req` was a `confirm` event, the read-back view stays until step 5 decides.
5. `pump`.

`pump(live)` loops while `!lineActive`. It takes the head of `queue`:

| Action | Effect on the model | Commands | Continues? |
|---|---|---|---|
| `speak` | `text = tryRenderSay(say, say.lang, page)`. If `null`, skip. Otherwise: `line = { id, text, lang: say.lang, style, clip }`, `lineActive = true`, `chromeLang = say.lang`, `hauntWait = style === 'possessed'`, `hint = null`. If `say` is the template `closing` and `lastReadback != null`, `confirmedDisplay = lastReadback`. If it is `readback_retry`, `lastReadback = null`, `confirmedDisplay = null`. | `show_line { line }` | No. Wait for `line_finished`. |
| `listen` | `talk = arming` | `sound beep` | Yes. The shell dispatches `beep_done` after `BEEP_MS` plus a small margin, or at once when sound is unavailable. |
| `show_keypad` | `typeNumberVisible = true`. If `!responseHadListen`, `keypad.open = true`, `invalid = false`. | none | Yes. |
| `readback` | `readback = { display, spoken }`, `lastReadback = display`, `keypad` closed with value cleared, `line = { text: renderReadbackSentence(t(lang, 'readback'), rb), lang: action.lang, style: normal, clip: false }`, `lineActive = true`. | `show_line` | No. |
| unknown `tag` | skip | none | Yes. |

`clip` is true for exactly this case: the action is `speak` of `template greeting`, `say.lang === 'tg'`, and `PAGES[page].greetingClip`. Nothing else triggers the clip path (US-10.3).

When the queue is empty and `!lineActive` the model **drains** (`drain`):

1. If `respEnded != null`: `finishCall(respEnded)`. Commands: `release_mic`. The call ends after the last line, because `lineActive` was false (US-07.7).
2. Else if `speechDoneDue`: `speechDoneDue = false`, `inFlight = event(speech_done)`. Command: `api_event { event: speech_done }`.
3. Else if `digitsResponse` and the response held no `readback` and no `show_keypad`: close the keypad, `hint = number_noted`, schedule `hint_timeout` (the shell arms it on seeing the hint in the view-model, `LINE_PAUSE_MS`). The core stored the number for later (call-core design 5.5).
4. Else if `digitsResponse` and the response held `show_keypad` and no `readback`: `keypad.open = true`, `invalid = true` (US-15.6, "number_invalid").
5. Else if `turnQueued != null`: `inFlight = turn`, `talk = off`. Command: `api_turn { token, seq: wire.seq, audioMs: turnQueued }`. `turnQueued = null`.
6. If the response held no `readback`, `readback = null`.

Steps 3 and 4 run once per response, guarded by `digitsResponse`, which `drain` clears.

`finishCall(endKind)` maps to an `EndScreen`: `done` to `done`, `not_taking_calls`, `out_of_tape`, `rate_limited` to the same-named screens (`waitMin` from `response.retryAfterSec`, null for `done`). It keeps `line = live.line` (so the closing line or the `not_taking_calls` line stays large on screen) and `number = confirmedDisplay`. The end screens in section 5.6 say what each shows.

### 5.5 Hang up

`hangupFlow(live, screen)` is used by the Hang up button (`hung_up`) and by `idle_timeout`:

- Commands in order: `sound clunk`, `cancel_line`, `discard_recording`, `release_mic`.
- If `inFlight = null`: add `api_event { kind: 'event', event: hangup }` with the current `seq` and set `tail = { state: 'sent' }`.
- If a request is in flight: set `tail = { state: 'queued' }`. When that response arrives (stage is already `ended`), `reduce` emits `api_event hangup` with the response's `seq` and sets `tail.state = 'sent'`. The response's own actions are dropped.
- The stage becomes `ended({ kind: 'hung_up' })` at once. A failed `hangup` request never changes the screen (US-16.5). The adapter retries it once after `NET_RETRY_DELAY_MS` on a network failure or 409 `busy`, then gives up. The Worker's abandon sweep covers the rest (`worker-api` US-18).

### 5.6 What each end screen shows

| `EndScreen` | Text | Buttons |
|---|---|---|
| `done` | the last machine line (large), `endedSubKey` of the page, `ended_number` with `number` if set | Call again |
| `hung_up` | `hung_up` | Call again |
| `not_taking_calls` | the line from the action, or `t(lang, 'not_taking_calls')` if the response had none. Nothing else. | none |
| `out_of_tape` | the line from the action, or `out_of_tape` | none |
| `rate_limited` | `too_many_calls` plus the wait in minutes when `waitMin` is set and at most 60 | none |
| `unavailable` | `unavailable` | Call |
| `line_dropped` | `line_dropped` | Call |

All of them keep the tape label, the notices and the privacy link in the footer, show no status code or server message, and use the same view code as a normal screen (US-17.6, US-17.7). The Call button on `unavailable` and `line_dropped` is the intro screen's `call_tapped` again, which re-runs the tap sequence and a fresh `start`.

### 5.7 Derived values (`derive.ts`)

```ts
export type Phase = 'intro' | 'connecting' | 'speaking' | 'your_turn' | 'recording' | 'thinking' | 'ended';

export function derivePhase(m: Model): Phase;
// intro -> 'intro'; connecting -> 'connecting'; ended -> 'ended'
// live: lineActive -> 'speaking'; talk 'held' -> 'recording';
//       inFlight (not a tick) or talk 'stopping' -> 'thinking';
//       otherwise 'your_turn' (talk is ready or arming, or the caller is using the keypad).

export function waitingForCaller(live: Live): boolean;
// !lineActive && talk !== 'held' && talk !== 'stopping' && inFlight is null or a tick
//   && queue is empty && respEnded is null && !speechDoneDue
```

### 5.8 Timers (`timers.ts`)

The reducer never sets a timer. The shell compares successive plans and arms or clears what changed.

```ts
export interface TimerPlan {
  readonly tickMs: number | null;       // HAUNT_TICK_MS while hauntWait && waitingForCaller
  readonly idleMs: number | null;       // IDLE_HANGUP_MS while waitingForCaller && !hauntWait
  readonly epoch: number;               // live.activity, so an interaction restarts the idle timer
}
export function timersFor(m: Model): TimerPlan;   // all null outside the live stage
```

The shell derives two more one-shot timers from the model and view-model: the beep timer (armed when a `sound beep` command runs, dispatches `beep_done`) and the hint timer (armed when `hint = number_noted` appears).

### 5.9 View-model (`view-model.ts`)

`toViewModel(model) => ViewModel` is a pure function. `dom.ts` applies it and holds no logic. Strings come from `t(chromeLang, key)` or from `Model` text already rendered.

```ts
export interface ViewModel {
  readonly lang: Lang;                              // <html lang>, document.title
  readonly pageLabel: string;                       // tape label
  readonly reels: 'on' | 'off';
  readonly led: 'off' | 'blink' | 'dim' | 'rec';    // reduced motion turns blink into dim
  readonly status: string | null;                   // status_* text, the second live region
  readonly screen: ScreenVM;
  readonly controls: ControlsVM;
  readonly notices: { readonly machine: string; readonly recording: string; readonly number: string; readonly privacyLink: string } | null;
  readonly tajikNote: string | null;                // tajik_note on the intro screen and, small, in a Tajik call
  readonly noVoice: string | null;                  // set by the shell flag, see below
  readonly announce: { readonly lineId: number; readonly text: string } | null;
  readonly focus: 'screen' | null;                  // set on a stage change
}
export type ScreenVM =
  | { kind: 'intro'; title: string; sub: string; problem: string | null }
  | { kind: 'line'; id: number; text: string; lang: Lang; typed: 'animate' | 'full'; clipPlaying: boolean }
  | { kind: 'readback'; id: number; sentence: string; display: string; spoken: string; lang: Lang }
  | { kind: 'keypad'; display: string; placeholder: boolean; invalidMsg: string | null }
  | { kind: 'end'; text: string; lang: Lang; sub: string | null; number: string | null };
export type ControlsVM =
  | { kind: 'intro'; langs: readonly { lang: Lang; label: 'EN' | 'RU' | 'TJ'; name: string; pressed: boolean }[]; callEnabled: boolean }
  | { kind: 'call'; talk: 'hidden' | 'disabled' | 'ready' | 'held'; talkLabel: string; typeNumber: boolean;
      yesNo: 'hidden' | 'disabled' | 'enabled'; hangup: boolean; hint: string | null }
  | { kind: 'keypad'; canSubmit: boolean; submitEnabled: boolean; noNumberEnabled: boolean }
  | { kind: 'end'; callAgain: boolean; call: boolean };
```

Mapping from phase to the cassette (US-19.3, with D7):

| Phase | reels | led | status key |
|---|---|---|---|
| intro | off | off | none |
| connecting | on | blink | `status_connecting` |
| speaking | on | blink | `status_speaking` |
| your_turn | off | off | `status_your_turn` |
| recording | on | rec | `status_recording` |
| thinking | on | blink | `status_thinking` |
| ended | off | off | `status_ended` |

`typed: 'full'` when `reducedMotion` or the line is the end screen's kept line. `no_voice` is not model state: the speech adapter reports `NoVoice(lang)` once per call through a plain `setNoVoice(lang)` call on the DOM layer, which shows the small text. It does not change the model, so the reducer stays free of device facts.

`ViewModel` has no field derived from `style`. `toViewModel(m)` equals `toViewModel(m')` when `m'` is `m` with every `style` flipped. A property test checks it (US-18.3).

### 5.10 `checkSupport` (`support.ts`)

```ts
export interface Probe {
  readonly isSecureContext: boolean;
  readonly hasGetUserMedia: boolean;
  readonly hasMediaRecorder: boolean;
  readonly isTypeSupported: (mime: string) => boolean;
}
export function checkSupport(p: Probe): Support;   // first failing check wins, in the order of the Support reasons
```

`probe.ts` builds the `Probe` from `window` and `navigator`. `Support.ok = false` shows `cant_record` and disables Call (US-05.2). Web Speech recognition is not probed, because it is not used (US-02.8).

## 6. Talking to the Worker

### 6.1 Requests

All requests are same-origin `fetch` with `credentials: 'omit'`, `cache: 'no-store'` and `referrerPolicy: 'no-referrer'`. Caller routes set no cookie (`worker-api` US-03.6). The page sends no `Origin` of its own (the browser adds it), which the Worker accepts for same-origin calls.

| When | Request | Details |
|---|---|---|
| `api_start` | `POST /api/call/start` | `Content-Type: application/json`, body `{ lang, page, deviceId? }`. `deviceId` only when `DEVICE_ID_ENABLED` (US-06). Response `StartResponse`. |
| `api_turn` | `POST /api/call/turn` | Headers `X-Call-Token`, `X-Call-Seq`, `X-Audio-Ms`, `Content-Type` = `blob.type` (recorder's `mimeType` if the blob type is empty). Body: the `Blob`. A `Blob` body makes the browser send `Content-Length`, which the Worker requires (`worker-api` US-02.4). No streaming body. |
| `api_event` (kind `event` or `tick`) | `POST /api/call/event` | `application/json`, body `{ token, seq, event }`. For `hangup` also `keepalive: true`. |
| `beacon_hangup` | `navigator.sendBeacon('/api/call/event', blob)` | `blob` is `new Blob([JSON.stringify({ token, seq, event: { tag: 'hangup' } })], { type: 'application/json' })`. Same origin, so no preflight. |
| Tajik greeting | `GET /api/call/greeting-clip` | Read as a `Blob`. Rejected above `CLIP_MAX_BYTES` (300 000). |

Per-request client timeout: `REQUEST_TIMEOUT_MS` (45 000), an `AbortController` with a timer (no `AbortSignal.timeout`, Safari 15). A timeout is a network failure. The worst case after one timeout is a 409 `busy` on the retry while the Worker's lock is held (up to `TURN_LOCK_MS`). The busy retries cover it.

### 6.2 Outcomes and retries (`protocol/net-plan.ts`)

```ts
export type Raw =
  | { readonly tag: 'ok' }
  | { readonly tag: 'http'; readonly status: number; readonly code: ErrorCode | null; readonly retryAfterSec: number | null }
  | { readonly tag: 'network' }                       // fetch rejected, timeout, or body not decodable
export interface Attempts { readonly network: 0 | 1; readonly busy: 0 | 1 | 2 }
export type Decision =
  | { readonly tag: 'ok' } | { readonly tag: 'retry'; readonly afterMs: number; readonly attempts: Attempts }
  | { readonly tag: 'fail'; readonly failure: Failure };
export function decide(kind: RequestKind, attempts: Attempts, raw: Raw): Decision;
```

`api.ts` runs `decide` in a loop: send, `decide`, wait `afterMs`, send again. It dispatches `response` on `ok` and `request_failed` on `fail`. At most `1 + 1 + BUSY_RETRIES` requests per call of `api.send` (US-13.13). The table below is the whole policy.

| Raw | start | turn | event and tick |
|---|---|---|---|
| 200 with a valid body | ok | ok | ok |
| 200 with an undecodable body | fail `unavailable` | fail `recoverable send_failed` | fail `line_dropped` |
| network | fail `unavailable` (no retry, US-05.11) | retry once after `NET_RETRY_DELAY_MS`, then `recoverable send_failed` | retry once, then `line_dropped` |
| 409 `busy` | not expected, fail `unavailable` | retry up to `BUSY_RETRIES`, then `recoverable send_failed` | retry up to `BUSY_RETRIES`, then `line_dropped` (a `tick` fails silently instead, see below) |
| 409 `stale`, 401 | fail `unavailable` | fail `line_dropped` | fail `line_dropped` |
| 413 `audio_too_long` | n/a | `recoverable hold_hint` | n/a |
| 413 `payload_too_large`, 415 | fail `unavailable` | `recoverable send_failed` | fail `line_dropped` |
| 400 | fail `unavailable` | `recoverable send_failed` | fail `line_dropped` |
| 429 | fail `rate_limited` (`waitMin` from `Retry-After` if at most 3 600 s, else null) | same | same |
| 503 | fail `unavailable` | fail `unavailable` | fail `unavailable` |
| 500, other | fail `unavailable` | `recoverable send_failed` | fail `line_dropped` |

A `tick` is not worth ending a call for. On any non-429, non-503 failure of a tick, `api.ts` dispatches `response` with an empty synthetic response carrying the unchanged `seq` and `ended: false` (a no-op), and the next tick tries again. A 401 or `stale` on a tick still ends the call (`line_dropped`), since the call is gone.

`out_of_tape` arrives as HTTP 200 with `endKind: 'out_of_tape'`, so it goes through `ok` and the normal queue, and the machine's line is shown and spoken (`worker-api` US-07.10).

### 6.3 Response decoding (`protocol/wire.ts`)

```ts
export function decodeResponse(body: unknown): Result<CallResponse & { callToken?: string }, 'bad_shape'>;
export function parseRetryAfter(header: string | null): number | null;   // integer seconds, 0..86400, else null
```

`decodeResponse` is hand-written and total: it never throws. It requires `seq` (integer), `ended` (boolean), `actions` (array) and accepts `endKind` null or one of four strings. It keeps every action whose `tag` is not recognised as `{ tag: 'unknown' }`, so the pump skips it and the "last action" rule in 5.4 still sees the real order. It bounds the action count (`MAX_ACTIONS = 16`) and each text field (`generated` and `personal` at 300 chars). It returns the unknown `say.kind` as `{ kind: 'unknown' }`, which `tryRenderSay` maps to `null`.

## 7. Speech and voice (`speech/`)

### 7.1 Voice selection (`voices.ts`)

```ts
export interface VoiceInfo { readonly name: string; readonly lang: string; readonly localService: boolean; readonly isDefault: boolean }
export type VoiceChoice =
  | { readonly tag: 'voice'; readonly voice: VoiceInfo }
  | { readonly tag: 'engine_default' }       // the voice list was empty after the wait: let the engine pick, rely on the watchdog
  | { readonly tag: 'none' };                // the list is loaded and has nothing for this language
export function speechLang(lang: Lang): 'en-US' | 'ru-RU';     // tg -> 'ru-RU'
export function pickVoice(voices: readonly VoiceInfo[], lang: Lang): VoiceChoice;
export const VOICE_STYLE = { normal: { rate: 0.95, pitch: 1 }, possessed: { rate: 0.78, pitch: 0.35 } } as const;
export interface UtterancePlan { readonly text: string; readonly bcp47: 'en-US' | 'ru-RU'; readonly rate: number; readonly pitch: number; readonly voice: VoiceInfo | null }
export function planUtterance(line: ShownLine, choice: VoiceChoice): UtterancePlan | null;   // null for 'none'
```

`pickVoice` normalises `lang` first: `_` becomes `-` and the case is folded, because Android Chrome reports `ru_RU`. Order of preference for the target `L` (`en-US` or `ru-RU`) and its subtag `s`:

1. `lang === L` and `localService`
2. `lang === L`
3. subtag equals `s` and `localService`
4. subtag equals `s`
5. none: `none` if the list is non-empty, `engine_default` if it is empty

Among equals the voice flagged `isDefault` wins, then the first listed, so the result is stable. Text for `tg` is passed as written (Tajik Cyrillic) with `bcp47: 'ru-RU'`.

`planUtterance` is where US-18.3 is enforced for speech: `style` selects `VOICE_STYLE` and nothing else.

### 7.2 The speech adapter (`io/speech-port.ts`)

Methods: `getVoices()`, `whenVoices(timeoutMs)`, `speak(plan, { onEnd, onError })`, `cancel()`, `unlock()`.

- `whenVoices(VOICES_WAIT_MS)` resolves on a non-empty list or on `voiceschanged`, whichever comes first, or with the (possibly empty) list at the timeout. It runs once per call, after the tap, while the connecting screen is up.
- `speak` creates the utterance, sets `voice`, `lang`, `rate`, `pitch`, and **keeps a reference to it in a module variable until it ends**. Chrome and Safari can collect an utterance before `onend` fires, which makes the line "never end" without it.
- `speak` calls `cancel()` first only when `speechSynthesis.speaking || pending` is true (US-09.4).
- `unlock()` speaks one utterance with empty text and volume 0 inside the tap handler (US-05.3). iOS behaviour for an empty utterance is unverified, so the device checklist covers it. If it fails, the first real line is the fallback, and it is spoken after an `await`, which may stay silent on iOS. Every line is also on screen (US-08.5).
- `cancel()` is called on hang-up and call end (US-09.8).

### 7.3 One line, one finish (`line.ts`)

A "line" is the typed text, the speech and the pause. `LineRun` is a small reducer that guarantees exactly one `line_finished` per line, whatever the engine does (US-09.6).

```ts
export interface LineRun { readonly typed: boolean; readonly spoken: boolean; readonly finished: boolean; readonly speaks: boolean }
export type LineEvent = 'typed' | 'spoken' | 'speech_error' | 'watchdog' | 'cancel';
export function startLine(speaks: boolean): LineRun;                      // spoken = !speaks at the start
export function stepLine(r: LineRun, e: LineEvent): { run: LineRun; finishNow: boolean };
export function lineTimings(text: string, o: { reducedMotion: boolean; speaks: boolean }):
  { typingMs: number; watchdogMs: number; estimateMs: number };
export function typedPrefix(text: string, elapsedMs: number, msPerChar: number): string;
```

- `finishNow` is true once, when `typed && spoken`, or on `cancel`, or on `watchdog` or `speech_error` (which force `spoken = true`). After `finished`, every event returns `finishNow: false`.
- `typingMs = reducedMotion ? 0 : chars * TYPE_MS_PER_CHAR`. `watchdogMs = SPEECH_WATCHDOG_BASE_MS + chars * SPEECH_WATCHDOG_PER_CHAR_MS`. `estimateMs = chars * TYPE_MS_PER_CHAR` is the pace when there is no voice or no sound (US-09.5), so the line still lasts as long as it would take to read.
- `typedPrefix` counts code points (`Array.from(text)`), not UTF-16 units, so an emoji or a surrogate pair is never split. It is monotonic in `elapsedMs`, never longer than the text, and equals the whole text for `elapsedMs >= chars * msPerChar`. The animator uses elapsed wall time, not a counted interval, so a throttled background tab does not drift.
- The shell adds `LINE_PAUSE_MS` after `finishNow` and then dispatches `line_finished { id }`.

### 7.4 The Tajik greeting clip (`clip.ts`, `io/clip-port.ts`)

`show_line` with `line.clip = true` is run by `ClipRun`, a reducer in the same style:

```ts
export type ClipState = 'fetching' | 'starting' | 'playing' | 'text_fallback' | 'done';
export type ClipEvent =
  | { tag: 'fetched'; status: 'ok' | 'missing' | 'failed'; canPlay: boolean }
  | { tag: 'play_started' } | { tag: 'play_failed' } | { tag: 'start_timeout' }
  | { tag: 'ended' } | { tag: 'error_while_playing' };
export function stepClip(s: ClipState, e: ClipEvent): { state: ClipState; action: 'none' | 'play' | 'show_text_line' | 'finish' };
```

| State | Event | Next | Action |
|---|---|---|---|
| fetching | `fetched ok`, `canPlay` | starting | `play` (start the 3 s `start_timeout`) |
| fetching | `fetched ok`, `!canPlay` (the browser cannot play the clip's MIME type) | text_fallback | `show_text_line` |
| fetching | `fetched missing` or `failed` | text_fallback | `show_text_line` |
| starting | `play_started` | playing | `none` (the screen shows `greeting_clip_playing`) |
| starting | `play_failed` or `start_timeout` | text_fallback | `show_text_line` |
| playing | `ended` or `error_while_playing` | done | `finish` |
| text_fallback | any | text_fallback | `none` (the ordinary line run takes over) |

A failure before sound starts falls back to the typed text and the Russian voice. Playback that has started and then errors counts as finished. This is stricter than US-10.3.4, which says "errors ... continue as the finished line": a clip that never produced sound would leave the caller with silence and no words (R-6).

`canPlay` is `audio.canPlayType(response.headers.get('Content-Type') ?? '') !== ''`. The owner may record in Chrome (`webm`) while the caller is on iOS Safari 15, which cannot play it. The text fallback then runs, so the caller still gets the greeting (C-14).

The clip is held as a `Blob` and an object URL for the length of playback only. The URL is revoked on `ended`, `error` and `text_fallback`. It is never stored or logged (US-10.5). `unlock_clip_audio` plays `silentWav()` (a pure function that builds a valid 44-byte-header PCM WAV, 8 kHz, 100 samples of silence) from a `blob:` URL on the same `HTMLAudioElement` the clip later uses, then revokes it (D9).

## 8. Audio

### 8.1 Tape sounds (`audio/tape-sound.ts`)

A typed port of `docs/design/tape-sound.js` without `say` (speech moved to section 7).

```ts
export interface TapeSound {
  unlock(): void;                       // create and resume the AudioContext. Call only inside a user gesture.
  clunk(): void;
  beep(): number;                       // returns BEEP_MS so the caller can time beep_done, 0 when silent
  startHiss(possessed: boolean): void;
  stopHiss(): void;
  dispose(): void;
}
export interface SoundEnv { readonly AudioContextCtor: (new () => AudioContext) | null; readonly random: () => number }
export function createTapeSound(env: SoundEnv): TapeSound;
```

- Before `unlock()`, and when `AudioContextCtor` is null, every method is a no-op and `beep()` returns 0. The controller then dispatches `beep_done` at once.
- `unlock()` creates the context, a master gain at 0.7, and one 2 s noise buffer that every `clunk` and `startHiss` reuses (the reference rebuilds one per call). It calls `ctx.resume()` and ignores the promise.
- All public methods wrap their body in `try/catch` and ignore errors, check `ctx.state !== 'closed'`, and are idempotent: `stopHiss` without `startHiss`, two `startHiss` in a row (the second stops the first), and any call after `dispose()` do nothing harmful (US-11.7).
- Values stay as in the reference: hiss gain 0.035, possessed 0.08, beep 0.18 for 500 ms with 10 ms attack, drone sawtooth 55 Hz with a 0.7 Hz wobble of depth 9. `Math.random` is replaced by the injected `random`, so a test can pass a counter.
- iOS can put a context into `interrupted` or `suspended` after a call or a lock. The controller calls `sound.unlock()` again on `visibilitychange` to visible during a call. It is idempotent: it resumes an existing context.
- Sound is not tied to `prefers-reduced-motion` (US-11.9).

The controller starts the hiss when a `show_line` starts (`startHiss(line.style === 'possessed')`) and stops it when the line finishes or is cancelled. It plays `clunk` for the commands `sound clunk`, `beep` for `sound beep`.

### 8.2 MIME and capture (`audio/mime.ts`, `audio/capture.ts`)

```ts
export const MIME_PREFERENCE = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'] as const;
export function pickMime(isSupported: (t: string) => boolean): string | null;   // first supported, else null
```

```ts
export interface Capture {
  acquire(): Promise<'granted' | 'denied' | 'unavailable'>;   // getUserMedia, then every track disabled
  begin(): boolean;                                           // enable tracks, start the recorder
  end(): Promise<{ ok: true; blob: Blob } | { ok: false }>;   // waits RELEASE_TAIL_MS, stops, builds the Blob, disables tracks
  discard(): void;                                            // stop without a result, drop the chunks
  release(): void;                                            // stop every track once, drop the stream. Idempotent.
}
export function createCapture(env: CaptureEnv): Capture;
```

- `acquire` maps `NotAllowedError` and `SecurityError` to `denied`, `NotFoundError`, `NotReadableError` and anything else to `unavailable`. Both give `micBlocked` and no call row exists yet (US-05.4).
- The stream is acquired once per call and kept (`MIC_STRATEGY = 'hold'`). Between turns every audio track has `enabled = false`, so the microphone is muted (US-12.3). `begin` sets `enabled = true` and starts a **new** `MediaRecorder` on the same stream for each hold. A recorder is never reused, which avoids Safari bugs with `start` after `stop`.
- Chunks are kept in an array in memory. `end` assembles `new Blob(chunks, { type: recorder.mimeType || mime })`, then drops the chunks. An empty or zero-byte blob gives `{ ok: false }`, which the controller turns into `recording_failed`.
- Audio exists in memory from `begin` until the upload ends. The controller calls `discard` or drops the blob reference on success, final failure and cancel. Nothing is written to storage or played back (US-13.4).
- `RELEASE_TAIL_MS` (150) keeps the last syllable that people cut off when they let go early.
- `release` is called from `release_mic`. It calls `track.stop()` for every track exactly once and clears the stream, so a second call does nothing. A property test with a fake stream checks all end paths (US-16.6).
- iOS gotcha (C-13): while a capture stream is open, iOS may route output to the quieter receiver or lower the speech volume. `MIC_STRATEGY` also has a `'per_turn'` value that acquires and stops the stream for each hold. It ships as `'hold'` and the device checklist decides. Changing it touches only `capture.ts`.

## 9. The hold gesture (`input/hold.ts`)

A pure reducer turns pointer, key and click events into three intents, so the logic is testable without a browser.

```ts
export type HoldState =
  | { readonly tag: 'idle'; readonly lastSequenceEndMs: number | null }
  | { readonly tag: 'pointer'; readonly pointerId: number; readonly startMs: number }
  | { readonly tag: 'key'; readonly startMs: number }
  | { readonly tag: 'toggled'; readonly startMs: number };
export type HoldEvent =
  | { tag: 'pointerdown'; id: number; nowMs: number } | { tag: 'pointerup'; id: number; nowMs: number }
  | { tag: 'pointercancel'; id: number } | { tag: 'keydown'; key: string; repeat: boolean; nowMs: number }
  | { tag: 'keyup'; key: string; nowMs: number } | { tag: 'click'; nowMs: number }
  | { tag: 'timeout'; nowMs: number }               // MAX_HOLD_MS reached
  | { tag: 'abort' };                               // blur, pagehide, hidden
export type HoldIntent = { tag: 'press' } | { tag: 'release'; heldMs: number } | { tag: 'cancel' };
export function stepHold(s: HoldState, e: HoldEvent): { state: HoldState; intents: readonly HoldIntent[] };
```

Rules:

- `pointerdown` starts a hold and the shell calls `setPointerCapture`. `pointerup` of the same id releases. `pointercancel` and `abort` give `cancel`. `pointerleave` is not used (US-12.6).
- `keydown` of Space or Enter with `repeat = false` starts, and the matching `keyup` releases. Repeats are ignored. The shell calls `preventDefault` on the key events so the browser does not also fire a click.
- A `click` that arrives within `CLICK_SUPPRESS_MS` (600) of the end of a pointer or key sequence is ignored. A click with no recent sequence (assistive technology activating the control) toggles: the first gives `press`, the next gives `release` (US-12.8). The label in the view-model says which.
- `timeout` gives `release { heldMs: MAX_HOLD_MS }` and returns to `idle`.
- `release.heldMs = nowMs - startMs`. The model decides what a short hold means (`MIN_HOLD_MS`).
- A new press while one is active is ignored (US-12.13).

`ui/events.ts` maps DOM events to `HoldEvent`, runs `stepHold`, and turns each intent into `dispatch({ tag: 'press' | 'release' | 'recording_cancelled' })`. It arms the `MAX_HOLD_MS` timer when it sees `press`. The model's `press` guard is authoritative: a press while `talk` is not `ready` changes nothing, and the shell then does not start a recorder because the model emits no `start_recording`. The hold state in `events.ts` is reset on every `press` the model ignores (the shell checks `model.talk` before arming the timer).

CSS and attributes for the button (US-12.9): `touch-action: none`, `-webkit-touch-callout: none`, `user-select: none`, and a `contextmenu` listener that calls `preventDefault`.

## 10. The keypad (`input/keypad.ts`)

```ts
export type PadKey = '0'|'1'|'2'|'3'|'4'|'5'|'6'|'7'|'8'|'9'|'+'|'back';
export function pressKey(value: string, key: PadKey): string;
export function keyFromKeyboard(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }): PadKey | null;
export function canSubmit(value: string): boolean;     // at least one digit
export function displayValue(value: string): { text: string; placeholder: boolean };   // '' shows '+' as placeholder
```

- `pressKey` keeps `value` matching `^\+?[0-9]{0,15}$`. A digit beyond `KEYPAD_MAX_DIGITS` is ignored. `+` is accepted only when `value === ''`. `back` removes the last character.
- `keyFromKeyboard` maps `0` to `9`, `+` and `Backspace`, ignores modifier combinations (so Ctrl+R still reloads), and ignores everything else. The listener is on `document` and active only while the keypad is open.
- The keys are `<button>` elements in a 3 × 4 grid, 52 px high at least. There is no `<input>`, so no soft keyboard and no iOS zoom (US-15.8).
- The value lives only in `Live.keypad.value`. It is cleared on back, on a sent submit, and when the call ends.
- The page does not validate the number beyond the pattern. The core's normaliser decides (US-15.5).

## 11. Shell: controller, ports and DOM

### 11.1 Ports (`io/ports.ts`)

```ts
export interface Ports {
  readonly api: { start(req: StartRequest): Promise<Outcome>; turn(a: TurnArgs): Promise<Outcome>; event(a: EventArgs): Promise<Outcome>; beacon(token: string, seq: number): void };
  readonly speech: SpeechPort;
  readonly sound: TapeSound;
  readonly capture: Capture;
  readonly clip: ClipPort;
  readonly clock: { now(): number; setTimeout(f: () => void, ms: number): number; clearTimeout(id: number): void };
  readonly dom: { apply(vm: ViewModel): void; setNoVoice(lang: Lang | null): void };
  readonly animator: { start(id: number, text: string, onTyped: () => void): void; stop(): void };
}
type Outcome = { readonly tag: 'response'; readonly response: CallResponse & { callToken?: string } } | { readonly tag: 'failed'; readonly failure: Failure };
```

`Outcome` is what `api.ts` returns after its retry loop (`decide` inside). The ports are interfaces so `test/call/helpers/fake-ports.ts` can provide scripted versions.

### 11.2 The dispatch loop (`ui/controller.ts`)

```ts
export function createController(ports: Ports, boot: BootParams): { dispatch(i: Input): void; model(): Model };
```

- `dispatch` calls `reduce`, stores the new model, applies `toViewModel(model)` to `dom` (only if it changed, compared by reference per field to avoid DOM churn), updates timers from `timersFor`, then runs the commands in order.
- `dispatch` is re-entrancy safe: an input dispatched while commands run (a fake port that answers synchronously) goes to a queue and runs after the current batch, so command order is deterministic.
- Command runner:

| Command | Action | Result input |
|---|---|---|
| `sound clunk` | `sound.unlock()` if first, then `sound.clunk()` | none |
| `sound beep` | `ms = sound.beep()`, `setTimeout(ms + 60)` | `beep_done` (at once when `ms = 0`) |
| `unlock_speech` | `speech.unlock()` | none |
| `unlock_clip_audio` | `clip.unlock()` | none |
| `request_mic` | `capture.acquire()` (and `speech.whenVoices` in parallel) | `mic_result` |
| `release_mic` | `capture.release()`, `speech.cancel()`, `sound.stopHiss()` | none |
| `api_start` | `api.start(...)` | `response` or `request_failed` |
| `api_event` | `api.event(...)` | `response` or `request_failed` |
| `api_turn` | take the blob from `capture` (kept since `recording_ready`), `api.turn(...)`, drop the blob | `response` or `request_failed` |
| `beacon_hangup` | `api.beacon(token, seq)` | none |
| `show_line` | pick the voice, `planUtterance`, start the `LineRun`, the animator, the hiss, the clip path if `line.clip` | `line_finished` after `LINE_PAUSE_MS` |
| `cancel_line` | `animator.stop()`, `speech.cancel()`, `clip.stop()`, `sound.stopHiss()` | none |
| `start_recording` | `capture.begin()` and the `MAX_HOLD_MS` timer | `recording_failed` if `begin` returns false |
| `stop_recording` | `capture.end()` | `recording_ready { audioMs }` or `recording_failed` |
| `discard_recording` | `capture.discard()` | none |
| `focus_screen` | focus `#screen` (`tabindex="-1"`, `preventScroll: true`) | none |

When `line_finished` fires, the shell checks the id against the model's current line before it dispatches (the model checks too, so a late callback is harmless).

- A `speak` line that has `planUtterance = null` (`none` voice) calls `dom.setNoVoice(line.lang)` once per call and relies on `estimateMs` for pacing.
- Interaction listeners (`pointerdown`, `keydown`, `touchstart` on `document`) dispatch `interaction`. The idle timer is armed from `timersFor`.
- `visibilitychange` to hidden while `talk` is held or stopping dispatches `recording_cancelled`. `pagehide` dispatches `pagehide`. `pageshow` with `persisted` reloads the page (a restored page has a dead call).
- A `matchMedia('(prefers-reduced-motion: reduce)')` change listener dispatches `reduced_motion`.
- The controller never logs. `console` does not appear in `src/call/` (US-01.9).

### 11.3 The DOM layer (`ui/dom.ts`, `ui/animator.ts`, `ui/announce.ts`)

- `dom.apply(vm)` writes only `textContent`, attributes (`hidden`, `disabled`, `aria-pressed`, `lang`, `data-reels`, `data-led`, `data-phase`) and class names. No `innerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write` anywhere in `src/call/` (US-01.8, grep rule). Screens are built once from static elements in `index.html` (a template per screen, toggled with `hidden`). Dynamic buttons are not created from strings.
- The typed line element is `aria-hidden="true"`. `announce.ts` writes the full line into a visually hidden `aria-live="polite"` region once, when `vm.announce.lineId` changes, and writes status and errors into a second polite region. `role="alert"` is set only on the `unavailable` and `line_dropped` end screens (US-21.3).
- `animator` drives `typedPrefix(text, now - start)` with `requestAnimationFrame` (or a 38 ms interval when `rAF` is unavailable). It writes the prefix with `textContent` and calls `onTyped` once at the end. With `vm.screen.typed === 'full'` it writes the whole text and calls `onTyped` at once.
- Focus moves to `#screen` when the stage changes (`vm.focus`), so the keyboard and screen-reader focus is not lost when the Call button disappears.
- The only dynamic CSS the page needs is classes and `data-*`. No `style` attribute, no `<style>` element. `el.style.x = ...` through the CSSOM is allowed by the CSP but is not used.

### 11.4 Startup (`main.ts`)

1. Read `location.search` once: `page = pageFromSearch(search)`.
2. `pickedLang = firstSupported(navigator.languages)`: the first entry whose primary subtag (lower-case) is `en`, `ru` or `tg`, else `en` (US-03.2). Nothing is stored.
3. Build the `Probe` and `checkSupport`. Build `initialModel({ pickedLang, page, support, reducedMotion })`.
4. Create the ports. Create `TapeSound`, `Capture` and the speech adapter, but call none of their activating methods (US-02.6). `getUserMedia`, `AudioContext`, `MediaRecorder` and `speechSynthesis.speak` are all reached only through commands that the reducer emits after `call_tapped`.
5. `createController(...)`, apply the first view-model, attach DOM listeners (`ui/events.ts`).

`initialModel` and the first render run before any permission request. A unit test asserts that building the controller with fake ports performs no call on `capture`, `sound.unlock`, `speech.speak` or `api` (US-02.6).

## 12. Styles, fonts, build, CSP

- **CSS.** Source in `src/call/styles/`, tokens copied from `call.html` (`--felt`, `--plastic*`, `--panel`, `--ink`, `--muted`, `--paper`, `--led`). `data-led` gets a fourth value `dim` (solid dark red, `#8a2a22`) for reduced motion. The meter bars are decorative CSS animation as in the reference, not a real level.
- **Contrast.** `--muted: #6d665a` on the plastic gradient is under 4.5:1 at its lightest end. Darken it to `#5a5348` (about 5.6:1 on `#cfc7b6`) and check with the device pass (US-21.2).
- **Motion.** All keyframes and transitions sit inside `@media (prefers-reduced-motion: no-preference)`. The reduced-motion state is the default, and the animated state is the opt-in. `test/call/css.test.ts` reads the CSS files and fails if `animation` or `transition` appears outside such a block (US-20.4). The button press transform is inside the same block.
- **Layout.** `min-height: 100vh; min-height: 100dvh`. `padding: max(24px, env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) max(24px, env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left))`. The intro screen is ordered as US-19.7 and fits 360 × 640 and 320 × 568 without scrolling by keeping notices at 15 px with the recording notice collapsed to the number sentence only below 360 px height. The privacy link is the last element inside the first screen, not below the fold. The device checklist measures it.
- **Fonts.** WOFF2 in `src/call/fonts/`, `@font-face` with `font-display: swap`, same-origin `url()`. Stacks end in system faces: `"Special Elite", "Courier New", ui-monospace, monospace`, `"Michroma", "Arial", sans-serif`, `"Instrument Sans", system-ui, sans-serif`. The browser falls back per glyph for Tajik letters a face lacks, so a missing ӣ is a system glyph and never a remote request (US-01.5, C-3).
- **No inline code.** `index.html` has `<link rel="stylesheet">` and `<script type="module" src>` only. Vite emits hashed files under `/assets/`. A post-build check (`scripts/check-dist.ts`, part of `npm run check`) scans `dist/index.html` and `dist/privacy.html` for `<script>` without `src`, `<style>`, `style=`, `on*=` attributes and any `https://` origin. It fails on a match (US-24.4).
- **`privacy.html`** is hand-written HTML with no script. Three `<section lang="en|ru|tg">` blocks, the visible one chosen by `:target` (`#en`, `#ru`, `#tg`) in CSS, with the page's language chips as plain links. It contains the facts of `privacy.md`. The retention number is written by a build step that substitutes `{{RETENTION_DAYS}}` from `src/shared/retention.ts` (a Vite `transformIndexHtml` plugin), and a test compares the built page to the constant (US-23.10).
- **Vite.** `build.target: ['es2020', 'safari15']`, `cssTarget: 'safari15'`, `build.rollupOptions.input: { index, privacy }` (the deck spec adds its entry), `build.assetsInlineLimit: 0` (no `data:` URIs that the CSP's `img-src`/`font-src` would handle differently), `build.sourcemap: false`.

## 13. Tests

Vitest and fast-check (`tech.md`), `FC_RUNS` as in the README. Test files mirror `src/call/` in `test/call/`. No test uses a browser or the real Workers AI (US-24.6). No new dev dependency is needed (C-5).

### 13.1 Helpers (`test/call/helpers/`)

- `fake-ports.ts`: scripted `api`, a fake `speech` with controllable `onEnd` and `onError`, a fake `sound`, a fake `capture` (counts `stop` per track), a fake `clock` with manual `advance(ms)`, and a recording `dom`.
- `loopback.ts` (D10): a fake `api` that implements the three caller routes by calling the **real** core `step`, with a scripted list of caller turns and model turns, and the minimal translation of effects to `ClientAction` (`speak`, `listen`, `show_keypad`, `readback` through `buildReadback`, `finish` to `ended` and `endKind`). It is about 80 lines and stands in for the Worker's `drive.ts`. When that module exists and is pure enough, the loopback imports it instead.
- `arbitraries.ts`: `arbAction`, `arbResponse` (including unknown tags and unknown template keys), `arbSpeak`, `arbInputSequence` (weighted over every `Input` tag), `arbHoldEvents`, `arbKeySeq`, `arbVoices`, `arbRaw` (HTTP and network outcomes).
- `invariants.ts`: `checkTrace(trace)` applied to every step of every generated run. It asserts the model invariants of 13.3 at once, the way `call-core` does.

### 13.2 Example tests

- `reduce.test.ts`: one named scenario per table row of 5.3 and 5.4: the tap sequence order, start with `ended = false` and `true`, an ignored caller (same commands as a normal start apart from text and the end), mic denied, unsupported browser, double tap while connecting, `speech_done` rules for each action tail (`speak`, `speak + listen`, `readback`, `listen`, empty), unknown action skipped, `closing` then `ended` with `confirmedDisplay`, voice "yes" and button "yes" both give the end number, `readback_retry` clears it, typed digits accepted, rejected and stored-for-later, refusal, a turn queued behind a tick, `hangup` while a request is in flight, `pagehide`.
- `net-plan.test.ts`: every cell of the table in 6.2.
- `wire.test.ts`: decode good, bad and hostile bodies (`__proto__` keys, huge arrays, wrong types).
- `voices.test.ts`: `ru_RU` underscore, local before remote, default wins ties, `tg` uses a Russian voice, empty list gives `engine_default`, non-empty without match gives `none`.
- `clip.test.ts`: every row of the 7.4 table. `silentWav()` is a valid WAV header (RIFF, fmt, data sizes).
- `view-model.test.ts`: the phase table of 5.9 for every phase, reduced motion, each end screen, Tajik note, the page100 copy against `PAGES`.
- `keypad.test.ts`, `hold.test.ts`, `mime.test.ts`: the examples behind the properties.
- `boot.test.ts`: `createController` with fake ports makes no activating call before `call_tapped` (US-02.6).
- `i18n.test.ts`: the checks in 4.2, run over all three languages.
- `css.test.ts` and `grep.test.ts`: the reduced-motion rule, and the `innerHTML`, `console`, `page100` and `fetch(` rules over `src/call/` as tests, so they fail in `vitest run` as well as in `npm run check`.

### 13.3 Property tests

| ID | Property | Story |
|---|---|---|
| PW-1 | For arbitrary action lists, the commands `show_line`, `sound beep`, `show_keypad` effects appear in the order of the actions. | US-07.1 |
| PW-2 | Every `api_event`, `api_turn` and `beacon_hangup` carries the `seq` of the last applied response. | US-07.2 |
| PW-3 | `speech_done` is sent if and only if the response is not ended and its last raw action is `speak` or `readback`. | US-07.4, 07.5 |
| PW-4 | After a response with `ended = true` is drained, no later input produces an `api_*` command, except the single queued `hangup` tail. | US-07.7 |
| PW-5 | At most one request is in flight in every trace. Ticks may overlap only a queued turn, never another request. | US-07.3 |
| PW-6 | For arbitrary unknown action tags and unknown template keys, the pump completes and ends in a state with no pending line. | US-07.8 |
| PW-7 | `typedPrefix` is monotonic in time, never longer than the text, and equals the text at `chars * msPerChar`. For arbitrary strings (control characters, markup, surrogate pairs) the final text equals the input and `dom` receives it only as a string. | US-08.9 |
| PW-8 | For any sequence of `typed`, `spoken`, `speech_error`, `watchdog` and `cancel` events, `LineRun` reports `finishNow` at most once. If the sequence contains `watchdog` or `cancel`, it reports it exactly once. | US-09.6 |
| PW-9 | For arbitrary key sequences, `value` matches `^\+?[0-9]{0,15}$`, `+` appears only first, and `canSubmit` is true iff a digit exists. | US-15.3 |
| PW-10 | `pickMime` returns the first supported entry of `MIME_PREFERENCE`, or null, for any support function. | US-13.1 |
| PW-11 | For any hold shorter than `MIN_HOLD_MS`, the reducer emits no `api_turn` and sets `hold_hint`. | US-12.10 |
| PW-12 | For arbitrary `Raw` sequences, the number of requests `api.send` makes is at most `1 + 1 + BUSY_RETRIES`. | US-13.13 |
| PW-13 | For arbitrary `Raw` outcomes, every string the view-model shows is a member of the i18n table (or the line text of the server's own `speak` action). No status number, code or server message appears. | US-17.6 |
| PW-14 | For arbitrary input sequences, every path to `ended` or to `intro` after a start emits `release_mic` exactly once, and the fake capture sees each track stopped once. | US-16.6 |
| PW-15 | A `tick` command appears only when `hauntWait`, `waitingForCaller` and no request is in flight. `timersFor` plans `tickMs` only under those conditions. | US-18.1 |
| PW-16 | For arbitrary models, flipping `style` on every line leaves `toViewModel` and every command except `show_line.style` unchanged. | US-18.3 |
| PW-17 | `decodeResponse` never throws for arbitrary `unknown` input, and a returned value has bounded arrays and strings. | US-07.8 |
| PW-18 | For arbitrary `readback` actions, the displayed number equals `display` and the sentence equals the i18n `readback` text with `{digits}` replaced by `spoken` and nothing else. | US-14.8 |
| PW-19 | No dead end: in every reachable live model, if nothing is in flight and no line is active, at least one of these holds: a talk button is ready or arming, the keypad is open or openable, yes and no are enabled, the model is draining, or a timer in `timersFor` is armed. | robustness |
| PW-20 | `renderSay` and `tryRenderSay` never throw, return a table member for `template` and `stall`, and `null` for unknown keys. | US-23.8 |
| PW-21 | `pickVoice` returns a voice whose language subtag equals the target subtag, or `engine_default` for an empty list, or `none`. It is deterministic for any permutation of the same voices. | US-09.1 |
| PW-22 | `stepHold`: one pointer sequence yields exactly one `press` and one `release`. A click within `CLICK_SUPPRESS_MS` of a sequence yields none. A second press while holding yields none. | US-12.6 to 12.13 |
| PW-23 | Loopback run: for arbitrary UI input sequences against the real core, PW-2, PW-4, PW-5, PW-14 and PW-19 hold, and the run's saved number equals the last typed valid number when one was typed (the core guarantees it, the test proves the page did not alter the digits). | US-15.5 |

PW-23 is the integration property. It drives the page reducer and the core together through `loopback.ts`, with `arbGuidedRun` prefixes (happy path, silence twice, wrong number twice then keypad, refusal, Haunt entered then a "real buyer" turn, not-taking-calls, budget spent) followed by random suffixes, so the Haunt waiting states and the keypad are reached and not only the start. A reachability test asserts that 500 guided runs visit each of `speaking`, `your_turn`, `recording`, `thinking`, `readback`, `keypad`, a Haunt tick, and every `EndScreen` kind. A generator that never ticks would make PW-15 pass for nothing.

### 13.4 Checks in `npm run check`

- `tsc --noEmit -p src/call/tsconfig.json`.
- Grep rules over `src/call/`: no `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `console.`, `eval(`, `localStorage` or `sessionStorage` (the one allowed use is `io/device-id.ts`, which is excluded by name and compiled out when `DEVICE_ID_ENABLED` is false), and no `fetch(` whose URL is not a `/api/call/` path. No literal `page100` outside `src/shared/pages.ts`, the i18n files and tests.
- `scripts/check-dist.ts` after `vite build` (section 12).
- A manual checklist `docs/call-page-checklist.md`, run before release on the four platforms of US-22.6. This design adds these steps to the ones in US-24.5: the silent unlock utterance on iOS; output volume while the mic stream is open (C-13); the clip on iOS Safari 15 when recorded in Chrome (C-14); Tajik letters read by the Russian voice; 320 × 568 and 360 × 640 intro without scrolling; contrast of the muted colour; the hold gesture with a drifting thumb and with VoiceOver on; microphone indicator off at every end path.

## 14. Edits to `requirements.md` that this design needs

| # | Where | Edit |
|---|---|---|
| R-1 | Section 7, US-01.8, US-24.4, header text | Replace `src/web/` with `src/call/`, `test/web/` with `test/call/`. Update the layout block in `tech.md`. |
| R-2 | US-07.4 and US-07.5 | They disagree about `readback`. Keep 07.5: after a `readback` response the page sends `speech_done`, because the core's `readback` state needs it to emit `listen`. State the rule once as "not ended and the last action is `speak` or `readback`". |
| R-3 | US-15.2 | Drop "send `keypad_opened`". |
| R-4 | Constants table | Add `MAX_HOLD_MS = 14 000` (replaces `MAX_TURN_MS`), `RELEASE_TAIL_MS = 150`, `CLICK_SUPPRESS_MS = 600`, `REQUEST_TIMEOUT_MS = 45 000`, `CLIP_MAX_BYTES = 300 000`, `MAX_ACTIONS = 16`. |
| R-5 | US-12.2, US-19.3, `call.html` reference | The LED is solid red only while the microphone is hot. In "your turn" it is off, and the status line says whose turn it is. |
| R-6 | US-10.3.4 | A clip that fails before sound starts falls back to text and the Russian voice. A clip that fails after it started counts as finished. |
| R-7 | US-16.3 | "Confirmed" means a closing line followed a read-back with no `readback_retry` between. This covers a spoken "yes" as well as the Yes button. |
| R-8 | US-09.5 | `no_voice` appears only when the voice list is loaded and has nothing for the language. An empty list after the wait means the engine default is tried. |
| R-9 | US-23.1 | `renderSay` returns a string, and `tryRenderSay` returns `string | null`. |
| R-10 | US-23.4 | `call_title` and `call_sub` are the keys `page_default_title` and `page_default_sub`. |
| R-11 | US-12.4 and US-18.1 | A background `haunt_tick` in flight does not disable the talk button. A recording that ends meanwhile is queued. |
| R-12 | US-05.3 item 3 | The unlock audio is a silent WAV played from a `blob:` URL, because the CSP forbids `data:` media. |

## 15. Open points

C-1 to C-11 of `requirements.md` stand. This design adds:

| # | Point | Assumed here |
|---|---|---|
| C-12 | **Deck and page share `tape-sound.ts`.** The deck plays the possessed wow when it reads a scam transcript. | The module lives under `src/call/audio/`. If the deck imports it, move it to a shared folder with no interface change. |
| C-13 | **iOS audio routing while a capture stream is open.** iOS may lower or reroute speech and Web Audio output. This is not verified. | `MIC_STRATEGY = 'hold'`. If the device pass shows quiet or earpiece audio, switch to `'per_turn'` (acquire and stop per hold) and accept a short delay on each press. |
| C-14 | **Clip format on iOS.** A clip the owner records in Chrome is `webm`, which Safari 15 cannot play. | `canPlayType` gates playback and the text fallback runs. The deck spec should record `audio/mp4` where `MediaRecorder` supports it. |
| C-15 | **Tajik letters through a Russian voice.** Some engines skip or misread ӣ ӯ қ ғ ҳ ҷ. | Text is spoken as written. If the device pass shows skipped letters, add a small fold table (ӣ to и, ӯ to у, қ to к, ғ to г, ҳ to х, ҷ to ч) in `planUtterance`, reviewed by a native speaker. |
| C-16 | **First-syllable loss.** Starting a new recorder on press can miss the first 50 to 100 ms. | Accepted. The beep and the "Your turn" cue give the caller a beat, and Whisper handles a clipped first sound. If the pass shows lost words, start the recorder on `listen` (muted track) and slice it on press. |
| C-17 | **Voice yes/no cannot be seen by the page.** The end-screen number inference (R-7) trusts the order of the server's lines. | It reveals nothing the caller does not already hear. If the Worker later returns a plain `numberConfirmed` boolean on the final response, use it instead. |
| C-18 | **Loopback duplicates part of the Worker's effect translation.** | Kept to the minimum. Replace it with the Worker's pure driver once that module is built, so there is one translation. |

## 16. Build order inside this spec

1. `src/shared/pages.ts`, `src/shared/i18n/` (keys, `en`, structure for `ru` and `tg` with `TODO(native review)` placeholders listed in the README), `i18n.test.ts`. The Worker also needs `renderSay`, so this lands first.
2. Pure leaf modules with their tests: `input/keypad.ts`, `input/hold.ts`, `audio/mime.ts`, `speech/voices.ts`, `speech/line.ts`, `speech/clip.ts`, `protocol/wire.ts`, `protocol/net-plan.ts`.
3. `model/` (types, initial, derive, pump, reduce, timers, view-model, support) with `helpers/loopback.ts` and PW-1 to PW-23. This is the risky part, so it comes before any DOM.
4. `audio/tape-sound.ts` and its fake-context tests.
5. `io/` adapters and `ui/controller.ts`, then `audio/capture.ts`, driven by the fake-ports tests.
6. `index.html`, CSS, fonts, `ui/dom.ts`, `ui/animator.ts`, `ui/events.ts`, `main.ts`. First run on a phone.
7. `privacy.html` with the build-time retention number, `scripts/check-dist.ts`, the grep rules, `docs/call-page-checklist.md`, and the device pass on the four platforms.
