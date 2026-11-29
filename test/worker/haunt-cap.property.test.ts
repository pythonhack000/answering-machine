// @project worker
// W144 (US-16.3, worker-api design 11.4). Red until W147 adds `src/worker/index.ts`.
//
// Property: with an injected clock and arbitrary spacing between events, the 10 minute Haunt
// cap holds in everything the Worker stores or shows, after every request:
//   - `calls.haunt_ms` is null or an integer in [0, 600 000].
//   - After a caller request that the Worker accepted (HTTP 200), a call that is still live and
//     in Haunt has `now - haunt_started_at < cap`. A request that arrives at or after the cap
//     ends the call (core G4: every event is a clock check), so a live Haunt never outlives the
//     cap by a request. The stored `haunt_started_at` equals the core state's `startedAtMs`.
//   - A call that ended with `end_reason = 'haunt_cap'` stored exactly the cap as its total.
//   - The deck's live view (`LiveInfo.hauntMs`) and a finished brief's `hauntMs` are in
//     [0, 600 000], however long the clock ran without a request.
//
// The strict live check applies only after a 200 caller request, because a refused request
// (409, 401, 413) or a request that never came leaves the row untouched, and the Worker cannot
// end a call it was not asked about. The abandoned-call sweep has its own bound: it runs the
// hangup with the row's last activity time as the clock, so the stored total stays within the
// cap (US-18.4). A final step runs the sweep long after the case, and then nothing is live.
//
// A case is one call. The prefix gets the call into Haunt in one of two ways, a high-confidence
// SCAM assessment or the owner's tap. Then 1 to 12 requests follow with gaps that include the
// edge values around the cap (599 999, 600 000, 600 001 ms) and around the sweep idle limit
// (120 000 ms). The requests mix spoken turns, caller events, a hangup, the owner's start and
// stop taps, the sweep, and a deck read. Whisper and the model are a small scripted adapter
// whose answers are well formed. All data is invented.
//
// Not vacuous: later tests assert the property saw a case in Haunt, a case ended by the cap,
// and a stored total above zero. Deterministic tests pin the edge: one millisecond before the
// cap the Haunt lives, at the cap it ends.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Result } from '../../src/core/index';
import type { AiAdapter, AiError, ChatMessage, Transcription } from '../../src/worker/ai';
import { RUNS } from '../core/helpers/fc-runs';
import { makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import type { Reply } from './helpers/client';
import { detectPromptKind } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';
import { OwnerClient } from './helpers/owner';

const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);
const CAP_MS = 600_000;
const SWEEP_CRON = '*/5 * * * *';

// ---------------------------------------------------------------------------
// A model that answers what the current case says
// ---------------------------------------------------------------------------

interface Mode {
  // True: every screening answer carries a high-confidence SCAM assessment.
  scam: boolean;
  transcript: string;
  counter: number;
}

const mode: Mode = { scam: true, transcript: 'hello there', counter: 0 };

const HAUNT_MOVES = ['mishear', 'ask_repeat', 'wander', 'irrelevant_question', 'spooky', 'narrate', 'start_over'];

// Letters only: a spoken line must not hold a digit run.
function words(n: number): string {
  const letters = 'abcdefghij';
  return String(n)
    .split('')
    .map((d) => letters[Number(d)] ?? 'a')
    .join('');
}

function screeningAnswer(): string {
  mode.counter += 1;
  return JSON.stringify({
    text: `Which part is ${words(mode.counter)}?`,
    done: false,
    have_name: false,
    have_reason: false,
    intent: 'ask',
    claims_real: false,
    assessment: mode.scam ? { kind: 'SCAM', confidence: 0.97 } : null,
  });
}

function hauntAnswer(): string {
  mode.counter += 1;
  return JSON.stringify({
    text: `The tape is slipping again ${words(mode.counter)}`,
    move: HAUNT_MOVES[mode.counter % HAUNT_MOVES.length],
    claims_real: false,
    distress: false,
  });
}

function classifierAnswer(): string {
  return JSON.stringify({
    kind: 'SCAM',
    confidence: 0.95,
    reason: 'Pressed for an urgent payment.',
    summary: 'Pressed for an urgent payment.',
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
      return Promise.resolve({ ok: true, value: { text: mode.transcript, lang: 'en', durationMs: null } });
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

// Per-case reset. Counters, the Neuron total and the previous call row would otherwise turn the
// run into 429 and 503, or hide the new row behind an old one. The session stays valid: a case
// moves the clock by well under the 12 hour session lifetime.
async function resetCase(w: World): Promise<void> {
  w.clock.set(NOON);
  await w.app.db.prepare('DELETE FROM calls').run();
  await w.app.db.prepare('DELETE FROM rate_limit').run();
  await w.app.db.prepare('DELETE FROM usage_daily').run();
  mode.scam = true;
  mode.transcript = 'hello there';
  mode.counter = 0;
}

beforeAll(async () => {
  world = await makeWorld();
}, 120_000);

// ---------------------------------------------------------------------------
// Reading what is stored and what the deck shows
// ---------------------------------------------------------------------------

interface StoredRow {
  readonly status: string;
  readonly state_json: string;
  readonly haunt_started_at: number | null;
  readonly haunt_ms: number | null;
  readonly end_reason: string | null;
}

async function readRow(w: World): Promise<StoredRow | null> {
  return w.app.db
    .prepare('SELECT status, state_json, haunt_started_at, haunt_ms, end_reason FROM calls')
    .first<StoredRow>();
}

interface StateView {
  readonly tag: string | null;
  readonly startedAtMs: number | null;
}

function viewState(json: string): StateView {
  const state = JSON.parse(json) as { tag?: unknown; startedAtMs?: unknown };
  return {
    tag: typeof state.tag === 'string' ? state.tag : null,
    startedAtMs: typeof state.startedAtMs === 'number' ? state.startedAtMs : null,
  };
}

interface Telemetry {
  cases: number;
  casesInHaunt: number;
  endedByCap: number;
  maxHauntMsStored: number;
  liveChecks: number;
}

const seen: Telemetry = { cases: 0, casesInHaunt: 0, endedByCap: 0, maxHauntMsStored: 0, liveChecks: 0 };

// `touched` is true after a caller request that came back 200: the Worker looked at the call.
async function checkInvariants(w: World, touched: boolean): Promise<void> {
  const now = w.clock.now();
  const row = await readRow(w);
  if (row !== null) {
    const view = viewState(row.state_json);

    if (row.haunt_ms !== null) {
      expect(Number.isInteger(row.haunt_ms), 'haunt_ms is not an integer').toBe(true);
      expect(row.haunt_ms, 'haunt_ms is negative').toBeGreaterThanOrEqual(0);
      expect(row.haunt_ms, 'haunt_ms is above the cap').toBeLessThanOrEqual(CAP_MS);
      seen.maxHauntMsStored = Math.max(seen.maxHauntMsStored, row.haunt_ms);
    }

    if (row.end_reason === 'haunt_cap') {
      expect(row.haunt_ms, 'a call ended by the cap must store exactly the cap').toBe(CAP_MS);
      seen.endedByCap += 1;
    }

    if (view.tag === 'haunt') {
      expect(row.haunt_started_at, 'a Haunt state has a stored start').not.toBeNull();
      expect(row.haunt_started_at, 'stored start differs from the state start').toBe(view.startedAtMs);
      if (touched && row.status === 'live' && row.haunt_started_at !== null) {
        seen.liveChecks += 1;
        expect(
          now - row.haunt_started_at,
          'a live Haunt outlived the cap after an accepted request',
        ).toBeLessThan(CAP_MS);
      }
    }
  }

  // The deck never shows more than the cap, however long the clock ran.
  const live = await w.owner.live();
  expect(live.status).toBe(200);
  for (const track of live.body?.calls ?? []) {
    const info = track.live;
    if (info === null) continue;
    expect(info.hauntMs, 'deck hauntMs is negative').toBeGreaterThanOrEqual(0);
    expect(info.hauntMs, 'deck hauntMs is above the cap').toBeLessThanOrEqual(CAP_MS);
    expect(info.serverNowMs).toBe(now);
  }
}

async function checkBriefs(w: World): Promise<void> {
  const list = await w.owner.list({ limit: 100 });
  expect(list.status).toBe(200);
  for (const track of list.body?.tracks ?? []) {
    const info = track.live;
    if (info !== null) {
      expect(info.hauntMs).toBeGreaterThanOrEqual(0);
      expect(info.hauntMs).toBeLessThanOrEqual(CAP_MS);
    }
    const detail = await w.owner.detail(track.id);
    expect(detail.status).toBe(200);
    const total = detail.body?.brief?.hauntMs;
    if (total !== undefined && total !== null) {
      expect(total, 'brief hauntMs is negative').toBeGreaterThanOrEqual(0);
      expect(total, 'brief hauntMs is above the cap').toBeLessThanOrEqual(CAP_MS);
    }
  }
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

// Edge values around the cap and the sweep idle limit, plus any gap up to a bit over the cap.
const gapArb: fc.Arbitrary<number> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(0, 1, 999, 5_000, 15_000, 60_000, 119_999, 120_000, 300_000) },
  { weight: 3, arbitrary: fc.constantFrom(599_999, 600_000, 600_001, 900_000, 1_200_000) },
  { weight: 2, arbitrary: fc.integer({ min: 0, max: 700_000 }) },
);

const transcriptArb = fc.constantFrom('hello there', 'I want the car', 'who is this', 'please wait', '');

type Op =
  | { readonly kind: 'turn'; readonly text: string; readonly audioMs: number; readonly gapMs: number }
  | { readonly kind: 'speech_done'; readonly gapMs: number }
  | { readonly kind: 'silence'; readonly gapMs: number }
  | { readonly kind: 'tick'; readonly gapMs: number }
  | { readonly kind: 'hangup'; readonly gapMs: number }
  | { readonly kind: 'tap'; readonly action: 'start' | 'stop'; readonly gapMs: number }
  | { readonly kind: 'sweep'; readonly gapMs: number }
  | { readonly kind: 'deck'; readonly gapMs: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant('turn' as const),
      text: transcriptArb,
      audioMs: fc.integer({ min: 0, max: 20_000 }),
      gapMs: gapArb,
    }),
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('speech_done' as const), gapMs: gapArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('silence' as const), gapMs: gapArb }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant('tick' as const), gapMs: gapArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('hangup' as const), gapMs: gapArb }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('tap' as const),
      action: fc.constantFrom<'start' | 'stop'>('start', 'stop'),
      gapMs: gapArb,
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('sweep' as const), gapMs: gapArb }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('deck' as const), gapMs: gapArb }) },
);

interface Scenario {
  readonly via: 'scam' | 'tap';
  readonly lang: 'en' | 'ru' | 'tg';
  readonly ops: readonly Op[];
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  via: fc.constantFrom<'scam' | 'tap'>('scam', 'tap'),
  lang: fc.constantFrom<'en' | 'ru' | 'tg'>('en', 'en', 'ru', 'tg'),
  ops: fc.array(opArb, { minLength: 1, maxLength: 12 }),
});

// ---------------------------------------------------------------------------
// Driving one call
// ---------------------------------------------------------------------------

async function liveTrackId(w: World): Promise<string | undefined> {
  const live = await w.owner.live();
  return live.body?.calls[0]?.id;
}

// Gets the call into Haunt. Returns false when it did not get there (the case still runs, but
// then only the weaker checks apply).
async function enterHaunt(w: World, client: CallerClient, s: Scenario): Promise<boolean> {
  mode.scam = s.via === 'scam';
  if ((await client.start({ lang: s.lang })).status !== 200) return false;
  await client.speechDone();
  await client.turn('hello there', { skipScript: true, audioMs: 3_000 });
  await w.app.waitIdle();
  await client.speechDone();
  if (s.via === 'scam') {
    await client.turn('I want the car', { skipScript: true, audioMs: 3_000 });
  } else {
    const id = await liveTrackId(w);
    if (id !== undefined) await w.owner.haunt(id, 'start');
    await client.speechDone();
  }
  await w.app.waitIdle();
  const row = await readRow(w);
  return row !== null && viewState(row.state_json).tag === 'haunt';
}

async function runCase(w: World, s: Scenario): Promise<void> {
  await resetCase(w);
  const client = new CallerClient({ app: w.app });
  const inHaunt = await enterHaunt(w, client, s);
  seen.cases += 1;
  if (inHaunt) seen.casesInHaunt += 1;
  await checkInvariants(w, true);

  for (const op of s.ops) {
    w.clock.advance(op.gapMs);
    let reply: Reply<unknown> | null = null;
    switch (op.kind) {
      case 'turn':
        mode.transcript = op.text;
        reply = await client.turn(op.text, { skipScript: true, audioMs: op.audioMs });
        break;
      case 'speech_done':
        reply = await client.speechDone();
        break;
      case 'silence':
        reply = await client.silence();
        break;
      case 'tick':
        reply = await client.haunt_tick();
        break;
      case 'hangup':
        reply = await client.hangup();
        break;
      case 'tap': {
        const id = await liveTrackId(w);
        if (id !== undefined) await w.owner.haunt(id, op.action);
        break;
      }
      case 'sweep':
        await w.app.scheduled(SWEEP_CRON);
        break;
      case 'deck':
        break;
    }
    await w.app.waitIdle();
    await checkInvariants(w, reply !== null && reply.status === 200);
  }

  // Long after the case, with no further caller request: the sweep ends what is left, and the
  // totals the owner reads are still inside the cap.
  w.clock.advance(3_600_000);
  await w.app.scheduled(SWEEP_CRON);
  await w.app.waitIdle();
  await checkInvariants(w, false);
  await checkBriefs(w);
  const row = await readRow(w);
  if (row !== null) {
    expect(row.status, 'the final sweep left a call live').not.toBe('live');
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('the 10 minute Haunt cap holds for any event spacing (US-16.3)', () => {
  it(
    'no live Haunt outlives the cap after an accepted request, and haunt_ms stays in [0, 600 000]',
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

  it('is not vacuous: the property saw Haunt, a cap end and a stored total', () => {
    expect(seen.cases, 'no case ran').toBeGreaterThan(0);
    expect(seen.casesInHaunt, 'no case reached Haunt').toBeGreaterThan(0);
    expect(seen.endedByCap, 'no case ended by the cap').toBeGreaterThan(0);
    expect(seen.maxHauntMsStored, 'no case stored a Haunt total').toBeGreaterThan(0);
    expect(seen.liveChecks, 'no case checked a live Haunt after a request').toBeGreaterThan(0);
  });

  it('one millisecond before the cap the Haunt lives, at the cap it ends with the cap as total', async () => {
    await resetCase(world);
    const client = new CallerClient({ app: world.app });
    const inHaunt = await enterHaunt(world, client, { via: 'scam', lang: 'en', ops: [] });
    expect(inHaunt).toBe(true);
    await client.speechDone();

    world.clock.advance(CAP_MS - 1);
    const almost = await client.haunt_tick();
    expect(almost.status).toBe(200);
    expect(almost.body?.ended).toBe(false);
    await checkInvariants(world, true);

    world.clock.advance(1);
    const atCap = await client.haunt_tick();
    expect(atCap.status).toBe(200);
    expect(atCap.body?.ended).toBe(true);
    await world.app.waitIdle();

    const row = await readRow(world);
    expect(row?.end_reason).toBe('haunt_cap');
    expect(row?.haunt_ms).toBe(CAP_MS);
    await checkInvariants(world, true);
  });

  it('a hangup far past the cap stores the cap, not the real elapsed time', async () => {
    await resetCase(world);
    const client = new CallerClient({ app: world.app });
    expect(await enterHaunt(world, client, { via: 'scam', lang: 'en', ops: [] })).toBe(true);
    await client.speechDone();

    world.clock.advance(3 * CAP_MS);
    const hungUp = await client.hangup();
    expect(hungUp.status).toBe(200);
    await world.app.waitIdle();

    const row = await readRow(world);
    expect(row?.haunt_ms).toBe(CAP_MS);
    await checkInvariants(world, true);
    await checkBriefs(world);
  });

  it('an abandoned Haunt swept long after the cap stores at most the cap', async () => {
    await resetCase(world);
    const client = new CallerClient({ app: world.app });
    expect(await enterHaunt(world, client, { via: 'scam', lang: 'en', ops: [] })).toBe(true);
    await client.speechDone();

    world.clock.advance(5_000);
    expect((await client.haunt_tick()).status).toBe(200);
    // The page vanishes. Hours later the sweep runs.
    world.clock.advance(4 * 3_600_000);
    await world.app.scheduled(SWEEP_CRON);
    await world.app.waitIdle();

    const row = await readRow(world);
    expect(row?.status).not.toBe('live');
    expect(row?.haunt_ms).not.toBeNull();
    expect(row?.haunt_ms).toBeGreaterThanOrEqual(0);
    expect(row?.haunt_ms).toBeLessThanOrEqual(CAP_MS);
    await checkBriefs(world);
  });
});
