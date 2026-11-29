# Requirements Document

## Introduction

The owner deck is the private side of Answering Machine. It is drawn as a 1980s cassette answering machine on a green leather desk pad. Each message is a track on the tape. The owner opens the deck at the private link `/d/<token>`, enters a PIN, and sees a list of tracks, a pink "While you were out" slip for the selected track, and controls for what to do next.

The deck is the visual contract of the product: the more dangerous the call, the creepier the deck looks. A SCAM track darkens the room, bleeds the red LED, chews the tape, burns the edges of the slip and stamps "Do not call back". The reason line stays perfectly sharp.

Scope of this spec:

- The deck page in plain TypeScript and Vite (no UI framework), in `src/web/deck/`. View logic is pure and tested first with Vitest (and fast-check where a property fits). DOM code is thin.
- The PIN gate, the track list with filters, mark as read, delete, the brief slip, the Call back and Copy number actions, "Do not call back", per-caller rules, the live Haunt counter, "Check a message" with pasted text, repeat-scammer ghost tracks, tape sounds, and `prefers-reduced-motion`.

Out of scope (covered elsewhere or later): the Worker and D1 (`.kiro/specs/worker-api`), the pure core (`src/core/`), the call page, prompt wording, recording the owner's Tajik greeting clip, uploading a voice message to "Check a message", changing the PIN or the link, and the privacy text page.

Sources: `BRIEF.md` (Owner side, Check a message, Who gets through, People you know but not now, Haunt the scammer, Look), `.kiro/steering/` (`tech.md`, `voice.md`, `privacy.md`), `.kiro/specs/worker-api/` (owner routes and shared types in `src/shared/api.ts`), `src/core/classifier/brief.ts` (`Brief`, `buildBrief`), `docs/design/deck.html` (visual reference, followed closely) and `docs/design/tape-sound.js` (sounds).

Decisions taken in this document, to confirm in review:

- **Brief source.** The Worker calls `buildBrief` when it classifies a call and returns the `Brief` in `TrackSummary.brief` and `TrackDetail.brief`. The deck does not call `buildBrief` itself, because it has no `CallFacts`. The deck derives its slip from that `Brief` with a pure function. If the deck must call `buildBrief` in the browser, the worker-api contract has to expose `CallFacts`.
- **Filters.** The filter offers All, Real, Sales and Scam, plus Unsorted for `UNCLASSIFIED` tracks, so a track the classifier failed on is never hidden.
- **Message counter.** The counter digits on the deck show the number of unread tracks, from 000 to 999.
- **Key mapping.** The three keys of `deck.html` map to: Play message plays the machine's side of the selected track, Skip selects the next track in the list, Erase deletes the selected track after confirmation.
- **Haunt counter format.** The counter reads "You wasted m:ss of a scammer's time" (for example "6:12"). `BRIEF.md` writes "6 min 12 s". The i18n template decides the final wording and both are built from the same minutes and seconds.
- **Inline styles.** The worker-api CSP sets `style-src 'self'`. The deck ships its CSS as a file and sets no inline `style` attribute or `<style>` block. Dynamic values (danger level) use `data-*` attributes and class names.

## Glossary

- **Deck**: the owner's single-page web app served at `/d/<token>`, built with Vite from `src/web/deck/`.
- **Deck_Shell**: the thin DOM layer of the Deck. It reads and writes the DOM, calls the Api_Client, runs timers and plays sounds. It holds no decision logic.
- **View_Model**: the pure functions in `src/web/deck/view/` that turn API data into plain objects the Deck_Shell renders. They use no DOM, no clock reads, no `fetch` and no randomness. Time comes in as an argument.
- **Api_Client**: the module that calls the owner routes of the Worker with `fetch`, and returns `Result` values. It is the only module in the Deck that calls `fetch`.
- **Owner_API**: the routes under `/api/owner/*` defined in `.kiro/specs/worker-api`.
- **Track**: one message on the tape, a `TrackSummary` or `TrackDetail` from the Owner_API.
- **Brief**: the `Brief` object from `src/core/classifier/brief.ts`, built by `buildBrief` in the Worker and returned inside a Track.
- **Slip**: the pink "While you were out" message slip that shows the Brief of the selected Track.
- **Tape_Index**: the list of Tracks under the cassette, drawn as Dymo labels.
- **Dymo_Label**: the embossed label tape on a Track: black for REAL, grey for SALES, red and torn for SCAM, and an outlined neutral label for UNCLASSIFIED.
- **Kind**: the Brief `kind`: `REAL`, `SALES`, `SCAM` or `UNCLASSIFIED`.
- **Danger_State**: the visual state of the Deck for the selected Track: `calm` (REAL, UNCLASSIFIED, or no selection), `dull` (SALES) or `possessed` (SCAM). It is set as `data-state` on the body: `real`, `sales` or `scam`.
- **Possessed_Effects**: the SCAM visuals: darkened room, bleeding red LED, chewed tape, torn cassette label, burnt Slip edges, ghost copies, and the "Do not call back" stamp.
- **Static_Equivalent**: the non-animated version of an effect, used when `prefers-reduced-motion: reduce` is set. It keeps the meaning (a torn label, a red frame, a stamp) and drops the motion.
- **Reason_Line**: the one-sentence `reason` of the Brief, shown on a SCAM Slip above the other fields.
- **Call_Back_Button**: the large `tel:` link on the Slip.
- **Rule**: a caller rule of the core: `answer`, `ignore`, `haunt`, `not_now` or `never`.
- **Caller_Record**: the `CallerRecord` object of the Owner_API: an owner-given name plus a Rule, snooze, personal greeting and Haunt setting.
- **Haunt_Counter**: the live "You wasted m:ss of a scammer's time" display for a call in Haunt.
- **Ghost_Track**: an earlier Track from the same device, drawn stacked behind a newer Track. Ids come from `ghostIds`.
- **Live_Poller**: the Deck_Shell timer that calls `GET /api/owner/live` while at least one call is live.
- **Tape_Sound**: the typed Web Audio module ported from `docs/design/tape-sound.js` (clunk, beep, hiss, possessed hiss, machine voice).
- **PIN_Gate**: the login screen shown when the Owner_API answers 401.
- **Owner_Language**: `Settings.ownerLang`: `en`, `ru` or `tg`. All Deck strings come from the i18n table in that language.

## Requirements

### Requirement 1: PIN gate

**User Story:** As the owner, I want the deck to ask for my PIN before it shows anything, so that nobody who finds the link can read my transcripts.

#### Acceptance Criteria

1. WHEN the Deck loads, THE Deck_Shell SHALL read the link token from the last segment of `location.pathname` and request `GET /api/owner/settings` to test for a session.
2. WHILE the Owner_API answers 401 `unauthorized`, THE Deck_Shell SHALL show the PIN_Gate and SHALL render no Track, Brief or transcript data.
3. WHEN the owner submits a PIN, THE Api_Client SHALL post `{ link, pin }` to `/api/owner/login` and THE Deck_Shell SHALL load the Tape_Index after a 200 response.
4. IF the login response is 401, THEN THE PIN_Gate SHALL show one fixed message that does not say whether the link or the PIN was wrong.
5. IF the login response is 429, THEN THE PIN_Gate SHALL show the wait time from the `Retry-After` header and SHALL disable the submit key until that time has passed.
6. THE PIN_Gate SHALL accept only 6 to 12 digits, SHALL mark the input as a password field, and SHALL reject any other value before a request is sent.
7. THE Deck SHALL keep the PIN only in the input element, and SHALL clear the input after every submit.
8. WHEN any later Owner_API response is 401, THE Deck_Shell SHALL return to the PIN_Gate and SHALL clear all rendered Track data from the DOM.
9. WHEN the owner activates the Logout key, THE Api_Client SHALL post to `/api/owner/logout` and THE Deck_Shell SHALL show the PIN_Gate.
10. THE Deck SHALL write no PIN, link token or Track data to `localStorage`, `sessionStorage`, cookies set by script, or the console.

### Requirement 2: Tape index and filters

**User Story:** As the owner, I want my messages listed as Dymo-labelled tracks that I can filter by type, so that I can find a buyer among the spam in seconds.

#### Acceptance Criteria

1. WHEN the Deck has a session, THE Api_Client SHALL request `GET /api/owner/tracks` and THE Tape_Index SHALL list the returned Tracks newest first, in the order the Owner_API returns them.
2. THE Tape_Index SHALL draw each Track with its Dymo_Label, the caller line, the one-line summary and the time, as in `docs/design/deck.html`.
3. THE View_Model SHALL pick the caller line in this order: the owner-given `caller.name`, then `brief.callerName`, then the i18n string "Unknown caller". THE Deck SHALL mark a name that came from `brief.callerName` as "heard", so that a model-written name is never shown as the owner's own.
4. THE Tape_Index SHALL provide the filter keys All, Real, Sales, Scam and Unsorted, with the active key marked by `aria-pressed="true"`.
5. WHEN the owner activates a filter key, THE Api_Client SHALL request the Tracks with the matching `kind` query value, and THE Tape_Index SHALL replace its list with the result.
6. THE View_Model SHALL build the query string for a filter and a page cursor with a pure function. FOR ALL filters and cursors, THE function SHALL produce a query that the Owner_API accepts (`kind` among `REAL`, `SALES`, `SCAM`, `UNCLASSIFIED` or absent, `limit` between 1 and 100, `cursor` only when present).
7. WHEN the response carries a `nextCursor`, THE Tape_Index SHALL show a "More tape" key that requests the next page and appends the result without repeating a Track.
8. WHILE a Track has `status` `live`, THE Tape_Index SHALL show a "Live" marker on its Dymo_Label and SHALL not show a Kind.
9. WHILE a Track has `status` `classifying`, THE Tape_Index SHALL show a "Sorting" marker in place of a Kind.
10. WHERE a Track has `read` equal to false, THE Tape_Index SHALL mark it as unread with a visible marker and an accessible text, not by colour alone.
11. WHEN a filter returns no Tracks, THE Tape_Index SHALL show one i18n line that says the tape is empty for that filter.
12. THE Tape_Index SHALL render each Track as one `<button>` with `aria-pressed` for the selected Track, and SHALL be operable with the keyboard.
13. FOR ALL lists of Tracks and filter values, THE View_Model filter function applied to a list SHALL return only Tracks of the requested Kind, SHALL keep the input order, and SHALL return every matching Track exactly once (used when merging pages and live updates).

### Requirement 3: Message counter, mark as read and delete

**User Story:** As the owner, I want to see how many messages are unread, mark them read, and erase the ones I do not need, so that the tape stays tidy.

#### Acceptance Criteria

1. THE Deck SHALL show a counter of three digits with the number of unread Tracks, capped at 999, and SHALL set the `aria-label` of the counter to the same number in words from the i18n table.
2. WHEN the owner selects a Track whose `read` is false, THE Api_Client SHALL send `PATCH /api/owner/tracks/:id` with `{ "read": true }` after the Slip is shown.
3. WHEN the owner activates "Mark as unread" on a read Track, THE Api_Client SHALL send `PATCH` with `{ "read": false }`.
4. IF the `PATCH` request fails, THEN THE Deck_Shell SHALL restore the previous read state of the Track and SHALL show the error line for that failure.
5. WHEN the owner activates the Erase key, THE Deck_Shell SHALL ask for confirmation with a dialog that names the Track (caller line and time).
6. WHEN the owner confirms, THE Api_Client SHALL send `DELETE /api/owner/tracks/:id`, and THE Tape_Index SHALL remove the Track and its Ghost_Tracks reference after a 204 response.
7. WHEN a Track is deleted, THE Deck_Shell SHALL select the next Track in the list, or show the empty state when none remains.
8. WHEN the owner activates "Erase all tapes" in the settings panel, THE Deck_Shell SHALL ask for confirmation that requires typing the word shown in the i18n table, and SHALL then send `DELETE /api/owner/tracks` with `{ "confirm": "delete-all" }`.
9. IF a delete request fails, THEN THE Deck_Shell SHALL keep the Track in the list and SHALL show the error line for that failure.
10. THE View_Model unread-count function SHALL return a value from 0 to 999. FOR ALL lists of Tracks, THE value SHALL equal the number of Tracks with `read` false, capped at 999.

### Requirement 4: The Slip (brief view)

**User Story:** As the owner, I want a pink "While you were out" slip for the selected track, so that I read thirty seconds of text instead of picking up ten calls.

#### Acceptance Criteria

1. WHEN the owner selects a Track, THE Deck_Shell SHALL request `GET /api/owner/tracks/:id` and THE Slip SHALL show the `brief` of the returned `TrackDetail`.
2. THE View_Model SHALL turn a Brief into a slip view object with these fields: from, phone line, language line, message, ticks, Reason_Line, action list and Danger_State. The function SHALL take the Brief and the Owner_Language, and SHALL be pure.
3. THE Slip SHALL show the fields "From", "Phone" and "Language", the message text, and the four ticks "Please call", "Will call again", "Wants to meet" and "Urgent" as in `docs/design/deck.html`. A tick that is present in `brief.ticks` SHALL show as checked, with an accessible text, not by shape alone.
4. THE View_Model SHALL build the From line from `caller.name` when the owner has named the caller, and otherwise from `brief.callerName`, and SHALL build the Language line from `brief.callerLang` and `brief.ownerLang` in the form "Russian, brief in English".
5. THE View_Model SHALL build the Phone line from `brief.phone`: the formatted confirmed number with the i18n text "confirmed, read back" for `confirmed`, "Refused to leave a number" for `refused`, and "Withheld" for `withheld`.
6. THE View_Model SHALL use `brief.summary` as the message. WHEN `brief.kind` is `UNCLASSIFIED`, THE View_Model SHALL use the i18n text for `reasonKey` `could_not_classify` as the Reason_Line and SHALL show the transcript in the message area.
7. WHEN `brief.transcriptMarker` is `auto_transcribed_check_wording`, THE Slip SHALL show the i18n text "auto-transcribed, check the wording" next to the transcript, in the Owner_Language.
8. WHEN the owner activates "Show transcript", THE Slip SHALL show the transcript lines in time order. Caller lines SHALL show as text. Machine lines SHALL be rendered from their `SpeakSpec` with the i18n table.
9. THE Deck SHALL write every caller-derived string (summary, reason, caller name, transcript, phone text) with `textContent`, and SHALL never use `innerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write`.
10. WHEN a caller-derived string contains a URL or a phone-number-like text, THE Slip SHALL show it as plain text, and SHALL not create an anchor, a `tel:` link or a `click` handler for it.
11. WHERE `brief.haunted` is true, THE Slip SHALL show the Haunt line with the total from `brief.hauntMs` in the form "m:ss", and SHALL show the "Caller said they were real while being haunted" flag when `brief.claimedRealWhileHaunted` is true.
12. WHERE the Track has `urgent` set in `brief.urgent`, THE Slip SHALL show the Urgent tick as checked.
13. THE Slip SHALL set `aria-live="polite"` and SHALL move keyboard focus to the Slip heading only when the owner selected the Track.
14. FOR ALL Briefs and Owner_Languages, THE slip view function SHALL return a value with no empty From, Phone or Language line, and SHALL not throw.

### Requirement 5: Call back, Copy number and Do not call back

**User Story:** As the owner, I want one big tap to call back a real person and no way to call back a scammer, so that I never dial a scam by mistake.

#### Acceptance Criteria

1. WHERE `brief.kind` is `REAL` and `brief.callbackAllowed` is true and `brief.phone.status` is `confirmed`, THE Slip SHALL show the Call_Back_Button as an anchor with `href` equal to `tel:` followed by the confirmed E.164 number.
2. WHERE the Call_Back_Button is shown, THE Slip SHALL also show a "Copy number" key.
3. WHEN the owner activates "Copy number", THE Deck_Shell SHALL write the E.164 number to the clipboard with `navigator.clipboard.writeText` and SHALL show a confirmation line for 3 seconds.
4. IF `navigator.clipboard.writeText` is unavailable or rejects, THEN THE Deck_Shell SHALL select the number text in the Slip so that the owner can copy it by hand, and SHALL show the i18n line for that case.
5. WHERE `brief.kind` is `SCAM`, THE Slip SHALL show the stamp "Do not call back" and SHALL show no Call_Back_Button, no "Copy number" key and no `tel:` link.
6. WHERE `brief.kind` is `SALES` or `UNCLASSIFIED`, THE Slip SHALL show no Call_Back_Button and no "Copy number" key.
7. WHERE `brief.kind` is `SALES`, THE Slip SHALL show a "Mark as read" key as its main action, as in `docs/design/deck.html`.
8. WHERE `brief.kind` is `SCAM`, THE Slip SHALL show a "Block this caller" key that opens the rule form of Requirement 8 with the rule `ignore` selected.
9. THE View_Model SHALL return a `tel:` href only for a string that matches `^\+[1-9]\d{6,14}$`. IF the string does not match, THEN THE View_Model SHALL return no href and no Call_Back_Button.
10. FOR ALL Briefs, THE View_Model action list SHALL contain a call-back action if and only if `kind` is `REAL`, `callbackAllowed` is true and `phone.status` is `confirmed` with an E.164 number that matches the pattern of criterion 9.
11. FOR ALL Briefs with `kind` equal to `SCAM`, THE View_Model action list SHALL contain no call-back, copy-number or tappable-phone action, whatever the other fields hold.
12. THE Call_Back_Button SHALL be at least 48 CSS pixels high and SHALL show the formatted number as text next to the label.

### Requirement 6: Danger states and Possessed_Effects

**User Story:** As the owner, I want the deck to look more dangerous the more dangerous the call is, so that I read the risk from the room before I read a word.

#### Acceptance Criteria

1. THE View_Model SHALL map a selected Track to a Danger_State: `real` for REAL, UNCLASSIFIED, `live`, `classifying` or no selection, `sales` for SALES, and `scam` for SCAM. THE Deck_Shell SHALL set the value as `data-state` on the body.
2. WHILE the Danger_State is `real`, THE Deck SHALL show the clean warm label, smooth reels, and a blinking red LED, as in `docs/design/deck.html`.
3. WHILE the Danger_State is `sales`, THE Deck SHALL show a dull dusty label, slow reels at 4.5 seconds per turn and desaturated reels.
4. WHILE the Danger_State is `scam`, THE Deck SHALL show all Possessed_Effects: the darkened room with a red radial glow, the red LED glow growing and flickering, the chewed tape spilling from the cassette, the torn cassette label, the burnt Slip edges, the Slip tilted by -2.5 degrees, the stamp "Do not call back", and the Ghost_Tracks of Requirement 10.
5. WHILE the Danger_State is `scam`, THE Slip SHALL show the Reason_Line first, above the From line, in a white box with black text at least 15 pixels high, with no blur, no filter, no transform, no opacity below 1 and no animation on the Reason_Line and its box.
6. THE Deck SHALL keep the contrast between the Reason_Line text and its background at 7:1 or higher.
7. WHEN the Danger_State changes, THE Deck SHALL transition the background and the glow over 900 milliseconds, and the stamp over 260 milliseconds.
8. WHILE the owner has selected a Track whose cassette label would be shown torn, THE Deck SHALL shorten the label text with the clip path of `docs/design/deck.html` and SHALL keep the label readable for assistive technology through its text content.
9. WHERE the viewport is 520 pixels wide or less, THE Deck SHALL move the stamp to the top right of the Slip, and SHALL keep the Reason_Line free of overlap with the stamp.
10. WHERE the viewport is 900 pixels wide or less, THE Deck SHALL stack the Slip under the machine in a single column and SHALL set the Slip rotation to 0.
11. THE Deck SHALL draw all state visuals with CSS classes and `data-*` attributes from a CSS file, and SHALL set no inline `style` attribute and no inline `<style>` block.
12. THE Deck SHALL load Michroma, Instrument Sans and Special Elite from fonts that are part of the build, and SHALL make no request to a third-party host.
13. FOR ALL Briefs, THE View_Model Danger_State function SHALL return `scam` if and only if `kind` is `SCAM`.

### Requirement 7: Reduced motion

**User Story:** As an owner who turns motion off, I want the same meaning in still form, so that I still see which calls are dangerous.

#### Acceptance Criteria

1. WHILE `prefers-reduced-motion: reduce` matches, THE Deck SHALL stop the reel rotation, the LED blink and flicker, the chewed-tape writhing, and every transition on the Slip, the stamp, the body and the room glow.
2. WHILE `prefers-reduced-motion: reduce` matches and the Danger_State is `scam`, THE Deck SHALL show the Static_Equivalents: a torn cassette label, a red frame and glow on the machine, a steady red LED at full glow, chewed tape drawn in one fixed pose, burnt Slip edges, the Slip tilt, the ghost copies and the stamp "Do not call back", all present at once.
3. WHILE `prefers-reduced-motion: reduce` matches and the Danger_State is `sales`, THE Deck SHALL show the dull label and desaturated reels at rest.
4. WHEN the user preference changes while the Deck is open, THE Deck SHALL apply the new setting without a reload.
5. WHILE `prefers-reduced-motion: reduce` matches, THE Haunt_Counter SHALL update its digits without a rolling or sliding animation.
6. THE Deck SHALL implement the reduced-motion behaviour in CSS with a `prefers-reduced-motion: reduce` media query, so that it works before any script runs.
7. THE Deck SHALL convey danger by shape, text and colour together (a torn label, the word "Scam", the stamp, a red frame), so that no state depends on motion or colour alone.

### Requirement 8: Per-caller rules

**User Story:** As the owner, I want to name a caller and decide how the machine treats them, so that Aziz gets his personal line and a scammer is never answered again.

#### Acceptance Criteria

1. WHEN the owner activates "Name and rule" on a Track, THE Deck_Shell SHALL open a rule form with the fields name, Rule, snooze period, personal greeting, and "Allow Haunt for this caller".
2. THE rule form SHALL offer the Rules Answer, Ignore, Haunt, Not now and Never, each with one line of help text from the i18n table.
3. WHILE the selected Rule is `not_now`, THE rule form SHALL show the snooze choices "1 hour", "Until tonight" and "Until I clear it", and SHALL require one of them.
4. THE rule form SHALL limit the name to 1 to 60 characters and the personal greeting to 200 characters, and SHALL show a live character count for the greeting.
5. WHEN the owner submits the form, THE Api_Client SHALL send `PUT /api/owner/tracks/:id/caller` with `{ name, rule, snoozeFor, personalGreeting, hauntEnabled }`, and THE Deck_Shell SHALL show the returned name on the Tape_Index for this Track.
6. THE View_Model SHALL build the request body from the form values with a pure function. WHEN the Rule is not `not_now`, THE function SHALL omit `snoozeFor`. WHEN the personal greeting is empty after trimming, THE function SHALL omit it.
7. IF the form values are invalid, THEN THE rule form SHALL show the error next to the field and SHALL send no request.
8. THE rule form SHALL show a note that Ignore and Never apply to the same device at its next call, and that a rule saved for a confirmed number only names the caller and notifies the owner, because the number is not known when the call starts.
9. THE Deck SHALL provide a "Callers" panel that lists the Caller_Records from `GET /api/owner/callers` with name, Rule, snooze end and whether a personal greeting is set.
10. WHEN the owner activates "Undo" on a Caller_Record, THE Api_Client SHALL send `DELETE /api/owner/callers/:id` and THE Callers panel SHALL remove the record after a 204 response.
11. WHEN the owner edits a Caller_Record, THE Api_Client SHALL send `PUT /api/owner/callers/:id` with the changed fields only.
12. WHERE a Caller_Record has Rule `not_now` and a `snoozeUntilMs` in the past, THE Callers panel SHALL show it as "Snooze ended" and SHALL not show it as snoozed.
13. WHERE a Track has `repeatCount` above 1 and a `caller` name, THE Tape_Index SHALL show the line "{name} called {n} times while you were busy" for tracks of a snoozed or held caller, from the i18n table.
14. THE Deck SHALL not describe any Rule as visible to the caller, and SHALL state in the rule form help that the caller never learns that a rule applies.
15. FOR ALL form values, THE View_Model request-body function SHALL return a body that contains `snoozeFor` if and only if the Rule is `not_now`.

### Requirement 9: Haunt control and the live counter

**User Story:** As the owner, I want to start Haunt on a live caller and watch how much of a scammer's time is wasted, so that the Halloween mode is something I can see.

#### Acceptance Criteria

1. WHILE at least one Track has `status` `live` or the owner has a live Track selected, THE Live_Poller SHALL request `GET /api/owner/live` every 4 seconds.
2. WHILE no Track is live, THE Live_Poller SHALL make no request.
3. WHILE the document is hidden, THE Live_Poller SHALL pause, and WHEN the document becomes visible, THE Live_Poller SHALL request immediately and resume.
4. IF a `live` request fails, THEN THE Live_Poller SHALL double its interval up to 30 seconds, keep the last known data on screen, and return to 4 seconds after the next success.
5. WHEN a live response arrives, THE Deck_Shell SHALL merge the returned Tracks into the Tape_Index by id, and a Track that was live and is no longer returned SHALL be refreshed once with `GET /api/owner/tracks/:id`.
6. WHERE a live Track has `live.phase` equal to `screening` and the Haunt setting allows it, THE Slip SHALL show a "Haunt this caller" key.
7. WHEN the owner activates "Haunt this caller", THE Api_Client SHALL send `POST /api/owner/tracks/:id/haunt` with `{ "action": "start" }`, and THE Slip SHALL show "Haunt requested" while `live.pendingOwnerCommand` is `haunt`.
8. WHILE a live Track has `live.phase` equal to `haunt`, THE Slip SHALL show the Haunt_Counter and a "Stop haunting" key.
9. WHEN the owner activates "Stop haunting", THE Api_Client SHALL send `POST /api/owner/tracks/:id/haunt` with `{ "action": "stop" }`, and THE Slip SHALL show "Stop requested" while `live.pendingOwnerCommand` is `stop`.
10. IF the haunt route answers 409 `not_live`, THEN THE Deck_Shell SHALL refresh the Track and SHALL show the i18n line "The call has already ended".
11. THE Haunt_Counter SHALL read "You wasted m:ss of a scammer's time" from the i18n table, with minutes and seconds built by a pure formatter from a number of milliseconds.
12. THE View_Model SHALL compute the displayed milliseconds as `live.hauntMs` plus the time elapsed on the Deck's monotonic clock since the response that carried `live.hauntMs` arrived, capped at 600 000, and SHALL replace the value with the server value on every response. The Deck SHALL never display a value computed from the wall clock of the owner's device.
13. WHILE the Haunt_Counter is shown, THE Deck_Shell SHALL redraw it once per second.
14. WHEN a Haunt ends, THE Slip SHALL show the final total from `brief.hauntMs` and the Tape_Index SHALL show the haunted label on the Track.
15. WHEN a Track is haunted, THE Tape_Index SHALL show a haunted Dymo_Label mark next to the Kind, as in "the track gets its own haunted label" of `BRIEF.md`.
16. WHERE `Settings.hauntEnabled` is false, THE Deck SHALL hide the "Haunt this caller" key.
17. THE Deck SHALL not send a Haunt command for a Track that is not `live`, except the call that records the Haunt rule for the device through the rule form.
18. FOR ALL non-negative `hauntMs` values and elapsed times, THE formatter SHALL return text in the form `m:ss` with seconds from 00 to 59, and THE displayed value SHALL not exceed 10:00.
19. FOR ALL pairs of server value and elapsed time, THE displayed value SHALL not decrease while the elapsed time grows and the server value stays the same.
20. FOR ALL milliseconds from 0 to 600 000, parsing the formatter output back to seconds SHALL give the input rounded down to a whole second (round-trip property).

### Requirement 10: Repeat-scammer ghost tracks

**User Story:** As the owner, I want earlier calls from the same caller stacked behind the new one like ghosts, so that I see at a glance that this is not the first time.

#### Acceptance Criteria

1. WHERE a Track has a non-empty `ghostIds`, THE Tape_Index SHALL draw up to 5 Ghost_Tracks stacked behind the Track, newest nearest, each offset and rotated further than the one before.
2. WHERE the Danger_State is `scam` and the selected Track has a non-empty `ghostIds`, THE Slip SHALL draw up to 2 blurred copies behind it, as the `.ghosts` layers of `docs/design/deck.html`.
3. WHEN the owner activates a Ghost_Track, THE Deck_Shell SHALL select the earlier Track that it stands for.
4. THE Deck SHALL mark each Ghost_Track with an accessible text such as "Earlier call from the same device, {time}", and SHALL not rely on the visual stack alone.
5. WHERE a Track has `repeatCount` above 1, THE Tape_Index SHALL show the count as "Call {n}" text on the Track.
6. THE View_Model SHALL return the ghost stack as a list of at most 5 ids, in the order given by the Owner_API, and SHALL ignore ids that do not appear in the loaded Track list, using a lookup that loads missing Tracks on demand.
7. WHILE `prefers-reduced-motion: reduce` matches, THE Deck SHALL show the ghost stack in its fixed offsets and SHALL not animate it.
8. THE Deck SHALL not display, derive or request any device hash or other identifier of the caller's device.
9. FOR ALL lists of ghost ids, THE View_Model ghost function SHALL return at most 5 ids, with no repeated id, and SHALL not include the id of the Track it belongs to.

### Requirement 11: Check a message

**User Story:** As the owner, I want to paste a suspicious text and get the same REAL, SALES or SCAM answer with the reason, so that the texts that scam me get the same screening as the calls.

#### Acceptance Criteria

1. THE Deck SHALL provide a "Check a message" panel with a text area, a character count and a "Check" key.
2. THE "Check a message" panel SHALL limit the text to 4 000 characters and SHALL disable the "Check" key while the text is empty after trimming or longer than the limit.
3. WHEN the owner activates "Check", THE Api_Client SHALL send `POST /api/owner/check` with `{ "text": <text> }` and THE Deck_Shell SHALL disable the key until the response arrives.
4. WHEN the response is 200, THE Deck_Shell SHALL add the returned Track to the top of the Tape_Index, SHALL select it and SHALL show its Slip with the Danger_State of its Kind.
5. THE Slip of a checked message SHALL show the Phone line as "Withheld", SHALL show no Call_Back_Button, and SHALL describe any link or number in the text as plain text.
6. IF the response is 503 `ai_unavailable`, THEN THE panel SHALL show the i18n line "The machine is out of tape for today" with the retry time from `Retry-After`, and SHALL keep the text in the area.
7. IF the response is 429 `rate_limited`, THEN THE panel SHALL show the wait time from `Retry-After` and SHALL keep the text in the area.
8. IF the response is 400, 413 or 415, THEN THE panel SHALL show one fixed i18n line for invalid input and SHALL keep the text in the area.
9. WHEN the check succeeds, THE panel SHALL clear the text area.
10. THE Deck SHALL mark a checked-message Track with a "Message" marker on its Dymo_Label, in place of a call's time-of-call line, using `source` equal to `check_message`.
11. THE Deck SHALL send no audio and no file in this version, and SHALL render the pasted text only with `textContent`.
12. THE View_Model SHALL validate the text with a pure function that returns the trimmed text or an error code. FOR ALL strings, THE function SHALL not throw and SHALL return a text of 1 to 4 000 characters or an error.

### Requirement 12: Listening to the machine's side

**User Story:** As the owner, I want to hear the machine's side of a conversation, so that I can follow what was said without audio ever being stored.

#### Acceptance Criteria

1. WHEN the owner activates the Play message key on a Track, THE Deck_Shell SHALL play the machine's lines of that Track in time order with the browser `speechSynthesis`, in the language of each line.
2. THE Deck_Shell SHALL build the spoken text of each machine line from its `SpeakSpec` and the i18n table in the browser, and SHALL request no audio from the server.
3. WHILE a Track is playing, THE Deck SHALL turn the reels, play the Tape_Sound hiss, and mark the Play key as pressed.
4. WHERE the Danger_State of the Track is `scam`, THE Deck_Shell SHALL start the possessed hiss and SHALL speak the lines with the possessed voice style (rate 0.78, pitch 0.35), as in `docs/design/tape-sound.js`.
5. WHEN the playback ends or the owner activates Skip, Erase or another Track, THE Deck_Shell SHALL cancel the speech and stop the hiss.
6. WHEN a machine line is in Tajik, THE Deck_Shell SHALL speak it with a Russian voice and SHALL show the line text on the Slip.
7. IF `speechSynthesis` is unavailable or no voice exists for the language, THEN THE Deck_Shell SHALL show the lines as text and SHALL show the i18n line "No voice is available. The lines are shown as text."
8. WHILE `prefers-reduced-motion: reduce` matches, THE Deck SHALL keep the reels still during playback and SHALL show a "Playing" text instead.
9. WHEN the owner activates Skip, THE Deck_Shell SHALL select the next Track in the Tape_Index, and SHALL select the first Track after the last.
10. THE Deck SHALL not play, fetch or store any recording of a caller's voice.

### Requirement 13: Tape sounds

**User Story:** As the owner, I want the keys to click and the tape to hiss, so that the deck feels like a machine.

#### Acceptance Criteria

1. THE Deck SHALL provide the Tape_Sound module as a typed port of `docs/design/tape-sound.js` with the functions clunk, beep, startHiss, stopHiss and say.
2. THE Tape_Sound module SHALL create its `AudioContext` only inside a user gesture handler, and SHALL create no audio before the first owner gesture.
3. WHEN the owner activates a key, THE Deck_Shell SHALL play the clunk.
4. WHEN the owner selects a Track, THE Deck_Shell SHALL play the clunk, and SHALL play the possessed hiss for 4 seconds when the Kind is `SCAM` and the hiss for 1.8 seconds otherwise, as `PLAY_MS` in `docs/design/deck.html` does for the selection.
5. WHEN a new live Track appears in a live response, THE Deck_Shell SHALL play the beep once and SHALL not repeat it for the same Track.
6. THE Deck SHALL provide a Sound key that turns all Tape_Sound output off and on, with `aria-pressed`, and SHALL keep the choice in memory for the page session only.
7. IF `AudioContext` is unavailable, THEN THE Tape_Sound module SHALL do nothing and SHALL not throw.
8. THE Tape_Sound module SHALL ship no audio file. All sounds SHALL be synthesised with Web Audio.
9. THE Deck SHALL keep the Sound key operable and visible whether or not `prefers-reduced-motion: reduce` is set.

### Requirement 14: Settings that the deck reads and writes

**User Story:** As the owner, I want to set my language, who gets through by default, and my quiet hours from the deck, so that briefs and rules match how I live.

#### Acceptance Criteria

1. WHEN the Deck has a session, THE Api_Client SHALL request `GET /api/owner/settings` and THE Deck SHALL render every string in the returned `ownerLang`.
2. THE Deck SHALL provide a settings panel with the owner language (English, Russian, Tajik), the default Rule for everyone (Answer, Ignore, Haunt), the Haunt switch, the quiet hours (on or off, start, end, time zone) and the default country.
3. WHEN the owner saves the settings panel, THE Api_Client SHALL send `PUT /api/owner/settings` with the changed values and THE Deck SHALL show the returned values.
4. THE settings panel SHALL show the retention period of 30 days as read-only text, taken from `Settings.retentionDays`.
5. THE settings panel SHALL validate `HH:MM` for the quiet hours and a non-empty time zone before it sends a request.
6. IF the settings request is rejected with 400, THEN THE settings panel SHALL keep the form values and SHALL show one fixed i18n line.
7. WHERE the quiet hours are on, THE settings panel SHALL state that messages taken in those hours are marked not urgent.
8. WHERE the default Rule is Haunt, THE settings panel SHALL state that Haunt starts only on a high-confidence SCAM, or when the owner taps it.
9. THE Deck SHALL keep every user-facing string in the i18n table for en, ru and tg, and SHALL mark any Russian or Tajik string written without a native speaker with `TODO(native review)`.

### Requirement 15: Errors, loading and offline

**User Story:** As the owner, I want clear messages when something fails, so that I never wonder whether a message was deleted or not.

#### Acceptance Criteria

1. THE Api_Client SHALL return a `Result` for every call, with the `ApiError` code on failure, and SHALL not throw for an HTTP error or a network error.
2. THE Api_Client SHALL time out a request after 15 seconds and SHALL report it as a network error.
3. IF a request fails with a network error, THEN THE Deck_Shell SHALL show one fixed i18n line "Cannot reach the machine" and SHALL keep the data on screen.
4. IF a response body is not valid for its type, THEN THE Api_Client SHALL return an error and THE Deck_Shell SHALL show the same line as for an internal error.
5. THE View_Model error function SHALL map each `ErrorCode` of `src/shared/api.ts` to one i18n key, and SHALL show no text from the server's `message` field in the Deck.
6. WHILE the first list request is pending, THE Tape_Index SHALL show a "Rewinding" loading text with `aria-busy="true"`.
7. IF a response is 429, THEN THE Deck_Shell SHALL show the wait time from `Retry-After` and SHALL not repeat the request before that time has passed.
8. FOR ALL `ErrorCode` values, THE View_Model error function SHALL return a key that exists in the i18n table of all three languages.

### Requirement 16: Security and privacy of the deck page

**User Story:** As the owner, I want the deck to leak nothing and run nothing that a caller wrote, so that a hostile caller cannot attack me through my own tape.

#### Acceptance Criteria

1. THE Deck SHALL run under the worker-api CSP: no inline script, no inline style, no third-party origin, `connect-src 'self'`.
2. THE Deck SHALL send requests only to paths under `/api/owner/` on its own origin.
3. THE Deck SHALL render caller-derived text only with `textContent` (see Requirement 4, criterion 9). A test SHALL scan `src/web/deck/` and fail on `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `eval(`, `new Function`, `localStorage`, `sessionStorage` and `console.`.
4. THE Deck SHALL include no analytics, no tracking and no ads.
5. THE Deck SHALL set `<meta name="referrer" content="no-referrer">` and SHALL include `<meta name="robots" content="noindex">`.
6. THE Deck SHALL show no hash, token, IP address or other identifier that the Owner_API does not send, and SHALL not request one.
7. WHEN the owner leaves the Deck idle for 12 hours, THE Deck_Shell SHALL show the PIN_Gate on the next request that returns 401, and SHALL not retry the request with stored credentials.
8. FOR ALL strings that contain markup characters (`<`, `>`, `&`, quotes) in caller-derived fields, THE rendered DOM SHALL contain the characters as text nodes and SHALL contain no element created from them.

### Requirement 17: Accessibility and layout

**User Story:** As an owner on a phone or with a keyboard or screen reader, I want the deck to be usable, so that I can read and act on messages anywhere.

#### Acceptance Criteria

1. THE Deck SHALL be operable by keyboard alone, with a visible focus ring of at least 3 pixels on every key and track, as `docs/design/deck.html` does.
2. THE Deck SHALL give every key a minimum height of 48 CSS pixels and a minimum width of 48 CSS pixels.
3. THE Deck SHALL provide an accessible name for the LED, the counter, the reels and the stamp (decorative parts SHALL be marked `aria-hidden="true"`, and the stamp text SHALL also appear as visible or screen-reader text in the Slip).
4. THE Deck SHALL keep text contrast at 4.5:1 or higher against its background, except decorative text.
5. THE Deck SHALL have no horizontal scroll at a viewport width of 320 pixels.
6. THE Deck SHALL use the document language attribute equal to the Owner_Language.
7. THE Deck SHALL announce a new live call and a finished Haunt through an `aria-live="polite"` region.
8. THE Deck SHALL not use colour alone to show the Kind: each Dymo_Label SHALL carry the text "Real", "Sales", "Scam" or "Unsorted" in the Owner_Language.

### Requirement 18: Build, structure and tests

**User Story:** As the developer, I want the deck built in small, pure, tested modules, so that the view logic is verified without a browser and the DOM code stays thin.

#### Acceptance Criteria

1. THE Deck SHALL be built by Vite as its own entry page (`deck.html`) in plain TypeScript, with no UI framework and no runtime dependency.
2. THE Deck SHALL place View_Model code in `src/web/deck/view/`, the Api_Client in `src/web/deck/api/`, the DOM code in `src/web/deck/dom/`, the sound module in `src/web/deck/sound/`, the styles in `src/web/deck/styles/`, and the strings in `src/shared/i18n/` (shared with the call page).
3. THE View_Model SHALL import no DOM type, no `fetch`, no `Date.now`, no `performance.now` and no `Math.random`. A grep test SHALL enforce this.
4. THE Deck SHALL build its slip view from the `Brief` type of `src/core/classifier/brief.ts` and the shared types of `src/shared/api.ts`, and SHALL not redefine them.
5. THE Deck test suite SHALL use Vitest with explicit imports, fast-check for the properties named in this document, invented data only (numbers in the `+992 90 000 0000` style), and no call to a real Worker or to Workers AI.
6. WHEN `npm run check` runs, THE Deck test suite SHALL run, with property runs set by `FC_RUNS`.
7. THE Deck tests SHALL cover each property named in Requirements 2, 3, 4, 5, 6, 8, 9, 10, 11, 15 and 16 with a fast-check property or an example test.
8. THE Deck SHALL keep each module under 200 lines and each task of the later task list to one file, with the test task placed before its implementation task.
9. THE Deck SHALL be checked by a manual checklist for the effects that no test can see (the look of each Danger_State, reduced motion, sounds, phone layout), run in a browser.
10. THE Deck SHALL pass `tsc --noEmit` under `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
