# Answering Machine

The home answering machine, back with a brain. Put a call link where you would put your phone number. Strangers talk to the machine in their browser, and it screens every call for you. Scams get flagged with the reason in plain words. Real callers leave a short brief and a confirmed callback number you can dial in one tap.

> Kiroween 2026 entry, category Costume Contest. Work in progress.

## Native review needed

Every item below was written without a native speaker and is marked `TODO(native review)` in the code. A native speaker of Russian and of Tajik must review each one before release (`voice.md`, design D15). English entries are not listed.

Russian (`ru`) and Tajik (`tg`):

- **Digit words**: `src/core/phone/digit-words.ts`. Russian words for 0 to 9. Tajik words for 0 to 9, including the spelling variants Whisper produces (`ӯ`/`у`, `ҷ`/`ч`, `ҳ`/`х`).
- **Plus words**: `src/core/phone/digit-words.ts`. "плюс" in the Russian and Tajik tables.
- **Filler words**: `src/core/phone/digit-words.ts`. Words skipped inside a spoken number.
- **Repeat words**: `src/core/phone/digit-words.ts`. Russian "дважды", "трижды", "два раза", "три раза". The Tajik repeat table is empty on purpose, so Tajik "double five" returns no number until a native speaker supplies the words.
- **Phrase lists**: `src/core/text/phrases.ts`. For each language: "I am real" (`real`), `distress`, `emergency`, `refusal`, `yes`, `no`, `verdict` and `promise`. Tajik callers often mix Tajik and Russian, so check that mixed speech is covered.
- **Read-back**: `src/core/phone/readback.ts`. The Russian "плюс" and the Russian digit words that Tajik calls also use, because a Russian voice reads them. The Tajik `readback` sentence used in `test/core/readback.test.ts` is a placeholder for the i18n text.
- **Test copies**: `test/core/readback.test.ts`, `test/core/readback.property.test.ts`, `test/core/confirm.test.ts` and `test/core/normalise.test.ts` repeat some of these words. Update them together with the source lists.

Call page, Russian and Tajik (`.kiro/specs/call-page`, US-23.6):

- **Russian table**: `src/shared/i18n/ru.ts`. Every entry carries a `TODO(native review)` comment (the marker is in the comment, never in the value). This covers the `voice.md` template lines, the page copy for `default` and `page100`, the notices (`notice_machine`, `notice`, `notice_number`), `tajik_note`, `no_voice`, `cant_record`, `mic_blocked`, the buttons, the hints, errors and end-screen texts, and the `status_*` lines. Check "вы" is used throughout.
- **Tajik table**: `src/shared/i18n/tg.ts`. Same keys, same marker on every entry. Check the polite "шумо", short common words that a Russian voice reads clearly, and that no Latin letters or digits appear inside a sentence (only `{digits}`). The Tajik notice and `tajik_note` are legal-style text, so read them with extra care.
- **Tajik stall lines**: `stall_0` to `stall_11` in `src/shared/i18n/tg.ts`. These are the only Tajik text used in Haunt, because free Tajik generation is off there. Check that each line is natural, gentle, has no digit, name or instruction, and is at most 20 words. The Russian stall lines in `ru.ts` need the same review.
- **Privacy page**: `privacy.html`. The Russian section (`#ru`) and the Tajik section (`#tg`) are each marked with a `TODO(native review)` HTML comment. Check them against `privacy.md` fact by fact, including the retention sentence. A change to any fact must be made in en, ru and tg together.
- **Minute units**: `src/call/model/view-model.ts`. `MINUTE_UNIT` ("мин", "дақ") is used for the "try again in N minutes" text on the rate-limit screen. Move it into the i18n table when a key exists.
- **Leftover table**: `src/shared/i18n.ts` is the earlier single-file table from the Worker spec and still has three `TODO(native review)` markers. It is replaced by `src/shared/i18n/`. Remove it once nothing imports it, and drop this item.
- **Tajik clip and fonts**: the Tajik letters Ӣ ӣ Ӯ ӯ Қ қ Ғ ғ Ҳ ҳ Ҷ ҷ must render in the self-hosted fonts and be read by the Russian voice on a real device (`docs/call-page-checklist.md`).

## First-run install

You need a free Cloudflare account and `wrangler` logged in. Nothing here costs money.

1. Create the database: `wrangler d1 create answering-machine`. Copy the `database_id` it prints into `wrangler.toml`, replacing the placeholder `REPLACE_WITH_DATABASE_ID`. The repo keeps the placeholder on purpose. Do not commit your real id.
2. Apply the migrations: `wrangler d1 migrations apply answering-machine --remote`.
3. Set the four secrets, one at a time. Each command asks for the value:
   - `wrangler secret put IP_SALT` (32 random bytes, base64)
   - `wrangler secret put DEVICE_SALT`
   - `wrangler secret put PHONE_SALT`
   - `wrangler secret put SETUP_TOKEN` (used once by the setup call)

   Use a different random value for each. For local development put the same names in `.dev.vars`, which is gitignored.
4. Deploy: `wrangler deploy`.
5. Run the setup call once, with a PIN of 6 to 12 digits:

   ```
   curl -X POST https://<your-worker>/api/owner/setup \
     -H 'X-Setup-Token: <your SETUP_TOKEN>' \
     -d '{"pin":"<6 to 12 digits>"}'
   ```

   The response contains your private deck link. It is shown once, so save it. After this call setup is closed for good, and a second call returns 409 `setup_closed`.

## Privacy notes

- **The device match is not voice recognition.** "I've heard your voice before" is a match on a salted hash of a random ID kept by the caller's browser, for a device already flagged SCAM. The product computes no voiceprint and identifies nobody by their voice (`privacy.md` section 6). Do not describe it as voice recognition.
- **The one audio exception.** The owner's own Tajik greeting clip is the only audio the product keeps. The owner records it in the deck. It is stored as one small row in D1 (open point O-1), it is never a recording of a caller, and it is deleted when the owner deletes it or deletes all data. No caller audio is stored anywhere.
- **Caller rules do not expire.** The rules the owner sets for callers (Ignore, Never, Not now, names, personal lines) are the owner's own settings, not message rows. The 30-day cleanup does not remove them. The owner removes them one by one, or with "delete all" (open point O-8). The privacy text and the deck settings page say the same.

## Testing

```
npm test            # vitest run, 300 runs per property test
FC_RUNS=1000 npm test
npm run check       # typecheck, lint:core, then the suite at FC_RUNS=1000
```

`FC_RUNS` sets how many cases each fast-check property runs. The default is 300 and `npm run check` uses 1000. `test/core/reachability.test.ts` ignores it and always runs 500 guided runs with a fixed seed. When a property fails, copy the printed seed and path into the test as a regression case.

Mutation spot checks are done by hand once per release, because a passing property proves nothing if it cannot fail. Break one rule, run the tests, confirm the matching property fails, then restore the change:

1. Remove the question cap check in the state machine. The question cap property (P-M5) must fail.
2. Let the classifier parser clamp `confidence` instead of rejecting it. The confidence property (P-P9) must fail.
3. Skip `filterHauntOutput` for generated Haunt lines. The Haunt filter properties (P-H10, P-H11) must fail.

Worker spot checks, done the same way (break one rule, run the tests, confirm a failure, restore):

4. In the call-save statement in `src/worker/db/calls.ts`, remove the `version = ?` compare from the `WHERE` clause. The concurrency property tests (`test/worker/concurrency.property.test.ts`) must fail.
5. Skip the budget gate before Whisper, so a call turn or a Check a message upload transcribes when the daily Neuron budget is spent. The budget tests (`test/worker/budget.property.test.ts` and the call-turn and Check a message tests) must fail.
6. Remove `scrubDigitRuns` where transcripts are written (`src/worker/call/dialogue.ts`). The privacy test (`test/worker/privacy.test.ts`) must fail, because a spoken card number would be stored.

### Call page tests

The call page (`src/call/`, `src/shared/pages.ts`, `src/shared/i18n/`) is tested in `test/call/` with the same `npm test` and `FC_RUNS` settings. No test uses a browser or the real Workers AI. Browser APIs sit behind ports, and the tests use the fakes in `test/call/helpers/`.

- **Pure leaf modules**: `keypad`, `hold`, `mime`, `voices`, `line`, `clip`, `wire`, `net-plan`, `support`, each with example tests and, for most, a property test (`*.property.test.ts`).
- **Page model**: `reduce`, `start`, `controls`, `server`, `hangup`, `pump`, `end`, `derive`, `timers`, `view-model` and `initial`. `model.property.test.ts` checks the request, `seq`, microphone-release and no-dead-end properties over arbitrary input sequences.
- **Loopback**: `loopback.property.test.ts` drives the page model against the real core `step` through `test/call/helpers/loopback.ts`, so the page is checked against the real event rules and not against hand-written fixtures. `reachability.test.ts` runs 500 guided runs with a fixed seed and fails if the page stops visiting every phase, a Haunt tick and every end screen.
- **Shell**: `controller.test.ts` and `controller.property.test.ts` (fake ports and a fake clock), `tape-sound`, `capture`, `api`, `speech-port`, `clip-port`, `device-id`, `animator` and `announce`.
- **Strings**: `i18n.test.ts` and `render-say.test.ts` check that every key exists in en, ru and tg with matching placeholders, that no value contains `TODO`, that Tajik values have no Latin letters, and that every stall line passes `filterHauntOutput`.
- **Static checks**: `grep.test.ts` (no `innerHTML`, `console.`, `eval(`, storage outside `io/device-id.ts`, or off-API `fetch(`), `css.test.ts` (every animation inside `prefers-reduced-motion: no-preference`, same-origin fonts), `index-html.test.ts`, `privacy.test.ts`, `substitute-retention.test.ts` and `check-dist-html.test.ts`.

After `vite build`, `scripts/check-dist.ts` scans `dist/index.html` and `dist/privacy.html` for inline script or style, `style=` and `on*=` attributes and third-party URLs, and checks that the retention number in the built privacy page equals `RETENTION_DAYS`.

### Manual device checklist

Browser behaviour that Node cannot show is checked by hand before release, using [docs/call-page-checklist.md](docs/call-page-checklist.md). Run it on Chrome on Android, Chrome on desktop, Safari on macOS and Safari on a real iPhone. It covers the notices without scrolling at 360 × 640 and 320 × 568, the microphone prompt only after the tap, the silent speech unlock on iOS, output volume while the microphone stream is open, the Tajik clip and Tajik letters, the hold gesture, the microphone indicator going off on every end path, and backgrounding or locking the phone mid-call.

## Licence

MIT. See [LICENSE](LICENSE).
