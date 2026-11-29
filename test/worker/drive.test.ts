// @project worker
// W86 (US-13, US-16.7, US-07.8, US-07.9, worker-api design 6.4, 6.5, D11). Red until W87 adds
// `src/worker/call/drive.ts`.
//
// Pins the shape of `call/drive.ts` (W87). `drive` feeds core events to `step`, executes the
// effects in order, feeds the Worker's own follow-up events (model results, the Haunt end
// guard) back through `step`, and returns what the request has to save and send. It does not
// save and it does not build the HTTP response: `finalize.ts` (W89) and the routes do that.
//
//   export interface Drive {
//     state: CallState;                    // the state after the last event
//     actions: ClientAction[];             // for the caller, in effect order (US-13.7)
//     lines: StoredLine[];                 // the dialogue so far: the stored lines first, then this
//                                          // request's lines. runModel (W85) reads it for prompts.
//     flags: Set<FlagReason>;              // the stored flags plus every `flag_track`
//     phone: { value: E164 | 'refused' | null };   // set by `save_number`, null until then
//     classify: boolean;                   // a `classify` effect was seen
//     finish: { reason: EndReason; urgent: boolean; hauntMs: number | null } | null;
//     meta: CallMeta;                      // updated by runModel after a valid turn
//     modelCalls: number;                  // LLM calls made in this request
//     hauntModelCalls: number;             // the Haunt share of `modelCalls`
//     transcribeFailures: number;          // Whisper failures in this request, from DriveOptions
//     endOverride: 'budget_spent' | 'transcribe_failed' | null;   // the real cause of a Worker-ended Haunt
//   }
//   export interface DriveOptions { readonly transcribeFailures?: number }   // default 0
//
//   drive(
//     deps: Deps, call: LoadedCall, ctx: StepContext, first: readonly CallEvent[],
//     opts?: DriveOptions,
//   ): Promise<Drive>
//
//   hauntEndGuard(deps: Deps, d: Drive, ctx: StepContext): Promise<CallEvent | null>
//
// Rules (US-13.2, design 6.4):
//   - `speak`: a machine line is appended to `lines` (`r: 'm'`, `at: ctx.nowMs`) and a
//     `ClientAction.speak` is sent with the `SpeakSpec` exactly as the core gave it. The style
//     is `speakStyle(before, after)`. The line's phase `p` is 'haunt' exactly when the style is
//     'possessed', and 'screen' otherwise.
//   - `listen` and `show_keypad` are sent as they are.
//   - `readback`: `{ tag: 'readback', number, ...buildReadback(number, lang), lang }`.
//   - `save_number`, `flag_track`, `classify`, `finish` change the Drive and send nothing.
//   - A `caller_turn` event appends the caller's text to `lines` before `step` runs, scrubbed
//     (`appendCaller`), with the phase of the state it arrives in.
//   - `ask_model` is answered by `runModel`, and its event is processed right after the
//     remaining effects of the step. One `ModelTurnState` lives for the whole request, so a
//     turn gets at most one request and one repair.
//   - `hauntEndGuard` runs after every processed event. While `d.state.tag === 'haunt'` it
//     returns `{ tag: 'owner_stop' }` once, and sets `d.endOverride`:
//       'budget_spent'      when the day's budget is `spent` (read from `usage_daily`),
//       'transcribe_failed' when `d.transcribeFailures >= 2`.
//     Budget wins when both hold. It returns null when `endOverride` is already set, when the
//     state is not Haunt, and when neither condition holds (budget `low` is not enough).
//     `drive` queues the returned event behind the events already waiting.
//   - `drive` does not apply `endOverride` to `finish.reason`: the core's own reason
//     ('owner_stop') stays in `finish`, and `finalize.ts` lets the override win in the row.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildReadback, parseScreeningTurn, step } from '../../src/core';
import type { CallEvent, CallState, StepContext } from '../../src/core';
import type { ClientAction } from '../../src/shared/api';
import { utcDay } from '../../src/worker/budget';
import { sha256 } from '../../src/worker/crypto';
import { insertCall } from '../../src/worker/db/calls';
import type { CallSave } from '../../src/worker/db/calls';
import type { CallMeta, CtxSnapshot, StoredLine } from '../../src/worker/db/rows';
import { addNeurons, readBudget } from '../../src/worker/db/usage';
import type { Deps } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { drive, hauntEndGuard } from '../../src/worker/call/drive';
import type { Drive, DriveOptions } from '../../src/worker/call/drive';
import { withCall } from '../../src/worker/call/load';
import type { LoadedCall } from '../../src/worker/call/load';
import { TEST_NUMBER, defaultCtx, ev, stateAt } from '../core/helpers/machine-fixtures';
import { createFakeAi } from './helpers/fake-ai';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('drive.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants and token. Not real credentials.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const DAY = utcDay(T0);
const TOKEN = 'invented-call-token-drive-0001';
const ID = 'call-drive-aaaaaaaaaa1';
const CTX = defaultCtx({ nowMs: T0 });

const SNAPSHOT: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: { defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null } },
};
const META: CallMeta = { haveName: false, haveReason: false, lastHauntMove: null };
const LINES: readonly StoredLine[] = [
  { r: 'm', say: { kind: 'template', key: 'greeting', lang: 'en' }, at: T0 - 5_000, p: 'screen' },
];

const VALID_SCREENING = JSON.stringify({
  text: 'Which bicycle do you mean?',
  done: false,
  have_name: true,
  have_reason: true,
  intent: 'ask',
  claims_real: false,
  assessment: null,
});
// The model's private guess. It must never reach the caller (US-13.3).
const SCAM_GUESS_SCREENING = JSON.stringify({
  text: 'Which company is this?',
  done: false,
  have_name: false,
  have_reason: true,
  intent: 'ask',
  claims_real: false,
  assessment: { kind: 'SCAM', confidence: 0.5 },
});
const INVALID_SCREENING = JSON.stringify({ text: '' });
const VALID_HAUNT = JSON.stringify({
  text: 'Your cart is blocked? I do not have a cart.',
  move: 'mishear',
  claims_real: false,
  distress: false,
});

interface Harness {
  readonly deps: Deps;
  readonly ai: ReturnType<typeof createFakeAi>;
}

function harness(): Harness {
  const ai = createFakeAi();
  const deps: Deps = {
    db,
    ai,
    // drive never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('drive.test: drive must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: () => T0,
    random: (n) => new Uint8Array(n),
    secrets: null,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: 'https://answering-machine.example',
  };
  return { deps, ai };
}

// The save that keeps the row as loaded. drive does not save, so the tests only need
// something valid to hand back to withCall.
function keep(call: LoadedCall): CallSave {
  return {
    stateJson: call.row.state_json,
    dialogueJson: call.row.dialogue_json,
    flagsJson: call.row.flags_json,
    metaJson: call.row.meta_json,
    phoneE164: call.row.phone_e164,
    phoneStatus: call.row.phone_status,
    phoneHash: null,
    haunted: false,
    hauntStartedAt: null,
    hauntMs: null,
    modelCalls: 0,
    hauntModelCalls: 0,
    audioBytes: 0,
    pendingCmd: null,
    status: 'live',
    tokenHash: call.tokenHash,
    endedAt: null,
    endReason: null,
    urgent: false,
  };
}

interface RunOptions extends DriveOptions {
  readonly ctx?: StepContext;
  readonly lines?: readonly StoredLine[];
}

// Stores a live call in `state` and runs `drive` on it through the real lock and load.
async function run(
  h: Harness,
  state: CallState,
  events: readonly CallEvent[],
  options: RunOptions = {},
): Promise<Drive> {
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
      dialogueJson: JSON.stringify(options.lines ?? LINES),
      deviceHash: null,
    },
    T0 - 10_000,
  );
  const driveOptions: DriveOptions =
    options.transcribeFailures === undefined ? {} : { transcribeFailures: options.transcribeFailures };
  const result = await withCall(h.deps, TOKEN, 1, async (call) => ({
    save: keep(call),
    value: await drive(h.deps, call, options.ctx ?? CTX, events, driveOptions),
  }));
  if (!result.ok) throw new Error(`drive.test: withCall failed with ${result.error}`);
  return result.value;
}

// One readable key per client action, in order.
function keys(actions: readonly ClientAction[]): string[] {
  return actions.map((a): string => {
    if (a.tag !== 'speak') return a.tag;
    switch (a.say.kind) {
      case 'template':
        return `speak:${a.say.key}`;
      case 'stall':
        return `speak:stall`;
      case 'generated':
        return 'speak:generated';
      case 'personal':
        return 'speak:personal';
    }
  });
}

function newLines(d: Drive): StoredLine[] {
  return d.lines.slice(LINES.length);
}

const CLIENT_TAGS: readonly string[] = ['speak', 'listen', 'show_keypad', 'readback'];

function onlyClientTags(actions: readonly ClientAction[]): boolean {
  return actions.every((a) => CLIENT_TAGS.includes(a.tag));
}

// Every property name in a JSON value, at any depth.
function propertyNames(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) propertyNames(item, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      propertyNames(v, out);
    }
  }
  return out;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM usage_daily').run();
});

describe('drive: speak (US-13.2, US-13.5, US-13.7)', () => {
  it('appends a stored machine line and sends a speak action with the SpeakSpec as given', async () => {
    const h = harness();

    const d = await run(h, stateAt('idle'), [ev.start()]);

    const say = { kind: 'template', key: 'greeting', lang: 'en' } as const;
    expect(d.actions).toEqual([{ tag: 'speak', say, style: 'normal' }]);
    expect(newLines(d)).toEqual([{ r: 'm', say, at: T0, p: 'screen' }]);
    expect(d.state.tag).toBe('greeting');
    expect(d.lines.slice(0, LINES.length)).toEqual(LINES);
  });

  it('keeps the order of the effects: heard before, greeting, snoozed', async () => {
    const h = harness();
    const ctx = defaultCtx({ nowMs: T0, deviceFlaggedScam: true, rule: 'not_now' });

    const d = await run(h, stateAt('idle'), [ev.start()], { ctx });

    expect(keys(d.actions)).toEqual(['speak:heard_before', 'speak:greeting', 'speak:snoozed']);
    expect(newLines(d).map((l) => (l.r === 'm' ? l.say : null))).toEqual(d.actions.map((a) => (a.tag === 'speak' ? a.say : null)));
  });

  it('returns the owner personal greeting exactly as written', async () => {
    const h = harness();
    const text = 'Mom, I am in class. I will call after four.';
    const ctx = defaultCtx({ nowMs: T0, greeting: { kind: 'personal', text } });

    const d = await run(h, stateAt('idle'), [ev.start()], { ctx });

    expect(d.actions).toEqual([
      { tag: 'speak', say: { kind: 'personal', text, lang: 'en' }, style: 'normal' },
    ]);
  });

  it('sends listen and show_keypad as they are, after the speak that precedes them', async () => {
    const h = harness();

    const d = await run(h, stateAt('ask_number', { callerTurns: 1, questionsAsked: 2 }), [ev.silence()]);

    expect(keys(d.actions)).toEqual(['speak:readback_retry', 'listen', 'show_keypad']);
    expect(newLines(d)).toHaveLength(1);
  });

  it('sends listen after the greeting is done', async () => {
    const h = harness();

    const d = await run(h, stateAt('greeting'), [ev.speechDone()]);

    expect(d.actions).toEqual([{ tag: 'listen' }]);
    expect(newLines(d)).toEqual([]);
  });

  it('uses the possessed style when Haunt starts and stores that line as a Haunt line', async () => {
    const h = harness();
    const state = stateAt('asking', { questionsAsked: 1, callerTurns: 1 });

    const d = await run(h, state, [ev.ownerHaunt()]);

    expect(d.state.tag).toBe('haunt');
    expect(d.actions).toHaveLength(1);
    const action = d.actions[0];
    expect(action?.tag).toBe('speak');
    expect(action?.tag === 'speak' ? action.style : null).toBe('possessed');
    expect(newLines(d).map((l) => l.p)).toEqual(['haunt']);
  });

  it('keeps the drop-back line in the normal voice and stores it as a screening line', async () => {
    const h = harness();
    const state = stateAt('haunt', { questionsAsked: 2, callerTurns: 3 }, { phase: 'listening', startedAtMs: T0 - 60_000 });

    const d = await run(h, state, [ev.callerTurn('I am a real buyer')]);

    expect(d.state.tag).toBe('asking');
    expect(d.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'haunt_drop', lang: 'en' }, style: 'normal' },
    ]);
    // The caller's own words arrived while the call was in Haunt.
    expect(newLines(d).map((l) => `${l.r}:${l.p}`)).toEqual(['c:haunt', 'm:screen']);
    expect(d.flags.has('caller_said_real_while_haunted')).toBe(true);
    expect(h.ai.calls.chat).toHaveLength(0);
  });
});

describe('drive: readback (US-13.2)', () => {
  it('builds the readback action with buildReadback for the call language', async () => {
    const h = harness();

    const d = await run(h, stateAt('ask_number', { callerTurns: 2, questionsAsked: 2 }), [
      ev.digitsTyped('+992 90 000 0000'),
    ]);

    expect(d.actions).toEqual([
      { tag: 'readback', number: TEST_NUMBER, ...buildReadback(TEST_NUMBER, 'en'), lang: 'en' },
    ]);
    expect(d.state.tag).toBe('readback');
  });

  it('reads a Tajik call back with the Russian words, as buildReadback does', async () => {
    const h = harness();

    const d = await run(h, stateAt('ask_number', { lang: 'tg', callerTurns: 2, questionsAsked: 2 }), [
      ev.digitsTyped('+992 90 000 0000'),
    ]);

    expect(d.actions).toEqual([
      { tag: 'readback', number: TEST_NUMBER, ...buildReadback(TEST_NUMBER, 'tg'), lang: 'tg' },
    ]);
  });
});

describe('drive: effects that stay on the Worker side (US-13.2, US-13.3)', () => {
  it('save_number and classify change the Drive and send only the closing line', async () => {
    const h = harness();
    const state = stateAt('readback', { callerTurns: 2, questionsAsked: 2 }, { candidate: TEST_NUMBER });

    const d = await run(h, state, [ev.confirmYes()]);

    expect(d.phone.value).toBe(TEST_NUMBER);
    expect(d.classify).toBe(true);
    expect(d.finish).toBeNull();
    expect(keys(d.actions)).toEqual(['speak:closing']);
    expect(onlyClientTags(d.actions)).toBe(true);
  });

  it('a refused number sets phone to refused and the flag, and sends nothing for either', async () => {
    const h = harness();

    const d = await run(h, stateAt('ask_number', { callerTurns: 2, questionsAsked: 2 }), [ev.refusedNumber()]);

    expect(d.phone.value).toBe('refused');
    expect(d.flags.has('number_refused')).toBe(true);
    expect(d.classify).toBe(true);
    expect(keys(d.actions)).toEqual(['speak:closing']);
  });

  it('flag_track adds to the flag set and sends nothing for it', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCREENING);
    const state = stateAt('listening', { questionsAsked: 1, callerTurns: 1 });

    const d = await run(h, state, [ev.callerTurn('This is an emergency')]);

    expect(d.flags.has('urgent')).toBe(true);
    // The emergency line first, then the model's question: the order of the effects.
    expect(keys(d.actions)).toEqual(['speak:emergency', 'speak:generated']);
    expect(onlyClientTags(d.actions)).toBe(true);
  });

  it('finish sets the finish result and sends no action', async () => {
    const h = harness();
    const state = stateAt('closing', { callerTurns: 2, classifyEmitted: true, flags: ['urgent'] });

    const d = await run(h, state, [ev.speechDone()]);

    expect(d.finish).toEqual({ reason: 'completed', urgent: true, hauntMs: null });
    expect(d.state.tag).toBe('ended');
    expect(d.actions).toEqual([]);
    expect(d.classify).toBe(false);
  });

  it('a hangup after a caller turn asks for classification and sends nothing', async () => {
    const h = harness();

    const d = await run(h, stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), [ev.hangup()]);

    expect(d.classify).toBe(true);
    expect(d.finish).toEqual({ reason: 'hangup', urgent: false, hauntMs: null });
    expect(d.actions).toEqual([]);
  });

  it('a hangup before any caller turn finishes without classification', async () => {
    const h = harness();

    const d = await run(h, stateAt('greeting'), [ev.hangup()]);

    expect(d.classify).toBe(false);
    expect(d.finish).toEqual({ reason: 'no_message', urgent: false, hauntMs: null });
  });

  it('rate_limited persists its end reason and sends nothing', async () => {
    const h = harness();

    const d = await run(h, stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), [ev.rateLimited()]);

    expect(d.state.tag).toBe('ended');
    expect(d.finish).toEqual({ reason: 'rate_limited', urgent: false, hauntMs: null });
    expect(d.actions).toEqual([]);
    expect(d.endOverride).toBeNull();
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('budget_spent persists its end reason and sends the out of tape line, with no AI call', async () => {
    const h = harness();

    const d = await run(h, stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), [ev.budgetSpent()]);

    expect(d.state.tag).toBe('ended');
    expect(d.finish).toEqual({ reason: 'budget_spent', urgent: false, hauntMs: null });
    expect(d.classify).toBe(false);
    expect(d.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'out_of_tape', lang: 'en' }, style: 'normal' },
    ]);
    expect(d.endOverride).toBeNull();
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(h.ai.calls.transcribe).toBe(0);
  });
});

describe('drive: caller text and model turns (US-11.8, US-32.3, D6)', () => {
  it('stores the caller text scrubbed and sends the model only the scrubbed text', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCREENING);
    const state = stateAt('listening', { questionsAsked: 1, callerTurns: 1 });

    const d = await run(h, state, [ev.callerTurn('My card is 4111 1111 1111 1111 and I am Aziz')]);

    const caller = newLines(d).find((l) => l.r === 'c');
    expect(caller?.p).toBe('screen');
    expect(caller?.at).toBe(T0);
    expect(caller !== undefined && caller.r === 'c' ? caller.t : '').toContain('[number]');
    expect(JSON.stringify(d.lines)).not.toContain('4111');
    const prompt = h.ai.calls.chat[0]?.messages.at(-1)?.content ?? '';
    expect(prompt).toContain('Aziz');
    expect(prompt).not.toContain('4111');
  });

  it('feeds an ask_model result back and speaks the model question as the core gave it', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCREENING);
    const state = stateAt('listening', { questionsAsked: 1, callerTurns: 1 });

    const d = await run(h, state, [ev.callerTurn('I am calling about the blue bicycle.')]);

    expect(d.state.tag).toBe('asking');
    expect(d.actions).toEqual([
      { tag: 'speak', say: { kind: 'generated', text: 'Which bicycle do you mean?', lang: 'en' }, style: 'normal' },
    ]);
    expect(newLines(d).map((l) => `${l.r}:${l.p}`)).toEqual(['c:screen', 'm:screen']);
    expect(d.modelCalls).toBe(1);
    expect(d.hauntModelCalls).toBe(0);
    expect(d.meta).toEqual({ haveName: true, haveReason: true, lastHauntMove: null });
    expect(h.ai.calls.chat).toHaveLength(1);
  });

  it('does not edit generated text: it equals what step gives for the same turn', async () => {
    const h = harness();
    // Over the 25 word limit, so the core has to shape it, or replace it with a fixed question.
    const long = JSON.stringify({
      text: `${Array.from({ length: 30 }, () => 'alpha').join(' ')}?`,
      done: false,
      have_name: false,
      have_reason: false,
      intent: 'ask',
      claims_real: false,
      assessment: null,
    });
    h.ai.script.chat(long);
    const listening = stateAt('listening', { questionsAsked: 1, callerTurns: 1 });
    const turnEvent = ev.callerTurn('Hello, it is about the listing.');
    const parsed = parseScreeningTurn(long);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const thinking = step(listening, turnEvent, CTX).state;
    const expected = step(thinking, ev.modelTurn(parsed.value), CTX).effects.flatMap((e) =>
      e.tag === 'speak' ? [e.say] : [],
    );

    const d = await run(h, listening, [turnEvent]);

    expect(d.actions.flatMap((a) => (a.tag === 'speak' ? [a.say] : []))).toEqual(expected);
    expect(expected).toHaveLength(1);
  });

  it('repairs once: an invalid answer then a valid one gives two model calls and one question', async () => {
    const h = harness();
    h.ai.script.chat(INVALID_SCREENING, VALID_SCREENING);
    const state = stateAt('listening', { questionsAsked: 1, callerTurns: 1 });

    const d = await run(h, state, [ev.callerTurn('I am calling about the blue bicycle.')]);

    expect(h.ai.calls.chat).toHaveLength(2);
    expect(d.modelCalls).toBe(2);
    expect(keys(d.actions)).toEqual(['speak:generated']);
    const repair = h.ai.calls.chat[1]?.messages.at(-1)?.content ?? '';
    expect(repair).toContain('code: ');
  });

  it('falls back to a fixed question after two invalid answers, with no third call', async () => {
    const h = harness();
    h.ai.script.chat(INVALID_SCREENING, INVALID_SCREENING);
    const state = stateAt('listening', { questionsAsked: 1, callerTurns: 1 });

    const d = await run(h, state, [ev.callerTurn('I am calling about the blue bicycle.')]);

    expect(h.ai.calls.chat).toHaveLength(2);
    expect(d.modelCalls).toBe(2);
    expect(keys(d.actions)).toEqual(['speak:ask_who']);
  });

  it('runs a Haunt model turn and speaks it in the possessed voice', async () => {
    const h = harness();
    h.ai.script.chat(VALID_HAUNT);
    const state = stateAt('haunt', { questionsAsked: 2, callerTurns: 3 }, { phase: 'listening', startedAtMs: T0 - 60_000 });

    const d = await run(h, state, [ev.callerTurn('Your card is blocked.')]);

    expect(d.actions).toEqual([
      {
        tag: 'speak',
        say: { kind: 'generated', text: 'Your cart is blocked? I do not have a cart.', lang: 'en' },
        style: 'possessed',
      },
    ]);
    expect(d.modelCalls).toBe(1);
    expect(d.hauntModelCalls).toBe(1);
    expect(d.meta.lastHauntMove).toBe('mishear');
    expect(d.finish).toBeNull();
    expect(newLines(d).map((l) => `${l.r}:${l.p}`)).toEqual(['c:haunt', 'm:haunt']);
  });
});

describe('drive: nothing the caller must not learn (US-13.3)', () => {
  const FORBIDDEN_KEYS = [
    'rule',
    'flag',
    'flags',
    'verdict',
    'assessment',
    'confidence',
    'classification',
    'hauntMs',
    'hauntStartedAt',
    'startedAtMs',
    'counter',
    'score',
    'urgent',
    'reason',
    'endReason',
    'snoozeUntil',
    'blocked',
    'type',
  ];
  const VERDICTS = ['SCAM', 'SALES', 'REAL', 'UNCLASSIFIED'];

  async function scenarios(): Promise<Array<{ name: string; d: Drive }>> {
    const out: Array<{ name: string; d: Drive }> = [];
    const h1 = harness();
    h1.ai.script.chat(SCAM_GUESS_SCREENING);
    out.push({
      name: 'screening turn with a SCAM guess',
      d: await run(h1, stateAt('listening', { questionsAsked: 1, callerTurns: 1 }), [
        ev.callerTurn('This is your bank. Tell me the SMS code.'),
      ]),
    });
    await db.prepare('DELETE FROM calls').run();

    const h2 = harness();
    out.push({
      name: 'owner Haunt tap',
      d: await run(h2, stateAt('asking', { questionsAsked: 1, callerTurns: 1 }), [ev.ownerHaunt()]),
    });
    await db.prepare('DELETE FROM calls').run();

    const h3 = harness();
    out.push({
      name: 'drop back to screening',
      d: await run(
        h3,
        stateAt('haunt', { questionsAsked: 2, callerTurns: 3 }, { phase: 'listening', startedAtMs: T0 - 60_000 }),
        [ev.callerTurn('I am a real buyer')],
      ),
    });
    await db.prepare('DELETE FROM calls').run();

    const h4 = harness();
    out.push({
      name: 'closing with a confirmed number',
      d: await run(
        h4,
        stateAt('readback', { callerTurns: 2, questionsAsked: 2 }, { candidate: TEST_NUMBER }),
        [ev.confirmYes()],
      ),
    });
    await db.prepare('DELETE FROM calls').run();

    const h5 = harness();
    out.push({
      name: 'owner stop in Haunt',
      d: await run(
        h5,
        stateAt('haunt', { questionsAsked: 2, callerTurns: 3 }, { phase: 'listening', startedAtMs: T0 - 120_000 }),
        [ev.ownerStop()],
      ),
    });
    return out;
  }

  it('sends no verdict, rule, flag, counter or reason key, and no verdict value', async () => {
    for (const { name, d } of await scenarios()) {
      const json = JSON.stringify(d.actions);
      const names = propertyNames(d.actions);
      for (const key of FORBIDDEN_KEYS) {
        expect(names.has(key), `${name}: key ${key}`).toBe(false);
      }
      for (const verdict of VERDICTS) {
        expect(json.includes(`"${verdict}"`), `${name}: value ${verdict}`).toBe(false);
      }
      expect(onlyClientTags(d.actions), `${name}: tags`).toBe(true);
    }
  });
});

describe('hauntEndGuard (US-16.7, US-07.9, D11)', () => {
  const HAUNT_STATE = (): CallState =>
    stateAt('haunt', { questionsAsked: 2, callerTurns: 3 }, { phase: 'listening', startedAtMs: T0 - 60_000 });

  it('feeds owner_stop once with budget_spent when the budget is spent in Haunt', async () => {
    const h = harness();
    const d = await run(h, HAUNT_STATE(), []);
    await addNeurons(db, DAY, 9_500);

    const first = await hauntEndGuard(h.deps, d, CTX);
    const second = await hauntEndGuard(h.deps, d, CTX);

    expect(first).toEqual({ tag: 'owner_stop' });
    expect(d.endOverride).toBe('budget_spent');
    expect(second).toBeNull();
    expect(d.endOverride).toBe('budget_spent');
  });

  it('also fires when the day was marked out of quota', async () => {
    const h = harness();
    const d = await run(h, HAUNT_STATE(), []);
    await db.prepare('INSERT INTO usage_daily (day, neurons, quota_hit) VALUES (?, 10, 1)').bind(DAY).run();

    expect(await hauntEndGuard(h.deps, d, CTX)).toEqual({ tag: 'owner_stop' });
    expect(d.endOverride).toBe('budget_spent');
  });

  it('feeds owner_stop with transcribe_failed after two Whisper failures', async () => {
    const h = harness();
    const d = await run(h, HAUNT_STATE(), [], { transcribeFailures: 2 });

    expect(d.transcribeFailures).toBe(2);
    expect(await hauntEndGuard(h.deps, d, CTX)).toEqual({ tag: 'owner_stop' });
    expect(d.endOverride).toBe('transcribe_failed');
  });

  it('prefers budget_spent when both conditions hold', async () => {
    const h = harness();
    const d = await run(h, HAUNT_STATE(), [], { transcribeFailures: 2 });
    await addNeurons(db, DAY, 9_500);

    await hauntEndGuard(h.deps, d, CTX);

    expect(d.endOverride).toBe('budget_spent');
  });

  it('does nothing when the budget is only low (templates only, Whisper stays on)', async () => {
    const h = harness();
    const d = await run(h, HAUNT_STATE(), []);
    await addNeurons(db, DAY, 8_000);
    expect((await readBudget(db, DAY)).state).toBe('low');

    expect(await hauntEndGuard(h.deps, d, CTX)).toBeNull();
    expect(d.endOverride).toBeNull();
  });

  it('does nothing after a single Whisper failure', async () => {
    const h = harness();
    const d = await run(h, HAUNT_STATE(), [], { transcribeFailures: 1 });

    expect(await hauntEndGuard(h.deps, d, CTX)).toBeNull();
    expect(d.endOverride).toBeNull();
  });

  it('does nothing outside Haunt, even with the budget spent', async () => {
    const h = harness();
    const d = await run(h, stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), [], { transcribeFailures: 2 });
    await addNeurons(db, DAY, 9_500);

    expect(await hauntEndGuard(h.deps, d, CTX)).toBeNull();
    expect(d.endOverride).toBeNull();
  });

  it('ends a Haunt when the budget is already spent, with the Haunt end line and the core reason', async () => {
    const h = harness();
    await addNeurons(db, DAY, 9_500);

    const d = await run(h, HAUNT_STATE(), [ev.hauntTick()]);

    expect(d.state.tag).toBe('ended');
    expect(d.endOverride).toBe('budget_spent');
    // The core's own reason stays in `finish`. finalize.ts lets the override win in the row.
    expect(d.finish).toEqual({ reason: 'owner_stop', urgent: false, hauntMs: 60_000 });
    expect(d.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'haunt_end', lang: 'en' }, style: 'possessed' },
    ]);
    expect(newLines(d).map((l) => l.p)).toEqual(['haunt']);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('ends a Haunt when quota arrives mid-request: the stall line first, then the end line', async () => {
    const h = harness();
    h.ai.script.chat('quota');

    const d = await run(h, HAUNT_STATE(), [ev.callerTurn('Your card is blocked.')]);

    expect(d.state.tag).toBe('ended');
    expect(d.endOverride).toBe('budget_spent');
    expect(keys(d.actions)).toEqual(['speak:stall', 'speak:haunt_end']);
    expect(d.actions.every((a) => a.tag === 'speak' && a.style === 'possessed')).toBe(true);
    expect(d.finish?.reason).toBe('owner_stop');
    expect(d.modelCalls).toBe(1);
    expect(d.hauntModelCalls).toBe(1);
    expect(h.ai.calls.chat).toHaveLength(1);
    expect((await readBudget(db, DAY)).quotaHit).toBe(true);
  });

  it('ends a Haunt after two Whisper failures in the request, once', async () => {
    const h = harness();

    const d = await run(h, HAUNT_STATE(), [ev.silence()], { transcribeFailures: 2 });

    expect(d.state.tag).toBe('ended');
    expect(d.endOverride).toBe('transcribe_failed');
    expect(keys(d.actions)).toEqual(['speak:stall', 'speak:haunt_end']);
    expect(d.finish).toEqual({ reason: 'owner_stop', urgent: false, hauntMs: 60_000 });
  });

  it('does not end a Haunt on one Whisper failure: the stall plays and the call goes on', async () => {
    const h = harness();

    const d = await run(h, HAUNT_STATE(), [ev.silence()], { transcribeFailures: 1 });

    expect(d.state.tag).toBe('haunt');
    expect(d.endOverride).toBeNull();
    expect(d.finish).toBeNull();
    expect(keys(d.actions)).toEqual(['speak:stall']);
  });

  it('leaves an owner stop alone: no override, the core reason stays', async () => {
    const h = harness();

    const d = await run(h, HAUNT_STATE(), [ev.ownerStop()]);

    expect(d.state.tag).toBe('ended');
    expect(d.endOverride).toBeNull();
    expect(d.finish).toEqual({ reason: 'owner_stop', urgent: false, hauntMs: 60_000 });
    expect(keys(d.actions)).toEqual(['speak:haunt_end']);
  });

  it('keeps the cap: an event after 10 minutes ends the Haunt as haunt_cap, with no override', async () => {
    const h = harness();
    const state = stateAt('haunt', { questionsAsked: 2, callerTurns: 3 }, { phase: 'listening', startedAtMs: T0 - 600_000 });

    const d = await run(h, state, [ev.hauntTick()]);

    expect(d.finish).toEqual({ reason: 'haunt_cap', urgent: false, hauntMs: 600_000 });
    expect(d.endOverride).toBeNull();
  });
});
