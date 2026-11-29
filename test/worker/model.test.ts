// @project worker
// W84 (US-07.7, 07.12, US-11.8, 11.10, US-04.6, worker-api design 6.4). Red until W85 adds
// `src/worker/call/model.ts`.
//
// Pins the shape of `call/model.ts` (W85). `runModel` turns one `ask_model` effect into the
// next core event. It is the only place that decides whether the LLM may be called for a
// conversation turn, calls it, counts the Neurons and parses the answer:
//
//   interface ModelDrive {                       // the part of the driver (W87) that runModel reads and updates
//     readonly state: CallState;                 // the state after the step that emitted ask_model
//     readonly lines: readonly StoredLine[];     // the dialogue so far (already scrubbed)
//     readonly page: PageId;
//     meta: CallMeta;                            // runModel replaces it after a valid turn
//     modelCalls: number;                        // LLM calls made in this request, runModel adds 1 per call
//     hauntModelCalls: number;                   // the Haunt share of `modelCalls`, in this request
//     readonly hauntModelCallsStored: number;    // Haunt calls already saved by earlier requests
//   }
//   interface ModelTurnState {                   // lives for one caller turn, shared by the request and its repair
//     modelCalls: number;                        // runModel adds 1 per call
//     lastError: RepairHint | null;              // code and field of the last rejected answer, never its text
//   }
//   type AskModelEffect = Extract<Effect, { tag: 'ask_model' }>;
//
//   runModel(
//     deps: Deps, d: ModelDrive, ctx: StepContext, eff: AskModelEffect, turn: ModelTurnState,
//   ): Promise<CallEvent>
//
// Steps (design 6.4), in this order. The budget is read from `usage_daily` for the UTC day of
// `ctx.nowMs` at the start of the call:
//   1. A Haunt stall (`eff.kind === 'stall'`) with budget `low` or `spent`, or with
//      `hauntModelCallsStored + hauntModelCalls >= HAUNT_MAX_MODEL_TURNS`, gives
//      `{ tag: 'budget_spent' }`. No chat call.
//   2. `turn.modelCalls >= 2` gives `{ tag: 'model_invalid_twice' }`. No chat call.
//   3. Build the prompt from the core input types. `eff.repair` adds the repair hint from
//      `turn.lastError`.
//   4. One `deps.ai.chat`. Its Neuron estimate (llamaNeurons of the input and output sizes, the
//      input size only for a failed call) is added to `usage_daily` straight away.
//   5. `quota`: the day is marked `quota_hit` and the result is `budget_spent`.
//   6. `unavailable` or `bad_response`: `{ tag: 'model_turn', turn: null }` and
//      `turn.lastError = { code: 'empty', field: null }`.
//   7. Parse with `parseScreeningTurn` (kind `question`) or `parseHauntTurn` (kind `stall`).
//      Valid: `meta` is updated (`haveName` and `haveReason` from a screening turn,
//      `lastHauntMove` from a Haunt turn) and the result is `{ tag: 'model_turn', turn }`.
//      Invalid: `{ tag: 'model_turn', turn: null }` and `turn.lastError` holds the parse error
//      code and field (null when the error has none).
//
// Budget `low` does not stop a screening question: a call in progress may finish (US-07.6).

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CallState, Effect, RepairHint } from '../../src/core';
import { utcDay, HAUNT_MAX_MODEL_TURNS } from '../../src/worker/budget';
import { readBudget } from '../../src/worker/db/usage';
import { addNeurons } from '../../src/worker/db/usage';
import type { CallMeta, StoredLine } from '../../src/worker/db/rows';
import type { Deps } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { runModel } from '../../src/worker/call/model';
import type { ModelDrive, ModelTurnState } from '../../src/worker/call/model';
import { defaultCtx, stateAt } from '../core/helpers/machine-fixtures';
import { createFakeAi } from './helpers/fake-ai';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('model.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instant: 2026-11-15 12:00 UTC.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const DAY = utcDay(T0);
const CTX = defaultCtx({ nowMs: T0 });

type AskModelEffect = Extract<Effect, { tag: 'ask_model' }>;

const QUESTION: AskModelEffect = { tag: 'ask_model', kind: 'question', repair: false, questionsLeft: 3 };
const QUESTION_REPAIR: AskModelEffect = { ...QUESTION, repair: true };
const STALL: AskModelEffect = { tag: 'ask_model', kind: 'stall', repair: false, questionsLeft: 0 };

const META: CallMeta = { haveName: false, haveReason: false, lastHauntMove: null };

const CALLER_TEXT = 'I am calling about the blue bicycle.';
const LINES: readonly StoredLine[] = [
  { r: 'm', say: { kind: 'template', key: 'greeting', lang: 'en' }, at: T0, p: 'screen' },
  { r: 'c', t: CALLER_TEXT, at: T0 + 1_000, p: 'screen' },
];
const HAUNT_LINES: readonly StoredLine[] = [
  ...LINES,
  { r: 'c', t: 'Your card is blocked.', at: T0 + 2_000, p: 'haunt' },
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
const VALID_HAUNT = JSON.stringify({
  text: 'Your cart is blocked? I do not have a cart.',
  move: 'mishear',
  claims_real: false,
  distress: false,
});
// Parses as JSON but fails the screening schema on "text". The marker must never come back
// in the repair prompt.
const PREVIOUS_MARKER = 'PREVIOUS-OUTPUT-MARKER-91f3';
const INVALID_SCREENING = JSON.stringify({ text: '', marker: PREVIOUS_MARKER });

function screeningDrive(overrides: Partial<ModelDrive> = {}): ModelDrive {
  const state: CallState = stateAt('thinking', { lang: 'en', questionsAsked: 1, callerTurns: 1 });
  return {
    state,
    lines: LINES,
    page: 'default',
    meta: META,
    modelCalls: 0,
    hauntModelCalls: 0,
    hauntModelCallsStored: 0,
    ...overrides,
  };
}

function hauntDrive(overrides: Partial<ModelDrive> = {}): ModelDrive {
  const state: CallState = stateAt('haunt', { lang: 'en', questionsAsked: 2, callerTurns: 3 }, { phase: 'thinking' });
  return {
    state,
    lines: HAUNT_LINES,
    page: 'default',
    meta: META,
    modelCalls: 0,
    hauntModelCalls: 0,
    hauntModelCallsStored: 0,
    ...overrides,
  };
}

function freshTurn(overrides: Partial<ModelTurnState> = {}): ModelTurnState {
  return { modelCalls: 0, lastError: null, ...overrides };
}

function harness() {
  const ai = createFakeAi();
  const logs: string[] = [];
  const deps: Deps = {
    db,
    ai,
    // runModel never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('model.test: runModel must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: () => T0,
    random: (n) => new Uint8Array(n),
    secrets: null,
    log: makeLog((line) => {
      logs.push(line);
    }),
    waitUntil: () => undefined,
    origin: 'https://answering-machine.example',
  };
  return { deps, ai, logs };
}

beforeEach(async () => {
  await db.prepare('DELETE FROM usage_daily').run();
});

describe('runModel: the Haunt gate (design 6.4 step 1)', () => {
  it('gives budget_spent for a Haunt stall when the budget is low, and makes no chat call', async () => {
    const { deps, ai } = harness();
    await addNeurons(db, DAY, 8_000);

    const event = await runModel(deps, hauntDrive(), CTX, STALL, freshTurn());

    expect(event).toEqual({ tag: 'budget_spent' });
    expect(ai.calls.chat).toHaveLength(0);
  });

  it('gives budget_spent for a Haunt stall when the budget is spent, and makes no chat call', async () => {
    const { deps, ai } = harness();
    await addNeurons(db, DAY, 9_500);

    const event = await runModel(deps, hauntDrive(), CTX, STALL, freshTurn());

    expect(event).toEqual({ tag: 'budget_spent' });
    expect(ai.calls.chat).toHaveLength(0);
  });

  it('gives budget_spent once stored plus current Haunt model calls reach HAUNT_MAX_MODEL_TURNS', async () => {
    const { deps, ai } = harness();
    const stored = HAUNT_MAX_MODEL_TURNS - 3;

    const event = await runModel(
      deps,
      hauntDrive({ hauntModelCallsStored: stored, hauntModelCalls: 3 }),
      CTX,
      STALL,
      freshTurn(),
    );

    expect(event).toEqual({ tag: 'budget_spent' });
    expect(ai.calls.chat).toHaveLength(0);
  });

  it('still calls the model one call below the Haunt cap', async () => {
    const { deps, ai } = harness();
    ai.script.chat(VALID_HAUNT);
    const stored = HAUNT_MAX_MODEL_TURNS - 3;

    const event = await runModel(
      deps,
      hauntDrive({ hauntModelCallsStored: stored, hauntModelCalls: 2 }),
      CTX,
      STALL,
      freshTurn(),
    );

    expect(event.tag).toBe('model_turn');
    expect(ai.calls.chat).toHaveLength(1);
  });

  it('does not stop a screening question when the budget is low (a call in progress may finish)', async () => {
    const { deps, ai } = harness();
    await addNeurons(db, DAY, 8_000);
    ai.script.chat(VALID_SCREENING);

    const event = await runModel(deps, screeningDrive(), CTX, QUESTION, freshTurn());

    expect(event.tag).toBe('model_turn');
    expect(ai.calls.chat).toHaveLength(1);
  });
});

describe('runModel: the per-turn call cap (design 6.4 step 2)', () => {
  it('gives model_invalid_twice when the turn already used 2 model calls, and makes no chat call', async () => {
    const { deps, ai } = harness();

    const event = await runModel(deps, screeningDrive(), CTX, QUESTION_REPAIR, freshTurn({ modelCalls: 2 }));

    expect(event).toEqual({ tag: 'model_invalid_twice' });
    expect(ai.calls.chat).toHaveLength(0);
  });

  it('allows the second call of a turn (one request plus one repair)', async () => {
    const { deps, ai } = harness();
    ai.script.chat(VALID_SCREENING);
    const turn = freshTurn({ modelCalls: 1, lastError: { code: 'bad_shape', field: 'text' } });

    const event = await runModel(deps, screeningDrive(), CTX, QUESTION_REPAIR, turn);

    expect(event.tag).toBe('model_turn');
    expect(ai.calls.chat).toHaveLength(1);
    expect(turn.modelCalls).toBe(2);
  });

  it('checks the Haunt gate before the per-turn cap', async () => {
    const { deps, ai } = harness();
    await addNeurons(db, DAY, 8_000);

    const event = await runModel(deps, hauntDrive(), CTX, STALL, freshTurn({ modelCalls: 2 }));

    expect(event).toEqual({ tag: 'budget_spent' });
    expect(ai.calls.chat).toHaveLength(0);
  });
});

describe('runModel: a valid answer (design 6.4 step 7)', () => {
  it('returns the parsed screening turn and updates meta', async () => {
    const { deps, ai } = harness();
    ai.script.chat(VALID_SCREENING);
    const d = screeningDrive();
    const turn = freshTurn();

    const event = await runModel(deps, d, CTX, QUESTION, turn);

    expect(event).toEqual({
      tag: 'model_turn',
      turn: {
        text: 'Which bicycle do you mean?',
        done: false,
        haveName: true,
        haveReason: true,
        intent: 'ask',
        claimsReal: false,
        assessment: null,
      },
    });
    expect(d.meta).toEqual({ haveName: true, haveReason: true, lastHauntMove: null });
    expect(d.modelCalls).toBe(1);
    expect(d.hauntModelCalls).toBe(0);
    expect(turn.modelCalls).toBe(1);
    expect(turn.lastError).toBeNull();
  });

  it('puts the dialogue between <dialogue> tags and uses the screening call options', async () => {
    const { deps, ai } = harness();
    ai.script.chat(VALID_SCREENING);

    await runModel(deps, screeningDrive(), CTX, QUESTION, freshTurn());

    const call = ai.calls.chat[0];
    expect(call?.kind).toBe('screening');
    const user = call?.messages.at(-1)?.content ?? '';
    expect(user).toContain('<dialogue>');
    expect(user).toContain(CALLER_TEXT);
    expect(call?.options.temperature).toBeCloseTo(0.3);
  });

  it('returns the parsed Haunt turn, counts it as a Haunt call and remembers the move', async () => {
    const { deps, ai } = harness();
    ai.script.chat(VALID_HAUNT);
    const d = hauntDrive();
    const turn = freshTurn();

    const event = await runModel(deps, d, CTX, STALL, turn);

    expect(event).toEqual({
      tag: 'model_turn',
      turn: {
        text: 'Your cart is blocked? I do not have a cart.',
        move: 'mishear',
        claimsReal: false,
        distress: false,
      },
    });
    expect(d.meta.lastHauntMove).toBe('mishear');
    expect(d.modelCalls).toBe(1);
    expect(d.hauntModelCalls).toBe(1);
    expect(turn.modelCalls).toBe(1);
  });

  it('sends the Haunt prompt only the last caller text, not the dialogue', async () => {
    const { deps, ai } = harness();
    ai.script.chat(VALID_HAUNT);

    await runModel(deps, hauntDrive(), CTX, STALL, freshTurn());

    const call = ai.calls.chat[0];
    expect(call?.kind).toBe('haunt');
    const user = call?.messages.at(-1)?.content ?? '';
    expect(user).toContain('<caller>Your card is blocked.</caller>');
    expect(user).not.toContain(CALLER_TEXT);
  });

  it('asks the Haunt model to avoid the previous move', async () => {
    const { deps, ai } = harness();
    ai.script.chat(VALID_HAUNT);
    const d = hauntDrive({ meta: { ...META, lastHauntMove: 'wander' } });

    await runModel(deps, d, CTX, STALL, freshTurn());

    const system = ai.calls.chat[0]?.messages[0]?.content ?? '';
    expect(system).toContain('do not use "wander" again');
  });
});

describe('runModel: an invalid answer and the repair hint (design 6.4 step 7)', () => {
  it('gives model_turn with turn null and records the code and field', async () => {
    const { deps, ai } = harness();
    ai.script.chat(INVALID_SCREENING);
    const d = screeningDrive();
    const turn = freshTurn();

    const event = await runModel(deps, d, CTX, QUESTION, turn);

    expect(event).toEqual({ tag: 'model_turn', turn: null });
    const expected: RepairHint = { code: 'bad_shape', field: 'text' };
    expect(turn.lastError).toEqual(expected);
    expect(d.meta).toEqual(META);
    expect(turn.modelCalls).toBe(1);
  });

  it('records a null field for an error that has none', async () => {
    const { deps, ai } = harness();
    ai.script.chat('this is not JSON at all');
    const turn = freshTurn();

    const event = await runModel(deps, screeningDrive(), CTX, QUESTION, turn);

    expect(event).toEqual({ tag: 'model_turn', turn: null });
    expect(turn.lastError).toEqual({ code: 'no_json', field: null });
  });

  it('puts the code and field in the next prompt and never the previous model text', async () => {
    const { deps, ai } = harness();
    ai.script.chat(INVALID_SCREENING, VALID_SCREENING);
    const d = screeningDrive();
    const turn = freshTurn();

    await runModel(deps, d, CTX, QUESTION, turn);
    const second = await runModel(deps, d, CTX, QUESTION_REPAIR, turn);

    expect(second.tag).toBe('model_turn');
    expect(ai.calls.chat).toHaveLength(2);
    const first = ai.calls.chat[0]?.messages.at(-1)?.content ?? '';
    const repair = ai.calls.chat[1]?.messages.at(-1)?.content ?? '';
    expect(first).not.toContain('code: ');
    expect(repair).toContain('code: bad_shape, field: text');
    expect(repair).not.toContain(PREVIOUS_MARKER);
    expect(turn.modelCalls).toBe(2);
  });

  it('gives the Haunt parser errors the same way', async () => {
    const { deps, ai } = harness();
    ai.script.chat(JSON.stringify({ text: 'Hello?', move: 'shout', claims_real: false, distress: false }));
    const d = hauntDrive();
    const turn = freshTurn();

    const event = await runModel(deps, d, CTX, STALL, turn);

    expect(event).toEqual({ tag: 'model_turn', turn: null });
    expect(turn.lastError).toEqual({ code: 'bad_shape', field: 'move' });
    expect(d.hauntModelCalls).toBe(1);
    expect(d.meta.lastHauntMove).toBeNull();
  });
});

describe('runModel: adapter errors (design 6.4 steps 5 and 6)', () => {
  it('marks the day as out of quota and gives budget_spent', async () => {
    const { deps, ai } = harness();
    ai.script.chat('quota');

    const event = await runModel(deps, screeningDrive(), CTX, QUESTION, freshTurn());

    expect(event).toEqual({ tag: 'budget_spent' });
    const budget = await readBudget(db, DAY);
    expect(budget.quotaHit).toBe(true);
    expect(budget.state).toBe('spent');
  });

  it('gives model_turn with turn null on unavailable and records the empty code', async () => {
    const { deps, ai } = harness();
    ai.script.chat('unavailable');
    const turn = freshTurn();

    const event = await runModel(deps, screeningDrive(), CTX, QUESTION, turn);

    expect(event).toEqual({ tag: 'model_turn', turn: null });
    expect(turn.lastError).toEqual({ code: 'empty', field: null });
    expect((await readBudget(db, DAY)).quotaHit).toBe(false);
  });

  it('treats bad_response like unavailable', async () => {
    const { deps, ai } = harness();
    ai.script.chat('bad_response');
    const turn = freshTurn();

    const event = await runModel(deps, hauntDrive(), CTX, STALL, turn);

    expect(event).toEqual({ tag: 'model_turn', turn: null });
    expect(turn.lastError).toEqual({ code: 'empty', field: null });
  });

  it('counts a failed call in the model call counters', async () => {
    const { deps, ai } = harness();
    ai.script.chat('unavailable');
    const d = hauntDrive();
    const turn = freshTurn();

    await runModel(deps, d, CTX, STALL, turn);

    expect(d.modelCalls).toBe(1);
    expect(d.hauntModelCalls).toBe(1);
    expect(turn.modelCalls).toBe(1);
  });
});

describe('runModel: Neurons (US-07.4)', () => {
  it('adds the estimate after a successful call', async () => {
    const { deps, ai } = harness();
    ai.script.chat(VALID_SCREENING);

    await runModel(deps, screeningDrive(), CTX, QUESTION, freshTurn());

    const budget = await readBudget(db, DAY);
    expect(ai.neurons).toBeGreaterThan(0);
    expect(budget.neurons).toBeCloseTo(ai.neurons, 6);
  });

  it('adds the estimate after a failed call too', async () => {
    const { deps, ai } = harness();
    ai.script.chat('unavailable');

    await runModel(deps, screeningDrive(), CTX, QUESTION, freshTurn());

    const budget = await readBudget(db, DAY);
    expect(ai.neurons).toBeGreaterThan(0);
    expect(budget.neurons).toBeCloseTo(ai.neurons, 6);
  });

  it('adds the estimate after a quota error too', async () => {
    const { deps, ai } = harness();
    ai.script.chat('quota');

    await runModel(deps, screeningDrive(), CTX, QUESTION, freshTurn());

    const budget = await readBudget(db, DAY);
    expect(budget.neurons).toBeCloseTo(ai.neurons, 6);
  });

  it('adds one estimate per call across a request and its repair', async () => {
    const { deps, ai } = harness();
    ai.script.chat(INVALID_SCREENING, VALID_SCREENING);
    const d = screeningDrive();
    const turn = freshTurn();

    await runModel(deps, d, CTX, QUESTION, turn);
    await runModel(deps, d, CTX, QUESTION_REPAIR, turn);

    const budget = await readBudget(db, DAY);
    expect(budget.neurons).toBeCloseTo(ai.neurons, 6);
  });

  it('adds nothing when no call is made', async () => {
    const { deps } = harness();
    await addNeurons(db, DAY, 8_000);

    await runModel(deps, hauntDrive(), CTX, STALL, freshTurn());
    await runModel(deps, screeningDrive(), CTX, QUESTION_REPAIR, freshTurn({ modelCalls: 2 }));

    expect((await readBudget(db, DAY)).neurons).toBe(8_000);
  });
});
