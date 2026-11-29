// Screening flow (design 5.3; US-07, US-08, US-11). Owns `idle`, `greeting`, `listening`,
// `thinking` and `asking`. Each handler takes any CallState and returns it unchanged,
// with no effects, when the tag is not its own or the event is not one it handles.
//
// Two rules shape this file. The spoken keys never depend on the classifier: a model
// assessment is used only as an input to the Haunt entry rule, which `enterHaunt`
// decides. And the machine never speaks model text that names a verdict or promises
// something for the owner, so such a question is replaced by a fixed fallback.

import { bound, stripControl } from '../text/sanitise';
import { matchesAny } from '../text/match-phrase';
import { PHRASES } from '../text/phrases';
import { shapeTurn } from '../text/shape-turn';
import { tokenise } from '../phone/tokenise';
import type { HauntTurn, ScreeningTurn } from '../turn/schema';
import type { Lang, TemplateKey } from '../types';
import { endCall } from './closing';
import type { StepResult } from './closing';
import type { StepContext } from './context';
import type { Effect } from './effects';
import type { CallEvent } from './events';
import { nextFallback } from './fallback';
import { enterHaunt } from './haunt';
import { enterNumberPhase } from './number';
import type { CallData, CallState, FlagReason } from './state';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

function asLang(code: string | null): Lang | null {
  if (code === null) return null;
  const c = code.trim().toLowerCase();
  return c === 'en' || c === 'ru' || c === 'tg' ? c : null;
}

function addFlag(flags: readonly FlagReason[], reason: FlagReason): readonly FlagReason[] {
  return flags.includes(reason) ? flags : [...flags, reason];
}

function template(key: TemplateKey, lang: Lang, counted = false): Effect {
  return { tag: 'speak', say: { kind: 'template', key, lang }, counted };
}

function isHauntTurn(turn: ScreeningTurn | HauntTurn): turn is HauntTurn {
  return 'move' in turn;
}

function questionLimit(ctx: StepContext): number {
  return ctx.limits.questionCap + ctx.limits.hauntDropExtraQuestions;
}

// Longest run of digits in a transcript, counting numerals by length and spoken digit
// words one each. Any other word ends a run, so "flat 12, floor 4" is two short runs.
function longestDigitRun(transcript: string, lang: Lang): number {
  let run = 0;
  let longest = 0;
  for (const token of tokenise(transcript, lang)) {
    switch (token.tag) {
      case 'digits':
        run += token.digits.length;
        break;
      case 'word':
        run += 1;
        break;
      case 'plus':
      case 'filler':
      case 'repeat':
        break;
      case 'unknown':
        run = 0;
        break;
    }
    if (run > longest) longest = run;
  }
  return longest;
}

interface Scan {
  readonly data: CallData;
  readonly effects: readonly Effect[];
}

// The turn scan (design 5.3): language, emergency, secrets, in that order. The
// transcript is read once here and is never stored. A long digit run is only spoken
// about, never offered to the number normaliser.
function scanTurn(
  data: CallData,
  event: Extract<CallEvent, { tag: 'caller_turn' }>,
  ctx: StepContext,
): Scan {
  const effects: Effect[] = [];
  let next = data;

  const detected = asLang(event.detectedLang);
  if (detected !== null) {
    if (detected !== next.lang) {
      next = { ...next, lang: detected };
    }
  } else if (event.detectedLang !== null && event.detectedLang.trim() !== '') {
    if (!next.flags.includes('language_note')) {
      next = { ...next, flags: addFlag(next.flags, 'language_note') };
      effects.push({ tag: 'flag_track', reason: 'language_note' });
    }
  }

  const transcript = bound(stripControl(event.transcript), ctx.limits.maxTranscriptChars);

  if (!next.said.emergency && matchesAny(transcript, PHRASES[next.lang].emergency)) {
    next = {
      ...next,
      said: { ...next.said, emergency: true },
      flags: addFlag(next.flags, 'urgent'),
    };
    effects.push(template('emergency', next.lang));
    effects.push({ tag: 'flag_track', reason: 'urgent' });
  }

  if (!next.said.notSecrets && longestDigitRun(transcript, next.lang) >= ctx.limits.longDigitRun) {
    next = { ...next, said: { ...next.said, notSecrets: true } };
    effects.push(template('not_secrets', next.lang));
  }

  return { data: next, effects };
}

function withEffects(first: readonly Effect[], rest: StepResult): StepResult {
  return { state: rest.state, effects: [...first, ...rest.effects] };
}

// A caller turn in `listening`, or in `asking` when the caller spoke over the question.
function handleCallerTurn(
  data: CallData,
  event: Extract<CallEvent, { tag: 'caller_turn' }>,
  ctx: StepContext,
): StepResult {
  const scan = scanTurn(data, event, ctx);
  const audioMs = scan.data.audioMs + (Number.isFinite(event.audioMs) ? Math.max(0, event.audioMs) : 0);
  const counted: CallData = {
    ...scan.data,
    audioMs,
    callerTurns: scan.data.callerTurns + 1,
    silenceInTurn: 0,
    invalidInTurn: 0,
  };
  if (audioMs >= ctx.limits.audioCapMs || counted.questionsAsked >= questionLimit(ctx)) {
    return withEffects(scan.effects, enterNumberPhase(counted, ctx));
  }
  return {
    state: { tag: 'thinking', data: counted },
    effects: [
      ...scan.effects,
      {
        tag: 'ask_model',
        kind: 'question',
        repair: false,
        questionsLeft: Math.max(0, ctx.limits.questionCap - counted.questionsAsked),
      },
    ],
  };
}

// Greeting lines in order: heard_before (flagged device only), the greeting, snoozed.
export function handleIdle(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag !== 'idle' || event.tag !== 'start') {
    return { state, effects: [] };
  }
  const data = state.data;
  if (ctx.rule === 'ignore' || ctx.rule === 'never') {
    // Nothing else is said, so the caller learns nothing about why.
    const ended = endCall(data, ctx, 'not_taking_calls', null, false);
    return {
      state: ended.state,
      effects: [template('not_taking_calls', data.lang), ...ended.effects],
    };
  }

  const effects: Effect[] = [];
  let said = data.said;
  if (ctx.deviceFlaggedScam) {
    effects.push(template('heard_before', data.lang));
    said = { ...said, heardBefore: true };
  }
  const g = ctx.greeting;
  effects.push(
    g.kind === 'personal'
      ? { tag: 'speak', say: { kind: 'personal', text: g.text, lang: data.lang }, counted: false }
      : template(g.key, data.lang),
  );
  if (ctx.rule === 'not_now') {
    effects.push(template('snoozed', data.lang));
    said = { ...said, snoozed: true };
  }
  return { state: { tag: 'greeting', data: { ...data, said } }, effects };
}

export function handleGreeting(state: CallState, event: CallEvent, _ctx: StepContext): StepResult {
  if (state.tag !== 'greeting' || event.tag !== 'speech_done') {
    return { state, effects: [] };
  }
  return { state: { tag: 'listening', data: state.data }, effects: [{ tag: 'listen' }] };
}

export function handleListening(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag !== 'listening') {
    return { state, effects: [] };
  }
  const data = state.data;
  switch (event.tag) {
    case 'caller_turn':
      return handleCallerTurn(data, event, ctx);
    case 'owner_haunt':
      return enterHaunt(state, event, ctx);
    case 'silence': {
      if (data.silenceInTurn === 0) {
        return {
          state: { tag: 'listening', data: { ...data, silenceInTurn: 1 } },
          effects: [template('didnt_catch', data.lang), { tag: 'listen' }],
        };
      }
      // Second silence in the same turn: move on and count the question.
      const reset: CallData = { ...data, silenceInTurn: 0 };
      return askFallback(reset, ctx);
    }
    default:
      return { state, effects: [] };
  }
}

export function handleAsking(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag !== 'asking') {
    return { state, effects: [] };
  }
  switch (event.tag) {
    case 'speech_done':
      return { state: { tag: 'listening', data: state.data }, effects: [{ tag: 'listen' }] };
    case 'caller_turn':
      return handleCallerTurn(state.data, event, ctx);
    case 'owner_haunt':
      return enterHaunt(state, event, ctx);
    default:
      return { state, effects: [] };
  }
}

// Next fixed question, counted. With no key left or the cap reached, the number phase
// starts instead. The fallback never decides the call type.
function askFallback(data: CallData, ctx: StepContext): StepResult {
  const key = nextFallback(data.fallbacksUsed);
  if (key === null || data.questionsAsked >= questionLimit(ctx)) {
    return enterNumberPhase(data, ctx);
  }
  return {
    state: {
      tag: 'asking',
      data: {
        ...data,
        questionsAsked: data.questionsAsked + 1,
        fallbacksUsed: [...data.fallbacksUsed, key],
      },
    },
    effects: [template(key, data.lang, true)],
  };
}

// Model text may not name a verdict or promise anything, in any supported language
// (US-11.3). The lists are checked in all three because callers mix languages.
function namesVerdictOrPromise(text: string): boolean {
  return LANGS.some(
    (l) => matchesAny(text, PHRASES[l].verdict) || matchesAny(text, PHRASES[l].promise),
  );
}

export function handleThinking(state: CallState, event: CallEvent, ctx: StepContext): StepResult {
  if (state.tag !== 'thinking') {
    return { state, effects: [] };
  }
  const data = state.data;

  switch (event.tag) {
    case 'owner_haunt':
      return enterHaunt(state, event, ctx);
    case 'model_invalid_twice':
      return askFallback({ ...data, invalidInTurn: 0 }, ctx);
    case 'model_turn':
      break;
    default:
      return { state, effects: [] };
  }

  // A Haunt-shaped turn is not valid output for a screening question.
  const turn = event.turn === null || isHauntTurn(event.turn) ? null : event.turn;

  if (turn === null) {
    if (data.invalidInTurn === 0) {
      return {
        state: { tag: 'thinking', data: { ...data, invalidInTurn: 1 } },
        effects: [
          {
            tag: 'ask_model',
            kind: 'question',
            repair: true,
            questionsLeft: Math.max(0, ctx.limits.questionCap - data.questionsAsked),
          },
        ],
      };
    }
    return askFallback({ ...data, invalidInTurn: 0 }, ctx);
  }

  // The model's assessment is an input here, the decision is enterHaunt's.
  const haunt = enterHaunt(state, event, ctx);
  if (haunt.state.tag === 'haunt') {
    return haunt;
  }

  const clean: CallData = { ...data, invalidInTurn: 0 };

  if (clean.questionsAsked >= questionLimit(ctx)) {
    return enterNumberPhase(clean, ctx);
  }

  // The words always come from the table, never from the model (design D5).
  if (turn.intent === 'says_machine' || turn.intent === 'cant_answer') {
    const key: TemplateKey = turn.intent === 'says_machine' ? 'i_am_machine' : 'cant_answer';
    return {
      state: { tag: 'asking', data: { ...clean, questionsAsked: clean.questionsAsked + 1 } },
      effects: [template(key, clean.lang, true)],
    };
  }

  if (turn.done && turn.haveName && turn.haveReason) {
    return enterNumberPhase(clean, ctx);
  }

  const shaped = shapeTurn(turn.text, ctx.limits.screeningTurnMaxWords);
  if (shaped === null || namesVerdictOrPromise(shaped)) {
    return askFallback(clean, ctx);
  }
  return {
    state: { tag: 'asking', data: { ...clean, questionsAsked: clean.questionsAsked + 1 } },
    effects: [
      { tag: 'speak', say: { kind: 'generated', text: shaped, lang: clean.lang }, counted: true },
    ],
  };
}
