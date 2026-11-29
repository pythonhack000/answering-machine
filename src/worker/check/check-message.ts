// Check a message: classify pasted text or a short voice message and store it as a finished
// track (US-19.1 to 19.7, US-07.6, US-07.8, US-14.2, US-32.1, US-32.3, worker-api design 8.4).
//
// This is the service behind `POST /api/owner/check`. The route (W123) does the session, the
// `check_message` rate limit and the body validation, then calls `checkMessage`. The clock is
// `deps.now()`, read here once. This module never reads `Date.now()`.
//
// A check has no conversation to preserve, so the budget gate runs first and refuses on `low`
// as well as `spent`, where a call in progress would be allowed to finish (US-19.1).
// Nothing is stored unless a track is finished: a refused or failed check leaves no row.

import { DEFAULT_LIMITS, FIELD_BOUNDS, bound, buildBrief, initialState, parseClassifierOutput, stripControl } from '../../core';
import type {
  Brief,
  CallFacts,
  CallState,
  Classification,
  CountryConfig,
  Lang,
  ParseError,
  RepairHint,
  Result,
} from '../../core';
import type { AiError } from '../ai';
import { mapWhisperLang } from '../ai-errors';
import { secondsToUtcMidnight, utcDay } from '../budget';
import { appendCaller } from '../call/dialogue';
import { b64urlEncode } from '../crypto';
import type { CtxSnapshot, CallMeta, StoredLine } from '../db/rows';
import { loadSettings } from '../db/settings';
import { addNeurons, markQuotaHit, readBudget } from '../db/usage';
import type { Deps } from '../env';
import { llamaNeurons, whisperNeurons } from '../neurons';
import { CHECK_MESSAGE_OPTIONS, checkMessageMessages } from '../prompts';

export type CheckInput =
  | { readonly kind: 'text'; readonly text: string } // already validated, at most 4 000 chars
  | { readonly kind: 'voice'; readonly audio: ArrayBuffer; readonly audioMs: number };

export type CheckError =
  | { readonly code: 'ai_unavailable'; readonly retryAfterSec: number } // route: 503 + Retry-After
  | { readonly code: 'audio_too_long' }; // route: 413

// A pasted text is at most 4 000 characters (US-19). A transcript gets the same bound.
const CHECK_TEXT_MAX = 4_000;

// One request, then at most one repair after a parse error (US-19.3).
const MAX_MODEL_CALLS = 2;

// When Whisper is down, not out of quota, the owner may try again soon.
const WHISPER_RETRY_SEC = 30;

// Used only when the settings row is missing. The route needs a session, so setup has run.
const FALLBACK_COUNTRY: CountryConfig = { callingCode: '992', nationalLength: [9], trunkPrefix: null };

const isLang = (x: string | null): x is Lang => x === 'en' || x === 'ru' || x === 'tg';

// One model call. The estimate is added after every call, failed ones too (US-07.4).
async function askModel(
  deps: Deps,
  day: string,
  input: Parameters<typeof checkMessageMessages>[0],
): Promise<Result<string, AiError>> {
  // Neurons: about 28 per message (500 in, 200 out), up to about 80 for 4 000 characters.
  // A repair adds the same again (neurons.ts).
  const messages = checkMessageMessages(input);
  const answer = await deps.ai.chat(messages, CHECK_MESSAGE_OPTIONS);
  const inChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  await addNeurons(deps.db, day, llamaNeurons(inChars, answer.ok ? answer.value.length : 0));
  if (!answer.ok && answer.error === 'quota') await markQuotaHit(deps.db, day);
  return answer;
}

// An unavailable or quota answer gives up at once: a repair would not help and could cost
// more Neurons. A parse error gets one repair with the code and field only, never the old text.
async function classify(
  deps: Deps,
  day: string,
  base: Omit<Parameters<typeof checkMessageMessages>[0], 'repair'>,
  ownerLang: Lang,
): Promise<Result<Classification, ParseError> | 'failed_twice'> {
  let repair: RepairHint | null = null;
  for (let attempt = 0; attempt < MAX_MODEL_CALLS; attempt += 1) {
    const answer = await askModel(deps, day, { ...base, repair });
    if (!answer.ok) return 'failed_twice';
    const parsed = parseClassifierOutput(answer.value, ownerLang);
    if (parsed.ok) return parsed;
    repair = { code: parsed.error.code, field: 'field' in parsed.error ? parsed.error.field : null };
  }
  return 'failed_twice';
}

interface Text {
  readonly text: string;
  readonly callerLang: Lang;
  readonly transcriptMayHaveErrors: boolean;
  readonly source: 'text' | 'voice';
}

function unavailable(retryAfterSec: number): Result<never, CheckError> {
  return { ok: false, error: { code: 'ai_unavailable', retryAfterSec } };
}

// Turns the input into text. Voice is transcribed once and the buffer is dropped (US-19.7).
async function textOf(
  deps: Deps,
  day: string,
  input: CheckInput,
  ownerLang: Lang,
): Promise<Result<Text, CheckError>> {
  if (input.kind === 'text') {
    // The route validated the text. Strip and bound again: this module is the last gate.
    const text = bound(stripControl(input.text), CHECK_TEXT_MAX);
    // The sender's language is not known for a paste. The owner's language is the best guess.
    return { ok: true, value: { text, callerLang: ownerLang, transcriptMayHaveErrors: false, source: 'text' } };
  }

  const answer = await deps.ai.transcribe(input.audio);
  // Neurons: Whisper about 46.63 per audio minute, prorated on the declared duration, so a
  // 30 s message is about 27 with the margin (neurons.ts). Added for failed calls too.
  await addNeurons(deps.db, day, whisperNeurons(input.audioMs));
  if (!answer.ok) {
    if (answer.error === 'quota') {
      await markQuotaHit(deps.db, day);
      return unavailable(secondsToUtcMidnight(deps.now()));
    }
    return unavailable(WHISPER_RETRY_SEC);
  }
  // The server measures too: a client that under-declares is caught here (US-14.2).
  const measured = answer.value.durationMs;
  if (measured !== null && measured > DEFAULT_LIMITS.audioCapMs) {
    return { ok: false, error: { code: 'audio_too_long' } };
  }

  const mapped = answer.value.lang === null ? null : mapWhisperLang(answer.value.lang);
  const callerLang: Lang = isLang(mapped) ? mapped : ownerLang;
  return {
    ok: true,
    value: {
      text: bound(stripControl(answer.value.text), CHECK_TEXT_MAX),
      callerLang,
      // Whisper is weaker in Tajik. The marker itself is added by buildBrief (tech.md).
      transcriptMayHaveErrors: callerLang === 'tg',
      source: 'voice',
    },
  };
}

// state_json, ctx_json and meta_json are NOT NULL and are read back by parseRow, so a
// finished check carries valid ones. Nothing in them is used again.
function finishedState(lang: Lang): CallState {
  const idle = initialState(lang, false);
  return {
    tag: 'ended',
    reason: 'completed',
    data: { ...idle.data, callerTurns: 1 },
  };
}

function ctxFor(country: CountryConfig): CtxSnapshot {
  return {
    rule: 'answer',
    quietHours: false,
    hauntEnabled: false,
    deviceFlaggedScam: false,
    greeting: { kind: 'standard', key: 'greeting' },
    numberConfig: { defaultCountry: country },
  };
}

const NO_META: CallMeta = { haveName: false, haveReason: false, lastHauntMove: null };

function transcriptOf(lines: readonly StoredLine[]): string {
  const out: string[] = [];
  for (const line of lines) {
    if (line.r === 'c' && line.t !== '') out.push(`CALLER: ${line.t}`);
  }
  return bound(out.join('\n'), FIELD_BOUNDS.briefTranscript);
}

async function insertCheck(
  deps: Deps,
  nowMs: number,
  t: Text,
  lines: readonly StoredLine[],
  brief: Brief,
  country: CountryConfig,
): Promise<string> {
  const id = b64urlEncode(deps.random(16));
  // The row is finished at once: no token, no lock, no device, no caller, no number, no
  // Haunt. Every value is bound. No audio column is written (US-19.7, US-32.1).
  await deps.db
    .prepare(
      `INSERT INTO calls
         (id, token_hash, created_at, last_activity_at, ended_at, status, source, page,
          caller_lang, state_json, ctx_json, meta_json, version, busy_until, dialogue_json,
          flags_json, phone_e164, phone_status, phone_hash, device_hash, caller_id,
          kind, confidence, urgent, brief_json, haunted, haunt_started_at, haunt_ms,
          model_calls, haunt_model_calls, audio_bytes, end_reason, notify_after, read)
       VALUES (?1, NULL, ?2, ?2, ?2, 'done', 'check_message', 'default',
               ?3, ?4, ?5, ?6, 1, 0, ?7,
               '[]', NULL, 'withheld', NULL, NULL, NULL,
               ?8, ?9, ?10, ?11, 0, NULL, NULL,
               0, 0, 0, NULL, NULL, 0)`,
    )
    .bind(
      id,
      nowMs,
      t.callerLang,
      JSON.stringify(finishedState(t.callerLang)),
      JSON.stringify(ctxFor(country)),
      JSON.stringify(NO_META),
      JSON.stringify(lines),
      brief.kind,
      brief.confidence,
      brief.urgent ? 1 : 0,
      JSON.stringify(brief),
    )
    .run();
  return id;
}

export async function checkMessage(
  deps: Deps,
  input: CheckInput,
): Promise<Result<{ readonly id: string }, CheckError>> {
  const nowMs = deps.now();
  const day = utcDay(nowMs);

  // The gate comes first, before Whisper and before any model call (US-19.1).
  const budget = await readBudget(deps.db, day);
  if (budget.state !== 'ok') return unavailable(secondsToUtcMidnight(nowMs));

  if (input.kind === 'voice' && input.audioMs > DEFAULT_LIMITS.audioCapMs) {
    return { ok: false, error: { code: 'audio_too_long' } };
  }

  // The brief is written in the owner's language of now (US-17.1).
  const settings = await loadSettings(deps.db);
  const ownerLang: Lang = settings?.ownerLang ?? 'en';
  const country = settings?.defaultCountry ?? FALLBACK_COUNTRY;

  const heard = await textOf(deps, day, input, ownerLang);
  if (!heard.ok) return heard;
  const t = heard.value;

  // Scrubbed when written, as for a call (D6): a card number read out never sits in D1.
  // An empty transcript is no line at all.
  const lines: readonly StoredLine[] = t.text === '' ? [] : appendCaller([], t.text, t.callerLang, nowMs, 'screen');
  const stored = lines[0];
  const text = stored !== undefined && stored.r === 'c' ? stored.t : '';

  // An empty message gives the model nothing to judge, so it is not asked (no Neurons).
  const parsed =
    text === ''
      ? 'failed_twice'
      : await classify(
          deps,
          day,
          { ownerLang, text, source: t.source, transcriptMayHaveErrors: t.transcriptMayHaveErrors },
          ownerLang,
        );

  const facts: CallFacts = {
    confirmedNumber: null,
    numberRefused: false,
    callerLang: t.callerLang,
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
    quietHours: false,
    transcript: transcriptOf(lines),
    source: 'check_message',
  };
  // Exactly the core's brief. The phone is `withheld` for a check, whatever the model says,
  // and nothing in the text is made tappable.
  const brief = buildBrief(parsed, facts, ownerLang);

  const id = await insertCheck(deps, nowMs, t, lines, brief, country);
  return { ok: true, value: { id } };
}
