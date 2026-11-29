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

## Licence

MIT. See [LICENSE](LICENSE).
