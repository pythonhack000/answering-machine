// @project worker
// W134 (worker-api design 11.3, scenarios 1, 3, 9, 18, 19, 21, 22). Red until W147 adds
// `src/worker/index.ts`.
//
// Every request goes through `makeApp(...).fetch`, so the router, the handlers, the core, the
// fake model and the real SQLite-backed D1 all take part. The caller side is `CallerClient`,
// the owner side is `OwnerClient`. Time is a fake clock. All data is invented.
//
// Scenarios:
//   1  Happy REAL call in Russian: greeting, two questions, spoken number, read-back, yes.
//   3  A SCAM assessment starts Haunt only after at least one question, above the threshold,
//      and only when the owner allows it.
//   9  Quiet hours change no spoken line and make the brief not urgent.
//   18 Typed digits beat spoken digits.
//   19 Number refused, by event and by voice.
//   21 Hangup before any caller turn deletes the row.
//   22 `?from=page100` changes the stored page, greeting kind and prompt context, nothing else.
//
// The model script of a call is a queue (`script.chat(...)`): screening answers in order, then
// the classifier by `whenAsked('classifier', ...)`, because classification runs after the
// response, in `waitUntil`.

import { beforeEach, describe, expect, it } from 'vitest';
import type { Lang } from '../../src/core';
import type { CallResponse, ClientAction, PutSettingsRequest, TrackDetail } from '../../src/shared/api';
import { makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import type { Reply, StartOptions } from './helpers/client';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi, ScriptedTranscription } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';
import {
  classifierRealRuForEnOwner,
  screeningClean,
  screeningCleanRu,
  screeningDone,
  screeningRealHigh,
  screeningScamAbove,
  screeningScamAtThreshold,
  screeningScamBelow,
  whisper,
} from './helpers/fixtures/ai';
import { OwnerClient } from './helpers/owner';

const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);
const LATE_EVENING = Date.UTC(2026, 10, 15, 23, 30, 0);
const ONE_MINUTE = 60_000;

const REPLY_KEYS = ['actions', 'endKind', 'ended', 'retryAfterSec', 'seq', 'serverNowMs'];

// The number the spoken fixtures say, and a close one that differs in the last digit.
const NUMBER_ZERO = '+992900000000';
const NUMBER_SEVEN = '+992900000007';
const TYPED_ZERO = '+992 90 000 0000';
const TYPED_SEVEN = '+992 90 000 0007';

// A REAL answer that asks for an urgent call back, for the quiet hours scenario.
const REAL_URGENT = JSON.stringify({
  kind: 'REAL',
  confidence: 0.9,
  reason: 'Asked about the listing and said it was urgent.',
  summary: 'Saw the listing. Needs an answer today.',
  caller_name: null,
  callback_number: null,
  number_refused: false,
  ticks: ['urgent'],
  claims_real: false,
  caller_lang: 'en',
});

// ---------------------------------------------------------------------------
// World and small helpers
// ---------------------------------------------------------------------------

interface World {
  readonly clock: FakeClock;
  readonly ai: FakeAi;
  readonly app: App;
  readonly owner: OwnerClient;
}

type Actions = CallResponse['actions'];
type SpeakAction = Extract<ClientAction, { readonly tag: 'speak' }>;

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

function newCaller(w: World): CallerClient {
  return new CallerClient({ app: w.app, ai: w.ai });
}

// Asserts HTTP 200 and returns the parsed body.
function ok<T>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('scenarios-screening: expected a JSON body');
  return reply.body;
}

// Records the actions of a successful reply and checks the body has exactly the documented keys.
function record<T extends CallResponse>(steps: Actions[], reply: Reply<T>): T {
  const body = ok(reply);
  expect(Object.keys(body).filter((k) => k !== 'callToken' && k !== 'page').sort()).toEqual(REPLY_KEYS);
  steps.push(body.actions);
  return body;
}

function speakActions(body: CallResponse): SpeakAction[] {
  return body.actions.filter((a): a is SpeakAction => a.tag === 'speak');
}

function label(a: SpeakAction): string {
  return a.say.kind === 'template' ? `template:${a.say.key}` : a.say.kind;
}

function styles(body: CallResponse): string[] {
  return speakActions(body).map((a) => a.style);
}

// One spoken turn from a Whisper fixture.
function say(
  caller: CallerClient,
  w: ScriptedTranscription,
  audioMs?: number,
): Promise<Reply<CallResponse>> {
  return caller.turn(w.text, {
    lang: w.lang ?? null,
    whisperMs: w.durationMs ?? null,
    ...(audioMs === undefined ? {} : { audioMs }),
  });
}

async function updateSettings(w: World, patch: Partial<PutSettingsRequest>): Promise<void> {
  const current = ok(await w.owner.settings());
  const body: PutSettingsRequest = {
    ownerLang: current.ownerLang,
    defaultRule: current.defaultRule,
    hauntEnabled: current.hauntEnabled,
    quietHours: current.quietHours,
    defaultCountry: current.defaultCountry,
    ...patch,
  };
  ok(await w.owner.settings(body));
}

// start, greeting played, two answered questions. The second model answer says "done", so the
// call is at the number question when this returns.
async function toNumberQuestion(
  w: World,
  caller: CallerClient,
  steps: Actions[],
  start: StartOptions = {},
): Promise<CallResponse> {
  w.ai.script.chat(screeningClean, screeningDone);
  record(steps, await caller.start(start));
  record(steps, await caller.speechDone());
  record(steps, await say(caller, whisper.intro.en));
  record(steps, await caller.speechDone());
  return record(steps, await say(caller, whisper.reason.en));
}

// The whole happy call in English. Returns the actions of every step, in order.
async function standardCall(
  w: World,
  caller: CallerClient,
  start: StartOptions = {},
): Promise<Actions[]> {
  const steps: Actions[] = [];
  await toNumberQuestion(w, caller, steps, start);
  record(steps, await say(caller, whisper.number.en));
  record(steps, await caller.confirm(true));
  const end = record(steps, await caller.speechDone());
  expect(end.ended).toBe(true);
  await w.app.waitIdle();
  return steps;
}

async function onlyTrack(w: World): Promise<TrackDetail> {
  const list = ok(await w.owner.list());
  expect(list.tracks).toHaveLength(1);
  const first = list.tracks[0];
  if (first === undefined) throw new Error('scenarios-screening: no track');
  return ok(await w.owner.detail(first.id));
}

async function callCount(w: World): Promise<number> {
  const row = await w.app.db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return row === null ? 0 : row.n;
}

interface StoredCall {
  readonly page: string;
  readonly ctx_json: string;
  readonly phone_e164: string | null;
  readonly phone_status: string;
  readonly status: string;
}

async function storedCalls(w: World): Promise<StoredCall[]> {
  const rows = await w.app.db
    .prepare('SELECT page, ctx_json, phone_e164, phone_status, status FROM calls ORDER BY created_at, id')
    .all<StoredCall>();
  return rows.results;
}

function greetingKindOf(ctxJson: string): string {
  const ctx = JSON.parse(ctxJson) as { greeting?: { kind?: unknown } };
  return String(ctx.greeting?.kind);
}

let w: World;

beforeEach(async () => {
  w = await makeWorld();
});

// ---------------------------------------------------------------------------
// Scenario 1
// ---------------------------------------------------------------------------

describe('scenario 1: happy REAL call in Russian', () => {
  it('walks greeting, questions, spoken number, read-back and confirmation', async () => {
    w.ai.script.chat(screeningCleanRu, screeningDone);
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    const steps: Actions[] = [];

    const started = record(steps, await caller.start({ lang: 'ru' }));
    expect(started.seq).toBe(1);
    expect(started.ended).toBe(false);
    expect(started.endKind).toBeNull();
    expect(started.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'ru' }, style: 'normal' },
    ]);

    const listening = record(steps, await caller.speechDone());
    expect(listening.seq).toBe(2);
    expect(listening.actions).toEqual([{ tag: 'listen' }]);

    const question = record(steps, await say(caller, whisper.intro.ru));
    expect(question.actions).toEqual([
      {
        tag: 'speak',
        say: expect.objectContaining({ kind: 'generated', lang: 'ru' }),
        style: 'normal',
      },
    ]);

    record(steps, await caller.speechDone());

    const numberQuestion = record(steps, await say(caller, whisper.reason.ru));
    expect(numberQuestion.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'ask_number', lang: 'ru' }, style: 'normal' },
      { tag: 'listen' },
      { tag: 'show_keypad' },
    ]);

    const readback = record(steps, await say(caller, whisper.number.ru));
    expect(readback.actions).toEqual([
      {
        tag: 'readback',
        number: NUMBER_ZERO,
        spoken: expect.stringMatching(/^плюс /),
        display: TYPED_ZERO,
        chunks: ['992', '90', '000', '0000'],
        lang: 'ru',
      },
    ]);

    const confirmed = record(steps, await caller.confirm(true));
    expect(confirmed.ended).toBe(false);
    expect(confirmed.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'closing', lang: 'ru' }, style: 'normal' },
    ]);

    const end = record(steps, await caller.speechDone());
    expect(end.ended).toBe(true);
    expect(end.endKind).toBe('done');
    expect(end.actions).toEqual([]);

    // The call never sounded possessed.
    for (const actions of steps) {
      for (const action of actions) {
        if (action.tag === 'speak') expect(action.style).toBe('normal');
      }
    }

    // The token is dead once the call is over.
    expect((await caller.speechDone()).status).toBe(401);

    await w.app.waitIdle();

    // Whisper three times, the model twice for questions and once for the brief.
    expect(w.ai.calls.transcribe).toBe(3);
    expect(w.ai.calls.chat.map((c) => c.kind)).toEqual(['screening', 'screening', 'classifier']);

    const detail = await onlyTrack(w);
    expect(detail.status).toBe('done');
    expect(detail.source).toBe('call');
    expect(detail.page).toBe('default');
    expect(detail.caller).toBeNull();
    expect(detail.flags).toEqual([]);

    const brief = detail.brief;
    if (brief === null) throw new Error('expected a brief');
    expect(brief.kind).toBe('REAL');
    expect(brief.confidence).toBe(0.92);
    expect(brief.callerLang).toBe('ru');
    expect(brief.ownerLang).toBe('en');
    expect(brief.summary).toContain('Saw the listing');
    expect(brief.phone).toEqual({ status: 'confirmed', e164: NUMBER_ZERO });
    expect(brief.callbackAllowed).toBe(true);
    expect(brief.phoneTappable).toBe(true);
    expect(brief.doNotCallBack).toBe(false);
    expect(brief.transcriptMarker).toBeNull();
    expect(brief.haunted).toBe(false);

    // The spoken digits were scrubbed when the line was written (D6).
    expect(brief.transcript).toContain('[number]');
    expect(brief.transcript).not.toContain('девять');
    expect(brief.transcript).not.toContain('ноль');

    const machine = detail.lines.flatMap((l) =>
      l.role === 'machine' ? [l.say.kind === 'template' ? l.say.key : l.say.kind] : [],
    );
    expect(machine).toEqual(['greeting', 'generated', 'ask_number', 'closing']);
    expect(detail.lines.filter((l) => l.role === 'caller')).toHaveLength(3);

    const row = (await storedCalls(w))[0];
    expect(row?.phone_e164).toBe(NUMBER_ZERO);
    expect(row?.phone_status).toBe('confirmed');
    expect(row?.status).toBe('done');
  });
});

// ---------------------------------------------------------------------------
// Scenario 3
// ---------------------------------------------------------------------------

// start, greeting played, then two answered turns. Each model answer is one screening answer.
async function twoTurns(
  world: World,
  caller: CallerClient,
  first: string,
  second: string,
): Promise<{ readonly first: CallResponse; readonly second: CallResponse }> {
  world.ai.script.chat(first, second);
  ok(await caller.start());
  ok(await caller.speechDone());
  const one = ok(await say(caller, whisper.intro.en));
  ok(await caller.speechDone());
  const two = ok(await say(caller, whisper.reason.en));
  return { first: one, second: two };
}

async function livePhase(world: World): Promise<string | undefined> {
  const live = ok(await world.owner.live());
  expect(live.calls).toHaveLength(1);
  return live.calls[0]?.live?.phase;
}

describe('scenario 3: Haunt only after a question and only when allowed', () => {
  it('does not start Haunt on the first turn, even for a confident SCAM assessment', async () => {
    const { first } = await twoTurns(w, newCaller(w), screeningScamAbove, screeningClean);
    expect(first.actions).toEqual([
      { tag: 'speak', say: expect.objectContaining({ kind: 'generated' }), style: 'normal' },
    ]);
  });

  it('starts Haunt on the second turn when the SCAM assessment is above the threshold', async () => {
    const { first, second } = await twoTurns(w, newCaller(w), screeningClean, screeningScamAbove);
    expect(styles(first)).toEqual(['normal']);

    expect(second.ended).toBe(false);
    expect(second.actions).toEqual([
      { tag: 'speak', say: expect.objectContaining({ kind: 'stall', lang: 'en' }), style: 'possessed' },
    ]);
    // The first Haunt line is a template, so it costs no model call.
    expect(w.ai.calls.chat).toHaveLength(2);

    expect(await livePhase(w)).toBe('haunt');
    const live = ok(await w.owner.live());
    expect(live.calls[0]?.live?.hauntStartedAtMs).toBe(w.clock.now());
  });

  it('starts Haunt at exactly the threshold', async () => {
    const { second } = await twoTurns(w, newCaller(w), screeningClean, screeningScamAtThreshold);
    expect(speakActions(second).map(label)).toEqual(['stall']);
    expect(await livePhase(w)).toBe('haunt');
  });

  it.each([
    ['a SCAM assessment below the threshold', screeningScamBelow],
    ['a confident REAL assessment', screeningRealHigh],
    ['no assessment', screeningClean],
  ])('does not start Haunt on %s', async (_name, answer) => {
    const { second } = await twoTurns(w, newCaller(w), screeningClean, answer);
    expect(speakActions(second).map(label)).toEqual(['generated']);
    expect(styles(second)).toEqual(['normal']);
    expect(await livePhase(w)).toBe('screening');
  });

  it('does not start Haunt when the owner has switched Haunt off', async () => {
    await updateSettings(w, { hauntEnabled: false });
    const { second } = await twoTurns(w, newCaller(w), screeningClean, screeningScamAbove);
    expect(speakActions(second).map(label)).toEqual(['generated']);
    expect(styles(second)).toEqual(['normal']);
    expect(await livePhase(w)).toBe('screening');
  });

  it('with the owner rule set to Haunt, still waits for one question', async () => {
    await updateSettings(w, { defaultRule: 'haunt' });
    const { first, second } = await twoTurns(w, newCaller(w), screeningClean, screeningClean);
    expect(speakActions(first).map(label)).toEqual(['generated']);
    expect(styles(first)).toEqual(['normal']);
    expect(speakActions(second).map(label)).toEqual(['stall']);
    expect(styles(second)).toEqual(['possessed']);
    expect(await livePhase(w)).toBe('haunt');
  });
});

// ---------------------------------------------------------------------------
// Scenario 9
// ---------------------------------------------------------------------------

describe('scenario 9: quiet hours', () => {
  it('changes no spoken line and marks the message not urgent', async () => {
    await updateSettings(w, { quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } });
    w.ai.script.whenAsked('classifier', REAL_URGENT);

    const day = await standardCall(w, newCaller(w));

    w.clock.set(LATE_EVENING);
    const night = await standardCall(w, newCaller(w));

    // The caller hears and is offered exactly the same.
    expect(night).toEqual(day);

    const list = ok(await w.owner.list());
    expect(list.tracks).toHaveLength(2);
    const [earlier, later] = [...list.tracks].sort((a, b) => a.createdAt - b.createdAt);
    if (earlier === undefined || later === undefined) throw new Error('expected two tracks');

    const dayBrief = ok(await w.owner.detail(earlier.id)).brief;
    const nightBrief = ok(await w.owner.detail(later.id)).brief;
    if (dayBrief === null || nightBrief === null) throw new Error('expected two briefs');

    expect(dayBrief.kind).toBe('REAL');
    expect(dayBrief.urgent).toBe(true);
    expect(dayBrief.ticks).toContain('urgent');

    expect(nightBrief.kind).toBe('REAL');
    expect(nightBrief.urgent).toBe(false);
    expect(nightBrief.ticks).not.toContain('urgent');
  });
});

// ---------------------------------------------------------------------------
// Scenario 18
// ---------------------------------------------------------------------------

describe('scenario 18: typed digits beat spoken digits', () => {
  it('replaces a spoken number with the typed one at the read-back', async () => {
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    const steps: Actions[] = [];
    await toNumberQuestion(w, caller, steps);

    const spoken = record(steps, await say(caller, whisper.numberWrong.en));
    expect(spoken.actions).toEqual([expect.objectContaining({ tag: 'readback', number: NUMBER_SEVEN })]);

    const typed = record(steps, await caller.typeDigits(TYPED_ZERO));
    expect(typed.actions).toEqual([
      expect.objectContaining({ tag: 'readback', number: NUMBER_ZERO, display: TYPED_ZERO }),
    ]);

    record(steps, await caller.confirm(true));
    record(steps, await caller.speechDone());
    await w.app.waitIdle();

    const brief = (await onlyTrack(w)).brief;
    expect(brief?.phone).toEqual({ status: 'confirmed', e164: NUMBER_ZERO });
    const row = (await storedCalls(w))[0];
    expect(row?.phone_e164).toBe(NUMBER_ZERO);
  });

  it('uses digits typed earlier and skips the number question', async () => {
    w.ai.script.chat(screeningClean, screeningDone);
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    const steps: Actions[] = [];

    record(steps, await caller.start());
    record(steps, await caller.speechDone());
    record(steps, await say(caller, whisper.intro.en));
    // The caller opens the keypad while the first question is still on the line.
    const stored = record(steps, await caller.typeDigits(TYPED_SEVEN));
    expect(stored.actions).toEqual([]);
    record(steps, await caller.speechDone());

    const readback = record(steps, await say(caller, whisper.reason.en));
    // No `ask_number` line: the read-back comes straight away, with the typed number.
    expect(readback.actions).toEqual([
      expect.objectContaining({ tag: 'readback', number: NUMBER_SEVEN, display: TYPED_SEVEN }),
    ]);

    record(steps, await caller.confirm(true));
    record(steps, await caller.speechDone());
    await w.app.waitIdle();

    // Whisper heard only the two spoken answers, never a spoken number.
    expect(w.ai.calls.transcribe).toBe(2);
    const row = (await storedCalls(w))[0];
    expect(row?.phone_e164).toBe(NUMBER_SEVEN);
  });
});

// ---------------------------------------------------------------------------
// Scenario 19
// ---------------------------------------------------------------------------

describe('scenario 19: number refused', () => {
  async function expectRefusedTrack(): Promise<void> {
    const detail = await onlyTrack(w);
    expect(detail.flags).toContain('number_refused');
    const brief = detail.brief;
    if (brief === null) throw new Error('expected a brief');
    // REAL, and still no call-back: there is no number to call.
    expect(brief.kind).toBe('REAL');
    expect(brief.phone).toEqual({ status: 'refused' });
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phoneTappable).toBe(false);

    const row = (await storedCalls(w))[0];
    expect(row?.phone_status).toBe('refused');
    expect(row?.phone_e164).toBeNull();
  }

  it('ends with the closing line when the caller taps "no number"', async () => {
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    const steps: Actions[] = [];
    await toNumberQuestion(w, caller, steps);

    const refused = record(steps, await caller.refuseNumber());
    expect(refused.ended).toBe(false);
    expect(refused.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'closing', lang: 'en' }, style: 'normal' },
    ]);
    const end = record(steps, await caller.speechDone());
    expect(end.ended).toBe(true);
    expect(end.endKind).toBe('done');
    await w.app.waitIdle();

    await expectRefusedTrack();
  });

  it('ends the same way when the caller says it out loud', async () => {
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    const steps: Actions[] = [];
    await toNumberQuestion(w, caller, steps);

    const refused = record(steps, await say(caller, whisper.refuseNumber.en));
    expect(speakActions(refused).map(label)).toEqual(['template:closing']);
    record(steps, await caller.speechDone());
    await w.app.waitIdle();

    await expectRefusedTrack();
  });
});

// ---------------------------------------------------------------------------
// Scenario 21
// ---------------------------------------------------------------------------

describe('scenario 21: hangup before any caller turn', () => {
  it.each([
    ['right after the start', false],
    ['after the greeting was played', true],
  ])('deletes the row when the caller hangs up %s', async (_name, playGreeting) => {
    const caller = newCaller(w);
    ok(await caller.start());
    expect(await callCount(w)).toBe(1);
    if (playGreeting) ok(await caller.speechDone());

    const hungUp = ok(await caller.hangup());
    expect(hungUp.ended).toBe(true);
    expect(hungUp.endKind).toBe('done');

    await w.app.waitIdle();
    expect(await callCount(w)).toBe(0);
    expect(ok(await w.owner.list()).tracks).toEqual([]);

    // Nothing was said, so nothing reached the models.
    expect(w.ai.calls.transcribe).toBe(0);
    expect(w.ai.calls.chat).toHaveLength(0);

    // A repeated hangup is not an error, and any other event finds no live call.
    const again = ok(await caller.hangup());
    expect(again.ended).toBe(true);
    expect(again.actions).toEqual([]);
    expect((await caller.speechDone()).status).toBe(401);
  });

  it('keeps the track when the caller spoke first', async () => {
    w.ai.script.chat(screeningClean);
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));

    const hungUp = ok(await caller.hangup());
    expect(hungUp.ended).toBe(true);
    await w.app.waitIdle();

    expect(await callCount(w)).toBe(1);
    const detail = await onlyTrack(w);
    expect(detail.status).toBe('done');
    // No number was given, so there is nothing to call back.
    expect(detail.brief?.phone).toEqual({ status: 'withheld' });
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(w.ai.calls.chat.map((c) => c.kind)).toEqual(['screening', 'classifier']);
  });
});

// ---------------------------------------------------------------------------
// Scenario 22
// ---------------------------------------------------------------------------

describe('scenario 22: ?from=page100', () => {
  it('stores the page and the greeting kind, and changes nothing the caller can tell', async () => {
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);

    const plain = await standardCall(w, newCaller(w));
    w.clock.advance(ONE_MINUTE);
    const station = await standardCall(w, newCaller(w), { page: 'page100' });

    // On the wire the two calls are the same. The client resolves the greeting text from PAGES.
    expect(station).toEqual(plain);

    const rows = await storedCalls(w);
    expect(rows.map((r) => r.page)).toEqual(['default', 'page100']);
    expect(rows.map((r) => greetingKindOf(r.ctx_json))).toEqual(['standard', 'page']);

    const list = ok(await w.owner.list());
    const pages = [...list.tracks].sort((a, b) => a.createdAt - b.createdAt).map((t) => t.page);
    expect(pages).toEqual(['default', 'page100']);

    // The model is told about the station line for the page100 call only.
    const screening = w.ai.calls.chat.filter((c) => c.kind === 'screening');
    const classifier = w.ai.calls.chat.filter((c) => c.kind === 'classifier');
    expect(screening).toHaveLength(4);
    expect(classifier).toHaveLength(2);
    const text = (c: { readonly messages: readonly { readonly content: string }[] } | undefined): string =>
      (c?.messages ?? []).map((m) => m.content).join('\n');
    expect(text(screening[0])).not.toContain('Page 100 station line');
    expect(text(screening[2])).toContain('Page 100 station line');
    expect(text(classifier[0])).not.toContain('Page 100 station line');
    expect(text(classifier[1])).toContain('Page 100 station line');

    // The deck renders the page greeting from the stored page.
    const stationTrack = list.tracks.find((t) => t.page === 'page100');
    if (stationTrack === undefined) throw new Error('expected the page100 track');
    const stationBrief = ok(await w.owner.detail(stationTrack.id)).brief;
    expect(stationBrief?.transcript).toContain('Page one hundred station line');
    const plainTrack = list.tracks.find((t) => t.page === 'default');
    if (plainTrack === undefined) throw new Error('expected the default track');
    const plainBrief = ok(await w.owner.detail(plainTrack.id)).brief;
    expect(plainBrief?.transcript).not.toContain('Page one hundred station line');
  });

  it.each(['PAGE100', '__proto__', 'constructor', 'page101', ''])(
    'treats ?from=%j as the default page',
    async (value) => {
      const started = ok(await newCaller(w).start({ page: value }));
      expect(started.page).toBe('default');
      expect((await storedCalls(w)).map((r) => r.page)).toEqual(['default']);
    },
  );

  it('keeps the language of the call on the station line', async () => {
    const lang: Lang = 'ru';
    const started = ok(await newCaller(w).start({ lang, page: 'page100' }));
    expect(started.page).toBe('page100');
    expect(started.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'ru' }, style: 'normal' },
    ]);
  });
});
