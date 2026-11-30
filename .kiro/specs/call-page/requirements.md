# Requirements: call page (caller side)

Scope: the caller's page in `src/call/` (entry `index.html`, served at `/`), the shared i18n table `src/shared/i18n.ts` that the page and the Worker both read, the typed port of the synthesised tape sounds, and the static privacy page. It is the browser shell around the finished pure core (`src/core/index.ts`) and the caller API of the Worker (`.kiro/specs/worker-api`, US-08 to US-14). It does not cover the Worker, D1, the owner deck, prompt wording, or the pure rules (those are in `call-core` and `worker-api`).

Sources: `BRIEF.md` (source of truth), `.kiro/steering/tech.md`, `voice.md`, `privacy.md`, `.kiro/specs/call-core/requirements.md` and `design.md`, `.kiro/specs/worker-api/requirements.md` and `design.md`, `src/core/index.ts`, `docs/design/call.html`, `docs/design/tape-sound.js`.

Platform facts (Cloudflare Free plan, workers.dev subdomain `pythonhack000`): the page is served by the same Worker as the API, at `https://answering-machine.pythonhack000.workers.dev/`. Workers AI (`@cf/meta/llama-3.1-8b-instruct`, `@cf/openai/whisper-large-v3-turbo`) is reached only by the Worker. The page never calls a model, holds no key, and talks only to same-origin `/api/call/*`.

## Conventions

- **EARS patterns.** Ubiquitous: "The X shall Y." Event-driven: "When E, the X shall Y." State-driven: "While S, the X shall Y." Unwanted behaviour: "If C, then the X shall Y." Optional: "Where F, the X shall Y."
- **Thin shell, no rules.** Every conversation rule (question cap, 60 s cap, read-back retry, Haunt, number validation, verdict secrecy) comes from the Worker through the core. The page never re-implements one. It shows what it is told and sends what the caller does. Where the page mirrors a limit (for example the 15 s upload cap) the Worker's cap is the real one (`tech.md`).
- **Design reference.** `docs/design/call.html` fixes look and flow. Where this spec differs from it, the difference is listed in "Deviations from the design reference" and is deliberate.
- **Names.** `Lang` is `'en' | 'ru' | 'tg'`. The caller-facing chip labels are EN, RU and TJ. The code and the API always use `tg` for Tajik.
- **Tests.** Logic lives in small modules behind ports (section 8) so Vitest and fast-check run in Node without a browser. Properties marked **(PBT)** use fast-check, with `numRuns` from `FC_RUNS` as in the README. Browser behaviour is covered by the manual device checklist in US-24.
- **Test data.** Invented data only. Numbers use the `+992 90 000 0000` style (`privacy.md` section 7).
- **Native review.** Every Russian and Tajik string is written by a person who speaks the language. A machine-drafted entry carries `TODO(native review)` and is listed in the README (`voice.md`).

## Caller API recap (informative, from `worker-api`)

| Call | Used for |
|---|---|
| `POST /api/call/start` JSON `{ lang, page?, deviceId? }` | Begin a call. Returns `{ callToken, page, seq, serverNowMs, ended, endKind, retryAfterSec, actions }`. |
| `POST /api/call/turn` audio body, headers `X-Call-Token`, `X-Call-Seq`, `X-Audio-Ms` | One caller turn. Returns `CallResponse`. |
| `POST /api/call/event` JSON `{ token, seq, event }` | Events: `speech_done`, `silence`, `digits_typed`, `confirm_yes`, `confirm_no`, `keypad_opened`, `refused_number`, `haunt_tick`, `hangup`. Returns `CallResponse`. |
| `GET /api/call/greeting-clip` | The owner's Tajik greeting clip, or 404. |

`CallResponse` is `{ seq, serverNowMs, ended, endKind, retryAfterSec, actions }`. An action is one of:

```ts
{ tag: 'speak'; say: SpeakSpec; style: 'normal' | 'possessed' }
{ tag: 'listen' }
{ tag: 'show_keypad' }
{ tag: 'readback'; number: string; spoken: string; display: string; chunks: readonly string[]; lang: Lang }
```

`SpeakSpec` is `template { key, lang }`, `stall { index, lang }`, `generated { text, lang }` or `personal { text, lang }`. `endKind` is `done`, `not_taking_calls`, `out_of_tape` or `rate_limited`. Errors are `{ error: { code, message } }` with 400, 401, 409 (`stale` or `busy`), 413, 415, 429 or 503. The response never carries a verdict, a flag, a rule, a Haunt marker or a counter (`worker-api` US-13.3). `style: 'possessed'` is a voice hint only.

## Constants (one module, `src/call/constants.ts`)

| Name | Value | Meaning |
|---|---|---|
| `TYPE_MS_PER_CHAR` | 38 | Typing speed of a machine line (from `call.html`). |
| `LINE_PAUSE_MS` | 500 | Pause after a line before the next step (from `call.html`). |
| `MIN_HOLD_MS` | 400 | A shorter hold is an accident and is not sent. |
| `MAX_HOLD_MS` | 14 000 | Client cap on one hold. With `RELEASE_TAIL_MS` it stays under the strictest server cap of 15 s per upload (number phase, `worker-api` US-14.5). Replaces the earlier `MAX_TURN_MS`. |
| `RELEASE_TAIL_MS` | 150 | The recorder keeps running this long after release, so the last syllable is not cut off. |
| `CLICK_SUPPRESS_MS` | 600 | A `click` this soon after a pointer or key sequence is ignored (US-12.8). |
| `REQUEST_TIMEOUT_MS` | 45 000 | Client timeout per request. A timeout is a network failure. |
| `CLIP_MAX_BYTES` | 300 000 | A greeting clip larger than this is rejected and the text fallback runs. |
| `MAX_ACTIONS` | 16 | Most actions the page accepts in one response. |
| `HAUNT_TICK_MS` | 5 000 | Interval of `haunt_tick` while waiting (`worker-api` US-12.5). |
| `IDLE_HANGUP_MS` | 90 000 | Idle time before the page hangs up. Shorter than the Worker's 120 s abandon timer. |
| `SPEECH_WATCHDOG_BASE_MS`, `SPEECH_WATCHDOG_PER_CHAR_MS` | 2 000, 120 | A line that has not ended by `base + chars * perChar` is treated as ended. |
| `VOICES_WAIT_MS` | 1 500 | How long to wait for `speechSynthesis` voices. |
| `NET_RETRY_DELAY_MS` | 1 000 | Delay before the one network retry. |
| `BUSY_RETRIES` | 2 | Retries on 409 `busy`. |
| `KEYPAD_MAX_DIGITS` | 15 | E.164 maximum. |
| `BEEP_HZ`, `BEEP_MS` | 1 000, 500 | The beep (from `tape-sound.js`). |

---

## 1. Page, notices, language

### US-01 One static page with no third party

As a caller, I want the page to load fast and talk to nobody but the machine, so that opening the link tells no outside party that I did.

1. The page shall be built by Vite as plain TypeScript and DOM with no UI framework (`tech.md`), as the entry `index.html`, served by the Worker's static assets at `/`.
2. The built page shall load only same-origin script, CSS, fonts and API calls. A caller's browser shall make no request to a third-party host just by opening the page (`privacy.md` section 8). **(Check: the build output and a page load contain no `https://` origin other than the app's own.)**
3. The page shall contain no inline script, no `<style>` element and no `style` attribute in markup, so that the Worker's CSP (`script-src 'self'`, `style-src 'self'`, `worker-api` US-03.3, D13) holds. Dynamic visuals shall use classes, `data-*` attributes and CSSOM property setting.
4. The page shall self-host the fonts Michroma, Instrument Sans and Special Elite as WOFF2 files in the build, with `font-display: swap`. The Google Fonts links of `call.html` shall not be used.
5. The glyph coverage of the three fonts shall be checked for Russian and Tajik Cyrillic, including the letters Ӣ ӣ Ӯ ӯ Қ қ Ғ ғ Ҳ ҳ Ҷ ҷ. Where a font lacks a glyph, the CSS font stack shall fall back to a system monospace or sans-serif face, never to a remote font. See open point C-3.
6. The page shall set no cookie, no `localStorage`, no `sessionStorage`, no IndexedDB entry and no Cache API entry, and shall run no analytics, ads or third-party script (`privacy.md` section 1). The single exception is the optional device id of US-06.
7. The call token, the `seq` and all call state shall live only in JavaScript memory. They shall not be put in the URL, the history, a storage API or a log.
8. The page shall never use `innerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write` with caller-derived or server-derived text. All such text, including `generated` and `personal` lines and the `readback` fields, shall be written with `textContent` (`tech.md`, `privacy.md` section 3). **(Check in `npm run check`: a grep fails the build if `innerHTML` appears under `src/call/`.)**
9. The page shall log nothing about a call to the console in the production build: no transcript, number, token or device id.
10. `index.html` shall set `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` and a `<meta name="referrer" content="no-referrer">`. Page height shall use `100dvh` with a `100vh` fallback, so the iOS address bar does not hide the Call button.

### US-02 The notices come before the microphone

As a caller, I want to be told what I am talking to and what happens to my words before anything is recorded.

1. Before the caller taps Call, the page shall show two notices in the picked language (`privacy.md` section 1):
   1. the machine notice (`notice_machine`): "You are talking to an automated answering machine."
   2. the recording notice (`notice`): "You are talking to an automated answering machine. What you say is kept as text for the owner. No audio is stored."
2. Both notices shall be visible without scrolling at a viewport of 360 × 640 CSS pixels, together with the language chips and the Call button. At 320 × 568 both notices shall be visible without scrolling.
3. The recording notice shall also name the one thing the owner may keep that the caller said into the machine: the callback number, if the caller gives one (`privacy.md` section 1). The page shall render this as the i18n key `notice_number` inside the same block. See open point C-1.
4. The notices shall exist in en, ru and tg, and shall be reviewed natively for ru and tg.
5. The notices shall be true. They shall say "No audio is stored" and shall never say "nothing is recorded" or "nothing leaves your device", because audio does leave the browser: it goes to the Worker, to Whisper, and is discarded (`privacy.md` section 1).
6. The page shall not call `getUserMedia`, create an `AudioContext`, start a `MediaRecorder` or call `speechSynthesis.speak` before the caller taps Call. Tapping Call is the caller's acknowledgement. There shall be no pre-ticked box and no other way forward, and leaving the page shall always be possible.
7. The page shall link to a short privacy page (`/privacy.html`) in the picked language. The link shall be visible without scrolling on the intro screen at 360 × 640, and shall open in the same tab. See US-23.
8. The page shall not use Web Speech API recognition. Reason: the Worker API has no text-turn route, so the Chrome-only fallback of `tech.md` cannot work yet. Because it is off, the "Your browser sends your voice to its own speech service" line of `privacy.md` is never needed and never shown. If a text-turn route is added later, the fallback and its line come together or not at all. See open point C-6.
9. `?from=page100` shall not change the notices, the retention text or any rule in `privacy.md` (US-04.4).

### US-03 Language pick: EN, RU, TJ

As a caller, I want to pick my language before I call, so that the machine speaks it.

1. The intro screen shall show three language chips labelled "EN", "RU" and "TJ". Each chip shall carry an accessible name with the full language name in that language ("English", "Русский", "Тоҷикӣ") and shall use `aria-pressed` for the selected state, as in `call.html`. The chip values sent to the API are `en`, `ru` and `tg`.
2. The default selection shall be taken from `navigator.languages`: the first entry whose primary subtag is `en`, `ru` or `tg` (Tajik is `tg`). If none matches, the default is `en`. The choice shall not be stored.
3. When a chip is tapped, the page shall switch every visible string (title, notices, buttons, privacy link), the `lang` attribute of `<html>` and the document title to that language at once, with no reload.
4. While the call is running, the language chips shall be hidden. The call language is then set by the Worker and the core (a switch detected by Whisper arrives as `say.lang` on later lines). Each machine line shall carry `lang` equal to its `say.lang`, and the page chrome (button labels, status text) shall follow the `lang` of the most recent machine line.
5. When Tajik is selected, the intro screen shall state plainly: "No Tajik voice is available. The greeting is a recording. Questions appear as text and are read by a Russian voice." (`tajik_note`, written in Tajik). The line shall also stay visible in small type during a Tajik call (`voice.md`, `tech.md`). Nothing in the UI shall imply that the machine speaks Tajik aloud.
6. The page shall send the picked language as `lang` in `StartRequest`. The Worker's start response and later lines are the authority after that.

### US-04 The `?from=page100` station line

As a Page 100 visitor, I want the call page to become the station line, so that the two entries feel like one world.

1. The page shall read the `from` query parameter once at load. If the value is a key of `PAGES` (`src/shared/pages.ts`, `worker-api` US-09), the page shall use that `PageId` and send it as `page` in `StartRequest`. Any other value, or none, shall become `default` with no error and nothing sent that is not a `PAGES` key.
2. For each `PageId` the config object shall carry the i18n keys for: the tape label (`tapeLabelKey`), the intro title (`titleKey`), the intro sub line (`subKey`), the greeting text (`greetingKey`), and the end-screen sub line (`endedSubKey`). There shall be no `if (page === 'page100')` outside the config module (`tech.md`). **(Check: a grep for the literal `page100` outside `src/shared/pages.ts` and tests fails the build.)**
3. For `page100` the label shall read "Page 100: station line". The intro title shall be "You've reached the Page 100 station line." The intro sub shall be "Leave a message for the teletext station: a correction, an idea for a page, or something you saw on 666." The greeting text shall be "Page 100, station line. The transmitter is unattended. Who's calling, and what did you see?" The end sub shall say that the station has the message. All come from `call.html`, in en, ru and tg.
4. The page value shall change only the tape label, the title, the sub line, the greeting text and the end sub line. It shall not change the notices, the privacy link, the limits, the retention text, the controls or any visual state that carries meaning.
5. When a `speak` action has `say` of kind `template` with key `greeting`, the page shall render the greeting text from `PAGES[page].greetingKey`. For every other template key it shall use the i18n table directly (`worker-api` US-09.7, O-4).
6. The `default` page copy shall be generic: the label "Answering machine", the title "You're calling an answering machine." and the sub line from `call.html` without the car. The "Car for sale" strings of the design reference are demo data and shall not ship as the default. See open point C-2.

---

## 2. Starting the call

### US-05 The Call button

As a caller, I want one big Call button that picks up the line, so that I do not have to configure anything.

1. The intro screen shall show one primary button, "Call", at least 64 CSS pixels high, full width, with the styling of `.big` in `call.html`.
2. If `window.isSecureContext` is false, or `navigator.mediaDevices.getUserMedia` or `MediaRecorder` is missing, or no MIME type from US-13.1 is supported, then the page shall disable Call and show the message `cant_record` in the picked language ("This browser cannot record from the microphone. Please open this page in Chrome or Safari."). It shall not offer a half-working call.
3. When the caller taps Call, the page shall run these steps inside the tap handler, in this order, with no `await` before the first three:
   1. play the key clunk (US-11.2), which creates and resumes the `AudioContext`;
   2. unlock `speechSynthesis` by speaking one silent utterance (empty text, volume 0) and cancelling nothing else, so iOS allows later lines;
   3. unlock one `HTMLAudioElement` by playing a silent WAV, built in memory and played from a `blob:` URL (revoked afterwards), so the Tajik clip can play later (US-10.3). The Worker's CSP forbids `data:` media, so no `data:` URI is used and no audio file ships;
   4. call `navigator.mediaDevices.getUserMedia({ audio: true })`.
4. If `getUserMedia` fails with `NotAllowedError` or `SecurityError`, or `NotFoundError`, then the page shall show `mic_blocked` ("The microphone is blocked or missing. Allow it in your browser settings, then tap Call again.") with a Call button to retry. No call row exists at this point because `start` has not been sent.
5. When the microphone is granted, the page shall disable the audio tracks (`track.enabled = false`) until the caller holds the talk button (US-12.3), then send `POST /api/call/start` with `{ lang, page, deviceId? }` and show the connecting state (reels on, LED blinking, `status_connecting`).
6. The page shall request the microphone before `start`, not after. Reason: iOS Safari wants `getUserMedia` close to the tap, and an awaited fetch between them can lose the user gesture. If `start` then returns `ended: true`, the page shall stop all tracks at once (US-16.6).
7. When `start` returns 200 with `ended: false`, the page shall keep `callToken` and `seq` in memory and execute `actions` (US-07).
8. When `start` returns 200 with `ended: true`, the page shall execute the returned `speak` action (so the caller hears the same line the machine gives) and then show the screen for `endKind` (US-17).
9. The page shall add no delay, request or visual difference that depends on `endKind` before the response arrives. The screen for a caller who is not taken shall be produced by the same code path as a normal call start. Reason: the Worker answers an ignored caller in the same shape and timing class (`tech.md`), and the page shall not undo that.
10. While `start` is in flight the Call button shall be disabled, so a double tap cannot create two calls.
11. The page shall never retry `start` in a loop. A failed start shows an error screen (US-17) and waits for the caller.

### US-06 Optional device id (decision pending)

As the owner, I want a repeat caller recognised without fingerprinting, so that "I've heard your voice before" and naming can work.

This story is behind one constant, `DEVICE_ID_ENABLED`, which ships as `false`. It exists because `privacy.md` section 1 says no local storage is set for callers while section 5 says a random ID "kept by the caller's browser for this origin" is allowed. See open point C-4.

1. Where `DEVICE_ID_ENABLED` is true, the page shall create the id only after the caller taps Call, as 16 random bytes from `crypto.getRandomValues`, encoded as base64url (22 characters from `[A-Za-z0-9_-]`), and keep it in `localStorage` under one fixed key for this origin.
2. The page shall send it as `deviceId` in `StartRequest`. It shall send nothing else about the device: no User-Agent derivative, no canvas, audio, font or hardware probe.
3. If storage is unavailable or throws (private mode), the page shall continue without a device id and without an error.
4. Where `DEVICE_ID_ENABLED` is false, the page shall read and write no storage and send no `deviceId`.
5. Where it is true, the privacy page (US-23) shall say so in all three languages, and the change to `privacy.md` shall be made first.
6. The page shall never describe the device match as voice recognition (`privacy.md` section 6).

---

## 3. The machine's voice and screen

### US-07 Executing actions in order

As a developer, I want one place that turns server actions into screen and sound, so that the order is always the server's order.

1. The page shall execute the actions of every `CallResponse` strictly in the order received, one at a time, waiting for each `speak` to finish before the next action (`worker-api` US-13.7). **(PBT: for arbitrary action lists, the sequence of executed port calls equals the input order.)**
2. The page shall keep `seq` from the latest response and send it as `X-Call-Seq` or `seq` in the next request. **(PBT: `seq` sent equals the `seq` of the last applied response.)**
3. The page shall have at most one request in flight per call. A caller input that arrives while a request is in flight shall be ignored by the UI (the controls are disabled, US-12.4).
4. After executing a response that is not ended and whose last action is `speak` or `readback`, the page shall send `{ tag: 'speech_done' }`. After a response whose last action is `listen` or `show_keypad`, the page shall not send `speech_done`, because the core already asked for the next input. The last action is read from the raw action list, before unknown actions are skipped. **(PBT: `speech_done` is sent if and only if the response is not ended and its last raw action is `speak` or `readback`.)**
5. For a `readback` action the page shall show the read-back screen (US-14), speak the sentence built from it, and then wait for the caller. It shall send `speech_done` after that speech under the rule of item 4, because the core moves from `readback` to `listen` on it.
6. For `listen`, the page shall play the beep and enable the talk button (US-12). For `show_keypad`, the page shall follow US-15.4.
7. When a response has `ended: true`, the page shall execute its `speak` actions, then show the end screen for `endKind`, stop all timers, stop the microphone tracks, and send no further event. **(PBT: after an ended response, no request is made.)**
8. If a `speak` action has a template key, stall index or kind that the page does not know (a version difference between page and Worker), then the page shall skip that line silently and carry on. It shall not throw, show an error or stop the call. **(PBT: for arbitrary unknown keys, the executor completes.)**
9. The page shall never show, speak or store anything about a rule, a verdict, a flag, Haunt, a counter or a classification, because none is sent (`worker-api` US-13.3). It shall not infer one from `style` (US-18).

### US-08 Typed-out machine lines

As a caller, I want the machine's words to type out on screen as they are spoken, so that I can follow them and read them if my sound is off.

1. For every `speak` action, the page shall write the line into the screen area one character at a time, at `TYPE_MS_PER_CHAR`, using `textContent`, in the Special Elite face at the size of `.say` in `call.html` (`clamp(24px, 6.4vw, 30px)`).
2. A new machine line shall replace the previous one on the screen. The page shall not keep a scrolling history.
3. Each line element shall carry `lang` equal to the `say.lang` of the line, so that screen readers and font fallback pick the right language.
4. The page shall treat a line as finished when both the typing and the speech have finished, then wait `LINE_PAUSE_MS` before the next step (the order in `call.html`).
5. Every spoken line shall also appear as text. A caller with the sound off, or with no voice for the language, shall be able to complete the call from the screen alone. See US-09.5 and US-12.5.
6. The page shall not pass the typed characters to assistive technology one by one. The animated element shall be `aria-hidden="true"`, and the full line shall be written once into a visually hidden `aria-live="polite"` region at the moment the line starts.
7. For Tajik lines the text shall be large (at least the `.say` size) because it is the main channel (`voice.md`).
8. Where `prefers-reduced-motion: reduce` matches, the page shall show the full line at once (no typing animation) and shall wait for the speech, or for the estimated duration when there is no voice, before the next step.
9. **(PBT)** For arbitrary strings, including control characters, markup and very long text, the typed result after the animation equals the input string exactly, and no DOM node other than text nodes is created from it.

### US-09 Speech synthesis voice

As a caller, I want to hear the machine's lines in my language where my device can do it.

1. The page shall choose a `speechSynthesis` voice by the language of the line. For `en` use BCP 47 `en-US`, for `ru` use `ru-RU`. For `tg` use `ru-RU` (US-10). It shall prefer a voice whose `lang` starts with the language subtag and whose `localService` is true, then any voice with that subtag, then the engine default with `utterance.lang` set.
2. Voices load asynchronously in Chrome and Safari. The page shall wait for `getVoices()` to be non-empty or for the `voiceschanged` event, for at most `VOICES_WAIT_MS`, before the first line is spoken.
3. Rate and pitch shall follow `tape-sound.js`: normal `rate 0.95`, `pitch 1`. For a `style: 'possessed'` action: `rate 0.78`, `pitch 0.35`. The values shall live in one place.
4. Before speaking a line, the page shall call `speechSynthesis.cancel()`, so a late callback of the previous line cannot overlap.
5. If the voice list is loaded and holds no voice for the language (including `ru` for a Russian or Tajik call), then the page shall show `no_voice` ("No voice for this language is available on this device. The machine's lines appear as text.") in small type, speak nothing, and let the typing time set the pace of the call. If the voice list is still empty after `VOICES_WAIT_MS`, the page shall not show `no_voice`. It shall let the engine pick its default voice and rely on the watchdog of item 6.
6. Speech end events are unreliable on some engines (a line can be cut off by the OS, or `onend` never fires). The page shall start a watchdog for every line with the delay `SPEECH_WATCHDOG_BASE_MS + chars * SPEECH_WATCHDOG_PER_CHAR_MS`, and treat the line as ended when the watchdog fires. A late `onend` after that shall be ignored. **(PBT with a fake clock: for arbitrary lines and any pattern of `onend`, `onerror` and silence from the speech port, the executor finishes every line exactly once and never stalls.)**
7. If `speechSynthesis.speak` throws or fires `onerror`, the page shall treat the line as spoken and continue. It shall not show an error.
8. When the call ends or the caller hangs up, the page shall call `speechSynthesis.cancel()`.
9. The page shall speak only the text of the line. It shall not add stage directions, lists or markdown (`voice.md` output shape). For `readback` it shall speak the i18n `readback` sentence with `{digits}` replaced by `spoken` (`renderReadbackSentence`), and nothing else.
10. The page shall not speak while the caller is recording (US-12.4). Reason: the microphone would hear the machine.

### US-10 Tajik fallback

As a Tajik-speaking caller, I want to see the questions in Tajik and hear them read clearly, so that I understand the machine even though no Tajik voice exists.

1. For lines with `say.lang === 'tg'`, the page shall show the Tajik Cyrillic text large (US-08.7) and read it with the `ru-RU` voice (US-09.1). Mixed Tajik and Russian answers are accepted by the Worker and are not treated as an error by the page (`voice.md`).
2. For the read-back in a Tajik call, the page shall speak the Tajik sentence with the Russian digit words that the core puts in `spoken`, and shall show the digits as numerals in large type (`display`), as in US-14.2.
3. For the greeting (a `speak` action with `template` key `greeting` and `lang` `tg`, on the `default` page), the page shall try to play the owner's recorded clip:
   1. fetch `GET /api/call/greeting-clip`;
   2. on 200, create an object URL from the response, set it on the audio element unlocked in US-05.3, and play it;
   3. while the clip plays, show the line `greeting_clip_playing` instead of typed text, and the reels and LED as for a spoken line;
   4. when playback ends, or errors after sound has started, continue as the finished line;
   5. revoke the object URL when playback ends.
   6. if the browser cannot play the clip's MIME type (`canPlayType`), or playback fails or does not start within 3 s, fall back to item 4 (text and the Russian voice), because a clip that never produced sound would leave the caller with silence and no words.
4. If the clip request returns 404, fails, the clip cannot start (item 3.6), or the page is not `default`, then the page shall show the Tajik greeting as large text and read it with the Russian voice, exactly as for any other Tajik line (`voice.md`: if the owner has not recorded a clip).
5. The clip shall be held in memory only for the length of playback, never stored (`privacy.md` section 2). The clip bytes shall not be logged.
6. The notices, the Tajik statement of US-03.5 and the fallback text shall carry the same notice in written Tajik (`privacy.md` section 1).
7. Latin letters and digits shall not appear inside a Tajik sentence, except in the read-back numerals of US-14.2 (`voice.md`). **(Check: the Tajik rows of the i18n table contain no Latin letters, other than the placeholder name `{digits}`.)**

### US-11 Synthesised tape sounds

As a caller, I want the click, beep and hiss of an old machine, so that the page feels like one, without any audio file.

1. The sounds of `docs/design/tape-sound.js` shall be ported to a typed module `src/call/audio/tape-sound.ts` with named exports `clunk`, `beep`, `startHiss`, `stopHiss` and a `TapeSound` port interface that tests can fake. The module shall create sounds only with the Web Audio API. No audio file shall ship in the build (`tech.md`).
2. The `AudioContext` shall be created and resumed only inside a user gesture, which is the Call tap (US-05.3). Before that, every sound function shall be a no-op. If `AudioContext` is unavailable, every sound function shall stay a no-op and the call shall continue without sound.
3. The key clunk shall play on: the Call tap, a release of the talk button (as in `call.html`), each keypad key, the Yes and No buttons, and Hang up.
4. The beep shall be a 1 kHz sine, `BEEP_MS` long, with the envelope of `tape-sound.js`. It shall play when a `listen` action is executed, before the talk button is enabled (the 1 kHz beep of `BRIEF.md`). It shall not overlap speech.
5. The tape hiss shall start when a machine line starts and stop when it ends (`startHiss(false)` and `stopHiss`, as in `call.html`).
6. For a `style: 'possessed'` line, the page shall use `startHiss(true)`, which adds the louder hiss and the detuned drone with its slow wobble ("possessed tape wow"). It shall also use the lower rate and pitch of US-09.3.
7. All sound functions shall be safe to call repeatedly and out of order: `stopHiss` without `startHiss`, two `startHiss` in a row, and a call after the context is closed shall not throw. **(PBT over arbitrary call sequences on a fake `AudioContext`.)**
8. When the call ends, the page shall stop the hiss and any oscillators, and may close the `AudioContext`.
9. The sounds shall not be tied to motion preferences: reduced motion removes animation, not sound. The page shall keep the outputs quiet enough not to cover speech (gains of `tape-sound.js`: hiss 0.035, possessed 0.08, beep 0.18, master 0.7).
10. `Math.random` for the noise buffer is allowed here, because this is the shell and not `src/core/`.

---

## 4. The caller's input

### US-12 Beep, then hold to talk

As a caller, I want to hold a button while I talk and let go when I am done.

1. After a `listen` action and its beep, the page shall show the talk button, "Hold to talk" (`btn_talk`), at least 64 CSS pixels high, with the styling of `.big--talk`, and the status line `status_your_turn` ("Your turn. Speak after the beep.").
2. While the talk button is held, the page shall show the label "Release when done" (`btn_release`), the held style (`.is-held`), the LED solid red (`data-led="rec"`), the reels on and the level meter in its talking state, as in `call.html`. The LED shall be solid red only while the microphone is hot. In "your turn" it shall be off, and the status line says whose turn it is (this differs from `call.html`, which lights it earlier).
3. When the button is pressed, the page shall set the audio tracks to `enabled = true` and start the `MediaRecorder`. When the recording stops, it shall set them to `enabled = false` again. Between turns the microphone shall be muted.
4. The talk button shall be disabled, and a hold shall be ignored, while: a machine line is being spoken or typed, a request is in flight, the call has ended, or the keypad is open. The one exception is a background `haunt_tick` request (US-18.1): it does not disable the talk button, and a recording that ends while a tick is in flight shall be queued and sent as soon as the tick response has been applied, with the new `seq`. The talk button shall be enabled only after a `listen` action has been executed and until the next request starts.
5. If the page is in a state where the beep could not be heard (no `AudioContext`), the screen shall still show the visual cue of item 1 so the caller knows it is their turn.
6. The talk button shall be driven by Pointer Events with pointer capture (`setPointerCapture` on `pointerdown`), so that a finger that drifts off the button does not end the recording. `pointerup` and `pointercancel` shall end it. The `pointerleave` handling of `call.html` shall not be used.
7. The button shall also work by keyboard: Space or Enter held down starts, release ends, and key repeat shall be ignored (`call.html`).
8. For assistive technology that activates a control with a single `click` and no `pointerdown`, a `click` without a preceding pointer sequence shall toggle: the first starts recording, the next stops it. The label shall say which.
9. The page shall suppress the iOS long-press callout and text selection on the button (`-webkit-touch-callout: none`, `user-select: none`, and a `contextmenu` handler that prevents the default) and shall set `touch-action: none` on it.
10. If the hold lasts less than `MIN_HOLD_MS`, the page shall discard the recording, send nothing, show the hint `hold_hint` ("Hold the button while you talk. Let go when you are done."), and keep the talk button enabled. **(PBT: for any hold duration below `MIN_HOLD_MS`, no request is made.)**
11. If the hold reaches `MAX_HOLD_MS`, the page shall stop the recording and send it, as if the caller had released. The meter shall show the remaining time.
12. If the page loses visibility, the `pagehide` event fires, or the tab is backgrounded while recording, the page shall stop and discard the recording without sending it.
13. The page shall not start a second recording while one is active or while the upload is in flight.
14. Push to talk is the only voice input. The page shall not offer an always-open microphone, voice activity detection or auto-listening.

### US-13 Recording and upload

As a caller, I want my words sent to the machine and nothing else kept.

1. The page shall pick the `MediaRecorder` MIME type by feature detection, in this order, with the first one for which `MediaRecorder.isTypeSupported` is true: `audio/webm;codecs=opus`, `audio/mp4`, `audio/webm`, `audio/ogg;codecs=opus` (`tech.md`). **(PBT with a fake `isTypeSupported`: the result is the first supported entry of the list, or `null`.)** If the result is `null`, US-05.2 applies at load.
2. The page shall record into memory chunks and build one `Blob` when the recorder stops. It shall measure the declared duration in whole milliseconds from `performance.now()` between start and stop, plus `RELEASE_TAIL_MS`, clamped to `[0, MAX_HOLD_MS + RELEASE_TAIL_MS]`.
3. The page shall upload with `POST /api/call/turn`, headers `X-Call-Token`, `X-Call-Seq`, `X-Audio-Ms` and `Content-Type` equal to the Blob's type (parameters allowed, as `worker-api` US-02.3 accepts), and the Blob as the body.
4. Audio shall exist only in memory: in the recorder's chunks and the Blob, until the upload ends (success, final failure or discard), and then it shall be released (references dropped, `URL.revokeObjectURL` for any object URL). The page shall not write audio to any storage, to a download, or to `<audio>` playback. No audio of the caller's voice shall be replayed (`privacy.md` section 2).
5. While the upload and the model run, the page shall show the thinking state: `status_thinking` ("One moment."), reels on, LED blinking, the talk button disabled, and no spinner that moves under reduced motion.
6. If the response is 409 `busy`, the page shall wait `NET_RETRY_DELAY_MS` and re-send the same request, at most `BUSY_RETRIES` times.
7. If the request fails with a network error, the page shall wait `NET_RETRY_DELAY_MS` and re-send the same request once. If that also fails, the page shall discard the audio, show `send_failed` ("That did not go through. Please hold the button and say it again.") and enable the talk button again. The `seq` shall be unchanged, because the Worker did not process the request.
8. If the response is 409 `stale`, or 401, the call is over or out of step. The page shall show the end screen `line_dropped` ("The line dropped. Please call again.") and release the microphone (US-17.5).
9. If the response is 413 `audio_too_long`, the page shall show `hold_hint` and enable the talk button again. If it is 413 `payload_too_large` or 415, the page shall show `send_failed` and enable the talk button again.
10. If the response is 429, the page shall show the rate-limit end screen (US-17.4). It shall not retry.
11. If the response is 503 `ai_unavailable`, the page shall show the unavailable end screen (US-17.3). It shall not retry in a loop.
12. When the response is 200, the page shall execute its actions (US-07).
13. The page shall not send `X-Audio-Ms` outside 0 to 60 000, and shall not retry a request more than the numbers above allow. **(PBT with a fake network: for arbitrary sequences of failures, the number of requests per turn never exceeds `1 + 1 + BUSY_RETRIES`.)**

### US-14 Digit-by-digit read-back

As a caller, I want to hear my number read back one digit at a time and say whether it is right.

1. When a `readback` action arrives, the page shall show the read-back screen of `call.html`: the machine line (`readback` sentence with the digits), the number in large Michroma type from `display`, and the `spoken` words in small Special Elite type (the `.digit-read` line), and the question "Is that right?" in the machine's line.
2. The large number shall use `white-space: nowrap` with `font-size: clamp(20px, 6.4vw, 30px)` as in `.number`, and shall fit a 320 px wide viewport without horizontal scrolling for a 15-digit number with the plus sign and group spaces. In a Tajik call the digits shall also be shown large (US-10.2).
3. All three fields (`display`, `spoken`, and the sentence) shall be written with `textContent`.
4. The page shall show two buttons: "Yes, that's right" (`btn_yes`) sends `{ tag: 'confirm_yes' }`, and "No, that's wrong" (`btn_no`) sends `{ tag: 'confirm_no' }`. The talk button shall also be offered after the `listen` that follows the read-back, so the caller can answer yes or no by voice. A spoken answer goes to the Worker like any turn.
5. After `confirm_no` the page shall follow the actions it receives: the core says `readback_retry`, offers `listen` and `show_keypad` once, and on the second "no" goes to the keypad with no voice retry (`call-core` US-09.6 to 09.7). The page shall not decide this itself.
6. The page shall keep the last number shown in `readback` in memory only, so it can show it on the end screen (US-16.3) after a `confirm_yes`. It shall not store it.
7. The page shall never read the number back itself from the keypad or from a transcript. The only number it speaks or shows as "heard" is one that came in a `readback` action.
8. **(PBT)** For arbitrary `readback` actions, the displayed text equals `display` exactly, and the spoken text equals the i18n sentence with `{digits}` replaced by `spoken` and nothing else.

### US-15 Keypad fallback

As a caller, I want to type my number when speaking it does not work, and have the typed number win.

1. After the greeting has finished (the first `listen`), the page shall show a quiet button, "Type the number" (`btn_type_number`), under the talk button, as in `call.html`, and it shall stay available in every state until the call ends. Before that it shall be hidden.
2. When the button is tapped, the page shall replace the controls with the keypad of `call.html`: a 3 × 4 grid with 1 to 9, `+`, 0 and a backspace (`⌫`), each key at least 52 CSS pixels high, a large display of the typed value in Michroma type (initially `+`), a primary button "Use this number" (`btn_use_number`), a quiet button "Back" (`btn_back`) that returns to the previous controls, and a quiet button "I do not want to leave a number" (`btn_no_number`). Opening the keypad sends no request (the core ignores `keypad_opened`, and a request would cost a rate-limit count and race with `speech_done`). The keypad shall be reachable by keyboard and shall accept the keys 0 to 9, `+` and Backspace from a physical keyboard.
3. The typed value shall match `^\+?[0-9]{0,15}$` at all times. A `+` shall be accepted only as the first character, and digits beyond `KEYPAD_MAX_DIGITS` shall be ignored. **(PBT: for arbitrary key sequences, the value always matches the pattern.)**
4. When a `show_keypad` action arrives together with a `listen` action in the same response, the page shall make sure the "Type the number" button is shown and visible. When `show_keypad` arrives with no `listen` (the core is waiting for typed digits), the page shall open the keypad on its own.
5. "Use this number" shall send `{ tag: 'digits_typed', digits }` with the typed value. It shall be disabled while the value has no digit. The page shall not validate or normalise the number. The core's normaliser decides (`call-core` US-01). Typed digits always win over transcribed digits, and the page shall send them as typed and never merge them with anything (`call-core` US-04).
6. If the response to `digits_typed` has a `readback` action, the page shall show the read-back screen (US-14). If it has only `show_keypad`, the number was not accepted: the page shall keep the keypad open, keep the typed value, and show `number_invalid` ("That does not look like a phone number. Please check it and try again.") below the display. If it has no actions (the number was stored for later, `call-core` design 5.5), the page shall close the keypad, show `number_noted` ("Noted.") for the length of one line pause, and return to the previous controls.
7. "I do not want to leave a number" shall send `{ tag: 'refused_number' }`.
8. The keypad shall use buttons, not a text input, so that no soft keyboard opens and iOS does not zoom. The page shall contain no `<input>` element that can take caller text.
9. Typed digits shall be held in memory only, and cleared when the keypad closes after a send, when the call ends, or when the caller taps Back.
10. A keypad key tap shall play the clunk (US-11.3).

### US-16 Ending a call

As a caller, I want a clear end to the call, so that I know the machine has my message and the microphone is off.

1. When the server ends the call with `endKind: 'done'`, the page shall show the end screen: the machine's last line (normally "Message recorded. Goodbye.") kept large on the screen, the sub line `ended_sub` for the page (default: "The owner has your message." and for `page100`: "The station has your message."), reels stopped and the LED off, as in `done()` of `call.html`.
2. The end sub line shall not promise anything on the owner's behalf. In particular it shall not say that the owner will call back (`voice.md`: "I'll pass it on", never "he will call you back"). This replaces the sentence in `call.html`.
3. When a number was confirmed, the end screen shall show `ended_number` ("Your number: {digits}") with the digits from the last `readback` display. The number shall never come from the keypad value or from anywhere else (US-14.6). "Confirmed" means that the closing line followed a read-back with no `readback_retry` line in between. This covers a spoken "yes" as well as the Yes button, because the page cannot see a spoken answer.
4. The end screen shall show a quiet button "Call again" (`btn_call_again`) for `done` and for a hang-up. It returns to the intro screen with the same language and page, and starts nothing by itself. It shall not appear for `not_taking_calls`, `out_of_tape` or `rate_limited` (US-17).
5. The page shall show a quiet "Hang up" button (`btn_hangup`, 48 CSS pixels high) from the first line of the call until it ends. When tapped, the page shall: play the clunk, cancel speech, stop and discard any recording, send `{ tag: 'hangup' }`, stop all tracks, and show the hang-up end screen (`hung_up`, "Call ended.") without waiting for the response beyond one request. A `hangup` that fails shall not block the screen.
6. The page shall stop every microphone track (`track.stop()` on each track of the stream) and release the stream whenever the call ends for any reason: server end, hang-up, an error screen, `pagehide`, or an ended `start`. **(PBT with a fake stream: for every ending path, all tracks are stopped exactly once.)**
7. On `pagehide` while a call is live, the page shall send `{ tag: 'hangup' }` with `navigator.sendBeacon` to `/api/call/event` as a `Blob` of type `application/json` carrying `{ token, seq, event }`, and shall also stop the tracks. If the beacon is not sent or loses the race with a request in flight, the Worker's abandon sweep ends the call (`worker-api` US-18). The page shall not send `hangup` on `visibilitychange` alone, because iOS and Android hide the page for a permission prompt or an app switch.
8. While the page waits for the caller (not recording, not speaking, not in flight) and no Haunt tick is active (US-18), an idle timer shall run. If `IDLE_HANGUP_MS` passes with no pointer, key or touch interaction, the page shall send `hangup` and show the hang-up end screen. Reason: the Worker would end an idle call after 120 s anyway. The timer shall reset on any interaction and shall not run during Haunt ticks.
9. After any end, the page shall hold no token, no `seq`, no audio and no number.

### US-17 Ignored callers, out of tape, rate limits and errors

As a caller, I want to be told plainly when the line cannot take me, without any explanation that could reveal how I was judged.

1. When `endKind` is `not_taking_calls`, the page shall show exactly one line, "This line is not taking calls." (`not_taking_calls`), after any `speak` action of the response is done, with the reels stopped and the LED off. It shall show no other text, no button and no retry, and shall not mention a block, a rule or a reason (`voice.md`). The notices and the privacy link may remain at the foot of the page as on every screen. The Call button shall not return.
2. When `endKind` is `out_of_tape`, the page shall show the machine's line "The machine is out of tape for today. Please try again tomorrow." (`out_of_tape`), with no Call button and no retry. It shall not retry in a loop and shall not poll (`tech.md`). `retryAfterSec` shall not be used to schedule anything.
3. When the response is 503, 500 or a network failure at `start`, or 503 mid-call, the page shall show `unavailable` ("The machine is not answering right now. Please try again later.") and a Call button that the caller may press again. It shall not retry on its own.
4. When the response is 429, or `endKind` is `rate_limited`, the page shall show `too_many_calls` ("Too many calls from this connection. Please try again later."), with no Call button until the page is reloaded. If a `Retry-After` header is present and under one hour, the page may append the minutes to wait. It shall not retry on its own.
5. When the call is over or out of step (401 or 409 `stale` mid-call, or a second network failure on an event), the page shall show `line_dropped` with a Call button, and release the microphone (US-16.6).
6. Every error screen shall keep the page's tape label, the notices and the privacy link. It shall show no raw error code, message text from the server, stack trace or status number. The server's `message` field shall not be displayed. **(PBT: for arbitrary error bodies and statuses, the visible text is a member of the i18n table.)**
7. The screens for `not_taking_calls` and for a normal start shall be built by the same view code, differing only in the line and in the absence of controls. A caller shall not be able to tell, from layout shifts or delays added by the page, which one is coming (US-05.9).

### US-18 Haunt: ticks and no disclosure

As the owner, I want the Haunt clock to keep running on the Worker while a scammer is silent, without the page revealing anything.

1. While the last executed `speak` action had `style: 'possessed'` and the page is waiting for the caller (not recording, not speaking, no request in flight, not ended), the page shall send `{ tag: 'haunt_tick' }` every `HAUNT_TICK_MS`. It shall stop sending ticks when a later `speak` action has `style: 'normal'`, when the caller starts to record, and when the call ends. **(PBT with a fake clock: no tick is sent in any other state, and at most one request is in flight.)** A background `haunt_tick` in flight does not disable the talk button. A recording that ends meanwhile is queued and sent after the tick response, with the new `seq` (US-12.4).
2. A tick response shall be executed like any other response (it can carry the `haunt_end` line and `ended: true` at the cap).
3. The page shall change nothing visible because of `style: 'possessed'` other than the voice rate and pitch and the sound of US-11.6. It shall show no text, colour, label, torn-tape, red-frame or other effect that tells the caller they are being haunted, classified or flagged (`voice.md`, `BRIEF.md`: the spooky look is the owner's deck).
4. The page shall show no counter, timer or score of any kind about the call.

---

## 5. Look, motion, accessibility, browsers

### US-19 The caller page look

As a caller, I want a calm, minimal page that looks like the machine in the owner's deck.

1. The page shall follow `docs/design/call.html`: the felt-green background (`--felt`), a rounded plastic body (`.phone`) at most 420 px wide, a cassette header with the tape label, two reels and the red LED, a screen area for the machine's line, and a controls area. It shall use the same colour tokens, so the caller and the owner see one machine (`BRIEF.md`).
2. The cassette header shall be `aria-hidden` and decorative. The tape label shall come from the page config (US-04.2) and shall be written with `textContent`.
3. Reels shall turn (`data-reels="on"`) while the machine speaks, while the page is connecting, and while the caller records or the model is thinking. They shall be stopped on the intro and end screens. The LED shall blink while the machine speaks and be solid red while recording (`data-led`), as in `call.html`.
4. The page shall show a short status line under the screen area, in the picked language, for every state: `status_connecting`, `status_speaking`, `status_your_turn`, `status_recording`, `status_thinking`, `status_ended`. The status line shall carry the meaning that the reels and LED carry, so the meaning survives reduced motion and a missing screen view of the cassette.
5. Primary buttons (`.big`) shall be at least 64 CSS pixels high, quiet buttons (`.quiet`) at least 48, chips at least 44, with the shadows and press states of `call.html`.
6. The layout shall respect `env(safe-area-inset-*)` for notched phones and shall not scroll horizontally at any width from 320 px.
7. The intro screen shall show, in this order: the tape label, the title, the sub line, the machine notice, the recording notice (with the number sentence), the language chips, the Tajik statement (Tajik only), the Call button, the privacy link.
8. The page shall use no image files. Everything is CSS and text.

### US-20 Reduced motion

As a caller who prefers less motion, I want the same meaning with no movement.

1. Where `prefers-reduced-motion: reduce` matches, the page shall stop the reel rotation, the LED blink, the meter animation, the typing animation (US-08.8) and any transform on the button press, as `call.html` does for reels, LED and meter. The CSS shall use the media query and the page shall also listen with `matchMedia('(prefers-reduced-motion: reduce)')` so a change during a call applies at once.
2. The meaning shall stay: the LED shall be lit solid (dim red) while the machine speaks and solid red while recording, the status line of US-19.4 shall name the state, and the end screens shall be static.
3. The sounds shall continue (US-11.9). They are not motion.
4. **(Check)** No CSS animation or transition shall exist that is not covered by the reduced-motion rule. A test shall read the built CSS and fail if an `animation` or `transition` appears outside a `prefers-reduced-motion: no-preference` block or without a reduced-motion override.

### US-21 Accessibility and touch

As a caller using assistive technology, I want to use the page without sight of the cassette.

1. Every control shall be reachable and operable by keyboard, with a visible focus ring (`outline: 3px solid #1b6bff; outline-offset: 3px`, from `call.html`), and shall have an accessible name in the picked language.
2. Text and control contrast shall meet WCAG 2.1 AA (4.5:1 for text, 3:1 for large text and controls). The muted colour `#6d665a` on the plastic background shall be checked, and darkened if it fails.
3. The machine's current line shall be announced once through the `aria-live="polite"` region (US-08.6). Status changes (`status_*`) and errors shall be announced through a second polite region. A `role="alert"` shall be used only for the error screens of US-17.3 and 17.5.
4. Touch targets shall not overlap, and the pointer handling of the talk button shall not block scrolling elsewhere (`touch-action: none` applies to the button only).
5. The page shall not rely on colour alone: the recording state shall show the label "Release when done" and the status line as well as the red LED.
6. The text size shall scale with the browser's font-size setting (sizes in `rem` or `clamp` with `rem`), and the layout shall hold at 200% zoom without horizontal scrolling.
7. Each language's text shall use the right `lang` attribute so that screen readers pick the right voice, including `lang="tg"` on Tajik text.

### US-22 Chrome, Safari and iOS

As a caller on any common phone or computer, I want the call to work.

1. The page shall work in the current and previous major versions of Chrome (Android, Windows, macOS, Linux), Safari on macOS, and Safari on iOS 15 and later. Chrome, Firefox and Edge on iOS use the same WebKit engine and shall behave as Safari on iOS. Firefox desktop is best-effort and not a release criterion.
2. The Vite build target shall be set so that the output runs on Safari 15 (no syntax or API newer than that without a feature check).
3. On Safari and iOS the page shall record `audio/mp4` (US-13.1) and shall work with the following known constraints: audio and speech start only after a user gesture (US-05.3), `speechSynthesis` voices load late (US-09.2), `getUserMedia` needs a secure context and the user's permission on each visit, and the hardware silent switch can mute sound. The last shall be harmless because every line is also on screen (US-08.5).
4. On Chrome the page shall use `audio/webm;codecs=opus`. It shall handle Chrome's `speechSynthesis` behaviour of silently dropping long utterances through the watchdog (US-09.6). Machine lines are at most 25 words, so a line is shorter than the usual cut-off.
5. The page shall not use any API that needs a permission other than the microphone. No geolocation, notification, clipboard-read or storage-persist request.
6. The manual device checklist (US-24.5) shall be run on: Chrome on Android, Chrome on desktop, Safari on macOS, and Safari on a real iPhone, before release.
7. If a browser lacks something this spec relies on, the page shall fail closed at load (US-05.2), never half-way through a call.

---

## 6. Strings, privacy page

### US-23 The i18n table and the privacy page

As a developer, I want every caller-facing string in one table, and as a caller I want the privacy facts in my language.

1. The page and the Worker shall read caller-facing text only from `src/shared/i18n.ts` (`tech.md`: no inline strings). The table shall be keyed by `Lang` and key, exported as `I18N`, with `t(lang, key)` and `renderSay(say: SpeakSpec, lang: Lang, page: PageId): string` (the function the Worker needs, `worker-api` design 13.2). `renderSay` shall resolve a `template`, a `stall` (`stall_{index}`), a `generated` and a `personal` spec to text, with the page rule of US-04.5. It shall return a string and never throw. `tryRenderSay(...)` shall return `string | null`: `null` for an unknown template key, an out-of-range stall index or an unknown spec kind, so the page can skip that line (US-07.8). `renderSay` shall return `tryRenderSay(...) ?? ''`.
2. The table shall contain every key of `voice.md` ("Template lines"): `greeting`, `didnt_catch`, `ask_who`, `ask_reason`, `ask_more`, `ask_number`, `readback`, `readback_retry`, `closing`, `not_secrets`, `i_am_machine`, `cant_answer`, `emergency`, `snoozed`, `heard_before`, `haunt_drop`, `haunt_end`, `out_of_tape`, `not_taking_calls`, `notice`.
3. The table shall contain at least 12 Haunt stall lines per language, `stall_0` to `stall_11` or more, with the count in a constant read by the core's `stallCount` check. Every stall shall: be one or two short sentences of at most 20 words, contain no digit, no URL, no name and no instruction, and pass the core's `filterHauntOutput` unchanged. **(PBT or example test over every stall in every language.)**
4. The table shall contain the page keys this spec uses: `notice_machine`, `notice_number`, `tajik_note`, `no_voice`, `cant_record`, `mic_blocked`, `btn_call`, `btn_talk`, `btn_release`, `btn_yes`, `btn_no`, `btn_type_number`, `btn_use_number`, `btn_no_number`, `btn_back`, `btn_hangup`, `btn_call_again`, `hold_hint`, `send_failed`, `number_invalid`, `number_noted`, `unavailable`, `too_many_calls`, `line_dropped`, `hung_up`, `ended_sub`, `ended_number`, `greeting_clip_playing`, `privacy_link`, `status_connecting`, `status_speaking`, `status_your_turn`, `status_recording`, `status_thinking`, `status_ended`, `page_default_title`, `page_default_sub`, and the page-config keys of US-04.2 for each `PageId`, named `page_{id}_tape`, `page_{id}_title`, `page_{id}_sub`, `page_{id}_greeting` and `page_{id}_ended_sub` (the `default` page uses `greeting` for its greeting text and the `ended_sub` copy under `page_default_ended_sub`).
5. **(PBT / exhaustive test)** Every key exists in `en`, `ru` and `tg`, no value is empty, no value contains the substring `TODO` in a shipped build, and every `{placeholder}` in the English value appears in the other two. A key added in one language and missing in another shall fail the build.
6. Every Russian and Tajik value shall be written by a native speaker. A value that is not yet reviewed shall carry `TODO(native review)` in a comment and be listed in the README section "Native review needed", so that the list is checkable. Russian uses "вы" and Tajik uses "шумо" (`voice.md`).
7. Machine lines in the table shall obey `voice.md`: calm and polite, no exclamation marks, no emoji, no slang, no claim to be human, no promise on the owner's behalf, no verdict. The page-only strings follow the same tone.
8. **(PBT)** For arbitrary `SpeakSpec` values (with arbitrary strings in `generated` and `personal`), `renderSay` returns a string, never throws, and for `template` and `stall` kinds the result is a member of the table.
9. `/privacy.html` shall be a static page with no script, in en, ru and tg, selectable by `#en`, `#ru` and `#tg` and by the same language chips. It shall say, with the same facts as `privacy.md`: who runs the line (the owner who gave out the link), that the caller talks to a machine, that audio is sent to the service for transcription and is not stored, that the words are kept as text for the owner only, that a callback number the caller confirms is kept, that nothing goes to third parties, that the text is deleted after 30 days (the figure comes from the one retention constant, `worker-api` US-30.1), that no cookie or analytics is used, and (where `DEVICE_ID_ENABLED`) the random id. It shall carry the same CSP and fonts as the call page.
10. A change to the notice, the privacy text or the retention number in one language and not in all three shall fail review (`privacy.md` checklist). A test shall check that the retention number in the privacy page equals `RETENTION_DAYS`.

---

## 7. Structure and ports (informative, shapes the tests)

```
index.html                         call page entry (Vite, repo root)
privacy.html                       static privacy text (repo root)
src/call/
  main.ts                          composition root, no rules
  constants.ts                     the table above
  model/                           pure: types, initial, reduce, pump, derive, timers, view-model, support
  protocol/                        pure: wire (decodeResponse), net-plan (retry decisions)
  input/                           pure: keypad, hold
  speech/                          pure: voices, line, clip
  audio/                           mime (pure), tape-sound (US-11), capture (shell)
  io/                              browser adapters: ports, api, speech-port, clip-port, device-id, clock, probe
  ui/                              controller, dom, animator, events, announce
  styles/ fonts/                   CSS and WOFF2 files (no inline style)
src/shared/
  api.ts  pages.ts  i18n/  retention.ts   shared with the Worker
test/call/                         mirrors src/call/, plus helpers/
```

Ports (interfaces the controller receives, with fakes in `test/call/`): `Api` (fetch), `Speech` (voices, speak, cancel), `Sound` (the `TapeSound` interface), `Recorder` (start, stop, mime), `Clock` (now, setTimeout, setInterval), `Dom` (a minimal render interface that takes only strings), `Storage` (device id only).

## 8. Testing and checks

### US-24 Test strategy

1. The logic modules in section 7 shall be written against the ports, so Vitest runs them in Node with no browser and no DOM. The glue in `main.ts` shall stay free of rules. No new dev dependency shall be added without approval (`tech.md`). A DOM test library (jsdom or happy-dom) or a browser runner (Playwright) is not in the allowed list. See open point C-5.
2. Example tests shall cover: the greeting and read-back flow with scripted `CallResponse` values; `speech_done` rules; every error and end screen of US-17; the Tajik clip path with 200, 404 and a stalled clip; the typed-versus-transcribed flow (`digits_typed` sent as typed); the mic-denied path; the unsupported-browser path; the ignored-caller start; the double-tap guard; and `?from=page100` against the page config.
3. The **(PBT)** items of this spec shall each have one test file in `test/call/`, with `FC_RUNS` as in the README. The state-machine style invariants of the controller shall be checked over arbitrary sequences of UI events and scripted responses: at most one request in flight; no request after `ended`; no request carrying a stale `seq`; the microphone muted outside a hold; all tracks stopped on every end; no recording while speaking; no tick outside Haunt-style waiting.
4. `npm run check` shall add three grep rules for `src/call/`: no `innerHTML`, `outerHTML`, `insertAdjacentHTML` or `document.write`; no `fetch(` to a host other than same-origin paths; no `console.` in non-test code. It shall also fail if the built `dist/index.html` contains an inline `<script>`, `<style>` or `style=` attribute, or a third-party URL.
5. A manual device checklist (`docs/call-page-checklist.md`, written with the design) shall be run before release on the four platforms of US-22.6, with these steps: notices visible without scrolling; Call prompts for the microphone only after the tap; greeting speaks (or, in Tajik, plays the clip or reads with the Russian voice); beep then hold-to-talk records and uploads; a spoken number is read back digit by digit; "No" twice reaches the keypad; a typed number is read back and wins; the end screen shows "Message recorded."; an ignored device shows "This line is not taking calls"; reduced motion on shows no animation; microphone indicator goes off at the end; background and lock the phone mid-call, then return.
6. The page shall not be tested against the real Workers AI. It is tested against scripted responses. The full path (page, Worker, models) is covered by the Worker's scenarios and the manual smoke run.

---

## Deviations from the design reference (`docs/design/call.html`)

| Reference | Real page | Why |
|---|---|---|
| Simulated flow with canned "heard" and follow-up lines | Real flow from `CallResponse` actions | The reference is explicitly simulated. |
| `innerHTML` to build screens | `textContent` and DOM nodes only | `tech.md`, `privacy.md` section 3. |
| Google Fonts links, inline `<style>` and `<script>` | Self-hosted WOFF2, external CSS and JS | CSP of `worker-api` US-03.3, `privacy.md` section 8. |
| Button "Call the machine" | Button "Call" | The brief says "a big Call button". |
| Chip labels "English", "Russian", "Tajik" | Chips "EN", "RU", "TJ" with full accessible names | The request for this spec. |
| One combined notice | Machine notice and recording notice, both before the microphone | `privacy.md` section 1. |
| End sub line "will call you back on X if it's a fit" | "The owner has your message." plus the confirmed number | `voice.md`: the machine never promises what the owner will do. |
| Tape label and title "Car for sale" | Generic default copy, with the car text as demo data only | The page has no data source for the listing (open point C-2). |
| `pointerleave` ends the hold | Pointer capture, `pointercancel` ends the hold | A drifting thumb on iOS must not end the recording. |
| Keypad "Use this number" accepts anything and calls `done()` | Sends `digits_typed`, then follows the actions | The core validates and reads back the number. |
| "No, let me type it" sends the caller straight to the keypad | "No, that's wrong" sends `confirm_no`, and the keypad is always available | The core owns the retry sequence (`call-core` US-09). |

## Open points and needs from other specs

| # | Point | Assumed here |
|---|---|---|
| C-1 | **Notice wording across steering files.** `voice.md` `notice` repeats the machine sentence, and `privacy.md` wants a separate machine notice and a mention of the callback number, which the `notice` text lacks. | Two elements (`notice_machine`, `notice` plus `notice_number`). The sentence "You are talking to an automated answering machine." then shows twice, so propose changing `notice` to start at "What you say is kept as text for the owner. No audio is stored." Needs your confirmation and an edit in `voice.md` and `privacy.md`. |
| C-2 | **Default page copy and tape label.** The design shows "Car for sale", but the owner's listing is not in any API. | Generic default copy. If the owner should set the label, the Worker needs a setting and a field in `StartResponse`, and the label must be treated as untrusted text. |
| C-3 | **Font glyph coverage.** Michroma, Instrument Sans and Special Elite may lack Cyrillic Extended letters used in Tajik (ӣ, ӯ, қ, ғ, ҳ, ҷ). | Check before release (US-01.5). Fall back to a system face per glyph. If this looks bad, pick a self-hosted Cyrillic-capable monospace for Russian and Tajik lines. |
| C-4 | **Device id vs "no local storage".** `privacy.md` sections 1 and 5 disagree (`worker-api` O-2). | `DEVICE_ID_ENABLED = false`, so "I've heard your voice before", repeat counts and device-based Ignore and Never do not match until you decide. One of the two privacy sentences must change first. |
| C-5 | **Test tooling for DOM glue.** The allowed dev dependencies have no DOM environment or browser runner. | Logic behind ports in Node, glue checked by the manual checklist. Adding `happy-dom` or Playwright is optional and needs approval. |
| C-6 | **Web Speech fallback.** No text-turn route exists in `worker-api`, so the Chrome-only fallback of `tech.md` is off. | Not implemented. Adding it needs a `POST /api/call/turn-text` route in the Worker, a rate-limit bucket, and the extra privacy line. |
| C-7 | **Stale response has no `seq` hint.** A 409 `stale` ends the page's call, because the page cannot learn the right `seq`. A lost response to a processed request therefore ends the call. | Accepted for simplicity. `worker-api` could return the current `seq` in the 409 body so the page can resume. |
| C-8 | **Tajik greeting clip text.** While the clip plays, the page shows `greeting_clip_playing` and no text, because the clip's words are the owner's and may differ from the template text. | A deaf Tajik caller sees no greeting words. If the owner should supply a transcript, add a setting. |
| C-9 | **Idle hang-up (US-16.8).** The 90 s client timer is a page choice that the brief does not state. | Kept, because the Worker ends an idle call at 120 s anyway. Remove if you prefer the machine to wait. |
| C-10 | **Microphone before `start` (US-05.6).** An ignored caller sees the microphone prompt before "This line is not taking calls". | Accepted for iOS reliability. The tracks stop at once. The alternative (`start` first) hides the prompt from ignored callers but risks the iOS gesture. |
| C-11 | **`README` native-review list.** The i18n table adds many new strings beyond those in the README today. | Add them to the README list as they land (US-23.6). |
