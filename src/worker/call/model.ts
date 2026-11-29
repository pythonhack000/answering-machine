// `runModel`: turns one `ask_model` effect into the next core event (worker-api design 6.4,
// US-07.7, 07.12, US-11.8, 11.10, US-04.6). It is the one place that decides whether the LLM
// may be called for a conversation turn, calls it, counts the Neurons and parses the answer.
//
// The model's answer is untrusted. It is parsed by the core parsers and never repaired here.
// An invalid answer becomes `turn: null` plus a repair hint holding the code and field only,
// so the previous model text is never sent back.

import { bound, parseHauntTurn, parseScreeningTurn } from '../../core';
import type {
  CallEvent,
  CallState,
  Effect,
  HauntTurnInput,
  RepairHint,
  ScreeningTurnInput,
  StepContext,
} from '../../core';
import type { PageId } from '../../shared/pages';
import type { ChatMessage, ChatOptions } from '../ai';
import { HAUNT_MAX_MODEL_TURNS, utcDay } from '../budget';
import type { Deps } from '../env';
import { llamaNeurons } from '../neurons';
import { HAUNT_OPTIONS, SCREENING_OPTIONS, hauntMessages, screeningMessages } from '../prompts';
import { addNeurons, markQuotaHit, readBudget } from '../db/usage';
import type { CallMeta, StoredLine } from '../db/rows';
import { forPrompt } from './dialogue';
import { slotsMissing } from './slots';

// The part of the driver (W87) that runModel reads and updates.
export interface ModelDrive {
  readonly state: CallState; // the state after the step that emitted ask_model
  readonly lines: readonly StoredLine[]; // the dialogue so far, already scrubbed
  readonly page: PageId;
  meta: CallMeta; // replaced after a valid turn
  modelCalls: number; // LLM calls made in this request
  hauntModelCalls: number; // the Haunt share of `modelCalls`, in this request
  readonly hauntModelCallsStored: number; // Haunt calls saved by earlier requests
}

// Lives for one caller turn, shared by the request and its repair.
export interface ModelTurnState {
  modelCalls: number;
  lastError: RepairHint | null; // code and field of the last rejected answer, never its text
}

export type AskModelEffect = Extract<Effect, { tag: 'ask_model' }>;

// One request plus one repair per caller turn (US-07.12).
const MAX_CALLS_PER_TURN = 2;

// The Haunt prompt takes the caller's last words only. Same bound as the core input type.
const HAUNT_CALLER_TEXT_MAX = 300;

type ScreeningRepair = NonNullable<ScreeningTurnInput['repair']>;

// ScreeningTurnInput accepts four codes. The classifier-style codes map to the nearest one.
function screeningRepair(hint: RepairHint | null): ScreeningRepair | null {
  if (hint === null) return null;
  switch (hint.code) {
    case 'bad_json':
    case 'bad_shape':
    case 'too_long':
    case 'empty':
      return { code: hint.code, field: hint.field };
    case 'no_json':
      return { code: 'bad_json', field: hint.field };
    default:
      return { code: 'bad_shape', field: hint.field };
  }
}

function lastCallerText(lines: readonly StoredLine[]): string {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line !== undefined && line.r === 'c') return bound(line.t, HAUNT_CALLER_TEXT_MAX);
  }
  return '';
}

function inputChars(messages: readonly ChatMessage[]): number {
  return messages.reduce((sum, m) => sum + m.content.length, 0);
}

function buildMessages(
  d: ModelDrive,
  eff: AskModelEffect,
  repair: RepairHint | null,
): { messages: ChatMessage[]; options: ChatOptions } {
  if (eff.kind === 'stall') {
    // Neurons: about 13 per Haunt turn (350 in, 50 out). A 10 minute Haunt is at most
    // HAUNT_MAX_MODEL_TURNS (40) of these, about 520, plus Whisper (neurons.ts).
    const input: HauntTurnInput = {
      // Tajik Haunt turns are fixed templates and never reach here (call-core D9).
      // Russian is the closest safe choice if a Tajik state ever did.
      callLang: d.state.data.lang === 'en' ? 'en' : 'ru',
      lastCallerText: lastCallerText(d.lines),
      avoidMove: d.meta.lastHauntMove,
      turnIndex: d.hauntModelCallsStored + d.hauntModelCalls,
      repair,
    };
    return { messages: hauntMessages(input), options: HAUNT_OPTIONS };
  }

  // Neurons: about 24 per screening turn (700 in, 80 out). A 4 question call with one repair
  // stays under 130.
  const { lang, questionsAsked } = d.state.data;
  const input: ScreeningTurnInput = {
    callLang: lang,
    dialogue: forPrompt(d.lines, d.page),
    questionsAsked,
    questionsLeft: eff.questionsLeft,
    slotsMissing: slotsMissing(d.meta, questionsAsked),
    page: { from: d.page },
    transcriptMayHaveErrors: lang === 'tg',
    repair: screeningRepair(repair),
  };
  return { messages: screeningMessages(input), options: SCREENING_OPTIONS };
}

export async function runModel(
  deps: Deps,
  d: ModelDrive,
  ctx: StepContext,
  eff: AskModelEffect,
  turn: ModelTurnState,
): Promise<CallEvent> {
  const day = utcDay(ctx.nowMs);
  const isHaunt = eff.kind === 'stall';

  // Step 1: the Haunt gate. Fixed stall lines take over when the Haunt used its model turns
  // or the day's budget is low. The core then sets `aiOff` and does not ask again.
  if (isHaunt) {
    if (d.hauntModelCallsStored + d.hauntModelCalls >= HAUNT_MAX_MODEL_TURNS) {
      return { tag: 'budget_spent' };
    }
    const budget = await readBudget(deps.db, day);
    if (budget.state !== 'ok') return { tag: 'budget_spent' };
  }

  // Step 2: one request plus one repair per turn, never a third call.
  if (turn.modelCalls >= MAX_CALLS_PER_TURN) return { tag: 'model_invalid_twice' };

  // Step 3: the prompt. The repair hint names the code and field of the last rejection only.
  const { messages, options } = buildMessages(d, eff, eff.repair ? turn.lastError : null);

  // Step 4: one chat call. The count goes up before the answer is read, so a failed call is
  // still a call. The estimate is added straight away (US-07.4).
  turn.modelCalls += 1;
  d.modelCalls += 1;
  if (isHaunt) d.hauntModelCalls += 1;
  const answer = await deps.ai.chat(messages, options);
  const inChars = inputChars(messages);

  if (!answer.ok) {
    // A failed call may still have cost Neurons, so the input side is counted.
    await addNeurons(deps.db, day, llamaNeurons(inChars, 0));
    if (answer.error === 'quota') {
      // Step 5: the allowance is gone. Mark the day so every later request sees `spent`.
      await markQuotaHit(deps.db, day);
      return { tag: 'budget_spent' };
    }
    // Step 6: unavailable or bad_response.
    turn.lastError = { code: 'empty', field: null };
    return { tag: 'model_turn', turn: null };
  }

  await addNeurons(deps.db, day, llamaNeurons(inChars, answer.value.length));

  // Step 7: parse. Invalid output keeps only the code and field for the repair prompt.
  if (isHaunt) {
    const parsed = parseHauntTurn(answer.value);
    if (!parsed.ok) {
      turn.lastError = hintOf(parsed.error);
      return { tag: 'model_turn', turn: null };
    }
    turn.lastError = null;
    d.meta = { ...d.meta, lastHauntMove: parsed.value.move };
    return { tag: 'model_turn', turn: parsed.value };
  }

  const parsed = parseScreeningTurn(answer.value);
  if (!parsed.ok) {
    turn.lastError = hintOf(parsed.error);
    return { tag: 'model_turn', turn: null };
  }
  turn.lastError = null;
  d.meta = { ...d.meta, haveName: parsed.value.haveName, haveReason: parsed.value.haveReason };
  return { tag: 'model_turn', turn: parsed.value };
}

function hintOf(error: { readonly code: string; readonly field?: string }): RepairHint {
  return { code: error.code, field: error.field ?? null };
}
