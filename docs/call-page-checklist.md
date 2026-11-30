# Call page: manual device checklist

Run this before release (`requirements.md` US-22.6, US-24.5, `design.md` 13.4). The Vitest suite covers the logic behind the ports. It cannot cover real microphones, voices, fonts or the iOS audio session, so this list does.

## Setup

- Use a deployed build or a local build served over HTTPS. `getUserMedia` needs a secure context.
- Use a demo deck and invented data only. Say invented names and numbers in the `+992 90 000 0000` style. Never use a real number, a real PIN or the real private deck link (`privacy.md` section 7).
- Run each platform in a fresh browser profile or a private window, with the microphone permission reset for the origin.
- Record the browser and OS version in the header of each column.
- Mark each cell `P` (pass), `F` (fail, add a note below) or `N/A` (with a reason). A blank cell means not run.

### Platforms (one column each)

| Column | Platform |
|---|---|
| A | Chrome on Android (a real phone) |
| B | Chrome on desktop |
| C | Safari on macOS |
| D | Safari on a real iPhone (iOS 15 or later). Chrome and Firefox on iOS use the same engine and need no separate run. |

Versions under test:

- A: ____________________
- B: ____________________
- C: ____________________
- D: ____________________

## 1. Intro screen and notices

| # | Step | Expected | A | B | C | D |
|---|---|---|---|---|---|---|
| 1.1 | Open the call link at 360 × 640 (phone, or desktop device emulation). | Tape label, title, sub line, both notices (machine notice and recording notice with the callback-number sentence), the EN, RU and TJ chips, the Call button and the privacy link are all visible with no scrolling. | | | | |
| 1.2 | Repeat at 320 × 568. | Both notices, the chips, Call and the privacy link are visible with no scrolling. No horizontal scroll. | | | | |
| 1.3 | Select TJ. | The Tajik statement ("No Tajik voice is available...") shows, in Tajik. Layout still fits at 360 × 640. | | | | |
| 1.4 | Zoom the browser text to 200%. | No horizontal scroll. Call stays reachable. | | | | |
| 1.5 | Open the privacy link. | `/privacy.html` opens in the same tab, in the picked language, with the retention figure (30 days). | | | | |
| 1.6 | Open the page with `?from=page100`. | Label, title, sub line and greeting copy change to the Page 100 station line. The notices and the privacy link are unchanged. | | | | |
| 1.7 | Open the browser's network panel and reload (A, B, C). | No request leaves the app's own origin. No cookie, `localStorage` or `sessionStorage` entry is set. | N/A | | | N/A |

## 2. Permission and start

| # | Step | Expected | A | B | C | D |
|---|---|---|---|---|---|---|
| 2.1 | Load the page and wait 10 seconds without tapping. | No microphone prompt. No sound. | | | | |
| 2.2 | Tap Call. | The key clunk plays. The microphone prompt appears after the tap. The connecting state shows (reels on, LED blinking). | | | | |
| 2.3 | Deny the microphone. | `mic_blocked` text shows with a Call button to retry. No call was started (the deck has no new track). | | | | |
| 2.4 | Allow the microphone in settings, tap Call again. | The call starts. | | | | |
| 2.5 | Double-tap Call quickly. | Only one call starts. | | | | |

## 3. Machine voice and sound

| # | Step | Expected | A | B | C | D |
|---|---|---|---|---|---|---|
| 3.1 | English call: listen to the greeting. | The greeting types out on screen and is spoken in an English voice. Hiss runs while it speaks. | | | | |
| 3.2 | Russian call: listen to the greeting. | Spoken in a Russian voice. If no Russian voice exists, `no_voice` shows in small type and the lines still appear as text. | | | | |
| 3.3 | Tajik call, default page, owner clip recorded: listen to the greeting. | The clip plays. The screen shows `greeting_clip_playing`. After it ends, the call carries on. | | | | |
| 3.4 | Tajik call with no clip recorded. | The Tajik greeting shows as large text and is read by a Russian voice. | | | | |
| 3.5 | Tajik follow-up questions. | Large Tajik text, read by a Russian voice. Nothing implies the machine speaks Tajik. | | | | |
| 3.6 | Switch the device silent switch on (iPhone) or mute the volume. | Every line is still readable on screen and the call can be finished. | N/A | N/A | N/A | |
| 3.7 | Listen to the beep after a question. | A short 1 kHz beep, then the talk button enables. It does not overlap speech. | | | | |

## 4. Talking, read-back and keypad

| # | Step | Expected | A | B | C | D |
|---|---|---|---|---|---|---|
| 4.1 | After the beep, hold the talk button, say "Aziz, about the car", release. | While held: label "Release when done", LED solid red, status `status_recording`. After release: thinking state, then the next machine line. | | | | |
| 4.2 | Tap the talk button for less than half a second. | `hold_hint` shows. Nothing is sent (no new turn on the deck). The button stays enabled. | | | | |
| 4.3 | Answer the questions until the number is asked. Say a number: "plus nine nine two, nine zero, zero zero zero, zero zero zero zero". | The number is read back digit by digit, shown in large type, with the spoken words in small type. | | | | |
| 4.4 | Tap "No, that's wrong" twice. | The machine asks again once, then the keypad is shown with no voice retry. | | | | |
| 4.5 | Type a number on the keypad and tap "Use this number". | The typed number is read back exactly as typed (typed digits win over spoken ones). | | | | |
| 4.6 | Tap "Yes, that's right". | The closing line "Message recorded. Goodbye." shows. The end screen shows "Your number: ..." with the confirmed number, and the sub line says the owner has the message. | | | | |
| 4.7 | On the keypad, try to type 16 digits and a second `+`. | The 16th digit and the second `+` are ignored. No soft keyboard opens. No zoom (iPhone). | | | | |
| 4.8 | Tap "I do not want to leave a number" on a new call. | The call ends normally. The deck brief says the caller refused a number. | | | | |
| 4.9 | Use a physical keyboard (B, C): hold Space on the talk button, then type digits on the keypad. | Space hold records and release stops. Digits, `+` and Backspace work on the keypad. | N/A | | | N/A |
| 4.10 | On a new call, type an obviously invalid number and submit. | `number_invalid` shows. The keypad stays open with the typed value. | | | | |

## 5. Ending and other states

| # | Step | Expected | A | B | C | D |
|---|---|---|---|---|---|---|
| 5.1 | On the end screen after a finished call, tap "Call again". | Back to the intro screen with the same language and page. Nothing starts by itself. | | | | |
| 5.2 | Tap Hang up in the middle of a question. | Speech stops. The "Call ended." screen shows. | | | | |
| 5.3 | Set the owner rule to Ignore for everyone in the demo deck, then call. | The caller sees only "This line is not taking calls." No button, no reason. The deck shows nothing. The mic prompt appears first (C-10), and the indicator goes off at once. Undo the rule afterwards. | | | | |
| 5.4 | Turn on the system "reduce motion" setting, then run a short call. | Reels, LED blink, meter and typing animation are all static. The LED is lit solid. The status line names the state. Sounds still play. | | | | |
| 5.5 | Start a call, press Home or switch apps for 20 seconds mid-question, then return. | No crash. The page is either still in a valid state or shows `line_dropped` with a Call button. Never a stuck screen. | | | | |
| 5.6 | Start a call, lock the phone for 30 seconds, unlock. | Same as 5.5. Sound works again after unlock (the audio context resumes). | | | | N/A |
| 5.7 | Start a call, then close the tab. | The deck shows the call ended (beacon hangup, or the Worker's abandon sweep within about two minutes). | | | | |
| 5.8 | Leave a call idle for 90 seconds at "your turn". | The page hangs up and shows "Call ended." | | | | |

## 6. Microphone indicator off on every end path

For each path, watch the browser's recording indicator (tab icon, address bar, or the iOS orange dot) and confirm it is off within about one second.

| # | End path | A | B | C | D |
|---|---|---|---|---|---|
| 6.1 | Normal end ("Message recorded. Goodbye.") | | | | |
| 6.2 | Hang up button | | | | |
| 6.3 | Idle hang-up (90 s) | | | | |
| 6.4 | Ignored caller ("This line is not taking calls.") | | | | |
| 6.5 | Error screen (switch to airplane mode before a turn, wait for `unavailable` or `line_dropped`) | | | | |
| 6.6 | Closing the tab or navigating away | | | | |
| 6.7 | Between turns while the call is live: the microphone must be muted. The indicator may stay on if the stream is held, but no audio must be sent (the deck transcript must contain only what was said while holding). | | | | |

## 7. Device checks that decide open points

These steps decide open points of the design. Write the result and the decision in the notes.

| # | Step | Expected | A | B | C | D |
|---|---|---|---|---|---|---|
| 7.1 | **Silent unlock utterance (iOS).** On a fresh page load, tap Call and listen to the first machine line. | The first line is spoken, not silent. If the first line is silent but later lines speak, the silent unlock utterance did not work. Note it. | N/A | N/A | | |
| 7.2 | **Output volume while the mic stream is open (C-13).** Compare the loudness and the output route (speaker or earpiece) of machine lines before Call and during the call with the stream held open. | Volume and route stay the same. If speech gets quiet or moves to the earpiece, set `MIC_STRATEGY` to `'per_turn'` and re-run sections 3, 4 and 6. | | | | |
| 7.3 | **Clip recorded in Chrome, played on iOS Safari 15 (C-14).** Record the Tajik greeting clip in the deck using Chrome, then make a Tajik call on the iPhone. | The clip does not play (the format is not supported), and the Tajik greeting appears as text read by the Russian voice. No silence, no stuck screen. If the owner recorded `audio/mp4`, the clip plays. | N/A | N/A | N/A | |
| 7.4 | **Tajik letters read by the Russian voice (C-15).** In a Tajik call, read a question that uses the letters ӣ ӯ қ ғ ҳ ҷ. | The words are understandable and no letter is skipped. If letters are skipped or misread, note which. The fix is a fold table reviewed by a native speaker. | | | | |
| 7.5 | **Font glyph coverage for Tajik letters (C-3).** Look at the Tajik intro, a question and the notices. Check Ӣ ӣ Ӯ ӯ Қ қ Ғ ғ Ҳ ҳ Ҷ ҷ in all three fonts (title, body, machine line). | Every letter shows as a real glyph. A fallback system glyph is acceptable if it looks right. No empty boxes. No request to a remote font host. | | | | |
| 7.6 | **Contrast of `--muted`.** Check small muted text (notice sub text, hints, `tajik_note`) against its background with a contrast checker, on the device screen in daylight and in a dark room. | At least 4.5:1 for text. Readable on the phone. If it fails, darken `--muted` (the design suggests `#5a5348`). | | | | |
| 7.7 | **Hold gesture with a drifting thumb.** Hold the talk button and slide the thumb off the button while still holding, then back, then release. | Recording continues until the finger lifts. It does not stop when the thumb leaves the button. | | N/A | N/A | |
| 7.8 | **Hold gesture with VoiceOver on (iPhone) or TalkBack on (Android).** Turn the screen reader on and activate the talk button by double-tap. | The first activation starts recording and the label says so. The next activation stops it. Both work. | | N/A | N/A | |
| 7.9 | **Long press callout.** Press and hold the talk button for three seconds (A, D). | No text selection, no context menu and no magnifier. | | N/A | N/A | |
| 7.10 | **First-syllable loss (C-16).** Press, then speak at once: "Aziz calling about the listing", and read the transcript on the deck. Repeat five times, with different first words. | The first word is in the transcript at least four times in five. If the first syllable is often lost, note it. The fix is to start the recorder at `listen`. | | | | |
| 7.11 | **Hold cap.** Hold the talk button for 20 seconds. | Recording stops by itself at about 14 seconds and is sent. No error. | | | | |
| 7.12 | **Safari 15 syntax and API floor (D, on iOS 15 if available).** Load the page and run a whole call. | No blank page, no script error. | N/A | N/A | N/A | |

## 8. Results

| Column | Date | Tester | Build or commit | Result |
|---|---|---|---|---|
| A | | | | |
| B | | | | |
| C | | | | |
| D | | | | |

### Failures and notes

List each `F` cell with its step number, what happened and what was decided.

-

### Decisions recorded from this run

- `MIC_STRATEGY` (C-13): `hold` / `per_turn`
- Tajik letter fold table needed (C-15): yes / no
- Recorder start moved to `listen` (C-16): yes / no
- `--muted` darkened (7.6): yes / no
- Clip format advice for the deck (C-14): ______________________
