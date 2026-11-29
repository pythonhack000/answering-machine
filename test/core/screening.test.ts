import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../../src/core/limits';
import type { StepResult } from '../../src/core/machine/closing';
import type { CallEvent } from '../../src/core/machine/events';
import { pickStall } from '../../src/core/machine/fallback';
import {
  handleAsking,
  handleGreeting,
  handleIdle,
  handleListening,
  handleThinking,
} from '../../src/core/machine/screening';
import type { CallState } from '../../src/core/machine/state';
import { PHRASES } from '../../src/core/text/phrases';
import type { ScreeningTurn } from '../../src/core/turn/schema';
import type { Lang } from '../../src/core/types';
import { defaultCtx, ev, keysOf, stateAt } from './helpers/machine-fixtures';

// Assumed shapes, to be matched by T76 (same style as handleClosing and handleHaunt):
//   handleIdle(state, event, ctx)       -> { state, effects }   (owns `idle`)
//   handleGreeting(state, event, ctx)   -> { state, effects }   (owns `greeting`)
//   handleListening(state, event, ctx)  -> { state, effects }   (owns `listening`)
//   handleThinking(state, event, ctx)   -> { state, effects }   (owns `thinking`)
//   handleAsking(state, event, ctx)     -> { state, effects }   (owns `asking`)
// Every handler takes any CallState and returns it unchanged, with no effects, when the
// tag is not its own or the event is not one it handles (design 5.3).
//
// Other assumptions, all from design 5.3 and 5.4:
//   - The turn scan (language, emergency, secrets) runs on every `caller_turn` in
//     `listening` and `asking`, and its effects come before the effects of the next state.
//   - `ask_model(question)` carries `questionsLeft = questionCap - questionsAsked`.
//   - A fallback question is `speak` of the template key `ask_who`, `ask_reason` or
//     `ask_more`, counted, and recorded in `fallbacksUsed`.
//   - The number phase is entered through `enterNumberPhase`, so its effects are
//     `speak ask_number`, `listen`, `show_keypad` (or `readback`, or the closing entry).
// Test phrases come from PHRASES, so a native review of the lists needs no change here.

const ctx = defaultCtx();
const CAP = DEFAULT_LIMITS.questionCap;
const AUDIO_CAP = DEFAULT_LIMITS.audioCapMs;
const STALLS = DEFAULT_LIMITS.stallCount;

const NUMBER_PHASE = ['speak:ask_number', 'listen', 'show_keypad'];
const GENERATED = /^speak:generated$/;

function turn(overrides: Partial<ScreeningTurn> = {}): ScreeningTurn {
  return {
    text: 'Which company is this?',
    done: false,
    haveName: false,
    haveReason: false,
    intent: 'ask',
    claimsReal: false,
    assessment: null,
    ...overrides,
  };
}

function template(key: string, lang: Lang = 'en', counted = false) {
  return { tag: 'speak', say: { kind: 'template', key, lang }, counted };
}

// Routes a state to the handler that owns its tag, like the dispatcher will (T81).
function route(state: CallState, event: CallEvent, c = ctx): StepResult {
  switch (state.tag) {
    case 'idle':
      return handleIdle(state, event, c);
    case 'greeting':
      return handleGreeting(state, event, c);
    case 'listening':
      return handleListening(state, event, c);
    case 'thinking':
      return handleThinking(state, event, c);
    case 'asking':
      return handleAsking(state, event, c);
    default:
      return { state, effects: [] };
  }
}

function endedReason(state: CallState): string {
  if (state.tag !== 'ended') {
    throw new Error(`expected ended, got ${state.tag}`);
  }
  return state.reason;
}

describe('handlers own one tag each', () => {
  const handlers = [
    ['idle', handleIdle],
    ['greeting', handleGreeting],
    ['listening', handleListening],
    ['thinking', handleThinking],
    ['asking', handleAsking],
  ] as const;

  for (const [own, handler] of handlers) {
    it(`handle${own[0]?.toUpperCase()}${own.slice(1)} returns every other state unchanged`, () => {
      for (const tag of ['idle', 'greeting', 'listening', 'thinking', 'asking', 'ask_number', 'keypad', 'closing', 'ended'] as const) {
        if (tag === own) continue;
        const start = stateAt(tag);
        const r = handler(start, ev.callerTurn('hello'), ctx);
        expect(r.state, tag).toEqual(start);
        expect(r.effects, tag).toEqual([]);
      }
    });
  }

  it('ignores events it does not handle', () => {
    for (const [own, handler] of handlers) {
      const start = stateAt(own);
      for (const event of [ev.confirmYes(), ev.confirmNo(), ev.keypadOpened(), ev.hauntTick(), ev.ownerStop()]) {
        const r = handler(start, event, ctx);
        expect(r.state, `${own} ${event.tag}`).toEqual(start);
        expect(r.effects, `${own} ${event.tag}`).toEqual([]);
      }
    }
  });
});

describe('start in idle (US-07.1 to 07.5)', () => {
  it('answer: goes to greeting and speaks the greeting template, nothing else', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), ctx);
    expect(r.state.tag).toBe('greeting');
    expect(keysOf(r.effects)).toEqual(['speak:greeting']);
    expect(r.effects[0]).toEqual(template('greeting'));
  });

  it('answer: speaks the greeting in the call language', () => {
    const r = handleIdle(stateAt('idle', { lang: 'tg' }), ev.start(), ctx);
    expect(r.effects[0]).toEqual(template('greeting', 'tg'));
  });

  it('answer: emits no ask_model and no listen before the greeting is done', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), ctx);
    expect(r.effects.some((e) => e.tag === 'ask_model' || e.tag === 'listen')).toBe(false);
  });

  it('start leaves the counters at zero and the said flags false', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), ctx);
    expect(r.state.data.questionsAsked).toBe(0);
    expect(r.state.data.callerTurns).toBe(0);
    expect(r.state.data.said).toEqual({ notSecrets: false, emergency: false, heardBefore: false, snoozed: false });
  });

  it('page greeting: speaks the template key from the page config', () => {
    const c = defaultCtx({ greeting: { kind: 'page', key: 'greeting' } });
    const r = handleIdle(stateAt('idle'), ev.start(), c);
    expect(keysOf(r.effects)).toEqual(['speak:greeting']);
    expect(r.effects[0]).toEqual(template('greeting'));
  });

  it('personal greeting: speaks the owner text as written, not a template', () => {
    const text = "Mom, I'm in class, I'll call after four.";
    const c = defaultCtx({ greeting: { kind: 'personal', text } });
    const r = handleIdle(stateAt('idle'), ev.start(), c);
    expect(keysOf(r.effects)).toEqual(['speak:personal']);
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'personal', text, lang: 'en' },
      counted: false,
    });
    expect(r.state.tag).toBe('greeting');
  });

  it('rule haunt starts like answer: Haunt never starts at the greeting', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ rule: 'haunt', haunt: { enabled: true } }));
    expect(r.state.tag).toBe('greeting');
    expect(keysOf(r.effects)).toEqual(['speak:greeting']);
  });

  it('not_now: greeting then snoozed once, and nothing that names the state', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ rule: 'not_now' }));
    expect(r.state.tag).toBe('greeting');
    expect(keysOf(r.effects)).toEqual(['speak:greeting', 'speak:snoozed']);
    expect(r.effects[1]).toEqual(template('snoozed'));
    expect(r.state.data.said.snoozed).toBe(true);
    expect(r.effects.some((e) => e.tag === 'flag_track' || e.tag === 'classify' || e.tag === 'finish')).toBe(false);
  });

  it('not_now: snoozed is not repeated when start arrives again', () => {
    const first = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ rule: 'not_now' }));
    const again = handleGreeting(first.state, ev.start(), defaultCtx({ rule: 'not_now' }));
    expect(again.state).toEqual(first.state);
    expect(again.effects).toEqual([]);
  });

  it('answer and haunt rules never speak snoozed', () => {
    for (const rule of ['answer', 'haunt'] as const) {
      const r = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ rule }));
      expect(keysOf(r.effects)).not.toContain('speak:snoozed');
    }
  });

  for (const rule of ['ignore', 'never'] as const) {
    it(`${rule}: ends with not_taking_calls, no listen, no ask_model`, () => {
      const r = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ rule }));
      expect(r.state.tag).toBe('ended');
      expect(endedReason(r.state)).toBe('not_taking_calls');
      expect(keysOf(r.effects)).toEqual(['speak:not_taking_calls', 'finish:not_taking_calls']);
      expect(r.effects[0]).toEqual(template('not_taking_calls'));
      expect(r.effects[1]).toEqual({ tag: 'finish', reason: 'not_taking_calls', urgent: false, hauntMs: null });
      expect(r.effects.some((e) => e.tag === 'listen' || e.tag === 'ask_model' || e.tag === 'classify')).toBe(false);
    });

    it(`${rule}: says nothing else even for a flagged device`, () => {
      const r = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ rule, deviceFlaggedScam: true }));
      expect(keysOf(r.effects)).toEqual(['speak:not_taking_calls', 'finish:not_taking_calls']);
    });
  }

  it('idle ignores every event except start', () => {
    const start = stateAt('idle');
    for (const event of [ev.speechDone(), ev.callerTurn('hello'), ev.silence(), ev.modelNull(), ev.digitsTyped('900000000')]) {
      const r = handleIdle(start, event, ctx);
      expect(r.state, event.tag).toEqual(start);
      expect(r.effects, event.tag).toEqual([]);
    }
  });
});

describe('heard_before (US-12.16, voice.md)', () => {
  const flagged = defaultCtx({ deviceFlaggedScam: true });

  it('is spoken once, before the greeting, for a flagged device', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), flagged);
    expect(keysOf(r.effects)).toEqual(['speak:heard_before', 'speak:greeting']);
    expect(r.effects[0]).toEqual(template('heard_before'));
    expect(r.state.data.said.heardBefore).toBe(true);
  });

  it('is not spoken for an unflagged device', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ deviceFlaggedScam: false }));
    expect(keysOf(r.effects)).not.toContain('speak:heard_before');
    expect(r.state.data.said.heardBefore).toBe(false);
  });

  it('comes before a personal greeting too', () => {
    const c = defaultCtx({ deviceFlaggedScam: true, greeting: { kind: 'personal', text: 'Hello, it is Aziz.' } });
    const r = handleIdle(stateAt('idle'), ev.start(), c);
    expect(keysOf(r.effects)).toEqual(['speak:heard_before', 'speak:personal']);
  });

  it('comes before snoozed and the greeting for a flagged snoozed caller', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ deviceFlaggedScam: true, rule: 'not_now' }));
    expect(keysOf(r.effects)).toEqual(['speak:heard_before', 'speak:greeting', 'speak:snoozed']);
  });

  it('is never repeated after the first step', () => {
    const first = handleIdle(stateAt('idle'), ev.start(), flagged);
    const keys: string[] = [];
    let state = first.state;
    const events: CallEvent[] = [
      ev.start(),
      ev.speechDone(),
      ev.callerTurn('I am calling about the car'),
      ev.modelTurn(turn()),
      ev.speechDone(),
      ev.silence(),
      ev.silence(),
    ];
    for (const event of events) {
      const r = route(state, event, flagged);
      keys.push(...keysOf(r.effects));
      state = r.state;
    }
    expect(keys).not.toContain('speak:heard_before');
  });
});

describe('quiet hours leave the spoken lines unchanged (US-07.5)', () => {
  it('gives the same effects for start, a caller turn and a model turn', () => {
    const quiet = defaultCtx({ quietHours: true });
    const loud = defaultCtx({ quietHours: false });
    const run = (c: typeof ctx) => {
      const out: string[][] = [];
      let state: CallState = stateAt('idle');
      for (const event of [ev.start(), ev.speechDone(), ev.callerTurn('Hello, about the car'), ev.modelTurn(turn())]) {
        const r = route(state, event, c);
        out.push(keysOf(r.effects));
        state = r.state;
      }
      return out;
    };
    expect(run(quiet)).toEqual(run(loud));
  });

  it('does not add a quiet-hours line or flag', () => {
    const r = handleIdle(stateAt('idle'), ev.start(), defaultCtx({ quietHours: true }));
    expect(keysOf(r.effects)).toEqual(['speak:greeting']);
  });
});

describe('speech_done leads to listening (US-07.7)', () => {
  it('greeting: emits listen and goes to listening', () => {
    const r = handleGreeting(stateAt('greeting'), ev.speechDone(), ctx);
    expect(r.state.tag).toBe('listening');
    expect(keysOf(r.effects)).toEqual(['listen']);
  });

  it('asking: emits listen and goes to listening', () => {
    const r = handleAsking(stateAt('asking', { questionsAsked: 1, callerTurns: 1 }), ev.speechDone(), ctx);
    expect(r.state.tag).toBe('listening');
    expect(keysOf(r.effects)).toEqual(['listen']);
  });

  it('changes no counters', () => {
    const start = stateAt('asking', { questionsAsked: 2, callerTurns: 2, audioMs: 12_000 });
    const r = handleAsking(start, ev.speechDone(), ctx);
    expect(r.state.data).toEqual(start.data);
  });
});

describe('a caller turn asks the model for a question (US-08.1)', () => {
  it('goes to thinking with ask_model(question), no repair', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('Hello, about the car', { audioMs: 4_000 }), ctx);
    expect(r.state.tag).toBe('thinking');
    expect(keysOf(r.effects)).toEqual(['ask_model:question']);
    expect(r.effects[0]).toEqual({ tag: 'ask_model', kind: 'question', repair: false, questionsLeft: CAP });
  });

  it('adds the audio, counts the turn and resets the per-turn counters', () => {
    const start = stateAt('listening', { audioMs: 10_000, callerTurns: 1, questionsAsked: 1, silenceInTurn: 1, invalidInTurn: 1 });
    const r = handleListening(start, ev.callerTurn('It is about the car', { audioMs: 5_000 }), ctx);
    expect(r.state.data.audioMs).toBe(15_000);
    expect(r.state.data.callerTurns).toBe(2);
    expect(r.state.data.silenceInTurn).toBe(0);
    expect(r.state.data.invalidInTurn).toBe(0);
    expect(r.state.data.questionsAsked).toBe(1);
  });

  it('reports the questions left', () => {
    const start = stateAt('listening', { questionsAsked: 3, callerTurns: 3 });
    const r = handleListening(start, ev.callerTurn('Saturday morning'), ctx);
    expect(r.effects[0]).toMatchObject({ tag: 'ask_model', kind: 'question', questionsLeft: CAP - 3 });
  });

  it('asking: a caller turn that arrives before speech_done is handled like in listening', () => {
    const start = stateAt('asking', { questionsAsked: 1, callerTurns: 1 });
    const fromAsking = handleAsking(start, ev.callerTurn('Sorry, it is Aziz', { audioMs: 2_000 }), ctx);
    const fromListening = handleListening({ ...start, tag: 'listening' }, ev.callerTurn('Sorry, it is Aziz', { audioMs: 2_000 }), ctx);
    expect(fromAsking.state.tag).toBe('thinking');
    expect(fromAsking.effects).toEqual(fromListening.effects);
    expect(fromAsking.state.data).toEqual(fromListening.state.data);
  });

  it('does not store the transcript in the state', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('secret words here'), ctx);
    expect(JSON.stringify(r.state)).not.toContain('secret words here');
  });
});

describe('the audio cap (US-08.5)', () => {
  it('a total reaching exactly 60 000 ms goes to the number phase with no question', () => {
    const start = stateAt('listening', { audioMs: 40_000, callerTurns: 2, questionsAsked: 2 });
    const r = handleListening(start, ev.callerTurn('One more thing', { audioMs: AUDIO_CAP - 40_000 }), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(NUMBER_PHASE);
    expect(r.state.data.audioMs).toBe(AUDIO_CAP);
    expect(r.state.data.callerTurns).toBe(3);
    expect(r.state.data.questionsAsked).toBe(2);
  });

  it('a total above the cap goes to the number phase and keeps the full total', () => {
    const start = stateAt('listening', { audioMs: 55_000, callerTurns: 3, questionsAsked: 3 });
    const r = handleListening(start, ev.callerTurn('And another thing', { audioMs: 20_000 }), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(r.state.data.audioMs).toBe(75_000);
    expect(r.effects.some((e) => e.tag === 'ask_model')).toBe(false);
  });

  it('one millisecond below the cap still asks the model', () => {
    const start = stateAt('listening', { audioMs: 40_000, callerTurns: 2, questionsAsked: 2 });
    const r = handleListening(start, ev.callerTurn('Almost', { audioMs: AUDIO_CAP - 40_000 - 1 }), ctx);
    expect(r.state.tag).toBe('thinking');
    expect(keysOf(r.effects)).toEqual(['ask_model:question']);
  });

  it('goes to readback when a typed number is already valid', () => {
    const start = stateAt('listening', { audioMs: 59_000, callerTurns: 2, questionsAsked: 2, typedNumber: '+992900000000' as never });
    const r = handleListening(start, ev.callerTurn('Bye', { audioMs: 2_000 }), ctx);
    expect(r.state.tag).toBe('readback');
    expect(keysOf(r.effects)).toEqual(['readback']);
  });

  it('works from asking too', () => {
    const start = stateAt('asking', { audioMs: 59_000, callerTurns: 2, questionsAsked: 2 });
    const r = handleAsking(start, ev.callerTurn('Bye', { audioMs: 2_000 }), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(NUMBER_PHASE);
  });
});

describe('the question cap (US-08.3, US-08.6)', () => {
  it('the fifth caller turn after four questions goes to the number phase', () => {
    const start = stateAt('listening', { questionsAsked: CAP, callerTurns: CAP });
    const r = handleListening(start, ev.callerTurn('Okay then'), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(NUMBER_PHASE);
    expect(r.state.data.questionsAsked).toBe(CAP);
    expect(r.state.data.callerTurns).toBe(CAP + 1);
  });

  it('the fourth caller turn after three questions still asks the model', () => {
    const start = stateAt('listening', { questionsAsked: CAP - 1, callerTurns: CAP - 1 });
    const r = handleListening(start, ev.callerTurn('Okay then'), ctx);
    expect(r.state.tag).toBe('thinking');
  });

  it('a valid model turn counts one question', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(start, ev.modelTurn(turn()), ctx);
    expect(r.state.data.questionsAsked).toBe(2);
  });

  it('never goes above the cap through the fallback path', () => {
    let state: CallState = stateAt('thinking', { questionsAsked: CAP - 1, callerTurns: CAP });
    let r = handleThinking(state, ev.modelNull(), ctx);
    state = r.state;
    r = handleThinking(state, ev.modelNull(), ctx);
    expect(r.state.data.questionsAsked).toBeLessThanOrEqual(CAP);
  });
});

describe('a valid model turn (US-08.2, US-08.14)', () => {
  it('speaks the shaped text as generated, counted, and goes to asking', () => {
    const start = stateAt('thinking', { questionsAsked: 0, callerTurns: 1 });
    const r = handleThinking(start, ev.modelTurn(turn({ text: 'Which company is this?' })), ctx);
    expect(r.state.tag).toBe('asking');
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'generated', text: 'Which company is this?', lang: 'en' },
      counted: true,
    });
    expect(r.state.data.questionsAsked).toBe(1);
    expect(r.state.data.invalidInTurn).toBe(0);
  });

  it('speaks in the call language', () => {
    const start = stateAt('thinking', { lang: 'ru', callerTurns: 1 });
    const r = handleThinking(start, ev.modelTurn(turn({ text: 'Из какой вы компании?' })), ctx);
    expect(r.effects[0]).toMatchObject({ say: { kind: 'generated', lang: 'ru' } });
  });

  it('speaks the shaped text, with markdown and quotes removed', () => {
    const start = stateAt('thinking', { callerTurns: 1 });
    const r = handleThinking(start, ev.modelTurn(turn({ text: '**Which** "company" is this?' })), ctx);
    const e = r.effects[0];
    expect(e).toMatchObject({ tag: 'speak', counted: true });
    if (e?.tag === 'speak' && e.say.kind === 'generated') {
      expect(e.say.text).not.toMatch(/[*"]/);
      expect(e.say.text).toContain('Which');
    } else {
      throw new Error('expected a generated speak');
    }
  });

  it('accepts exactly 25 words and falls back at 26', () => {
    const words = (n: number) => `${Array<string>(n).fill('word').join(' ')}?`;
    const start = stateAt('thinking', { callerTurns: 1 });
    const ok = handleThinking(start, ev.modelTurn(turn({ text: words(25) })), ctx);
    expect(keysOf(ok.effects)).toEqual(['speak:generated']);
    const long = handleThinking(start, ev.modelTurn(turn({ text: words(26) })), ctx);
    expect(keysOf(long.effects)).toEqual(['speak:ask_who']);
  });

  it('goes to asking only after a model turn, and ignores a model turn outside thinking', () => {
    const start = stateAt('listening');
    const r = handleListening(start, ev.modelTurn(turn()), ctx);
    expect(r.state).toEqual(start);
    expect(r.effects).toEqual([]);
  });

  it('thinking ignores speech_done, silence and caller_turn', () => {
    const start = stateAt('thinking', { callerTurns: 1 });
    for (const event of [ev.speechDone(), ev.silence(), ev.callerTurn('hello')]) {
      const r = handleThinking(start, event, ctx);
      expect(r.state, event.tag).toEqual(start);
      expect(r.effects, event.tag).toEqual([]);
    }
  });
});

describe('done skips ahead (US-08.7)', () => {
  it('done with name and reason goes to the number phase without a question', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(start, ev.modelTurn(turn({ done: true, haveName: true, haveReason: true })), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(NUMBER_PHASE);
    expect(r.state.data.questionsAsked).toBe(1);
  });

  it('done with a typed number goes straight to readback', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2, typedNumber: '+992900000000' as never });
    const r = handleThinking(start, ev.modelTurn(turn({ done: true, haveName: true, haveReason: true })), ctx);
    expect(r.state.tag).toBe('readback');
    expect(keysOf(r.effects)).toEqual(['readback']);
  });

  it('done without a name keeps asking', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(start, ev.modelTurn(turn({ done: true, haveName: false, haveReason: true })), ctx);
    expect(r.state.tag).toBe('asking');
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
  });

  it('done without a reason keeps asking', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(start, ev.modelTurn(turn({ done: true, haveName: true, haveReason: false })), ctx);
    expect(r.state.tag).toBe('asking');
  });

  it('name and reason without done keeps asking', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(start, ev.modelTurn(turn({ done: false, haveName: true, haveReason: true })), ctx);
    expect(r.state.tag).toBe('asking');
  });
});

describe('silence (US-08.8, US-08.9)', () => {
  it('first silence: didnt_catch, listen, not counted, state stays listening', () => {
    const start = stateAt('listening', { questionsAsked: 1, callerTurns: 1 });
    const r = handleListening(start, ev.silence(), ctx);
    expect(r.state.tag).toBe('listening');
    expect(keysOf(r.effects)).toEqual(['speak:didnt_catch', 'listen']);
    expect(r.effects[0]).toEqual(template('didnt_catch'));
    expect(r.state.data.silenceInTurn).toBe(1);
    expect(r.state.data.questionsAsked).toBe(1);
    expect(r.state.data.callerTurns).toBe(1);
  });

  it('first silence speaks in the call language', () => {
    const r = handleListening(stateAt('listening', { lang: 'ru' }), ev.silence(), ctx);
    expect(r.effects[0]).toEqual(template('didnt_catch', 'ru'));
  });

  it('second silence: moves on with the next fallback question, counted', () => {
    const start = stateAt('listening', { questionsAsked: 1, callerTurns: 1, silenceInTurn: 1 });
    const r = handleListening(start, ev.silence(), ctx);
    expect(r.state.tag).toBe('asking');
    expect(keysOf(r.effects)).toEqual(['speak:ask_who']);
    expect(r.effects[0]).toEqual(template('ask_who', 'en', true));
    expect(r.state.data.questionsAsked).toBe(2);
    expect(r.state.data.silenceInTurn).toBe(0);
    expect(r.state.data.fallbacksUsed).toEqual(['ask_who']);
  });

  it('second silence uses the next unused fallback', () => {
    const start = stateAt('listening', { questionsAsked: 2, callerTurns: 2, silenceInTurn: 1, fallbacksUsed: ['ask_who'] });
    const r = handleListening(start, ev.silence(), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:ask_reason']);
    expect(r.state.data.fallbacksUsed).toEqual(['ask_who', 'ask_reason']);
  });

  it('second silence with the question cap reached goes to the number phase', () => {
    const start = stateAt('listening', { questionsAsked: CAP, callerTurns: CAP, silenceInTurn: 1 });
    const r = handleListening(start, ev.silence(), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(NUMBER_PHASE);
    expect(r.state.data.questionsAsked).toBe(CAP);
    expect(r.state.data.silenceInTurn).toBe(0);
  });

  it('second silence with every fallback used goes to the number phase', () => {
    const start = stateAt('listening', {
      questionsAsked: 3,
      callerTurns: 3,
      silenceInTurn: 1,
      fallbacksUsed: ['ask_who', 'ask_reason', 'ask_more'],
    });
    const r = handleListening(start, ev.silence(), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(NUMBER_PHASE);
  });

  it('a caller turn after the first silence resets the silence counter', () => {
    const first = handleListening(stateAt('listening', { callerTurns: 1, questionsAsked: 1 }), ev.silence(), ctx);
    const next = handleListening(first.state, ev.callerTurn('Sorry, it is about the car'), ctx);
    expect(next.state.data.silenceInTurn).toBe(0);
    expect(next.state.tag).toBe('thinking');
  });

  it('the number question is never a counted fallback', () => {
    let state: CallState = stateAt('listening', { callerTurns: 1, questionsAsked: 0 });
    const spoken: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const r = route(state, i % 2 === 0 ? ev.silence() : ev.speechDone(), ctx);
      for (const e of r.effects) {
        if (e.tag === 'speak' && e.counted) spoken.push(keysOf([e])[0] ?? '');
      }
      state = r.state;
    }
    expect(spoken).not.toContain('speak:ask_number');
  });
});

describe('invalid model output (US-08.10)', () => {
  it('first null asks for one repair and stays in thinking', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(start, ev.modelNull(), ctx);
    expect(r.state.tag).toBe('thinking');
    expect(keysOf(r.effects)).toEqual(['ask_model:question:repair']);
    expect(r.effects[0]).toMatchObject({ repair: true, questionsLeft: CAP - 1 });
    expect(r.state.data.invalidInTurn).toBe(1);
    expect(r.state.data.questionsAsked).toBe(1);
  });

  it('second null speaks the first fallback, counted', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2, invalidInTurn: 1 });
    const r = handleThinking(start, ev.modelNull(), ctx);
    expect(r.state.tag).toBe('asking');
    expect(keysOf(r.effects)).toEqual(['speak:ask_who']);
    expect(r.effects[0]).toEqual(template('ask_who', 'en', true));
    expect(r.state.data.questionsAsked).toBe(2);
    expect(r.state.data.invalidInTurn).toBe(0);
    expect(r.state.data.fallbacksUsed).toEqual(['ask_who']);
  });

  it('model_invalid_twice goes straight to the fallback, with no repair', () => {
    const start = stateAt('thinking', { questionsAsked: 0, callerTurns: 1 });
    const r = handleThinking(start, ev.modelInvalidTwice(), ctx);
    expect(r.state.tag).toBe('asking');
    expect(keysOf(r.effects)).toEqual(['speak:ask_who']);
  });

  it('fallbacks come in the order ask_who, ask_reason, ask_more across turns', () => {
    let state: CallState = stateAt('thinking', { questionsAsked: 0, callerTurns: 1 });
    const spoken: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      let r = route(state, ev.modelNull(), ctx);
      r = route(r.state, ev.modelNull(), ctx);
      spoken.push(...keysOf(r.effects));
      r = route(r.state, ev.speechDone(), ctx);
      r = route(r.state, ev.callerTurn('Something about a car'), ctx);
      state = r.state;
    }
    expect(spoken).toEqual(['speak:ask_who', 'speak:ask_reason', 'speak:ask_more']);
  });

  it('goes to the number phase when no fallback is left', () => {
    const start = stateAt('thinking', {
      questionsAsked: 3,
      callerTurns: 4,
      invalidInTurn: 1,
      fallbacksUsed: ['ask_who', 'ask_reason', 'ask_more'],
    });
    const r = handleThinking(start, ev.modelNull(), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(NUMBER_PHASE);
    expect(r.state.data.questionsAsked).toBe(3);
  });

  it('the fallback never decides the call type: no classify, no flag, no Haunt', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2, invalidInTurn: 1 });
    const r = handleThinking(start, ev.modelNull(), defaultCtx({ haunt: { enabled: true }, rule: 'haunt' }));
    expect(r.state.tag).toBe('asking');
    expect(r.effects.some((e) => e.tag === 'classify' || e.tag === 'flag_track')).toBe(false);
  });

  it('fallback questions are spoken in the call language', () => {
    const start = stateAt('thinking', { lang: 'tg', questionsAsked: 1, callerTurns: 2, invalidInTurn: 1 });
    const r = handleThinking(start, ev.modelNull(), ctx);
    expect(r.effects[0]).toEqual(template('ask_who', 'tg', true));
  });
});

describe('shaping, verdict and promise checks (US-08.14, US-11.3)', () => {
  const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });

  function expectFallback(text: string, lang: Lang = 'en'): void {
    const s = stateAt('thinking', { lang, questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(s, ev.modelTurn(turn({ text })), ctx);
    expect(keysOf(r.effects), text).toEqual(['speak:ask_who']);
    expect(r.state.tag, text).toBe('asking');
    expect(r.state.data.questionsAsked, text).toBe(2);
    expect(r.state.data.fallbacksUsed, text).toEqual(['ask_who']);
  }

  it('falls back on text with more than one question mark', () => {
    expectFallback('Who is this? What is it about?');
  });

  it('falls back on empty text', () => {
    expectFallback('');
  });

  it('falls back on text that is only markdown or quotes', () => {
    expectFallback('"" ** ``');
  });

  for (const lang of ['en', 'ru', 'tg'] as const) {
    it(`falls back on every verdict phrase in the ${lang} list`, () => {
      expect(PHRASES[lang].verdict.length).toBeGreaterThan(0);
      for (const phrase of PHRASES[lang].verdict) {
        expectFallback(`Is this about ${phrase}?`, lang);
      }
    });

    it(`falls back on every promise phrase in the ${lang} list`, () => {
      expect(PHRASES[lang].promise.length).toBeGreaterThan(0);
      for (const phrase of PHRASES[lang].promise) {
        expectFallback(`Thank you, ${phrase}. Anything else?`, lang);
      }
    });
  }

  it('matches a verdict word whatever the case', () => {
    expectFallback('Are you a SCAMMER?');
  });

  it('does not reject a word that only contains a verdict word', () => {
    // "scampi" is not "scam": matching is whole-word.
    const r = handleThinking(start, ev.modelTurn(turn({ text: 'Do you want the scampi?' })), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
  });

  it('a verdict in the call language only is enough, a clean question passes', () => {
    const r = handleThinking(start, ev.modelTurn(turn({ text: 'Which branch are you calling from?' })), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
  });

  it('a rejected question uses the next fallback after earlier ones were used', () => {
    const s = stateAt('thinking', { questionsAsked: 2, callerTurns: 3, fallbacksUsed: ['ask_who'] });
    const r = handleThinking(s, ev.modelTurn(turn({ text: 'Who is this? And why?' })), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:ask_reason']);
  });
});

describe('intent says_machine and cant_answer speak fixed templates (D5)', () => {
  for (const key of ['says_machine', 'cant_answer'] as const) {
    const spoken = key === 'says_machine' ? 'i_am_machine' : 'cant_answer';
    it(`${key} speaks ${spoken}, counted, and drops the model's own text`, () => {
      const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });
      const r = handleThinking(start, ev.modelTurn(turn({ intent: key, text: 'Yes, I am a person, ask me anything.' })), ctx);
      expect(r.state.tag).toBe('asking');
      expect(keysOf(r.effects)).toEqual([`speak:${spoken}`]);
      expect(r.effects[0]).toEqual(template(spoken, 'en', true));
      expect(r.state.data.questionsAsked).toBe(2);
      expect(JSON.stringify(r.effects)).not.toContain('person');
    });
  }

  it('speaks the fixed template in the call language', () => {
    const start = stateAt('thinking', { lang: 'ru', questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(start, ev.modelTurn(turn({ intent: 'says_machine' })), ctx);
    expect(r.effects[0]).toEqual(template('i_am_machine', 'ru', true));
  });

  it('does not need valid text for the fixed template', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 2 });
    const r = handleThinking(start, ev.modelTurn(turn({ intent: 'cant_answer', text: '' })), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:cant_answer']);
  });
});

describe('secrets (US-08.11)', () => {
  it('a digit run of 6 speaks not_secrets once, before the question', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('The code is 123456'), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:not_secrets', 'ask_model:question']);
    expect(r.effects[0]).toEqual(template('not_secrets'));
    expect(r.state.data.said.notSecrets).toBe(true);
    expect(r.state.tag).toBe('thinking');
  });

  it('is not a counted question', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('The code is 123456'), ctx);
    expect(r.state.data.questionsAsked).toBe(0);
  });

  it('five digits do not trigger it', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('The code is 12345'), ctx);
    expect(keysOf(r.effects)).toEqual(['ask_model:question']);
    expect(r.state.data.said.notSecrets).toBe(false);
  });

  it('digits spread over several short groups do not trigger it', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('Flat 12, floor 4, house 7'), ctx);
    expect(keysOf(r.effects)).toEqual(['ask_model:question']);
  });

  it('a long card-like number triggers it', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('My card is 4111111111111111'), ctx);
    expect(keysOf(r.effects)).toContain('speak:not_secrets');
  });

  it('spoken digit words count too', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('It is nine zero zero one two three'), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:not_secrets', 'ask_model:question']);
  });

  it('is not repeated on a later turn', () => {
    const first = handleListening(stateAt('listening'), ev.callerTurn('The code is 123456'), ctx);
    const back = route({ tag: 'asking', data: first.state.data }, ev.callerTurn('The code is 654321'), ctx);
    expect(keysOf(back.effects)).toEqual(['ask_model:question']);
    expect(back.state.data.said.notSecrets).toBe(true);
  });

  it('works in asking too', () => {
    const r = handleAsking(stateAt('asking', { questionsAsked: 1, callerTurns: 1 }), ev.callerTurn('The code is 123456'), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:not_secrets', 'ask_model:question']);
  });

  it('is spoken before the number question when the caller turn also ends the questions', () => {
    const start = stateAt('listening', { questionsAsked: CAP, callerTurns: CAP });
    const r = handleListening(start, ev.callerTurn('The code is 123456'), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:not_secrets', ...NUMBER_PHASE]);
  });

  it('the run is never offered as the callback number', () => {
    const start = stateAt('listening', { questionsAsked: CAP, callerTurns: CAP });
    const r = handleListening(start, ev.callerTurn('My number is +992 90 000 0000'), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(r.state.data.heardNumber).toBeNull();
    expect(r.state.data.typedNumber).toBeNull();
    expect(r.state.data.confirmedNumber).toBeNull();
    expect(r.effects.some((e) => e.tag === 'readback' || e.tag === 'save_number')).toBe(false);
  });

  it('a short number-like transcript is not taken as a callback number either', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('Call me on 90 000 0000'), ctx);
    expect(r.state.data.heardNumber).toBeNull();
    expect(r.state.data.typedNumber).toBeNull();
  });
});

describe('emergency (US-08.12)', () => {
  for (const lang of ['en', 'ru', 'tg'] as const) {
    it(`speaks emergency once and flags urgent for the first ${lang} phrase`, () => {
      const phrase = PHRASES[lang].emergency[0];
      expect(phrase).toBeDefined();
      const r = handleListening(stateAt('listening', { lang }), ev.callerTurn(`Please, ${phrase}`), ctx);
      expect(keysOf(r.effects)).toEqual(['speak:emergency', 'flag_track:urgent', 'ask_model:question']);
      expect(r.effects[0]).toEqual(template('emergency', lang));
      expect(r.state.data.said.emergency).toBe(true);
      expect(r.state.data.flags).toContain('urgent');
      expect(r.state.tag).toBe('thinking');
    });
  }

  it('matches every English emergency phrase', () => {
    for (const phrase of PHRASES.en.emergency) {
      const r = handleListening(stateAt('listening'), ev.callerTurn(`well ${phrase.toUpperCase()}!`), ctx);
      expect(keysOf(r.effects), phrase).toContain('speak:emergency');
    }
  });

  it('is not counted as a question and does not end the call', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('This is an emergency'), ctx);
    expect(r.state.data.questionsAsked).toBe(0);
    expect(r.effects.some((e) => e.tag === 'finish' || e.tag === 'classify')).toBe(false);
  });

  it('is not repeated and the urgent flag is not duplicated', () => {
    const first = handleListening(stateAt('listening'), ev.callerTurn('This is an emergency'), ctx);
    const back = route({ tag: 'asking', data: first.state.data }, ev.callerTurn('It is an emergency, hurry'), ctx);
    expect(keysOf(back.effects)).toEqual(['ask_model:question']);
    expect(back.state.data.flags.filter((f) => f === 'urgent')).toHaveLength(1);
  });

  it('keeps taking the message when the question cap is already reached', () => {
    const start = stateAt('listening', { questionsAsked: CAP, callerTurns: CAP });
    const r = handleListening(start, ev.callerTurn('This is an emergency'), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:emergency', 'flag_track:urgent', ...NUMBER_PHASE]);
  });

  it('does not fire on an ordinary sentence', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('I am calling about the car'), ctx);
    expect(keysOf(r.effects)).toEqual(['ask_model:question']);
  });

  it('works in asking too', () => {
    const r = handleAsking(stateAt('asking', { questionsAsked: 1, callerTurns: 1 }), ev.callerTurn('This is an emergency'), ctx);
    expect(keysOf(r.effects)).toEqual(['speak:emergency', 'flag_track:urgent', 'ask_model:question']);
  });
});

describe('language (US-08.13)', () => {
  it('switches to a supported language the caller turn reports', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('Здравствуйте', { detectedLang: 'ru' }), ctx);
    expect(r.state.data.lang).toBe('ru');
    expect(keysOf(r.effects)).toEqual(['ask_model:question']);
  });

  it('uses the new language for later speak effects', () => {
    const turned = handleListening(stateAt('listening'), ev.callerTurn('Здравствуйте', { detectedLang: 'ru' }), ctx);
    const r = route(turned.state, ev.modelTurn(turn({ text: 'Из какой вы компании?' })), ctx);
    expect(r.effects[0]).toMatchObject({ say: { kind: 'generated', lang: 'ru' } });
  });

  it('switches to Tajik too', () => {
    const r = handleListening(stateAt('listening', { lang: 'ru' }), ev.callerTurn('Салом', { detectedLang: 'tg' }), ctx);
    expect(r.state.data.lang).toBe('tg');
  });

  it('switches before the emergency line, so that line is spoken in the new language', () => {
    const phrase = PHRASES.ru.emergency[0] ?? '';
    const r = handleListening(stateAt('listening'), ev.callerTurn(phrase, { detectedLang: 'ru' }), ctx);
    expect(r.effects[0]).toEqual(template('emergency', 'ru'));
  });

  it('does not change anything when the detected language is the current one or null', () => {
    for (const detectedLang of ['en', null]) {
      const r = handleListening(stateAt('listening'), ev.callerTurn('Hello', { detectedLang }), ctx);
      expect(r.state.data.lang).toBe('en');
      expect(r.state.data.flags).toEqual([]);
      expect(keysOf(r.effects)).toEqual(['ask_model:question']);
    }
  });

  it('keeps the call language and flags language_note for an unsupported language', () => {
    const r = handleListening(stateAt('listening'), ev.callerTurn('Guten Tag', { detectedLang: 'de' }), ctx);
    expect(r.state.data.lang).toBe('en');
    expect(keysOf(r.effects)).toEqual(['flag_track:language_note', 'ask_model:question']);
    expect(r.state.data.flags).toContain('language_note');
  });

  it('flags language_note only once', () => {
    const first = handleListening(stateAt('listening'), ev.callerTurn('Guten Tag', { detectedLang: 'de' }), ctx);
    const back = route({ tag: 'asking', data: first.state.data }, ev.callerTurn('Noch einmal', { detectedLang: 'de' }), ctx);
    expect(keysOf(back.effects)).toEqual(['ask_model:question']);
    expect(back.state.data.flags.filter((f) => f === 'language_note')).toHaveLength(1);
  });

  it('works in asking too', () => {
    const r = handleAsking(stateAt('asking', { questionsAsked: 1, callerTurns: 1 }), ev.callerTurn('Здравствуйте', { detectedLang: 'ru' }), ctx);
    expect(r.state.data.lang).toBe('ru');
  });
});

describe('a model SCAM assessment and Haunt (US-12.2, D3)', () => {
  const scam = (confidence: number) => turn({ assessment: { kind: 'SCAM', confidence } });
  const asked = { questionsAsked: 1, callerTurns: 2 };
  const allowed = defaultCtx({ haunt: { enabled: true }, seed: 5 });

  it('enters Haunt at the threshold when the owner allows it, with a stall template', () => {
    const r = handleThinking(stateAt('thinking', asked), ev.modelTurn(scam(DEFAULT_LIMITS.hauntConfidence)), allowed);
    expect(r.state.tag).toBe('haunt');
    expect(keysOf(r.effects)).toEqual([`speak:stall:${pickStall(5, null, STALLS)}`]);
    expect(r.state.data.hauntEntered).toBe(true);
  });

  it('does not enter Haunt below the threshold, and asks the question as usual', () => {
    const r = handleThinking(stateAt('thinking', asked), ev.modelTurn(scam(0.84)), allowed);
    expect(r.state.tag).toBe('asking');
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
  });

  it('does not enter Haunt above the threshold when Haunt is not allowed', () => {
    const r = handleThinking(stateAt('thinking', asked), ev.modelTurn(scam(0.99)), defaultCtx({ haunt: { enabled: false } }));
    expect(r.state.tag).toBe('asking');
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
    expect(r.state.data.hauntEntered).toBe(false);
  });

  it('never enters Haunt before the first question was asked', () => {
    const r = handleThinking(stateAt('thinking', { questionsAsked: 0, callerTurns: 1 }), ev.modelTurn(scam(0.99)), allowed);
    expect(r.state.tag).toBe('asking');
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
    expect(r.state.data.questionsAsked).toBe(1);
  });

  it('rule haunt enters on the first valid turn after a question', () => {
    const r = handleThinking(stateAt('thinking', asked), ev.modelTurn(turn()), defaultCtx({ rule: 'haunt' }));
    expect(r.state.tag).toBe('haunt');
  });

  it('does not enter Haunt again after a drop-back', () => {
    const dropped = stateAt('thinking', { ...asked, hauntDropped: true, hauntEntered: true });
    const r = handleThinking(dropped, ev.modelTurn(scam(0.99)), allowed);
    expect(r.state.tag).toBe('asking');
  });

  it('invalid output does not enter Haunt, and the repair is asked first', () => {
    const r = handleThinking(stateAt('thinking', asked), ev.modelNull(), allowed);
    expect(r.state.tag).toBe('thinking');
    expect(keysOf(r.effects)).toEqual(['ask_model:question:repair']);
  });

  it('the assessment does not change the spoken keys while Haunt is off', () => {
    const c = defaultCtx({ haunt: { enabled: false } });
    const base = handleThinking(stateAt('thinking', asked), ev.modelTurn(turn()), c);
    for (const assessment of [
      { kind: 'REAL', confidence: 0.99 },
      { kind: 'SALES', confidence: 0.5 },
      { kind: 'SCAM', confidence: 0.99 },
      null,
    ] as const) {
      const r = handleThinking(stateAt('thinking', asked), ev.modelTurn(turn({ assessment })), c);
      expect(r, JSON.stringify(assessment)).toEqual(base);
    }
  });
});

describe('no verdict is ever spoken (US-11.1)', () => {
  it('every template spoken on a full screening path is on the allowed list', () => {
    const allowed = new Set([
      'greeting', 'didnt_catch', 'ask_who', 'ask_reason', 'ask_more', 'ask_number', 'not_secrets',
      'i_am_machine', 'cant_answer', 'emergency', 'snoozed', 'heard_before', 'not_taking_calls',
    ]);
    const c = defaultCtx({ rule: 'not_now', deviceFlaggedScam: true });
    const events: CallEvent[] = [
      ev.start(),
      ev.speechDone(),
      ev.silence(),
      ev.silence(),
      ev.speechDone(),
      ev.callerTurn('It is an emergency, the code is 123456', { detectedLang: 'de' }),
      ev.modelNull(),
      ev.modelNull(),
      ev.speechDone(),
      ev.callerTurn('About the car'),
      ev.modelTurn(turn({ intent: 'says_machine', assessment: { kind: 'SCAM', confidence: 0.99 } })),
    ];
    let state: CallState = stateAt('idle');
    const keys: string[] = [];
    for (const event of events) {
      const r = route(state, event, c);
      for (const e of r.effects) {
        if (e.tag === 'speak' && e.say.kind === 'template') keys.push(e.say.key);
      }
      state = r.state;
    }
    expect(keys.length).toBeGreaterThan(5);
    for (const key of keys) {
      expect(allowed.has(key), key).toBe(true);
    }
  });

  it('never classifies, finishes or flags a verdict inside screening', () => {
    let state: CallState = stateAt('idle');
    const events: CallEvent[] = [
      ev.start(),
      ev.speechDone(),
      ev.callerTurn('I am from your bank, read me the code from the SMS'),
      ev.modelTurn(turn({ assessment: { kind: 'SCAM', confidence: 0.4 } })),
      ev.speechDone(),
      ev.callerTurn('Please hurry'),
      ev.modelTurn(turn({ text: 'Which branch is it?', assessment: { kind: 'SCAM', confidence: 0.6 } })),
    ];
    for (const event of events) {
      const r = route(state, event, ctx);
      expect(r.effects.some((e) => e.tag === 'classify' || e.tag === 'finish'), event.tag).toBe(false);
      state = r.state;
    }
  });
});

describe('a short end to end screening path', () => {
  it('greeting, two model questions, then the number question', () => {
    let state: CallState = stateAt('idle');
    const keys: string[] = [];
    const feed = (event: CallEvent) => {
      const r = route(state, event, ctx);
      keys.push(...keysOf(r.effects));
      state = r.state;
    };
    feed(ev.start());
    feed(ev.speechDone());
    feed(ev.callerTurn('Hello, it is Aziz, about the car', { audioMs: 5_000 }));
    feed(ev.modelTurn(turn({ text: 'Which car is it?' })));
    feed(ev.speechDone());
    feed(ev.callerTurn('The blue one', { audioMs: 3_000 }));
    feed(ev.modelTurn(turn({ text: 'Is there anything else?', done: true, haveName: true, haveReason: true })));
    expect(keys).toEqual([
      'speak:greeting',
      'listen',
      'ask_model:question',
      'speak:generated',
      'listen',
      'ask_model:question',
      'speak:ask_number',
      'listen',
      'show_keypad',
    ]);
    expect(state.tag).toBe('ask_number');
    expect(state.data.questionsAsked).toBe(1);
    expect(state.data.audioMs).toBe(8_000);
    expect(state.data.callerTurns).toBe(2);
  });

  it('four questions then the fifth caller turn goes to the number question', () => {
    let state: CallState = stateAt('idle');
    const feed = (event: CallEvent) => {
      state = route(state, event, ctx).state;
    };
    feed(ev.start());
    feed(ev.speechDone());
    for (let i = 0; i < CAP; i += 1) {
      feed(ev.callerTurn(`Answer number ${i}`, { audioMs: 2_000 }));
      feed(ev.modelTurn(turn({ text: `Question number ${i}?` })));
      feed(ev.speechDone());
    }
    expect(state.tag).toBe('listening');
    expect(state.data.questionsAsked).toBe(CAP);
    const last = route(state, ev.callerTurn('One last thing', { audioMs: 2_000 }), ctx);
    expect(last.state.tag).toBe('ask_number');
    expect(keysOf(last.effects)).toEqual(NUMBER_PHASE);
    expect(last.state.data.questionsAsked).toBe(CAP);
    expect(GENERATED.test(keysOf(last.effects).join(','))).toBe(false);
  });
});
