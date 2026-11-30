# Implementation Plan: Owner Deck

## Overview

The deck is built in plain TypeScript with Vite under `src/web/deck/`. The design uses TypeScript, so no language choice is needed.

Each sub-task has an id (D01, D02, ...) and touches exactly one file. A task marked `(test)` comes before the `(impl)` task it covers. The order is: setup, shared types and i18n, pure View_Model, Api_Client, sound, styles, thin DOM shell, wiring. Pure logic is finished and tested before any DOM code is written. Property tests use Vitest and fast-check, with run counts from `FC_RUNS`. Test data is invented, in the `+992 90 000 0000` style.

Test sub-tasks are not marked optional, because Requirement 18.7 asks for the tests and 18.8 asks for each test task to come before its implementation.

The design has no property for look, fonts or sounds. Requirement 18.9 covers those with a manual browser checklist, which is not a coding task and is not listed here. The self-hosted WOFF2 font files (Requirement 6.12) are binary assets, so D59 only declares the `@font-face` rules for them.

## Tasks

- [ ] 1. Project setup
  - [x] 1.1 D01 (impl) Add the deck test files to the Vitest config in `vitest.config.ts`
    - Include `test/web/deck/**/*.test.ts` in the core-style Node project
    - Use the `jsdom` environment for `test/web/deck/dom/**` and `test/web/deck/sound/**`
    - _Requirements: 18.5, 18.6_

  - [x] 1.2 D02 (impl) Include the deck in `tsconfig.json`
    - Add `src/web/deck/**/*` and `test/web/deck/**/*`
    - Keep `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes` on
    - _Requirements: 18.10_

  - [x] 1.3 D03 (test) Write `test/web/deck/grep.test.ts`
    - Fail on `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval(`, `new Function`, `localStorage`, `sessionStorage` and `console.` anywhere under `src/web/deck/`
    - Fail on DOM types, `fetch`, `Date.now`, `performance.now` and `Math.random` under `src/web/deck/view/`
    - Fail on `fetch` outside `src/web/deck/api/`, and on any inline `style` attribute or `<style>` block in `deck.html`
    - _Requirements: 16.3, 18.3, 6.11_

  - [x] 1.4 D04 (impl) Write `test/web/deck/helpers/arbitraries.ts`
    - fast-check arbitraries for `Brief`, `TrackSummary`, `PhoneStatus` and `RuleFormValues`
    - Reuse or mirror `test/core/helpers/classifier-arbitraries.ts`, `phone-arbitraries.ts` and `fc-runs.ts`
    - Invented data only
    - _Requirements: 18.5_

- [ ] 2. Shared types and i18n
  - [x] 2.1 D05 (test) Write `test/web/deck/i18n-keys.test.ts`
    - Every `deck_*` key and every key from `errorKeyFor` exists in the en, ru and tg tables
    - _Requirements: 14.9, 15.8_

  - [x] 2.2 D06 (impl) Add the deck keys to `src/shared/i18n/keys.ts`
    - Add `deck_*` keys for the PIN gate, filters, Slip fields, ticks, stamp, rule form, settings, check panel, error lines, playback lines and `deck_haunt_counter` with the `{time}` placeholder
    - If `src/shared/i18n/` does not exist yet, create the minimal table shape the call-page design describes
    - _Requirements: 14.9, 18.2_

  - [x] 2.3 D07 (impl) Add English strings in `src/shared/i18n/en.ts`
    - _Requirements: 14.9_

  - [x] 2.4 D08 (impl) Add Russian strings in `src/shared/i18n/ru.ts`
    - Mark each string written without a native speaker with `TODO(native review)`
    - _Requirements: 14.9_

  - [x] 2.5 D09 (impl) Add Tajik strings in `src/shared/i18n/tg.ts`
    - Mark each string written without a native speaker with `TODO(native review)`
    - _Requirements: 14.9_

  - [x] 2.6 D10 (impl) Write `src/web/deck/api/types.ts`
    - Re-export `TrackSummary`, `TrackDetail`, `Settings`, `CallerRecord`, `LiveInfo`, `ErrorCode` from `src/shared/api.ts` and `Brief`, `PhoneStatus`, `SpeakSpec`, `Lang`, `CallerRule` from `src/core`
    - Define no second copy of any of them
    - _Requirements: 18.4_

- [ ] 3. View_Model (pure)
  - [x] 3.1 D11 (test) Write `test/web/deck/view/caller-name.property.test.ts`
    - **Property 1: Caller name priority and provenance**
    - **Validates: Requirements 2.3, 4.4**

  - [x] 3.2 D12 (impl) Write `src/web/deck/view/caller-name.ts`
    - `pickCallerName(ownerName, briefCallerName, unknownText)`
    - _Requirements: 2.3, 4.4_

  - [x] 3.3 D13 (test) Write `test/web/deck/view/track-filter.property.test.ts`
    - **Property 2: Track query is always API-acceptable**
    - **Property 3: Filtering by kind is exact, order-preserving and complete**
    - Add one example test per `FilterKey`
    - **Validates: Requirements 2.6, 2.13**

  - [x] 3.4 D14 (impl) Write `src/web/deck/view/track-filter.ts`
    - `buildTracksQuery`, `filterByKind`, `FilterKey`, `TracksQuery`
    - _Requirements: 2.4, 2.5, 2.6, 2.13_

  - [x] 3.5 D15 (test) Write `test/web/deck/view/unread-count.property.test.ts`
    - **Property 4: Unread count is capped and exact**
    - Add examples for `formatCounterDigits` such as 0, 7, 999 and 1200
    - **Validates: Requirements 3.1, 3.10**

  - [x] 3.6 D16 (impl) Write `src/web/deck/view/unread-count.ts`
    - `unreadCount`, `formatCounterDigits`
    - _Requirements: 3.1, 3.10_

  - [x] 3.7 D17 (test) Write `test/web/deck/view/danger-state.property.test.ts`
    - **Property 9: Danger state is SCAM if and only if the kind is SCAM**
    - Add examples for live, classifying, UNCLASSIFIED and no selection
    - **Validates: Requirements 6.1, 6.13**

  - [x] 3.8 D18 (impl) Write `src/web/deck/view/danger-state.ts`
    - `dangerStateOf(kind, trackStatus)`
    - _Requirements: 6.1, 6.13_

  - [x] 3.9 D19 (test) Write `test/web/deck/view/text-safety.test.ts`
    - Example tests for `looksLikeUrlOrPhone` with URLs, phone-like text and plain text
    - _Requirements: 4.10, 16.8_

  - [x] 3.10 D20 (impl) Write `src/web/deck/view/text-safety.ts`
    - `looksLikeUrlOrPhone`, used only to decide not to linkify
    - _Requirements: 4.10_

  - [x] 3.11 D21 (test) Write `test/web/deck/view/slip.property.test.ts`
    - **Property 5: Slip view totality and non-empty core lines**
    - **Property 6: `tel:` href only for valid E.164-shaped numbers**
    - **Property 7: Call-back action presence matches its exact conditions**
    - **Property 8: SCAM never offers a callback path, whatever else is true**
    - Add examples for the From, Phone and Language lines, the ticks, the UNCLASSIFIED reason line, the haunt line and the SCAM Reason_Line-first order
    - **Validates: Requirements 4.2, 4.3, 4.4, 4.5, 4.6, 4.11, 4.14, 5.1, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11, 6.5**

  - [x] 3.12 D22 (impl) Write `src/web/deck/view/slip.ts`
    - `buildSlipView`, `telHref`, `phoneLine` and `actionList`, using `pickCallerName`, `dangerStateOf` and `looksLikeUrlOrPhone`
    - Keep the file under 200 lines
    - _Requirements: 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.11, 4.12, 5.1, 5.2, 5.5, 5.6, 5.7, 5.8, 5.9, 5.10, 5.11_

  - [x] 3.13 D23 (test) Write `test/web/deck/view/rule-form.property.test.ts`
    - **Property 10: Caller rule request body carries `snoozeFor` exactly when the rule is `not_now`**
    - Add examples for name length 1 to 60, greeting length 200, and `not_now` without a snooze choice
    - **Validates: Requirements 8.4, 8.6, 8.7, 8.15**

  - [x] 3.14 D24 (impl) Write `src/web/deck/view/rule-form.ts`
    - `buildCallerRequestBody`, `validateRuleForm`, `RuleFormValues`, `FieldError`
    - _Requirements: 8.3, 8.4, 8.6, 8.7, 8.15_

  - [x] 3.15 D25 (test) Write `test/web/deck/view/haunt.property.test.ts`
    - **Property 11: Haunt counter is capped, monotonic under elapsed time, and round-trips through its formatter**
    - **Validates: Requirements 9.11, 9.12, 9.18, 9.19, 9.20**

  - [x] 3.16 D26 (impl) Write `src/web/deck/view/haunt.ts`
    - `displayedHauntMs` (cap 600 000), `formatHauntText`, `parseFormattedSeconds`
    - _Requirements: 9.11, 9.12, 9.18, 9.19, 9.20_

  - [x] 3.17 D27 (test) Write `test/web/deck/view/ghosts.property.test.ts`
    - **Property 12: Ghost stack is capped, deduplicated, self-excluding and order-preserving**
    - **Validates: Requirements 10.6, 10.9**

  - [x] 3.18 D28 (impl) Write `src/web/deck/view/ghosts.ts`
    - `ghostStack(ghostIds, selfId, loadedIds)`
    - _Requirements: 10.1, 10.6, 10.9_

  - [x] 3.19 D29 (test) Write `test/web/deck/view/check-message.property.test.ts`
    - **Property 13: Check-message text validation is total and bounded**
    - Add examples for empty, whitespace only, 4000 and 4001 characters
    - **Validates: Requirements 11.2, 11.12**

  - [x] 3.20 D30 (impl) Write `src/web/deck/view/check-message.ts`
    - `validateCheckText`
    - _Requirements: 11.2, 11.12_

  - [x] 3.21 D31 (test) Write `test/web/deck/view/error-map.test.ts`
    - **Property 14: Every error code maps to a translated key**
    - Run it as an exhaustive loop over every `ErrorCode` plus `network` and `invalid_response`, not through fast-check
    - **Validates: Requirements 15.5, 15.8**

  - [x] 3.22 D32 (impl) Write `src/web/deck/view/error-map.ts`
    - `errorKeyFor`
    - _Requirements: 15.5, 15.8_

- [ ] 4. Api_Client
  - [x] 4.1 D33 (test) Write `test/web/deck/api/validate.test.ts`
    - Valid and invalid JSON for each response type, including missing fields and wrong types
    - _Requirements: 15.4_

  - [x] 4.2 D34 (impl) Write `src/web/deck/api/validate.ts`
    - One small hand-written validator per response type, no runtime schema library
    - _Requirements: 15.4_

  - [x] 4.3 D35 (test) Write `test/web/deck/api/client.test.ts`
    - Use a fake `fetch`
    - Check paths, methods and bodies of every owner route, a `Result` for 4xx, 5xx, network error and timeout (15 s, fake timers), `retryAfterSec` from `Retry-After`, and that the server `message` text is never exposed
    - Check that only `/api/owner/` same-origin paths are requested
    - _Requirements: 1.3, 1.9, 15.1, 15.2, 15.4, 15.5, 16.2_

  - [x] 4.4 D36 (impl) Write `src/web/deck/api/client.ts`
    - `ApiClient` with one function per owner route, using `validate.ts`
    - Never throws, and returns `Result<T, ApiError>`
    - _Requirements: 1.3, 1.9, 15.1, 15.2, 15.4, 15.5, 16.2_

- [ ] 5. Tape_Sound
  - [x] 5.1 D37 (test) Write `test/web/deck/sound/tape-sound.test.ts`
    - Use a fake `AudioContext`
    - No context is created before the first gesture, every function is a no-op when `AudioContext` is `undefined`, and `startHiss(true)` starts the possessed drone
    - _Requirements: 13.2, 13.7, 13.8_

  - [x] 5.2 D38 (impl) Write `src/web/deck/sound/tape-sound.ts`
    - Typed port of `docs/design/tape-sound.js`: `createTapeSound(window)` with `clunk`, `beep`, `startHiss`, `stopHiss` and `say`
    - No audio file
    - _Requirements: 13.1, 13.2, 13.7, 13.8, 12.4_

- [ ] 6. Checkpoint - View_Model, Api_Client and sound
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 7. Styles
  - [ ] 7.1 D39 (impl) Write `src/web/deck/styles/tokens.css`
    - Colour, spacing and type tokens from `docs/design/deck.html`
    - Text contrast at least 4.5:1, Reason_Line at least 7:1
    - _Requirements: 6.6, 17.4_

  - [ ] 7.2 D40 (impl) Write `src/web/deck/styles/base.css`
    - Reset, layout, `@font-face` for Michroma, Instrument Sans and Special Elite from `../fonts/`
    - Keys at least 48 by 48 px, focus ring at least 3 px, no horizontal scroll at 320 px
    - _Requirements: 6.12, 17.1, 17.2, 17.5_

  - [ ] 7.3 D41 (impl) Write `src/web/deck/styles/machine.css`
    - Cassette, reels, LED, counter, keys and Dymo labels for REAL, SALES, SCAM and UNCLASSIFIED
    - _Requirements: 2.2, 3.1, 17.8_

  - [ ] 7.4 D42 (impl) Write `src/web/deck/styles/slip.css`
    - Slip, ticks, Call_Back_Button (at least 48 px high), stamp, Haunt counter and the 900 px and 520 px breakpoints
    - _Requirements: 4.3, 5.12, 6.9, 6.10_

  - [ ] 7.5 D43 (impl) Write `src/web/deck/styles/states.css`
    - Rules keyed on `body[data-state="real" | "sales" | "scam"]` for all Possessed_Effects, the 900 ms and 260 ms transitions, and the Reason_Line left unanimated, unblurred and fully opaque
    - Ghost stack offsets
    - _Requirements: 6.2, 6.3, 6.4, 6.5, 6.7, 6.8, 10.1, 10.2_

  - [ ] 7.6 D44 (impl) Write `src/web/deck/styles/motion.css`
    - `@media (prefers-reduced-motion: reduce)` that stops all animation and transitions and shows the Static_Equivalents for scam and sales
    - _Requirements: 7.1, 7.2, 7.3, 7.5, 7.6, 7.7, 10.7_

- [ ] 8. DOM shell (thin)
  - [ ] 8.1 D45 (test) Write `test/web/deck/dom/render-text.property.test.ts`
    - **Property 15: Markup characters in caller-derived text render as text, never as elements**
    - Use a jsdom container and arbitrary strings that include `<`, `>`, `&`, `"` and `'`
    - **Validates: Requirements 16.8, 4.9**

  - [ ] 8.2 D46 (impl) Write `src/web/deck/dom/render-text.ts`
    - `setText(el, value)` with `textContent` only
    - _Requirements: 4.9, 16.3_

  - [ ] 8.3 D47 (impl) Write `src/web/deck/dom/focus.ts`
    - Focus helpers for the Slip heading and input fields
    - Move focus to the Slip heading only when the owner selected the Track
    - _Requirements: 4.13, 17.1_

  - [ ] 8.4 D48 (test) Write `test/web/deck/dom/pin-gate.test.ts`
    - Check that no data is rendered while gated, the fixed 401 message, the 429 wait with the submit disabled, 6 to 12 digit validation before any request, `type="password"`, and that the input is cleared after every submit
    - _Requirements: 1.2, 1.4, 1.5, 1.6, 1.7, 1.10_

  - [ ] 8.5 D49 (impl) Write `src/web/deck/dom/pin-gate.ts`
    - _Requirements: 1.2, 1.3, 1.4, 1.5, 1.6, 1.7_

  - [ ] 8.6 D50 (test) Write `test/web/deck/dom/tape-index.test.ts`
    - Check the filter keys with `aria-pressed`, Live, Sorting, unread and haunted markers with text, the empty state, the "More tape" key, Dymo label text, `aria-busy` while loading, ghost stack and "Call {n}" text, repeat-count line, and one `<button>` per track
    - _Requirements: 2.1, 2.2, 2.4, 2.7, 2.8, 2.9, 2.10, 2.11, 2.12, 8.13, 9.15, 10.1, 10.4, 10.5, 15.6, 17.8_

  - [ ] 8.7 D51 (impl) Write `src/web/deck/dom/tape-index.ts`
    - _Requirements: 2.1, 2.2, 2.4, 2.7, 2.8, 2.9, 2.10, 2.11, 2.12, 3.1, 10.1, 10.3, 10.4, 10.5_

  - [ ] 8.8 D52 (test) Write `test/web/deck/dom/slip-view.test.ts`
    - Check that caller text is written as text, no anchor or `tel:` is made for text in the message, the Call_Back_Button and Copy number are shown only when the SlipView lists them, the clipboard fallback selects the number, the transcript toggle and the auto-transcribed note, the Haunt keys and counter, `aria-live`, and the stamp text
    - _Requirements: 4.7, 4.8, 4.9, 4.10, 4.13, 5.2, 5.3, 5.4, 5.5, 5.12, 9.6, 9.7, 9.8, 9.9_

  - [ ] 8.9 D53 (impl) Write `src/web/deck/dom/slip-view.ts`
    - Render a `SlipView` and decide nothing on its own
    - _Requirements: 4.1, 4.7, 4.8, 4.9, 4.10, 4.13, 5.2, 5.3, 5.4, 5.5, 9.6, 9.7, 9.8, 9.9_

  - [ ] 8.10 D54 (test) Write `test/web/deck/dom/rule-form-dom.test.ts`
    - Check the five rules with help text, the snooze choices that appear only for `not_now`, the live greeting count, field errors that block the request, the Callers panel, and the "Snooze ended" display
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.7, 8.9, 8.12, 8.14_

  - [ ] 8.11 D55 (impl) Write `src/web/deck/dom/rule-form-dom.ts`
    - Rule form and Callers panel
    - _Requirements: 8.1, 8.2, 8.3, 8.5, 8.8, 8.9, 8.10, 8.11, 8.12, 8.14_

  - [ ] 8.12 D56 (test) Write `test/web/deck/dom/settings-dom.test.ts`
    - Check `HH:MM` and time zone validation, the read-only retention text, the quiet-hours and Haunt notes, and that a 400 keeps the form values
    - _Requirements: 14.2, 14.4, 14.5, 14.6, 14.7, 14.8_

  - [ ] 8.13 D57 (impl) Write `src/web/deck/dom/settings-dom.ts`
    - Settings panel, including "Erase all tapes" with typed confirmation
    - _Requirements: 3.8, 14.2, 14.3, 14.4, 14.5, 14.6, 14.7, 14.8_

  - [ ] 8.14 D58 (test) Write `test/web/deck/dom/check-message-dom.test.ts`
    - Check that the Check key is disabled when empty, over the limit or pending, the text is kept on 429, 503 and 400, the text is cleared on success, and the pasted text is rendered as text
    - _Requirements: 11.1, 11.2, 11.3, 11.6, 11.7, 11.8, 11.9, 11.11_

  - [ ] 8.15 D59 (impl) Write `src/web/deck/dom/check-message-dom.ts`
    - _Requirements: 11.1, 11.2, 11.3, 11.4, 11.6, 11.7, 11.8, 11.9_

  - [ ] 8.16 D60 (test) Write `test/web/deck/dom/live-poller.test.ts`
    - Use fake timers
    - Check a 4 s interval only while a track is live, pause while the document is hidden with an immediate request on return, doubling to 30 s on failure and a reset after success, and the beep once per new live track
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 13.5_

  - [ ] 8.17 D61 (impl) Write `src/web/deck/dom/live-poller.ts`
    - _Requirements: 9.1, 9.2, 9.3, 9.4, 9.5, 9.13_

  - [ ] 8.18 D62 (test) Write `test/web/deck/dom/shell.test.ts`
    - Check that a 401 from any call clears all track data and shows the PIN gate, the network error line while data stays on screen, delete confirmation and next-track selection, mark-as-read rollback, a 429 that is not retried before `Retry-After`, `speechSynthesis` missing shows lines as text, and the Skip wrap-around
    - _Requirements: 1.8, 3.2, 3.4, 3.5, 3.6, 3.7, 3.9, 12.7, 12.9, 15.3, 15.7, 16.7_

  - [ ] 8.19 D63 (impl) Write `src/web/deck/dom/shell.ts`
    - Composition root with one `AppState`, a response wrapper that handles 401 once, `data-state` on the body, play, skip and erase keys, the sound key, `document.documentElement.lang`, and the `aria-live` announcements
    - Call the view functions on every render and decide nothing itself
    - _Requirements: 1.1, 1.8, 3.2, 3.3, 3.5, 3.6, 3.7, 6.1, 9.5, 9.14, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.8, 12.9, 13.3, 13.4, 13.6, 14.1, 17.6, 17.7_

- [ ] 9. Checkpoint - DOM shell
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 10. Wiring
  - [ ] 10.1 D64 (impl) Write `src/web/deck/deck.html`
    - Markup shape and class names from `docs/design/deck.html`, with `<meta name="referrer" content="no-referrer">` and `<meta name="robots" content="noindex">`
    - Link the CSS files and `main.ts`, with no inline script or style
    - _Requirements: 16.1, 16.4, 16.5, 17.3, 18.1_

  - [ ] 10.2 D65 (impl) Write `src/web/deck/main.ts`
    - Import the CSS files, create the Api_Client, Tape_Sound and Deck_Shell, and boot the shell
    - _Requirements: 1.1, 18.1_

  - [ ] 10.3 D66 (impl) Add the deck entry page to `vite.config.ts`
    - Add `src/web/deck/deck.html` as its own entry
    - Make sure the build adds no third-party host
    - _Requirements: 18.1, 6.12_

- [ ] 11. Final checkpoint - Ensure all tests pass
  - Ensure all tests pass, run `npm run check`, and ask the user if questions arise.

## Notes

- Each sub-task has an id (D01 to D66) and writes one file. A `(test)` task comes before its `(impl)` task.
- Tests are required (not marked `*`), because Requirements 18.5 to 18.8 ask for them.
- Every Correctness Property (1 to 15) has its own test sub-task. Property 14 is an exhaustive loop, not a fast-check run.
- The manual checklist of Requirement 18.9 (the look of each Danger_State, reduced motion, sounds, phone layout) is run by a person in a browser.
- This workflow only plans the work. The tasks are not run here.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "1.2"] },
    { "id": 1, "tasks": ["1.3", "1.4", "2.1", "2.2"] },
    { "id": 2, "tasks": ["2.3", "2.4", "2.5", "2.6"] },
    { "id": 3, "tasks": ["3.1", "3.3", "3.5", "3.7", "3.9", "3.11", "3.13", "3.15", "3.17", "3.19", "3.21", "4.1", "4.3", "5.1"] },
    { "id": 4, "tasks": ["3.2", "3.4", "3.6", "3.8", "3.10", "3.14", "3.16", "3.18", "3.20", "3.22", "4.2", "5.2"] },
    { "id": 5, "tasks": ["3.12", "4.4"] },
    { "id": 6, "tasks": ["6"] },
    { "id": 7, "tasks": ["7.1", "7.2", "7.3", "7.4", "7.5", "7.6", "8.1", "8.4", "8.6", "8.8", "8.10", "8.12", "8.14", "8.16", "8.18"] },
    { "id": 8, "tasks": ["8.2", "8.3"] },
    { "id": 9, "tasks": ["8.5", "8.7", "8.9", "8.11", "8.13", "8.15", "8.17"] },
    { "id": 10, "tasks": ["8.19"] },
    { "id": 11, "tasks": ["9"] },
    { "id": 12, "tasks": ["10.1", "10.2", "10.3"] },
    { "id": 13, "tasks": ["11"] }
  ]
}
```
