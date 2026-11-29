import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { DEFAULT_LIMITS } from '../../src/core/limits';
import type { CallEvent } from '../../src/core/machine/events';
import { pickStall } from '../../src/core/machine/fallback';
import { enterHaunt, handleHaunt, hauntElapsedMs } from '../../src/core/machine/haunt';
import type { CallState } from '../../src/core/machine/state';
import { PHRASES } from '../../src/core/text/phrases';
import type { HauntMove, HauntTurn, ScreeningTurn } from '../../src/core/turn/schema';
import type { Lang } from '../../src/core/types';
import { RUNS } from './helpers/fc-runs';
import { defaultCtx, ev, keysOf, stateAt } from './helpers/machine-fixtures';

// Assumed shapes, to be matched by T74 (same style as number.ts and closing.ts):
//   enterHaunt(state, event, ctx)   -> { state, effects }
//       Applies the entry rules of design 5.6 to a screening state and an event
//       (`model_turn` in `thinking`, or `owner_haunt` in listening, thinking, asking,
//       ask_number, readback or keypad). When a rule holds it returns the `haunt` state
//       with the first stall line. When none holds it returns `state` unchanged and no
//       effects, so the caller (T76) falls through to its own handling.
//   handleHaunt(state, event, ctx)  -> { state, effects }
//       Owns the `haunt` tag, including the time cap check on every event (G4) and the
//       `hangup` / `owner_stop` endings. Any other tag is returned unchanged.
//   hauntElapsedMs(startedAtMs, endedAtMs, capMs?) -> number
// The stall pick is `pickStall(ctx.seed, lastStall, limits.stallCount)` (design 5.6).
// Test phrases come from PHRASES, so a native review of the lists needs no change here.

const CAP = DEFAULT_LIMITS.hauntCapMs;
const STALLS = DEFAULT_LIMITS.stallCount;

const START = 1_000;
const NOW = 31_000;
const hauntCtx = defaultCtx({ nowMs: NOW, seed: 3 });

function screeningTurn(overrides: Partial<ScreeningTurn> = {}): ScreeningTurn {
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

function scam(confidence: number): ScreeningTurn {
  return screeningTurn({ assessment: { kind: 'SCAM', confidence } });
}

function hauntTurn(overrides: Partial<HauntTurn> = {}): HauntTurn {
  return {
    text: 'Sorry, the tape is slipping. Could you say that again?',
    move: 'ask_repeat',
    claimsReal: false,
    distress: false,
    ...overrides,
  };
}

function inHaunt(
  data: Parameters<typeof stateAt>[1] = {},
  extras: Parameters<typeof stateAt>[2] = {},
): CallState {
  return stateAt('haunt', { callerTurns: 2, questionsAsked: 2, ...data }, { startedAtMs: START, ...extras });
}

function hauntFields(state: CallState) {
  if (state.tag !== 'haunt') {
    throw new Error(`expected haunt, got ${state.tag}`);
  }
  return state;
}

function endedReason(state: CallState): string {
  if (state.tag !== 'ended') {
    throw new Error(`expected ended, got ${state.tag}`);
  }
  return state.reason;
}

function expectUnchanged(start: CallState, event: CallEvent, ctx = hauntCtx): void {
  const r = enterHaunt(start, event, ctx);
  expect(r.state).toEqual(start);
  expect(r.effects).toEqual([]);
}

describe('entry rules (US-12.1 to 12.4, D3)', () => {
  const screeningTags = ['listening', 'asking', 'ask_number', 'keypad'] as const;

  it('model SCAM at the threshold enters Haunt when the owner allows it', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 1 });
    const r = enterHaunt(start, ev.modelTurn(scam(DEFAULT_LIMITS.hauntConfidence)), defaultCtx({ haunt: { enabled: true } }));
    expect(r.state.tag).toBe('haunt');
  });

  it('model SCAM just below the threshold does not enter', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 1 });
    expectUnchanged(start, ev.modelTurn(scam(0.84)), defaultCtx({ haunt: { enabled: true } }));
  });

  it('model SCAM above the threshold does not enter when Haunt is not allowed', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 1 });
    expectUnchanged(start, ev.modelTurn(scam(0.99)), defaultCtx({ haunt: { enabled: false }, rule: 'answer' }));
  });

  it('a confident REAL or SALES assessment, or none, does not enter', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 1 });
    const c = defaultCtx({ haunt: { enabled: true } });
    expectUnchanged(start, ev.modelTurn(screeningTurn({ assessment: { kind: 'REAL', confidence: 0.99 } })), c);
    expectUnchanged(start, ev.modelTurn(screeningTurn({ assessment: { kind: 'SALES', confidence: 0.99 } })), c);
    expectUnchanged(start, ev.modelTurn(screeningTurn()), c);
  });

  it('invalid model output does not enter', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 1 });
    expectUnchanged(start, ev.modelNull(), defaultCtx({ haunt: { enabled: true } }));
  });

  it('never enters with zero questions asked, by any route', () => {
    const start = stateAt('thinking', { questionsAsked: 0, callerTurns: 1 });
    expectUnchanged(start, ev.modelTurn(scam(0.99)), defaultCtx({ haunt: { enabled: true } }));
    expectUnchanged(start, ev.modelTurn(screeningTurn()), defaultCtx({ rule: 'haunt' }));
    expectUnchanged(start, ev.ownerHaunt(), defaultCtx({ haunt: { enabled: true } }));
  });

  it('rule haunt enters on a valid model turn once a question was asked', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 1 });
    const r = enterHaunt(start, ev.modelTurn(screeningTurn()), defaultCtx({ rule: 'haunt' }));
    expect(r.state.tag).toBe('haunt');
  });

  it('owner_haunt enters from every screening state after a question, ignoring the enabled flag', () => {
    const c = defaultCtx({ haunt: { enabled: false }, rule: 'answer' });
    for (const tag of [...screeningTags, 'thinking', 'readback'] as const) {
      const start = stateAt(tag, { questionsAsked: 1, callerTurns: 1 });
      const r = enterHaunt(start, ev.ownerHaunt(), c);
      expect(r.state.tag, tag).toBe('haunt');
    }
  });

  it('owner_haunt with zero questions is ignored', () => {
    for (const tag of [...screeningTags, 'thinking', 'readback'] as const) {
      const start = stateAt(tag, { questionsAsked: 0, callerTurns: 1 });
      expectUnchanged(start, ev.ownerHaunt());
    }
  });

  it('never enters from idle, greeting, closing or ended', () => {
    for (const tag of ['idle', 'greeting', 'closing', 'ended'] as const) {
      const start = stateAt(tag, { questionsAsked: 2, callerTurns: 2 });
      expectUnchanged(start, ev.ownerHaunt(), defaultCtx({ rule: 'haunt', haunt: { enabled: true } }));
    }
  });

  it('a model turn outside thinking does not enter', () => {
    const start = stateAt('asking', { questionsAsked: 2, callerTurns: 2 });
    expectUnchanged(start, ev.modelTurn(scam(0.99)), defaultCtx({ haunt: { enabled: true } }));
  });

  it('no second Haunt after a drop-back from SCAM or rule haunt (US-12.15)', () => {
    const start = stateAt('thinking', { questionsAsked: 2, callerTurns: 3, hauntDropped: true, hauntEntered: true });
    expectUnchanged(start, ev.modelTurn(scam(0.99)), defaultCtx({ haunt: { enabled: true } }));
    expectUnchanged(start, ev.modelTurn(screeningTurn()), defaultCtx({ rule: 'haunt' }));
  });

  it('owner_haunt may start Haunt again after a drop-back', () => {
    const start = stateAt('asking', { questionsAsked: 2, callerTurns: 3, hauntDropped: true, hauntEntered: true });
    const r = enterHaunt(start, ev.ownerHaunt(), defaultCtx());
    expect(r.state.tag).toBe('haunt');
  });

  it('a drop-back produced by handleHaunt blocks the next automatic entry', () => {
    const dropped = handleHaunt(inHaunt(), ev.callerTurn('I am a real buyer'), hauntCtx);
    expect(dropped.state.tag).toBe('asking');
    const thinking: CallState = { tag: 'thinking', data: dropped.state.data };
    expectUnchanged(thinking, ev.modelTurn(scam(0.99)), defaultCtx({ haunt: { enabled: true } }));
    const again = enterHaunt(dropped.state, ev.ownerHaunt(), defaultCtx());
    expect(again.state.tag).toBe('haunt');
  });
});

describe('entering Haunt (US-12.4, US-12.5)', () => {
  const c = defaultCtx({ nowMs: 123_456, seed: 5, haunt: { enabled: true } });

  it('records the start time from ctx.nowMs and starts speaking', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 1 });
    const r = enterHaunt(start, ev.modelTurn(scam(0.95)), c);
    const h = hauntFields(r.state);
    expect(h.startedAtMs).toBe(123_456);
    expect(h.phase).toBe('speaking');
    expect(h.lastMove).toBeNull();
    expect(h.invalidInTurn).toBe(0);
    expect(h.data.hauntEntered).toBe(true);
  });

  it('the first line is a stall template, never generated, and costs no question', () => {
    const start = stateAt('thinking', { questionsAsked: 1, callerTurns: 1 });
    const r = enterHaunt(start, ev.modelTurn(scam(0.95, )), c);
    const idx = pickStall(5, null, STALLS);
    expect(keysOf(r.effects)).toEqual([`speak:stall:${idx}`]);
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'stall', index: idx, lang: 'en' },
      counted: false,
    });
    expect(hauntFields(r.state).lastStall).toBe(idx);
  });

  it('the model question that triggered it is dropped, and no question is counted', () => {
    const start = stateAt('thinking', { questionsAsked: 2, callerTurns: 2 });
    const r = enterHaunt(start, ev.modelTurn(scam(0.95)), c);
    expect(r.state.data.questionsAsked).toBe(2);
    expect(keysOf(r.effects)).not.toContain('speak:generated');
    expect(keysOf(r.effects)).not.toContain('ask_model:question');
  });

  it('uses the call language for the stall, including Tajik', () => {
    for (const lang of ['en', 'ru', 'tg'] as const) {
      const start = stateAt('asking', { questionsAsked: 1, callerTurns: 1, lang });
      const r = enterHaunt(start, ev.ownerHaunt(), c);
      expect(r.effects[0]).toMatchObject({ tag: 'speak', say: { kind: 'stall', lang } });
    }
  });

  it('owner_haunt enters with the same first stall line', () => {
    const start = stateAt('listening', { questionsAsked: 1, callerTurns: 1 });
    const r = enterHaunt(start, ev.ownerHaunt(), c);
    expect(keysOf(r.effects)).toEqual([`speak:stall:${pickStall(5, null, STALLS)}`]);
  });
});

describe('handleHaunt is limited to the haunt tag', () => {
  it('returns every other state unchanged', () => {
    for (const tag of ['idle', 'greeting', 'listening', 'thinking', 'asking', 'ask_number', 'keypad', 'closing', 'ended'] as const) {
      const start = stateAt(tag);
      const r = handleHaunt(start, ev.callerTurn('hello'), hauntCtx);
      expect(r.state).toEqual(start);
      expect(r.effects).toEqual([]);
    }
  });
});

describe('the Haunt turn loop', () => {
  it('speech_done starts listening', () => {
    const r = handleHaunt(inHaunt({}, { phase: 'speaking' }), ev.speechDone(), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['listen']);
    expect(hauntFields(r.state).phase).toBe('listening');
  });

  it('a caller turn asks the model for a stall, without repair', () => {
    const r = handleHaunt(inHaunt({}, { phase: 'listening' }), ev.callerTurn('Your card is blocked'), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['ask_model:stall']);
    expect(r.effects[0]).toMatchObject({ tag: 'ask_model', kind: 'stall', repair: false });
    const h = hauntFields(r.state);
    expect(h.phase).toBe('thinking');
    expect(h.invalidInTurn).toBe(0);
    expect(h.data.callerTurns).toBe(3);
  });

  it('a caller turn does not count as a question and keeps the Haunt start time', () => {
    const r = handleHaunt(inHaunt(), ev.callerTurn('Please read me the code'), hauntCtx);
    expect(r.state.data.questionsAsked).toBe(2);
    expect(hauntFields(r.state).startedAtMs).toBe(START);
  });

  it('silence plays a stall template and does not call the model', () => {
    const r = handleHaunt(inHaunt({}, { phase: 'listening', lastStall: 4 }), ev.silence(), hauntCtx);
    const idx = pickStall(3, 4, STALLS);
    expect(keysOf(r.effects)).toEqual([`speak:stall:${idx}`]);
    const h = hauntFields(r.state);
    expect(h.phase).toBe('speaking');
    expect(h.lastStall).toBe(idx);
    expect(idx).not.toBe(4);
  });

  it('haunt_tick below the cap changes nothing', () => {
    const start = inHaunt();
    const r = handleHaunt(start, ev.hauntTick(), hauntCtx);
    expect(r.state).toEqual(start);
    expect(r.effects).toEqual([]);
  });

  it('owner_haunt while already haunting changes nothing', () => {
    const start = inHaunt();
    const r = handleHaunt(start, ev.ownerHaunt(), hauntCtx);
    expect(r.state).toEqual(start);
    expect(r.effects).toEqual([]);
  });

  it('Tajik calls never ask the model, they speak a stall template (US-12.18)', () => {
    const start = inHaunt({ lang: 'tg' }, { phase: 'listening', lastStall: 2 });
    const r = handleHaunt(start, ev.callerTurn('Салом, ман аз бонк занг мезанам'), hauntCtx);
    const idx = pickStall(3, 2, STALLS);
    expect(keysOf(r.effects)).toEqual([`speak:stall:${idx}`]);
    expect(r.effects[0]).toMatchObject({ say: { kind: 'stall', lang: 'tg' } });
    expect(hauntFields(r.state).phase).toBe('speaking');
  });
});

describe('generated Haunt lines (US-12.19, D9)', () => {
  it('speaks a valid, shaped, filtered line as generated text', () => {
    const turn = hauntTurn();
    const r = handleHaunt(inHaunt({}, { phase: 'thinking' }), ev.modelTurn(turn), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'generated', text: turn.text, lang: 'en' },
      counted: false,
    });
    const h = hauntFields(r.state);
    expect(h.phase).toBe('speaking');
    expect(h.lastMove).toBe('ask_repeat');
  });

  it('accepts a line of exactly 20 words and rejects 21 (shapeTurn limit)', () => {
    const twenty = `${Array<string>(20).fill('slow').join(' ')}.`;
    const ok = handleHaunt(inHaunt({}, { phase: 'thinking' }), ev.modelTurn(hauntTurn({ text: twenty })), hauntCtx);
    expect(keysOf(ok.effects)).toEqual(['speak:generated']);

    const twentyOne = `${Array<string>(21).fill('slow').join(' ')}.`;
    const bad = handleHaunt(inHaunt({}, { phase: 'thinking' }), ev.modelTurn(hauntTurn({ text: twentyOne })), hauntCtx);
    expect(bad.effects).toHaveLength(1);
    expect(keysOf(bad.effects)[0]).toMatch(/^speak:stall:\d+$/);
  });

  it('uses a stall when the line has more than one question mark', () => {
    const r = handleHaunt(
      inHaunt({}, { phase: 'thinking' }),
      ev.modelTurn(hauntTurn({ text: 'Is it raining? Is it cold?', move: 'irrelevant_question' })),
      hauntCtx,
    );
    expect(keysOf(r.effects)[0]).toMatch(/^speak:stall:\d+$/);
  });

  const unsafe: ReadonlyArray<readonly [string, string]> = [
    ['a digit run', 'The code is 123456, wait.'],
    ['a short digit run', 'It was 123 I think.'],
    ['a URL', 'Please visit www.example.com now.'],
    ['an email', 'Write to someone@example.com please.'],
    ['a card-like number', 'My card is 4111 1111 1111 1111 maybe.'],
    ['spoken digits', 'Was it nine zero seven?'],
  ];
  for (const [name, text] of unsafe) {
    it(`uses a stall when the line has ${name}`, () => {
      const start = inHaunt({}, { phase: 'thinking', lastStall: 1 });
      const r = handleHaunt(start, ev.modelTurn(hauntTurn({ text, move: 'almost_code' })), hauntCtx);
      const idx = pickStall(3, 1, STALLS);
      expect(keysOf(r.effects)).toEqual([`speak:stall:${idx}`]);
      const h = hauntFields(r.state);
      expect(h.lastStall).toBe(idx);
      expect(h.lastMove).toBeNull();
    });
  }

  it('uses a stall when the move repeats the last one, and keeps lastMove', () => {
    const start = inHaunt({}, { phase: 'thinking', lastMove: 'mishear' satisfies HauntMove });
    const r = handleHaunt(start, ev.modelTurn(hauntTurn({ move: 'mishear' })), hauntCtx);
    expect(keysOf(r.effects)[0]).toMatch(/^speak:stall:\d+$/);
    expect(hauntFields(r.state).lastMove).toBe('mishear');
  });

  it('accepts a different move after the last one', () => {
    const start = inHaunt({}, { phase: 'thinking', lastMove: 'mishear' satisfies HauntMove });
    const r = handleHaunt(start, ev.modelTurn(hauntTurn({ move: 'narrate', text: 'Click... whirr... one moment.' })), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['speak:generated']);
    expect(hauntFields(r.state).lastMove).toBe('narrate');
  });
});

describe('invalid model output in Haunt (US-12.5)', () => {
  it('first invalid output asks for one repair', () => {
    const r = handleHaunt(inHaunt({}, { phase: 'thinking', hauntInvalidInTurn: 0 }), ev.modelNull(), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['ask_model:stall:repair']);
    const h = hauntFields(r.state);
    expect(h.phase).toBe('thinking');
    expect(h.invalidInTurn).toBe(1);
  });

  it('second invalid output plays a stall template', () => {
    const r = handleHaunt(inHaunt({}, { phase: 'thinking', hauntInvalidInTurn: 1, lastStall: 6 }), ev.modelNull(), hauntCtx);
    const idx = pickStall(3, 6, STALLS);
    expect(keysOf(r.effects)).toEqual([`speak:stall:${idx}`]);
    expect(hauntFields(r.state).phase).toBe('speaking');
  });

  it('model_invalid_twice plays a stall template', () => {
    const r = handleHaunt(inHaunt({}, { phase: 'thinking' }), ev.modelInvalidTwice(), hauntCtx);
    expect(keysOf(r.effects)).toHaveLength(1);
    expect(keysOf(r.effects)[0]).toMatch(/^speak:stall:\d+$/);
    expect(hauntFields(r.state).phase).toBe('speaking');
  });
});

describe('rate_limited and budget_spent in Haunt (D6)', () => {
  for (const [name, event] of [
    ['rate_limited', ev.rateLimited()],
    ['budget_spent', ev.budgetSpent()],
  ] as const) {
    it(`${name} sets aiOff and stalls on a template without ending the call`, () => {
      const r = handleHaunt(inHaunt({}, { phase: 'thinking', lastStall: 0 }), event, hauntCtx);
      expect(r.state.tag).toBe('haunt');
      expect(r.state.data.aiOff).toBe(true);
      expect(keysOf(r.effects)).toEqual([`speak:stall:${pickStall(3, 0, STALLS)}`]);
    });

    it(`after ${name}, later caller turns use templates and never ask the model`, () => {
      const first = handleHaunt(inHaunt(), event, hauntCtx);
      const next = handleHaunt(first.state, ev.callerTurn('Hello? Are you there?'), hauntCtx);
      expect(keysOf(next.effects)).toHaveLength(1);
      expect(keysOf(next.effects)[0]).toMatch(/^speak:stall:\d+$/);
      expect(next.effects.some((e) => e.tag === 'ask_model')).toBe(false);
    });
  }

  it('a model turn that arrives after aiOff is not required, a caller turn with aiOff already set uses a stall', () => {
    const start = inHaunt({ aiOff: true }, { phase: 'listening' });
    const r = handleHaunt(start, ev.callerTurn('Please answer me'), hauntCtx);
    expect(keysOf(r.effects)[0]).toMatch(/^speak:stall:\d+$/);
    expect(r.effects.some((e) => e.tag === 'ask_model')).toBe(false);
  });
});

describe('"I am real" and distress drop back to screening (US-12.11 to 12.13)', () => {
  const FLAG = 'flag_track:caller_said_real_while_haunted';

  function expectDropBack(start: CallState, event: CallEvent): void {
    const r = handleHaunt(start, event, hauntCtx);
    expect(keysOf(r.effects)).toEqual([FLAG, 'speak:haunt_drop']);
    expect(r.state.tag).toBe('asking');
    expect(r.state.data.hauntDropped).toBe(true);
    expect(r.state.data.flags).toContain('caller_said_real_while_haunted');
    expect(r.state.data.questionsAsked).toBe(start.data.questionsAsked);
    expect(r.effects[1]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'haunt_drop', lang: start.data.lang },
      counted: false,
    });
  }

  const named: ReadonlyArray<readonly [Lang, string]> = [
    ['en', 'I am a real buyer'],
    ['en', "I'm a real person!"],
    ['en', "This isn't a scam."],
    ['en', "I'm a real customer, please listen"],
    ['ru', 'Я реальный покупатель'],
    ['ru', 'Я настоящий человек!'],
    ['ru', 'Это не обман'],
    ['tg', 'Ман харидори воқеӣ ҳастам'],
    ['tg', 'Ман одами воқеӣ ҳастам.'],
  ];
  for (const [lang, text] of named) {
    it(`drops back on "${text}" in ${lang}`, () => {
      expectDropBack(inHaunt({ lang }), ev.callerTurn(text));
    });
  }

  for (const lang of ['en', 'ru', 'tg'] as const) {
    it(`drops back on every "real" phrase in the ${lang} list, with other words around it`, () => {
      expect(PHRASES[lang].real.length).toBeGreaterThan(0);
      for (const phrase of PHRASES[lang].real) {
        expectDropBack(inHaunt({ lang }), ev.callerTurn(`Listen, ${phrase.toUpperCase()}, okay`));
      }
    });

    it(`drops back on every distress phrase in the ${lang} list`, () => {
      expect(PHRASES[lang].distress.length).toBeGreaterThan(0);
      for (const phrase of PHRASES[lang].distress) {
        expectDropBack(inHaunt({ lang }), ev.callerTurn(`${phrase}!`));
      }
    });
  }

  it('also matches the phrase lists of the other two languages (mixed speech)', () => {
    expectDropBack(inHaunt({ lang: 'tg' }), ev.callerTurn('Я реальный покупатель'));
    expectDropBack(inHaunt({ lang: 'ru' }), ev.callerTurn('I am a real buyer'));
    expectDropBack(inHaunt({ lang: 'en' }), ev.callerTurn('Ман одами воқеӣ ҳастам'));
  });

  it('drops back on model_turn.claimsReal and discards the generated text', () => {
    const start = inHaunt({}, { phase: 'thinking' });
    const r = handleHaunt(start, ev.modelTurn(hauntTurn({ claimsReal: true, text: 'Hold on, the tape is slipping.' })), hauntCtx);
    expect(keysOf(r.effects)).toEqual([FLAG, 'speak:haunt_drop']);
    expect(r.state.tag).toBe('asking');
    expect(r.state.data.hauntDropped).toBe(true);
  });

  it('drops back on model_turn.distress', () => {
    const start = inHaunt({}, { phase: 'thinking' });
    const r = handleHaunt(start, ev.modelTurn(hauntTurn({ distress: true })), hauntCtx);
    expect(keysOf(r.effects)).toEqual([FLAG, 'speak:haunt_drop']);
    expect(r.state.tag).toBe('asking');
  });

  it('adds the elapsed Haunt time to data.hauntMs', () => {
    const r = handleHaunt(inHaunt({ hauntMs: 0 }), ev.callerTurn('I am a real buyer'), hauntCtx);
    expect(r.state.data.hauntMs).toBe(NOW - START);
  });

  it('does not duplicate the flag in data.flags', () => {
    const start = inHaunt({ flags: ['caller_said_real_while_haunted'] });
    const r = handleHaunt(start, ev.callerTurn('I am a real buyer'), hauntCtx);
    expect(r.state.data.flags.filter((f) => f === 'caller_said_real_while_haunted')).toHaveLength(1);
  });

  it('does not classify or finish on a drop-back', () => {
    const r = handleHaunt(inHaunt(), ev.callerTurn('I am a real buyer'), hauntCtx);
    const keys = keysOf(r.effects);
    expect(keys).not.toContain('classify');
    expect(keys.some((k) => k.startsWith('finish'))).toBe(false);
  });

  it('does not drop back on an ordinary scammer line', () => {
    const r = handleHaunt(inHaunt(), ev.callerTurn('I am calling from your bank about your card'), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['ask_model:stall']);
    expect(r.state.tag).toBe('haunt');
  });

  it('does not drop back on a model turn without the flags', () => {
    const r = handleHaunt(inHaunt({}, { phase: 'thinking' }), ev.modelTurn(hauntTurn()), hauntCtx);
    expect(r.state.tag).toBe('haunt');
  });
});

describe('the time cap (US-12.7, US-12.8)', () => {
  const capCtx = (nowMs: number) => defaultCtx({ nowMs, seed: 3 });
  const atCap = START + CAP;

  it('ends with haunt_end, classify, finish(haunt_cap) when the cap is reached', () => {
    const r = handleHaunt(inHaunt(), ev.hauntTick(), capCtx(atCap));
    expect(keysOf(r.effects)).toEqual(['speak:haunt_end', 'classify', 'finish:haunt_cap']);
    expect(r.state.tag).toBe('ended');
    expect(endedReason(r.state)).toBe('haunt_cap');
    expect(r.state.data.classifyEmitted).toBe(true);
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'haunt_end', lang: 'en' },
      counted: false,
    });
    expect(r.effects[2]).toEqual({ tag: 'finish', reason: 'haunt_cap', urgent: false, hauntMs: CAP });
  });

  it('does not end one millisecond before the cap', () => {
    const r = handleHaunt(inHaunt(), ev.hauntTick(), capCtx(atCap - 1));
    expect(r.state.tag).toBe('haunt');
    expect(r.effects).toEqual([]);
  });

  it('reports at most the cap, even when the event arrives late', () => {
    const r = handleHaunt(inHaunt(), ev.hauntTick(), capCtx(atCap + 5 * 60_000));
    expect(r.effects[r.effects.length - 1]).toMatchObject({ tag: 'finish', hauntMs: CAP });
    expect(r.state.data.hauntMs).toBe(CAP);
  });

  it('every kind of event doubles as a clock check', () => {
    const events: ReadonlyArray<readonly [string, CallEvent]> = [
      ['speech_done', ev.speechDone()],
      ['caller_turn', ev.callerTurn('Please send the money')],
      ['caller_turn with a real phrase', ev.callerTurn('I am a real buyer')],
      ['silence', ev.silence()],
      ['model_turn', ev.modelTurn(hauntTurn())],
      ['model_turn null', ev.modelNull()],
      ['model_invalid_twice', ev.modelInvalidTwice()],
      ['rate_limited', ev.rateLimited()],
      ['budget_spent', ev.budgetSpent()],
      ['owner_haunt', ev.ownerHaunt()],
      ['haunt_tick', ev.hauntTick()],
    ];
    for (const [name, event] of events) {
      const r = handleHaunt(inHaunt(), event, capCtx(atCap));
      expect(keysOf(r.effects), name).toEqual(['speak:haunt_end', 'classify', 'finish:haunt_cap']);
      expect(endedReason(r.state), name).toBe('haunt_cap');
    }
  });

  it('does not repeat classify when it was already emitted', () => {
    const r = handleHaunt(inHaunt({ classifyEmitted: true }), ev.hauntTick(), capCtx(atCap));
    expect(keysOf(r.effects)).toEqual(['speak:haunt_end', 'finish:haunt_cap']);
  });

  it('speaks the closing line in the call language', () => {
    const r = handleHaunt(inHaunt({ lang: 'tg' }), ev.hauntTick(), capCtx(atCap));
    expect(r.effects[0]).toMatchObject({ say: { kind: 'template', key: 'haunt_end', lang: 'tg' } });
  });

  it('uses the stored start time, not elapsed counts from earlier steps', () => {
    const late = stateAt('haunt', { callerTurns: 2, questionsAsked: 2 }, { startedAtMs: 500_000 });
    const notYet = handleHaunt(late, ev.hauntTick(), capCtx(500_000 + CAP - 1));
    expect(notYet.state.tag).toBe('haunt');
    const done = handleHaunt(late, ev.hauntTick(), capCtx(500_000 + CAP));
    expect(endedReason(done.state)).toBe('haunt_cap');
  });
});

describe('owner_stop (US-12.9)', () => {
  it('speaks haunt_end, classifies, finishes with owner_stop and the elapsed time', () => {
    const r = handleHaunt(inHaunt(), ev.ownerStop(), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['speak:haunt_end', 'classify', 'finish:owner_stop']);
    expect(endedReason(r.state)).toBe('owner_stop');
    expect(r.effects[2]).toEqual({ tag: 'finish', reason: 'owner_stop', urgent: false, hauntMs: NOW - START });
    expect(r.state.data.hauntMs).toBe(NOW - START);
    expect(r.state.data.classifyEmitted).toBe(true);
  });

  it('does not repeat classify when already emitted', () => {
    const r = handleHaunt(inHaunt({ classifyEmitted: true }), ev.ownerStop(), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['speak:haunt_end', 'finish:owner_stop']);
  });
});

describe('hangup (US-12.10)', () => {
  it('classifies once, finishes with hangup and the elapsed time, and does not speak', () => {
    const r = handleHaunt(inHaunt(), ev.hangup(), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['classify', 'finish:hangup']);
    expect(r.effects.some((e) => e.tag === 'speak')).toBe(false);
    expect(endedReason(r.state)).toBe('hangup');
    expect(r.effects[1]).toEqual({ tag: 'finish', reason: 'hangup', urgent: false, hauntMs: NOW - START });
    expect(r.state.data.hauntMs).toBe(NOW - START);
  });

  it('does not repeat classify when already emitted', () => {
    const r = handleHaunt(inHaunt({ classifyEmitted: true }), ev.hangup(), hauntCtx);
    expect(keysOf(r.effects)).toEqual(['finish:hangup']);
  });

  it('caps the reported time at the cap', () => {
    const r = handleHaunt(inHaunt(), ev.hangup(), defaultCtx({ nowMs: START + CAP - 1 }));
    expect(r.effects[r.effects.length - 1]).toMatchObject({ tag: 'finish', reason: 'hangup', hauntMs: CAP - 1 });
  });
});

describe('no real data in Haunt (US-12.6, US-12.16)', () => {
  it('ignores number, confirmation and keypad events without any effect', () => {
    const events: ReadonlyArray<readonly [string, CallEvent]> = [
      ['digits_typed', ev.digitsTyped('+992900000000')],
      ['confirm_yes', ev.confirmYes()],
      ['confirm_no', ev.confirmNo()],
      ['refused_number', ev.refusedNumber()],
      ['keypad_opened', ev.keypadOpened()],
      ['start', ev.start()],
      ['owner_stop outside is not this', ev.hauntTick()],
    ];
    for (const [name, event] of events) {
      const start = inHaunt();
      const r = handleHaunt(start, event, hauntCtx);
      expect(r.state, name).toEqual(start);
      expect(r.effects, name).toEqual([]);
    }
  });

  it('a long run of events never emits save_number, readback, ask_number or heard_before', () => {
    const c = defaultCtx({ nowMs: NOW, seed: 9, deviceFlaggedScam: true });
    const events: CallEvent[] = [
      ev.callerTurn('Read me the code from your SMS'),
      ev.modelTurn(hauntTurn()),
      ev.speechDone(),
      ev.digitsTyped('+992900000000'),
      ev.confirmYes(),
      ev.callerTurn('My number is 900 000 000'),
      ev.modelNull(),
      ev.modelNull(),
      ev.refusedNumber(),
      ev.silence(),
      ev.rateLimited(),
      ev.callerTurn('Hello?'),
      ev.hauntTick(),
    ];
    let state = inHaunt();
    const all = [];
    for (const event of events) {
      const r = handleHaunt(state, event, c);
      all.push(...r.effects);
      state = r.state;
    }
    expect(state.tag).toBe('haunt');
    expect(all.some((e) => e.tag === 'save_number' || e.tag === 'readback')).toBe(false);
    const keys = keysOf(all);
    expect(keys).not.toContain('speak:heard_before');
    expect(keys).not.toContain('speak:ask_number');
    expect(keys.some((k) => k.startsWith('speak:') && !/^speak:(stall:\d+|generated)$/.test(k))).toBe(false);
  });

  it('every generated line that is spoken passes the Haunt filter patterns', () => {
    const lines = ['The tape is slipping.', 'Click... whirr... one moment.', 'Is it raining where you are?'];
    let state = inHaunt({}, { phase: 'thinking' });
    const moves: HauntMove[] = ['wander', 'narrate', 'irrelevant_question'];
    lines.forEach((text, i) => {
      const r = handleHaunt(state, ev.modelTurn(hauntTurn({ text, move: moves[i] as HauntMove })), hauntCtx);
      for (const e of r.effects) {
        if (e.tag === 'speak' && e.say.kind === 'generated') {
          expect(e.say.text).not.toMatch(/\d{3}/);
        }
      }
      state = r.state;
    });
  });
});

describe('hauntElapsedMs (US-12.17)', () => {
  it('is the difference between end and start', () => {
    expect(hauntElapsedMs(1_000, 4_000)).toBe(3_000);
    expect(hauntElapsedMs(0, 0)).toBe(0);
  });

  it('is 0 when the end is before the start', () => {
    expect(hauntElapsedMs(5_000, 1_000)).toBe(0);
  });

  it('is capped at the Haunt cap by default', () => {
    expect(hauntElapsedMs(0, CAP)).toBe(CAP);
    expect(hauntElapsedMs(0, CAP + 1)).toBe(CAP);
    expect(hauntElapsedMs(0, 10 * CAP)).toBe(CAP);
  });

  it('takes an explicit cap', () => {
    expect(hauntElapsedMs(0, 5_000, 2_000)).toBe(2_000);
    expect(hauntElapsedMs(0, 1_000, 2_000)).toBe(1_000);
  });

  it('stays in [0, cap] and is monotonic in the end time', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        fc.integer({ min: 0, max: 10_000_000 }),
        (start, a, b) => {
          const lo = Math.min(a, b);
          const hi = Math.max(a, b);
          const x = hauntElapsedMs(start, lo);
          const y = hauntElapsedMs(start, hi);
          expect(x).toBeGreaterThanOrEqual(0);
          expect(y).toBeLessThanOrEqual(CAP);
          expect(x).toBeLessThanOrEqual(y);
        },
      ),
      { numRuns: RUNS },
    );
  });
});
