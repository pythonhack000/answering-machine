// @project worker
// W138 (worker-api design 11.3, scenarios 20 and 24). Red until W147 adds
// `src/worker/index.ts`.
//
// Every request goes through `makeApp(...).fetch` and every cron run through
// `makeApp(...).scheduled`, so the router, the handlers, the sweep, the core, the fake model and
// the real SQLite-backed D1 all take part. The caller side is `CallerClient`, the owner side is
// `OwnerClient`. Time is a fake clock. All data is invented.
//
// Scenarios:
//   20 A caller drops without a hangup. The `*/5 * * * *` cron ends the call after 2 minutes of
//      silence, classifies it once, and a second run changes nothing.
//   24 Check a message, by text and by voice: a `check_message` track with the brief in the
//      owner's language and the phone withheld. Budget `low` or `spent` gives 503 with a
//      `Retry-After` header, and nothing is stored, transcribed or charged.

import { beforeEach, describe, expect, it } from 'vitest';
import type { CallResponse, CheckMessageResponse, TrackDetail } from '../../src/shared/api';
import { secondsToUtcMidnight, utcDay } from '../../src/worker/budget';
import { ABANDON_AFTER_MS } from '../../src/worker/call/sweep';
import { makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import type { Reply } from './helpers/client';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi, ScriptedTranscription } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';
import {
  checkMessageRealText,
  checkMessageScamText,
  classifierRealRuForEnOwner,
  classifierSales,
  classifierScam,
  screeningClean,
  whisper,
} from './helpers/fixtures/ai';
import { OwnerClient } from './helpers/owner';

const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);
const SECONDS_NOON_TO_MIDNIGHT = 12 * 3_600;

// The same budget numbers as `src/worker/budget.ts`, written out so a change there fails here.
const BUDGET_LOW = 8_000;
const BUDGET_SPENT = 9_500;

// ---------------------------------------------------------------------------
// World and small helpers
// ---------------------------------------------------------------------------

interface World {
  readonly clock: FakeClock;
  readonly ai: FakeAi;
  readonly app: App;
  readonly owner: OwnerClient;
}

// A fresh app on an empty database, with the owner set up and logged in.
async function makeWorld(startMs: number = NOON): Promise<World> {
  const clock = createFakeClock(startMs);
  const ai = createFakeAi();
  const app = makeApp({ clock, ai });
  await app.db.prepare('DELETE FROM calls').run();
  await app.db.prepare('DELETE FROM callers').run();
  await app.db.prepare('DELETE FROM sessions').run();
  await app.db.prepare('DELETE FROM settings').run();
  await app.db.prepare('DELETE FROM owner').run();
  await app.db.prepare('DELETE FROM rate_limit').run();
  await app.db.prepare('DELETE FROM usage_daily').run();
  await app.db.prepare('DELETE FROM greeting_clip').run();

  const owner = new OwnerClient({ app, ai });
  expect((await owner.setup()).status).toBe(201);
  expect((await owner.login()).status).toBe(200);
  return { clock, ai, app, owner };
}

function newCaller(world: World): CallerClient {
  return new CallerClient({ app: world.app, ai: world.ai });
}

// Asserts HTTP 200 and returns the body.
function ok<T>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('scenarios-misc: expected a JSON body');
  return reply.body;
}

function errorCodeOf(reply: Reply<unknown>): string | null {
  const body = reply.body as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  return typeof code === 'string' ? code : null;
}

// One spoken turn from a Whisper fixture.
function say(caller: CallerClient, t: ScriptedTranscription): Promise<Reply<CallResponse>> {
  return caller.turn(t.text, { lang: t.lang ?? null, whisperMs: t.durationMs ?? null });
}

// Writes the day's Neuron total directly, so the budget state is `low` or `spent` without
// thousands of calls. `quota_hit` stays off.
async function setNeurons(world: World, neurons: number): Promise<void> {
  await world.app.db
    .prepare(
      'INSERT INTO usage_daily (day, neurons, quota_hit) VALUES (?, ?, 0) ' +
        'ON CONFLICT (day) DO UPDATE SET neurons = excluded.neurons',
    )
    .bind(utcDay(world.clock.now()), neurons)
    .run();
}

async function neuronsToday(world: World): Promise<number | null> {
  const row = await world.app.db
    .prepare('SELECT neurons FROM usage_daily WHERE day = ?')
    .bind(utcDay(world.clock.now()))
    .first<{ neurons: number }>();
  return row === null ? null : row.neurons;
}

async function callCount(world: World): Promise<number> {
  const row = await world.app.db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return row === null ? 0 : row.n;
}

async function allCallRows(world: World): Promise<Array<Record<string, unknown>>> {
  return (await world.app.db.prepare('SELECT * FROM calls ORDER BY id').all<Record<string, unknown>>()).results;
}

interface StoredCall {
  readonly id: string;
  readonly status: string;
  readonly end_reason: string | null;
  readonly ended_at: number | null;
  readonly token_hash: unknown;
  readonly kind: string | null;
}

async function storedCall(world: World): Promise<StoredCall> {
  const row = await world.app.db
    .prepare('SELECT id, status, end_reason, ended_at, token_hash, kind FROM calls ORDER BY created_at DESC, id LIMIT 1')
    .first<StoredCall>();
  if (row === null) throw new Error('scenarios-misc: no call row');
  return row;
}

function classifierCalls(world: World): number {
  return world.ai.calls.chat.filter((c) => c.kind === 'classifier').length;
}

function checkCalls(world: World): number {
  return world.ai.calls.chat.filter((c) => c.kind === 'check').length;
}

async function onlyTrack(world: World): Promise<TrackDetail> {
  const list = ok(await world.owner.list());
  expect(list.tracks).toHaveLength(1);
  const first = list.tracks[0];
  if (first === undefined) throw new Error('scenarios-misc: no track');
  return ok(await world.owner.detail(first.id));
}

// A call that has one answered caller turn and then goes quiet: no hangup, no more requests.
async function dropAfterOneTurn(world: World, caller: CallerClient): Promise<void> {
  world.ai.script.chat(screeningClean);
  ok(await caller.start());
  ok(await caller.speechDone());
  ok(await say(caller, whisper.intro.en));
}

let w: World;

beforeEach(async () => {
  w = await makeWorld();
});

// ---------------------------------------------------------------------------
// Scenario 20: the caller drops, the sweep finishes the call
// ---------------------------------------------------------------------------

describe('scenario 20: a dropped call is finished by the sweep', () => {
  it('leaves a call alone until it has been idle for more than 2 minutes', async () => {
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    await dropAfterOneTurn(w, caller);

    // Exactly at the limit is not past it (strict comparison), and a minute short is far from it.
    w.clock.advance(ABANDON_AFTER_MS);
    await w.app.scheduled('*/5 * * * *');
    await w.app.waitIdle();

    const row = await storedCall(w);
    expect(row.status).toBe('live');
    expect(row.ended_at).toBeNull();
    expect(classifierCalls(w)).toBe(0);
    // The caller's own request still works: the call is not dead.
    ok(await caller.speechDone());
  });

  it('ends the call with hangup, classifies it once, and kills the token', async () => {
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    await dropAfterOneTurn(w, caller);
    const whisperCalls = w.ai.calls.transcribe;

    w.clock.advance(ABANDON_AFTER_MS + 1_000);
    await w.app.scheduled('*/5 * * * *');
    await w.app.waitIdle();

    const row = await storedCall(w);
    expect(row.status).toBe('done');
    expect(row.end_reason).toBe('hangup');
    expect(row.token_hash).toBeNull();
    expect(row.ended_at).not.toBeNull();
    expect(classifierCalls(w)).toBe(1);
    // The sweep never listens: it only finishes.
    expect(w.ai.calls.transcribe).toBe(whisperCalls);

    const detail = await onlyTrack(w);
    expect(detail.status).toBe('done');
    expect(detail.source).toBe('call');
    expect(detail.brief?.kind).toBe('REAL');
    expect(detail.brief?.transcript).toContain('CALLER: Hello, this is Alisher');

    // The dropped caller's token is dead now.
    expect((await caller.speechDone()).status).toBe(401);
  });

  it('is idempotent: a second run changes no row and asks the model nothing', async () => {
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    await dropAfterOneTurn(w, caller);

    w.clock.advance(ABANDON_AFTER_MS + 1_000);
    await w.app.scheduled('*/5 * * * *');
    await w.app.waitIdle();
    const rowsAfterFirst = await allCallRows(w);
    const chatAfterFirst = w.ai.calls.chat.length;
    expect(rowsAfterFirst).toHaveLength(1);

    await w.app.scheduled('*/5 * * * *');
    await w.app.waitIdle();

    expect(await allCallRows(w)).toEqual(rowsAfterFirst);
    expect(w.ai.calls.chat.length).toBe(chatAfterFirst);
    expect(classifierCalls(w)).toBe(1);
    expect(ok(await w.owner.list()).tracks).toHaveLength(1);
  });

  it('deletes a call that never had a caller turn, and a second run still finds nothing', async () => {
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    expect(await callCount(w)).toBe(1);

    w.clock.advance(ABANDON_AFTER_MS + 1_000);
    await w.app.scheduled('*/5 * * * *');
    await w.app.waitIdle();
    expect(await callCount(w)).toBe(0);

    await w.app.scheduled('*/5 * * * *');
    await w.app.waitIdle();
    expect(await callCount(w)).toBe(0);
    expect(w.ai.calls.chat).toHaveLength(0);
    expect(ok(await w.owner.list()).tracks).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Scenario 24: Check a message
// ---------------------------------------------------------------------------

describe('scenario 24: Check a message by text', () => {
  it('stores a check_message track in the owner language, with the phone withheld and no call-back', async () => {
    w.ai.script.whenAsked('check', classifierScam);

    const detail: CheckMessageResponse = ok(await w.owner.check(checkMessageScamText));

    expect(detail.status).toBe('done');
    expect(detail.source).toBe('check_message');
    expect(detail.page).toBe('default');
    expect(detail.caller).toBeNull();
    expect(detail.live).toBeNull();
    expect(detail.brief?.kind).toBe('SCAM');
    expect(detail.brief?.ownerLang).toBe('en');
    expect(detail.brief?.reason).toBe('Asked for an SMS code and said they were your bank.');
    expect(detail.brief?.phone).toEqual({ status: 'withheld' });
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.phoneTappable).toBe(false);
    expect(detail.brief?.doNotCallBack).toBe(true);
    expect(detail.lines).toHaveLength(1);
    expect(detail.lines[0]?.role).toBe('caller');

    // One model call, no Whisper, and the same track is on the tape.
    expect(checkCalls(w)).toBe(1);
    expect(w.ai.calls.transcribe).toBe(0);
    const list = ok(await w.owner.list());
    expect(list.tracks.map((t) => t.id)).toEqual([detail.id]);
    expect(list.tracks[0]?.source).toBe('check_message');
    expect(await callCount(w)).toBe(1);
  });

  it('keeps the phone withheld when the model returns a number', async () => {
    w.ai.script.whenAsked(
      'check',
      JSON.stringify({ ...JSON.parse(classifierRealRuForEnOwner), callback_number: '+992900000000' }),
    );

    const detail = ok(await w.owner.check(checkMessageRealText));

    expect(detail.brief?.kind).toBe('REAL');
    expect(detail.brief?.phone).toEqual({ status: 'withheld' });
    expect(detail.brief?.phoneTappable).toBe(false);
    expect(JSON.stringify(detail.brief?.phone)).not.toContain('992');
  });

  it('gives a SALES result the same way, with no call-back action', async () => {
    w.ai.script.whenAsked('check', classifierSales);

    const detail = ok(await w.owner.check('Big discount on a new internet plan, today only.'));

    expect(detail.brief?.kind).toBe('SALES');
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.source).toBe('check_message');
  });
});

describe('scenario 24: Check a message by voice', () => {
  it('transcribes once, stores the text as one caller line, and charges the day for Whisper', async () => {
    w.ai.script.whenAsked('check', classifierScam);

    const detail = ok(
      await w.owner.checkVoice({
        transcript: whisper.scamPressure.en.text,
        lang: 'en',
        audioMs: 10_000,
      }),
    );

    expect(detail.status).toBe('done');
    expect(detail.source).toBe('check_message');
    expect(detail.page).toBe('default');
    expect(detail.brief?.kind).toBe('SCAM');
    expect(detail.brief?.phone).toEqual({ status: 'withheld' });
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.callerLang).toBe('en');
    expect(detail.brief?.transcriptMarker).toBeNull();
    expect(detail.brief?.transcript).toContain(whisper.scamPressure.en.text);
    expect(detail.lines).toHaveLength(1);
    expect(detail.lines[0]).toMatchObject({ role: 'caller', text: whisper.scamPressure.en.text });

    expect(w.ai.calls.transcribe).toBe(1);
    expect(checkCalls(w)).toBe(1);
    expect(await neuronsToday(w)).toBeGreaterThan(0);
    expect(await callCount(w)).toBe(1);
  });

  it('marks a Tajik voice message as auto-transcribed, and keeps the brief in the owner language', async () => {
    w.ai.script.whenAsked('check', classifierScam);

    const detail = ok(
      await w.owner.checkVoice({
        transcript: whisper.scamPressure.tg.text,
        lang: 'tg',
        audioMs: 10_000,
      }),
    );

    expect(detail.brief?.callerLang).toBe('tg');
    expect(detail.brief?.ownerLang).toBe('en');
    expect(detail.brief?.transcriptMarker).toBe('auto_transcribed_check_wording');
    expect(detail.brief?.phone).toEqual({ status: 'withheld' });
  });

  it('refuses a message longer than 60 s before Whisper runs, and stores nothing', async () => {
    const reply = await w.owner.checkVoice({
      transcript: 'unused',
      audioMs: 60_001,
      skipScript: true,
    });

    expect(reply.status).toBe(413);
    expect(errorCodeOf(reply)).toBe('audio_too_long');
    expect(w.ai.calls.transcribe).toBe(0);
    expect(w.ai.calls.chat).toHaveLength(0);
    expect(await callCount(w)).toBe(0);
  });
});

describe('scenario 24: Check a message with the budget low', () => {
  it.each([
    ['low', BUDGET_LOW],
    ['spent', BUDGET_SPENT],
  ])('a %s day gives 503 for text, with Retry-After, and stores nothing', async (_name, neurons) => {
    await setNeurons(w, neurons);

    const reply = await w.owner.check(checkMessageScamText);

    expect(reply.status).toBe(503);
    expect(errorCodeOf(reply)).toBe('ai_unavailable');
    expect(reply.headers.get('Retry-After')).toBe(String(secondsToUtcMidnight(NOON)));
    expect(secondsToUtcMidnight(NOON)).toBe(SECONDS_NOON_TO_MIDNIGHT);
    expect(w.ai.calls.chat).toHaveLength(0);
    expect(w.ai.calls.transcribe).toBe(0);
    expect(await callCount(w)).toBe(0);
    expect(await neuronsToday(w)).toBe(neurons);
    expect(ok(await w.owner.list()).tracks).toHaveLength(0);
  });

  it.each([
    ['low', BUDGET_LOW],
    ['spent', BUDGET_SPENT],
  ])('a %s day gives 503 for voice before Whisper, and stores nothing', async (_name, neurons) => {
    await setNeurons(w, neurons);

    const reply = await w.owner.checkVoice({
      transcript: whisper.scamPressure.en.text,
      lang: 'en',
      audioMs: 10_000,
      skipScript: true,
    });

    expect(reply.status).toBe(503);
    expect(errorCodeOf(reply)).toBe('ai_unavailable');
    expect(reply.headers.get('Retry-After')).toBe(String(SECONDS_NOON_TO_MIDNIGHT));
    expect(w.ai.calls.transcribe).toBe(0);
    expect(w.ai.calls.chat).toHaveLength(0);
    expect(await callCount(w)).toBe(0);
    expect(await neuronsToday(w)).toBe(neurons);
  });

  it('works again on the next UTC day', async () => {
    await setNeurons(w, BUDGET_SPENT);
    expect((await w.owner.check(checkMessageScamText)).status).toBe(503);

    w.clock.set(Date.UTC(2026, 10, 16, 0, 0, 1));
    // The session from NOON lasts 12 hours (requirements US-21.8), so it ends at midnight.
    // A real owner logs in again on the next day.
    expect((await w.owner.login()).status).toBe(200);
    w.ai.script.whenAsked('check', classifierScam);

    const detail = ok(await w.owner.check(checkMessageScamText));
    expect(detail.status).toBe('done');
    expect(detail.brief?.kind).toBe('SCAM');
  });
});
