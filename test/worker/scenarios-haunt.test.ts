// @project worker
// W135 (worker-api design 11.3, scenarios 2, 4, 5, 6, 11, 17). Red until W147 adds
// `src/worker/index.ts`.
//
// Every request goes through `makeApp(...).fetch`, so the router, the handlers, the core, the
// fake model and the real SQLite-backed D1 all take part. The caller side is `CallerClient`,
// the owner side is `OwnerClient`. Time is a fake clock. All data is invented.
//
// Scenarios:
//   2  The owner taps "Haunt this caller". The command waits on the row and is applied on the
//      next caller request, with a `possessed` voice and no extra model call.
//   4  "I am a real buyer" in `en`, `ru` and `tg` drops a Haunt back to screening, flags the
//      track for the owner, and a later SCAM assessment does not start a second Haunt.
//   5  The owner taps stop: the machine says the closing line and the call ends.
//   6  The 10 minute cap, measured by the Worker clock, holds with ticks, without ticks and on
//      a hangup that arrives late.
//   11 `quota` during Haunt ends it with `end_reason = 'budget_spent'`.
//   17 A Tajik Haunt uses fixed stall templates only and makes zero Haunt chat calls.
//
// A Haunt is entered here by a SCAM assessment of the second screening answer, the same way
// scenario 3 does it. The first Haunt line is always a template, so it costs no model call.
// The model script of a call is a queue (`script.chat(...)`) of screening answers in order;
// Haunt answers and the classifier use `whenAsked`, because they come after the queue.

import { beforeEach, describe, expect, it } from 'vitest';
import type { Lang } from '../../src/core';
import type {
  CallResponse,
  ClientAction,
  LiveInfo,
  PutSettingsRequest,
  TrackDetail,
} from '../../src/shared/api';
import { makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import type { Reply } from './helpers/client';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi, ScriptedTranscription } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';
import {
  classifierRealRuForEnOwner,
  classifierScam,
  hauntValidAskRepeat,
  hauntValidRu,
  screeningClean,
  screeningCleanRu,
  screeningCleanTg,
  screeningScamAbove,
  whisper,
} from './helpers/fixtures/ai';
import { OwnerClient } from './helpers/owner';

const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);
const HAUNT_CAP_MS = 600_000;
const SECONDS_NOON_TO_MIDNIGHT = 12 * 60 * 60;

const REPLY_KEYS = ['actions', 'endKind', 'ended', 'retryAfterSec', 'seq', 'serverNowMs'];

const DROP_FLAG = 'caller_said_real_while_haunted';

// One call language with the screening answer that fits it.
const CALL_LANGS: ReadonlyArray<readonly [Lang, string]> = [
  ['en', screeningClean],
  ['ru', screeningCleanRu],
  ['tg', screeningCleanTg],
];

// ---------------------------------------------------------------------------
// World and small helpers
// ---------------------------------------------------------------------------

interface World {
  readonly clock: FakeClock;
  readonly ai: FakeAi;
  readonly app: App;
  readonly owner: OwnerClient;
}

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

// Asserts HTTP 200, checks the body has exactly the documented keys, and returns it.
function ok<T extends CallResponse>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('scenarios-haunt: expected a JSON body');
  expect(Object.keys(reply.body).filter((k) => k !== 'callToken' && k !== 'page').sort()).toEqual(REPLY_KEYS);
  return reply.body;
}

// Asserts HTTP 200 and returns the body of an owner route.
function okOwner<T>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('scenarios-haunt: expected a JSON body');
  return reply.body;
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
  t: ScriptedTranscription,
  audioMs?: number,
): Promise<Reply<CallResponse>> {
  return caller.turn(t.text, {
    lang: t.lang ?? null,
    whisperMs: t.durationMs ?? null,
    ...(audioMs === undefined ? {} : { audioMs }),
  });
}

async function updateSettings(w: World, patch: Partial<PutSettingsRequest>): Promise<void> {
  const current = okOwner(await w.owner.settings());
  const body: PutSettingsRequest = {
    ownerLang: current.ownerLang,
    defaultRule: current.defaultRule,
    hauntEnabled: current.hauntEnabled,
    quietHours: current.quietHours,
    defaultCountry: current.defaultCountry,
    ...patch,
  };
  okOwner(await w.owner.settings(body));
}

// start, greeting played, one answered question. The call is at the first question, the
// browser has not yet said it finished playing it.
async function toFirstQuestion(w: World, caller: CallerClient, lang: Lang = 'en'): Promise<void> {
  ok(await caller.start({ lang }));
  ok(await caller.speechDone());
  ok(await say(caller, whisper.intro[lang]));
}

// start, greeting, two answered turns. The second answer carries a SCAM assessment above the
// threshold, so the call is in Haunt on return. Returns the response that carried the first
// stall line. The browser has not yet said it finished playing that line.
async function enterHaunt(
  w: World,
  caller: CallerClient,
  lang: Lang = 'en',
  firstAnswer: string = screeningClean,
): Promise<CallResponse> {
  w.ai.script.chat(firstAnswer, screeningScamAbove);
  ok(await caller.start({ lang }));
  ok(await caller.speechDone());
  ok(await say(caller, whisper.intro[lang]));
  ok(await caller.speechDone());
  const entry = ok(await say(caller, whisper.reason[lang]));
  expect(speakActions(entry).map(label)).toEqual(['stall']);
  expect(styles(entry)).toEqual(['possessed']);
  return entry;
}

async function liveTrackId(w: World): Promise<string> {
  const live = okOwner(await w.owner.live());
  expect(live.calls).toHaveLength(1);
  const first = live.calls[0];
  if (first === undefined) throw new Error('scenarios-haunt: no live call');
  return first.id;
}

async function liveInfo(w: World): Promise<LiveInfo> {
  const live = okOwner(await w.owner.live());
  expect(live.calls).toHaveLength(1);
  const info = live.calls[0]?.live;
  if (info === undefined || info === null) throw new Error('scenarios-haunt: the live call has no live info');
  return info;
}

// The owner taps Haunt or stop on a live track. The route stores the command and answers 202.
async function tap(w: World, id: string, action: 'start' | 'stop'): Promise<LiveInfo> {
  const reply = await w.owner.haunt(id, action);
  expect(reply.status).toBe(202);
  const body = reply.body;
  if (body === null || !('phase' in body)) throw new Error('scenarios-haunt: expected LiveInfo');
  return body;
}

interface StoredCall {
  readonly status: string;
  readonly haunted: number;
  readonly haunt_started_at: number | null;
  readonly haunt_ms: number | null;
  readonly end_reason: string | null;
  readonly pending_cmd: string | null;
  readonly flags_json: string;
}

async function storedCall(w: World): Promise<StoredCall> {
  const rows = await w.app.db
    .prepare(
      `SELECT status, haunted, haunt_started_at, haunt_ms, end_reason, pending_cmd, flags_json
         FROM calls ORDER BY created_at, id`,
    )
    .all<StoredCall>();
  expect(rows.results).toHaveLength(1);
  const row = rows.results[0];
  if (row === undefined) throw new Error('scenarios-haunt: no stored call');
  return row;
}

async function callCount(w: World): Promise<number> {
  const row = await w.app.db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return row === null ? 0 : row.n;
}

async function onlyTrack(w: World): Promise<TrackDetail> {
  const list = okOwner(await w.owner.list());
  expect(list.tracks).toHaveLength(1);
  const first = list.tracks[0];
  if (first === undefined) throw new Error('scenarios-haunt: no track');
  return okOwner(await w.owner.detail(first.id));
}

function chatKinds(w: World): Array<string | null> {
  return w.ai.calls.chat.map((c) => c.kind);
}

function hauntChatCalls(w: World): number {
  return w.ai.calls.chat.filter((c) => c.kind === 'haunt').length;
}

function errorCodeOf(reply: Reply<unknown>): string | null {
  const body = reply.body as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  return typeof code === 'string' ? code : null;
}

let w: World;

beforeEach(async () => {
  w = await makeWorld();
});

// ---------------------------------------------------------------------------
// Scenario 2: the owner taps "Haunt this caller"
// ---------------------------------------------------------------------------

describe('scenario 2: the owner taps Haunt on a live call', () => {
  it('applies the command on the next caller request, with a possessed voice', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    await toFirstQuestion(w, caller);

    const id = await liveTrackId(w);
    const info = await tap(w, id, 'start');
    expect(info.phase).toBe('screening');
    expect(info.pendingOwnerCommand).toBe('haunt');
    expect(info.hauntStartedAtMs).toBeNull();
    expect(info.hauntMs).toBe(0);
    expect(info.serverNowMs).toBe(w.clock.now());

    // The tap only stored a command. The call is untouched until the caller's next request.
    const waiting = await storedCall(w);
    expect(waiting.pending_cmd).toBe('haunt');
    expect(waiting.haunted).toBe(0);
    expect((await liveInfo(w)).phase).toBe('screening');

    w.clock.advance(5_000);
    const next = ok(await caller.speechDone());
    expect(next.ended).toBe(false);
    expect(next.endKind).toBeNull();
    expect(next.actions).toEqual([
      {
        tag: 'speak',
        say: { kind: 'stall', index: expect.any(Number), lang: 'en' },
        style: 'possessed',
      },
      { tag: 'listen' },
    ]);

    const live = await liveInfo(w);
    expect(live.phase).toBe('haunt');
    expect(live.pendingOwnerCommand).toBeNull();
    expect(live.hauntStartedAtMs).toBe(w.clock.now());

    const row = await storedCall(w);
    expect(row.pending_cmd).toBeNull();
    expect(row.haunted).toBe(1);
    expect(row.haunt_started_at).toBe(w.clock.now());

    // The first Haunt line is a template: no model call came from the tap.
    expect(chatKinds(w)).toEqual(['screening']);
  });

  it('keeps one command when the owner taps twice', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    await toFirstQuestion(w, caller);

    const id = await liveTrackId(w);
    expect((await tap(w, id, 'start')).pendingOwnerCommand).toBe('haunt');
    expect((await tap(w, id, 'start')).pendingOwnerCommand).toBe('haunt');

    const next = ok(await caller.speechDone());
    expect(speakActions(next).map(label)).toEqual(['stall']);
    expect(styles(next)).toEqual(['possessed']);
    expect((await liveInfo(w)).phase).toBe('haunt');
  });

  it('applies the tap even when the owner has switched Haunt off', async () => {
    await updateSettings(w, { hauntEnabled: false });
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    await toFirstQuestion(w, caller);

    await tap(w, await liveTrackId(w), 'start');
    const next = ok(await caller.speechDone());
    expect(styles(next)).toEqual(['possessed']);
    expect((await liveInfo(w)).phase).toBe('haunt');
  });

  it('ignores a tap that comes before the first question and spends the command', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());

    await tap(w, await liveTrackId(w), 'start');
    // The caller's next request carries the command first, and the core ignores it.
    const asked = ok(await say(caller, whisper.intro.en));
    expect(speakActions(asked).map(label)).toEqual(['generated']);
    expect(styles(asked)).toEqual(['normal']);

    const row = await storedCall(w);
    expect(row.pending_cmd).toBeNull();
    expect(row.haunted).toBe(0);
    expect((await liveInfo(w)).phase).toBe('screening');
  });

  it('uses the Haunt model for the caller turns that follow', async () => {
    w.ai.script.chat(screeningClean);
    w.ai.script.whenAsked('haunt', hauntValidAskRepeat);
    const caller = newCaller(w);
    await toFirstQuestion(w, caller);
    await tap(w, await liveTrackId(w), 'start');
    ok(await caller.speechDone());

    const stalled = ok(await say(caller, whisper.scamInsists.en));
    expect(stalled.ended).toBe(false);
    expect(stalled.actions).toEqual([
      {
        tag: 'speak',
        say: expect.objectContaining({ kind: 'generated', lang: 'en' }),
        style: 'possessed',
      },
    ]);
    expect(chatKinds(w)).toEqual(['screening', 'haunt']);
  });

  it('shows the caller nothing about the owner or the tap', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    await toFirstQuestion(w, caller);
    await tap(w, await liveTrackId(w), 'start');

    const next = ok(await caller.speechDone());
    const text = JSON.stringify(next).toLowerCase();
    for (const word of ['owner', 'haunt', 'tap', 'command', 'scam', 'flag']) {
      expect(text).not.toContain(word);
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 4: "I am a real buyer"
// ---------------------------------------------------------------------------

describe('scenario 4: the caller says they are real while haunted', () => {
  it.each(CALL_LANGS)(
    'drops back to screening in %s, flags the track and does not haunt a second time',
    async (lang, firstAnswer) => {
      w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
      const caller = newCaller(w);
      await enterHaunt(w, caller, lang, firstAnswer);
      ok(await caller.speechDone());
      expect((await liveInfo(w)).phase).toBe('haunt');
      const hauntCallsBefore = hauntChatCalls(w);

      w.clock.advance(30_000);
      const dropped = ok(await say(caller, whisper.claimsReal[lang]));
      expect(dropped.ended).toBe(false);
      expect(dropped.actions).toEqual([
        { tag: 'speak', say: { kind: 'template', key: 'haunt_drop', lang }, style: 'normal' },
      ]);
      // The phrase list in the core decides, so no Haunt model call was made for this turn.
      expect(hauntChatCalls(w)).toBe(hauntCallsBefore);

      // The deck sees the flag while the call is still live. The caller never does.
      const list = okOwner(await w.owner.list());
      expect(list.tracks[0]?.flags).toContain(DROP_FLAG);
      expect(JSON.stringify(dropped).toLowerCase()).not.toContain('real');
      expect(JSON.stringify(dropped)).not.toContain(DROP_FLAG);

      const live = await liveInfo(w);
      expect(live.phase).toBe('screening');
      expect(live.pendingOwnerCommand).toBeNull();

      // Back in screening: another SCAM assessment must not start a second Haunt.
      w.ai.script.chat(screeningScamAbove);
      ok(await caller.speechDone());
      const again = ok(await say(caller, whisper.scamPressure[lang]));
      expect(speakActions(again).map(label)).not.toContain('stall');
      expect(styles(again)).not.toContain('possessed');
      expect((await liveInfo(w)).phase).toBe('screening');

      // The call finishes as a normal one, and the brief carries the flag for the owner.
      ok(await caller.hangup());
      await w.app.waitIdle();

      const detail = await onlyTrack(w);
      expect(detail.status).toBe('done');
      expect(detail.flags).toContain(DROP_FLAG);
      expect(detail.brief?.haunted).toBe(true);
      expect(detail.brief?.claimedRealWhileHaunted).toBe(true);
      expect((await storedCall(w)).haunted).toBe(1);
    },
  );

  it('keeps the call a Haunt when the caller only pushes harder', async () => {
    w.ai.script.whenAsked('haunt', hauntValidAskRepeat);
    const caller = newCaller(w);
    await enterHaunt(w, caller);
    ok(await caller.speechDone());

    const pushed = ok(await say(caller, whisper.scamInsists.en));
    expect(styles(pushed)).toEqual(['possessed']);
    expect((await liveInfo(w)).phase).toBe('haunt');
    const list = okOwner(await w.owner.list());
    expect(list.tracks[0]?.flags).not.toContain(DROP_FLAG);
  });

  it('answers a Russian haunt turn with the Russian model line', async () => {
    w.ai.script.whenAsked('haunt', hauntValidRu);
    const caller = newCaller(w);
    await enterHaunt(w, caller, 'ru', screeningCleanRu);
    ok(await caller.speechDone());

    const stalled = ok(await say(caller, whisper.scamInsists.ru));
    expect(stalled.actions).toEqual([
      {
        tag: 'speak',
        say: expect.objectContaining({ kind: 'generated', lang: 'ru' }),
        style: 'possessed',
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Scenario 5: the owner stops the Haunt
// ---------------------------------------------------------------------------

describe('scenario 5: the owner taps stop', () => {
  it('ends the Haunt with the closing line on the next caller request', async () => {
    w.ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(w);
    await enterHaunt(w, caller);
    ok(await caller.speechDone());

    w.clock.advance(90_000);
    const id = await liveTrackId(w);
    const info = await tap(w, id, 'stop');
    expect(info.phase).toBe('haunt');
    expect(info.pendingOwnerCommand).toBe('stop');
    expect(info.hauntMs).toBe(90_000);
    // Still running: the tap alone ends nothing.
    expect(await callCount(w)).toBe(1);
    expect((await storedCall(w)).status).toBe('live');

    const ended = ok(await caller.speechDone());
    expect(ended.ended).toBe(true);
    expect(ended.endKind).toBe('done');
    expect(ended.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'haunt_end', lang: 'en' }, style: 'possessed' },
    ]);
    // The caller is not told it was the owner.
    expect(JSON.stringify(ended).toLowerCase()).not.toContain('owner');

    await w.app.waitIdle();
    const row = await storedCall(w);
    expect(row.status).toBe('done');
    expect(row.end_reason).toBe('owner_stop');
    expect(row.haunt_ms).toBe(90_000);
    expect(row.pending_cmd).toBeNull();

    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('SCAM');
    expect(detail.brief?.haunted).toBe(true);
    expect(detail.brief?.hauntMs).toBe(90_000);
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.doNotCallBack).toBe(true);
    expect(detail.brief?.phoneTappable).toBe(false);

    // The token is dead, and a second tap finds no live call.
    expect((await caller.speechDone()).status).toBe(401);
    const late = await w.owner.haunt(id, 'stop');
    expect(late.status).toBe(409);
    expect(errorCodeOf(late)).toBe('not_live');
  });

  it('ignores a stop while the call is still screening and spends the command', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    await toFirstQuestion(w, caller);

    const info = await tap(w, await liveTrackId(w), 'stop');
    expect(info.phase).toBe('screening');
    expect(info.pendingOwnerCommand).toBe('stop');

    const next = ok(await caller.speechDone());
    expect(next.ended).toBe(false);
    expect(next.actions).toEqual([{ tag: 'listen' }]);

    const row = await storedCall(w);
    expect(row.status).toBe('live');
    expect(row.pending_cmd).toBeNull();
    expect((await liveInfo(w)).phase).toBe('screening');
  });
});

// ---------------------------------------------------------------------------
// Scenario 6: the 10 minute cap
// ---------------------------------------------------------------------------

describe('scenario 6: the Haunt cap', () => {
  it('ends on the first tick at the cap and reports the Worker clock to the owner', async () => {
    w.ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(w);
    await enterHaunt(w, caller);
    ok(await caller.speechDone());

    const started = await liveInfo(w);
    expect(started.hauntStartedAtMs).toBe(NOON);

    w.clock.advance(90_000);
    const midway = await liveInfo(w);
    expect(midway.hauntMs).toBe(90_000);
    expect(midway.serverNowMs).toBe(w.clock.now());

    // One millisecond before the cap the tick does nothing.
    w.clock.advance(HAUNT_CAP_MS - 90_000 - 1);
    const almost = ok(await caller.haunt_tick());
    expect(almost.ended).toBe(false);
    expect(almost.actions).toEqual([]);
    expect((await liveInfo(w)).hauntMs).toBe(HAUNT_CAP_MS - 1);

    // At the cap the tick ends the call with the closing line.
    w.clock.advance(1);
    const ended = ok(await caller.haunt_tick());
    expect(ended.ended).toBe(true);
    expect(ended.endKind).toBe('done');
    expect(ended.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'haunt_end', lang: 'en' }, style: 'possessed' },
    ]);

    await w.app.waitIdle();
    const row = await storedCall(w);
    expect(row.status).toBe('done');
    expect(row.end_reason).toBe('haunt_cap');
    expect(row.haunt_ms).toBe(HAUNT_CAP_MS);

    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('SCAM');
    expect(detail.brief?.haunted).toBe(true);
    expect(detail.brief?.hauntMs).toBe(HAUNT_CAP_MS);
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.doNotCallBack).toBe(true);

    // Nothing is live any more, and any further event finds a dead token.
    expect(okOwner(await w.owner.live()).calls).toEqual([]);
    expect((await caller.haunt_tick()).status).toBe(401);
  });

  it('ends on a caller turn after the cap even when no tick arrived', async () => {
    w.ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(w);
    await enterHaunt(w, caller);
    ok(await caller.speechDone());

    // 11 minutes of silence from the page: no ticks, then the caller speaks.
    w.clock.advance(11 * 60_000);
    const hauntCallsBefore = hauntChatCalls(w);
    const ended = ok(await say(caller, whisper.scamInsists.en));
    expect(ended.ended).toBe(true);
    expect(speakActions(ended).map(label)).toEqual(['template:haunt_end']);
    expect(hauntChatCalls(w)).toBe(hauntCallsBefore);

    await w.app.waitIdle();
    const row = await storedCall(w);
    expect(row.end_reason).toBe('haunt_cap');
    // The stored total never passes the cap, even though 11 minutes went by.
    expect(row.haunt_ms).toBe(HAUNT_CAP_MS);
  });

  it('caps the total when the caller hangs up long after the cap', async () => {
    w.ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(w);
    await enterHaunt(w, caller);
    ok(await caller.speechDone());

    w.clock.advance(15 * 60_000);
    const hungUp = ok(await caller.hangup());
    expect(hungUp.ended).toBe(true);
    expect(hungUp.endKind).toBe('done');

    await w.app.waitIdle();
    const row = await storedCall(w);
    expect(row.end_reason).toBe('hangup');
    expect(row.haunt_ms).toBe(HAUNT_CAP_MS);
    expect((await onlyTrack(w)).brief?.hauntMs).toBe(HAUNT_CAP_MS);
  });

  it('does not end the Haunt early on a late but valid tick', async () => {
    const caller = newCaller(w);
    await enterHaunt(w, caller);
    ok(await caller.speechDone());

    // Many ticks, each a few seconds apart, all well inside the cap.
    for (let i = 0; i < 20; i += 1) {
      w.clock.advance(5_000);
      const tick = ok(await caller.haunt_tick());
      expect(tick.ended).toBe(false);
      expect(tick.actions).toEqual([]);
    }
    expect((await liveInfo(w)).hauntMs).toBe(100_000);
    expect((await liveInfo(w)).phase).toBe('haunt');
  });
});

// ---------------------------------------------------------------------------
// Scenario 11: quota during Haunt
// ---------------------------------------------------------------------------

describe('scenario 11: quota during Haunt', () => {
  it('ends the Haunt with end_reason budget_spent and an UNCLASSIFIED brief', async () => {
    w.ai.script.whenAsked('haunt', 'quota');
    const caller = newCaller(w);
    await enterHaunt(w, caller);
    ok(await caller.speechDone());

    w.clock.advance(20_000);
    const ended = ok(await say(caller, whisper.scamInsists.en));
    expect(ended.ended).toBe(true);
    // The core ends a Haunt with its own closing line, whatever the Worker's cause was.
    expect(ended.endKind).toBe('done');
    // The clock moved 20 s past noon, and retryAfterSec counts down to 00:00 UTC (US-07.10).
    expect(ended.retryAfterSec).toBe(SECONDS_NOON_TO_MIDNIGHT - 20);
    expect(speakActions(ended).map(label)).toEqual(['stall', 'template:haunt_end']);
    expect(styles(ended)).toEqual(['possessed', 'possessed']);

    await w.app.waitIdle();
    const row = await storedCall(w);
    expect(row.status).toBe('done');
    expect(row.end_reason).toBe('budget_spent');
    expect(row.haunted).toBe(1);
    expect(row.haunt_ms).toBe(20_000);

    // The day is marked, so nothing more is asked of the model, not even for the brief.
    const usage = await w.app.db.prepare('SELECT quota_hit FROM usage_daily').first<{ quota_hit: number }>();
    expect(usage?.quota_hit).toBe(1);
    expect(chatKinds(w)).toEqual(['screening', 'screening', 'haunt']);

    const detail = await onlyTrack(w);
    expect(detail.brief?.kind).toBe('UNCLASSIFIED');
    expect(detail.brief?.callbackAllowed).toBe(false);
    expect(detail.brief?.haunted).toBe(true);
    expect(detail.lines.length).toBeGreaterThan(0);

    // The token is dead, and a new call is told the machine is out of tape.
    expect((await caller.speechDone()).status).toBe(401);
    const next = ok(await newCaller(w).start());
    expect(next.ended).toBe(true);
    expect(next.endKind).toBe('out_of_tape');
    expect(next.retryAfterSec).toBe(SECONDS_NOON_TO_MIDNIGHT - 20);
    expect(await callCount(w)).toBe(1);
  });

  it('does not say anything to the caller that names the cause', async () => {
    w.ai.script.whenAsked('haunt', 'quota');
    const caller = newCaller(w);
    await enterHaunt(w, caller);
    ok(await caller.speechDone());

    const ended = ok(await say(caller, whisper.scamInsists.en));
    const text = JSON.stringify(ended).toLowerCase();
    for (const word of ['quota', 'budget', 'neuron', 'owner']) {
      expect(text).not.toContain(word);
    }
  });
});

// ---------------------------------------------------------------------------
// Scenario 17: Tajik Haunt
// ---------------------------------------------------------------------------

describe('scenario 17: a Tajik Haunt uses templates only', () => {
  it('speaks fixed stall lines and makes zero Haunt chat calls', async () => {
    w.ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(w);
    const entry = await enterHaunt(w, caller, 'tg', screeningCleanTg);

    const indexes: number[] = [];
    const collect = (body: CallResponse): void => {
      for (const a of speakActions(body)) {
        // Every line is a stall template in Tajik, never generated text.
        expect(a.say.kind).toBe('stall');
        expect(a.say.lang).toBe('tg');
        expect(a.style).toBe('possessed');
        if (a.say.kind === 'stall') indexes.push(a.say.index);
      }
    };
    collect(entry);

    // Five caller turns. Each one would ask the model in en or ru. Here none does.
    for (let i = 0; i < 5; i += 1) {
      ok(await caller.speechDone());
      const turn = ok(await say(caller, whisper.scamInsists.tg));
      expect(turn.ended).toBe(false);
      expect(speakActions(turn)).toHaveLength(1);
      collect(turn);
    }

    expect(hauntChatCalls(w)).toBe(0);
    expect(chatKinds(w)).toEqual(['screening', 'screening']);
    expect((await liveInfo(w)).phase).toBe('haunt');

    // The same stall line never plays twice in a row.
    expect(indexes).toHaveLength(6);
    for (let i = 1; i < indexes.length; i += 1) {
      expect(indexes[i]).not.toBe(indexes[i - 1]);
    }
    for (const index of indexes) {
      expect(Number.isInteger(index)).toBe(true);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(12);
    }
  });

  it('answers silence with a stall and still never asks the model', async () => {
    const caller = newCaller(w);
    await enterHaunt(w, caller, 'tg', screeningCleanTg);
    ok(await caller.speechDone());

    const quiet = ok(await say(caller, whisper.empty.tg));
    expect(speakActions(quiet).map(label)).toEqual(['stall']);
    expect(styles(quiet)).toEqual(['possessed']);
    expect(hauntChatCalls(w)).toBe(0);
  });

  it('drops back on "I am a real buyer" in Tajik without a model call', async () => {
    w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(w);
    await enterHaunt(w, caller, 'tg', screeningCleanTg);
    ok(await caller.speechDone());

    const dropped = ok(await say(caller, whisper.claimsReal.tg));
    expect(dropped.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'haunt_drop', lang: 'tg' }, style: 'normal' },
    ]);
    expect(hauntChatCalls(w)).toBe(0);
    expect((await liveInfo(w)).phase).toBe('screening');
  });

  it('ends a Tajik Haunt with the Tajik closing line and marks the transcript', async () => {
    w.ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(w);
    await enterHaunt(w, caller, 'tg', screeningCleanTg);
    ok(await caller.speechDone());
    ok(await say(caller, whisper.scamInsists.tg));

    await tap(w, await liveTrackId(w), 'stop');
    const ended = ok(await caller.speechDone());
    expect(ended.ended).toBe(true);
    expect(ended.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'haunt_end', lang: 'tg' }, style: 'possessed' },
    ]);
    await w.app.waitIdle();

    expect(hauntChatCalls(w)).toBe(0);
    const detail = await onlyTrack(w);
    expect(detail.brief?.callerLang).toBe('tg');
    expect(detail.brief?.haunted).toBe(true);
    // The code adds the "auto-transcribed" marker, not the model.
    expect(detail.brief?.transcriptMarker).not.toBeNull();
  });
});
