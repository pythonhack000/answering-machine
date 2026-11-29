import { describe, expect, it } from 'vitest';
import type { CallEvent } from '../../src/core/machine/events';
import {
  enterNumberPhase,
  handleAskNumber,
  handleKeypad,
  handleReadback,
  handleTypedDigits,
} from '../../src/core/machine/number';
import type { CallState } from '../../src/core/machine/state';
import type { E164 } from '../../src/core/types';
import {
  OTHER_TEST_NUMBER,
  TEST_NUMBER,
  defaultCtx,
  ev,
  keysOf,
  stateAt,
} from './helpers/machine-fixtures';

// Assumed shapes, to be matched by T72 (same style as handleClosing in closing.ts):
//   enterNumberPhase(data, ctx)           -> { state, effects }   (design 5.4)
//   handleAskNumber(state, ev, ctx)       -> { state, effects }   (owns `ask_number`)
//   handleReadback(state, ev, ctx)        -> { state, effects }   (owns `readback`)
//   handleKeypad(state, ev, ctx)          -> { state, effects }   (owns `keypad`)
//   handleTypedDigits(state, ev, ctx)     -> { state, effects }   (`digits_typed` in any state, design 5.5)
// Every handler takes any CallState and returns it unchanged when the tag is not its own.
// Numbers are invented, in the +992 90 000 0000 style. TEST_NUMBER is +992900000000 and
// OTHER_TEST_NUMBER is +992900000001.

const ctx = defaultCtx();

const TYPED = '900000000'; // national format, normalises to TEST_NUMBER
const HEARD_OTHER = '+992 90 000 0001'; // normalises to OTHER_TEST_NUMBER
const HEARD_OTHER_SPOKEN = 'plus nine nine two nine zero zero zero zero zero zero zero one';

function candidateOf(state: CallState): E164 {
  if (state.tag !== 'readback') {
    throw new Error(`expected readback, got ${state.tag}`);
  }
  return state.candidate;
}

function savedValues(effects: ReturnType<typeof enterNumberPhase>['effects']): unknown[] {
  return effects.flatMap((e) => (e.tag === 'save_number' ? [e.value] : []));
}

describe('enterNumberPhase (design 5.4)', () => {
  it('goes to closing when a number is already confirmed', () => {
    const data = stateAt('asking', { callerTurns: 2, confirmedNumber: TEST_NUMBER }).data;
    const r = enterNumberPhase(data, ctx);
    expect(r.state.tag).toBe('closing');
    expect(keysOf(r.effects)).toEqual(['speak:closing', 'classify']);
  });

  it('goes to closing when the caller refused a number', () => {
    const data = stateAt('asking', { callerTurns: 2, numberRefused: true }).data;
    const r = enterNumberPhase(data, ctx);
    expect(r.state.tag).toBe('closing');
    expect(keysOf(r.effects)).toEqual(['speak:closing', 'classify']);
  });

  it('goes to readback with the typed number as candidate', () => {
    const data = stateAt('asking', { callerTurns: 2, typedNumber: TEST_NUMBER }).data;
    const r = enterNumberPhase(data, ctx);
    expect(r.state.tag).toBe('readback');
    expect(candidateOf(r.state)).toBe(TEST_NUMBER);
    expect(r.effects).toEqual([{ tag: 'readback', number: TEST_NUMBER, lang: 'en' }]);
  });

  it('asks for the number when none is known: speak ask_number, listen, show_keypad', () => {
    const data = stateAt('asking', { callerTurns: 2 }).data;
    const r = enterNumberPhase(data, ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(['speak:ask_number', 'listen', 'show_keypad']);
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'ask_number', lang: 'en' },
      counted: false,
    });
  });

  it('asks in the call language', () => {
    const base = stateAt('asking', { callerTurns: 2 }).data;
    const r = enterNumberPhase({ ...base, lang: 'ru' }, ctx);
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'ask_number', lang: 'ru' },
      counted: false,
    });
  });

  it('does not count the number question as a follow-up question', () => {
    const data = stateAt('asking', { callerTurns: 2, questionsAsked: 4 }).data;
    const r = enterNumberPhase(data, ctx);
    expect(r.state.data.questionsAsked).toBe(4);
    for (const e of r.effects) {
      if (e.tag === 'speak') {
        expect(e.counted).toBe(false);
      }
    }
  });

  it('prefers closing over readback when both a typed number and a refusal exist', () => {
    const data = stateAt('asking', { callerTurns: 2, typedNumber: TEST_NUMBER, numberRefused: true }).data;
    expect(enterNumberPhase(data, ctx).state.tag).toBe('closing');
  });
});

describe('ask_number: a voice number (US-09.3)', () => {
  it('a valid spoken number goes to readback and emits readback', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.callerTurn(HEARD_OTHER_SPOKEN), ctx);
    expect(r.state.tag).toBe('readback');
    expect(candidateOf(r.state)).toBe(OTHER_TEST_NUMBER);
    expect(r.effects).toEqual([{ tag: 'readback', number: OTHER_TEST_NUMBER, lang: 'en' }]);
  });

  it('records the heard number and counts the caller turn', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.callerTurn(HEARD_OTHER), ctx);
    expect(r.state.data.heardNumber).toBe(OTHER_TEST_NUMBER);
    expect(r.state.data.callerTurns).toBe(3);
  });

  it('does not save the number before the caller confirms it', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.callerTurn(HEARD_OTHER), ctx);
    expect(keysOf(r.effects)).not.toContain('save_number');
    expect(r.state.data.confirmedNumber).toBeNull();
  });

  it('speech_done in ask_number listens', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.speechDone(), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(keysOf(r.effects)).toEqual(['listen']);
  });
});

describe('ask_number: failed parse (US-09.4)', () => {
  it('first failure speaks readback_retry, listens and shows the keypad', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.callerTurn('it is on my other phone'), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(r.state.data.numberParseFailures).toBe(1);
    expect(keysOf(r.effects)).toEqual(['speak:readback_retry', 'listen', 'show_keypad']);
  });

  it('a silence counts as a failed parse', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.silence(), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(r.state.data.numberParseFailures).toBe(1);
    expect(keysOf(r.effects)).toEqual(['speak:readback_retry', 'listen', 'show_keypad']);
  });

  it('second failure goes to keypad and shows it', () => {
    const start = stateAt('ask_number', { callerTurns: 3, numberParseFailures: 1 });
    const r = handleAskNumber(start, ev.callerTurn('um, hold on'), ctx);
    expect(r.state.tag).toBe('keypad');
    expect(r.state.data.numberParseFailures).toBe(2);
    expect(keysOf(r.effects)).toEqual(['speak:readback_retry', 'show_keypad']);
  });

  it('a second silence also goes to keypad', () => {
    const start = stateAt('ask_number', { callerTurns: 3, numberParseFailures: 1 });
    const r = handleAskNumber(start, ev.silence(), ctx);
    expect(r.state.tag).toBe('keypad');
  });

  it('too short a number is a failure, never a guess', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.callerTurn('plus nine nine two nine zero'), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(r.state.data.heardNumber).toBeNull();
    expect(keysOf(r.effects)).not.toContain('readback');
  });
});

describe('ask_number: refusal (US-09.12)', () => {
  it('a refusal phrase saves refused, flags number_refused and closes', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.callerTurn('I do not want to leave a number'), ctx);
    expect(r.state.tag).toBe('closing');
    expect(r.state.data.numberRefused).toBe(true);
    expect(r.state.data.flags).toContain('number_refused');
    expect(keysOf(r.effects)).toEqual([
      'save_number',
      'flag_track:number_refused',
      'speak:closing',
      'classify',
    ]);
    expect(savedValues(r.effects)).toEqual(['refused']);
  });

  it('matches a Russian refusal phrase in a Russian call', () => {
    const base = stateAt('ask_number', { callerTurns: 2 }).data;
    const start: CallState = { tag: 'ask_number', data: { ...base, lang: 'ru' } };
    const r = handleAskNumber(start, ev.callerTurn('Не хочу оставлять номер.'), ctx);
    expect(r.state.tag).toBe('closing');
    expect(savedValues(r.effects)).toEqual(['refused']);
  });

  it('refused_number from the button does the same', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleAskNumber(start, ev.refusedNumber(), ctx);
    expect(r.state.tag).toBe('closing');
    expect(r.state.data.numberRefused).toBe(true);
    expect(keysOf(r.effects)).toEqual([
      'save_number',
      'flag_track:number_refused',
      'speak:closing',
      'classify',
    ]);
    expect(savedValues(r.effects)).toEqual(['refused']);
  });
});

describe('readback: confirm and reject (US-09.5 to 09.7)', () => {
  it('confirm_yes saves the candidate and closes', () => {
    const start = stateAt('readback', { callerTurns: 3 }, { candidate: TEST_NUMBER });
    const r = handleReadback(start, ev.confirmYes(), ctx);
    expect(r.state.tag).toBe('closing');
    expect(r.state.data.confirmedNumber).toBe(TEST_NUMBER);
    expect(keysOf(r.effects)).toEqual(['save_number', 'speak:closing', 'classify']);
    expect(savedValues(r.effects)).toEqual([TEST_NUMBER]);
  });

  it('a spoken yes confirms, in English and in Russian', () => {
    const start = stateAt('readback', { callerTurns: 3 }, { candidate: TEST_NUMBER });
    const en = handleReadback(start, ev.callerTurn('Yes, that is right.'), ctx);
    expect(en.state.tag).toBe('closing');
    expect(savedValues(en.effects)).toEqual([TEST_NUMBER]);

    const base = stateAt('readback', { callerTurns: 3 }).data;
    const ruStart: CallState = {
      tag: 'readback',
      data: { ...base, lang: 'ru' },
      candidate: TEST_NUMBER,
    };
    const ru = handleReadback(ruStart, ev.callerTurn('Да.'), ctx);
    expect(ru.state.tag).toBe('closing');
    expect(savedValues(ru.effects)).toEqual([TEST_NUMBER]);
  });

  it('first confirm_no goes back to ask_number with one retry used', () => {
    const start = stateAt(
      'readback',
      { callerTurns: 3, heardNumber: OTHER_TEST_NUMBER },
      { candidate: OTHER_TEST_NUMBER },
    );
    const r = handleReadback(start, ev.confirmNo(), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(r.state.data.readbackRetries).toBe(1);
    expect(r.state.data.heardNumber).toBeNull();
    expect(r.state.data.typedNumber).toBeNull();
    expect(keysOf(r.effects)).toEqual(['speak:readback_retry', 'listen', 'show_keypad']);
  });

  it('first confirm_no also drops a typed number, so it is not read back again', () => {
    const start = stateAt(
      'readback',
      { callerTurns: 3, typedNumber: TEST_NUMBER },
      { candidate: TEST_NUMBER },
    );
    const r = handleReadback(start, ev.confirmNo(), ctx);
    expect(r.state.data.typedNumber).toBeNull();
  });

  it('second confirm_no goes to keypad and shows it', () => {
    const start = stateAt(
      'readback',
      { callerTurns: 4, readbackRetries: 1, heardNumber: OTHER_TEST_NUMBER },
      { candidate: OTHER_TEST_NUMBER },
    );
    const r = handleReadback(start, ev.confirmNo(), ctx);
    expect(r.state.tag).toBe('keypad');
    expect(r.state.data.readbackRetries).toBe(1);
    expect(r.state.data.heardNumber).toBeNull();
    expect(r.state.data.typedNumber).toBeNull();
    expect(keysOf(r.effects)).toEqual(['show_keypad']);
  });

  it('a spoken no is handled like confirm_no', () => {
    const start = stateAt('readback', { callerTurns: 3 }, { candidate: TEST_NUMBER });
    const r = handleReadback(start, ev.callerTurn('No, that is wrong'), ctx);
    expect(r.state.tag).toBe('ask_number');
    expect(r.state.data.readbackRetries).toBe(1);
    expect(keysOf(r.effects)).toEqual(['speak:readback_retry', 'listen', 'show_keypad']);
  });

  it('an unclear spoken answer is not a yes (D12)', () => {
    const start = stateAt('readback', { callerTurns: 3 }, { candidate: TEST_NUMBER });
    const r = handleReadback(start, ev.callerTurn('hmm, maybe, I am not sure'), ctx);
    expect(r.state.tag).not.toBe('closing');
    expect(r.state.data.confirmedNumber).toBeNull();
    expect(keysOf(r.effects)).not.toContain('save_number');
    expect(r.state.tag).toBe('ask_number');
    expect(r.state.data.readbackRetries).toBe(1);
  });

  it('an answer with both yes and no is not a yes', () => {
    const start = stateAt('readback', { callerTurns: 3 }, { candidate: TEST_NUMBER });
    const r = handleReadback(start, ev.callerTurn('yes no yes'), ctx);
    expect(r.state.data.confirmedNumber).toBeNull();
    expect(keysOf(r.effects)).not.toContain('save_number');
  });

  it('an unclear answer on the second try goes to keypad, never to closing', () => {
    const start = stateAt('readback', { callerTurns: 4, readbackRetries: 1 }, { candidate: TEST_NUMBER });
    const r = handleReadback(start, ev.callerTurn('what?'), ctx);
    expect(r.state.tag).toBe('keypad');
    expect(keysOf(r.effects)).not.toContain('save_number');
  });

  it('speech_done in readback listens', () => {
    const start = stateAt('readback', { callerTurns: 3 }, { candidate: TEST_NUMBER });
    const r = handleReadback(start, ev.speechDone(), ctx);
    expect(r.state.tag).toBe('readback');
    expect(candidateOf(r.state)).toBe(TEST_NUMBER);
    expect(keysOf(r.effects)).toEqual(['listen']);
  });

  it('the read-back retry count never passes 1 over a long run of rejections', () => {
    let state: CallState = stateAt('readback', { callerTurns: 3 }, { candidate: TEST_NUMBER });
    const events: CallEvent[] = [ev.confirmNo(), ev.confirmNo(), ev.confirmNo(), ev.confirmNo()];
    for (const event of events) {
      state = handleReadback(state, event, ctx).state;
      if (state.tag === 'ask_number') {
        state = { tag: 'readback', data: state.data, candidate: OTHER_TEST_NUMBER };
      }
      expect(state.data.readbackRetries).toBeLessThanOrEqual(1);
    }
  });
});

describe('the whole read-back loop', () => {
  it('voice number, no, voice number, no, then keypad', () => {
    let state: CallState = stateAt('ask_number', { callerTurns: 2 });
    state = handleAskNumber(state, ev.callerTurn(HEARD_OTHER), ctx).state;
    expect(state.tag).toBe('readback');
    state = handleReadback(state, ev.confirmNo(), ctx).state;
    expect(state.tag).toBe('ask_number');
    state = handleAskNumber(state, ev.callerTurn(HEARD_OTHER), ctx).state;
    expect(state.tag).toBe('readback');
    const last = handleReadback(state, ev.confirmNo(), ctx);
    expect(last.state.tag).toBe('keypad');
    expect(keysOf(last.effects)).toEqual(['show_keypad']);
  });

  it('voice number then yes saves exactly one number', () => {
    const all: string[] = [];
    let state: CallState = stateAt('ask_number', { callerTurns: 2 });
    const a = handleAskNumber(state, ev.callerTurn(HEARD_OTHER), ctx);
    all.push(...keysOf(a.effects));
    state = a.state;
    const b = handleReadback(state, ev.confirmYes(), ctx);
    all.push(...keysOf(b.effects));
    expect(all.filter((k) => k === 'save_number')).toHaveLength(1);
    expect(savedValues(b.effects)).toEqual([OTHER_TEST_NUMBER]);
  });
});

describe('typed digits replace a heard number (US-09.9)', () => {
  it('in readback, valid typed digits replace the heard candidate and read back again', () => {
    const start = stateAt(
      'readback',
      { callerTurns: 3, heardNumber: OTHER_TEST_NUMBER },
      { candidate: OTHER_TEST_NUMBER },
    );
    const r = handleTypedDigits(start, ev.digitsTyped(TYPED), ctx);
    expect(r.state.tag).toBe('readback');
    expect(candidateOf(r.state)).toBe(TEST_NUMBER);
    expect(r.state.data.typedNumber).toBe(TEST_NUMBER);
    expect(r.effects).toEqual([{ tag: 'readback', number: TEST_NUMBER, lang: 'en' }]);
  });

  it('then confirm_yes saves the typed number, not the heard one', () => {
    const start = stateAt(
      'readback',
      { callerTurns: 3, heardNumber: OTHER_TEST_NUMBER },
      { candidate: OTHER_TEST_NUMBER },
    );
    const typed = handleTypedDigits(start, ev.digitsTyped(TYPED), ctx);
    const done = handleReadback(typed.state, ev.confirmYes(), ctx);
    expect(savedValues(done.effects)).toEqual([TEST_NUMBER]);
    expect(done.state.data.confirmedNumber).toBe(TEST_NUMBER);
  });

  it('in ask_number, valid typed digits go to readback', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleTypedDigits(start, ev.digitsTyped(TYPED), ctx);
    expect(r.state.tag).toBe('readback');
    expect(candidateOf(r.state)).toBe(TEST_NUMBER);
    expect(r.state.data.typedNumber).toBe(TEST_NUMBER);
    expect(keysOf(r.effects)).toEqual(['readback']);
  });

  it('typed digits with a plus and spaces normalise too', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleTypedDigits(start, ev.digitsTyped('+992 90 000 0000'), ctx);
    expect(candidateOf(r.state)).toBe(TEST_NUMBER);
  });

  it('in keypad, valid typed digits go to readback', () => {
    const start = stateAt('keypad', { callerTurns: 3, numberParseFailures: 2 });
    const viaKeypad = handleKeypad(start, ev.digitsTyped(TYPED), ctx);
    const viaTyped = handleTypedDigits(start, ev.digitsTyped(TYPED), ctx);
    for (const r of [viaKeypad, viaTyped]) {
      expect(r.state.tag).toBe('readback');
      expect(candidateOf(r.state)).toBe(TEST_NUMBER);
      expect(r.state.data.typedNumber).toBe(TEST_NUMBER);
      expect(keysOf(r.effects)).toEqual(['readback']);
    }
  });
});

describe('invalid typed digits (US-09.10)', () => {
  const invalid = ['123', '', '+0123456', '99290000'];

  for (const digits of invalid) {
    it(`"${digits}" in keypad stays in keypad, shows it and saves nothing`, () => {
      const start = stateAt('keypad', { callerTurns: 3, numberParseFailures: 2 });
      for (const r of [
        handleKeypad(start, ev.digitsTyped(digits), ctx),
        handleTypedDigits(start, ev.digitsTyped(digits), ctx),
      ]) {
        expect(r.state.tag).toBe('keypad');
        expect(r.state.data.typedNumber).toBeNull();
        expect(keysOf(r.effects)).toEqual(['show_keypad']);
      }
    });
  }

  it('in ask_number, invalid digits go to keypad and save nothing', () => {
    const start = stateAt('ask_number', { callerTurns: 2 });
    const r = handleTypedDigits(start, ev.digitsTyped('123'), ctx);
    expect(r.state.tag).toBe('keypad');
    expect(r.state.data.typedNumber).toBeNull();
    expect(keysOf(r.effects)).toEqual(['show_keypad']);
  });

  it('in readback, invalid digits go to keypad and do not confirm anything', () => {
    const start = stateAt('readback', { callerTurns: 3 }, { candidate: TEST_NUMBER });
    const r = handleTypedDigits(start, ev.digitsTyped('12'), ctx);
    expect(r.state.tag).toBe('keypad');
    expect(r.state.data.confirmedNumber).toBeNull();
    expect(keysOf(r.effects)).not.toContain('save_number');
  });
});

describe('keypad: transcripts (US-09.11)', () => {
  it('a spoken number never overrides a typed number', () => {
    const start = stateAt('keypad', { callerTurns: 3, numberParseFailures: 2, typedNumber: TEST_NUMBER });
    for (const said of [HEARD_OTHER, HEARD_OTHER_SPOKEN]) {
      const r = handleKeypad(start, ev.callerTurn(said), ctx);
      expect(r.state.tag).toBe('keypad');
      expect(r.state.data.typedNumber).toBe(TEST_NUMBER);
      expect(r.state.data.heardNumber).toBeNull();
      expect(keysOf(r.effects)).toEqual([]);
    }
  });

  it('a spoken number in keypad is not read back by voice', () => {
    const start = stateAt('keypad', { callerTurns: 3, numberParseFailures: 2 });
    const r = handleKeypad(start, ev.callerTurn(HEARD_OTHER), ctx);
    expect(r.state.tag).toBe('keypad');
    expect(r.state.data.heardNumber).toBeNull();
    expect(keysOf(r.effects)).toEqual([]);
  });

  it('counts the caller turn and nothing else', () => {
    const start = stateAt('keypad', { callerTurns: 3, numberParseFailures: 2 });
    const r = handleKeypad(start, ev.callerTurn('I am typing it now'), ctx);
    expect(r.state.data.callerTurns).toBe(4);
    expect(r.effects).toEqual([]);
  });

  it('a refusal phrase in keypad saves refused and closes', () => {
    const start = stateAt('keypad', { callerTurns: 3, numberParseFailures: 2 });
    const r = handleKeypad(start, ev.callerTurn('no number'), ctx);
    expect(r.state.tag).toBe('closing');
    expect(r.state.data.numberRefused).toBe(true);
    expect(keysOf(r.effects)).toEqual([
      'save_number',
      'flag_track:number_refused',
      'speak:closing',
      'classify',
    ]);
    expect(savedValues(r.effects)).toEqual(['refused']);
  });
});

describe('refused_number (US-09.12)', () => {
  it('in keypad saves refused, flags number_refused and closes', () => {
    const start = stateAt('keypad', { callerTurns: 3, numberParseFailures: 2 });
    const r = handleKeypad(start, ev.refusedNumber(), ctx);
    expect(r.state.tag).toBe('closing');
    expect(r.state.data.numberRefused).toBe(true);
    expect(r.state.data.flags).toContain('number_refused');
    expect(keysOf(r.effects)).toEqual([
      'save_number',
      'flag_track:number_refused',
      'speak:closing',
      'classify',
    ]);
    expect(savedValues(r.effects)).toEqual(['refused']);
  });

  it('does not emit classify again when it was already emitted', () => {
    const start = stateAt('ask_number', { callerTurns: 2, classifyEmitted: true });
    const r = handleAskNumber(start, ev.refusedNumber(), ctx);
    expect(keysOf(r.effects)).not.toContain('classify');
  });
});

describe('digits_typed before the number phase (design 5.5)', () => {
  const early = ['idle', 'greeting', 'listening', 'thinking', 'asking'] as const;

  for (const tag of early) {
    it(`${tag}: valid digits are stored with no state change and no effects`, () => {
      const start = stateAt(tag, { callerTurns: 1 });
      const r = handleTypedDigits(start, ev.digitsTyped(TYPED), ctx);
      expect(r.state.tag).toBe(tag);
      expect(r.state.data.typedNumber).toBe(TEST_NUMBER);
      expect(r.effects).toEqual([]);
    });

    it(`${tag}: invalid digits are ignored`, () => {
      const start = stateAt(tag, { callerTurns: 1 });
      const r = handleTypedDigits(start, ev.digitsTyped('12'), ctx);
      expect(r.state).toEqual(start);
      expect(r.effects).toEqual([]);
    });
  }

  it('a stored early number is read back as soon as the number phase starts', () => {
    const start = stateAt('asking', { callerTurns: 2 });
    const stored = handleTypedDigits(start, ev.digitsTyped(TYPED), ctx);
    const r = enterNumberPhase(stored.state.data, ctx);
    expect(r.state.tag).toBe('readback');
    expect(candidateOf(r.state)).toBe(TEST_NUMBER);
    expect(keysOf(r.effects)).toEqual(['readback']);
  });
});

describe('digits_typed is ignored after the number is settled (design 5.5)', () => {
  const settled = ['closing', 'haunt', 'ended'] as const;
  const inputs = [TYPED, '+992 90 000 0000', '12'];

  for (const tag of settled) {
    for (const digits of inputs) {
      it(`${tag}: "${digits}" changes nothing`, () => {
        const start = stateAt(tag, { callerTurns: 2, classifyEmitted: true });
        const r = handleTypedDigits(start, ev.digitsTyped(digits), ctx);
        expect(r.state).toEqual(start);
        expect(r.effects).toEqual([]);
      });
    }
  }
});

describe('handlers leave other states alone', () => {
  const others = ['idle', 'greeting', 'listening', 'thinking', 'asking', 'closing', 'ended'] as const;

  for (const tag of others) {
    it(`${tag}: caller_turn through the number handlers changes nothing`, () => {
      const start = stateAt(tag, { callerTurns: 1 });
      const event = ev.callerTurn(HEARD_OTHER);
      for (const handler of [handleAskNumber, handleReadback, handleKeypad]) {
        const r = handler(start, event, ctx);
        expect(r.state).toEqual(start);
        expect(r.effects).toEqual([]);
      }
    });
  }
});

describe('data stays plain', () => {
  it('states and effects from the number flow survive JSON unchanged', () => {
    const steps = [
      enterNumberPhase(stateAt('asking', { callerTurns: 2 }).data, ctx),
      handleAskNumber(stateAt('ask_number', { callerTurns: 2 }), ev.callerTurn(HEARD_OTHER), ctx),
      handleReadback(stateAt('readback', { callerTurns: 3 }), ev.confirmYes(), ctx),
      handleKeypad(stateAt('keypad', { callerTurns: 3 }), ev.refusedNumber(), ctx),
      handleTypedDigits(stateAt('ask_number', { callerTurns: 2 }), ev.digitsTyped(TYPED), ctx),
    ];
    for (const r of steps) {
      expect(JSON.parse(JSON.stringify(r))).toEqual(r);
    }
  });
});
