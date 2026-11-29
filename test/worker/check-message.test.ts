// @project worker
// W93 (US-19.1 to 19.7, US-07.6, US-07.8, US-14.2, US-32.1, US-32.3, worker-api design 8.4).
// Red until W94 adds `src/worker/check/check-message.ts`.
//
// Pins the shape of `check/check-message.ts` (W94). The module is the service behind
// `POST /api/owner/check`. The route (W123) does the session, the `check_message` rate limit
// and the body validation, and then calls this. It returns what the route needs to build a
// `TrackDetail`: the id of the stored row.
//
//   export type CheckInput =
//     | { readonly kind: 'text'; readonly text: string }                       // already validated, at most 4 000 chars
//     | { readonly kind: 'voice'; readonly audio: ArrayBuffer; readonly audioMs: number }
//
//   export type CheckError =
//     | { readonly code: 'ai_unavailable'; readonly retryAfterSec: number }   // route: 503 + Retry-After
//     | { readonly code: 'audio_too_long' }                                    // route: 413
//
//   checkMessage(deps: Deps, input: CheckInput): Promise<Result<{ readonly id: string }, CheckError>>
//
// Order of work (US-19.1): the budget gate comes first, before Whisper and before any model
// call. When the day's state is `low` or `spent` (a quota hit counts as `spent`) the result is
// `ai_unavailable` with `retryAfterSec = secondsToUtcMidnight(deps.now())`, and nothing is
// stored and no Neurons are added. A check has no conversation to preserve, so it is refused
// where a call in progress would be allowed to finish.
//
// Voice (US-19.2, US-14.2): `audioMs` above 60 000 is `audio_too_long` before Whisper runs.
// Otherwise the audio is transcribed once, and the buffer is dropped. When Whisper reports a
// duration above 60 000 the result is also `audio_too_long`, and nothing is stored. A Whisper
// `unavailable` or `quota` answer is `ai_unavailable` and stores nothing (`quota` also marks
// the day). The transcript is the text. The caller language is Whisper's, mapped to en, ru or
// tg. `transcriptMayHaveErrors` is true for Tajik. Whisper Neurons are added from the declared
// duration.
//
// Model (US-19.3): one call with `checkMessageMessages` and `CHECK_MESSAGE_OPTIONS`, parsed with
// `parseClassifierOutput`. A parse error gets one repair call with a `RepairHint` (code and
// field only, never the old text). A second failure, an `unavailable` answer or a `quota`
// answer (which marks the day) gives `'failed_twice'`, so the stored brief is UNCLASSIFIED
// with the text and never has a call-back. `ownerLang` is read from the settings row now.
// Neurons are added after every call, failed ones too.
//
// The stored row (US-19.4, US-19.5, US-29): `source = 'check_message'`, `page = 'default'`,
// `status = 'done'`, no token hash, `created_at` and `ended_at` from `deps.now()`, no device
// hash, no caller, `phone_status = 'withheld'`, no number, not haunted. `kind`, `confidence`
// and `urgent` are the brief's. `brief_json` is exactly `buildBrief(parsed, facts, ownerLang)`
// with `source: 'check_message'`, so its phone is `withheld` even when the model returns a
// number. The pasted or transcribed text is stored as ONE caller line, scrubbed of runs of 6
// or more digits (numerals, in groups, or spoken) when it is written. The brief transcript is
// that line as `CALLER: <text>`. A link or a number in the text stays plain text: it is never
// rewritten and the brief makes nothing tappable. No audio is stored (US-19.7).
//
// For a text check the caller language is not known. These tests use an English owner, so
// any choice between the owner's language and English gives the same brief.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildBrief, parseClassifierOutput } from '../../src/core';
import type { Brief, CallFacts, Lang } from '../../src/core';
import { BRIEF_KEYS } from '../../src/core/classifier/brief';
import { secondsToUtcMidnight, utcDay } from '../../src/worker/budget';
import { checkMessage } from '../../src/worker/check/check-message';
import type { CheckInput } from '../../src/worker/check/check-message';
import type { CallRow, StoredLine } from '../../src/worker/db/rows';
import { insertDefaults, loadSettings, saveSettings } from '../../src/worker/db/settings';
import { addNeurons, markQuotaHit, readBudget } from '../../src/worker/db/usage';
import type { Deps } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { CHECK_MESSAGE_OPTIONS } from '../../src/worker/prompts';
import { createFakeAi } from './helpers/fake-ai';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('check-message.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instant. 12:00 UTC, so the next UTC midnight is 43 200 s away.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const DAY = utcDay(T0);

const SMS = 'Your parcel is held. Pay the fee at http://parcel-fee.example/pay and reply with the code 4821.';
const SMS_WITH_NUMBERS =
  'Bank notice. Card 4111 1111 1111 1111 is blocked. Call +992 90 000 0000 and say code 4821.';

function classifierJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: 'SCAM',
    confidence: 0.95,
    reason: 'Asked to pay a fee through a link and to send a code.',
    summary: 'Claimed a parcel was held. Asked for a fee and a code.',
    caller_name: null,
    callback_number: null,
    number_refused: false,
    ticks: [],
    claims_real: false,
    caller_lang: 'en',
    ...over,
  });
}
const VALID_SCAM = classifierJson();
const VALID_REAL = classifierJson({
  kind: 'REAL',
  confidence: 0.8,
  reason: 'A friend asks to meet on Saturday.',
  summary: 'Asked to meet on Saturday.',
  ticks: ['wants_to_meet'],
});
const VALID_RU = classifierJson({
  reason: 'Просят оплатить сбор по ссылке.',
  summary: 'Сообщили, что посылка задержана. Просят сбор и код.',
});
// Rejected by the core parser (bad `kind`). The sentinel must never reach the repair prompt.
const SENTINEL = 'zzq-sentinel-previous-answer';
const INVALID = JSON.stringify({ kind: 'MAYBE', note: SENTINEL });

interface Harness {
  readonly deps: Deps;
  readonly ai: ReturnType<typeof createFakeAi>;
  readonly pending: Promise<unknown>[];
}

function harness(): Harness {
  const ai = createFakeAi();
  const pending: Promise<unknown>[] = [];
  // Distinct ids for two checks in one test: the last byte counts up.
  let counter = 0;
  const deps: Deps = {
    db,
    ai,
    // A check never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('check-message.test: a check must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: () => T0,
    random: (n) => {
      counter += 1;
      const bytes = new Uint8Array(n);
      bytes[n - 1] = counter;
      return bytes;
    },
    secrets: null,
    log: makeLog(() => undefined),
    waitUntil: (p) => {
      pending.push(p);
    },
    origin: 'https://answering-machine.example',
  };
  return { deps, ai, pending };
}

function audioOf(length = 2_048): ArrayBuffer {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + 7) % 256;
  return bytes.buffer;
}

function voice(audioMs: number, audio: ArrayBuffer = audioOf()): CheckInput {
  return { kind: 'voice', audio, audioMs };
}

function text(value: string): CheckInput {
  return { kind: 'text', text: value };
}

async function allRows(): Promise<CallRow[]> {
  return (await db.prepare('SELECT * FROM calls').all<CallRow>()).results;
}

async function onlyRow(): Promise<CallRow> {
  const rows = await allRows();
  if (rows.length !== 1) throw new Error(`check-message.test: expected one row, found ${rows.length}`);
  return rows[0] as CallRow;
}

async function run(h: Harness, input: CheckInput): Promise<CallRow> {
  const result = await checkMessage(h.deps, input);
  if (!result.ok) throw new Error(`check-message.test: checkMessage failed with ${result.error.code}`);
  const row = await db.prepare('SELECT * FROM calls WHERE id = ?').bind(result.value.id).first<CallRow>();
  if (row === null) throw new Error('check-message.test: the returned id has no row');
  return row;
}

function briefOf(row: CallRow): Brief {
  if (row.brief_json === null) throw new Error('check-message.test: the row has no brief');
  return JSON.parse(row.brief_json) as Brief;
}

function linesOf(row: CallRow): StoredLine[] {
  return JSON.parse(row.dialogue_json) as StoredLine[];
}

function factsFor(over: Partial<CallFacts> = {}): CallFacts {
  return {
    confirmedNumber: null,
    numberRefused: false,
    callerLang: 'en',
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
    quietHours: false,
    transcript: '',
    source: 'check_message',
    ...over,
  };
}

// The brief the core builds for a raw model answer, without the transcript.
function expectedBrief(raw: string, facts: CallFacts, ownerLang: Lang = 'en'): Brief {
  return { ...buildBrief(parseClassifierOutput(raw, ownerLang), facts, ownerLang), transcript: '' };
}

function withoutTranscript(brief: Brief): Brief {
  return { ...brief, transcript: '' };
}

function checkCalls(h: Harness): Array<{ system: string; user: string }> {
  return h.ai.calls.chat
    .filter((c) => c.kind === 'check')
    .map((c) => ({ system: c.messages[0]?.content ?? '', user: c.messages.at(-1)?.content ?? '' }));
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await db.prepare('DELETE FROM greeting_clip').run();
  await insertDefaults(db, T0 - 86_400_000);
});

// ---------------------------------------------------------------------------
// Text path
// ---------------------------------------------------------------------------

describe('checkMessage, text: the budget gate (US-19.1, US-07.6)', () => {
  it.each([
    ['low', 8_000],
    ['spent', 9_500],
  ])('a %s day gives ai_unavailable with the seconds to UTC midnight, and stores nothing', async (_name, neurons) => {
    const h = harness();
    await addNeurons(db, DAY, neurons);
    const before = (await readBudget(db, DAY)).neurons;

    const result = await checkMessage(h.deps, text(SMS));

    expect(result).toEqual({
      ok: false,
      error: { code: 'ai_unavailable', retryAfterSec: secondsToUtcMidnight(T0) },
    });
    expect(secondsToUtcMidnight(T0)).toBe(43_200);
    expect(await allRows()).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(h.ai.calls.transcribe).toBe(0);
    expect((await readBudget(db, DAY)).neurons).toBe(before);
  });

  it('a day marked out of quota counts as spent', async () => {
    const h = harness();
    await markQuotaHit(db, DAY);

    const result = await checkMessage(h.deps, text(SMS));

    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.error.code).toBe('ai_unavailable');
    expect(await allRows()).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('a day just under the low line still works', async () => {
    const h = harness();
    await addNeurons(db, DAY, 7_999);
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, text(SMS));

    expect(row.status).toBe('done');
    expect(row.kind).toBe('SCAM');
  });
});

describe('checkMessage, text: the model call (US-19.3)', () => {
  it('makes one call with the check prompt and options, and stores the core brief exactly', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, text(SMS));

    const calls = checkCalls(h);
    expect(h.ai.calls.chat).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(h.ai.calls.chat[0]?.options).toEqual(CHECK_MESSAGE_OPTIONS);
    expect(calls[0]?.user).toContain('Source: text.');
    expect(calls[0]?.user).toContain('parcel-fee.example');
    expect(h.ai.calls.transcribe).toBe(0);

    expect(row.kind).toBe('SCAM');
    expect(row.confidence).toBe(0.95);
    const brief = briefOf(row);
    expect(withoutTranscript(brief)).toEqual(expectedBrief(VALID_SCAM, factsFor()));
    expect(Object.keys(brief).sort()).toEqual([...BRIEF_KEYS].sort());
    expect(brief.doNotCallBack).toBe(true);
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phoneTappable).toBe(false);
  });

  it('repairs once after a parse error, with the code and field only and never the old text', async () => {
    const h = harness();
    h.ai.script.chat(INVALID, VALID_SCAM);

    const row = await run(h, text(SMS));

    const calls = checkCalls(h);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.user).not.toContain('code:');
    expect(calls[1]?.user).toContain('code: bad_shape, field: kind');
    expect(calls[1]?.user).not.toContain(SENTINEL);
    expect(calls[1]?.system).not.toContain(SENTINEL);
    expect(row.kind).toBe('SCAM');
    expect(row.status).toBe('done');
  });

  it("falls back to 'failed_twice' after two parse errors: UNCLASSIFIED, the text kept, no call-back, no third call", async () => {
    const h = harness();
    h.ai.script.chat(INVALID, INVALID);

    const row = await run(h, text(SMS));

    expect(checkCalls(h)).toHaveLength(2);
    expect(row.status).toBe('done');
    expect(row.kind).toBe('UNCLASSIFIED');
    expect(row.confidence).toBeNull();
    const brief = briefOf(row);
    expect(withoutTranscript(brief)).toEqual({
      ...buildBrief('failed_twice', factsFor(), 'en'),
      transcript: '',
    });
    expect(brief.reasonKey).toBe('could_not_classify');
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phoneTappable).toBe(false);
    expect(brief.transcript).toContain('parcel-fee.example');
  });

  it('an unavailable model gives UNCLASSIFIED with at most one repair attempt', async () => {
    const h = harness();
    h.ai.script.chat('unavailable', 'unavailable');

    const row = await run(h, text(SMS));

    expect(checkCalls(h).length).toBeLessThanOrEqual(2);
    expect(row.kind).toBe('UNCLASSIFIED');
    expect(row.status).toBe('done');
  });

  it('a quota answer marks the day, makes no repair call, and gives UNCLASSIFIED', async () => {
    const h = harness();
    h.ai.script.chat('quota');

    const row = await run(h, text(SMS));

    expect(checkCalls(h)).toHaveLength(1);
    const budget = await readBudget(db, DAY);
    expect(budget.quotaHit).toBe(true);
    expect(budget.state).toBe('spent');
    expect(row.kind).toBe('UNCLASSIFIED');
    expect(row.status).toBe('done');
  });

  it('adds the Neurons of every call, the repair included', async () => {
    const h = harness();
    h.ai.script.chat(INVALID, VALID_SCAM);

    await run(h, text(SMS));

    const budget = await readBudget(db, DAY);
    expect(budget.neurons).toBeGreaterThan(0);
    expect(budget.neurons).toBeCloseTo(h.ai.neurons, 6);
  });

  it('reads the owner language now and writes the brief in it', async () => {
    const h = harness();
    h.ai.script.chat(VALID_RU);
    const settings = await loadSettings(db);
    if (settings === null) throw new Error('check-message.test: settings were not seeded');
    await saveSettings(db, { ...settings, ownerLang: 'ru' }, T0);

    const row = await run(h, text(SMS));

    const brief = briefOf(row);
    expect(brief.ownerLang).toBe('ru');
    expect(brief.summary).toBe('Сообщили, что посылка задержана. Просят сбор и код.');
    expect(checkCalls(h)[0]?.system).toContain('Russian');
    expect(withoutTranscript(brief)).toEqual(expectedBrief(VALID_RU, factsFor({ callerLang: 'ru' }), 'ru'));
  });

  it('keeps a REAL answer from becoming a call-back: the number is withheld, whatever the model returns', async () => {
    const h = harness();
    h.ai.script.chat(classifierJson({ kind: 'REAL', callback_number: '+992900000001', ticks: ['please_call'] }));

    const row = await run(h, text('Can you call me about Saturday?'));

    expect(row.kind).toBe('REAL');
    const brief = briefOf(row);
    expect(brief.phone).toEqual({ status: 'withheld' });
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phoneTappable).toBe(false);
    expect(row.phone_e164).toBeNull();
    expect(row.phone_status).toBe('withheld');
  });

  it('stores the urgent tick as the urgent column', async () => {
    const h = harness();
    h.ai.script.chat(classifierJson({ ticks: ['urgent'] }));

    const row = await run(h, text(SMS));

    expect(row.urgent).toBe(1);
    expect(briefOf(row).urgent).toBe(true);
  });
});

describe('checkMessage, text: the stored track (US-19.4, US-19.5, US-29)', () => {
  it('stores a finished check_message row with no token, caller, device or number', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);

    const result = await checkMessage(h.deps, text('Can we meet on Saturday?'));

    expect(result.ok).toBe(true);
    const row = await onlyRow();
    expect(result.ok ? result.value.id : null).toBe(row.id);
    expect(row.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(row.source).toBe('check_message');
    expect(row.page).toBe('default');
    expect(row.status).toBe('done');
    expect(row.token_hash).toBeNull();
    expect(row.created_at).toBe(T0);
    expect(row.ended_at).toBe(T0);
    expect(row.device_hash).toBeNull();
    expect(row.caller_id).toBeNull();
    expect(row.notify_after).toBeNull();
    expect(row.phone_status).toBe('withheld');
    expect(row.phone_e164).toBeNull();
    expect(row.phone_hash).toBeNull();
    expect(row.haunted).toBe(0);
    expect(row.read).toBe(0);
    expect(row.kind).toBe('REAL');
    expect(row.brief_json).not.toBeNull();
  });

  it('gives two checks two ids and two rows', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL, VALID_SCAM);

    const first = await checkMessage(h.deps, text('First message'));
    const second = await checkMessage(h.deps, text('Second message'));

    expect(first.ok && second.ok).toBe(true);
    expect(first.ok && second.ok ? first.value.id === second.value.id : true).toBe(false);
    expect(await allRows()).toHaveLength(2);
  });

  it('stores the pasted text as one caller line, and the brief transcript as that line', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, text(SMS));

    const lines = linesOf(row);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({ r: 'c', t: SMS, at: T0, p: 'screen' });
    expect(briefOf(row).transcript).toBe(`CALLER: ${SMS}`);
  });

  it('scrubs runs of 6 or more digits when it writes the line, and keeps short numbers', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, text(SMS_WITH_NUMBERS));

    const stored = linesOf(row)[0];
    const line = stored !== undefined && stored.r === 'c' ? stored.t : '';
    expect(line).toContain('[number]');
    expect(line).toContain('code 4821');
    expect(line).not.toContain('4111');
    expect(line).not.toContain('992');
    expect(line.replace(/[\s\-.]/g, '')).not.toMatch(/\d{6,}/);
    expect(row.dialogue_json).not.toContain('4111');
    expect(briefOf(row).transcript).not.toContain('4111');
    expect(row.brief_json).not.toContain('+992 90 000 0000');
  });

  it('keeps a link as plain text: the stored line is the link as written, and nothing is tappable', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, text(SMS));

    const stored = linesOf(row)[0];
    expect(stored !== undefined && stored.r === 'c' ? stored.t : '').toContain(
      'http://parcel-fee.example/pay',
    );
    const brief = briefOf(row);
    expect(brief.transcript).toContain('http://parcel-fee.example/pay');
    expect(brief.phoneTappable).toBe(false);
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phone).toEqual({ status: 'withheld' });
  });

  it('never changes a caller rule or the settings, whatever the model says', async () => {
    const h = harness();
    h.ai.script.chat(classifierJson({ rule: 'never', default_rule: 'ignore', owner_lang: 'tg' }));
    const settingsBefore = (await db.prepare('SELECT * FROM settings').all()).results;

    await run(h, text(SMS));

    expect((await db.prepare('SELECT * FROM settings').all()).results).toEqual(settingsBefore);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM callers').first()).toEqual({ n: 0 });
  });

  it('does not use waitUntil: the track is done when the call returns', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);

    const row = await run(h, text('Can we meet on Saturday?'));

    expect(row.status).toBe('done');
    expect(h.pending).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Voice path
// ---------------------------------------------------------------------------

describe('checkMessage, voice: duration caps (US-19.2, US-14.2)', () => {
  it('refuses a declared duration above 60 000 ms before Whisper runs, and stores nothing', async () => {
    const h = harness();

    const result = await checkMessage(h.deps, voice(60_001));

    expect(result).toEqual({ ok: false, error: { code: 'audio_too_long' } });
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(await allRows()).toHaveLength(0);
  });

  it('accepts exactly 60 000 ms', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 60_000 });
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, voice(60_000));

    expect(row.status).toBe('done');
    expect(h.ai.calls.transcribe).toBe(1);
  });

  it('refuses a message that Whisper measures above 60 000 ms, and stores nothing', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 61_000 });

    const result = await checkMessage(h.deps, voice(50_000));

    expect(result).toEqual({ ok: false, error: { code: 'audio_too_long' } });
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(await allRows()).toHaveLength(0);
  });
});

describe('checkMessage, voice: the budget gate and Whisper failures (US-19.1, US-07.8)', () => {
  it.each([
    ['low', 8_000],
    ['spent', 9_500],
  ])('a %s day refuses before Whisper, with nothing stored', async (_name, neurons) => {
    const h = harness();
    await addNeurons(db, DAY, neurons);

    const result = await checkMessage(h.deps, voice(10_000));

    expect(result).toEqual({
      ok: false,
      error: { code: 'ai_unavailable', retryAfterSec: secondsToUtcMidnight(T0) },
    });
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(await allRows()).toHaveLength(0);
  });

  it('Whisper unavailable gives ai_unavailable and stores nothing', async () => {
    const h = harness();
    h.ai.script.transcribe('unavailable');

    const result = await checkMessage(h.deps, voice(10_000));

    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.error.code).toBe('ai_unavailable');
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(await allRows()).toHaveLength(0);
  });

  it('Whisper quota marks the day and stores nothing', async () => {
    const h = harness();
    h.ai.script.transcribe('quota');

    const result = await checkMessage(h.deps, voice(10_000));

    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.error.code).toBe('ai_unavailable');
    expect((await readBudget(db, DAY)).quotaHit).toBe(true);
    expect(await allRows()).toHaveLength(0);
  });
});

describe('checkMessage, voice: transcribe, then discard (US-19.2, US-19.7, US-32.1)', () => {
  it('transcribes once, uses the transcript as the one caller line, and tells the model the source is voice', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 12_000 });
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, voice(12_000));

    expect(h.ai.calls.transcribe).toBe(1);
    expect(h.ai.calls.chat).toHaveLength(1);
    expect(checkCalls(h)[0]?.user).toContain('Source: voice.');
    expect(checkCalls(h)[0]?.user).toContain('parcel-fee.example');
    // An English voice message is not flagged as possibly wrong.
    expect(checkCalls(h)[0]?.system).not.toContain('auto-transcribed');
    expect(row.source).toBe('check_message');
    expect(row.status).toBe('done');
    const lines = linesOf(row);
    expect(lines).toEqual([{ r: 'c', t: SMS, at: T0, p: 'screen' }]);
    const brief = briefOf(row);
    expect(brief.transcriptMarker).toBeNull();
    expect(withoutTranscript(brief)).toEqual(expectedBrief(VALID_SCAM, factsFor()));
  });

  it('scrubs a spoken card number from the transcript', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS_WITH_NUMBERS, lang: 'en', durationMs: 9_000 });
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, voice(9_000));

    expect(row.dialogue_json).not.toContain('4111');
    expect(briefOf(row).transcript).not.toContain('4111');
    expect(row.dialogue_json).toContain('[number]');
  });

  it('marks a Tajik transcript: the code adds the marker and the model is told it may be wrong', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: 'Сумма барои посылка пардохт карда шавад', lang: 'tg', durationMs: 8_000 });
    h.ai.script.chat(VALID_SCAM);

    const row = await run(h, voice(8_000));

    expect(checkCalls(h)[0]?.system).toContain('auto-transcribed');
    const brief = briefOf(row);
    expect(brief.callerLang).toBe('tg');
    expect(brief.transcriptMarker).toBe('auto_transcribed_check_wording');
    expect(withoutTranscript(brief)).toEqual(
      expectedBrief(VALID_SCAM, factsFor({ callerLang: 'tg' })),
    );
  });

  it('maps the long Whisper language name for Tajik the same way', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: 'Салом, ин паёми ман аст', lang: 'tajik', durationMs: 5_000 });
    h.ai.script.chat(VALID_REAL);

    const row = await run(h, voice(5_000));

    expect(briefOf(row).callerLang).toBe('tg');
    expect(briefOf(row).transcriptMarker).toBe('auto_transcribed_check_wording');
  });

  it('adds Whisper Neurons from the declared duration, and the model Neurons after it', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 30_000 });
    h.ai.script.chat(VALID_SCAM);

    await run(h, voice(30_000));

    const budget = await readBudget(db, DAY);
    expect(budget.neurons).toBeGreaterThan(0);
    expect(budget.neurons).toBeCloseTo(h.ai.neurons, 6);
  });

  it('stores no audio anywhere: no blob in any row, no clip, no audio text in any column', async () => {
    const h = harness();
    const audio = audioOf(4_096);
    const asBase64 = btoa(String.fromCharCode(...new Uint8Array(audio).slice(0, 96)));
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 12_000 });
    h.ai.script.chat(VALID_SCAM);

    await run(h, voice(12_000, audio));

    for (const row of await allRows()) {
      for (const value of Object.values(row)) {
        expect(value instanceof ArrayBuffer || ArrayBuffer.isView(value) || Array.isArray(value)).toBe(false);
      }
      expect(JSON.stringify(row)).not.toContain(asBase64);
    }
    expect(await db.prepare('SELECT COUNT(*) AS n FROM greeting_clip').first()).toEqual({ n: 0 });
  });
});
