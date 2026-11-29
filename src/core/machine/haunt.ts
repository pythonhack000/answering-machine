// Haunt branch (design 5.6; US-12). `enterHaunt` decides whether a screening state
// switches to Haunt. `handleHaunt` owns the `haunt` tag.
//
// The model's confidence is an input to the entry rule, never a decision on its own.
// Every Haunt line is a fixed stall template or a generated line that passed both
// shapeTurn and filterHauntOutput. Haunt never saves, reads back or asks for a number.

import { DEFAULT_LIMITS } from '../limits';
import { filterHauntOutput } from '../text/haunt-filter';
import { matchesAny } from '../text/match-phrase';
import { PHRASES } from '../text/phrases';
import { shapeTurn } from '../text/shape-turn';
import type { HauntTurn, ScreeningTurn } from '../turn/schema';
import type { Lang } from '../types';
import { endCall } from './closing';
import type { StepResult } from './closing';
import type { StepContext } from './context';
import type { Effect } from './effects';
import type { CallEvent } from './events';
import { pickStall } from './fallback';
import type { CallData, CallState, FlagReason } from './state';

type HauntState = Extract<CallState, { tag: 'haunt' }>;

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const DROP_FLAG: FlagReason = 'caller_said_real_while_haunted';

// Time spent in Haunt, from Worker timestamps only, in [0, capMs].
export function hauntElapsedMs(
  startedAtMs: number,
  endedAtMs: number,
  capMs: number = DEFAULT_LIMITS.hauntCapMs,
): number {
  return Math.min(capMs, Math.max(0, endedAtMs - startedAtMs));
}

function addFlag(flags: readonly FlagReason[], reason: FlagReason): readonly FlagReason[] {
  return flags.includes(reason) ? flags : [...flags, reason];
}

function isHauntTurn(turn: ScreeningTurn | HauntTurn): turn is HauntTurn {
  return 'move' in turn;
}

function stallEffect(index: number, lang: Lang): Effect {
  return { tag: 'speak', say: { kind: 'stall', index, lang }, counted: false };
}

// Screening states a Haunt entry can start from. `closing` is excluded: the call is
// already finishing and a tap cannot add stalling.
function canEnterFrom(tag: CallState['tag']): boolean {
  switch (tag) {
    case 'listening':
    case 'thinking':
    case 'asking':
    case 'ask_number':
    case 'readback':
    case 'keypad':
      return true;
    case 'idle':
    case 'greeting':
    case 'closing':
    case 'haunt':
    case 'ended':
      return false;
  }
}

function entryAllowed(state: CallState, event: CallEvent, ctx: StepContext): boolean {
  if (!canEnterFrom(state.tag) || state.data.questionsAsked < 1) {
    return false;
  }
  if (event.tag === 'owner_haunt') {
    // The owner's tap is the decision, so the enabled flag and an earlier drop-back
    // do not matter (US-12.3, US-12.15).
    return true;
  }
  if (event.tag !== 'model_turn' || state.tag !== 'thinking' || state.data.hauntDropped) {
    return false;
  }
  const turn = event.turn;
  if (turn === null || isHauntTurn(turn)) {
    return false;
  }
  if (ctx.rule === 'haunt') {
    return true;
  }
  const a = turn.assessment;
  return (
    ctx.haunt.enabled &&
    a !== null &&
    a.kind === 'SCAM' &&
    a.confidence >= ctx.limits.hauntConfidence
  );
}

// When no rule holds, the state comes back unchanged with no effects, so the caller
// falls through to its own handling.
export function enterHaunt(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (!entryAllowed(state, event, ctx)) {
    return { state, effects: [] };
  }
  const lang = state.data.lang;
  const index = pickStall(ctx.seed, null, ctx.limits.stallCount);
  return {
    state: {
      tag: 'haunt',
      data: { ...state.data, hauntEntered: true },
      startedAtMs: ctx.nowMs,
      phase: 'speaking',
      lastMove: null,
      lastStall: index,
      invalidInTurn: 0,
    },
    // Always a template, so the first Haunt line costs no Neurons.
    effects: [stallEffect(index, lang)],
  };
}

function totalHauntMs(state: HauntState, ctx: StepContext): number {
  const elapsed = hauntElapsedMs(state.startedAtMs, ctx.nowMs, ctx.limits.hauntCapMs);
  return Math.min(ctx.limits.hauntCapMs, state.data.hauntMs + elapsed);
}

function speakStall(state: HauntState, ctx: StepContext, data: CallData = state.data): StepResult {
  const index = pickStall(ctx.seed, state.lastStall, ctx.limits.stallCount);
  return {
    state: { ...state, data, phase: 'speaking', lastStall: index, invalidInTurn: 0 },
    effects: [stallEffect(index, data.lang)],
  };
}

function endWithLine(
  state: HauntState,
  ctx: StepContext,
  reason: 'haunt_cap' | 'owner_stop',
): StepResult {
  const hauntMs = totalHauntMs(state, ctx);
  const ended = endCall({ ...state.data, hauntMs }, ctx, reason, hauntMs, true);
  return {
    state: ended.state,
    effects: [
      { tag: 'speak', say: { kind: 'template', key: 'haunt_end', lang: state.data.lang }, counted: false },
      ...ended.effects,
    ],
  };
}

// Back to screening with the flag for the owner. Counts no question and no audio.
function dropBack(state: HauntState, ctx: StepContext, countTurn: boolean): StepResult {
  const data: CallData = {
    ...state.data,
    callerTurns: state.data.callerTurns + (countTurn ? 1 : 0),
    silenceInTurn: 0,
    invalidInTurn: 0,
    hauntMs: totalHauntMs(state, ctx),
    hauntDropped: true,
    flags: addFlag(state.data.flags, DROP_FLAG),
  };
  return {
    state: { tag: 'asking', data },
    effects: [
      { tag: 'flag_track', reason: DROP_FLAG },
      { tag: 'speak', say: { kind: 'template', key: 'haunt_drop', lang: data.lang }, counted: false },
    ],
  };
}

// The "I am real" and distress lists of every language, because callers mix languages.
function claimsRealOrDistress(transcript: string): boolean {
  return LANGS.some(
    (l) =>
      matchesAny(transcript, PHRASES[l].real) || matchesAny(transcript, PHRASES[l].distress),
  );
}

function handleModelTurn(
  state: HauntState,
  turn: ScreeningTurn | HauntTurn | null,
  ctx: StepContext,
): StepResult {
  if (turn === null) {
    if (state.data.lang === 'tg' || state.data.aiOff || state.invalidInTurn === 1) {
      return speakStall(state, ctx);
    }
    return {
      state: { ...state, phase: 'thinking', invalidInTurn: 1 },
      effects: [{ tag: 'ask_model', kind: 'stall', repair: true, questionsLeft: 0 }],
    };
  }
  if (turn.claimsReal || (isHauntTurn(turn) && turn.distress)) {
    return dropBack(state, ctx, false);
  }
  if (!isHauntTurn(turn) || state.data.lang === 'tg' || turn.move === state.lastMove) {
    return speakStall(state, ctx);
  }
  const shaped = shapeTurn(turn.text, ctx.limits.hauntTurnMaxWords);
  if (shaped === null || filterHauntOutput(shaped) === null || filterHauntOutput(turn.text) === null) {
    return speakStall(state, ctx);
  }
  return {
    state: { ...state, phase: 'speaking', lastMove: turn.move, invalidInTurn: 0 },
    effects: [
      { tag: 'speak', say: { kind: 'generated', text: shaped, lang: state.data.lang }, counted: false },
    ],
  };
}

export function handleHaunt(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag !== 'haunt') {
    return { state, effects: [] };
  }

  if (event.tag === 'hangup') {
    const hauntMs = totalHauntMs(state, ctx);
    return endCall({ ...state.data, hauntMs }, ctx, 'hangup', hauntMs, true);
  }

  // Every event doubles as a clock check (G4), so the cap holds even when ticks stop.
  if (ctx.nowMs - state.startedAtMs >= ctx.limits.hauntCapMs) {
    return endWithLine(state, ctx, 'haunt_cap');
  }

  switch (event.tag) {
    case 'owner_stop':
      return endWithLine(state, ctx, 'owner_stop');
    case 'speech_done':
      return { state: { ...state, phase: 'listening' }, effects: [{ tag: 'listen' }] };
    case 'silence':
      return speakStall(state, ctx);
    case 'rate_limited':
    case 'budget_spent':
      // A stall template costs no Neurons, so the call runs on templates until the cap.
      return speakStall(state, ctx, { ...state.data, aiOff: true });
    case 'caller_turn': {
      if (claimsRealOrDistress(event.transcript)) {
        return dropBack(state, ctx, true);
      }
      const data: CallData = { ...state.data, callerTurns: state.data.callerTurns + 1 };
      if (data.lang === 'tg' || data.aiOff) {
        return speakStall(state, ctx, data);
      }
      return {
        state: { ...state, data, phase: 'thinking', invalidInTurn: 0 },
        effects: [{ tag: 'ask_model', kind: 'stall', repair: false, questionsLeft: 0 }],
      };
    }
    case 'model_turn':
      return handleModelTurn(state, event.turn, ctx);
    case 'model_invalid_twice':
      return speakStall(state, ctx);
    case 'start':
    case 'digits_typed':
    case 'confirm_yes':
    case 'confirm_no':
    case 'keypad_opened':
    case 'refused_number':
    case 'owner_haunt':
    case 'haunt_tick':
      return { state, effects: [] };
  }
}
