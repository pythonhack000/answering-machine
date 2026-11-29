// @project worker
// W122 (US-19, worker-api design 4.2 and 8.4). Red until W123 adds
// `src/worker/routes/owner-check.ts`.
//
// Pins the shape of `routes/owner-check.ts` (W123). The handler is a thin layer over
// `check/check-message.ts` (W94), which W93 already covers. This file tests what the route adds:
// the session gate, the `check_message` limit, the two body forms, the status mapping and the
// `TrackDetail` it returns.
//
//   export const CHECK_BUCKET: BucketName;                       // 'check_message'
//   export function handleCheck(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Handler level, for the body and the answer. The handler is called with a `ParsedRequest` and
// fake `Deps` (task deviation 7). `ParsedRequest.body` already holds the parsed value: the parsed
// JSON for a text check, the `Uint8Array` for a voice check. The handler tells the two apart by
// the body, so one handler serves both route entries. `X-Audio-Ms` is read from
// `req.request.headers`.
//
//   Text   body `CheckMessageRequest` `{ text }` goes through `validateCheckRequest`: a missing,
//          non-string or empty text, or more than 4 000 characters, is 400 `bad_request`.
//          Nothing is stored and the model is not called. Unknown fields are ignored.
//   Voice  `X-Audio-Ms` goes through `parseAudioMs(headers, 60_000)`: missing, negative or
//          non-integer is 400 `bad_request`, above 60 000 is 413 `audio_too_long`. An empty body
//          is 400. Whisper is not called for any of these.
//   Answer a stored check is 200 with a `TrackDetail` read back from D1 (`getTrack`, `toDetail`,
//          the owner's language from the settings row): `status: 'done'`, `source:
//          'check_message'`, `page: 'default'`, the full `brief` (transcript included) and
//          `lines` holding the pasted or transcribed text as ONE caller line.
//   Errors `ai_unavailable` from the service is 503 `ai_unavailable` with a `Retry-After` header
//          set to its `retryAfterSec`. `audio_too_long` from the service is 413. The error body
//          is the fixed `apiError` body. Nothing is stored for either.
//
// Router level, for the gate. The route table is W128's, so these tests build their own `Route`
// entries from the handler and the exported bucket (as `greeting-clip.ts` does) and run them
// through `createRouter`. They pin the facts the real table must keep: `auth: 'session'`,
// `bucket: CHECK_BUCKET`, a JSON entry and an audio entry.
//
//   - No session, or an unknown or expired one, is 401, and no AI call and no row follow.
//   - The `check_message` limit (10 an hour per IP, `LIMITS`) runs before the body is read and
//     before any AI call: request 11 is 429 with `Retry-After`, and the model and Whisper are
//     not called for it. A request that fails body validation still counts.
//   - The limit is per IP.
//
// All data is invented. The salts are not real secrets. Numbers use the `+992 90 000 0000`
// style.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildBrief, parseClassifierOutput } from '../../src/core';
import type { Brief, CallFacts } from '../../src/core';
import type { ApiError, TrackDetail } from '../../src/shared/api';
import { secondsToUtcMidnight, utcDay } from '../../src/worker/budget';
import type { CallRow } from '../../src/worker/db/rows';
import { insertDefaults, loadSettings, saveSettings } from '../../src/worker/db/settings';
import { addNeurons, markQuotaHit, readBudget } from '../../src/worker/db/usage';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { LIMITS } from '../../src/worker/rate-limit';
import { CHECK_BUCKET, handleCheck } from '../../src/worker/routes/owner-check';
import { createRouter } from '../../src/worker/router';
import type { ParsedRequest, Route } from '../../src/worker/router';
import { createSession } from '../../src/worker/session';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi } from './helpers/fake-ai';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('owner-check.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
// 12:00 UTC, so the next UTC midnight is 43 200 s away.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const DAY = utcDay(T0);

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};

const SMS = 'Your parcel is held. Pay the fee at http://parcel-fee.example/pay and reply with the code 4821.';
const SMS_WITH_CARD = 'Bank notice. Card 4111 1111 1111 1111 is blocked. Call +992 90 000 0000 now.';

const VALID_SCAM = JSON.stringify({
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
});

const HASH_WORDS = ['device_hash', 'phone_hash', 'token_hash', 'deviceHash', 'phoneHash', 'tokenHash'];

interface Harness {
  readonly deps: Deps;
  readonly ai: FakeAi;
}

function harness(): Harness {
  const ai = createFakeAi();
  // Distinct row ids for several checks in one test: the last byte counts up.
  let counter = 0;
  const deps: Deps = {
    db,
    ai,
    // A check never touches assets. A call here is a bug in the route.
    assets: {
      fetch: () => {
        throw new Error('owner-check.test: a check must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: () => T0,
    random: (n) => {
      counter += 1;
      const bytes = new Uint8Array(n);
      bytes[n - 1] = counter % 256;
      bytes[n - 2] = Math.floor(counter / 256);
      return bytes;
    },
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
  };
  return { deps, ai };
}

function audioOf(length = 2_048): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + 7) % 256;
  return bytes;
}

// ---------------------------------------------------------------------------
// Handler-level requests: the router has already parsed the body
// ---------------------------------------------------------------------------

function textReq(body: unknown): ParsedRequest {
  const request = new Request(`${ORIGIN}/api/owner/check`, {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '203.0.113.7' },
  });
  return { request, url: new URL(request.url), params: {}, body };
}

function voiceReq(audioMs: string | null, body: unknown = audioOf()): ParsedRequest {
  const headers: Record<string, string> = { 'CF-Connecting-IP': '203.0.113.7', 'Content-Type': 'audio/webm' };
  if (audioMs !== null) headers['X-Audio-Ms'] = audioMs;
  const request = new Request(`${ORIGIN}/api/owner/check`, { method: 'POST', headers });
  return { request, url: new URL(request.url), params: {}, body };
}

async function errorOf(res: Response): Promise<ApiError['error']> {
  return (await res.json<ApiError>()).error;
}

async function allRows(): Promise<CallRow[]> {
  return (await db.prepare('SELECT * FROM calls').all<CallRow>()).results;
}

async function onlyRow(): Promise<CallRow> {
  const rows = await allRows();
  if (rows.length !== 1) throw new Error(`owner-check.test: expected one row, found ${rows.length}`);
  return rows[0] as CallRow;
}

async function detailOf(res: Response): Promise<TrackDetail> {
  expect(res.status).toBe(200);
  return res.json<TrackDetail>();
}

function briefOfRow(row: CallRow): Brief {
  if (row.brief_json === null) throw new Error('owner-check.test: the row has no brief');
  return JSON.parse(row.brief_json) as Brief;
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

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await db.prepare('DELETE FROM greeting_clip').run();
  await db.prepare('DELETE FROM rate_limit').run();
  await db.prepare('DELETE FROM sessions').run();
  await insertDefaults(db, T0 - 86_400_000);
});

// ---------------------------------------------------------------------------
// Text check
// ---------------------------------------------------------------------------

describe('handleCheck, text: the answer (US-19)', () => {
  it('returns 200 with a done TrackDetail built from the stored row', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);

    const res = await handleCheck(textReq({ text: SMS }), h.deps);

    expect(res.headers.get('Content-Type')).toContain('application/json');
    const detail = await detailOf(res);
    const row = await onlyRow();
    expect(detail.id).toBe(row.id);
    expect(detail.status).toBe('done');
    expect(detail.source).toBe('check_message');
    expect(detail.page).toBe('default');
    expect(detail.createdAt).toBe(T0);
    expect(detail.read).toBe(false);
    expect(detail.held).toBe(false);
    expect(detail.caller).toBeNull();
    expect(detail.live).toBeNull();
    expect(detail.ghostIds).toEqual([]);
    expect(detail.flags).toEqual([]);
  });

  it('carries the full core brief, transcript included', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);

    const detail = await detailOf(await handleCheck(textReq({ text: SMS }), h.deps));

    const stored = briefOfRow(await onlyRow());
    expect(detail.brief).toEqual(stored);
    expect(detail.brief?.kind).toBe('SCAM');
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.phoneTappable).toBe(false);
    expect(detail.brief?.phone).toEqual({ status: 'withheld' });
    expect(detail.brief?.transcript).toContain('parcel-fee.example');
    const expected = buildBrief(parseClassifierOutput(VALID_SCAM, 'en'), factsFor(), 'en');
    expect({ ...detail.brief, transcript: '' }).toEqual({ ...expected, transcript: '' });
  });

  it('returns the pasted text as one caller line, and no machine line', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);

    const detail = await detailOf(await handleCheck(textReq({ text: SMS }), h.deps));

    expect(detail.lines).toEqual([{ role: 'caller', text: SMS, atMs: T0 }]);
  });

  it('keeps a link as plain text and returns no hash column', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);

    const res = await handleCheck(textReq({ text: SMS }), h.deps);
    const text = await res.text();

    expect(text).toContain('parcel-fee.example');
    for (const word of HASH_WORDS) expect(text, word).not.toContain(word);
  });

  it('stores a card number read in the text as [number], and returns it that way', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);

    const res = await handleCheck(textReq({ text: SMS_WITH_CARD }), h.deps);
    const text = await res.text();

    expect(text).not.toContain('4111');
    expect(text).toContain('[number]');
    expect(JSON.stringify(await allRows())).not.toContain('4111');
  });

  it('writes the brief in the owner language of now', async () => {
    const h = harness();
    const settings = await loadSettings(db);
    if (settings === null) throw new Error('owner-check.test: settings were not seeded');
    await saveSettings(db, { ...settings, ownerLang: 'ru' }, T0);
    h.ai.script.whenAsked(
      'check',
      JSON.stringify({
        ...JSON.parse(VALID_SCAM),
        reason: 'Просят оплатить сбор по ссылке.',
        summary: 'Сообщили, что посылка задержана.',
      }),
    );

    const detail = await detailOf(await handleCheck(textReq({ text: SMS }), h.deps));

    expect(detail.brief?.ownerLang).toBe('ru');
    expect(detail.brief?.summary).toBe('Сообщили, что посылка задержана.');
  });

  it('gives an UNCLASSIFIED track with no call-back when the model fails twice, still 200', async () => {
    const h = harness();
    h.ai.script.chat('{"kind":"MAYBE"}', '{"kind":"MAYBE"}');

    const detail = await detailOf(await handleCheck(textReq({ text: SMS }), h.deps));

    expect(detail.status).toBe('done');
    expect(detail.brief?.kind).toBe('UNCLASSIFIED');
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.lines).toHaveLength(1);
  });

  it('ignores a field it does not know', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);

    const res = await handleCheck(textReq({ text: SMS, kind: 'REAL', source: 'call', page: 'page100' }), h.deps);

    const detail = await detailOf(res);
    expect(detail.source).toBe('check_message');
    expect(detail.page).toBe('default');
    expect(detail.brief?.kind).toBe('SCAM');
  });

  it('accepts exactly 4 000 characters', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    const res = await handleCheck(textReq({ text: 'a'.repeat(4_000) }), h.deps);
    expect(res.status).toBe(200);
  });
});

describe('handleCheck, text: body validation (US-02.5, US-19)', () => {
  const BAD_BODIES: ReadonlyArray<[string, unknown]> = [
    ['a missing text', {}],
    ['an empty text', { text: '' }],
    ['a blank text', { text: '   \n\t ' }],
    ['a text that is a number', { text: 5 }],
    ['a text that is null', { text: null }],
    ['a text that is an array', { text: ['a'] }],
    ['a text over 4 000 characters', { text: 'a'.repeat(4_001) }],
    ['null', null],
    ['a string', 'text'],
    ['an array', [{ text: SMS }]],
    ['a number', 7],
  ];

  for (const [label, body] of BAD_BODIES) {
    it(`returns 400 for ${label}, with no model call and no row`, async () => {
      const h = harness();
      const res = await handleCheck(textReq(body), h.deps);
      expect(res.status).toBe(400);
      expect((await errorOf(res)).code).toBe('bad_request');
      expect(h.ai.calls.chat).toHaveLength(0);
      expect(h.ai.calls.transcribe).toBe(0);
      expect(await allRows()).toHaveLength(0);
      expect((await readBudget(db, DAY)).neurons).toBe(0);
    });
  }

  it('returns a fixed error body that does not echo the input', async () => {
    const h = harness();
    const res = await handleCheck(textReq({ text: 7, note: 'zzq-echo-me' }), h.deps);
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('zzq-echo-me');
  });
});

describe('handleCheck, text: the budget gate (US-19.1)', () => {
  it.each([
    ['low', 8_000],
    ['spent', 9_500],
  ])('a %s day gives 503 ai_unavailable with Retry-After, and stores nothing', async (_name, neurons) => {
    const h = harness();
    await addNeurons(db, DAY, neurons);

    const res = await handleCheck(textReq({ text: SMS }), h.deps);

    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe('ai_unavailable');
    expect(res.headers.get('Retry-After')).toBe(String(secondsToUtcMidnight(T0)));
    expect(secondsToUtcMidnight(T0)).toBe(43_200);
    expect(await allRows()).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect((await readBudget(db, DAY)).neurons).toBe(neurons);
  });

  it('a day marked out of quota gives 503', async () => {
    const h = harness();
    await markQuotaHit(db, DAY);
    const res = await handleCheck(textReq({ text: SMS }), h.deps);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).not.toBeNull();
    expect(await allRows()).toHaveLength(0);
  });

  it('a quota answer from the model still stores an UNCLASSIFIED track and returns 200', async () => {
    const h = harness();
    h.ai.script.chat('quota');
    const detail = await detailOf(await handleCheck(textReq({ text: SMS }), h.deps));
    expect(detail.brief?.kind).toBe('UNCLASSIFIED');
    expect((await readBudget(db, DAY)).quotaHit).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Voice check
// ---------------------------------------------------------------------------

describe('handleCheck, voice: the answer (US-19.2, US-19.7)', () => {
  it('transcribes once, classifies the transcript and returns a done TrackDetail', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 9_000 });
    h.ai.script.whenAsked('check', VALID_SCAM);

    const detail = await detailOf(await handleCheck(voiceReq('9000'), h.deps));

    expect(h.ai.calls.transcribe).toBe(1);
    expect(h.ai.calls.chat).toHaveLength(1);
    expect(detail.status).toBe('done');
    expect(detail.source).toBe('check_message');
    expect(detail.page).toBe('default');
    expect(detail.brief?.kind).toBe('SCAM');
    expect(detail.lines).toEqual([{ role: 'caller', text: SMS, atMs: T0 }]);
    expect((await onlyRow()).id).toBe(detail.id);
  });

  it('stores no audio: no clip row, no audio byte counter, no bytes in any column', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 9_000 });
    h.ai.script.whenAsked('check', VALID_SCAM);

    await handleCheck(voiceReq('9000'), h.deps);

    const row = await onlyRow();
    expect(row.audio_bytes).toBe(0);
    const clips = await db.prepare('SELECT COUNT(*) AS n FROM greeting_clip').first<{ n: number }>();
    expect(clips?.n).toBe(0);
    for (const value of Object.values(row)) {
      expect(value instanceof ArrayBuffer || ArrayBuffer.isView(value)).toBe(false);
    }
  });

  it('marks a Tajik transcript with the code-added marker', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: 'Салом, баста дар роҳ аст.', lang: 'tg', durationMs: 6_000 });
    h.ai.script.whenAsked('check', VALID_SCAM);

    const detail = await detailOf(await handleCheck(voiceReq('6000'), h.deps));

    expect(detail.brief?.transcriptMarker).toBe('auto_transcribed_check_wording');
    expect(detail.brief?.callerLang).toBe('tg');
  });

  it('adds the Whisper Neurons from the declared duration', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 30_000 });
    h.ai.script.whenAsked('check', VALID_SCAM);

    await handleCheck(voiceReq('30000'), h.deps);

    expect((await readBudget(db, DAY)).neurons).toBeGreaterThan(0);
  });

  it('accepts exactly 60 000 ms', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 60_000 });
    h.ai.script.whenAsked('check', VALID_SCAM);
    const res = await handleCheck(voiceReq('60000'), h.deps);
    expect(res.status).toBe(200);
  });
});

describe('handleCheck, voice: header and body validation (US-14.2, US-19.2)', () => {
  it('returns 413 audio_too_long above 60 000 ms, before Whisper', async () => {
    const h = harness();
    const res = await handleCheck(voiceReq('60001'), h.deps);
    expect(res.status).toBe(413);
    expect((await errorOf(res)).code).toBe('audio_too_long');
    expect(h.ai.calls.transcribe).toBe(0);
    expect(await allRows()).toHaveLength(0);
  });

  it.each([['missing', null], ['negative', '-5'], ['a decimal', '12.5'], ['text', 'abc'], ['empty', ''], ['hex', '0x10'], ['an exponent', '1e3']])(
    'returns 400 when X-Audio-Ms is %s, with no Whisper call',
    async (_label, value) => {
      const h = harness();
      const res = await handleCheck(voiceReq(value), h.deps);
      expect(res.status).toBe(400);
      expect((await errorOf(res)).code).toBe('bad_request');
      expect(h.ai.calls.transcribe).toBe(0);
      expect(h.ai.calls.chat).toHaveLength(0);
      expect(await allRows()).toHaveLength(0);
    },
  );

  it('returns 400 for an empty audio body', async () => {
    const h = harness();
    const res = await handleCheck(voiceReq('5000', new Uint8Array(0)), h.deps);
    expect(res.status).toBe(400);
    expect(h.ai.calls.transcribe).toBe(0);
  });

  it('returns 413 audio_too_long when Whisper reports more than 60 000 ms, and stores nothing', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 75_000 });
    const res = await handleCheck(voiceReq('10000'), h.deps);
    expect(res.status).toBe(413);
    expect((await errorOf(res)).code).toBe('audio_too_long');
    expect(await allRows()).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('returns 503 with Retry-After when Whisper is unavailable, and stores nothing', async () => {
    const h = harness();
    h.ai.script.transcribe('unavailable');
    const res = await handleCheck(voiceReq('5000'), h.deps);
    expect(res.status).toBe(503);
    expect((await errorOf(res)).code).toBe('ai_unavailable');
    expect(res.headers.get('Retry-After')).not.toBeNull();
    expect(await allRows()).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('returns 503 and marks the day when Whisper is out of quota', async () => {
    const h = harness();
    h.ai.script.transcribe('quota');
    const res = await handleCheck(voiceReq('5000'), h.deps);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe(String(secondsToUtcMidnight(T0)));
    expect((await readBudget(db, DAY)).quotaHit).toBe(true);
    expect(await allRows()).toHaveLength(0);
  });

  it('refuses a voice check on a low day before Whisper', async () => {
    const h = harness();
    await addNeurons(db, DAY, 8_000);
    const res = await handleCheck(voiceReq('5000'), h.deps);
    expect(res.status).toBe(503);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(await allRows()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Router level: session and limit (US-21, US-06.5)
// ---------------------------------------------------------------------------

// The route table is W128's. These entries pin what it must keep for this handler.
const ROUTES: readonly Route[] = [
  { method: 'POST', pattern: '/api/owner/check', auth: 'session', body: 'json', maxBytes: 16_384, bucket: CHECK_BUCKET, handler: handleCheck },
  { method: 'POST', pattern: '/api/owner/check-voice', auth: 'session', body: 'audio', maxBytes: 1_048_576, bucket: CHECK_BUCKET, handler: handleCheck },
];

const route = createRouter(ROUTES);

interface Sent {
  readonly cookie?: string | null;
  readonly ip?: string;
  readonly audioMs?: string;
}

function jsonRequest(body: unknown, sent: Sent = {}): Request {
  const bytes = new TextEncoder().encode(typeof body === 'string' ? body : JSON.stringify(body));
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'Content-Length': String(bytes.byteLength),
    'CF-Connecting-IP': sent.ip ?? '203.0.113.7',
  };
  if (sent.cookie !== null && sent.cookie !== undefined) headers['Cookie'] = sent.cookie;
  return new Request(`${ORIGIN}/api/owner/check`, { method: 'POST', headers, body: bytes });
}

function voiceRequest(bytes: Uint8Array, sent: Sent = {}): Request {
  const headers: Record<string, string> = {
    'Content-Type': 'audio/webm;codecs=opus',
    'Content-Length': String(bytes.byteLength),
    'CF-Connecting-IP': sent.ip ?? '203.0.113.7',
    'X-Audio-Ms': sent.audioMs ?? '8000',
  };
  if (sent.cookie !== null && sent.cookie !== undefined) headers['Cookie'] = sent.cookie;
  return new Request(`${ORIGIN}/api/owner/check-voice`, { method: 'POST', headers, body: bytes as BodyInit });
}

async function signIn(): Promise<string> {
  const setCookie = await createSession(db, T0);
  return setCookie.split(';')[0] ?? '';
}

describe('the check route: session required (US-21)', () => {
  it('gives 401 without a session cookie, and runs no AI call and writes no row', async () => {
    const h = harness();
    const res = await route(jsonRequest({ text: SMS }), h.deps);
    expect(res.status).toBe(401);
    expect((await errorOf(res)).code).toBe('unauthorized');
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(await allRows()).toHaveLength(0);
    expect((await readBudget(db, DAY)).neurons).toBe(0);
  });

  it('gives 401 for a voice check without a session, with no Whisper call', async () => {
    const h = harness();
    const res = await route(voiceRequest(audioOf()), h.deps);
    expect(res.status).toBe(401);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(await allRows()).toHaveLength(0);
  });

  it('gives 401 for a made-up or malformed session cookie', async () => {
    const h = harness();
    const made = `__Host-session=${'A'.repeat(43)}`;
    for (const cookie of [made, '__Host-session=short', 'session=abc', '']) {
      const res = await route(jsonRequest({ text: SMS }, { cookie }), h.deps);
      expect(res.status, cookie).toBe(401);
    }
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('gives 401 for an expired session', async () => {
    const h = harness();
    const cookie = await signIn();
    await db.prepare('UPDATE sessions SET expires_at = ?').bind(T0 - 1).run();
    const res = await route(jsonRequest({ text: SMS }, { cookie }), h.deps);
    expect(res.status).toBe(401);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('serves a text check for a signed-in owner', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    const cookie = await signIn();

    const res = await route(jsonRequest({ text: SMS }, { cookie }), h.deps);

    const detail = await detailOf(res);
    expect(detail.source).toBe('check_message');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
  });

  it('serves a voice check for a signed-in owner', async () => {
    const h = harness();
    h.ai.script.transcribe({ text: SMS, lang: 'en', durationMs: 8_000 });
    h.ai.script.whenAsked('check', VALID_SCAM);
    const cookie = await signIn();

    const res = await route(voiceRequest(audioOf(), { cookie }), h.deps);

    const detail = await detailOf(res);
    expect(detail.lines).toEqual([{ role: 'caller', text: SMS, atMs: T0 }]);
  });
});

describe('the check route: the check_message limit (US-06.3, US-06.5)', () => {
  it('uses the check_message bucket, 10 an hour', () => {
    expect(CHECK_BUCKET).toBe('check_message');
    expect(LIMITS.check_message).toEqual({ limit: 10, windowMs: 3_600_000 });
  });

  it('lets 10 checks through and answers the 11th with 429, Retry-After and no AI call', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    const cookie = await signIn();

    for (let i = 0; i < LIMITS.check_message.limit; i += 1) {
      const res = await route(jsonRequest({ text: `${SMS} ${i}` }, { cookie }), h.deps);
      expect(res.status, `request ${i + 1}`).toBe(200);
    }
    expect(h.ai.calls.chat).toHaveLength(10);
    const neuronsBefore = (await readBudget(db, DAY)).neurons;

    const res = await route(jsonRequest({ text: SMS }, { cookie }), h.deps);

    expect(res.status).toBe(429);
    expect((await errorOf(res)).code).toBe('rate_limited');
    // T0 is on the hour, so the whole 1 h window is left.
    expect(res.headers.get('Retry-After')).toBe('3600');
    expect(h.ai.calls.chat).toHaveLength(10);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(await allRows()).toHaveLength(10);
    expect((await readBudget(db, DAY)).neurons).toBe(neuronsBefore);
  });

  it('counts a request that fails body validation', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    const cookie = await signIn();

    for (let i = 0; i < LIMITS.check_message.limit; i += 1) {
      const res = await route(jsonRequest({ text: '' }, { cookie }), h.deps);
      expect(res.status, `request ${i + 1}`).toBe(400);
    }
    const res = await route(jsonRequest({ text: SMS }, { cookie }), h.deps);

    expect(res.status).toBe(429);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(await allRows()).toHaveLength(0);
  });

  it('shares one count between text and voice checks', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    h.ai.script.transcribe(
      ...Array.from({ length: 5 }, () => ({ text: SMS, lang: 'en', durationMs: 5_000 })),
    );
    const cookie = await signIn();

    for (let i = 0; i < 5; i += 1) {
      expect((await route(jsonRequest({ text: SMS }, { cookie }), h.deps)).status).toBe(200);
      expect((await route(voiceRequest(audioOf(), { cookie, audioMs: '5000' }), h.deps)).status).toBe(200);
    }
    const res = await route(voiceRequest(audioOf(), { cookie }), h.deps);

    expect(res.status).toBe(429);
    expect(h.ai.calls.transcribe).toBe(5);
  });

  it('limits the audio route before Whisper', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    h.ai.script.transcribe(...Array.from({ length: 10 }, () => ({ text: SMS, lang: 'en', durationMs: 5_000 })));
    const cookie = await signIn();

    for (let i = 0; i < 10; i += 1) {
      expect((await route(voiceRequest(audioOf(), { cookie, audioMs: '5000' }), h.deps)).status).toBe(200);
    }
    const res = await route(voiceRequest(audioOf(), { cookie, audioMs: '5000' }), h.deps);

    expect(res.status).toBe(429);
    expect(h.ai.calls.transcribe).toBe(10);
  });

  it('counts per IP: another visitor is not limited', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    const cookie = await signIn();

    for (let i = 0; i < LIMITS.check_message.limit; i += 1) {
      await route(jsonRequest({ text: SMS }, { cookie, ip: '203.0.113.7' }), h.deps);
    }
    expect((await route(jsonRequest({ text: SMS }, { cookie, ip: '203.0.113.7' }), h.deps)).status).toBe(429);

    const other = await route(jsonRequest({ text: SMS }, { cookie, ip: '203.0.113.8' }), h.deps);
    expect(other.status).toBe(200);
  });

  it('starts a new window an hour later', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    const cookie = await signIn();
    for (let i = 0; i < LIMITS.check_message.limit; i += 1) {
      await route(jsonRequest({ text: SMS }, { cookie }), h.deps);
    }
    expect((await route(jsonRequest({ text: SMS }, { cookie }), h.deps)).status).toBe(429);

    const later = { ...h.deps, now: () => T0 + 3_600_000 };
    // The session is still valid 1 h on (it lasts 12 h).
    expect((await route(jsonRequest({ text: SMS }, { cookie }), later)).status).toBe(200);
  });

  it('does not store the IP in the rate-limit table', async () => {
    const h = harness();
    h.ai.script.whenAsked('check', VALID_SCAM);
    const cookie = await signIn();
    await route(jsonRequest({ text: SMS }, { cookie, ip: '203.0.113.99' }), h.deps);
    const rows = (await db.prepare('SELECT bucket FROM rate_limit').all<{ bucket: string }>()).results;
    expect(rows.map((r) => r.bucket)).toEqual(['check_message']);
    const dump = JSON.stringify(await db.prepare('SELECT * FROM rate_limit').all());
    expect(dump).not.toContain('203.0.113.99');
  });
});

describe('the check route: body gates before the handler (US-02)', () => {
  it('gives 415 for a text check sent as audio, and 413 for an oversized JSON body', async () => {
    const h = harness();
    const cookie = await signIn();

    const wrongType = await route(
      new Request(`${ORIGIN}/api/owner/check`, {
        method: 'POST',
        headers: {
          'Content-Type': 'audio/webm',
          'Content-Length': '3',
          Cookie: cookie,
          'CF-Connecting-IP': '203.0.113.7',
        },
        body: new Uint8Array([1, 2, 3]) as BodyInit,
      }),
      h.deps,
    );
    expect(wrongType.status).toBe(415);

    const big = await route(jsonRequest({ text: 'a'.repeat(20_000) }, { cookie }), h.deps);
    expect(big.status).toBe(413);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(await allRows()).toHaveLength(0);
  });

  it('gives 400 for a body that is not JSON, with no AI call', async () => {
    const h = harness();
    const cookie = await signIn();
    const res = await route(jsonRequest('{"text": ', { cookie }), h.deps);
    expect(res.status).toBe(400);
    expect(h.ai.calls.chat).toHaveLength(0);
  });
});
