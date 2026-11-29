# Privacy steering

`BRIEF.md` is the source of truth for product behaviour. `tech.md` fixes the stack and the safety rules for model output. `voice.md` fixes what the machine says. This file fixes what the product knows about people, how long it keeps it, and what it tells them. If this file disagrees with `BRIEF.md`, follow `BRIEF.md` and fix this file. Where it overlaps with `tech.md` (no audio stored, no logging of personal data, PIN hashing, retention), the rules are the same and `tech.md` wins on implementation detail.

The product talks to strangers on behalf of one owner. Callers did not sign up for anything, so the default is to collect as little as possible and to be plain about what is collected.

## Principles

1. **Tell first.** The caller is told what happens to their words before the microphone opens.
2. **Keep text, not sound.** Transcripts only. No audio is stored.
3. **Only the owner sees it.** Nobody else reads a transcript, and no third-party service receives caller data.
4. **Keep it for 30 days.** Then it is deleted automatically.
5. **Hash what identifies.** The owner PIN and the device ID are stored only as salted hashes.
6. **No biometrics.** The machine never identifies a person by their voice.
7. **No secrets in the repo.** The repo is public.

## 1. Notice before the microphone

- Two notices appear on the call page before the mic opens, and both are visible without scrolling on a phone:
  1. **Machine notice:** "You are talking to an automated answering machine." (BRIEF.md, `tech.md`)
  2. **Recording notice:** the i18n key `notice`: "You are talking to an automated answering machine. What you say is kept as text for the owner. No audio is stored." This matches the wording in `docs/design/call.html`.
- Both exist in en, ru and tg, are shown in the language the caller has picked, and are reviewed natively for ru and tg (see `voice.md`).
- `getUserMedia` is not called until the caller taps Call, after the notice has been on screen. Tapping Call is the caller's acknowledgement. There is no pre-ticked box and no dark pattern: Call is the only way forward, and leaving the page is always possible.
- The notice must be true. Audio does leave the browser: it is sent to the Worker, passed to Whisper on Workers AI, and discarded (section 2). The wording says "No audio is stored", never "nothing is recorded" or "nothing leaves your device".
- The notice names the one thing the owner may keep that the caller said into the machine: the callback number, if the caller gives one. The machine's closing line and the deck show the same number the caller confirmed.
- If the Web Speech recognition fallback is used (Chrome only), the browser sends audio to the browser vendor's speech service, outside our control. Before the fallback starts, the call page shows one extra line: "Your browser sends your voice to its own speech service." The fallback is never used silently. If the line is not shown, the fallback is off.
- The Tajik greeting clip and the Tajik fallback text carry the same notice, in written Tajik. The owner's pre-recorded greeting is the only audio the product plays that was recorded by a person.
- The call page links to a short privacy text with the same facts as this file, in en, ru and tg. It says who runs the line (the owner who gave out the link) and how long data is kept.
- `?from=page100` changes the tape label, greeting and copy. It does not change the notice, the retention or any rule in this file.
- No cookies, local storage or tracking are set for callers. The call page sets no analytics, no ads and no third-party scripts.

## 2. No audio is stored

- Caller audio exists in memory for the length of one request: browser, Worker, Whisper, transcript. Then it is gone.
- No audio is written to D1, R2, KV, disk, logs or the browser's storage. There are no audio blobs anywhere. The Worker does not keep the request body after the Whisper call returns.
- The deck plays back the machine's side of the conversation as synthesised speech, generated in the owner's browser from stored text. Nothing audio-shaped is fetched from the server for playback. No audio of the caller's voice is replayed.
- **The one exception** is the owner's own Tajik greeting clip (`tech.md`, `voice.md`). It is the owner's voice, recorded by the owner in the deck, kept as a small audio file for the owner's own use, and it is never a recording of a caller. It is deleted when the owner deletes it or removes their data.
- The Worker rejects over-long uploads (60 s of caller audio per call), so a single request cannot carry a long recording.
- Duration and size are measured and used for the caps. They are not stored with anything that would identify the caller.

## 3. Transcripts are for the owner only

- A transcript is text, stored in D1 as part of a message row. It is shown only on the deck, behind the owner's private link and PIN.
- **What is stored in a message row:** the transcript, the machine's side of the conversation, the brief, the type and reason, the language, the confirmed callback number (if given), timestamps, the hashed device ID (section 5) and the owner's flags. It is the minimum the deck needs.
- **What the caller is asked for:** a name, a reason and a callback number, the last only at the end (`voice.md`). The machine never asks for passwords, PINs, one-time codes, card numbers, CVV, passport or ID numbers, account numbers or money.
- **Scrubbing.** If a caller reads out secrets anyway, code removes long digit runs from the stored transcript. Only the confirmed callback number is kept. The brief never repeats a code or payment detail beyond naming the kind of data that was asked for (`voice.md`).
- **Whisper output is untrusted** (`tech.md`): bounded in length, control characters stripped, treated as data. Tajik transcripts get the code-added marker "auto-transcribed, check the wording".
- **No third parties.** Caller text goes only to the Worker, Workers AI (the models named in `tech.md`) and D1, all in the owner's own Cloudflare account. No analytics service, no logging service, no external API, no model provider outside Workers AI. The product does not sell, share or train on the data.
- **The Haunt prompt carries no owner data** (`tech.md`, `voice.md`). The model never receives the owner's name, number, address or schedule, and in Haunt it never receives or returns real personal data.
- **Logs.** The Worker logs event names and counts only. It never logs transcripts, phone numbers, PINs, audio, device data or IP addresses.
- **The owner reads, the machine does not tell.** The machine never says to a caller whether they were classified, snoozed or blocked (`voice.md`). The deck's personal data (names the owner gave callers, notes, flags) is the owner's and is not shown to callers.
- **Rendering.** Caller-derived text is rendered with `textContent`, never `innerHTML`. A caller's link or number in a brief is described ("contains a link") and is not made tappable.
- **Check a message.** Text or voice messages pasted or uploaded into the deck follow the same rules: voice is transcribed and discarded, the text is stored as a track, and it is deleted on the same schedule.

## 4. Retention: 30 days, then deleted

- Message rows are deleted 30 days after they were created. A Cron Trigger (Workers Free) does it daily and also prunes the `rate_limit` table.
- The owner can delete a track at any time from the deck. Delete means the row is removed from D1, not hidden. There is also a way to delete everything.
- Deleting the owner's data also deletes the owner's Tajik greeting clip.
- Deleting a track removes the hashed device ID tied to it. A device flagged as SCAM stays flagged only while at least one track from it exists. Once the last track is gone, the flag is gone too.
- The retention period is stated in the privacy text and on the deck settings page. The number lives in one constant. A change to it needs a change to the text in all three languages.
- Rate-limit counters hold a salted IP hash, a window start and a count, and are pruned by the same cron job. They are not linked to message rows.
- A backup of the database, if the owner makes one, is the owner's responsibility. The product does not create backups of its own.
- A test covers the cron: a row older than 30 days is deleted, a row newer than 30 days is kept. The cutoff is computed from an injected clock (`tech.md`: no `Date.now()` in `src/core/`).

## 5. Hashed identifiers

### Owner PIN

- The PIN is never stored in plain text and never logged.
- It is stored as a salted hash made with PBKDF2 or scrypt through Web Crypto, with a per-install salt and a work factor chosen for the Worker's CPU limit on the Free plan.
- Comparison is in constant time.
- Sessions use an `HttpOnly`, `Secure`, `SameSite=Strict` cookie. PIN attempts are rate-limited per IP.
- The PIN and the private deck link are the only credentials. They are set by the owner at install time, not shipped in the repo, and the owner can change them.

### Device ID

- The device ID exists only for repeat-caller features: "I've heard your voice before" for a device already flagged SCAM, "Aziz called twice while you were busy", Ignore and Never, and the stacked ghost tracks.
- It is a salted hash of device data. The raw value is never stored, never sent to the Worker in readable form where avoidable, and never logged.
- The salt is per install, so a device cannot be tracked across different owners' machines, and the hash cannot be looked up elsewhere.
- Only the minimum data goes into it, such as a random ID kept by the caller's browser for this origin. The call page does not fingerprint with canvas, audio, fonts or hardware probes. If a stable ID is not available, the feature simply does not match.
- Callers who clear their browser data get a new device ID. The product does not try to re-link them.
- Callback numbers are used for recognising a known person ("Aziz") only after the owner has named them. The owner decides. The machine does not build a profile on its own.
- The IP address is never stored raw. Rate limiting uses a salted hash (section 4).

## 6. No voice biometrics

- The machine does not identify, verify or profile anyone by their voice. It does not compute voiceprints, speaker embeddings, pitch statistics or any other voice feature for matching.
- "I've heard your voice before" is a **device** match against a salted hash (section 5). It is a line in the machine's persona, and it must not be described in the UI, the README, the docs or the video as voice recognition.
- The machine never says it is identifying someone by voice, and the line is never used as a threat in Haunt (`voice.md`).
- Whisper is used only to turn speech into text and to report the language. Its language result is used to pick the caller's language and is stored as a plain language code, nothing else.
- The classifier works on the words, not the sound. It is not given audio and does not judge accents, age, gender or nationality. The brief states observed behaviour ("asked for an SMS code"), never a trait of the person.
- Spoken digits are read as text by Whisper. No audio feature is kept to check them.

## 7. Never commit secrets

- There are no secrets to commit: the Workers AI `AI` binding replaces an API key (`tech.md`). If a secret-looking string appears in a diff, something is wrong.
- Never commit: API tokens, Cloudflare account IDs where avoidable, the PIN, the PIN salt, the device-hash salt, the IP-hash salt, the deck's private link, session secrets, `.env` and `.dev.vars` files, real database exports, real transcripts, real phone numbers, or the owner's Tajik greeting clip.
- Salts and the PIN hash are set per install (with `wrangler secret put` or the deck's first-run setup) and are never read from the repository. `wrangler.jsonc` holds bindings and names only.
- `.gitignore` covers `.env*`, `.dev.vars`, `.wrangler/`, local D1 state, exports and any `*.sqlite` file.
- **Hook:** a pre-commit key-pattern check fails on secret-looking strings (long tokens, `Bearer ` values, private key headers, AWS and Cloudflare key shapes). `npm run check` runs it too (`tech.md`).
- **Fixtures and tests:** transcripts in `test/` are invented. Phone numbers in examples use unreachable or reserved ranges. No real person's name, number or voice is used. The `+992 90 000 0000` style in the design references is the pattern to follow.
- **Screenshots and the demo video** use invented data and a demo deck. No real owner, real caller, real PIN or private link appears in them.
- If a secret is committed by mistake, treat it as leaked: rotate it first, then remove it from the history. Deleting it in a later commit is not enough.
- Dependencies: keep to the minimum (`tech.md`). A new runtime dependency that sends data anywhere is not allowed.

## 8. Self-hosted assets and requests

- `docs/design/deck.html` and `docs/design/call.html` load fonts from Google Fonts. The real pages self-host Michroma, Instrument Sans and Special Elite in the build (`tech.md`). A caller's browser makes no request to a third-party host just by opening the call page, so no third party learns that a caller opened the link.
- The Content Security Policy blocks inline script and third-party origins. `Referrer-Policy` is set so the call link is not leaked onwards. Microphone permission is allowed for this origin only.
- API responses carry `Cache-Control: no-store`.

## Review checklist for any change that touches data

- Does the caller see the notice before the mic opens, in their language, and is the notice true?
- Is any audio written anywhere? Remove it. (Exception: the owner's Tajik greeting clip.)
- Is a transcript, number, PIN, device value or IP written to a log or sent to a third party? Remove it.
- Does a new field in a message row have a purpose the deck needs? If not, drop it.
- Is every new row type covered by the 30-day cron and by owner delete?
- Is a new identifier stored raw? Hash it with a per-install salt, or do not store it.
- Does any text or code describe the device match as voice recognition? Rewrite it.
- Does the diff contain a key, salt, PIN, private link, `.env` or real personal data? Stop and rotate.
- Does the change ask the caller for something beyond name, reason and callback number? Remove it.
- Does the notice, privacy text or retention number change in one language but not in en, ru and tg together?
