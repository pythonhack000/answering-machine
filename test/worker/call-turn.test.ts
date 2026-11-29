// @project worker
// W102 (US-11, US-14, US-16.4, US-16.7, US-07.4 to 07.9, worker-api design 4.1, 6.2, 6.3, 6.5).
// Red until W103 adds `src/worker/routes/call-turn.ts`.
//
// Pins the shape of `routes/call-turn.ts` (W103). The handler is called with a `ParsedRequest`
// and fake `Deps` (task deviation 7). The router has already applied the `call_turn` rate limit,
// the `Content-Type` gate and the byte cap, and has read the body, so this file does not test
// those. It does test everything the handler decides.
//
//   export const MAX_UPLOAD_BYTES = 1_048_576;   // router cap for one upload (US-14.1)
//   export const MAX_CALL_BYTES = 2_097_152;     // server-side total per call, outside Haunt (US-14.3)
//   export function handleCallTurn(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// `req.body` is the audio, a `Uint8Array` (the router read it). The handler reads the headers from
// `req.request.headers` and never reads `req.request.body`. Headers: `X-Call-Token`, `X-Call-Seq`,
// `X-Audio-Ms`.
//
// Order of work:
//   1. `validateTurnHeaders`. A bad token, `X-Call-Seq` or `X-Audio-Ms` gives 400 `bad_request`.
//      An `X-Audio-Ms` above 60 000 gives 413 `audio_too_long`. No D1 write and no AI call.
//   2. `withCall(deps, token, seq, ...)`. An unknown or finished token gives 401 `unauthorized`,
//      a wrong `seq` gives 409 `stale`, a held lock gives 409 `busy`. No AI call on any of these.
//   3. Limits that need the stored state, checked after the load. Each refusal is 413
//      `audio_too_long`, makes no AI call, releases the lock and leaves the row exactly as it was
//      (same `version`), so the caller can send the same `seq` again:
//        - In Haunt a single upload may be at most 20 000 ms (US-14.6).
//        - In `ask_number` and `readback` a single upload may be at most 15 000 ms (US-14.5).
//        - Outside Haunt, `audio_bytes + body.byteLength > MAX_CALL_BYTES` is refused (US-14.3).
//          A total exactly at the cap is accepted.
//   4. The budget, read once. `spent` skips Whisper: the core gets `budget_spent`, which speaks
//      `out_of_tape` and ends the call. In Haunt the Worker ends the call with `owner_stop` and the
//      real cause `budget_spent` in `end_reason` (US-07.9, D11). `low` does not skip: a call in
//      progress goes on (US-07.6).
//   5. A pending owner command (`pending_cmd`) is fed first (`owner_haunt` or `owner_stop`), then
//      the caller's event. The command is cleared in the save, whether or not the core used it.
//   6. Whisper through `deps.ai.transcribe`, on exactly the uploaded bytes (not the whole
//      underlying buffer). `unavailable` is retried once. After a second failure the event is
//      `silence` and the log gets `whisper_failed`. `quota` marks the day (`markQuotaHit`) and
//      feeds `budget_spent`. The transcript goes through `stripControl` and `bound` to
//      `DEFAULT_LIMITS.maxTranscriptChars` (1 000). An empty result is `silence`. Otherwise the
//      event is `caller_turn` with `detectedLang = mapWhisperLang(lang)` and
//      `audioMs = max(X-Audio-Ms, whisper durationMs ?? 0)`.
//   7. The Whisper estimate (`whisperNeurons(audioMs)`) is added to `usage_daily` after the call.
//   8. `drive`, `finishCall` and the save through `withCall`, then `settleCall`, which deletes an
//      empty call or hands classification to `deps.waitUntil`.
//
// Response (200 `CallResponse`): `seq` is the new stored `version`, `serverNowMs` is `deps.now()`,
// `ended` and `endKind` come from the finish, `retryAfterSec` is `secondsToUtcMidnight(now)` for
// a `budget_spent` end and null otherwise, `actions` are the core's client-visible effects in
// order. The body never holds a verdict, flag, rule or counter (US-13.3).
//
// Audio is never stored. `audio_bytes` is a counter. In Haunt it is not counted (US-14.6).
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CallState } from '../../src/core';
import type { CallResponse } from '../../src/shared/api';
import type { AiAdapter } from '../../src/worker/ai';
import { secondsToUtcMidnight, utcDay } from '../../src/worker/budget';
import { sha256 } from '../../src/worker/crypto';
import { insertCall } from '../../src/worker/db/calls';
import { parseDialogue, parseState } from '../../src/worker/db/rows';
import type { CallMeta, CallRow, CtxSnapshot, StoredLine } from '../../src/worker/db/rows';
import { insertDefaults } from '../../src/worker/db/settings';
import { addNeurons, markQuotaHit, readBudget } from '../../src/worker/db/usage';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { whisperNeurons } from '../../src/worker/neurons';
import { MAX_CALL_BYTES, MAX_UPLOAD_BYTES, handleCallTurn } from '../../src/worker/routes/call-turn';
import type { ParsedRequest } from '../../src/worker/router';
import { stateAt } from '../core/helpers/machine-fixtures';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('call-turn.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const DAY = utcDay(T0);

// Invented token and id. Not real credentials. The token passes the 16 to 64 character check.
const TOKEN = 'invented-call-token-turn-0001';
const OTHER_TOKEN = 'invented-call-token-turn-9999';
const ID = 'call-turn-aaaaaaaaaa1';

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).fill(1),
  deviceSalt: new Uint8Array(32).fill(2),
  phoneSalt: new Uint8Array(32).fill(3),
  setupToken: '',
};

const SNAPSHOT: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: { defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null } },
};
const META: CallMeta = { haveName: false, haveReason: false, lastHauntMove: null };

const GREETING: StoredLine = {
  r: 'm',
  say: { kind: 'template', key: 'greeting', lang: 'en' },
  at: T0 - 30_000,
  p: 'screen',
};
const SPOKEN: readonly StoredLine[] = [
  GREETING,
  { r: 'c', t: 'Hello, this is Aziz about the bicycle.', at: T0 - 25_000, p: 'screen' },
  {
    r: 'm',
    say: { kind: 'generated', text: 'What would you like to know?', lang: 'en' },
    at: T0 - 20_000,
    p: 'screen',
  },
];

const HELLO = 'Hello, this is Aziz. I saw the blue bicycle listing.';
const QUESTION = 'Which bicycle do you mean?';
const VALID_SCREENING = JSON.stringify({
  text: QUESTION,
  done: false,
  have_name: true,
  have_reason: true,
  intent: 'ask',
  claims_real: false,
  assessment: null,
});
// The model's private guess, below the Haunt line. It must never reach the caller (US-13.3).
const SCAM_GUESS_SCREENING = JSON.stringify({
  text: 'Which company is this?',
  done: false,
  have_name: false,
  have_reason: true,
  intent: 'ask',
  claims_real: false,
  assessment: { kind: 'SCAM', confidence: 0.5 },
});
const VALID_HAUNT = JSON.stringify({
  text: 'Your cart is blocked? I do not have a cart.',
  move: 'mishear',
  claims_real: false,
  distress: false,
});

const KEYS = ['actions', 'endKind', 'ended', 'retryAfterSec', 'seq', 'serverNowMs'];

// States the tests start from.
const LISTENING: CallState = stateAt('listening');
const ASKING_ONE: CallState = stateAt('asking', { questionsAsked: 1, callerTurns: 1 });
const HAUNT: CallState = stateAt(
  'haunt',
  { questionsAsked: 2, callerTurns: 2 },
  { startedAtMs: T0 - 60_000, phase: 'listening' },
);

interface Harness {
  readonly deps: Deps;
  readonly ai: FakeAi;
  readonly pending: Promise<unknown>[];
  readonly logs: string[];
  readonly seenAudio: Uint8Array[];
}

// A counter-based `random`, so seeds and ids differ from one call to the next.
function makeRandom(): (n: number) => Uint8Array {
  let calls = 0;
  return (n) => {
    calls += 1;
    return new Uint8Array(n).map((_, i) => (calls * 37 + i * 11 + 1) % 256);
  };
}

function harness(overrides: Partial<Deps> = {}): Harness {
  const ai = createFakeAi();
  // Finishing a call classifies it in the background. An unavailable classifier gives an
  // UNCLASSIFIED brief, so no test needs a model script for that part.
  ai.script.whenAsked('classifier', 'unavailable');
  const seenAudio: Uint8Array[] = [];
  const spied: AiAdapter = {
    chat: (messages, options) => ai.chat(messages, options),
    transcribe: (audio) => {
      seenAudio.push(new Uint8Array(audio.slice(0)));
      return ai.transcribe(audio);
    },
  };
  const pending: Promise<unknown>[] = [];
  const logs: string[] = [];
  const clock = createFakeClock(T0);
  const deps: Deps = {
    db,
    ai: spied,
    // A turn never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('call-turn.test: a turn must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: makeRandom(),
    secrets: SECRETS,
    log: makeLog((line) => {
      logs.push(line);
    }),
    waitUntil: (p) => {
      pending.push(p);
    },
    origin: ORIGIN,
    ...overrides,
  };
  return { deps, ai, pending, logs, seenAudio };
}

function audioOf(n: number): Uint8Array {
  return new Uint8Array(n).map((_, i) => (i * 31 + 7) % 251);
}

interface TurnOpts {
  readonly token?: string | null;
  readonly seq?: number | string | null;
  readonly audioMs?: number | string | null;
  readonly audio?: Uint8Array;
}

function parsed(opts: TurnOpts): ParsedRequest {
  const url = new URL(`${ORIGIN}/api/call/turn`);
  const headers = new Headers({ 'Content-Type': 'audio/webm;codecs=opus' });
  const token = opts.token === undefined ? TOKEN : opts.token;
  const seq = opts.seq === undefined ? 1 : opts.seq;
  const audioMs = opts.audioMs === undefined ? 12_000 : opts.audioMs;
  if (token !== null) headers.set('X-Call-Token', token);
  if (seq !== null) headers.set('X-Call-Seq', String(seq));
  if (audioMs !== null) headers.set('X-Audio-Ms', String(audioMs));
  return {
    request: new Request(url, { method: 'POST', headers }),
    url,
    params: {},
    body: opts.audio ?? audioOf(2_000),
  };
}

async function turn(h: Harness, opts: TurnOpts = {}): Promise<Response> {
  return handleCallTurn(parsed(opts), h.deps);
}

async function turnOk(h: Harness, opts: TurnOpts = {}): Promise<CallResponse> {
  const res = await turn(h, opts);
  expect(res.status).toBe(200);
  return res.json<CallResponse>();
}

async function errorCode(res: Response): Promise<string> {
  const body = await res.json<{ error: { code: string } }>();
  return body.error.code;
}

async function settle(h: Harness): Promise<void> {
  await Promise.all(h.pending);
}

interface BeginOpts {
  readonly lines?: readonly StoredLine[];
  readonly audioBytes?: number;
  readonly pendingCmd?: 'haunt' | 'stop';
}

async function begin(state: CallState, opts: BeginOpts = {}): Promise<void> {
  await insertCall(
    db,
    {
      id: ID,
      tokenHash: await sha256(TOKEN),
      page: 'default',
      callerLang: state.data.lang,
      stateJson: JSON.stringify(state),
      ctxJson: JSON.stringify(SNAPSHOT),
      metaJson: JSON.stringify(META),
      dialogueJson: JSON.stringify(opts.lines ?? [GREETING]),
      deviceHash: null,
    },
    T0 - 60_000,
  );
  if (opts.audioBytes !== undefined || opts.pendingCmd !== undefined) {
    await db
      .prepare('UPDATE calls SET audio_bytes = ?, pending_cmd = ? WHERE id = ?')
      .bind(opts.audioBytes ?? 0, opts.pendingCmd ?? null, ID)
      .run();
  }
}

async function loadRow(): Promise<CallRow> {
  const row = await db.prepare('SELECT * FROM calls WHERE id = ?').bind(ID).first<CallRow>();
  if (row === null) throw new Error('call-turn.test: no call row');
  return row;
}

async function rowCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return r?.n ?? 0;
}

function stateOf(row: CallRow): CallState {
  const result = parseState(row.state_json);
  if (!result.ok) throw new Error('call-turn.test: the stored state is not valid');
  return result.value;
}

function linesOf(row: CallRow): readonly StoredLine[] {
  const result = parseDialogue(row.dialogue_json);
  if (!result.ok) throw new Error('call-turn.test: the stored dialogue is not valid');
  return result.value;
}

function chatKinds(h: Harness): Array<string | null> {
  return h.ai.calls.chat.map((c) => c.kind).filter((k) => k !== 'classifier');
}

// A readable key per client action.
function keysOf(res: CallResponse): string[] {
  return res.actions.map((a): string => {
    if (a.tag !== 'speak') return a.tag;
    switch (a.say.kind) {
      case 'template':
        return `speak:${a.say.key}`;
      case 'stall':
        return 'speak:stall';
      case 'generated':
        return 'speak:generated';
      case 'personal':
        return 'speak:personal';
    }
  });
}

function withoutTemplateKeys(text: string): string {
  return text.replace(/"key":"[a-z_0-9]+"/g, '"key":""');
}

// Nothing was changed by a refused request.
async function expectUntouched(version = 1): Promise<void> {
  const row = await loadRow();
  expect(row.version).toBe(version);
  expect(row.busy_until).toBe(0);
}

function expectNoAi(h: Harness): void {
  expect(h.ai.calls.transcribe).toBe(0);
  expect(h.ai.calls.chat).toHaveLength(0);
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, T0 - 86_400_000);
});

describe('constants (US-14.1, US-14.3)', () => {
  it('has the upload and per-call byte caps of the design', () => {
    expect(MAX_UPLOAD_BYTES).toBe(1_048_576);
    expect(MAX_CALL_BYTES).toBe(2_097_152);
  });
});

describe('happy turn (US-11.5 to 11.8, 11.11, design 4.1)', () => {
  it('transcribes, asks the model and returns the next question with seq + 1', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe({ text: HELLO, lang: 'en' });
    h.ai.script.chat(VALID_SCREENING);

    const res = await turnOk(h);
    expect(Object.keys(res).sort()).toEqual(KEYS);
    expect(res.seq).toBe(2);
    expect(res.serverNowMs).toBe(T0);
    expect(res.ended).toBe(false);
    expect(res.endKind).toBeNull();
    expect(res.retryAfterSec).toBeNull();
    expect(res.actions).toEqual([
      { tag: 'speak', say: { kind: 'generated', text: QUESTION, lang: 'en' }, style: 'normal' },
    ]);
    expect(h.ai.calls.transcribe).toBe(1);
    expect(chatKinds(h)).toEqual(['screening']);
  });

  it('sends the response as JSON', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const res = await turn(h);
    expect(res.headers.get('Content-Type')?.toLowerCase()).toContain('application/json');
  });

  it('stores the new state, the two lines and the counters, and frees the lock', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    await turnOk(h, { audioMs: 12_000, audio: audioOf(3_000) });

    const row = await loadRow();
    expect(row.version).toBe(2);
    expect(row.busy_until).toBe(0);
    expect(row.status).toBe('live');
    expect(row.last_activity_at).toBe(T0);
    expect(row.model_calls).toBe(1);
    expect(row.haunt_model_calls).toBe(0);
    expect(row.audio_bytes).toBe(3_000);
    expect(row.pending_cmd).toBeNull();

    const state = stateOf(row);
    expect(state.tag).toBe('asking');
    expect(state.data.questionsAsked).toBe(1);
    expect(state.data.callerTurns).toBe(1);
    expect(state.data.audioMs).toBe(12_000);

    const lines = linesOf(row);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual(GREETING);
    expect(lines[1]).toEqual({ r: 'c', t: HELLO, at: T0, p: 'screen' });
    expect(lines[2]).toEqual({
      r: 'm',
      say: { kind: 'generated', text: QUESTION, lang: 'en' },
      at: T0,
      p: 'screen',
    });
  });

  it('keeps the token alive, so the next turn works with the new seq', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO, 'It is about the price.');
    h.ai.script.chat(VALID_SCREENING, SCAM_GUESS_SCREENING);

    const first = await turnOk(h, { seq: 1 });
    const second = await turnOk(h, { seq: first.seq });
    expect(first.seq).toBe(2);
    expect(second.seq).toBe(3);
    expect(stateOf(await loadRow()).data.questionsAsked).toBe(2);
  });

  it('refuses a replay of the same seq with 409 stale and no AI call', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    await turnOk(h, { seq: 1 });
    const transcribeBefore = h.ai.calls.transcribe;
    const chatBefore = h.ai.calls.chat.length;

    const again = await turn(h, { seq: 1 });
    expect(again.status).toBe(409);
    expect(await errorCode(again)).toBe('stale');
    expect(h.ai.calls.transcribe).toBe(transcribeBefore);
    expect(h.ai.calls.chat).toHaveLength(chatBefore);
    expect((await loadRow()).version).toBe(2);
  });

  it('adds at least the Whisper estimate for the declared duration to the day', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    await turnOk(h, { audioMs: 12_000 });

    const budget = await readBudget(db, DAY);
    expect(budget.neurons).toBeGreaterThanOrEqual(whisperNeurons(12_000));
    // The model call cost something too.
    expect(budget.neurons).toBeGreaterThan(whisperNeurons(12_000));
  });

  it('gives the core the larger of the declared and the reported duration', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe({ text: HELLO, lang: 'en', durationMs: 20_000 });
    h.ai.script.chat(VALID_SCREENING);
    await turnOk(h, { audioMs: 12_000 });
    expect(stateOf(await loadRow()).data.audioMs).toBe(20_000);

    await db.prepare('DELETE FROM calls').run();
    await begin(LISTENING);
    const h2 = harness();
    h2.ai.script.transcribe({ text: HELLO, lang: 'en', durationMs: 4_000 });
    h2.ai.script.chat(VALID_SCREENING);
    await turnOk(h2, { audioMs: 12_000 });
    expect(stateOf(await loadRow()).data.audioMs).toBe(12_000);
  });

  it('turns the Whisper language code into the call language', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe({ text: 'Здравствуйте, я звоню по объявлению.', lang: 'russian' });
    h.ai.script.chat(VALID_SCREENING);
    const res = await turnOk(h);
    expect(stateOf(await loadRow()).data.lang).toBe('ru');
    const speak = res.actions[0];
    expect(speak?.tag === 'speak' ? speak.say.lang : null).toBe('ru');
  });

  it('never sends the model assessment, a verdict or a flag to the caller', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(SCAM_GUESS_SCREENING);
    const res = await turn(h);
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(/SCAM|SALES|REAL|UNCLASSIFIED|haunt|flag|snooze|blocked|assessment/);
  });

  it('falls back to the fixed question after two invalid model answers', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat('not json at all', 'still not json');
    const res = await turnOk(h);
    expect(keysOf(res)).toEqual(['speak:ask_who']);
    expect(chatKinds(h)).toEqual(['screening', 'screening']);
  });

  it('lets the core move to the number question at the 60 s mark, with no model call', async () => {
    await begin(stateAt('asking', { questionsAsked: 2, callerTurns: 2, audioMs: 30_000 }), {
      lines: SPOKEN,
    });
    const h = harness();
    h.ai.script.transcribe('It is about the price.');
    const res = await turnOk(h, { audioMs: 30_000 });
    expect(keysOf(res)).toEqual(['speak:ask_number', 'listen', 'show_keypad']);
    expect(chatKinds(h)).toEqual([]);
    expect(stateOf(await loadRow()).tag).toBe('ask_number');
  });
});

describe('request checks before any AI call (US-11.1, 11.2, US-14.2, US-02.5)', () => {
  it('answers 409 stale for a wrong seq, and changes nothing', async () => {
    await begin(LISTENING);
    const h = harness();
    const res = await turn(h, { seq: 5 });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('stale');
    expectNoAi(h);
    await expectUntouched();
  });

  it('answers 401 unauthorized for a token that matches no call', async () => {
    await begin(LISTENING);
    const h = harness();
    const res = await turn(h, { token: OTHER_TOKEN });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('unauthorized');
    expectNoAi(h);
    await expectUntouched();
  });

  it('answers 401 for a finished call, the same as for an unknown token', async () => {
    await begin(LISTENING);
    await db
      .prepare("UPDATE calls SET status = 'done', token_hash = NULL WHERE id = ?")
      .bind(ID)
      .run();
    const h = harness();
    const res = await turn(h);
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('unauthorized');
    expectNoAi(h);
  });

  it('answers 409 busy while another request holds the lock', async () => {
    await begin(LISTENING);
    await db.prepare('UPDATE calls SET busy_until = ? WHERE id = ?').bind(T0 + 10_000, ID).run();
    const h = harness();
    const res = await turn(h);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('busy');
    expectNoAi(h);
    const row = await loadRow();
    expect(row.version).toBe(1);
    expect(row.busy_until).toBe(T0 + 10_000);
  });

  it.each([
    ['no token', { token: null }],
    ['a short token', { token: 'short' }],
    ['a token with bad characters', { token: 'invented token with spaces 01' }],
    ['no seq', { seq: null }],
    ['a text seq', { seq: 'abc' }],
    ['a negative seq', { seq: '-1' }],
    ['a decimal seq', { seq: '1.5' }],
    ['no X-Audio-Ms', { audioMs: null }],
    ['a negative X-Audio-Ms', { audioMs: '-5' }],
    ['a decimal X-Audio-Ms', { audioMs: '12.5' }],
    ['a text X-Audio-Ms', { audioMs: 'abc' }],
    ['an empty X-Audio-Ms', { audioMs: '' }],
  ] as const)('answers 400 bad_request for %s', async (_name, opts) => {
    await begin(LISTENING);
    const h = harness();
    const res = await turn(h, opts);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    expectNoAi(h);
    await expectUntouched();
  });

  it('answers 413 audio_too_long above 60 000 ms and takes 60 000 ms', async () => {
    await begin(LISTENING);
    const h = harness();
    const tooLong = await turn(h, { audioMs: 60_001 });
    expect(tooLong.status).toBe(413);
    expect(await errorCode(tooLong)).toBe('audio_too_long');
    expectNoAi(h);
    await expectUntouched();

    h.ai.script.transcribe(HELLO);
    const edge = await turn(h, { audioMs: 60_000 });
    expect(edge.status).toBe(200);
  });
});

describe('per-state limits (US-14.3, 14.5, 14.6)', () => {
  it('refuses a body that would pass the per-call byte total, and keeps the call usable', async () => {
    await begin(LISTENING, { audioBytes: MAX_CALL_BYTES - 10 });
    const h = harness();
    const refused = await turn(h, { audio: audioOf(11) });
    expect(refused.status).toBe(413);
    expect(await errorCode(refused)).toBe('audio_too_long');
    expectNoAi(h);
    const row = await loadRow();
    expect(row.version).toBe(1);
    expect(row.busy_until).toBe(0);
    expect(row.audio_bytes).toBe(MAX_CALL_BYTES - 10);

    // A smaller body, with the same seq, is accepted. A total exactly at the cap is fine.
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const accepted = await turn(h, { audio: audioOf(10) });
    expect(accepted.status).toBe(200);
    expect((await loadRow()).audio_bytes).toBe(MAX_CALL_BYTES);
  });

  it('does not count bytes in Haunt, and takes a body over the total', async () => {
    await begin(HAUNT, { audioBytes: MAX_CALL_BYTES });
    const h = harness();
    h.ai.script.transcribe('I am calling about your account.');
    h.ai.script.chat(VALID_HAUNT);
    const res = await turn(h, { audio: audioOf(5_000), audioMs: 12_000 });
    expect(res.status).toBe(200);
    expect((await loadRow()).audio_bytes).toBe(MAX_CALL_BYTES);
  });

  it('takes a 20 s upload in Haunt and does not add it to the totals', async () => {
    await begin(HAUNT);
    const h = harness();
    h.ai.script.transcribe('I am calling about your account.');
    h.ai.script.chat(VALID_HAUNT);
    const res = await turn(h, { audioMs: 20_000, audio: audioOf(5_000) });
    expect(res.status).toBe(200);
    const row = await loadRow();
    expect(row.audio_bytes).toBe(0);
    expect(stateOf(row).data.audioMs).toBe(0);
  });

  it('refuses a 20 001 ms upload in Haunt, leaves the row alone and takes the retry', async () => {
    await begin(HAUNT);
    const h = harness();
    const refused = await turn(h, { audioMs: 20_001 });
    expect(refused.status).toBe(413);
    expect(await errorCode(refused)).toBe('audio_too_long');
    expectNoAi(h);
    await expectUntouched();

    h.ai.script.transcribe('I am calling about your account.');
    h.ai.script.chat(VALID_HAUNT);
    const retry = await turn(h, { audioMs: 20_000 });
    expect(retry.status).toBe(200);
  });

  it.each(['ask_number', 'readback'] as const)(
    'takes 15 000 ms in %s and refuses 15 001 ms',
    async (tag) => {
      const state = stateAt(tag, { questionsAsked: 2, callerTurns: 2 });
      await begin(state, { lines: SPOKEN });
      const h = harness();
      const refused = await turn(h, { audioMs: 15_001 });
      expect(refused.status).toBe(413);
      expect(await errorCode(refused)).toBe('audio_too_long');
      expectNoAi(h);
      await expectUntouched();

      h.ai.script.transcribe(tag === 'ask_number' ? '+992 90 000 0000' : 'yes');
      const accepted = await turn(h, { audioMs: 15_000 });
      expect(accepted.status).toBe(200);
    },
  );

  it('takes a long upload in the screening phase up to 60 s', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const res = await turn(h, { audioMs: 45_000 });
    expect(res.status).toBe(200);
  });
});

describe('silence and Whisper failures (US-11.6, 11.9)', () => {
  it('turns an empty transcript into silence: the caller is asked to repeat', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe('');
    const res = await turnOk(h);
    expect(keysOf(res)).toEqual(['speak:didnt_catch', 'listen']);
    expect(chatKinds(h)).toEqual([]);

    const row = await loadRow();
    const state = stateOf(row);
    expect(state.tag).toBe('listening');
    expect(state.data.silenceInTurn).toBe(1);
    expect(state.data.callerTurns).toBe(0);
    // No caller line is stored for silence.
    expect(linesOf(row).filter((l) => l.r === 'c')).toHaveLength(0);
  });

  it('treats a transcript of only whitespace and control characters as silence', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe('  \u0000\u0007 \n ');
    const res = await turnOk(h);
    expect(keysOf(res)).toEqual(['speak:didnt_catch', 'listen']);
    expect(chatKinds(h)).toEqual([]);
  });

  it('retries Whisper once and goes on when the second try works', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe('unavailable', HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const res = await turnOk(h);
    expect(h.ai.calls.transcribe).toBe(2);
    expect(keysOf(res)).toEqual(['speak:generated']);
    expect(h.logs.some((l) => l.includes('whisper_failed'))).toBe(false);
  });

  it('gives silence and logs whisper_failed after two failures, with no third try', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe('unavailable', 'unavailable');
    const res = await turnOk(h);
    expect(h.ai.calls.transcribe).toBe(2);
    expect(keysOf(res)).toEqual(['speak:didnt_catch', 'listen']);
    expect(chatKinds(h)).toEqual([]);
    expect(h.logs.some((l) => l.includes('"event":"whisper_failed"'))).toBe(true);
    // The log holds the event name and counts only.
    expect(h.logs.join('\n')).not.toContain(TOKEN);
  });

  it('strips control characters and bounds the transcript before it is stored', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(`Hello\u0000 there\u0007 ${'x'.repeat(3_000)}`);
    h.ai.script.chat(VALID_SCREENING);
    await turnOk(h);

    const callerLines = linesOf(await loadRow()).filter((l) => l.r === 'c');
    expect(callerLines).toHaveLength(1);
    const line = callerLines[0];
    const text = line !== undefined && line.r === 'c' ? line.t : '';
    expect(text.startsWith('Hello')).toBe(true);
    expect(text.length).toBeLessThanOrEqual(1_000);
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/);
  });

  it('stores a long digit run read out loud as [number]', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe('My card is 4111 1111 1111 1111 and that is all.');
    h.ai.script.chat(VALID_SCREENING);
    await turnOk(h);

    const row = await loadRow();
    expect(row.dialogue_json).not.toContain('4111');
    expect(row.dialogue_json).toContain('[number]');
    expect(row.state_json).not.toContain('4111');
  });
});

describe('budget and quota (US-07.4 to 07.9, US-11.4, 11.10)', () => {
  async function expectOutOfTape(h: Harness, res: CallResponse): Promise<void> {
    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('out_of_tape');
    expect(res.retryAfterSec).toBe(secondsToUtcMidnight(T0));
    expect(res.retryAfterSec).toBeGreaterThan(0);
    expect(res.serverNowMs).toBe(T0);
    expect(res.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'out_of_tape', lang: 'en' }, style: 'normal' },
    ]);
    expect(chatKinds(h)).toEqual([]);
    expect(Object.keys(res).sort()).toEqual(KEYS);
  }

  it('skips Whisper and the model when the budget is spent, and ends with out_of_tape', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    await addNeurons(db, DAY, 9_500);
    const h = harness();
    const res = await turnOk(h);
    expect(h.ai.calls.transcribe).toBe(0);
    await expectOutOfTape(h, res);

    await settle(h);
    const row = await loadRow();
    expect(row.status).toBe('done');
    expect(row.end_reason).toBe('budget_spent');
    expect(row.token_hash).toBeNull();
    expect(row.kind).toBe('UNCLASSIFIED');
    // The classifier was not asked: the day is spent.
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('gives the dead token a 401 on the next request', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    await addNeurons(db, DAY, 9_500);
    const h = harness();
    await turnOk(h);
    await settle(h);
    const next = await turn(h, { seq: 2 });
    expect(next.status).toBe(401);
  });

  it('skips Whisper after the adapter reported quota earlier in the day', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    await addNeurons(db, DAY, 10);
    await markQuotaHit(db, DAY);
    const h = harness();
    const res = await turnOk(h);
    expect(h.ai.calls.transcribe).toBe(0);
    await expectOutOfTape(h, res);
  });

  it('goes on at the low line: a call in progress may finish', async () => {
    await begin(LISTENING);
    await addNeurons(db, DAY, 8_000);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const res = await turnOk(h);
    expect(h.ai.calls.transcribe).toBe(1);
    expect(res.ended).toBe(false);
    expect(keysOf(res)).toEqual(['speak:generated']);
  });

  it('marks the day and ends with out_of_tape when Whisper answers quota', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    h.ai.script.transcribe('quota');
    const res = await turnOk(h);
    // No retry for quota.
    expect(h.ai.calls.transcribe).toBe(1);
    await expectOutOfTape(h, res);

    const budget = await readBudget(db, DAY);
    expect(budget.quotaHit).toBe(true);
    expect(budget.state).toBe('spent');

    await settle(h);
    const row = await loadRow();
    expect(row.end_reason).toBe('budget_spent');
    expect(row.kind).toBe('UNCLASSIFIED');
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('deletes the row when quota ends a call in which nobody spoke yet (D2)', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe('quota');
    const res = await turnOk(h);
    await expectOutOfTape(h, res);
    await settle(h);
    expect(await rowCount()).toBe(0);
  });

  it('ends a Haunt without Whisper when the budget is spent, with the real cause stored', async () => {
    await begin(HAUNT);
    await addNeurons(db, DAY, 9_500);
    const h = harness();
    const res = await turnOk(h);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(chatKinds(h)).toEqual([]);
    expect(res.ended).toBe(true);
    const last = res.actions.at(-1);
    expect(last).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'haunt_end', lang: 'en' },
      style: 'possessed',
    });

    await settle(h);
    const row = await loadRow();
    expect(row.end_reason).toBe('budget_spent');
    expect(row.token_hash).toBeNull();
  });
});

describe('pending owner command (US-16.4, design 6.9, D10)', () => {
  it('feeds owner_haunt before the caller turn, so Haunt starts and then answers', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN, pendingCmd: 'haunt' });
    const h = harness();
    h.ai.script.transcribe('I am calling from the bank about your account.');
    h.ai.script.chat(VALID_HAUNT);
    const res = await turnOk(h);

    // The first Haunt line is a fixed stall, then the model's line. Both are possessed.
    expect(keysOf(res)).toEqual(['speak:stall', 'speak:generated']);
    for (const action of res.actions) {
      if (action.tag === 'speak') expect(action.style).toBe('possessed');
    }
    expect(chatKinds(h)).toEqual(['haunt']);

    const row = await loadRow();
    expect(stateOf(row).tag).toBe('haunt');
    expect(row.haunted).toBe(1);
    expect(row.haunt_started_at).toBe(T0);
    expect(row.pending_cmd).toBeNull();
    expect(row.haunt_model_calls).toBe(1);
    // The Haunt lines are stored as Haunt lines.
    const machine = linesOf(row).filter((l) => l.r === 'm');
    expect(machine.slice(-2).every((l) => l.p === 'haunt')).toBe(true);
  });

  it('feeds owner_stop first, so the Haunt ends with its closing line', async () => {
    await begin(HAUNT, { lines: SPOKEN, pendingCmd: 'stop' });
    const h = harness();
    h.ai.script.transcribe('Are you there?');
    const res = await turnOk(h);

    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('done');
    expect(res.actions[0]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'haunt_end', lang: 'en' },
      style: 'possessed',
    });
    expect(chatKinds(h)).toEqual([]);

    await settle(h);
    const row = await loadRow();
    expect(row.end_reason).toBe('owner_stop');
    expect(row.haunt_ms).toBe(60_000);
    expect(row.pending_cmd).toBeNull();
    expect(row.token_hash).toBeNull();
  });

  it('clears a stop that the core ignores outside Haunt, and carries on with the turn', async () => {
    await begin(LISTENING, { pendingCmd: 'stop' });
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const res = await turnOk(h);
    expect(res.ended).toBe(false);
    expect(keysOf(res)).toEqual(['speak:generated']);
    expect((await loadRow()).pending_cmd).toBeNull();
  });

  it('does not tell the caller that the owner acted, beyond the spoken lines', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN, pendingCmd: 'haunt' });
    const h = harness();
    h.ai.script.transcribe('I am calling from the bank about your account.');
    h.ai.script.chat(VALID_HAUNT);
    const res = await turn(h);
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(/owner|pending|haunt|command|stop/i);
  });
});

describe('the audio is not kept (US-11.12, US-32.1)', () => {
  // Hashes are 32 bytes. Anything larger that is bound to a statement could be audio.
  const MAX_HASH_BYTES = 64;

  function isBinary(x: unknown): x is ArrayBuffer | ArrayBufferView {
    return ArrayBuffer.isView(x) || Object.prototype.toString.call(x) === '[object ArrayBuffer]';
  }

  function spyOnBinds(inner: D1Database, bound: unknown[][]): D1Database {
    const real = new WeakMap<object, D1PreparedStatement>();
    const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const proxy = new Proxy(stmt, {
        get(target, prop) {
          const value: unknown = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop === 'bind') {
            return (...args: unknown[]) => {
              bound.push(args);
              return wrap(target.bind(...args));
            };
          }
          return (value as (...a: unknown[]) => unknown).bind(target);
        },
      });
      real.set(proxy, stmt);
      return proxy;
    };
    return new Proxy(inner, {
      get(target, prop) {
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'prepare') return (sql: string) => wrap(target.prepare(sql));
        // `batch` needs the real statements back.
        if (prop === 'batch') {
          return (stmts: D1PreparedStatement[]) => target.batch(stmts.map((s) => real.get(s) ?? s));
        }
        return (value as (...a: unknown[]) => unknown).bind(target);
      },
    });
  }

  it('passes exactly the uploaded bytes to Whisper, once', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const audio = audioOf(1_500);
    await turnOk(h, { audio });
    expect(h.seenAudio).toHaveLength(1);
    expect(Array.from(h.seenAudio[0] ?? new Uint8Array(0))).toEqual(Array.from(audio));
  });

  it('binds no audio bytes and no base64 of the audio to any statement', async () => {
    await begin(LISTENING);
    const bound: unknown[][] = [];
    const h = harness({ db: spyOnBinds(db, bound) });
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const audio = audioOf(1_500);
    await turnOk(h, { audio });

    expect(bound.length).toBeGreaterThan(0);
    const b64 = btoa(String.fromCharCode(...audio.slice(0, 48)));
    for (const args of bound) {
      for (const arg of args) {
        if (isBinary(arg)) expect(arg.byteLength).toBeLessThanOrEqual(MAX_HASH_BYTES);
        if (typeof arg === 'string') expect(arg).not.toContain(b64);
      }
    }
    // The counter is the only trace of the upload.
    expect((await loadRow()).audio_bytes).toBe(1_500);
  });

  it('keeps the audio out of every stored column', async () => {
    await begin(LISTENING);
    const h = harness();
    h.ai.script.transcribe(HELLO);
    h.ai.script.chat(VALID_SCREENING);
    const audio = audioOf(1_500);
    await turnOk(h, { audio });
    const b64 = btoa(String.fromCharCode(...audio.slice(0, 48)));
    const row = await loadRow();
    for (const [name, value] of Object.entries(row)) {
      if (typeof value === 'string') expect(value, name).not.toContain(b64);
    }
  });
});
