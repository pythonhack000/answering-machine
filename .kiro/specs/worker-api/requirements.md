# Requirements: Worker API

Scope: the single Cloudflare Worker in `src/worker/` and its D1 schema in `migrations/`. It serves the static assets, the caller API under `/api/call/*`, the owner API under `/api/owner/*`, rate limiting, the AI adapter, storage, retention and the abandoned-call sweep. It is the imperative shell around the finished pure core (`src/core/index.ts`). It does not cover the call page, the deck UI, Web Audio, or prompt wording (`src/worker/prompts.ts`). The deck is a separate spec (`.kiro/specs/owner-deck`); section 4 and the shared types define exactly what it reads.

Sources: `BRIEF.md` (source of truth), `.kiro/steering/tech.md`, `voice.md`, `privacy.md`, `.kiro/specs/call-core/requirements.md` and `design.md`, `src/core/index.ts`, `docs/design/call.html`, `docs/design/tape-sound.js`.

Platform facts (Cloudflare Free plan, workers.dev subdomain `pythonhack000`, app URL `https://answering-machine.pythonhack000.workers.dev`):

- Workers AI through the `AI` binding works on this account. LLM `@cf/meta/llama-3.1-8b-instruct`: chat messages in, `choices[0].message.content` out. Speech to text `@cf/openai/whisper-large-v3-turbo`: input `{ audio: <base64 string> }`, output `{ text, transcription_info.language }`. No API key exists anywhere.
- D1 holds message rows. No audio is ever stored (see US-32 for the one exception that needs a decision).
- Static assets are served by the same Worker. There is no second service.

## Conventions

- **EARS patterns.** Ubiquitous: "The X shall Y." Event-driven: "When E, the X shall Y." State-driven: "While S, the X shall Y." Unwanted behaviour: "If C, then the X shall Y." Optional: "Where F, the X shall Y."
- **Functional core, imperative shell.** All conversation rules come from `step` and the other core functions. The Worker never re-implements a core rule. It supplies time (`Date.now()` once per request), the seed (from `crypto.getRandomValues`), the context and the I/O. Pure helpers that the Worker adds (rule resolution, quiet hours, rate-limit window maths, budget maths, retention cutoff) live in small modules with an injected clock and get tests.
- **Tests.** Tests never call the real Workers AI. They use the fake adapter and recorded fixtures (`tech.md`). Properties marked **(PBT)** use fast-check.
- **Test data.** Invented data only. Phone numbers use `+992 90 000 0000` style (`privacy.md` section 7).
- **Names.** The wire and code name for the classification is `kind` (call-core design D10). `tech.md` and `voice.md` say `type`. Fix the steering text, not the API.
- **Time.** All timestamps are integer milliseconds since the Unix epoch, UTC, taken by the Worker. The client clock is never trusted or stored.

## Route overview (informative)

| Method and path | Auth | Purpose | Story |
|---|---|---|---|
| `POST /api/call/start` | none, rate-limited | Begin a call | US-08 |
| `POST /api/call/turn` | call token | Caller audio turn | US-11 |
| `POST /api/call/event` | call token | Typed digits, confirm, silence, hangup, tick | US-12 |
| `GET /api/call/greeting-clip` | none | Owner's Tajik greeting clip | US-20 |
| `POST /api/owner/setup` | setup token | First-run install | US-21 |
| `POST /api/owner/login`, `POST /api/owner/logout` | link + PIN | Session | US-21 |
| `PUT /api/owner/pin`, `PUT /api/owner/link` | session | Change credentials | US-21 |
| `GET /api/owner/tracks` | session | List tracks | US-22 |
| `GET /api/owner/tracks/:id` | session | One track with transcript | US-23 |
| `PATCH /api/owner/tracks/:id` | session | Mark read or unread | US-23 |
| `DELETE /api/owner/tracks/:id`, `DELETE /api/owner/tracks` | session | Delete one or all | US-24 |
| `GET/PUT/DELETE /api/owner/callers[/:id]`, `PUT /api/owner/tracks/:id/caller` | session | Rules and names per caller | US-25 |
| `GET/PUT /api/owner/settings` | session | Language, default rule, quiet hours, country | US-26 |
| `POST /api/owner/tracks/:id/haunt` | session | Start or stop Haunt | US-27 |
| `GET /api/owner/live` | session | Live calls and the Haunt counter | US-28 |
| `POST /api/owner/check` | session, rate-limited | Check a message | US-19 |
| `PUT/DELETE /api/owner/greeting-clip` | session | Record or remove the clip | US-20 |
| everything else | none | Static assets, deck page | US-01 |

## Shared types (informative, in `src/shared/api.ts`)

```ts
type ErrorCode =
  | 'bad_request' | 'unsupported_media_type' | 'payload_too_large' | 'audio_too_long'
  | 'rate_limited' | 'unauthorized' | 'forbidden' | 'not_found' | 'busy' | 'stale'
  | 'setup_closed' | 'not_live' | 'ai_unavailable' | 'internal';
interface ApiError { readonly error: { readonly code: ErrorCode; readonly message: string } }

// Caller side. Effects the client executes. No verdict, flag, number-saving or finish detail.
type ClientAction =
  | { tag: 'speak'; say: SpeakSpec; style: 'normal' | 'possessed' }
  | { tag: 'listen' }
  | { tag: 'show_keypad' }
  | { tag: 'readback'; number: string; spoken: string; display: string; chunks: readonly string[]; lang: Lang };
type EndKind = 'done' | 'not_taking_calls' | 'out_of_tape' | 'rate_limited';
interface CallResponse {
  seq: number;                 // state version; the client echoes it in the next request
  serverNowMs: number;
  ended: boolean;
  endKind: EndKind | null;
  retryAfterSec: number | null;   // set for out_of_tape and rate_limited
  actions: readonly ClientAction[];
}
interface StartRequest { lang: Lang; page?: string; deviceId?: string }
interface StartResponse extends CallResponse { callToken: string; page: PageId }

// Owner side (what the deck reads).
type TrackStatus = 'live' | 'classifying' | 'done';
interface LiveInfo {
  phase: 'screening' | 'haunt';
  hauntStartedAtMs: number | null;
  hauntMs: number;                      // hauntElapsedMs, capped at 600 000
  serverNowMs: number;
  pendingOwnerCommand: 'haunt' | 'stop' | null;
}
interface TrackSummary {
  id: string;                           // random, opaque
  createdAt: number;
  status: TrackStatus;
  source: 'call' | 'check_message';
  page: PageId;                         // for the tape label ("Page 100: station line")
  read: boolean;
  held: boolean;                        // snoozed caller, not yet due (see US-22)
  brief: Omit<Brief, 'transcript'> | null;   // null while live or classifying
  flags: readonly FlagReason[];
  caller: { id: string; name: string } | null;   // owner-given name only
  repeatCount: number;                  // calls from the same caller or device, this one included
  ghostIds: readonly string[];          // earlier tracks from the same device, newest first, max 5
  live: LiveInfo | null;
}
type TranscriptLine =
  | { role: 'caller'; text: string; atMs: number }
  | { role: 'machine'; say: SpeakSpec; atMs: number };   // the deck speaks it in the owner's browser
interface TrackDetail extends TrackSummary { brief: Brief | null; lines: readonly TranscriptLine[] }
interface Settings {
  ownerLang: Lang;
  defaultRule: 'answer' | 'ignore' | 'haunt';
  hauntEnabled: boolean;
  quietHours: { enabled: boolean; start: string; end: string; tz: string };  // "22:00", "07:30", IANA name
  defaultCountry: CountryConfig;        // core type
  retentionDays: 30;                    // read-only
  hasGreetingClip: boolean;
}
interface CallerRecord {
  id: string; name: string; rule: CallerRule; snoozeUntilMs: number | null;
  personalGreeting: string | null; hauntEnabled: boolean | null;
  createdAt: number; lastSeenAt: number | null; matchesDevice: boolean; matchesNumber: boolean;
}
```

---

## 1. Platform and cross-cutting rules

### US-01 One Worker serves assets and API

As the owner, I want one deployment that serves the pages and the API, so that there is nothing else to run or pay for.

1. The Worker shall be named `answering-machine` and shall be reachable at `https://answering-machine.pythonhack000.workers.dev`.
2. The Worker shall serve the built static assets through the Workers static assets binding. `wrangler.jsonc` shall run the Worker first for `/api/*` and `/d/*`, and shall serve everything else straight from assets.
3. When a request matches `/d/*`, the Worker shall return the deck HTML from assets with the deck's security headers. The token in the path is not checked here. It is checked at login (US-21).
4. `wrangler.jsonc` shall declare the `AI` binding, the `DB` D1 binding, the assets binding and the cron triggers (US-18, US-30). It shall hold names and bindings only. It shall not hold a secret, a salt, a PIN or a link token (`privacy.md` section 7).
5. Where an install needs a D1 `database_id`, the file shall carry a placeholder and the README shall say how to set it. See open point O-9.
6. The Worker shall have no runtime dependency other than a schema library (at most). It shall use the `AI` binding types from `@cloudflare/workers-types`.
7. If a request path under `/api/` matches no route, then the Worker shall return 404 `not_found` as JSON, never an HTML page.

### US-02 Edge validation and error shape

As a developer, I want every request validated early with one error shape, so that bad input never reaches the AI or D1.

1. For every API route, the Worker shall check, in this order: method, path, `Content-Type`, `Content-Length` against the route's byte cap, rate limit (US-06), then the body shape. A request that fails a step shall not reach the next one.
2. If the method is not allowed for a route, then the Worker shall return 405 with an `Allow` header and an `ApiError`.
3. If the `Content-Type` is not the one the route accepts, then the Worker shall return 415 `unsupported_media_type`. JSON routes accept `application/json`. Audio routes accept `audio/webm`, `audio/mp4`, `audio/ogg` and `audio/mpeg`, each with optional parameters (for example `;codecs=opus`).
4. If `Content-Length` is missing on a body route or is above the route cap, then the Worker shall return 413 `payload_too_large` without reading the body. If the body read exceeds the cap anyway, the Worker shall abort and return 413.
5. If the body is not valid JSON or fails the route's schema, then the Worker shall return 400 `bad_request`. Unknown fields shall be ignored. Strings shall be length-bounded. Enumerations shall be exact.
6. Every error response shall be `ApiError` JSON with a short, fixed `message` per code. The Worker shall never echo input, a stack trace, a model answer, an SQL error or an AI error text.
7. Status codes: 400 `bad_request`, 401 `unauthorized`, 403 `forbidden`, 404 `not_found`, 409 `busy`, `stale`, `setup_closed` or `not_live`, 413 `payload_too_large` or `audio_too_long`, 415 `unsupported_media_type`, 429 `rate_limited`, 503 `ai_unavailable`, 500 `internal`.
8. If an unexpected exception occurs, then the Worker shall return 500 `internal`, log only the event name `unhandled` (US-05), and shall not leave a call row locked (US-15.5).
9. Route handlers shall be thin: parse, authenticate, call a service function, serialise. Services take their dependencies (D1, AI adapter, clock, random) as arguments, so tests can inject fakes. **(PBT: for arbitrary bodies and headers on every route, the handler returns a status from the table above and a body that parses as JSON, and never throws.)**

### US-03 Security headers and request origin

As the owner, I want browser-side protections on every response, so that a caller's page or a stray site cannot abuse the deck or leak the link.

1. Every API response shall carry `Cache-Control: no-store`.
2. Every response shall carry `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and `Permissions-Policy: microphone=(self), camera=(), geolocation=(), payment=()`.
3. Every HTML response shall carry a Content-Security-Policy with `default-src 'self'`, `script-src 'self'` (no inline script, no `unsafe-eval`), `connect-src 'self'`, `font-src 'self'`, `img-src 'self' data:`, `media-src 'self' blob:`, `base-uri 'none'`, `form-action 'self'` and `frame-ancestors 'none'`. No third-party origin shall appear in it.
4. When a request changes state (any method other than GET and HEAD) and carries an `Origin` header that is not the Worker's own origin, the Worker shall return 403 `forbidden`.
5. The Worker shall set no CORS headers. The API is same-origin only.
6. The Worker shall set no cookie on any caller route (`privacy.md` section 1). Only owner login sets a cookie (US-21).
7. **(PBT)** For every route and every status, the response carries the headers of items 1 to 2.

### US-04 The AI adapter

As a developer, I want all model calls behind one adapter, so that tests can fake them and the budget logic has one place to look.

1. The Worker shall wrap the `AI` binding in `src/worker/ai.ts` with two methods: `transcribe(audio: ArrayBuffer): Promise<Result<{ text: string; lang: string | null; durationMs: number | null }, AiError>>` and `chat(messages, options): Promise<Result<string, AiError>>`. No other file shall touch `env.AI`.
2. `AiError` shall be one of `quota` (the daily free allocation is spent), `unavailable` (any other failure, including timeout), or `bad_response` (the model returned no usable content). The adapter shall map the binding's quota error to `quota`. The match (error code 4006 and the message text at the time of writing) shall live in one function with a test that uses recorded error shapes.
3. `transcribe` shall base64-encode the audio in chunks, send `{ audio }` to `@cf/openai/whisper-large-v3-turbo`, and read `text` and `transcription_info.language`. It shall read the duration from `transcription_info` when the model reports it, and otherwise return `durationMs: null`.
4. `chat` shall send chat messages to `@cf/meta/llama-3.1-8b-instruct` and read `choices[0].message.content` as a string. It shall set low temperature and a small `max_tokens` per call kind (constants: screening turn, Haunt turn, classifier). If the binding returns a non-string value, the adapter shall return `bad_response`.
5. Each adapter call shall have a timeout constant. When it fires, the adapter shall return `unavailable`.
6. The adapter shall not retry on its own. Retry policy belongs to the caller (US-11.8, US-17.4), so the Neuron count stays visible.
7. Next to each AI call the code shall carry a comment with the Neuron estimate (US-07.5), as `tech.md` requires.
8. Whisper output and model output are untrusted. The Worker shall pass transcripts through `stripControl` and `bound` to `maxTranscriptChars` before use. Model text shall only reach the client or D1 after the core parsers (`parseScreeningTurn`, `parseHauntTurn`, `parseClassifierOutput`) and, for spoken text, `step` (which applies `shapeTurn` and `filterHauntOutput`).
9. The model shall have no tools. Prompts shall be built only in `src/worker/prompts.ts` from the core input types (`ScreeningTurnInput`, `HauntTurnInput`, `ClassifierInput`, `CheckMessageInput`). Caller text shall sit inside a delimited block that the system instruction marks as data. No prompt shall contain owner data. The Haunt prompt shall contain only the fields of `HauntTurnInput`.
10. The `AiAdapter` interface shall have a fake in `test/worker/fake-ai.ts` that can return scripted text, invalid JSON, `quota`, `unavailable` and delays.

### US-05 Logging

1. The Worker shall log one JSON line per notable event, with an event name and integer counts only, for example `{"event":"turn","modelCalls":1}`.
2. The Worker shall never log a transcript, a phone number, a PIN, a link token, a call token, a device value, an IP address, a hash, audio or a model answer.
3. **(PBT)** For arbitrary request content, the log lines produced by a fake console never contain any substring of the request body, headers or IP.

---

## 2. Rate limits and the Neuron budget

### US-06 Per-IP rate limits

As the owner, I want per-IP limits that run before any AI call, so that one visitor cannot spend the free quota.

1. The Worker shall limit requests per client IP with fixed windows kept in the D1 table `rate_limit` (US-29). The key is `HMAC-SHA-256(IP_SALT, ip)`. The raw IP is never stored or logged.
2. The Worker shall read the IP from `CF-Connecting-IP`. If the header is missing, the Worker shall use the key of a fixed string, so a missing header is limited as one shared visitor and never bypasses the limit.
3. The limits shall be constants in one table. Starting values:

| Bucket | Applies to | Limit | Window |
|---|---|---|---|
| `call_start` | `POST /api/call/start` | 10 | 1 hour |
| `call_turn` | `POST /api/call/turn` | 90 | 10 minutes |
| `call_event` | `POST /api/call/event` | 240 | 10 minutes |
| `check_message` | `POST /api/owner/check` | 10 | 1 hour |
| `owner_login` | failed `POST /api/owner/login` | 5 | 15 minutes |
| `owner_api` | other owner routes | 300 | 10 minutes |
| `setup` | `POST /api/owner/setup` | 5 | 1 hour |

4. The Worker shall count a request with one atomic statement (`INSERT ... ON CONFLICT DO UPDATE SET count = count + 1 RETURNING count`), keyed by bucket, key and window start. It shall not read then write.
5. The Worker shall check the limit before reading the body and before any AI call.
6. When the count is above the limit, the Worker shall return 429 `rate_limited` with a `Retry-After` header set to the seconds left in the window. On `call_turn` and `call_event` for a live call, the Worker shall instead feed the core the `rate_limited` event (US-13.6), so the call ends the way the core defines.
7. The window start shall be computed by a pure function `windowStart(nowMs, windowMs)` that returns `nowMs - (nowMs mod windowMs)`. **(PBT: the result is a multiple of `windowMs`, is `<= nowMs`, and `nowMs - result < windowMs`.)**
8. Counters shall not reference a call, a track or a device. The cron job shall delete windows that ended more than one hour ago (US-30).
9. If the D1 write for a counter fails, then the Worker shall refuse the request with 503 `ai_unavailable` for AI routes and 500 `internal` otherwise. It shall not skip the limit.

### US-07 Neuron budget, "out of tape" and the `aiOff` path

As the owner, I want the daily 10,000 Neuron allowance protected, so that the machine degrades politely instead of failing or charging.

1. The Worker shall keep an estimated Neuron total per UTC day in D1 table `usage_daily` (US-29). The day resets at 00:00 UTC, which is when the Free allocation resets.
2. The budget shall have three states from constants: `ok` below `BUDGET_LOW` (starting value 8 000), `low` from `BUDGET_LOW` up to `BUDGET_SPENT` (starting value 9 500), and `spent` from `BUDGET_SPENT`. A day is also `spent` once the adapter has returned `quota` that day.
3. The pure function `budgetState(estimate, quotaHit)` shall return `ok`, `low` or `spent`. **(PBT: monotonic in `estimate`; `quotaHit` always gives `spent`.)**
4. The Worker shall add the estimate for each AI call to the day's total after the call returns, including failed calls that may have cost Neurons. It shall use one atomic `UPDATE ... SET neurons = neurons + ?`.
5. The Neuron estimates shall be constants in one module and each shall be commented with its source and date (to be re-checked against the Cloudflare pricing page and the smoke script before release):
   - Whisper turbo: about 46.63 Neurons per audio minute, prorated on the declared audio duration.
   - Llama 3.1 8B: about 25 608 Neurons per million input tokens and 75 147 per million output tokens, with input tokens estimated as `ceil(chars / 3)`.
   - Working totals: a screening call (4 turns plus the classifier) about 150 to 200 Neurons, so about 50 calls a day. A 10 minute Haunt with a model turn every 15 s about 1 000 Neurons.
6. While the budget is `low`, the Worker shall refuse new calls (US-08.6) and new Check-a-message requests, and shall let calls already in progress continue, so that they can finish and be classified.
7. While the budget is `low` and the call is in Haunt, the Worker shall not call the LLM for a Haunt turn. When the core emits `ask_model` of kind `stall`, the Worker shall feed `budget_spent` instead, which makes the core speak a fixed stall template and set `aiOff` (voice.md: stall lines when the budget is nearly spent). Whisper stays on while the budget is not `spent`, so the "I am real" and distress checks keep working.
8. While the budget is `spent`, the Worker shall not call Whisper or the LLM. In a screening call it shall feed `budget_spent`, which makes the core say `out_of_tape` and end the call. The brief is built with `'failed_twice'`, so it is UNCLASSIFIED and carries the transcript so far (US-17.5).
9. If the budget becomes `spent` during a Haunt call, then the Worker shall end the Haunt (US-16.7). Reason: with no Whisper, a real caller who said "I am real" could not be heard. This deliberately differs from call-core design D6, which would keep stalling on templates until the cap. See open point O-5.
10. When the Worker answers with `out_of_tape`, the response shall have `ended: true`, `endKind: 'out_of_tape'` and `retryAfterSec` set to the seconds until 00:00 UTC. The Worker shall return HTTP 200 with the core's `speak out_of_tape` action, so the caller hears the machine's line. The call page shall not retry in a loop.
11. The Worker shall not call the AI for any request that the core already ended or that fails validation or the rate limit (US-02, US-06).
12. The model-call count per call shall be capped by constants: at most 2 model calls per caller turn (one request plus one repair), and at most `HAUNT_MAX_MODEL_TURNS` (starting value 40) per Haunt. Past the Haunt cap the Worker shall use the item 7 path.

---

## 3. Caller call flow

### US-08 Start a call

As a caller, I want to open the link and start a call, so that the machine picks up.

**Request:** `POST /api/call/start`, JSON `StartRequest`. **Response:** `StartResponse`.

1. The Worker shall validate `lang` (`en`, `ru`, `tg`), `page` (US-09) and `deviceId` (optional, 16 to 64 characters from `[A-Za-z0-9_-]`). An invalid `deviceId` shall be ignored, not rejected, so a bad value never blocks a call.
2. The Worker shall apply the `call_start` limit before anything else (US-06).
3. The Worker shall compute `deviceHash = HMAC-SHA-256(DEVICE_SALT, deviceId)` when a `deviceId` is present, and shall not store or log `deviceId`.
4. The Worker shall load the owner's settings and the caller rule (US-10), compute `quietHours`, and compute `deviceFlaggedScam` (US-10.5).
5. The Worker shall build the core `StepContext` (US-10.6), take `initialState(lang, quietHours)` and run `step` with `start`.
6. If the budget is `low` or `spent`, then the Worker shall feed `budget_spent` to the core instead of `start`, shall not store a call row, and shall answer as in US-07.10. If no owner is set up yet (US-21.1), the Worker shall do the same with 503 `ai_unavailable`.
7. If the caller rule is `ignore` or `never`, then the core ends the call with `not_taking_calls`. The Worker shall return a response of the same shape as a normal start, with `ended: true` and `endKind: 'not_taking_calls'`, a random `callToken` that is not stored, and shall store no call row (nothing reaches the deck, BRIEF.md). The response shall be produced by the same code path and without extra AI or D1-read work compared with a normal start, so that the timing class is the same (`tech.md`).
8. Otherwise the Worker shall create a call row (US-29) with a new random id (128 bits) and a random call token (128 bits, base64url), store only `SHA-256(token)`, store the state, the device hash, the page, the language and `created_at`, and return the token once in the response.
9. The response `actions` shall be the core's client-visible effects (US-13). The first `speak` shall be the greeting template, or the owner's personal line for a recognised caller, or `heard_before` followed by the greeting for a flagged device.
10. The Worker shall never put the caller's rule, snooze state, device flag, or any classification in the response, except what the spoken lines themselves say (`snoozed` is a line the core allows).
11. The response shall set `seq` to the stored state version (starting at 1).

### US-09 `?from=page100` and the page config

As a Page 100 visitor, I want the call page to become the station line, so that the two entries feel like one world.

1. The Worker shall hold one config object `PAGES` in `src/shared/pages.ts`, keyed by `PageId` (`default`, `page100`). Each entry carries the greeting template key, the tape label key and the copy keys for the call page. There shall be no scattered `if (page === 'page100')` checks (`tech.md`).
2. The call page shall send the value of `?from=` as `page`. The Worker shall accept only keys of `PAGES`. Any other value, or none, shall become `default` without an error.
3. The Worker shall store the `PageId` on the call row. The deck reads it as `TrackSummary.page` to show "Page 100: station line".
4. For `page100`, the Worker shall pass `{ kind: 'page', key: <greeting key from PAGES> }` as `ctx.greeting`, and `{ from: 'page100' }` as `PromptPage` in every prompt input. Prompt wording for the station line lives in `prompts.ts`.
5. The page value shall not change the notice, the retention, the limits, the rate limits, the Haunt rules or any other rule in `privacy.md` and `voice.md`.
6. For a Check-a-message track the page is `default`.
7. The core's `TemplateKey` has one `greeting` key and the page100 greeting differs in text. The Worker shall pass `kind: 'page'` and the client shall resolve the text from `PAGES` and the i18n table. If the key cannot express this, see open point O-4.

### US-10 Rule resolution and the step context

As the owner, I want my rules applied the same way every time, so that Ignore, Not now, Haunt and quiet hours behave as set.

1. The Worker shall resolve the caller rule with a pure function `resolveRule(callerRow | null, settings, nowMs): CallerRule`. If the matched caller row has `rule = 'not_now'` and `snoozeUntilMs <= nowMs`, the row's rule shall count as the owner's default rule. If no row matches, the rule shall be `settings.defaultRule`. **(PBT: with an injected clock, a snooze never applies at or after its end time; `never` and `ignore` never become `answer` without an owner change.)**
2. A caller row matches by `device_hash` only at call start, because the callback number is not known until the end of the call. The number match is used when the track is finished (US-17.7).
3. The Worker shall compute quiet hours with a pure function `inQuietHours(nowMs, quietHours)`, using the owner's IANA time zone and supporting ranges that cross midnight. **(PBT: for any start, end and instant, a range that crosses midnight and its complement partition a day; equal start and end means quiet hours are off.)**
4. The Worker shall set `ctx.haunt.enabled` to the caller row's `hauntEnabled` when it is not null, and otherwise to `settings.hauntEnabled`. The default is `true`.
5. The Worker shall set `ctx.deviceFlaggedScam` to true when at least one existing call row has the same `device_hash` and `kind = 'SCAM'`. The flag shall not be stored anywhere else, so it disappears with the last such track (`privacy.md` section 4).
6. The Worker shall build `StepContext` as: `nowMs` from the Worker clock, `seed` from `crypto.getRandomValues`, `rule`, `quietHours`, `haunt`, `deviceFlaggedScam`, `greeting` (US-09, or `{ kind: 'personal', text }` when the caller row has a personal greeting), `numberConfig` from settings, and `DEFAULT_LIMITS`.
7. The Worker shall treat the owner's personal greeting as owner text, bounded to 200 characters and stripped of control characters when saved (US-25), and shall pass it as written.
8. The Worker shall never reveal to the caller that a rule matched, other than through lines the core already emits (`snoozed`, `not_taking_calls`).

### US-11 Caller turn with audio

As a caller, I want to hold the button, speak, and hear the next question.

**Request:** `POST /api/call/turn`. Headers: `X-Call-Token`, `X-Call-Seq` (the last `seq`), `X-Audio-Ms` (declared duration in ms), `Content-Type: audio/*`. Body: the audio bytes. **Response:** `CallResponse`.

1. The Worker shall validate headers and caps (US-14) and the rate limit (US-06) before reading the body.
2. The Worker shall find the call by `SHA-256(token)`. If none, or the call is `done`, it shall return 401 `unauthorized` (the same answer for both). If `X-Call-Seq` differs from the stored version, it shall return 409 `stale` and shall not call the AI.
3. The Worker shall take the call's turn lock (US-15.3). If the lock is held, it shall return 409 `busy`.
4. If the budget is `spent`, the Worker shall feed `budget_spent` and skip Whisper (US-07.8).
5. Otherwise the Worker shall transcribe the audio with the adapter, discard the audio buffer, sanitise the transcript (US-04.8), and read the language. The audio shall exist only in memory for this request.
6. If the transcript is empty after sanitising, then the Worker shall feed the core a `silence` event instead of `caller_turn`.
7. Otherwise the Worker shall feed `caller_turn` with `transcript`, `detectedLang` (Whisper's code, or null) and `audioMs` (US-14.2).
8. When the core returns `ask_model`, the Worker shall build the prompt input from stored dialogue (at most the last 8 lines, bounded, digit runs scrubbed), call the adapter, and parse with `parseScreeningTurn` or `parseHauntTurn`. It shall feed the result as `model_turn` (`turn: null` when the call or the parse failed). When the core answers with `ask_model` and `repair: true`, the Worker shall call the model once more with a `RepairHint` that carries the error code and field only. If the core then returns a third `ask_model` for the same turn, the Worker shall feed `model_invalid_twice`. The loop shall never exceed the cap in US-07.12.
9. If Whisper returns `unavailable`, the Worker shall retry it once. If it fails again, the Worker shall feed `silence`, so the caller is asked to repeat, and shall log the event name `whisper_failed`.
10. If an adapter call returns `quota`, the Worker shall record it (US-07.2) and feed `budget_spent`.
11. After the loop, the Worker shall persist (US-15) and return the client-visible effects (US-13) in order.
12. The Worker shall not keep the request body, the base64 string or the audio after the Whisper call returns.

### US-12 Other caller events

**Request:** `POST /api/call/event`, JSON `{ token, seq, event }` where `event` is one of:
`{ tag: 'speech_done' }`, `{ tag: 'silence' }`, `{ tag: 'digits_typed', digits: string }`, `{ tag: 'confirm_yes' }`, `{ tag: 'confirm_no' }`, `{ tag: 'keypad_opened' }`, `{ tag: 'refused_number' }`, `{ tag: 'haunt_tick' }`, `{ tag: 'hangup' }`. The token may also be sent in `X-Call-Token`, so `navigator.sendBeacon` can carry a hangup.

1. The Worker shall accept only those tags from a caller. It shall reject `caller_turn`, `model_turn`, `model_invalid_twice`, `owner_haunt`, `owner_stop`, `rate_limited` and `budget_spent` with 400 `bad_request`. Reason: only the Worker may produce them.
2. `digits` shall match `^[0-9+ ()\-.]{1,32}$`. Anything else shall give 400.
3. The Worker shall run the same lookup, `seq` check and lock as US-11, feed the event to `step`, and execute the effects (US-13).
4. When the event is `hangup`, the Worker shall return quickly after persisting. It shall run classification after the response through `ctx.waitUntil` (US-17.3).
5. For `haunt_tick`, the Worker shall feed the event with `nowMs` from the Worker clock. The call page may send a tick every 5 s while it waits during Haunt. The tick is the clock check for the Haunt cap when the caller is silent (US-16.2).
6. When the call is already `done`, `hangup` shall return 200 with `ended: true` and no actions (idempotent). Other events on a finished call shall return 401.

### US-13 Executing core effects

As a developer, I want one place that turns core effects into actions and writes, so that nothing is interpreted twice.

1. The Worker shall execute the effects of each `step` in order, and shall feed follow-up events produced by the Worker itself (model results, budget events) back through `step` until no effect needs a Worker action.
2. The Worker shall translate effects as follows:

| Effect | Worker action | Sent to client |
|---|---|---|
| `speak` | append a machine line to the dialogue (the `SpeakSpec`, not rendered text) | `ClientAction.speak`, with `style: 'possessed'` while the state is `haunt` |
| `listen`, `show_keypad` | none | same |
| `readback` | call `buildReadback(number, lang)` | `ClientAction.readback` with `spoken`, `display`, `chunks` |
| `save_number` | store the E.164 value or `refused` on the row | nothing |
| `flag_track` | add the reason to the row's flags (deduplicated) | nothing |
| `classify` | schedule classification (US-17) | nothing |
| `finish` | mark the state ended, store `end_reason`, `haunt_ms`, `urgent` | `ended`, `endKind` |

3. The Worker shall never send `flag_track`, `classify`, `save_number`, `finish.reason` details, `hauntMs`, the rule, or any classification to the caller. `endKind` shall be derived: `completed`, `hangup`, `no_message` and `haunt_cap` and `owner_stop` map to `done`, and the others map to themselves. **(PBT: serialised responses contain none of the strings `SCAM`, `SALES`, `REAL`, `UNCLASSIFIED`, `haunt`, `flag`, `snooze`, `blocked` as a key or value outside the core's own template keys.)**
4. `style: 'possessed'` is a voice hint only. It carries no reason.
5. The Worker shall return the `speak` effects of the core exactly as given. For `generated` text it shall not re-edit the text, because the core has already shaped and filtered it.
6. When a `rate_limited` or `budget_spent` event ends a call, the Worker shall still persist the row and the end reason, and shall run the classification path that matches the budget (US-07.8, US-17.5).
7. `ClientAction` order shall equal effect order. The client shall execute them in that order.

### US-14 Audio caps, byte caps and the 4-turn cap

As the owner, I want the 60 s and 4-turn limits enforced on the server, so that a modified client cannot exceed them (`tech.md`: the server cap is the real one).

1. The Worker shall reject a turn whose `Content-Length` is above `MAX_UPLOAD_BYTES` (starting value 1 048 576, enough for 60 s at 128 kbit/s) with 413 `payload_too_large`.
2. The Worker shall take `audioMs` for the core as `max(X-Audio-Ms, whisperDurationMs ?? 0)`, rounded to an integer. If `X-Audio-Ms` is missing, not an integer, below 0 or above 60 000, the Worker shall return 400 `bad_request`. If it is above 60 000, the Worker shall return 413 `audio_too_long`.
3. The Worker shall also keep a byte total per call (`audio_bytes`, a counter only). If the total would exceed `MAX_CALL_BYTES` (starting value 2 097 152) outside Haunt, the Worker shall return 413 `audio_too_long`. Reason: the declared duration is a client value, and the byte total is the server-side backstop.
4. The 60 s total of caller audio, and the point where the core stops asking and moves to the number question, shall come from the core (`audioCapMs`, US-08 of call-core). The Worker shall not add its own screening logic.
5. Number-phase uploads (states `ask_number` and `readback`) shall be accepted up to 15 s each. Per upload the cap in item 2 still holds.
6. In Haunt, uploads shall be accepted up to 20 s each and shall not count toward the 60 s or `MAX_CALL_BYTES` (call-core D4). The per-upload size cap and the per-IP `call_turn` limit still apply.
7. The Worker shall never trust the question count from the client. It shall read it from the stored core state. **(PBT: for any sequence of requests, including replays and out-of-order `seq`, the stored `questionsAsked` never exceeds 4 and `audioMs` never decreases.)**
8. The Worker shall not refuse a valid turn only because the core is moving to the number phase. The core decides.

### US-15 Call state, versioning and concurrency

As a developer, I want the machine state stored between requests, so that the Worker stays stateless and replays are safe.

1. The Worker shall store the `CallState` as JSON in the call row, with an integer `version` that starts at 1 and increases by 1 for each processed request.
2. The stored state shall hold no transcript. Dialogue lines live in `dialogue_json` (US-29), so the core's "state holds counters, not text" rule is preserved.
3. The Worker shall take a short per-call lock with one conditional update (`UPDATE calls SET busy_until = ? WHERE id = ? AND busy_until <= ?`). If no row changes, the Worker shall return 409 `busy` before any AI call. The lock lasts at most `TURN_LOCK_MS` (starting value 30 000) and is released when the state is saved.
4. The Worker shall save the new state with a compare-and-set on `version`. If the write changes no row, the Worker shall return 409 `stale`.
5. If a request fails after the lock was taken, the Worker shall release the lock before it returns, so the caller can retry.
6. The state shall be validated on load with a structural check. If it fails, the Worker shall end the call as `hangup` and log `bad_state`.
7. **(PBT)** For any interleaving of two requests with the same `seq`, at most one succeeds and the stored state equals the result of applying exactly one of them.

### US-16 Haunt in the Worker

As the owner, I want the Haunt timer and switches to be mine, not the client's.

1. The Worker shall store `haunt_started_at` from the state's `startedAtMs`, which the core takes from `ctx.nowMs` supplied by the Worker clock. The client clock shall not be used for Haunt.
2. The Worker shall pass `ctx.nowMs` on every request for a call in Haunt. Every event doubles as a clock check (core G4), so a `haunt_tick`, a turn or a hangup that arrives after 10 minutes ends the call with `haunt_end`.
3. The cap shall be 600 000 ms from `DEFAULT_LIMITS.hauntCapMs`. **(PBT with an injected clock: no stored Haunt has `nowMs - haunt_started_at` above the cap after a request; `haunt_ms` in the row is within `[0, cap]`.)**
4. When the owner starts or stops Haunt (US-27), the Worker shall store a pending command on the call row. On the next caller request for that call, before the caller's own event, the Worker shall feed `owner_haunt` or `owner_stop` to the core, clear the command, and include the resulting actions first in the response. The core decides whether the command applies (for example `owner_haunt` with zero questions is ignored).
5. The Worker shall generate Haunt turns only for call languages `en` and `ru` (call-core D9). For `tg`, the core emits stall templates and no `ask_model`.
6. The Worker shall apply `HauntTurnInput.lastCallerText` as the last caller line, bounded to 300 characters with digit runs scrubbed, `avoidMove` from `state.lastMove`, and no other call data.
7. If the budget becomes `spent` in Haunt, or Whisper fails twice in a row in Haunt, then the Worker shall end the call. It shall feed `owner_stop`, record `end_reason = 'budget_spent'` or `'transcribe_failed'` on the row (the Worker knows the real cause), and return the core's `haunt_end` line. See open point O-5.
8. The Worker shall store the total Haunt time in `haunt_ms` from `hauntElapsedMs` at the end, and a `haunted` marker on the row once the state has entered Haunt.
9. The Worker shall store `flag_track` reason `caller_said_real_while_haunted` as a flag. The deck shows it, the caller never does (US-13.3).

### US-17 End of call, classification and the brief

As the owner, I want every call to end with a brief, so that I read 30 seconds of text.

1. When the core emits `classify`, the Worker shall build `ClassifierInput` from the stored dialogue (bounded to 8 000 characters, digit runs scrubbed, oldest lines dropped first), `ownerLang` from settings, `callerLang` from the state, `numberStatus` (`confirmed`, `refused` or `withheld`, never the number), `transcriptMayHaveErrors` (true when `callerLang` is `tg`), and the page.
2. The row `status` shall go `live` to `classifying` when `classify` is emitted, and to `done` when the brief is stored.
3. For a normal close, the Worker shall return the closing response first and run classification with `ctx.waitUntil`. The caller shall not wait for the model.
4. The Worker shall call the classifier once and parse it with `parseClassifierOutput(raw, ownerLang)`. On a `Result` error it shall call once more with a `RepairHint` (code and field only). If that also fails, the Worker shall pass `'failed_twice'` to `buildBrief`.
5. If the budget is `spent`, or the adapter returns `quota`, then the Worker shall skip the model and pass `'failed_twice'`, so the brief is UNCLASSIFIED with the transcript. It shall never default to REAL or SCAM (`tech.md`).
6. The Worker shall call `buildBrief(parsed, facts, ownerLang)` with `CallFacts` from stored data: `confirmedNumber` and `numberRefused` from the core state, `callerLang`, `haunted`, `hauntMs`, `claimedRealWhileHaunted` (from the flag), `quietHours` at call time, the sanitised transcript (US-32.3) and `source`. It shall store the `Brief` JSON and the columns `kind`, `confidence` and `urgent` for filtering.
7. After the brief is stored, the Worker shall look up the caller row by the HMAC of the confirmed number (US-31.3) and set `caller_id` when found. If that caller is snoozed (`not_now` with `snoozeUntilMs > now`), the Worker shall set `notify_after` to the end of the snooze (US-22.4).
8. The Worker shall never let the model's output change the stored rule, the caller rows or the settings.
9. The `Brief` stored shall be exactly the core's `Brief`. The Worker shall add no field to it.
10. The Worker shall treat a model-written link or number in the brief as plain text. It shall never produce a tappable value for a SCAM (the brief's `phoneTappable` flag is the core's).
11. **(PBT, over the Worker with the fake adapter)** For any scripted model output, including invalid, a stored brief has `kind` in `REAL`, `SALES`, `SCAM` or `UNCLASSIFIED`, and `UNCLASSIFIED` never has `callbackAllowed`.

### US-18 Abandoned calls

As the owner, I want a call that was dropped without a hangup to still become a track.

1. The Worker shall run a cron trigger every 5 minutes (`*/5 * * * *`) that finds calls with `status = 'live'` and `last_activity_at` older than `ABANDON_AFTER_MS` (starting value 120 000), and calls with `status = 'classifying'` older than 5 minutes.
2. For each live one, the Worker shall feed `hangup` to the core (which classifies if a caller turn was received and ends with `no_message` otherwise) and run US-17 with the same rules.
3. For each stale `classifying` one, the Worker shall store an UNCLASSIFIED brief with the transcript and mark it `done`.
4. For a Haunt call, the end time shall be the last activity time and `haunt_ms` shall be capped at the cap, so the counter on the deck never shows more than 10 minutes.
5. The sweep shall process at most `SWEEP_BATCH` (starting value 20) rows per run, to stay inside the free CPU and D1 limits.
6. The sweep shall be idempotent. **(PBT: running it twice with the same clock gives the same rows as running it once.)**

### US-19 Check a message

As the owner, I want to paste a suspicious text or upload a short voice message and get the same brief, so that texts get the same screening as calls.

**Request:** `POST /api/owner/check`, session required. Either JSON `{ text }` (at most 4 000 characters) or audio with `Content-Type: audio/*` and `X-Audio-Ms` (at most 60 000). **Response:** `TrackDetail` (status `done`).

1. The Worker shall apply the `check_message` limit and the budget check before any AI call. When the budget is `low` or `spent`, it shall return 503 `ai_unavailable` with a `Retry-After` header and store nothing, because a pasted text has no conversation to preserve. The deck shows "out of tape for today".
2. For audio, the Worker shall apply the same size and duration caps as US-14 (60 s), transcribe, discard the audio, and use the transcript as the text with `source: 'voice'`. It shall mark `transcriptMayHaveErrors` when Whisper reports Tajik.
3. The Worker shall build `CheckMessageInput` (bounded, control characters stripped), call the model once, parse with `parseClassifierOutput`, retry once with a `RepairHint`, and fall back to `'failed_twice'`.
4. The Worker shall build the brief with `buildBrief` and `source: 'check_message'`. The phone status is `withheld` and the page is `default`.
5. The result shall be stored as a track (`source = 'check_message'`, `status = 'done'`) with the pasted or transcribed text as one caller line, and shall follow the same 30-day retention and owner delete (`privacy.md` section 3).
6. A pasted link or number shall be described by the brief, never made tappable (`voice.md`).
7. The Worker shall never store the uploaded audio.

### US-20 The owner's Tajik greeting clip

As the owner, I want to record one short Tajik greeting, so that Tajik callers hear a person instead of a Russian voice reading Tajik.

**Open point O-1:** `tech.md` says no audio is stored anywhere and bans D1 blobs, but also says the owner's Tajik clip is the one pre-recorded clip and `privacy.md` says it is kept "as a small audio file". The only storage that fits the stack is one small D1 row. These criteria assume that exception and must be confirmed.

1. `PUT /api/owner/greeting-clip` (session) shall accept one audio body of at most `MAX_CLIP_BYTES` (starting value 262 144) and at most 20 s (`X-Audio-Ms`), with an `audio/*` type from the US-02.3 list, and shall replace the stored clip.
2. The clip shall be stored in table `greeting_clip` (US-29): one row, mime type, bytes, created time. It shall be the only audio the Worker ever stores, and never a recording of a caller.
3. `GET /api/call/greeting-clip` shall return the clip bytes with its mime type and `Cache-Control: no-store`, or 404 when none exists. It needs no session, because the caller page plays it. It shall be rate-limited as `call_start`.
4. `DELETE /api/owner/greeting-clip` shall remove the row. "Delete everything" (US-24.3) shall remove it too.
5. `Settings.hasGreetingClip` shall report whether the row exists.
6. The clip shall never be committed to the repo or logged (`privacy.md` section 7).

---

## 4. Owner API (what the deck reads)

Every owner route except setup and login requires a valid session (US-21). Without one, the Worker shall return 401 `unauthorized`. Every owner route uses the `owner_api` limit unless stated otherwise.

### US-21 Setup, link, PIN and session

As the owner, I want a private link and a PIN that only I know, so that nobody else reads my transcripts.

1. **Setup.** `POST /api/owner/setup` with `{ pin }` and header `X-Setup-Token` shall succeed only while no owner exists. The token is a Worker secret `SETUP_TOKEN` set with `wrangler secret put`. The route shall compare it in constant time. If an owner already exists, it shall return 409 `setup_closed`. Setup shall create the owner row (PIN hash, salt, iterations, link hash), default settings, and return the new deck link token once. The token is not stored in plain text.
2. The PIN shall be 6 to 12 digits. Anything else shall give 400.
3. The deck link shall be `/d/<token>` with a random 256-bit token (base64url). The Worker shall store only its SHA-256.
4. **Login.** `POST /api/owner/login` with `{ link, pin }` shall first compare `SHA-256(link)` with the stored hash in constant time. If it does not match, the Worker shall return 401 with the same body and similar timing as a wrong PIN, shall count the attempt on the `owner_login` bucket, and shall not evaluate the PIN.
5. If the link matches, the Worker shall verify the PIN with PBKDF2-HMAC-SHA-256 through Web Crypto, with the stored per-install salt and iteration count, and compare the derived bytes in constant time.
6. The iteration count shall be a constant chosen by measurement for the Free plan's CPU limit and shall not exceed 100 000 (the Workers Web Crypto maximum). See open point O-6.
7. A failed login shall count on `owner_login` (5 per 15 minutes per IP). In addition, after `GLOBAL_PIN_FAILS` (starting value 20) link-valid failures in one hour from any IP, the Worker shall refuse all logins for 15 minutes with 429. Failures with a wrong link do not count toward the global lock, so a stranger cannot lock the owner out.
8. On success, the Worker shall create a session: a random 256-bit token, stored as its SHA-256 in D1 with an expiry of `SESSION_TTL_MS` (starting value 12 hours), and set it in the cookie `__Host-session` with `HttpOnly; Secure; SameSite=Strict; Path=/`.
9. `POST /api/owner/logout` shall delete the session row and clear the cookie.
10. `PUT /api/owner/pin` with `{ oldPin, newPin }` shall verify the old PIN, store a new salt and hash, and delete all other sessions. `PUT /api/owner/link` shall verify the PIN, replace the link hash, delete all sessions, and return the new link once.
11. The PIN, the link token, a session token, the salts and the setup token shall never appear in a log, a response body other than where this story says, or the repo.
12. **(PBT)** For arbitrary PIN and link strings, login never throws, never returns a body that differs between "wrong link" and "wrong PIN" except in timing noise, and `timingSafeEqual` is used for every comparison of secrets.
13. The Worker shall prune expired sessions with the daily cron (US-30).

### US-22 List tracks

`GET /api/owner/tracks?kind=&read=&status=&cursor=&limit=` returns `{ tracks: TrackSummary[]; nextCursor: string | null }`.

1. `kind` shall accept `REAL`, `SALES`, `SCAM`, `UNCLASSIFIED`. `read` shall accept `true` or `false`. `status` shall accept the three statuses. `limit` shall default to 30 and shall be at most 100. Unknown values shall give 400.
2. Tracks shall be ordered newest first by `created_at`, with a stable tiebreak on `id`. The cursor shall encode both, and shall be opaque and validated.
3. The list shall include `live` calls, so the deck can show a call in progress and the Haunt counter (US-28). `brief` is null while `live` or `classifying`.
4. A track whose `notify_after` is in the future (a snoozed caller) shall be `held: true` and shall be excluded unless `?held=1` is given. When the snooze ends, the track appears. `repeatCount` shall let the deck show "Aziz called twice while you were busy".
5. `caller` shall be present only when the owner has named the caller. The model's name is in `brief.callerName` and shall never be used as `caller` (voice.md: names come from the owner).
6. `ghostIds` shall hold up to 5 earlier tracks with the same `device_hash`, newest first. The device hash itself shall never leave the Worker.
7. Caller-derived text in the response (`brief.summary`, `reason`, `callerName`) is data. The deck renders it with `textContent` (`privacy.md`).
8. **(PBT)** For arbitrary data, the list never contains a track the filters exclude, never repeats a track across pages, and never exposes `device_hash`, `token_hash`, `phone_hash` or any IP.

### US-23 Read a track

1. `GET /api/owner/tracks/:id` shall return `TrackDetail`, with `lines` in time order. Machine lines are `SpeakSpec` values, so the deck synthesises them in the owner's browser. Caller lines are stored text with long digit runs replaced (US-32.3). No audio shall be returned.
2. For a Tajik call, `brief.transcriptMarker` is `auto_transcribed_check_wording`, set by the core. The deck shows it in the owner's language.
3. `PATCH /api/owner/tracks/:id` with `{ read: boolean }` shall set the read flag. Other fields shall be rejected.
4. An unknown or malformed `id` shall return 404 (not 400), so ids cannot be probed.

### US-24 Delete tracks

1. `DELETE /api/owner/tracks/:id` shall remove the row from D1 (not hide it). A live call shall be ended first: the Worker shall mark it `done`, and the caller's next request shall get 401.
2. Deleting a track shall remove its `device_hash` with the row, so a device flag exists only while at least one SCAM track from it exists (US-10.5).
3. `DELETE /api/owner/tracks` with `{ confirm: "delete-all" }` shall remove every call row, every caller rule, the greeting clip, all sessions except the current one, and the `usage_daily` and `rate_limit` rows. It shall return the deleted counts. Settings and the owner credentials shall stay.
4. Deleting a track shall not change the rule rows, except that "delete all" removes them (US-30.5).
5. **(PBT)** After delete, `GET` of the same id returns 404, and no row anywhere references the id.

### US-25 Rules and names per caller

As the owner, I want to name a caller and set a rule for them, so that Aziz gets his personal line and a scammer is ignored.

1. `PUT /api/owner/tracks/:id/caller` with `{ name, rule?, snoozeFor?, personalGreeting?, hauntEnabled? }` shall create or update a caller record linked to that track's `device_hash` and confirmed-number hash, and shall set the track's `caller_id`.
2. `name` shall be 1 to 60 characters, control characters stripped. `rule` shall be one of `answer`, `ignore`, `haunt`, `not_now`, `never`. `snoozeFor` shall be one of `1h`, `tonight`, `until_cleared` and shall set `snoozeUntilMs` (for `tonight`: the end of the owner's local day, from the settings time zone; for `until_cleared`: null with rule `not_now`). `personalGreeting` shall be at most 200 characters.
3. The Worker shall store the HMACs of the device and the confirmed number (US-31), never the raw values. A caller record may have either or both.
4. `GET /api/owner/callers` shall return `CallerRecord[]`. `PUT /api/owner/callers/:id` shall update the same fields. `DELETE /api/owner/callers/:id` shall remove the record (this is how `ignore` and `never` are undone). A record that is removed shall also clear `caller_id` on the tracks that referenced it.
5. When a caller is snoozed and the snooze ends, the Worker shall treat the record as `settings.defaultRule` (US-10.1). It shall not rewrite the record.
6. `CallerRecord` shall not expose a hash. `matchesDevice` and `matchesNumber` only say whether a hash is present.
7. The Worker shall apply an `ignore` or `never` rule at the next call start by device hash (US-08.7). A rule that has only a number hash applies to naming and notification only, never to the call itself, because the number is unknown at call start. The deck states this.
8. A rule change shall not alter any caller-facing text except through the core's lines.

### US-26 Settings

1. `GET /api/owner/settings` shall return `Settings`. `PUT` shall accept the same fields except `retentionDays` and `hasGreetingClip`, validate them, and return the stored values.
2. `ownerLang` shall be `en`, `ru` or `tg`. Briefs shall be written in the owner's language read at the time the call is classified.
3. `quietHours.start` and `.end` shall be `HH:MM` 24-hour strings, and `tz` shall be an IANA name that `Intl.DateTimeFormat` accepts. Anything else shall give 400.
4. `defaultCountry` shall be a valid `CountryConfig`: `callingCode` digits only, `nationalLength` a non-empty list of integers with `callingCode.length + n <= 15`, `trunkPrefix` null or a short digit string. It is the owner's deck setting that call-core open point 3 asks for. The default is `+992`, nine digits, no trunk prefix.
5. `defaultRule` shall be `answer`, `ignore` or `haunt`. The per-caller rules `not_now` and `never` apply to caller records only.
6. `retentionDays` shall always be 30 and read-only (US-30.2).

### US-27 Haunt toggle on a live call

As the owner, I want to tap "Haunt this caller", or tap stop, while the call is live.

**Request:** `POST /api/owner/tracks/:id/haunt` with `{ action: 'start' | 'stop', remember?: boolean }`.

1. If the track is not `live`, `start` and `stop` shall return 409 `not_live`, except `start` with `remember: true`, which shall only set the caller rule to `haunt` for that device (US-25) and return 200.
2. If the track is `live`, the Worker shall store the pending command (US-16.4) and return 202 with `LiveInfo`. It shall not run the core itself. The command is applied on the next caller request.
3. The route shall use compare-and-set on the call row, so two taps give one command.
4. `stop` shall apply only while the call is in Haunt. The core ignores it otherwise, and the pending command is cleared.
5. `LiveInfo.pendingOwnerCommand` shall show the pending command until it is applied or cleared.
6. The route shall never reveal to the caller that the owner acted, other than through the core's `speak` effects.

### US-28 Live view and the Haunt counter

1. `GET /api/owner/live` shall return `{ serverNowMs, calls: TrackSummary[] }` for calls with `status = 'live'`, so the deck can poll every few seconds.
2. For a call in Haunt, `LiveInfo.hauntMs` shall be `hauntElapsedMs(hauntStartedAtMs, serverNowMs)`, capped at the Haunt cap, and `serverNowMs` shall be the Worker's time at the response. The deck shows "You wasted 6 min 12 s" from this, never from its own clock.
3. The counter shall not be sent to the caller (US-13.3).
4. After the call ends, `brief.hauntMs` (from stored timestamps) shall hold the final total.
5. The route shall respond in under the free CPU budget for up to 20 live calls. Rows shall be limited to `LIVE_MAX` (starting value 20).

---

## 5. Data

### US-29 D1 schema and migrations

As a developer, I want the schema in migrations, so that deploys are repeatable.

1. All schema changes shall be SQL files in `migrations/`, applied with `wrangler d1 migrations apply`. All Worker queries shall use `prepare().bind()`. String-built SQL shall not exist. Related writes shall use `batch()`.
2. Migration `0001_init.sql` shall create the tables below. Every column has a purpose that the deck or the limits need (`privacy.md`: "does a new field have a purpose?"). Timestamps are integer milliseconds.

```sql
CREATE TABLE owner (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  pin_hash      BLOB NOT NULL,           -- PBKDF2 output
  pin_salt      BLOB NOT NULL,           -- per install
  pin_iter      INTEGER NOT NULL,
  link_hash     BLOB NOT NULL,           -- SHA-256 of the deck link token
  created_at    INTEGER NOT NULL
);
CREATE TABLE settings (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  owner_lang    TEXT NOT NULL DEFAULT 'en',
  default_rule  TEXT NOT NULL DEFAULT 'answer',
  haunt_enabled INTEGER NOT NULL DEFAULT 1,
  quiet_json    TEXT NOT NULL,           -- { enabled, start, end, tz }
  country_json  TEXT NOT NULL,           -- CountryConfig
  updated_at    INTEGER NOT NULL
);
CREATE TABLE sessions (
  token_hash    BLOB PRIMARY KEY,
  expires_at    INTEGER NOT NULL
);
CREATE TABLE callers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,           -- given by the owner
  device_hash   BLOB,                    -- HMAC, nullable
  phone_hash    BLOB,                    -- HMAC of E.164, nullable
  rule          TEXT NOT NULL,
  snooze_until  INTEGER,
  personal_greeting TEXT,
  haunt_enabled INTEGER,                 -- null = follow settings
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER
);
CREATE INDEX callers_device ON callers(device_hash);
CREATE INDEX callers_phone ON callers(phone_hash);
CREATE TABLE calls (                     -- the message row
  id            TEXT PRIMARY KEY,
  token_hash    BLOB UNIQUE,             -- SHA-256 of the call token, null once done
  created_at    INTEGER NOT NULL,
  last_activity_at INTEGER NOT NULL,
  status        TEXT NOT NULL,           -- live | classifying | done
  source        TEXT NOT NULL,           -- call | check_message
  page          TEXT NOT NULL,           -- PageId
  caller_lang   TEXT NOT NULL,
  state_json    TEXT NOT NULL,           -- CallState, no transcript
  version       INTEGER NOT NULL,
  busy_until    INTEGER NOT NULL DEFAULT 0,
  pending_cmd   TEXT,                    -- haunt | stop
  dialogue_json TEXT NOT NULL,           -- caller text and machine SpeakSpecs
  flags_json    TEXT NOT NULL DEFAULT '[]',
  phone_e164    TEXT,                    -- confirmed number, if any
  phone_status  TEXT NOT NULL DEFAULT 'withheld',
  device_hash   BLOB,
  caller_id     TEXT REFERENCES callers(id) ON DELETE SET NULL,
  kind          TEXT,                    -- REAL | SALES | SCAM | UNCLASSIFIED
  confidence    REAL,
  urgent        INTEGER NOT NULL DEFAULT 0,
  brief_json    TEXT,
  haunted       INTEGER NOT NULL DEFAULT 0,
  haunt_started_at INTEGER,
  haunt_ms      INTEGER,
  model_calls   INTEGER NOT NULL DEFAULT 0,  -- counter for the caps
  audio_bytes   INTEGER NOT NULL DEFAULT 0,  -- counter for the backstop cap
  end_reason    TEXT,
  notify_after  INTEGER,                 -- snoozed callers
  read          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX calls_created ON calls(created_at DESC, id);
CREATE INDEX calls_status ON calls(status, last_activity_at);
CREATE INDEX calls_device ON calls(device_hash, kind);
CREATE TABLE rate_limit (
  bucket        TEXT NOT NULL,
  key_hash      BLOB NOT NULL,
  window_start  INTEGER NOT NULL,
  count         INTEGER NOT NULL,
  PRIMARY KEY (bucket, key_hash, window_start)
);
CREATE TABLE usage_daily (
  day           TEXT PRIMARY KEY,        -- YYYY-MM-DD, UTC
  neurons       REAL NOT NULL DEFAULT 0,
  quota_hit     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE greeting_clip (             -- the one audio exception, see O-1
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  mime          TEXT NOT NULL,
  bytes         BLOB NOT NULL,
  created_at    INTEGER NOT NULL
);
```

3. The schema shall store no audio of a caller, no raw IP, no raw device id, no raw PIN or token, and no model output other than the validated brief and the spoken `SpeakSpec` lines.
4. A migration test shall apply `0001` to an empty database and check the tables, the primary keys and the indexes. The test shall also check that no column is named after audio, ip or raw device data.
5. `state_json`, `dialogue_json`, `flags_json` and `brief_json` shall be validated on load. A row that fails validation shall be shown to the owner as UNCLASSIFIED with whatever lines can be read, and never crash a list route.

### US-30 Retention: 30 days, then deleted

1. The retention period shall be one constant `RETENTION_DAYS = 30` in `src/shared/retention.ts`. A change to it needs a change to the privacy text in en, ru and tg together (`privacy.md`).
2. A daily Cron Trigger (`0 3 * * *` UTC) shall delete call rows with `created_at < nowMs - RETENTION_DAYS * 86 400 000`. The cutoff shall come from an injected clock, not `Date.now()` inside the function (`runRetention(db, nowMs)`).
3. The same job shall delete expired sessions, `rate_limit` windows that ended more than one hour ago, and `usage_daily` rows older than 7 days.
4. The job shall delete in batches of at most `RETENTION_BATCH` rows (starting value 500) per statement, to stay inside free D1 limits, and shall repeat until none are left or a time budget is reached. The next run shall continue.
5. Caller rules are the owner's own configuration, not message rows. They shall not expire. The owner removes them one by one or with "delete all" (US-24.3). The privacy text and the deck settings page shall say so. See open point O-8.
6. A test shall cover the cron: a row older than 30 days is deleted, a row 29 days old is kept, a row exactly at the cutoff is kept, and deleting a row removes its device flag (US-10.5). **(PBT with an injected clock: for any set of rows and any `nowMs`, exactly the rows with `created_at < cutoff` are removed; running the job twice equals running it once.)**
7. The job shall log only event names and counts.

### US-31 Hashed identifiers

1. The three salts `IP_SALT`, `DEVICE_SALT` and `PHONE_SALT` shall be Worker secrets set with `wrangler secret put`, never read from the repo, never logged, and different from each other. If any is missing, the Worker shall refuse to start a call or a login and return 503 `internal`, and shall not fall back to an empty salt.
2. The IP hash shall be `HMAC-SHA-256(IP_SALT, ip)`. The device hash shall be `HMAC-SHA-256(DEVICE_SALT, deviceId)`. The number hash shall be `HMAC-SHA-256(PHONE_SALT, e164)`.
3. The number hash shall be computed only from a number that passed the core normaliser and that the caller confirmed (or typed and confirmed). The raw confirmed number shall be stored on the call row for the Call back button and shall be deleted with the row.
4. Device hashes shall be used only for repeat-caller features: `heard_before`, naming, Ignore and Never, snooze, and `ghostIds`. They shall not be used for analytics. The Worker shall not fingerprint (no User-Agent, no headers, no hardware probes).
5. If no `deviceId` was sent, the device features shall not match. The Worker shall not invent an identifier.
6. The PIN shall be stored only as the PBKDF2 output with a per-install random salt (US-21.5). The link token and session tokens shall be stored only as SHA-256.
7. **(PBT)** For arbitrary strings, hashing is deterministic, different salts give different hashes, and the stored value never equals the input.
8. The README and the privacy text shall not describe the device match as voice recognition (`privacy.md` section 6). The Worker shall not compute or store any voice feature.

### US-32 Privacy invariants in the Worker

1. No caller audio shall be written to D1, R2, KV, logs, disk or the Cache API. Audio shall live in memory for one request. A test with a spy storage adapter shall check that no write receives audio bytes.
2. The Worker shall never put audio in a response, except the owner's own greeting clip (US-20).
3. Before the transcript is stored for good (at end of call, abandon sweep or classification), the Worker shall replace runs of 6 or more digits in caller lines with `[number]`, using the core's `scrubDigitRuns`, and shall also remove runs of 6 or more spoken digit words. The confirmed callback number is kept only in `phone_e164`. See open point O-7.
4. The Worker shall treat the transcript, the brief text, the callback number and the device hash as personal data: no log, no third party, no response to anyone but the owner (and, for the typed number, the caller who typed it).
5. The only external service the Worker shall call is Workers AI through the binding. The code shall contain no `fetch` to another origin. **(PBT/grep check in `npm run check`: `fetch(` under `src/worker/` appears only for the `ASSETS` binding.)**
6. The Worker shall not tell a caller they were classified, snoozed, blocked, flagged or haunted, except through the core's own lines (US-13.3).
7. Retention and "delete all" shall cover every table that holds caller-derived data: `calls`, `callers` (owner delete only, O-8), `greeting_clip` (owner delete), `rate_limit` (cron), `sessions` (cron).

---

## 6. Testing

### US-33 Test strategy

1. Worker code shall live in `src/worker/` and tests in `test/worker/`, mirroring the source. Handlers shall take injected dependencies (D1 interface, `AiAdapter`, clock, random, secrets), so most tests run in Vitest without a Workers runtime.
2. For D1, tests shall run against a real SQLite-compatible test database that applies the files in `migrations/` (for example through Miniflare's D1 or `@cloudflare/vitest-pool-workers`). This is a new dev dependency and needs approval (`tech.md` lists the allowed ones). See open point O-10. A hand-written in-memory fake of D1 shall not be used for the cron, rate-limit and compare-and-set tests, because those depend on SQL semantics.
3. Scripted end-to-end scenarios with the fake adapter shall cover: a happy REAL call in Russian with a read-back and a confirmed number; a SCAM call that enters Haunt after the screening questions; Haunt then "I am a real buyer" and the drop-back flag; Haunt with the owner's stop; Haunt at the 10 minute cap with an injected clock; a snoozed caller; an ignored caller (same response shape as a normal start); `quota` mid-call in screening and in Haunt; `rate_limited` mid-call; model output invalid once and twice; Whisper failing; a Tajik call (marker and template stalls); a dropped call finished by the sweep; `?from=page100`; typed digits beating transcribed digits.
4. Property tests (fast-check, `numRuns` from `FC_RUNS` as in the README): the ones marked **(PBT)** above. Each shall map to one file in `test/worker/`.
5. A manual smoke script `scripts/smoke-ai.ts` shall call the real Whisper and Llama on the Free plan once, report status and rough Neuron use, measure CPU time for PBKDF2 and for base64 of a 1 MiB body, and print whether a 403 or quota error appeared. It is not part of `npm test`.
6. `npm run check` shall continue to run `tsc --noEmit`, `vitest run`, `vite build` and `wrangler deploy --dry-run`, plus the grep rules: no `Date.now`, `Math.random`, `fetch(`, `console.` or `document.` under `src/core/`, and no `fetch(` to a non-binding target under `src/worker/`.

---

## Open points to confirm before design

| # | Point | Assumed here |
|---|---|---|
| O-1 | **Where the Tajik greeting clip lives.** `tech.md` bans D1 blobs and says no audio is stored anywhere, yet needs the owner's clip. | One small D1 row, capped at 256 KiB and 20 s, the single audio exception (US-20). If the clip must not be in D1, the alternative is to bundle it at build time, which stops the owner recording it in the deck. |
| O-2 | **Device id storage vs. "no cookies, local storage or tracking for callers"** (`privacy.md` section 1) versus "a random ID kept by the caller's browser" (section 5). | The Worker accepts an optional `deviceId`. How the page keeps it is a call-page decision. Without it, repeat-caller features do not match. One of the two privacy sentences must change. |
| O-3 | **Number-based recognition cannot affect the live call**, because the callback number is asked last. | Rules apply at call start by device hash only. The number hash is used for naming, `repeatCount` and snooze notification after the call (US-25.7). BRIEF.md says "by the confirmed callback number or the device". |
| O-4 | **Page 100 greeting key.** Core `TemplateKey` has no `greeting_page100`. | The Worker passes `{ kind: 'page', key: 'greeting' }` and the client resolves the text from `PAGES`. If the core should carry the key, add one to `TemplateKey`. |
| O-5 | **Haunt when Whisper is unavailable** (budget spent or repeated failure). Core D6 keeps stalling on templates until the cap, but nothing can hear "I am real" or a distress phrase. | The Worker ends the Haunt with `owner_stop` and records the real cause on the row (US-07.9, US-16.7). A core event such as `budget_end` would be cleaner. |
| O-6 | **Free plan CPU limit (10 ms per request).** PBKDF2, base64 of up to 1 MiB of audio and JSON work all use CPU. | The iteration count and the encoder are chosen by the smoke script (US-33.5). If PBKDF2 at an acceptable count exceeds the limit, options are a longer PIN with fewer iterations, or accepting an occasional CPU-limit error at login only. |
| O-7 | **Core exports.** `src/core/index.ts` does not export `scrubDigitRuns`, `stripControl`, `bound`, `FIELD_BOUNDS` or the phrase tables. | The Worker needs the first three and `FIELD_BOUNDS`. Add them to the public API (or the Worker keeps copies, which would duplicate rules). Spoken digit-word scrubbing (US-32.3) needs a core helper too. |
| O-8 | **Caller rules and retention.** Rules hold hashes and live beyond 30 days, because an expiring `never` would unblock a caller. | Rules expire only by owner action or "delete all", and the privacy text says so. The 30-day rule applies to message rows. |
| O-9 | **D1 `database_id` in `wrangler.jsonc`.** It is not a secret, but `privacy.md` says to keep account identifiers out where avoidable. | A placeholder in the repo and a README step. Confirm whether the id may be committed. |
| O-10 | **A D1 test dependency** (`@cloudflare/vitest-pool-workers` or Miniflare) is not in the allowed dev dependencies of `tech.md`. | Add it as a dev dependency only. It ships nothing at runtime. |
| O-11 | **Neuron prices and Whisper duration field** are recalled from Cloudflare's pricing and model pages, not verified in this session. | Constants in one module with a dated comment, to be confirmed by the smoke script and the pricing page before release. `transcription_info` may not carry a duration, so the declared `X-Audio-Ms` and the byte backstop stay in place. |
| O-12 | **Default Haunt switch** for a new install. | `hauntEnabled = true`, as BRIEF.md describes the mode. The owner can turn it off in settings. |
