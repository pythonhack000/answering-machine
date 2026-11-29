// @project worker
// W136 (worker-api design 11.3, scenarios 7, 8, 25). Red until W147 adds
// `src/worker/index.ts`.
//
// Every request goes through `makeApp(...).fetch`, so the router, the handlers, the core, the
// fake model and the real SQLite-backed D1 all take part. The caller side is `CallerClient`,
// the owner side is `OwnerClient`. Time is a fake clock. All data is invented.
//
// Scenarios:
//   7  A snoozed caller hears the greeting and then the `snoozed` line, leaves a message, and
//      the track is `held`: hidden from the default list until the snooze ends.
//   8  Ignored and Never callers get a response with the same keys as a normal start, no call
//      row, no AI work and nothing on the deck. The owner can undo both.
//   25 The owner deletes a live track, and the caller's next request is 401.
//
// A rule is set the way the owner sets it: finish one call from a device, then name that
// track's caller with a rule (`PUT /api/owner/tracks/:id/caller`). The rule then applies to the
// next call from the same device hash (US-25.7).

import { beforeEach, describe, expect, it } from 'vitest';
import type {
  CallResponse,
  ClientAction,
  PutSettingsRequest,
  StartResponse,
  TrackSummary,
} from '../../src/shared/api';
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
  classifierScam,
  screeningClean,
  screeningScamAbove,
  whisper,
} from './helpers/fixtures/ai';
import { OwnerClient } from './helpers/owner';

const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const REPLY_KEYS = ['actions', 'callToken', 'endKind', 'ended', 'page', 'retryAfterSec', 'seq', 'serverNowMs'];
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

// Two invented device ids that pass the 16 to 64 character shape check.
const OTHER_DEVICE_ID = 'invented-device-0002';

// Words that name a rule, a verdict or the owner's private data. Template keys are spoken
// lines, so they may contain some of them. Everything else in a caller-facing body may not.
const FORBIDDEN = /rule|snooze|flag|scam|sales|haunt|blocked|ignore|never|not_now|answer|Aziz/i;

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

// Asserts HTTP 200 and returns the parsed body.
function ok<T>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('scenarios-rules: expected a JSON body');
  return reply.body;
}

function speakActions(body: CallResponse): SpeakAction[] {
  return body.actions.filter((a): a is SpeakAction => a.tag === 'speak');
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

// Template keys and the random token are dropped, so only the words around them are checked.
function withoutTemplateKeys(text: string): string {
  return text
    .replace(/"key":"[a-z_0-9]+"/g, '"key":""')
    .replace(/"callToken":"[A-Za-z0-9_-]+"/g, '"callToken":""');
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

interface Finished {
  readonly started: StartResponse;
  readonly trackId: string;
}

// One short call that ends by hangup after the first answer, then the id of the newest track.
// The model script is one screening answer. The classifier is scripted by `beforeEach`.
async function finishedCall(w: World, start: StartOptions = {}): Promise<Finished> {
  w.ai.script.chat(screeningClean);
  const caller = newCaller(w);
  const started = ok(await caller.start(start));
  ok(await caller.speechDone());
  ok(await say(caller, whisper.intro.en));
  ok(await caller.hangup());
  await w.app.waitIdle();
  return { started, trackId: await newestTrackId(w) };
}

// `held: true` includes snoozed tracks, so the newest track is found whatever its state.
async function newestTrackId(w: World): Promise<string> {
  const list = ok(await w.owner.list({ held: true }));
  const first = list.tracks[0];
  if (first === undefined) throw new Error('scenarios-rules: no track');
  return first.id;
}

async function defaultList(w: World): Promise<readonly TrackSummary[]> {
  return ok(await w.owner.list()).tracks;
}

async function heldList(w: World): Promise<readonly TrackSummary[]> {
  return ok(await w.owner.list({ held: true })).tracks;
}

async function callCount(w: World): Promise<number> {
  const row = await w.app.db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return row === null ? 0 : row.n;
}

async function callerCount(w: World): Promise<number> {
  const row = await w.app.db.prepare('SELECT COUNT(*) AS n FROM callers').first<{ n: number }>();
  return row === null ? 0 : row.n;
}

let w: World;

beforeEach(async () => {
  w = await makeWorld();
  // Classification runs after the response, in `waitUntil`, so it is scripted by kind.
  w.ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
});

// ---------------------------------------------------------------------------
// Scenario 7: a snoozed caller
// ---------------------------------------------------------------------------

describe('scenario 7: a snoozed caller', () => {
  it('hears the greeting and then the snoozed line, and still leaves a message', async () => {
    const first = await finishedCall(w);
    const named = ok(
      await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: '1h' }),
    );
    expect(named.rule).toBe('not_now');
    expect(named.snoozeUntilMs).toBe(NOON + HOUR);

    w.clock.advance(5 * MINUTE);
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    const started = ok(await caller.start());

    expect(Object.keys(started).sort()).toEqual(REPLY_KEYS);
    expect(started.ended).toBe(false);
    expect(started.endKind).toBeNull();
    expect(started.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
      { tag: 'speak', say: { kind: 'template', key: 'snoozed', lang: 'en' }, style: 'normal' },
    ]);
    // Nothing in the response names the rule, the snooze end or the owner's name for the caller.
    const text = withoutTemplateKeys(JSON.stringify(started));
    expect(text).not.toMatch(FORBIDDEN);
    expect(text).not.toContain(String(NOON + HOUR));

    // The call goes on like any other: the machine asks, the caller answers.
    ok(await caller.speechDone());
    const asked = ok(await say(caller, whisper.intro.en));
    expect(speakActions(asked).map((a) => a.say.kind)).toEqual(['generated']);
    ok(await caller.hangup());
    await w.app.waitIdle();

    // The machine said the line, and it is stored with the transcript.
    const row = await w.app.db
      .prepare('SELECT id, status FROM calls ORDER BY created_at DESC, id LIMIT 1')
      .first<{ id: string; status: string }>();
    expect(row?.status).toBe('done');
    const detail = ok(await w.owner.detail(row?.id ?? ''));
    const machineKeys = detail.lines.flatMap((l) =>
      l.role === 'machine' && l.say.kind === 'template' ? [l.say.key] : [],
    );
    expect(machineKeys).toEqual(['greeting', 'snoozed']);
    expect(detail.brief?.kind).toBe('REAL');
  });

  it('holds the track: hidden from the default list, shown with held=1', async () => {
    const first = await finishedCall(w);
    ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: '1h' }));

    w.clock.advance(5 * MINUTE);
    const second = await finishedCall(w);
    expect(second.trackId).not.toBe(first.trackId);

    // The default list shows only the call that was made before the snooze.
    expect((await defaultList(w)).map((t) => t.id)).toEqual([first.trackId]);

    const all = await heldList(w);
    expect(all.map((t) => t.id)).toEqual([second.trackId, first.trackId]);
    const held = all.find((t) => t.id === second.trackId);
    expect(held?.held).toBe(true);
    expect(held?.status).toBe('done');
    expect(held?.caller?.name).toBe('Aziz');
    expect(held?.brief?.kind).toBe('REAL');
    expect(all.find((t) => t.id === first.trackId)?.held).toBe(false);

    // The detail route reads it by id, held or not.
    expect(ok(await w.owner.detail(second.trackId)).held).toBe(true);

    const stored = await w.app.db
      .prepare('SELECT notify_after FROM calls WHERE id = ?')
      .bind(second.trackId)
      .first<{ notify_after: number | null }>();
    expect(stored?.notify_after).toBe(NOON + HOUR);
  });

  it('shows the track, and the repeat count, once the snooze has ended', async () => {
    const first = await finishedCall(w);
    const named = ok(
      await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: '1h' }),
    );
    const end = named.snoozeUntilMs;
    if (end === null) throw new Error('scenarios-rules: expected a snooze end');

    w.clock.advance(5 * MINUTE);
    const second = await finishedCall(w);

    // One millisecond before the end the track is still held.
    w.clock.set(end - 1);
    expect((await defaultList(w)).map((t) => t.id)).toEqual([first.trackId]);

    // At the end it appears, and the deck can say "Aziz called twice while you were busy".
    w.clock.set(end);
    const list = await defaultList(w);
    expect(list.map((t) => t.id)).toEqual([second.trackId, first.trackId]);
    const shown = list[0];
    expect(shown?.held).toBe(false);
    expect(shown?.caller?.name).toBe('Aziz');
    expect(shown?.repeatCount).toBe(2);
  });

  it('keeps the track held for a snooze that lasts until the owner clears it', async () => {
    const first = await finishedCall(w);
    const named = ok(
      await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: 'until_cleared' }),
    );
    expect(named.snoozeUntilMs).toBeNull();

    w.clock.advance(5 * MINUTE);
    const probe = newCaller(w);
    const started = ok(await probe.start());
    expect(speakActions(started).map((a) => (a.say.kind === 'template' ? a.say.key : a.say.kind))).toEqual([
      'greeting',
      'snoozed',
    ]);
    // A call left open stays a live track, which the list shows (US-22.3). Hang up before any
    // turn, so the row is deleted (design D2) and only the held track is under test.
    ok(await probe.hangup());
    await w.app.waitIdle();
    const second = await finishedCall(w);

    w.clock.advance(400 * DAY);
    // The session lasts 12 hours (US-21.8), so the owner signs in again.
    expect((await w.owner.login()).status).toBe(200);
    expect((await defaultList(w)).map((t) => t.id)).toEqual([first.trackId]);
    expect((await heldList(w)).map((t) => t.id)).toContain(second.trackId);
  });

  it('stops saying snoozed once the snooze has ended', async () => {
    const first = await finishedCall(w);
    const named = ok(
      await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: '1h' }),
    );
    w.clock.set(named.snoozeUntilMs ?? NOON + HOUR);

    const started = ok(await newCaller(w).start());
    expect(started.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
  });

  it('does not say snoozed to a different device', async () => {
    const first = await finishedCall(w);
    ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: '1h' }));

    const started = ok(await newCaller(w).start({ deviceId: OTHER_DEVICE_ID }));
    expect(started.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
    const second = await finishedCall(w, { deviceId: OTHER_DEVICE_ID });
    // A stranger's message is not held.
    expect((await defaultList(w)).map((t) => t.id)).toContain(second.trackId);
  });
});

// ---------------------------------------------------------------------------
// Scenario 8: Ignored and Never callers
// ---------------------------------------------------------------------------

describe('scenario 8: Ignored and Never callers', () => {
  it.each(['ignore', 'never'] as const)(
    'a %s caller gets the same response keys as a normal start, and no call row',
    async (rule) => {
      const first = await finishedCall(w);
      ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule }));

      const rowsBefore = await callCount(w);
      const chatBefore = w.ai.calls.chat.length;
      const transcribeBefore = w.ai.calls.transcribe;
      const neuronsBefore = w.ai.neurons;

      w.clock.advance(MINUTE);
      const caller = newCaller(w);
      const refused = await caller.start();
      const body = ok(refused);

      // Same keys, same value types, same shape of token as a normal start.
      expect(Object.keys(body).sort()).toEqual(REPLY_KEYS);
      expect(Object.keys(body).sort()).toEqual(Object.keys(first.started).sort());
      // `endKind` is null on a normal start and a string on a refused one, by design, so
      // nullable values are compared only when both sides carry a value.
      for (const key of Object.keys(first.started) as Array<keyof StartResponse>) {
        if (body[key] === null || first.started[key] === null) continue;
        expect(typeof body[key], key).toBe(typeof first.started[key]);
      }
      expect(body.callToken).toMatch(TOKEN_RE);
      expect(body.callToken).not.toBe(first.started.callToken);
      expect(body.page).toBe('default');
      expect(body.seq).toBe(1);
      expect(body.serverNowMs).toBe(w.clock.now());

      expect(body.ended).toBe(true);
      expect(body.endKind).toBe('not_taking_calls');
      expect(body.retryAfterSec).toBeNull();
      expect(body.actions).toEqual([
        { tag: 'speak', say: { kind: 'template', key: 'not_taking_calls', lang: 'en' }, style: 'normal' },
      ]);
      expect(refused.headers.get('Content-Type')?.toLowerCase()).toContain('application/json');

      // Nothing was stored, and no model work was done.
      expect(await callCount(w)).toBe(rowsBefore);
      expect(w.ai.calls.chat.length).toBe(chatBefore);
      expect(w.ai.calls.transcribe).toBe(transcribeBefore);
      expect(w.ai.neurons).toBe(neuronsBefore);

      // The token was never stored: it opens nothing.
      expect((await caller.speechDone()).status).toBe(401);
      // A hangup for an unknown or finished call is a quiet 200 with no actions (US-12.6).
      const bye = await caller.hangup();
      expect(bye.status).toBe(200);
      expect(bye.body?.ended).toBe(true);
      expect(bye.body?.actions).toEqual([]);

      // The caller learns nothing beyond the one spoken line.
      const text = withoutTemplateKeys(JSON.stringify(body));
      expect(text).not.toMatch(FORBIDDEN);
    },
  );

  it('puts nothing on the deck for an ignored or never caller', async () => {
    const first = await finishedCall(w);
    ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'never' }));

    for (let i = 0; i < 3; i += 1) {
      w.clock.advance(MINUTE);
      const body = ok(await newCaller(w).start());
      expect(body.endKind).toBe('not_taking_calls');
    }

    expect((await heldList(w)).map((t) => t.id)).toEqual([first.trackId]);
    expect(ok(await w.owner.live()).calls).toEqual([]);
    expect(await callCount(w)).toBe(1);
  });

  it('gives the same answer on every start, whatever the number of attempts', async () => {
    const first = await finishedCall(w);
    ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'ignore' }));

    const bodies: StartResponse[] = [];
    for (let i = 0; i < 4; i += 1) {
      w.clock.advance(MINUTE);
      bodies.push(ok(await newCaller(w).start()));
    }
    const tokens = new Set(bodies.map((b) => b.callToken));
    expect(tokens.size).toBe(4);
    for (const body of bodies) {
      expect(body.actions).toEqual(bodies[0]?.actions);
      expect(body.endKind).toBe('not_taking_calls');
    }
  });

  it('applies only to the device that was named, not to another one', async () => {
    const first = await finishedCall(w);
    ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'never' }));

    const other = ok(await newCaller(w).start({ deviceId: OTHER_DEVICE_ID }));
    expect(other.ended).toBe(false);
    expect(other.endKind).toBeNull();
    expect(other.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
    // And a caller who sends no device id is not matched either.
    const anonymous = ok(await newCaller(w).start({ deviceId: null }));
    expect(anonymous.ended).toBe(false);
  });

  it('ignores in the caller language of the request', async () => {
    const first = await finishedCall(w);
    ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'ignore' }));

    for (const lang of ['en', 'ru', 'tg'] as const) {
      const body = ok(await newCaller(w).start({ lang }));
      expect(body.actions).toEqual([
        { tag: 'speak', say: { kind: 'template', key: 'not_taking_calls', lang }, style: 'normal' },
      ]);
    }
  });

  it('ends the call at once for everyone when the owner default rule is ignore', async () => {
    const normal = ok(await newCaller(w).start({ deviceId: OTHER_DEVICE_ID }));
    expect(normal.ended).toBe(false);
    const rowsBefore = await callCount(w);

    await updateSettings(w, { defaultRule: 'ignore' });
    w.clock.advance(MINUTE);
    const body = ok(await newCaller(w).start({ deviceId: null }));
    expect(Object.keys(body).sort()).toEqual(Object.keys(normal).sort());
    expect(body.ended).toBe(true);
    expect(body.endKind).toBe('not_taking_calls');
    expect(await callCount(w)).toBe(rowsBefore);
  });

  it('is undone when the owner removes the caller rule', async () => {
    const first = await finishedCall(w);
    const named = ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'never' }));
    expect(ok(await newCaller(w).start()).endKind).toBe('not_taking_calls');

    const removed = await w.owner.deleteCaller(named.id);
    expect(removed.status).toBe(204);
    expect(await callerCount(w)).toBe(0);

    w.clock.advance(MINUTE);
    const again = ok(await newCaller(w).start());
    expect(again.ended).toBe(false);
    expect(again.endKind).toBeNull();
    expect(again.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
    expect(await callCount(w)).toBe(2);
  });

  it('is undone when the owner sets the rule back to answer', async () => {
    const first = await finishedCall(w);
    const named = ok(await w.owner.nameCaller(first.trackId, { name: 'Aziz', rule: 'ignore' }));
    expect(ok(await newCaller(w).start()).endKind).toBe('not_taking_calls');

    ok(await w.owner.updateCaller(named.id, { rule: 'answer' }));
    const again = ok(await newCaller(w).start());
    expect(again.ended).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Scenario 25: the owner deletes a live track
// ---------------------------------------------------------------------------

describe('scenario 25: the owner deletes a live track', () => {
  async function liveTrackId(): Promise<string> {
    const live = ok(await w.owner.live());
    expect(live.calls).toHaveLength(1);
    const first = live.calls[0];
    if (first === undefined) throw new Error('scenarios-rules: no live call');
    return first.id;
  }

  it('makes the caller next request 401 and removes the row', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    const id = await liveTrackId();
    expect(await callCount(w)).toBe(1);

    const removed = await w.owner.delete(id);
    expect(removed.status).toBe(204);

    // The row is gone, not hidden.
    expect(await callCount(w)).toBe(0);
    expect((await w.owner.detail(id)).status).toBe(404);
    expect(await heldList(w)).toEqual([]);
    expect(ok(await w.owner.live()).calls).toEqual([]);

    // Every caller request after that gets the same answer as an unknown token.
    const chatBefore = w.ai.calls.chat.length;
    const transcribeBefore = w.ai.calls.transcribe;
    const next = await caller.speechDone();
    expect(next.status).toBe(401);
    expect(errorCodeOf(next)).toBe('unauthorized');
    const turn = await caller.turn(whisper.reason.en.text, { skipScript: true });
    expect(turn.status).toBe(401);
    expect(errorCodeOf(turn)).toBe('unauthorized');
    const typed = await caller.typeDigits('+992 90 000 0000');
    expect(typed.status).toBe(401);

    // No model work happened for the dead call, and no brief was written for it.
    expect(w.ai.calls.chat.length).toBe(chatBefore);
    expect(w.ai.calls.transcribe).toBe(transcribeBefore);
    await w.app.waitIdle();
    expect(w.ai.calls.chat.map((c) => c.kind)).toEqual(['screening']);
    expect(await callCount(w)).toBe(0);
    expect(await heldList(w)).toEqual([]);
  });

  it('gives a deleted call the same 401 as a token that never existed', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    await w.owner.delete(await liveTrackId());

    const deleted = await caller.speechDone();
    const unknown = await caller.speechDone({ token: 'x'.repeat(22) });
    expect(deleted.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(deleted.body).toEqual(unknown.body);
  });

  it('ends a live Haunt the same way', async () => {
    w.ai.script.chat(screeningClean, screeningScamAbove);
    w.ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    ok(await caller.speechDone());
    const entry = ok(await say(caller, whisper.reason.en));
    expect(speakActions(entry).map((a) => a.say.kind)).toEqual(['stall']);
    ok(await caller.speechDone());

    const id = await liveTrackId();
    expect((await w.owner.delete(id)).status).toBe(204);

    w.clock.advance(MINUTE);
    const tick = await caller.haunt_tick();
    expect(tick.status).toBe(401);
    const turn = await caller.turn(whisper.scamInsists.en.text, { skipScript: true });
    expect(turn.status).toBe(401);
    // Hangup is the one event that is idempotent on a dead call (US-12.6).
    const bye = await caller.hangup();
    expect(bye.status).toBe(200);
    expect(bye.body?.actions).toEqual([]);

    await w.app.waitIdle();
    expect(await callCount(w)).toBe(0);
    expect(ok(await w.owner.live()).calls).toEqual([]);
  });

  it('leaves other live calls running', async () => {
    w.ai.script.chat(screeningClean, screeningClean);
    const doomed = newCaller(w);
    ok(await doomed.start());
    ok(await doomed.speechDone());
    ok(await say(doomed, whisper.intro.en));

    w.clock.advance(MINUTE);
    const survivor = new CallerClient({ app: w.app, ai: w.ai, ip: '203.0.113.8' });
    ok(await survivor.start({ deviceId: OTHER_DEVICE_ID }));
    ok(await survivor.speechDone());

    const live = ok(await w.owner.live());
    expect(live.calls).toHaveLength(2);
    // The doomed call is the older one, and the live list is newest first.
    const doomedId = live.calls[1]?.id;
    if (doomedId === undefined) throw new Error('scenarios-rules: expected two live calls');
    expect((await w.owner.delete(doomedId)).status).toBe(204);

    expect((await doomed.speechDone()).status).toBe(401);
    // The other caller carries on as before.
    const asked = ok(await say(survivor, whisper.intro.en));
    expect(speakActions(asked).map((a) => a.say.kind)).toEqual(['generated']);
    expect(ok(await w.owner.live()).calls).toHaveLength(1);
    expect(await callCount(w)).toBe(1);
  });

  it('answers 404 for a second delete of the same track', async () => {
    w.ai.script.chat(screeningClean);
    const caller = newCaller(w);
    ok(await caller.start());
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    const id = await liveTrackId();

    expect((await w.owner.delete(id)).status).toBe(204);
    const again = await w.owner.delete(id);
    expect(again.status).toBe(404);
    expect(errorCodeOf(again)).toBe('not_found');
  });
});
