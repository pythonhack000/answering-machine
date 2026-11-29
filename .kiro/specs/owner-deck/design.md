# Design: Owner Deck

## Overview

The deck is the owner's single-page app at `/d/<token>`, built by Vite as its own entry point in plain TypeScript, with no UI framework. It is drawn as a 1980s cassette machine on a green felt desk pad, following `docs/design/deck.html` closely for look, markup shape and class names.

The deck's job is narrow: turn what `worker-api` returns (`TrackSummary`, `TrackDetail`, `Brief`, `Settings`, `CallerRecord`, `LiveInfo`) into what the owner sees, and turn the owner's taps into the handful of owner routes. All deciding logic — what the From line says, whether a Call back button exists, what Danger_State a Brief implies, how the ghost stack is built, how the Haunt counter reads — is pure, lives under `src/web/deck/view/`, and is tested first with Vitest and fast-check. The code that touches the DOM, `fetch`, timers, `speechSynthesis` and Web Audio is a thin shell under `src/web/deck/dom/` that calls the pure functions and renders their output; it decides nothing on its own.

This split exists for one reason the requirements insist on: the deck renders caller-controlled text. A scammer's words run through the LLM into `Brief.summary`, `Brief.reason`, `Brief.callerName`, and the owner reads them on screen. Keeping the decision logic pure and the rendering code thin and `textContent`-only is what makes "never build HTML from caller text" a property the test suite can check once, in one place, rather than an invariant every rendering call site has to remember.

The visual contract — the deck gets scarier as the call gets more dangerous — is driven entirely by one pure function, `dangerStateOf(brief)`, and one DOM attribute, `data-state` on `<body>`. Every other visual difference between a REAL, SALES and SCAM track is CSS keyed off that attribute, following `docs/design/deck.html`'s `body[data-state="..."]` selectors. The Reason_Line is the one exception called out in Requirement 6.5: it is never animated, blurred or dimmed, because a half-readable warning on a scam call defeats the point of the warning.

### Key design decisions

| # | Decision | Why |
|---|---|---|
| DD1 | The deck never calls `buildBrief`. It reads `TrackSummary.brief` / `TrackDetail.brief` as already built by the Worker (confirmed by `requirements.md`'s stated decision and by `worker-api`'s design, section 4, which stores the core's `Brief` as is). | The deck has no `CallFacts`, and `worker-api`'s contract does not expose it. Calling `buildBrief` in the browser would mean re-deriving `callbackAllowed`, `doNotCallBack` and `phoneTappable` from data the deck cannot independently verify, which is exactly the safety property `buildBrief` exists to centralise (see `src/core/classifier/brief.ts`'s header comment). |
| DD2 | The slip view model takes a `Brief` and `Owner_Language` and returns a plain `SlipView` object. The DOM layer never reads a `Brief` field directly. | One seam. A test that checks "the Call_Back_Button never appears for SCAM" checks the pure function once, instead of checking every place the DOM might render a button. |
| DD3 | `src/web/deck/view/` imports no DOM type, `fetch`, `Date.now`, `performance.now` or `Math.random`, enforced by a grep test mirroring `tech.md`'s core rule. Time and ids needed for display (the Haunt counter's elapsed time) come in as function arguments from the shell's clock. | Requirement 18.3 states this directly, and it is the same rule `src/core/` already follows, so the pattern and the test are familiar rather than new. |
| DD4 | The Api_Client is the only module that calls `fetch`, and it always returns a `Result<T, ApiError>` (never throws). | Requirement 15.1, and matches the `Result` convention already used in `src/core/types.ts`, so the deck's error handling reads the same way as the core's. |
| DD5 | CSS carries all state-dependent visuals through `data-state` and other `data-*` attributes and classes; no inline `style` attribute or `<style>` block ships. | The `worker-api` CSP sets `style-src 'self'` (confirmed in `worker-api` design.md section 1.2 and 2, "Security headers"), so an inline style would need `'unsafe-inline'` for style, which `worker-api`'s design explicitly avoids (decision D13 in that spec). |
| DD6 | The deck does not import `src/core/classifier/brief.ts`'s `buildBrief`, but does import its `Brief`, `PhoneStatus` and `CallFacts`-adjacent types, plus `SpeakSpec` from `src/core/machine/effects.ts`, as the source of truth for those shapes (Requirement 18.4). | Avoids a second, drifting definition of `Brief` in the deck. `src/shared/api.ts` (owned by `worker-api`) re-exports or imports these same core types for `TrackSummary`/`TrackDetail`. |
| DD7 | The Tape_Sound module is a fresh typed port of `docs/design/tape-sound.js` under `src/web/deck/sound/`, not a shared module pulled from the call page, unless the call-page spec's `audio/tape-sound.ts` already exists and matches the required interface at implementation time. | `call-page`'s design (section on file layout) explicitly notes "The deck may reuse `audio/tape-sound.ts`. If it does, the deck spec moves it to a shared folder without changing the port interface," making reuse conditional on build order, not a given. The design below specifies the interface either module must satisfy, so the task list can wire to whichever exists. |
| DD8 | The PIN is a controlled `<input type="password">` whose value the shell reads once per submit and clears immediately after sending; no PIN state is held in a JS variable longer than the one `fetch` call. | Requirement 1.7 and 1.10: nothing is written to storage, and keeping no PIN copy in memory limits what a thrown error or a devtools snapshot could expose. |

## Architecture

### Module layout (Requirement 18.1, 18.2)

```
src/web/deck/
  deck.html                        Vite entry page
  main.ts                          boots the shell: reads token, wires DOM, starts polling
  view/                            pure. No DOM, fetch, Date.now, performance.now, Math.random.
    caller-name.ts                 pickCallerName (2.3, 4.4)
    track-filter.ts                filterByKind, buildTracksQuery (2.6, 2.13)
    unread-count.ts                unreadCount, formatCounter (3.1, 3.10)
    slip.ts                        buildSlipView, phoneLine, telHref, actionList (4.*, 5.*)
    danger-state.ts                dangerStateOf (6.1, 6.13)
    rule-form.ts                   buildCallerRequestBody (8.6, 8.15), validateRuleForm (8.4, 8.7)
    haunt.ts                       displayedHauntMs, formatHaunt, parseHauntBack (9.11-9.20)
    ghosts.ts                      ghostStack (10.6, 10.9)
    check-message.ts               validateCheckText (11.12)
    error-map.ts                   errorKeyFor (15.5, 15.8)
    text-safety.ts                 looksLikeUrlOrPhone (4.10), escapesToText helper used by dom/render-text.ts
  api/
    client.ts                      ApiClient: one function per owner route, returns Result<T, ApiError>
    types.ts                       re-exports TrackSummary, TrackDetail, Brief, Settings, CallerRecord, LiveInfo
                                    from src/shared/api.ts and src/core (DD6)
  dom/
    shell.ts                       DeckShell: orchestrates view + api + dom, holds the only mutable state
    pin-gate.ts                    renders/hides the PIN form, owns the password input
    tape-index.ts                  renders the track list, filter keys, "More tape"
    slip-view.ts                   renders the Slip from a SlipView, Show transcript, actions
    rule-form-dom.ts               renders the Name and rule form, Callers panel
    settings-dom.ts                renders the settings panel
    check-message-dom.ts           renders the Check a message panel
    live-poller.ts                 the backoff/visibility-aware poll loop for GET /api/owner/live
    render-text.ts                 setText(el, string): the one helper allowed to write caller text,
                                    always via textContent
    focus.ts                       focus management helpers (Slip heading, input field)
  sound/
    tape-sound.ts                  typed port of docs/design/tape-sound.js (Requirement 13)
  styles/
    tokens.css base.css machine.css slip.css states.css motion.css
  fonts/                           Michroma, Instrument Sans, Special Elite as self-hosted WOFF2

src/shared/
  api.ts                           wire types (owned by worker-api), imported here read-only
  i18n/                            en/ru/tg table (owned by call-page), the deck adds its own keys
                                    to the same structure, not a second table

test/web/deck/
  view/...                         mirrors src/web/deck/view, one file per module
  dom/...                          jsdom-based shell tests
  grep.test.ts                     enforces DD3 and the innerHTML/storage/console ban (Requirement 16.3)
```

Every module stays under 200 lines (Requirement 18.8); a module that would grow past it splits (for example `slip.ts` already separates `phoneLine`/`telHref`/`actionList` as named exports so a future split only moves functions, not logic).

### Runtime shape

```mermaid
flowchart LR
  subgraph Shell[Deck_Shell - dom/]
    PG[PinGate]
    TI[TapeIndex]
    SV[SlipView]
    RF[RuleForm]
    ST[SettingsDom]
    CM[CheckMessageDom]
    LP[LivePoller]
  end
  subgraph VM[View_Model - view/, pure]
    direction TB
    V1[slip.ts]
    V2[danger-state.ts]
    V3[track-filter.ts]
    V4[haunt.ts]
    V5[ghosts.ts]
    V6[...]
  end
  subgraph API[Api_Client - api/]
    AC[client.ts]
  end
  Worker[(Owner_API\nworker-api spec)]

  PG --> AC
  TI --> AC
  TI --> V3
  SV --> V1
  SV --> V2
  SV --> V4
  SV --> V5
  RF --> VM
  LP --> AC
  AC -- fetch --> Worker
  Worker -- JSON --> AC
  AC -- Result --> Shell
```

The shell holds exactly one piece of mutable state that matters for correctness: the currently loaded list of `TrackSummary`, the selected track id, and the session/PIN-gate flag. Everything else (what a Track should look like, which actions it offers, what Danger_State applies) is recomputed from that state through the view functions on every render. This avoids a second, DOM-side copy of "is this a SCAM track" drifting from the `Brief` that defines it.

### Data flow for the central interaction (select a track)

```mermaid
sequenceDiagram
  participant Owner
  participant Shell as Deck_Shell
  participant API as Api_Client
  participant VM as View_Model
  participant Worker as Owner_API

  Owner->>Shell: click Track button
  Shell->>API: GET /api/owner/tracks/:id
  API->>Worker: fetch
  Worker-->>API: 200 TrackDetail
  API-->>Shell: Result.ok(TrackDetail)
  Shell->>VM: dangerStateOf(detail.brief)
  VM-->>Shell: 'real' | 'sales' | 'scam'
  Shell->>VM: buildSlipView(detail.brief, ownerLang)
  VM-->>Shell: SlipView
  Shell->>Shell: set body[data-state], render Slip via textContent
  Shell->>API: PATCH /api/owner/tracks/:id {read:true}  (if unread)
  API->>Worker: fetch
  Worker-->>API: 200 TrackSummary
  API-->>Shell: Result.ok(updated)
  Shell->>Shell: update Tape_Index unread marker and counter
```

## Components and Interfaces

### Api_Client (`api/client.ts`)

One function per owner route, matching `worker-api` design.md section 4.2's table exactly (paths, methods, bodies). Every function:

- builds the request with `fetch`, same-origin relative paths only (`/api/owner/...`), per Requirement 16.2;
- sets a 15 second timeout via `AbortController` (Requirement 15.2);
- parses the response body against the expected shape (reusing a small hand-written validator per type, matching the style of the Worker's own validators, not `JSON.parse` unchecked);
- returns `Result<T, ApiError>` and never throws (Requirement 15.1), where `ApiError` carries `{ code: ErrorCode; retryAfterSec: number | null }` — deliberately not the server's `message` text (Requirement 15.5, 16.3's privacy intent).

```ts
export interface ApiError {
  readonly code: ErrorCode | 'network' | 'invalid_response';
  readonly retryAfterSec: number | null;
}

export interface ApiClient {
  getSettings(): Promise<Result<Settings, ApiError>>;
  login(link: string, pin: string): Promise<Result<{ ok: true }, ApiError>>;
  logout(): Promise<Result<{ ok: true }, ApiError>>;
  listTracks(query: TracksQuery): Promise<Result<{ tracks: readonly TrackSummary[]; nextCursor: string | null }, ApiError>>;
  getTrack(id: string): Promise<Result<TrackDetail, ApiError>>;
  patchTrack(id: string, body: { read: boolean }): Promise<Result<TrackSummary, ApiError>>;
  deleteTrack(id: string): Promise<Result<{ ok: true }, ApiError>>;
  deleteAllTracks(): Promise<Result<{ deleted: Record<string, number> }, ApiError>>;
  putCaller(trackId: string, body: CallerRequestBody): Promise<Result<CallerRecord, ApiError>>;
  listCallers(): Promise<Result<{ callers: readonly CallerRecord[] }, ApiError>>;
  putCallerRecord(id: string, body: Partial<CallerRequestBody>): Promise<Result<CallerRecord, ApiError>>;
  deleteCaller(id: string): Promise<Result<{ ok: true }, ApiError>>;
  putSettings(body: Partial<Settings>): Promise<Result<Settings, ApiError>>;
  haunt(trackId: string, action: 'start' | 'stop', remember?: boolean): Promise<Result<LiveInfo | { ok: true }, ApiError>>;
  getLive(): Promise<Result<{ serverNowMs: number; calls: readonly TrackSummary[] }, ApiError>>;
  checkMessage(text: string): Promise<Result<TrackDetail, ApiError>>;
}
```

`TracksQuery` is the pure output of `track-filter.ts`'s `buildTracksQuery` (Requirement 2.6), so the client never builds query strings itself — it serialises what the view function already validated.

### View_Model modules

Each module exports pure functions only. Representative signatures (full behaviour is in Correctness Properties and Testing Strategy):

```ts
// caller-name.ts (2.3, 4.4)
export interface NamedCaller { readonly from: string; readonly heard: boolean }
export function pickCallerName(ownerName: string | null, briefCallerName: string | null, unknownText: string): NamedCaller;

// track-filter.ts (2.5, 2.6, 2.13)
export type FilterKey = 'all' | 'real' | 'sales' | 'scam' | 'unsorted';
export interface TracksQuery { readonly kind: 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED' | null; readonly limit: number; readonly cursor: string | null }
export function buildTracksQuery(filter: FilterKey, cursor: string | null, limit?: number): TracksQuery;
export function filterByKind(tracks: readonly TrackSummary[], filter: FilterKey): readonly TrackSummary[];

// unread-count.ts (3.1, 3.10)
export function unreadCount(tracks: readonly TrackSummary[]): number;         // 0..999
export function formatCounterDigits(count: number): readonly [string, string, string];

// slip.ts (4.*, 5.*)
export interface SlipView {
  readonly from: string; readonly fromHeard: boolean;
  readonly phoneText: string; readonly telHref: string | null;
  readonly languageText: string;
  readonly message: string;
  readonly reasonLine: string | null; readonly reasonFirst: boolean;
  readonly ticks: ReadonlyArray<{ readonly labelKey: TickKey; readonly on: boolean }>;
  readonly transcriptNote: string | null;
  readonly haunt: { readonly totalText: string; readonly claimedRealWhileHaunted: boolean } | null;
  readonly actions: readonly SlipAction[];
  readonly dangerState: 'real' | 'sales' | 'scam';
}
export type SlipAction =
  | { readonly kind: 'call_back'; readonly href: string; readonly numberText: string }
  | { readonly kind: 'copy_number'; readonly number: string }
  | { readonly kind: 'mark_read' }
  | { readonly kind: 'block_caller' };
export function buildSlipView(brief: Brief, ownerLang: Lang, i18n: I18nLookup): SlipView;
export function telHref(phoneStatus: PhoneStatus): string | null;             // 5.9

// danger-state.ts (6.1, 6.13)
export type DangerState = 'real' | 'sales' | 'scam';
export function dangerStateOf(kind: Brief['kind'] | null, trackStatus: 'live' | 'classifying' | 'done' | null): DangerState;

// rule-form.ts (8.6, 8.15, 8.4, 8.7)
export interface RuleFormValues { readonly name: string; readonly rule: CallerRule; readonly snoozeFor: SnoozeChoice | null; readonly personalGreeting: string; readonly hauntEnabled: boolean }
export interface CallerRequestBody { readonly name: string; readonly rule: CallerRule; readonly snoozeFor?: SnoozeChoice; readonly personalGreeting?: string; readonly hauntEnabled: boolean }
export function buildCallerRequestBody(values: RuleFormValues): CallerRequestBody;
export function validateRuleForm(values: RuleFormValues): readonly FieldError[];  // [] when valid

// haunt.ts (9.11-9.20)
export function displayedHauntMs(serverHauntMs: number, elapsedSinceResponseMs: number): number;  // capped 600_000
export function formatHauntText(ms: number, i18n: I18nLookup): string;         // "m:ss" filled into the template
export function parseFormattedSeconds(text: string): number;                   // round-trip check only, test-internal

// ghosts.ts (10.6, 10.9)
export function ghostStack(ghostIds: readonly string[], selfId: string, loadedIds: ReadonlySet<string>): readonly string[]; // <=5, no repeats, excludes self, order preserved, unknown ids dropped

// check-message.ts (11.12)
export type CheckTextResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: 'empty' | 'too_long' };
export function validateCheckText(raw: string): CheckTextResult;

// error-map.ts (15.5, 15.8)
export function errorKeyFor(code: ErrorCode | 'network' | 'invalid_response'): I18nKey;

// text-safety.ts (4.10, 16.8)
export function looksLikeUrlOrPhone(text: string): boolean;   // informs the DOM layer not to linkify, never used to transform the text itself
```

### Deck_Shell (`dom/shell.ts`)

The shell is the composition root. It:

1. On boot, reads `location.pathname`'s last segment as the link token (not sent anywhere itself — the Worker's session cookie carries auth after login), and calls `api.getSettings()`.
2. On 401, shows `PinGate` (`dom/pin-gate.ts`) and renders nothing else (Requirement 1.2).
3. On success, loads `Settings`, sets `document.documentElement.lang = settings.ownerLang`, loads the first page of tracks, and starts `LivePoller` if any track is live.
4. Owns the single `AppState` object (`selectedId`, `tracks`, `filter`, `cursor`, `settings`, `session: 'gate' | 'ready'`) and a `render()` that is cheap enough to call after every state change (the Tape_Index and Slip are small lists/objects, not a virtual-DOM-scale tree).
5. On any Owner_API response with `code === 'unauthorized'`, clears `tracks`/`selectedId` from both `AppState` and the DOM, and shows `PinGate` again (Requirement 1.8).

`render-text.ts` is the single choke point for writing caller-derived strings:

```ts
// The only function in src/web/deck/dom/ allowed to assign text into an element
// from a caller-derived or model-derived string. Always textContent.
export function setText(el: Element, value: string): void {
  el.textContent = value;
}
```

A grep test (Requirement 16.3, mirroring `tech.md`'s `lint:core`) fails the build if `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval(`, `new Function`, `localStorage`, `sessionStorage` or `console.` appear anywhere under `src/web/deck/` outside this allow-listed exemption (none needed, since `render-text.ts` itself never uses any of them).

### Tape_Sound (`sound/tape-sound.ts`)

A typed, 1:1 port of `docs/design/tape-sound.js`'s five functions (Requirement 13.1), with the same lazy, gesture-gated `AudioContext` creation (Requirement 13.2):

```ts
export interface TapeSound {
  clunk(): void;
  beep(): void;
  startHiss(possessed?: boolean): void;
  stopHiss(): void;
  say(text: string, opts: { readonly possessed?: boolean; readonly lang?: string }): void;
}
export function createTapeSound(window: TapeSoundWindow): TapeSound;   // window injected for jsdom testability
```

`createTapeSound` takes a narrow `TapeSoundWindow` interface (`AudioContext` constructor, `speechSynthesis`) instead of reading the global `window` directly, so a test can supply a fake `AudioContext` that never actually creates one (jsdom has no Web Audio) and assert the module's behaviour around gesture-gating and the possessed-mode drone (Requirement 13.7, "if `AudioContext` is unavailable, do nothing and not throw", tested by passing `undefined`).

### i18n

The deck does not own `src/shared/i18n/`; the call-page spec does (confirmed in `call-page`'s design.md, section 4.2). The deck adds its own keys (`deck_*` prefixed, or unprefixed where a key is naturally shared, e.g. an error code key also used by the call page) to the same `Table` type, so a key missing from `ru.ts` or `tg.ts` is a compile error exactly as it is for the call page. The Haunt_Counter i18n key takes one placeholder, matching `call-page`'s `{placeholders}` convention:

```ts
// added to src/shared/i18n/keys.ts's UiKey union
'deck_haunt_counter'   // "You wasted {time} of a scammer's time" -> {time} filled with "m:ss"
```

This keeps `BRIEF.md`'s "6 min 12 s" and the requirement's "6:12" reconciled exactly as `requirements.md` already decided: the formatter builds `m:ss`, and the template's wording is a translation decision, not a formatting one.

## Data Models

The deck defines no new persisted data. It consumes the Worker-owned wire types from `src/shared/api.ts` (`TrackSummary`, `TrackDetail`, `LiveInfo`, `Settings`, `CallerRecord`, `TranscriptLine`, `ErrorCode`, `ApiError`) and the core types from `src/core/` (`Brief`, `PhoneStatus`, `SpeakSpec`, `Lang`, `CallerRule`, `E164`), per DD6. The deck-local types below exist only to pass validated, display-ready data from `view/` to `dom/`:

```ts
// view/slip.ts
export interface SlipView { /* see Components and Interfaces */ }
export type SlipAction = /* see above */;

// view/track-filter.ts
export type FilterKey = 'all' | 'real' | 'sales' | 'scam' | 'unsorted';
export interface TracksQuery { readonly kind: ClassKindOrNull; readonly limit: number; readonly cursor: string | null }

// view/rule-form.ts
export type SnoozeChoice = '1h' | 'tonight' | 'until_cleared';
export interface RuleFormValues { /* see above */ }
export interface CallerRequestBody { /* see above */ }
export interface FieldError { readonly field: 'name' | 'rule' | 'snoozeFor' | 'personalGreeting'; readonly messageKey: I18nKey }

// view/danger-state.ts
export type DangerState = 'real' | 'sales' | 'scam';

// view/ghosts.ts
// no new named type: readonly string[] in, readonly string[] out

// view/check-message.ts
export type CheckTextResult = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: 'empty' | 'too_long' };

// dom/shell.ts (not exported outside the shell; shown for completeness)
interface AppState {
  readonly session: 'gate' | 'ready';
  readonly settings: Settings | null;
  readonly tracks: readonly TrackSummary[];
  readonly nextCursor: string | null;
  readonly filter: FilterKey;
  readonly selectedId: string | null;
  readonly selectedDetail: TrackDetail | null;
  readonly live: { readonly calls: readonly TrackSummary[]; readonly pollMs: number; readonly lastSeenLiveIds: ReadonlySet<string> } | null;
  readonly soundOn: boolean;
}
```

`ClassKindOrNull` is `'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED' | null`, matching the Owner_API's accepted `kind` query values exactly (Requirement 2.6).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Caller name priority and provenance

For all combinations of an owner-given name (present or absent) and a `brief.callerName` (present or absent), `pickCallerName` returns the owner-given name with `heard: false` when it is present, otherwise `brief.callerName` with `heard: true` when that is present, otherwise the "Unknown caller" text with `heard: false`.

**Validates: Requirements 2.3, 4.4**

### Property 2: Track query is always API-acceptable

For all `FilterKey` values and all cursor values (`null` or an arbitrary string), `buildTracksQuery` returns a `TracksQuery` whose `kind` is one of `REAL`, `SALES`, `SCAM`, `UNCLASSIFIED` or `null`, whose `limit` is between 1 and 100, and whose `cursor` field is present if and only if a cursor was given.

**Validates: Requirements 2.6**

### Property 3: Filtering by kind is exact, order-preserving and complete

For all lists of `TrackSummary` and all `FilterKey` values, `filterByKind` returns only tracks whose `brief.kind` (or live/classifying status, for the "all" case) matches the requested filter, preserves the relative order of the input list, and includes every matching track exactly once.

**Validates: Requirements 2.13**

### Property 4: Unread count is capped and exact

For all lists of `TrackSummary`, `unreadCount` returns a value from 0 to 999 equal to the number of tracks with `read === false`, capped at 999.

**Validates: Requirements 3.1, 3.10**

### Property 5: Slip view totality and non-empty core lines

For all `Brief` values (including `UNCLASSIFIED`, null-field combinations, and any `Lang`), `buildSlipView` does not throw, and the returned `SlipView` has a non-empty `from`, a non-empty `phoneText`, and a non-empty `languageText`.

**Validates: Requirements 4.14, 4.2, 4.4, 4.5**

### Property 6: `tel:` href only for valid E.164-shaped numbers

For all strings, `telHref` applied to a `confirmed` phone status returns a non-null href if and only if the number matches `^\+[1-9]\d{6,14}$`, and the href, when present, is exactly `tel:` followed by that number.

**Validates: Requirements 5.1, 5.9**

### Property 7: Call-back action presence matches its exact conditions

For all `Brief`-shaped records, the action list built by `buildSlipView` contains a `call_back` action if and only if `kind` is `REAL`, `callbackAllowed` is `true`, and `phone.status` is `confirmed` with an E.164 number matching the pattern of Property 6.

**Validates: Requirements 5.10**

### Property 8: SCAM never offers a callback path, whatever else is true

For all `Brief`-shaped records with `kind` equal to `SCAM`, the action list built by `buildSlipView` contains no `call_back` action, no `copy_number` action, and `telHref` for that brief's phone status is not rendered as tappable — regardless of what `callbackAllowed`, `phoneTappable` or `phone.status` otherwise hold on that record.

**Validates: Requirements 5.5, 5.11**

### Property 9: Danger state is SCAM if and only if the kind is SCAM

For all `Brief['kind']` values (including `null`, for no selection) and all track statuses, `dangerStateOf` returns `'scam'` if and only if the kind is `'SCAM'`.

**Validates: Requirements 6.1, 6.13**

### Property 10: Caller rule request body carries `snoozeFor` exactly when the rule is `not_now`

For all `RuleFormValues`, `buildCallerRequestBody` returns a body that includes the `snoozeFor` field if and only if `rule === 'not_now'`, and omits `personalGreeting` if and only if it is empty after trimming.

**Validates: Requirements 8.6, 8.15**

### Property 11: Haunt counter is capped, monotonic under elapsed time, and round-trips through its formatter

For all non-negative server `hauntMs` values and non-negative elapsed times: (a) `displayedHauntMs` never exceeds 600000; (b) for a fixed server value, `displayedHauntMs` does not decrease as the elapsed time grows; (c) `formatHauntText` renders `m:ss` with seconds in `00`–`59` and never exceeds `10:00`; (d) parsing the formatted text back to whole seconds equals the input milliseconds rounded down to the nearest second (round-trip).

**Validates: Requirements 9.11, 9.12, 9.18, 9.19, 9.20**

### Property 12: Ghost stack is capped, deduplicated, self-excluding and order-preserving

For all lists of ghost ids, a self id and a set of loaded track ids, `ghostStack` returns at most 5 ids, contains no repeated id, never contains the self id, preserves the relative order of the input list, and omits any id not present in the loaded set.

**Validates: Requirements 10.6, 10.9**

### Property 13: Check-message text validation is total and bounded

For all strings, `validateCheckText` does not throw, and returns either an error code or a trimmed text whose length is between 1 and 4000 characters inclusive.

**Validates: Requirements 11.12**

### Property 14: Every error code maps to a translated key

For all values of `ErrorCode` plus the deck's own `'network'` and `'invalid_response'` codes, `errorKeyFor` returns an `I18nKey` that exists in the i18n table for `en`, `ru` and `tg`.

**Validates: Requirements 15.5, 15.8**

### Property 15: Markup characters in caller-derived text render as text, never as elements

For all strings containing markup-significant characters (`<`, `>`, `&`, `"`, `'`), rendering that string through `setText` into a container element results in the container's `textContent` equalling the original string and the container gaining no new child `Element` nodes.

**Validates: Requirements 16.8, 4.9**

### Note on consolidated properties

Several acceptance criteria describe the same underlying function from different angles and are consolidated above rather than kept as separate properties:

- Requirements 9.11 ("counter reads m:ss from a pure formatter") and 9.18 (formatter bounds) both describe `formatHauntText`; 9.12 and 9.19 both describe the monotonic capping behaviour of `displayedHauntMs`. Property 11 covers all four as one property with four conjuncts, because they are one function's contract, not four independent behaviours.
- Requirements 10.6 and 10.9 both describe `ghostStack`'s invariants (cap, order, dedup, self-exclusion, filtering). Property 12 merges them for the same reason.
- Requirements 8.6 and 8.15 both describe `buildCallerRequestBody`'s conditional-field behaviour; Property 10 states it once, covering `snoozeFor` and `personalGreeting` together since both are "present iff a condition holds" clauses on the same function.
- Requirement 2.3's name-priority rule and 4.4's From-line rule turn out to be the same function used in two places (the Tape_Index caller line and the Slip's From line); Property 1 covers both call sites by covering the shared function `pickCallerName`.
- Requirement 5.10 (call-back presence) and 5.1/5.2 (button/copy-number shown together) are covered once by Property 7, since 5.2 is implied by 5.10: wherever `call_back` is in the action list, `copy_number` is added alongside it by the same branch of `buildSlipView`, so no separate property adds value by re-stating "copy number accompanies call back."
- Requirement 15.5's "maps each `ErrorCode` to one i18n key" and 15.8's "that key exists in all three languages" are the same exhaustiveness claim about one function; Property 14 states it as one property evaluated over the finite `ErrorCode` enum (plus the two deck-local codes), which in practice is run as an exhaustive case list rather than a randomly sampled generator, since the domain is a small closed set.

Criteria assessed as not amenable to property-based testing (visual/aesthetic requirements such as 6.2–6.12's specific colours and offsets, 7.*'s motion-reduction visuals, 17.*'s layout and contrast, and 4.9's "never use `innerHTML`" coding rule) are covered instead by the grep test, example-based DOM tests, and the manual checklist in Testing Strategy.

## Error Handling

- **Network and timeout.** `ApiClient` wraps every `fetch` in a try/catch and an `AbortController` timeout at 15 s (Requirement 15.2). A caught `TypeError` (network failure) or an aborted request both map to `ApiError.code = 'network'`. The shell shows the fixed i18n line "Cannot reach the machine" and leaves existing data on screen (Requirement 15.3) — it does not clear `AppState.tracks`.
- **Invalid response shape.** Each client method validates the parsed JSON against the expected shape (a small hand-written check per type, following the same discipline as the Worker's own `validate.ts`, not a runtime schema library, to keep the bundle small). A mismatch returns `ApiError.code = 'invalid_response'`, shown with the same internal-error line as a network failure (Requirement 15.4).
- **401 anywhere.** Every call site that receives `ApiError.code === 'unauthorized'` calls `shell.returnToPinGate()`, which clears `tracks`, `selectedId` and `selectedDetail` from `AppState` and from the DOM, then shows `PinGate` (Requirement 1.8). This is implemented once, in `shell.ts`'s response-handling wrapper around every `ApiClient` call, not duplicated per call site.
- **429 rate limiting.** The shell reads `ApiError.retryAfterSec` (populated from the `Retry-After` header by the client) and shows the wait time; for the PIN gate specifically, the submit control is disabled until that time passes (Requirement 1.5); for other routes, the shell does not retry the same request before the wait elapses (Requirement 15.7).
- **Optimistic update rollback.** `PATCH /tracks/:id` (mark read/unread) and `DELETE /tracks/:id` are not optimistic at the network layer — the shell waits for the response before mutating `AppState` — but the Tape_Index may show a pending/disabled state on the acted-on row while the request is in flight. On failure the row is simply re-rendered from the unchanged `AppState`, which satisfies Requirements 3.4 and 3.9 ("restore the previous state") without needing a separate rollback path, because nothing was mutated optimistically in the first place. The error line is shown via the same `error-map.ts` mapping as any other failure.
- **Haunt route 409 `not_live`.** Triggers a one-shot `GET /tracks/:id` refresh and the fixed line "The call has already ended" (Requirement 9.10).
- **Clipboard failure.** `navigator.clipboard.writeText` rejecting, or being absent, falls back to selecting the number text in the Slip via `Selection`/`Range` APIs and shows the i18n fallback line (Requirement 5.4). This is DOM-layer behaviour (`slip-view.ts`), not a pure function, since it depends on `navigator` and `window.getSelection`.
- **`speechSynthesis` unavailable.** `dom/shell.ts`'s playback path checks `'speechSynthesis' in window` before use; when absent, or when no voice matches the line's language, it shows the lines as text and the fixed i18n line (Requirement 12.7), never throwing.
- **`AudioContext` unavailable.** `sound/tape-sound.ts`'s `ready()`-equivalent check (ported from `docs/design/tape-sound.js`'s own `ready()` guard) returns early and every exported function becomes a no-op (Requirement 13.7).

## Testing Strategy

### Dual approach

Pure `view/` functions get both property tests (fast-check, ≥100 iterations per Correctness Property, run with `FC_RUNS` the same way `test/core` already does via `test/core/helpers/fc-runs.ts` — the deck's test helpers reuse or mirror that module) and a small number of example tests for the fixed-enum edge cases that a generator would otherwise have to special-case anyway (e.g. one example test per `FilterKey`, one per `ErrorCode`). `dom/` and `sound/` get example-based Vitest tests using `jsdom` (Vitest's default DOM environment), since their behaviour is about wiring and side effects, not universal properties over a large input space.

Each property test is tagged with a comment referencing its design property, in the project's existing style:

```ts
// Feature: owner-deck, Property 7: Call-back action presence matches its exact conditions
test.prop([arbitraryBrief()], { numRuns: RUNS })('call_back appears iff REAL, callbackAllowed, confirmed+valid e164', (brief) => { ... });
```

### Test layout

```
test/web/deck/
  view/
    caller-name.property.test.ts      Property 1
    track-filter.property.test.ts     Property 2, 3
    unread-count.property.test.ts     Property 4
    slip.property.test.ts             Property 5, 6, 7, 8
    danger-state.property.test.ts     Property 9
    rule-form.property.test.ts        Property 10
    haunt.property.test.ts            Property 11
    ghosts.property.test.ts           Property 12
    check-message.property.test.ts   Property 13
    error-map.test.ts                 Property 14 (exhaustive over the enum, see below)
    text-safety.test.ts               supports Property 15, plus looksLikeUrlOrPhone examples
    slip.test.ts                      example tests: specific From/Phone/Language/tick wiring per docs/design/deck.html
    rule-form.test.ts                 example tests: field-level validation messages (8.4, 8.7)
  dom/
    render-text.property.test.ts      Property 15 (jsdom container, arbitrary strings)
    pin-gate.test.ts                  1.2, 1.4, 1.5, 1.6, 1.7, 1.9, 1.10
    tape-index.test.ts                2.*, 3.* DOM wiring, aria-pressed, empty state, "More tape"
    slip-view.test.ts                 4.9, 4.10, 4.13, 5.3, 5.4, 5.7 DOM wiring, aria-live, focus
    rule-form-dom.test.ts             8.1, 8.3, 8.9, 8.13 DOM wiring
    live-poller.test.ts               9.1-9.5, backoff and visibility behaviour with fake timers
    check-message-dom.test.ts         11.1-11.3, 11.6-11.9 DOM wiring
    settings-dom.test.ts              14.* DOM wiring
    shell.test.ts                     401-anywhere-returns-to-gate (1.8), idle timeout (16.7)
  sound/
    tape-sound.test.ts                13.2, 13.7 gesture-gating and AudioContext-absent no-op
  grep.test.ts                        16.3, 18.3 (no DOM/fetch/Date.now/etc. in view/)
  i18n-keys.test.ts                   every I18nKey added by the deck exists in en/ru/tg (shared table check)
```

`error-map.test.ts` runs Property 14 as an exhaustive loop over the fixed `ErrorCode` union (plus `'network'`, `'invalid_response'`) rather than through fast-check's random sampling, since the domain is a small closed enum where exhaustive coverage is both correct and cheaper than configuring a generator to hit every case reliably; this is noted inline in the test file referencing Property 14 so the design-to-test mapping stays traceable.

### Fixtures and generators

`test/web/deck/helpers/arbitraries.ts` provides fast-check arbitraries for `Brief`, `TrackSummary`, `PhoneStatus` and `RuleFormValues`, following the pattern already established by `test/core/helpers/classifier-arbitraries.ts` and `phone-arbitraries.ts` (reused or mirrored rather than reinvented — the `Brief` shape is identical since it is the same core type). Invented data only, in the existing style (e.g. `+992 90 000 0000`), per Requirement 18.5.

### What a test can't see

A manual checklist (Requirement 18.9) covers what no automated test checks: the actual look of each `Danger_State` against `docs/design/deck.html` side by side, `prefers-reduced-motion` toggled in a real browser, the Tape_Sound output audibly, and layout at 320px/520px/900px breakpoints on a real device or responsive-mode browser.

### Build and type checks

`npm run check` (already defined in `package.json`) gains the deck's Vitest project the same way `vitest.config.ts` already splits `core`/`worker` projects — the deck's tests join the `core`-style Node project since `jsdom` is a Vitest environment flag, not a separate runtime binding like the `worker` project's Miniflare pool. `tsc --noEmit` already runs under `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` (Requirement 18.10) via the existing root `tsconfig.json`, extended to include `src/web/deck/**/*` and `test/web/deck/**/*`.
