// @project worker
// W137 (worker-api design 11.3, scenarios 10, 12, 13, 14, 15, 16, 23). Red until W147 adds
// `src/worker/index.ts`.
//
// Every request goes through `makeApp(...).fetch`, so the router, the handlers, the core, the
// fake model and the real SQLite-backed D1 all take part. The caller side is `CallerClient`,
// the owner side is `OwnerClient`. Time is a fake clock. All data is invented.
//
// Scenarios:
//   10 `quota` in screening: the machine says `out_of_tape`, the call ends with an
//      UNCLASSIFIED brief and the transcript so far, and nothing loops.
//   12 Budget `low` refuses new calls and lets a call in progress finish and be classified.
//   13 The model answers invalid once: two chat calls, the second with a repair hint that
//      names a code and a field and never repeats the rejected text.
//   14 The model answers invalid twice: the fixed questions come in order, no third call.
//   15 The classifier answers invalid twice: UNCLASSIFIED, no call-back, transcript present.
//   16 Whisper fails twice: the caller is asked to repeat, and the log has an event name only.
//   23 A per-IP limit is passed mid-call: 429, the call ends once, later requests are 401.
//
// A budget state is made by writing `usage_daily` directly, because the real total takes
// thousands of calls to reach. The day key is the UTC date of the fake clock.

import { beforeEach, describe, expect, it } from 'vitest';
import type { CallResponse, ClientAction, TrackDetail } from '../../src/shared/api';
import { utcDay } from '../../src/worker/budget';
import { whisperNeurons } from '../../src/worker/neurons';
import { LIMITS, ipKey, windowStart } from '../../src/worker/rate-limit';
import type { BucketName } from '../../src/worker/rate-limit';
import { TEST_SECRETS, makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import type { Reply } from './helpers/client';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi, ScriptedTranscription } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';
import {
  classifierInvalidEmpty,
  classifierInvalidKind,
  classifierInvalidNoJson,
  classifierRealRuForEnOwner,
  classifierTruncated,
  screeningClean,
  screeningDone,
  screeningInvalidBadJson,
  screeningInvalidIntent,
  screeningInvalidNoJson,
  whisper,
} from './helpers/fixtures/ai';
import { OwnerClient } from './helpers/owner';

const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);
const MINUTE = 60_000;
const SECONDS_NOON_TO_MIDNIGHT = 12 * 3_600;

const REPLY_KEYS = ['actions', 'callToken', 'endKind', 'ended', 'page', 'retryAfterSec', 'seq', 'serverNowMs'];

// +992 90 000 0000, the number that `whisper.number.en` spells out.
const NUMBER_ZERO = '+992900000000';

// The same budget numbers as `src/worker/budget.ts`, written out so a change there fails here.
const BUDGET_LOW = 8_000;
const BUDGET_SPENT = 9_500;

const OUT_OF_TAPE: ClientAction = {
  tag: 'speak',
  say: { kind: 'template', key: 'out_of_tape', lang: 'en' },
  style: 'normal',
};

// ---------------------------------------------------------------------------
// World and small helpers
// ---------------------------------------------------------------------------

interface World {
  readonly clock: FakeClock;
  readonly ai: FakeAi;
  readonly app: App;
  readonly owner: OwnerClient;
  /** Every log line the Worker wrote. */
  readonly logs: string[];
}

type SpeakAction = Extract<ClientAction, { readonly tag: 'speak' }>;

// A fresh app on an empty database, with the owner set up and logged in.
async function makeWorld(startMs: number = NOON): Promise<World> {
  const clock = createFakeClock(startMs);
  const ai = createFakeAi();
  const logs: string[] = [];
  const app = makeApp({ clock, ai, logSink: (line) => logs.push(line) });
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
  return { clock, ai, app, owner, logs };
}

function newCaller(world: World, ip?: string): CallerClient {
  return new CallerClient({ app: world.app, ai: world.ai, ...(ip === undefined ? {} : { ip }) });
}

// Asserts HTTP 200, checks the body has exactly the documented keys, and returns it.
function ok<T extends CallResponse>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('scenarios-failures: expected a JSON body');
  expect(Object.keys(reply.body).filter((k) => k !== 'callToken' && k !== 'page').sort()).toEqual([
    'actions',
    'endKind',
    'ended',
    'retryAfterSec',
    'seq',
    'serverNowMs',
  ]);
  return reply.body;
}

// Asserts HTTP 200 and returns the body of an owner route.
function okOwner<T>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('scenarios-failures: expected a JSON body');
  return reply.body;
}

function speakActions(body: CallResponse): SpeakAction[] {
  return body.actions.filter((a): a is SpeakAction => a.tag === 'speak');
}

function label(a: SpeakAction): string {
  return a.say.kind === 'template' ? `template:${a.say.key}` : a.say.kind;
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

// A turn whose Whisper answer the test scripted itself.
function sayScripted(caller: CallerClient): Promise<Reply<CallResponse>> {
  return caller.turn('', { skipScript: true });
}

function chatKinds(world: World): Array<string | null> {
  return world.ai.calls.chat.map((c) => c.kind);
}

// The text of the user message of one recorded chat call, which holds the caller's words and
// the repair note. The system message is the same for every call of a kind.
function userMessage(world: World, index: number): string {
  const call = world.ai.calls.chat[index];
  if (call === undefined) throw new Error(`scenarios-failures: no chat call #${index}`);
  const last = call.messages[call.messages.length - 1];
  if (last === undefined || last.role !== 'user') throw new Error('scenarios-failures: no user message');
  return last.content;
}

// Writes the day's Neuron total directly. `quotaHit` stays off.
async function setNeurons(world: World, neurons: number): Promise<void> {
  await world.app.db
    .prepare(
      'INSERT INTO usage_daily (day, neurons, quota_hit) VALUES (?, ?, 0) ' +
        'ON CONFLICT (day) DO UPDATE SET neurons = excluded.neurons',
    )
    .bind(utcDay(world.clock.now()), neurons)
    .run();
}

interface Usage {
  readonly neurons: number;
  readonly quota_hit: number;
}

async function usageToday(world: World): Promise<Usage | null> {
  return world.app.db
    .prepare('SELECT neurons, quota_hit FROM usage_daily WHERE day = ?')
    .bind(utcDay(world.clock.now()))
    .first<Usage>();
}

interface StoredCall {
  readonly id: string;
  readonly status: string;
  readonly end_reason: string | null;
  readonly version: number;
  readonly ended_at: number | null;
  readonly token_hash: unknown;
  readonly kind: string | null;
}

async function storedCall(world: World): Promise<StoredCall> {
  const row = await world.app.db
    .prepare('SELECT id, status, end_reason, version, ended_at, token_hash, kind FROM calls ORDER BY created_at DESC, id LIMIT 1')
    .first<StoredCall>();
  if (row === null) throw new Error('scenarios-failures: no call row');
  return row;
}

async function callCount(world: World): Promise<number> {
  const row = await world.app.db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return row === null ? 0 : row.n;
}

async function onlyTrack(world: World): Promise<TrackDetail> {
  const list = okOwner(await world.owner.list());
  expect(list.tracks).toHaveLength(1);
  const first = list.tracks[0];
  if (first === undefined) throw new Error('scenarios-failures: no track');
  return okOwner(await world.owner.detail(first.id));
}

// The names of the events in the log lines the Worker wrote. A line that is not JSON counts as
// its own text, so a stray line cannot hide.
function logEvents(world: World): string[] {
  return world.logs.map((line) => {
    try {
      const parsed = JSON.parse(line) as { event?: unknown };
      return typeof parsed.event === 'string' ? parsed.event : line;
    } catch {
      return line;
    }
  });
}

// start, greeting played, one answered question. The call is at the first question.
async function toFirstQuestion(world: World, caller: CallerClient): Promise<CallResponse> {
  world.ai.script.chat(screeningClean);
  ok(await caller.start());
  ok(await caller.speechDone());
  return ok(await say(caller, whisper.intro.en));
}

// The whole call up to the end, with a spoken number and a confirmation. Model answers: one
// plain question, then "done". The classifier answer is scripted by the caller of this helper.
async function completeCall(world: World, caller: CallerClient): Promise<CallResponse> {
  world.ai.script.chat(screeningClean, screeningDone);
  ok(await caller.start());
  ok(await caller.speechDone());
  ok(await say(caller, whisper.intro.en));
  ok(await caller.speechDone());
  ok(await say(caller, whisper.reason.en));
  ok(await say(caller, whisper.number.en));
  ok(await caller.confirm(true));
  const end = ok(await caller.speechDone());
  await world.app.waitIdle();
  return end;
}

// Puts a bucket one request short of its limit for the caller's IP, so the next request is
// the first one over. The key is the same HMAC the router uses.
async function nearLimit(world: World, bucket: BucketName, ip: string): Promise<void> {
  const { limit, windowMs } = LIMITS[bucket];
  const key = await ipKey(ip, TEST_SECRETS.ipSalt);
  await world.app.db
    .prepare('INSERT OR REPLACE INTO rate_limit (bucket, key_hash, window_start, count) VALUES (?, ?, ?, ?)')
    .bind(bucket, key.slice().buffer, windowStart(world.clock.now(), windowMs), limit)
    .run();
}

let w: World;

beforeEach(async () => {
  w = await makeWorld();
  // Classification runs after the response, in `waitUntil`, so it is scripted by kind.
  w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
});

// ---------------------------------------------------------------------------
// Scenario 10: quota in screening
// ---------------------------------------------------------------------------

describe('scenario 10: quota in screening', () => {
  it('ends the call with out_of_tape when the model reports quota, and keeps an UNCLASSIFIED track', async () => {
    w.ai.script.chat('quota');
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    const ended = ok(await say(caller, whisper.intro.en));
    expect(ended.ended).toBe(true);
    expect(ended.endKind).toBe('out_of_tape');
    expect(ended.retryAfterSec).toBe(SECONDS_NOON_TO_MIDNIGHT);
    expect(ended.actions).toEqual([OUT_OF_TAPE]);

    await w.app.waitIdle();
    const row = await storedCall(w);
    expect(row.status).toBe('done');
    expect(row.end_reason).toBe('budget_spent');
    expect(row.token_hash).toBeNull();

    // The day is marked, and nothing asked the model again, not even for the brief.
    expect((await usageToday(w))?.quota_hit).toBe(1);
    expect(chatKinds(w)).toEqual(['screening']);

    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('UNCLASSIFIED');
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.transcript).toContain('CALLER: Hello, this is Alisher');
    expect(detail.lines.filter((l) => l.role === 'caller')).toHaveLength(1);
  });

  it('does not loop: the token is dead and a new call is told the machine is out of tape', async () => {
    w.ai.script.chat('quota');
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    await w.app.waitIdle();

    expect((await caller.speechDone()).status).toBe(401);

    const next = ok(await newCaller(w).start());
    expect(next.ended).toBe(true);
    expect(next.endKind).toBe('out_of_tape');
    expect(next.retryAfterSec).toBe(SECONDS_NOON_TO_MIDNIGHT);
    expect(next.actions).toEqual([OUT_OF_TAPE]);
    expect(await callCount(w)).toBe(1);
    expect(chatKinds(w)).toEqual(['screening']);
  });

  it('says nothing that names the cause', async () => {
    w.ai.script.chat('quota');
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    const ended = ok(await say(caller, whisper.intro.en));

    const text = JSON.stringify(ended).toLowerCase();
    for (const word of ['quota', 'budget', 'neuron', 'owner', 'allocation']) {
      expect(text).not.toContain(word);
    }
  });

  it('ends the call when Whisper reports quota, and keeps the track of the earlier turn', async () => {
    const caller = newCaller(w);
    await toFirstQuestion(w, caller);
    ok(await caller.speechDone());

    w.ai.script.transcribe('quota');
    const ended = ok(await sayScripted(caller));
    expect(ended.ended).toBe(true);
    expect(ended.endKind).toBe('out_of_tape');
    expect(ended.retryAfterSec).toBe(SECONDS_NOON_TO_MIDNIGHT);
    expect(ended.actions).toEqual([OUT_OF_TAPE]);
    await w.app.waitIdle();

    expect((await usageToday(w))?.quota_hit).toBe(1);
    expect(w.ai.calls.transcribe).toBe(2);
    // The first question only. No classifier call: the day is spent.
    expect(chatKinds(w)).toEqual(['screening']);
    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('UNCLASSIFIED');
    expect(detail.brief?.transcript).toContain('CALLER: Hello, this is Alisher');
  });

  it('leaves no track when quota ends a call before anyone spoke', async () => {
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    w.ai.script.transcribe('quota');
    const ended = ok(await sayScripted(caller));
    expect(ended.endKind).toBe('out_of_tape');
    await w.app.waitIdle();

    expect(await callCount(w)).toBe(0);
    expect(okOwner(await w.owner.list()).tracks).toEqual([]);
    expect(w.ai.calls.chat).toHaveLength(0);
  });

  it('skips Whisper and the model once the estimate is spent, and ends the call in progress', async () => {
    const caller = newCaller(w);
    await toFirstQuestion(w, caller);
    ok(await caller.speechDone());
    await setNeurons(w, BUDGET_SPENT);

    const ended = ok(await caller.turn('', { skipScript: true }));
    expect(ended.ended).toBe(true);
    expect(ended.endKind).toBe('out_of_tape');
    expect(ended.retryAfterSec).toBe(SECONDS_NOON_TO_MIDNIGHT);
    expect(ended.actions).toEqual([OUT_OF_TAPE]);
    await w.app.waitIdle();

    expect(w.ai.calls.transcribe).toBe(1);
    expect(chatKinds(w)).toEqual(['screening']);
    const row = await storedCall(w);
    expect(row.end_reason).toBe('budget_spent');
    expect((await onlyTrack(w)).brief?.kind).toBe('UNCLASSIFIED');
  });
});

// ---------------------------------------------------------------------------
// Scenario 12: budget low
// ---------------------------------------------------------------------------

describe('scenario 12: budget low', () => {
  it.each([
    [BUDGET_LOW - 1, false],
    [BUDGET_LOW, true],
    [BUDGET_SPENT - 1, true],
    [BUDGET_SPENT, true],
  ] as const)('with %i Neurons spent, a new call is refused: %s', async (neurons, refused) => {
    await setNeurons(w, neurons);
    const started = ok(await newCaller(w).start());

    expect(Object.keys(started).sort()).toEqual(REPLY_KEYS);
    expect(started.ended).toBe(refused);
    if (refused) {
      expect(started.endKind).toBe('out_of_tape');
      expect(started.retryAfterSec).toBe(SECONDS_NOON_TO_MIDNIGHT);
      expect(started.actions).toEqual([OUT_OF_TAPE]);
      expect(await callCount(w)).toBe(0);
    } else {
      expect(started.endKind).toBeNull();
      expect(started.retryAfterSec).toBeNull();
      expect(await callCount(w)).toBe(1);
    }
    expect(w.ai.calls.transcribe).toBe(0);
    expect(w.ai.calls.chat).toHaveLength(0);
  });

  it('accepts calls again on the next UTC day', async () => {
    await setNeurons(w, BUDGET_SPENT);
    expect(ok(await newCaller(w).start()).endKind).toBe('out_of_tape');

    w.clock.advance(12 * 60 * MINUTE);
    const started = ok(await newCaller(w).start());
    expect(started.ended).toBe(false);
    expect(started.endKind).toBeNull();
    expect(await callCount(w)).toBe(1);
  });

  it('lets a call in progress finish and be classified, while a new call is refused', async () => {
    const caller = newCaller(w);
    w.ai.script.chat(screeningClean, screeningDone);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    ok(await caller.speechDone());

    await setNeurons(w, BUDGET_LOW);

    // A second caller is refused, and nothing is stored or asked of the models for it.
    const transcribeBefore = w.ai.calls.transcribe;
    const chatBefore = w.ai.calls.chat.length;
    const refused = ok(await newCaller(w, '203.0.113.50').start());
    expect(refused.ended).toBe(true);
    expect(refused.endKind).toBe('out_of_tape');
    expect(await callCount(w)).toBe(1);
    expect(w.ai.calls.transcribe).toBe(transcribeBefore);
    expect(w.ai.calls.chat).toHaveLength(chatBefore);

    // The first call goes on: Whisper and the model still answer.
    const numberQuestion = ok(await say(caller, whisper.reason.en));
    expect(numberQuestion.ended).toBe(false);
    expect(speakActions(numberQuestion).map(label)).toEqual(['template:ask_number']);
    ok(await say(caller, whisper.number.en));
    ok(await caller.confirm(true));
    const end = ok(await caller.speechDone());
    expect(end.ended).toBe(true);
    expect(end.endKind).toBe('done');
    await w.app.waitIdle();

    // The brief was written by the model, because `low` is not `spent`.
    expect(chatKinds(w)).toEqual(['screening', 'screening', 'classifier']);
    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('REAL');
    expect(detail.brief?.phone).toEqual({ status: 'confirmed', e164: NUMBER_ZERO });
    expect(detail.brief?.callbackAllowed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Scenario 13: the model answers invalid once
// ---------------------------------------------------------------------------

describe('scenario 13: model output invalid once', () => {
  it.each([
    ['no JSON', screeningInvalidNoJson, 'code: bad_json', 'I would ask which company'],
    ['cut-off JSON', screeningInvalidBadJson, 'code: bad_json', '"done":false,'],
    ['an unknown intent', screeningInvalidIntent, 'code: bad_shape, field: intent', 'accuse'],
  ] as const)(
    'asks twice for %s, and the repair note names a code and no previous text',
    async (_name, invalid, note, rejectedText) => {
      w.ai.script.chat(invalid, screeningClean);
      const caller = newCaller(w);
      ok(await caller.start());
      ok(await caller.speechDone());

      const asked = ok(await say(caller, whisper.intro.en));

      // The caller hears the valid second answer, and the first was never spoken.
      expect(asked.actions).toEqual([
        {
          tag: 'speak',
          say: expect.objectContaining({ kind: 'generated', text: 'Which company is this?', lang: 'en' }),
          style: 'normal',
        },
      ]);
      expect(chatKinds(w)).toEqual(['screening', 'screening']);

      const first = userMessage(w, 0);
      const second = userMessage(w, 1);
      expect(first).not.toContain('was rejected');
      expect(second).toContain('Your previous answer was rejected');
      expect(second).toContain(note);
      // The system message may use the same words ("Never accuse"), so only the user message
      // is checked. It is where a repeated answer would appear.
      expect(second).not.toContain(rejectedText);
    },
  );

  it('counts one question for the turn, not two', async () => {
    w.ai.script.chat(screeningInvalidNoJson, screeningClean, screeningClean);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    ok(await caller.speechDone());
    ok(await say(caller, whisper.reason.en));

    // Three chat calls for two turns: one repair, one plain.
    expect(chatKinds(w)).toEqual(['screening', 'screening', 'screening']);
    const row = await w.app.db.prepare('SELECT state_json FROM calls').first<{ state_json: string }>();
    const state = JSON.parse(row?.state_json ?? '{}') as { data?: { questionsAsked?: number } };
    expect(state.data?.questionsAsked).toBe(2);
  });

  it('treats an unavailable model like invalid output: one repair, then the answer', async () => {
    w.ai.script.chat('unavailable', screeningClean);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    const asked = ok(await say(caller, whisper.intro.en));
    expect(speakActions(asked).map(label)).toEqual(['generated']);
    expect(chatKinds(w)).toEqual(['screening', 'screening']);
    expect(userMessage(w, 1)).toContain('Your previous answer was rejected');
  });
});

// ---------------------------------------------------------------------------
// Scenario 14: the model answers invalid twice
// ---------------------------------------------------------------------------

describe('scenario 14: model output invalid twice', () => {
  it('asks the fixed questions in order and never makes a third call for a turn', async () => {
    // Sticky, so a third call would be counted instead of failing the fake.
    w.ai.script.whenAsked('screening', screeningInvalidNoJson);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    const first = ok(await say(caller, whisper.intro.en));
    expect(first.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'ask_who', lang: 'en' }, style: 'normal' },
    ]);
    expect(w.ai.calls.chat).toHaveLength(2);

    ok(await caller.speechDone());
    const second = ok(await say(caller, whisper.reason.en));
    expect(second.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'ask_reason', lang: 'en' }, style: 'normal' },
    ]);
    expect(w.ai.calls.chat).toHaveLength(4);

    ok(await caller.speechDone());
    const third = ok(await say(caller, whisper.intro.en));
    expect(third.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'ask_more', lang: 'en' }, style: 'normal' },
    ]);
    expect(w.ai.calls.chat).toHaveLength(6);

    // The fixed questions are used up, so the next turn goes to the number question.
    ok(await caller.speechDone());
    const fourth = ok(await say(caller, whisper.reason.en));
    expect(fourth.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'ask_number', lang: 'en' }, style: 'normal' },
      { tag: 'listen' },
      { tag: 'show_keypad' },
    ]);
    expect(w.ai.calls.chat).toHaveLength(8);
    expect(chatKinds(w).every((k) => k === 'screening')).toBe(true);
  });

  it('stores the fixed lines as template keys, and decides nothing about the call', async () => {
    w.ai.script.whenAsked('screening', screeningInvalidIntent);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    ok(await caller.speechDone());
    ok(await say(caller, whisper.reason.en));
    ok(await caller.hangup());
    await w.app.waitIdle();

    const detail = await onlyTrack(w);
    const machine = detail.lines.flatMap((l) =>
      l.role === 'machine' ? [l.say.kind === 'template' ? l.say.key : l.say.kind] : [],
    );
    expect(machine).toEqual(['greeting', 'ask_who', 'ask_reason']);
    // The fallback never chose a type. The brief comes from the classifier, as for any call.
    expect(chatKinds(w)).toEqual(['screening', 'screening', 'screening', 'screening', 'classifier']);
    expect(detail.brief?.kind).toBe('REAL');
  });

  it('uses the fixed questions of the call language', async () => {
    w.ai.script.whenAsked('screening', screeningInvalidNoJson);
    const caller = newCaller(w);
    ok(await caller.start({ lang: 'ru' }));
    ok(await caller.speechDone());

    const asked = ok(await say(caller, whisper.intro.ru));
    expect(asked.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'ask_who', lang: 'ru' }, style: 'normal' },
    ]);
    expect(w.ai.calls.chat).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Scenario 15: the classifier answers invalid twice
// ---------------------------------------------------------------------------

describe('scenario 15: classifier output invalid twice', () => {
  it.each([
    ['an unknown kind', classifierInvalidKind, 'MAYBE'],
    ['cut-off JSON', classifierTruncated, 'Said the account was blocked'],
    ['no JSON', classifierInvalidNoJson, 'looks like a scam'],
    ['an empty answer', classifierInvalidEmpty, null],
  ] as const)(
    'writes an UNCLASSIFIED brief after %s twice, with no call-back and the transcript',
    async (_name, invalid, rejectedText) => {
      w.ai.script.whenAsked('classifier', invalid);
      const caller = newCaller(w);
      await completeCall(w, caller);

      // One request and one repair, never a third call.
      expect(chatKinds(w)).toEqual(['screening', 'screening', 'classifier', 'classifier']);
      expect(userMessage(w, 2)).not.toContain('was rejected');
      expect(userMessage(w, 3)).toContain('Your previous answer was rejected');
      if (rejectedText !== null) expect(userMessage(w, 3)).not.toContain(rejectedText);

      const detail = await onlyTrack(w);
      expect(detail.status).toBe('done');
      const brief = detail.brief;
      if (brief === null) throw new Error('expected a brief');
      expect(brief.kind).toBe('UNCLASSIFIED');
      expect(brief.reasonKey).toBe('could_not_classify');
      expect(brief.reason).toBeNull();
      expect(brief.summary).toBeNull();
      expect(brief.confidence).toBeNull();
      expect(brief.callbackAllowed).toBe(false);
      expect(brief.phoneTappable).toBe(false);
      expect(brief.doNotCallBack).toBe(false);
      expect(brief.reasonFirst).toBe(false);

      // The number the caller confirmed is still on the row, but nothing offers to dial it.
      expect(brief.phone).toEqual({ status: 'confirmed', e164: NUMBER_ZERO });
      expect(brief.transcript).toContain('CALLER: Hello, this is Alisher');
      expect(brief.transcript).toContain('MACHINE: ');
      expect(detail.lines.length).toBeGreaterThan(0);

      // The deck can filter for it.
      const unclassified = okOwner(await w.owner.list({ kind: 'UNCLASSIFIED' }));
      expect(unclassified.tracks.map((t) => t.id)).toEqual([detail.id]);
      expect(okOwner(await w.owner.list({ kind: 'REAL' })).tracks).toEqual([]);
      expect(okOwner(await w.owner.list({ kind: 'SCAM' })).tracks).toEqual([]);
    },
  );

  it('does not repair when the classifier is unavailable: one call, then UNCLASSIFIED', async () => {
    w.ai.script.whenAsked('classifier', 'unavailable');
    await completeCall(w, newCaller(w));

    expect(chatKinds(w)).toEqual(['screening', 'screening', 'classifier']);
    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('UNCLASSIFIED');
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect((await usageToday(w))?.quota_hit ?? 0).toBe(0);
  });

  it('marks the day when the classifier reports quota, and still stores the track', async () => {
    w.ai.script.whenAsked('classifier', 'quota');
    await completeCall(w, newCaller(w));

    expect(chatKinds(w)).toEqual(['screening', 'screening', 'classifier']);
    expect((await usageToday(w))?.quota_hit).toBe(1);
    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('UNCLASSIFIED');
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.transcript).toContain('CALLER: Hello, this is Alisher');
  });

  it('never reports REAL or SCAM on its own, even when the caller left a number', async () => {
    w.ai.script.whenAsked('classifier', classifierInvalidKind);
    await completeCall(w, newCaller(w));

    const list = okOwner(await w.owner.list());
    expect(list.tracks.map((t) => t.brief?.kind)).toEqual(['UNCLASSIFIED']);
    const row = await storedCall(w);
    expect(row.kind).toBe('UNCLASSIFIED');
  });
});

// ---------------------------------------------------------------------------
// Scenario 16: Whisper fails twice
// ---------------------------------------------------------------------------

describe('scenario 16: Whisper failing', () => {
  it('asks the caller to repeat after two failed attempts, and logs the event name only', async () => {
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    w.ai.script.transcribe('unavailable', 'unavailable');
    const reply = ok(await sayScripted(caller));

    expect(reply.ended).toBe(false);
    expect(reply.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'didnt_catch', lang: 'en' }, style: 'normal' },
      { tag: 'listen' },
    ]);
    // One request and one retry, no model call.
    expect(w.ai.calls.transcribe).toBe(2);
    expect(w.ai.calls.chat).toHaveLength(0);

    const events = logEvents(w);
    expect(events).toContain('whisper_failed');
    expect(events.filter((e) => e === 'whisper_failed')).toHaveLength(1);
    // The log holds event names and counts only.
    for (const line of w.logs) {
      expect(line).not.toContain(caller.token ?? 'no-token');
      expect(line).not.toContain('Alisher');
      expect(line).not.toContain('203.0.113');
    }

    // Both failed attempts cost Neurons.
    expect((await usageToday(w))?.neurons).toBeCloseTo(2 * whisperNeurons(5_000), 5);
  });

  it('retries once, and a second attempt that works is a normal turn', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    w.ai.script.transcribe('unavailable');
    const reply = ok(await say(caller, whisper.intro.en));

    expect(speakActions(reply).map(label)).toEqual(['generated']);
    expect(w.ai.calls.transcribe).toBe(2);
    expect(logEvents(w)).not.toContain('whisper_failed');
  });

  it('moves on with the next fixed question when a second request fails the same way', async () => {
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    w.ai.script.transcribe('unavailable', 'unavailable', 'unavailable', 'unavailable');
    const first = ok(await sayScripted(caller));
    expect(speakActions(first).map(label)).toEqual(['template:didnt_catch']);

    const second = ok(await sayScripted(caller));
    expect(second.ended).toBe(false);
    expect(second.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'ask_who', lang: 'en' }, style: 'normal' },
    ]);
    expect(w.ai.calls.transcribe).toBe(4);
    expect(w.ai.calls.chat).toHaveLength(0);
    expect(logEvents(w).filter((e) => e === 'whisper_failed')).toHaveLength(2);
  });

  it('does not treat a bad Whisper answer as a verdict or an end of the call', async () => {
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    w.ai.script.transcribe('bad_response');
    const reply = ok(await sayScripted(caller));
    expect(reply.ended).toBe(false);
    expect(reply.endKind).toBeNull();
    expect(reply.retryAfterSec).toBeNull();
    // `bad_response` is not retried like `unavailable`: one attempt, no quota mark.
    expect(w.ai.calls.transcribe).toBe(1);
    expect((await usageToday(w))?.quota_hit ?? 0).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Scenario 23: a rate limit is passed mid-call
// ---------------------------------------------------------------------------

describe('scenario 23: rate limit mid-call', () => {
  const IP = '203.0.113.7';

  it('answers 429 with Retry-After, ends the call once, and later requests are 401', async () => {
    const caller = newCaller(w, IP);
    await toFirstQuestion(w, caller);
    await nearLimit(w, 'call_event', IP);

    const over = await caller.speechDone();
    expect(over.status).toBe(429);
    expect(errorCodeOf(over)).toBe('rate_limited');
    const retry = Number(over.headers.get('Retry-After'));
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(600);
    await w.app.waitIdle();

    // The call ended, with an UNCLASSIFIED brief and no model call for it.
    const ended = await storedCall(w);
    expect(ended.status).toBe('done');
    expect(ended.end_reason).toBe('rate_limited');
    expect(ended.token_hash).toBeNull();
    expect(ended.ended_at).toBe(NOON);
    expect(chatKinds(w)).toEqual(['screening']);
    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('UNCLASSIFIED');
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.transcript).toContain('CALLER: Hello, this is Alisher');

    // A second request in the same window is refused again and changes nothing.
    w.clock.advance(1_000);
    const again = await caller.speechDone();
    expect(again.status).toBe(429);
    await w.app.waitIdle();
    const after = await storedCall(w);
    expect(after.version).toBe(ended.version);
    expect(after.ended_at).toBe(ended.ended_at);
    expect(after.end_reason).toBe('rate_limited');
    expect(chatKinds(w)).toEqual(['screening']);

    // Another IP is not limited, and the token is already dead for it.
    if (caller.token === null) throw new Error('scenarios-failures: no call token');
    const elsewhere = newCaller(w, '203.0.113.99');
    const dead = await elsewhere.speechDone({ token: caller.token, seq: caller.seq });
    expect(dead.status).toBe(401);

    // In the next window the same IP reaches the handler, which says 401.
    w.clock.advance(10 * MINUTE);
    expect((await caller.speechDone()).status).toBe(401);
    expect(await callCount(w)).toBe(1);
  });

  it('works the same way on the turn limit, and never reaches Whisper', async () => {
    const caller = newCaller(w, IP);
    await toFirstQuestion(w, caller);
    ok(await caller.speechDone());
    await nearLimit(w, 'call_turn', IP);

    const transcribeBefore = w.ai.calls.transcribe;
    const over = await sayScripted(caller);
    expect(over.status).toBe(429);
    expect(errorCodeOf(over)).toBe('rate_limited');
    expect(Number(over.headers.get('Retry-After'))).toBeGreaterThan(0);
    await w.app.waitIdle();

    expect(w.ai.calls.transcribe).toBe(transcribeBefore);
    const ended = await storedCall(w);
    expect(ended.status).toBe('done');
    expect(ended.end_reason).toBe('rate_limited');
    expect(chatKinds(w)).toEqual(['screening']);
    expect((await onlyTrack(w)).brief?.kind).toBe('UNCLASSIFIED');

    w.clock.advance(10 * MINUTE);
    expect((await caller.speechDone()).status).toBe(401);
  });

  it('does not end a call while the count is at the limit and not over it', async () => {
    const caller = newCaller(w, IP);
    await toFirstQuestion(w, caller);

    // `nearLimit` leaves the count at the limit, so the next request is the first one over.
    // Here the counter is one lower, so that request is the last allowed one.
    const { limit, windowMs } = LIMITS.call_event;
    const key = await ipKey(IP, TEST_SECRETS.ipSalt);
    await w.app.db
      .prepare('INSERT OR REPLACE INTO rate_limit (bucket, key_hash, window_start, count) VALUES (?, ?, ?, ?)')
      .bind('call_event', key.slice().buffer, windowStart(w.clock.now(), windowMs), limit - 1)
      .run();

    const allowed = ok(await caller.speechDone());
    expect(allowed.ended).toBe(false);
    expect(allowed.actions).toEqual([{ tag: 'listen' }]);
    await w.app.waitIdle();
    expect((await storedCall(w)).status).toBe('live');
  });

  it('leaves the owner side alone while a caller is limited', async () => {
    const caller = newCaller(w, IP);
    await toFirstQuestion(w, caller);
    await nearLimit(w, 'call_event', IP);
    expect((await caller.speechDone()).status).toBe(429);
    await w.app.waitIdle();

    expect((await w.owner.list()).status).toBe(200);
    expect((await w.owner.settings()).status).toBe(200);
  });
});
