// @project worker
// W142 (US-14.7, worker-api design 11.4). Red until W147 adds `src/worker/index.ts`.
//
// Property: for any sequence of caller requests, including replays, stale and future `seq`
// values, bad audio headers and over-long uploads, the stored core state obeys two caps after
// every request:
//   - `questionsAsked` never exceeds 4 (the question cap, `tech.md` Limits).
//   - `audioMs` never decreases (the 60 s total only grows, so a replay cannot give time back).
//
// The Worker reads the question count from the stored state and never from the client, so the
// property reads `calls.state_json` straight from D1 after each request, not the HTTP response.
//
// A case is one call with 1 to 14 requests. Requests mix spoken turns, every caller event, a
// hangup, an owner Haunt tap, and a clock that moves between requests. The model is a small
// scripted adapter whose answers are always well formed, so the screening machine keeps asking
// and the cap is actually pressed. Some cases score the model as junk or Whisper as down, so
// the fallback paths are covered too. The cases also reach Haunt (a high-confidence SCAM
// assessment, or the owner's tap), where uploads are not counted but must still never reduce
// `audioMs`.
//
// Not vacuous: a later test asserts that the property saw `questionsAsked` above zero and
// `audioMs` above zero, and a deterministic test checks that a stale `seq` gives 409 and leaves
// the stored state byte for byte unchanged. All data is invented.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Result } from '../../src/core/index';
import type { CallerEvent } from '../../src/shared/api';
import type { AiAdapter, AiError, ChatMessage, Transcription } from '../../src/worker/ai';
import { RUNS } from '../core/helpers/fc-runs';
import { makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import { detectPromptKind } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';
import { OwnerClient } from './helpers/owner';

const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);
const QUESTION_CAP = 4;

// ---------------------------------------------------------------------------
// A model that answers what the current case says
// ---------------------------------------------------------------------------

type WhisperMode = 'ok' | 'unavailable';
type ChatMode = 'valid' | 'scam' | 'junk';

interface Mode {
  whisper: WhisperMode;
  chat: ChatMode;
  transcript: string;
  whisperMs: number | null;
  counter: number;
}

const mode: Mode = { whisper: 'ok', chat: 'valid', transcript: 'hello there', whisperMs: null, counter: 0 };

const HAUNT_MOVES = ['mishear', 'ask_repeat', 'wander', 'irrelevant_question', 'spooky', 'narrate', 'start_over'];

// Letters only: a screening or Haunt line must not hold a digit run.
function words(n: number): string {
  const letters = 'abcdefghij';
  return String(n)
    .split('')
    .map((d) => letters[Number(d)] ?? 'a')
    .join('');
}

function screeningAnswer(): string {
  mode.counter += 1;
  if (mode.chat === 'junk') return '{"text": "broken';
  return JSON.stringify({
    text: `Which part is ${words(mode.counter)}?`,
    done: false,
    have_name: false,
    have_reason: false,
    intent: 'ask',
    claims_real: false,
    assessment: mode.chat === 'scam' ? { kind: 'SCAM', confidence: 0.97 } : null,
  });
}

function hauntAnswer(): string {
  mode.counter += 1;
  if (mode.chat === 'junk') return '{"text": "broken';
  return JSON.stringify({
    text: `The tape is slipping again ${words(mode.counter)}`,
    move: HAUNT_MOVES[mode.counter % HAUNT_MOVES.length],
    claims_real: false,
    distress: false,
  });
}

function classifierAnswer(): string {
  return JSON.stringify({
    kind: 'REAL',
    confidence: 0.9,
    reason: 'Asked about the listing.',
    summary: 'Asked about the listing.',
    caller_name: null,
    callback_number: null,
    number_refused: false,
    ticks: [],
    claims_real: false,
    caller_lang: 'en',
  });
}

function createCaseAi(): AiAdapter {
  return {
    transcribe(): Promise<Result<Transcription, AiError>> {
      if (mode.whisper !== 'ok') return Promise.resolve({ ok: false, error: 'unavailable' });
      return Promise.resolve({ ok: true, value: { text: mode.transcript, lang: 'en', durationMs: mode.whisperMs } });
    },
    chat(messages: readonly ChatMessage[]): Promise<Result<string, AiError>> {
      const kind = detectPromptKind(messages);
      const text =
        kind === 'classifier' || kind === 'check'
          ? classifierAnswer()
          : kind === 'haunt'
            ? hauntAnswer()
            : screeningAnswer();
      return Promise.resolve({ ok: true, value: text });
    },
  };
}

// ---------------------------------------------------------------------------
// World: one app, one owner with a session
// ---------------------------------------------------------------------------

interface World {
  readonly app: App;
  readonly clock: FakeClock;
  readonly owner: OwnerClient;
}

let world: World;

async function clearTables(app: App): Promise<void> {
  for (const table of [
    'calls',
    'callers',
    'sessions',
    'settings',
    'owner',
    'rate_limit',
    'usage_daily',
    'greeting_clip',
  ]) {
    await app.db.prepare(`DELETE FROM ${table}`).run();
  }
}

async function makeWorld(): Promise<World> {
  const clock = createFakeClock(NOON);
  const app = makeApp({ clock, ai: createCaseAi() });
  await clearTables(app);
  const owner = new OwnerClient({ app });
  expect((await owner.setup()).status).toBe(201);
  expect((await owner.login()).status).toBe(200);
  return { app, clock, owner };
}

// Per-case reset. Counters, the Neuron total and the previous call row would otherwise turn
// the run into 429 and 503, or hide the new row behind an old one.
async function resetCase(w: World): Promise<void> {
  w.clock.set(NOON);
  await w.app.db.prepare('DELETE FROM calls').run();
  await w.app.db.prepare('DELETE FROM rate_limit').run();
  await w.app.db.prepare('DELETE FROM usage_daily').run();
}

beforeAll(async () => {
  world = await makeWorld();
}, 120_000);

// ---------------------------------------------------------------------------
// Reading the stored state
// ---------------------------------------------------------------------------

interface Caps {
  readonly questionsAsked: number;
  readonly audioMs: number;
}

let maxQuestionsSeen = 0;
let maxAudioSeen = 0;

// `null` when there is no row (a call with no caller turn deletes its row, D2) or no state yet.
async function readCaps(w: World): Promise<Caps | null> {
  const row = await w.app.db.prepare('SELECT state_json FROM calls').first<{ state_json: string }>();
  if (row === null) return null;
  const state = JSON.parse(row.state_json) as { data?: { questionsAsked?: unknown; audioMs?: unknown } };
  const q = state.data?.questionsAsked;
  const a = state.data?.audioMs;
  expect(typeof q === 'number' && Number.isInteger(q), 'stored questionsAsked is not an integer').toBe(true);
  expect(typeof a === 'number' && Number.isFinite(a), 'stored audioMs is not a number').toBe(true);
  return { questionsAsked: q as number, audioMs: a as number };
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

type SeqMode = 'tracked' | 'stale' | 'ahead' | 'replay' | 'zero';

const seqModeArb = fc.constantFrom<SeqMode>('tracked', 'tracked', 'tracked', 'stale', 'ahead', 'replay', 'zero');

const digitsArb = fc.constantFrom('+992 90 000 0000', '900000000', '12', 'abc', '+992 91 000 0001');

const callerEventArb: fc.Arbitrary<CallerEvent> = fc.oneof(
  fc.constant<CallerEvent>({ tag: 'speech_done' }),
  fc.constant<CallerEvent>({ tag: 'silence' }),
  fc.constant<CallerEvent>({ tag: 'confirm_yes' }),
  fc.constant<CallerEvent>({ tag: 'confirm_no' }),
  fc.constant<CallerEvent>({ tag: 'keypad_opened' }),
  fc.constant<CallerEvent>({ tag: 'refused_number' }),
  fc.constant<CallerEvent>({ tag: 'haunt_tick' }),
  digitsArb.map<CallerEvent>((digits) => ({ tag: 'digits_typed', digits })),
);

type Op =
  | {
      readonly kind: 'turn';
      readonly seq: SeqMode;
      readonly ahead: number;
      readonly audioMs: number;
      readonly rawAudioMs: string | null;
      readonly whisperMs: number | null;
      readonly text: string;
      readonly bytes: number;
      readonly gapMs: number;
    }
  | { readonly kind: 'event'; readonly seq: SeqMode; readonly ahead: number; readonly event: CallerEvent; readonly gapMs: number }
  | { readonly kind: 'owner_haunt'; readonly gapMs: number }
  | { readonly kind: 'hangup'; readonly seq: SeqMode; readonly ahead: number; readonly gapMs: number };

const gapArb = fc.constantFrom(0, 1_000, 15_000, 120_000);
const aheadArb = fc.integer({ min: 1, max: 5 });

const turnOpArb: fc.Arbitrary<Op> = fc.record({
  kind: fc.constant('turn' as const),
  seq: seqModeArb,
  ahead: aheadArb,
  // Mostly valid, with edges: zero, the 60 s cap, and above it (413).
  audioMs: fc.oneof(
    fc.integer({ min: 0, max: 20_000 }),
    fc.constantFrom(0, 59_999, 60_000, 60_001, 90_000),
  ),
  rawAudioMs: fc.constantFrom<string | null>(null, null, null, null, '', '-5', '1.5', 'abc'),
  whisperMs: fc.constantFrom<number | null>(null, null, 0, 4_000, 25_000, 61_000),
  text: fc.constantFrom('hello there', 'I want the car', 'plus nine nine two nine zero', 'who is this', ''),
  bytes: fc.constantFrom(64, 2_048, 40_000),
  gapMs: gapArb,
});

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: turnOpArb },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('event' as const),
      seq: seqModeArb,
      ahead: aheadArb,
      event: callerEventArb,
      gapMs: gapArb,
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('owner_haunt' as const), gapMs: gapArb }) },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('hangup' as const), seq: seqModeArb, ahead: aheadArb, gapMs: gapArb }),
  },
);

interface Scenario {
  readonly lang: 'en' | 'ru' | 'tg';
  readonly whisper: WhisperMode;
  readonly chat: ChatMode;
  readonly ops: readonly Op[];
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  lang: fc.constantFrom<'en' | 'ru' | 'tg'>('en', 'en', 'ru', 'tg'),
  whisper: fc.constantFrom<WhisperMode>('ok', 'ok', 'ok', 'unavailable'),
  chat: fc.constantFrom<ChatMode>('valid', 'valid', 'scam', 'junk'),
  ops: fc.array(opArb, { minLength: 1, maxLength: 14 }),
});

// ---------------------------------------------------------------------------
// One case
// ---------------------------------------------------------------------------

function pickSeq(client: CallerClient, seqMode: SeqMode, ahead: number, lastSent: number | null): number | undefined {
  switch (seqMode) {
    case 'tracked':
      return undefined;
    case 'stale':
      return Math.max(0, client.seq - 1);
    case 'ahead':
      return client.seq + ahead;
    case 'replay':
      return lastSent ?? client.seq;
    case 'zero':
      return 0;
  }
}

async function runCase(w: World, s: Scenario): Promise<void> {
  await resetCase(w);
  mode.whisper = s.whisper;
  mode.chat = s.chat;

  const client = new CallerClient({ app: w.app });
  const started = await client.start({ lang: s.lang });
  if (started.status !== 200) return;

  let previous: Caps = { questionsAsked: 0, audioMs: 0 };
  let lastSent: number | null = null;

  for (const op of s.ops) {
    w.clock.advance(op.gapMs);
    switch (op.kind) {
      case 'turn': {
        const seq = pickSeq(client, op.seq, op.ahead, lastSent);
        mode.transcript = op.text;
        mode.whisperMs = op.whisperMs;
        lastSent = seq ?? client.seq;
        await client.turn(op.text, {
          skipScript: true,
          audioMs: op.audioMs,
          bytes: op.bytes,
          ...(seq === undefined ? {} : { seq }),
          ...(op.rawAudioMs === null ? {} : { rawAudioMs: op.rawAudioMs }),
        });
        break;
      }
      case 'event': {
        const seq = pickSeq(client, op.seq, op.ahead, lastSent);
        lastSent = seq ?? client.seq;
        await client.event(op.event, seq === undefined ? {} : { seq });
        break;
      }
      case 'hangup': {
        const seq = pickSeq(client, op.seq, op.ahead, lastSent);
        lastSent = seq ?? client.seq;
        await client.hangup(seq === undefined ? {} : { seq });
        break;
      }
      case 'owner_haunt': {
        const live = await w.owner.live();
        const id = live.body?.calls[0]?.id;
        if (id !== undefined) await w.owner.haunt(id, 'start');
        break;
      }
    }
    await w.app.waitIdle();

    const caps = await readCaps(w);
    if (caps === null) continue;
    expect(caps.questionsAsked, 'stored questionsAsked is above the cap').toBeLessThanOrEqual(QUESTION_CAP);
    expect(caps.questionsAsked, 'stored questionsAsked went down').toBeGreaterThanOrEqual(previous.questionsAsked);
    expect(caps.audioMs, 'stored audioMs went down').toBeGreaterThanOrEqual(previous.audioMs);
    maxQuestionsSeen = Math.max(maxQuestionsSeen, caps.questionsAsked);
    maxAudioSeen = Math.max(maxAudioSeen, caps.audioMs);
    previous = caps;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('question and audio caps hold for any request sequence (US-14.7)', () => {
  it(
    'stored questionsAsked is at most 4 and audioMs never decreases, with replays and out-of-order seq',
    async () => {
      await fc.assert(
        fc.asyncProperty(scenarioArb, async (scenario) => {
          await runCase(world, scenario);
        }),
        { numRuns: RUNS },
      );
    },
    900_000,
  );

  it('is not vacuous: the property saw questions asked and audio counted', () => {
    expect(maxQuestionsSeen, 'no case ever asked a question').toBeGreaterThan(0);
    expect(maxAudioSeen, 'no case ever counted caller audio').toBeGreaterThan(0);
  });

  it('answers a stale or future seq with 409 and leaves the stored state unchanged', async () => {
    await resetCase(world);
    mode.whisper = 'ok';
    mode.chat = 'valid';
    mode.transcript = 'I want the car';
    mode.whisperMs = null;

    const client = new CallerClient({ app: world.app });
    expect((await client.start()).status).toBe(200);
    expect((await client.turn('I want the car', { skipScript: true, audioMs: 4_000 })).status).toBe(200);
    await world.app.waitIdle();

    const before = await world.app.db.prepare('SELECT state_json, version FROM calls').first<{
      state_json: string;
      version: number;
    }>();
    expect(before).not.toBeNull();

    const stale = await client.turn('I want the car', { skipScript: true, audioMs: 4_000, seq: client.seq - 1 });
    expect(stale.status).toBe(409);
    const ahead = await client.turn('I want the car', { skipScript: true, audioMs: 4_000, seq: client.seq + 3 });
    expect(ahead.status).toBe(409);
    await world.app.waitIdle();

    const after = await world.app.db.prepare('SELECT state_json, version FROM calls').first<{
      state_json: string;
      version: number;
    }>();
    expect(after?.state_json).toBe(before?.state_json);
    expect(after?.version).toBe(before?.version);
  });

  it('stops at 4 questions when the caller keeps answering with a valid seq', async () => {
    await resetCase(world);
    mode.whisper = 'ok';
    mode.chat = 'valid';
    mode.transcript = 'I want the car';
    mode.whisperMs = null;

    const client = new CallerClient({ app: world.app });
    expect((await client.start()).status).toBe(200);
    for (let i = 0; i < 12 && !client.ended; i += 1) {
      await client.speechDone();
      await client.turn('I want the car', { skipScript: true, audioMs: 2_000 });
      await world.app.waitIdle();
      const caps = await readCaps(world);
      if (caps !== null) expect(caps.questionsAsked).toBeLessThanOrEqual(QUESTION_CAP);
    }
  });
});

afterAll(() => {
  maxQuestionsSeen = 0;
  maxAudioSeen = 0;
});
