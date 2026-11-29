// @project worker
// W143 (US-15.7, worker-api design 6.2 and 11.4). Red until W147 adds `src/worker/index.ts`.
//
// Property: two requests for the same call that carry the same `seq`, started together through
// `Promise.all`, never both take effect. At most one gets 200. The other is refused with 409
// (`stale` or `busy`), or with 401 when the winner was a hangup that already finished the call.
// The stored state is then exactly the state that applying the winner alone would give, and the
// stored `version` moved by one (or by nothing when neither request won).
//
// "Exactly one applied" is checked against a control, not against a hand-written expectation.
// After each race the case is replayed from scratch on a fresh call: the same prefix, then only
// the winning request. The two stored `state_json` values must be equal. This catches a lost
// update (both writes land, the later one hides the earlier), a half-applied pair (counters from
// one request, flags from the other) and a double apply.
//
// Why the model is deterministic here: the control only works if the same events give the same
// state. The scripted model answers a well formed screening turn with fixed text and no
// assessment, so no Haunt move and no fallback seed ends up in the state. The clock is fixed
// inside a case for the same reason. Time-dependent and seed-dependent paths have their own
// tests (W135, W144).
//
// To make the two requests really overlap, each AI call yields to the event loop a few times
// (a case parameter). Without that, one request could finish before the other starts, and the
// property would only ever see the stale path.
//
// A request that loses must not reach the AI (design 6.2: lock and `seq` check come first), so
// two racing turns give exactly one Whisper call. A hangup racing a non-hangup is allowed, two
// racing hangups are not generated: a second hangup on a finished call is a documented 200 with
// no actions (US-12.6), which is idempotence, not a second application.
//
// Not vacuous: a later test asserts that the property saw races with a winner and a refused
// loser. All data is invented.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Result } from '../../src/core/index';
import type { CallResponse, CallerEvent } from '../../src/shared/api';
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
const AUDIO_MS = 3_000;
const TRANSCRIPT = 'hello there';

// ---------------------------------------------------------------------------
// A deterministic model that yields, so racing requests interleave
// ---------------------------------------------------------------------------

interface Mode {
  yields: number;
  transcribeCalls: number;
  chatCalls: number;
}

const mode: Mode = { yields: 0, transcribeCalls: 0, chatCalls: 0 };

async function yieldLoop(): Promise<void> {
  for (let i = 0; i < mode.yields; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  }
}

const SCREENING = JSON.stringify({
  text: 'Which part is it about?',
  done: false,
  have_name: false,
  have_reason: false,
  intent: 'ask',
  claims_real: false,
  assessment: null,
});

const CLASSIFIER = JSON.stringify({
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

function createRaceAi(): AiAdapter {
  return {
    async transcribe(): Promise<Result<Transcription, AiError>> {
      mode.transcribeCalls += 1;
      await yieldLoop();
      return { ok: true, value: { text: TRANSCRIPT, lang: 'en', durationMs: null } };
    },
    async chat(messages: readonly ChatMessage[]): Promise<Result<string, AiError>> {
      mode.chatCalls += 1;
      await yieldLoop();
      const kind = detectPromptKind(messages);
      return { ok: true, value: kind === 'classifier' || kind === 'check' ? CLASSIFIER : SCREENING };
    },
  };
}

// ---------------------------------------------------------------------------
// World: one app, one owner
// ---------------------------------------------------------------------------

interface World {
  readonly app: App;
  readonly clock: FakeClock;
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
  const app = makeApp({ clock, ai: createRaceAi() });
  await clearTables(app);
  const owner = new OwnerClient({ app });
  expect((await owner.setup()).status).toBe(201);
  expect((await owner.login()).status).toBe(200);
  return { app, clock };
}

// Per-case reset. Counters and the Neuron total would otherwise turn the run into 429 and 503.
async function resetCase(w: World): Promise<void> {
  w.clock.set(NOON);
  await w.app.db.prepare('DELETE FROM calls').run();
  await w.app.db.prepare('DELETE FROM rate_limit').run();
  await w.app.db.prepare('DELETE FROM usage_daily').run();
  mode.transcribeCalls = 0;
  mode.chatCalls = 0;
}

beforeAll(async () => {
  world = await makeWorld();
}, 120_000);

// ---------------------------------------------------------------------------
// Reading the stored row
// ---------------------------------------------------------------------------

interface Stored {
  readonly state: string;
  readonly version: number;
}

// `null` when there is no row. A call with no caller turn that is hung up deletes its row (D2).
async function readStored(w: World): Promise<Stored | null> {
  const row = await w.app.db.prepare('SELECT state_json, version FROM calls').first<{
    state_json: string;
    version: number;
  }>();
  return row === null ? null : { state: row.state_json, version: row.version };
}

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

type Op =
  | { readonly kind: 'turn' }
  | { readonly kind: 'event'; readonly event: CallerEvent }
  | { readonly kind: 'hangup' };

type PrefixStep = 'turn' | 'speech_done';

const eventArb: fc.Arbitrary<CallerEvent> = fc.oneof(
  fc.constant<CallerEvent>({ tag: 'speech_done' }),
  fc.constant<CallerEvent>({ tag: 'silence' }),
  fc.constant<CallerEvent>({ tag: 'confirm_yes' }),
  fc.constant<CallerEvent>({ tag: 'confirm_no' }),
  fc.constant<CallerEvent>({ tag: 'keypad_opened' }),
  fc.constant<CallerEvent>({ tag: 'refused_number' }),
  fc.constant<CallerEvent>({ tag: 'haunt_tick' }),
  fc.constantFrom('+992 90 000 0000', '900000000', '12').map<CallerEvent>((digits) => ({
    tag: 'digits_typed',
    digits,
  })),
);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Op>({ kind: 'turn' }) },
  { weight: 4, arbitrary: eventArb.map<Op>((event) => ({ kind: 'event', event })) },
  { weight: 1, arbitrary: fc.constant<Op>({ kind: 'hangup' }) },
);

interface Scenario {
  readonly prefix: readonly PrefixStep[];
  readonly a: Op;
  readonly b: Op;
  readonly yields: number;
}

const scenarioArb: fc.Arbitrary<Scenario> = fc
  .record({
    prefix: fc.array(fc.constantFrom<PrefixStep>('turn', 'speech_done'), { minLength: 0, maxLength: 3 }),
    a: opArb,
    b: opArb,
    yields: fc.integer({ min: 0, max: 3 }),
  })
  .filter((s) => !(s.a.kind === 'hangup' && s.b.kind === 'hangup'));

// ---------------------------------------------------------------------------
// Driving one call
// ---------------------------------------------------------------------------

function send(client: CallerClient, op: Op, seq: number): Promise<Reply<CallResponse>> {
  switch (op.kind) {
    case 'turn':
      return client.turn(TRANSCRIPT, { skipScript: true, audioMs: AUDIO_MS, seq });
    case 'event':
      return client.event(op.event, { seq });
    case 'hangup':
      return client.hangup({ seq });
  }
}

// Start a call and play the prefix one request at a time. Returns `null` when the call did not
// get that far (a refusal, or the call already over), so the case has nothing to race.
async function openCall(w: World, prefix: readonly PrefixStep[]): Promise<CallerClient | null> {
  const client = new CallerClient({ app: w.app });
  if ((await client.start()).status !== 200) return null;
  for (const step of prefix) {
    const reply =
      step === 'turn'
        ? await client.turn(TRANSCRIPT, { skipScript: true, audioMs: AUDIO_MS })
        : await client.speechDone();
    await w.app.waitIdle();
    if (reply.status !== 200 || client.ended) return null;
  }
  return client;
}

interface Telemetry {
  raced: number;
  withWinner: number;
  withRefusedLoser: number;
}

const seen: Telemetry = { raced: 0, withWinner: 0, withRefusedLoser: 0 };

const ALLOWED_STATUSES: ReadonlySet<number> = new Set([200, 401, 409]);

async function runCase(w: World, s: Scenario): Promise<void> {
  await resetCase(w);
  mode.yields = s.yields;

  const client = await openCall(w, s.prefix);
  if (client === null) return;
  const seq = client.seq;
  const before = await readStored(w);
  expect(before, 'a live call has a row').not.toBeNull();

  // Both requests are started before either is awaited, so they overlap inside the Worker.
  const [ra, rb] = await Promise.all([send(client, s.a, seq), send(client, s.b, seq)]);
  await w.app.waitIdle();

  expect(ALLOWED_STATUSES.has(ra.status), `request A answered ${String(ra.status)}`).toBe(true);
  expect(ALLOWED_STATUSES.has(rb.status), `request B answered ${String(rb.status)}`).toBe(true);

  const wins = [ra, rb].filter((r) => r.status === 200).length;
  expect(wins, 'both requests with the same seq succeeded').toBeLessThanOrEqual(1);

  const after = await readStored(w);
  const hangupRaced = s.a.kind === 'hangup' || s.b.kind === 'hangup';

  if (wins === 0) {
    // Nothing applied: the row is byte for byte what it was.
    expect(after, 'no request won but the row changed').toEqual(before);
  } else if (!hangupRaced) {
    expect(after?.version, 'the winner must move the version by exactly one').toBe((before?.version ?? 0) + 1);
  } else if (after !== null) {
    // A hangup ends the call and may be followed by classification, which saves again.
    expect(after.version).toBeGreaterThan(before?.version ?? 0);
  }

  // Control: replay the same call from scratch and apply only the winner.
  const winner: Op | null = ra.status === 200 ? s.a : rb.status === 200 ? s.b : null;
  const racedState = after?.state ?? null;

  await resetCase(w);
  mode.yields = 0;
  const control = await openCall(w, s.prefix);
  expect(control, 'the control replay could not rebuild the prefix').not.toBeNull();
  if (control !== null && winner !== null) {
    const reply = await send(control, winner, control.seq);
    expect(reply.status, 'the winner alone must succeed in the control').toBe(200);
    await w.app.waitIdle();
  }
  const expected = (await readStored(w))?.state ?? null;
  expect(racedState, 'the raced state differs from applying the winner alone').toBe(expected);

  seen.raced += 1;
  if (wins === 1) seen.withWinner += 1;
  if ([ra, rb].some((r) => r.status === 409 || r.status === 401)) seen.withRefusedLoser += 1;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('two requests with the same seq: at most one applies (US-15.7)', () => {
  it(
    'at most one succeeds and the stored state equals applying exactly one',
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

  it('is not vacuous: the property saw races with a winner and with a refused loser', () => {
    expect(seen.raced, 'no case reached a race').toBeGreaterThan(0);
    expect(seen.withWinner, 'no race ever had a winner').toBeGreaterThan(0);
    expect(seen.withRefusedLoser, 'no race ever refused a loser').toBeGreaterThan(0);
  });

  it('two racing turns give one 200, one 409, one Whisper call and one version step', async () => {
    await resetCase(world);
    mode.yields = 2;

    const client = await openCall(world, []);
    expect(client).not.toBeNull();
    if (client === null) return;
    const seq = client.seq;
    const before = await readStored(world);
    const whisperBefore = mode.transcribeCalls;

    const [a, b] = await Promise.all([
      client.turn(TRANSCRIPT, { skipScript: true, audioMs: AUDIO_MS, seq }),
      client.turn(TRANSCRIPT, { skipScript: true, audioMs: AUDIO_MS, seq }),
    ]);
    await world.app.waitIdle();

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    // The loser is refused before any AI call (design 6.2).
    expect(mode.transcribeCalls - whisperBefore).toBe(1);
    const after = await readStored(world);
    expect(after?.version).toBe((before?.version ?? 0) + 1);
  });

  it('two racing events give one 200 and one 409', async () => {
    await resetCase(world);
    mode.yields = 0;

    const client = await openCall(world, ['turn']);
    expect(client).not.toBeNull();
    if (client === null) return;
    const seq = client.seq;
    const before = await readStored(world);

    const [a, b] = await Promise.all([
      client.event({ tag: 'speech_done' }, { seq }),
      client.event({ tag: 'keypad_opened' }, { seq }),
    ]);
    await world.app.waitIdle();

    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const after = await readStored(world);
    expect(after?.version).toBe((before?.version ?? 0) + 1);
  });

  it('a replay of a seq that already won is refused and changes nothing', async () => {
    await resetCase(world);
    mode.yields = 0;

    const client = await openCall(world, ['turn']);
    expect(client).not.toBeNull();
    if (client === null) return;
    const used = client.seq;
    expect((await client.speechDone()).status).toBe(200);
    await world.app.waitIdle();
    const before = await readStored(world);

    const replay = await client.speechDone({ seq: used });
    await world.app.waitIdle();

    expect(replay.status).toBe(409);
    expect(await readStored(world)).toEqual(before);
  });
});
