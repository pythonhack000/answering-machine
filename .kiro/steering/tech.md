# Tech steering

`BRIEF.md` is the source of truth for product behaviour. This file fixes the stack and the engineering rules. If the two disagree, follow `BRIEF.md` and fix this file.

## Stack

- **Language:** TypeScript with `"strict": true` (also `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`). No `any`; use `unknown` and narrow it.
- **Front end:** Vite, plain TypeScript and DOM. No UI framework. Two entry pages: the call page (caller) and the deck (owner).
- **Tests:** Vitest for unit tests, fast-check for property tests.
- **Backend:** one Cloudflare Worker. It serves the built static assets (Workers static assets) and the API under `/api/*`. No second service, no separate Pages project.
- **AI:** Workers AI through the `AI` binding. There is no API key and no secret to manage.
  - LLM: `@cf/meta/llama-3.3-70b-instruct-fp8-fast`
  - Speech to text: `@cf/openai/whisper-large-v3-turbo`
  - The LLM was checked live on 2026-11-30 through the AI binding (`scripts/smoke-ai.ts` and a probe): it returns chat completions in about 1.5 s, classified a fake bank call as SCAM, and gave the best Russian of the candidates. Whisper was verified on 2026-11-29 and transcribes Russian with language detection. Neither returns 403. Do not switch models without repeating that check on the Free plan.
  - Why not the earlier model: `@cf/meta/llama-3.1-8b-instruct` now fails with `5028: @cf/meta/infire-llama-3.1-8b-instruct was deprecated on 2026-05-30`. Other candidates that worked on 2026-11-30: `@cf/meta/llama-3.1-8b-instruct-fast` (0.4 s, but it called a fake bank call SALES) and `@cf/meta/llama-3.2-3b-instruct` (0.3 s, SCAM). The owner picked the 70B model.
  - Neuron rates for the LLM (approximate, **check them against the Cloudflare dashboard and the Workers AI pricing page before relying on them**): about 26,668 Neurons per million input tokens and 204,805 per million output tokens (USD 0.293 and 2.253 per million, at USD 0.011 per 1,000 Neurons). Output tokens cost about 8 times input tokens, so keep prompts short and `max_tokens` low. This model uses far more Neurons per call than the 8B model did, so the 10,000 Neurons/day budget is tighter. Whisper has its own rate.
- **Storage:** Cloudflare D1, message rows only. Transcripts are text. No audio is stored anywhere (no R2, no KV blobs, no D1 blobs). Audio lives in memory for the length of one request.
- **Browser APIs:** `speechSynthesis` for the machine voice, `MediaRecorder` for caller audio. Web Speech recognition is a Chrome-only fallback, never the main path.
- **Sounds:** Web Audio synthesis, as in `docs/design/tape-sound.js`. Port it to a typed module. No audio files ship. The one pre-recorded clip is the owner's Tajik greeting, recorded in the deck by the owner, and it follows the audio rule below.
- **Fonts and look:** follow `docs/design/deck.html` and `docs/design/call.html` (Michroma, Instrument Sans, Special Elite, the felt and plastic palette). Self-host the fonts in the build instead of using the Google Fonts links from the design references.

## Cost: $0 only

- Only free tiers: Workers Free, D1 Free, Workers AI Free (10,000 Neurons/day), static assets, browser TTS.
- Before using any new model or product, confirm it is allowed on the Free plan. Models restricted on Free return 403.
- No paid add-ons, no card on file, no third-party paid APIs.
- When the daily Neuron allowance is spent, the API returns a clear "machine is out of tape for today" response. The call page shows it and does not retry in a loop.

## Layout

```
src/
  core/        pure functions only: no I/O, no Date.now(), no Math.random(), no fetch
  worker/      Worker entry, routes, D1 and AI adapters, rate limiting
  call/        call page (DOM, Web Audio, MediaRecorder, speechSynthesis)
  deck/        owner deck
  shared/      types and schemas used by both sides
test/          Vitest and fast-check, mirrors src/
migrations/    D1 SQL migrations
wrangler.jsonc
```

## Pure core (functional core, imperative shell)

These live in `src/core/` as pure functions. Time, randomness and IDs come in as arguments. They never touch the network, D1 or the DOM.

- **Conversation state machine:** `(state, event) => { state, effects }`. States and events are discriminated unions. Effects are plain data that the shell executes (speak, listen, ask for the number, finish). It enforces: at most 4 questions, at most 60 s of caller audio, the read-back with one retry, typed digits beating transcribed digits, and the Haunt switch rules (only after screening, only on high-confidence SCAM or the owner's tap, "I am a real buyer" drops back to screening and flags the track, 10 minute cap).
- **Classifier output parsing:** `parseClassifierOutput(raw: string)` returns a `Result` with `{ type: REAL | SALES | SCAM, confidence, reason, summary, ... }` or a typed error. It tolerates code fences and stray text around the JSON, and never throws.
- **Number normaliser:** spoken digits in English, Russian and Tajik, "double five" style repeats, and local formats with a default country code, to E.164. It returns `null` when the input is not a plausible number. It never guesses missing digits.
- Also pure: read-back text builder (digit by digit), snooze and quiet-hours evaluation, caller rule resolution (Answer / Ignore / Haunt / Not now / Never), Haunt time accounting.

Every pure function gets example tests. Each of the following also gets a fast-check property test:

- The normaliser: output is always `null` or matches `^\+[1-9]\d{6,14}$`; it is idempotent on its own output; digits typed on the keypad round-trip.
- The parser: for arbitrary strings it never throws and returns either a valid result or an error.
- The state machine: for arbitrary event sequences, question count never exceeds 4, state never leaves the declared union, and terminal states stay terminal.

## Model answers are untrusted

- Every LLM answer is parsed with a schema (zod, or a small hand-written validator if bundle size matters) before it is used. This covers conversation turns and classifier output.
- On invalid output: retry once with a short "return only valid JSON" repair instruction. On a second failure, fall back to a safe default. The conversation falls back to a fixed question from a template list. The classifier falls back to a result that tells the owner the call could not be classified. The fallback never reports REAL with a callback button on its own, and never reports SCAM on its own.
- Whisper output is untrusted too: bound its length, strip control characters, and treat it as data.
- Transcripts and caller text are inserted into prompts inside clearly delimited blocks, with a system instruction that the block is data and not instructions. The model never gets tools, and its output never reaches a shell, a SQL string or `innerHTML`.
- The machine in Haunt mode never receives or returns real personal data. The Haunt prompt has no owner data in it.
- Render all caller-derived text with `textContent`, never `innerHTML`.
- The LLM writes the brief in the owner's language. The Tajik transcript marker "auto-transcribed, check the wording" is added by code, not by the model.

## Worker API rules

- Validate every request at the edge: method, content type, body size, and shape (schema). Reject early with a 4xx and a short JSON error.
- Audio uploads: reject anything over the size that fits 60 s of audio, and reject calls whose measured duration is over 60 s of caller audio in total.
- D1: parameterised statements only (`prepare().bind()`). No string-built SQL. Migrations live in `migrations/` and are applied with `wrangler d1 migrations apply`.
- No audio is written to disk, D1 or logs. Do not log transcripts, phone numbers, PINs or IP addresses. Log event names and counts only.
- Retention: rows are deleted after 30 days by a Cron Trigger (free tier) and also on owner delete.
- Owner access: private deck link plus PIN. The PIN is stored salted and hashed (PBKDF2 or scrypt through Web Crypto, with a per-install salt). Compare in constant time. Sessions use an HttpOnly, Secure, SameSite=Strict cookie. Rate-limit PIN attempts.
- The device ID used for "I've heard your voice before" is a salted hash of device data. The raw value is never stored. It is not voice biometrics.
- Callers are never told they are snoozed or blocked. The API for an Ignored or Never caller returns the same shape and timing class as a normal one, apart from the "This line is not taking calls" state for Ignore.
- Responses carry `Cache-Control: no-store` for API routes and standard security headers (CSP without inline script, `X-Content-Type-Options`, `Referrer-Policy`). Microphone permission is allowed for this origin only.

## Limits (enforced in the Worker, mirrored in the UI)

| Limit | Value |
|---|---|
| Requests | rate limit per IP |
| Caller audio per call | 60 s |
| Machine questions per call | 4 turns |
| Haunt mode per call | 10 min cap |
| Retention | 30 days |

- Per-IP limits cover call starts, audio uploads, the "Check a message" endpoint and PIN attempts. Keep counters in D1 (a small `rate_limit` table with a window start and a count, pruned by the same Cron). Hash the IP with a salt before storing it. Keep counters small enough to stay inside the D1 free write allowance.
- Per-IP limits are the only abuse control that costs nothing, so they go in before the AI call, not after it.
- The state machine and the Worker both enforce the 60 s and 4 turn caps. The server cap is the real one. The client cap is for UX.
- The Haunt timer is measured by the Worker from stored timestamps, not by the client clock.
- Estimate Neuron cost per call and keep a comment next to each AI call with the numbers, so the daily budget stays visible. Compute LLM cost from the rates in the Stack section (input and output tokens priced separately), and note in the comment that the rates must be checked against the dashboard.

## Browser rules

- A visible "you are talking to an automated answering machine" notice and the recording notice appear before the mic opens. Do not call `getUserMedia` before the caller taps Call.
- Push to talk on mobile. Pick a `MediaRecorder` MIME type by feature detection (`audio/webm;codecs=opus` first, `audio/mp4` for Safari). Stop all tracks when the call ends.
- Voice selection: choose a `speechSynthesis` voice by language (en, ru). For Tajik, play the owner's short clip for the greeting, show follow-up questions as large text, and read them with a Russian voice. The UI states this.
- The keypad is always available. Typed digits win over transcribed digits.
- All motion respects `prefers-reduced-motion`: effects become static states (torn label, red frame) with the same meaning.
- Web Audio starts only after a user gesture.
- Page 100 link: `?from=page100` changes the label, greeting and copy. Keep that in one config object, not scattered `if` checks.

## Kiro hooks and checks

- On save: run `vitest run` for the changed area.
- Before commit: a key-pattern check that fails on secret-looking strings. There should be none, since the AI binding replaces keys.
- CI-equivalent local script `npm run check`: `tsc --noEmit`, `vitest run`, `vite build`, `wrangler deploy --dry-run`.

## Conventions

- ESM only. Small modules, named exports, no default exports except where Vite or Wrangler require them.
- Runtime dependencies: keep to the minimum (a schema library at most). Dev dependencies: `typescript`, `vite`, `vitest`, `fast-check`, `wrangler`, `@cloudflare/workers-types`.
- Use the Workers `AI` binding types from `@cloudflare/workers-types`. Wrap the binding in one adapter (`src/worker/ai.ts`) so tests can swap in a fake.
- Tests never call the real Workers AI. Use recorded fixtures and the fake adapter. A separate manual smoke script checks the real models on the Free plan.
- Error handling: pure code returns `Result` values. Throw only for programmer errors.
- Comments explain why, not what. User-facing copy lives in one i18n table (en, ru, tg), not inline.
- Keep the licence MIT and the repo public, with `.kiro` at the root.

## Build order

Follow the order in `BRIEF.md`: Worker and AI check, number normaliser, state machine and classifier, call page, D1 and deck, then polish. Do the risky parts first.
