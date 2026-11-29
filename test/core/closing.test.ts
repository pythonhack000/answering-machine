import { describe, expect, it } from 'vitest';
import { closingEntry, handleClosing } from '../../src/core/machine/closing';
import type { CallEvent } from '../../src/core/machine/events';
import type { CallState, EndReason } from '../../src/core/machine/state';
import { initialState } from '../../src/core/machine/state';
import { defaultCtx, ev, keysOf, stateAt } from './helpers/machine-fixtures';

// Assumed shapes, to be matched by T70:
//   closingEntry(data, ctx)        -> { state, effects }   (the entry into `closing`)
//   handleClosing(state, ev, ctx)  -> { state, effects }   (owns `closing` and `ended`)
// Hangup is tested through handleClosing, because `endCall` is the shared helper behind
// it and the global hangup guard of `step` (T77 covers the other states).

const ctx = defaultCtx();

function endedReason(state: CallState): EndReason {
  if (state.tag !== 'ended') {
    throw new Error(`expected ended, got ${state.tag}`);
  }
  return state.reason;
}

function countOf(keys: readonly string[], key: string): number {
  return keys.filter((k) => k === key).length;
}

describe('closing entry (US-10.1)', () => {
  it('emits speak closing, then classify, once', () => {
    const data = stateAt('asking', { callerTurns: 3, questionsAsked: 2 }).data;
    const r = closingEntry(data, ctx);
    expect(r.state.tag).toBe('closing');
    expect(keysOf(r.effects)).toEqual(['speak:closing', 'classify']);
  });

  it('speaks the closing line as an uncounted template in the call language', () => {
    const base = stateAt('asking', { callerTurns: 1 }).data;
    const r = closingEntry({ ...base, lang: 'ru' }, ctx);
    const first = r.effects[0];
    expect(first).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'closing', lang: 'ru' },
      counted: false,
    });
  });

  it('sets classifyEmitted on the new state', () => {
    const data = stateAt('asking', { callerTurns: 1 }).data;
    const r = closingEntry(data, ctx);
    expect(r.state.data.classifyEmitted).toBe(true);
  });

  it('does not emit classify again when it was already emitted', () => {
    const data = stateAt('asking', { callerTurns: 1, classifyEmitted: true }).data;
    const r = closingEntry(data, ctx);
    expect(keysOf(r.effects)).toEqual(['speak:closing']);
    expect(r.state.data.classifyEmitted).toBe(true);
  });

  it('keeps the number and flags it was given', () => {
    const data = stateAt('asking', { callerTurns: 2, numberRefused: true, flags: ['number_refused'] }).data;
    const r = closingEntry(data, ctx);
    expect(r.state.data.numberRefused).toBe(true);
    expect(r.state.data.flags).toEqual(['number_refused']);
  });
});

describe('speech_done in closing (US-10.1)', () => {
  it('emits finish(completed) and moves to ended', () => {
    const start = stateAt('closing', { callerTurns: 2, classifyEmitted: true });
    const r = handleClosing(start, ev.speechDone(), ctx);
    expect(keysOf(r.effects)).toEqual(['finish:completed']);
    expect(r.state.tag).toBe('ended');
    expect(endedReason(r.state)).toBe('completed');
  });

  it('reports no Haunt time and not urgent for a plain call', () => {
    const start = stateAt('closing', { callerTurns: 2, classifyEmitted: true });
    const r = handleClosing(start, ev.speechDone(), ctx);
    expect(r.effects).toEqual([{ tag: 'finish', reason: 'completed', urgent: false, hauntMs: null }]);
  });

  it('does not classify again', () => {
    const start = stateAt('closing', { callerTurns: 2, classifyEmitted: true });
    const r = handleClosing(start, ev.speechDone(), ctx);
    expect(keysOf(r.effects)).not.toContain('classify');
  });

  it('the full path entry then speech_done classifies exactly once', () => {
    const data = stateAt('asking', { callerTurns: 2 }).data;
    const entry = closingEntry(data, ctx);
    const done = handleClosing(entry.state, ev.speechDone(), ctx);
    const keys = [...keysOf(entry.effects), ...keysOf(done.effects)];
    expect(countOf(keys, 'classify')).toBe(1);
    expect(keys).toEqual(['speak:closing', 'classify', 'finish:completed']);
  });
});

describe('finish.urgent (D13)', () => {
  it('is true when the track is flagged urgent and it is not quiet hours', () => {
    const start = stateAt('closing', { callerTurns: 1, classifyEmitted: true, flags: ['urgent'], quietHours: false });
    const r = handleClosing(start, ev.speechDone(), defaultCtx({ quietHours: false }));
    expect(r.effects).toEqual([{ tag: 'finish', reason: 'completed', urgent: true, hauntMs: null }]);
  });

  it('is false in quiet hours even when flagged urgent', () => {
    const start = stateAt('closing', { callerTurns: 1, classifyEmitted: true, flags: ['urgent'], quietHours: true });
    const r = handleClosing(start, ev.speechDone(), defaultCtx({ quietHours: true }));
    expect(r.effects).toEqual([{ tag: 'finish', reason: 'completed', urgent: false, hauntMs: null }]);
  });

  it('is false when the track is not flagged urgent', () => {
    const start = stateAt('closing', { callerTurns: 1, classifyEmitted: true, flags: ['number_refused'] });
    const r = handleClosing(start, ev.speechDone(), ctx);
    expect(r.effects).toEqual([{ tag: 'finish', reason: 'completed', urgent: false, hauntMs: null }]);
  });
});

describe('hangup (US-10.2, US-10.3)', () => {
  it('after a caller turn emits classify once, then finish(hangup), with no speak', () => {
    const start = stateAt('closing', { callerTurns: 2, classifyEmitted: false });
    const r = handleClosing(start, ev.hangup(), ctx);
    expect(keysOf(r.effects)).toEqual(['classify', 'finish:hangup']);
    expect(r.state.tag).toBe('ended');
    expect(endedReason(r.state)).toBe('hangup');
    expect(r.state.data.classifyEmitted).toBe(true);
  });

  it('emits no speak effect at all', () => {
    const start = stateAt('closing', { callerTurns: 2, classifyEmitted: false });
    const r = handleClosing(start, ev.hangup(), ctx);
    expect(r.effects.some((e) => e.tag === 'speak')).toBe(false);
  });

  it('with no caller turn gives finish(no_message) and no classify', () => {
    const start = stateAt('closing', { callerTurns: 0, classifyEmitted: false });
    const r = handleClosing(start, ev.hangup(), ctx);
    expect(keysOf(r.effects)).toEqual(['finish:no_message']);
    expect(r.state.tag).toBe('ended');
    expect(endedReason(r.state)).toBe('no_message');
    expect(r.state.data.classifyEmitted).toBe(false);
  });

  it('does not repeat classify when closing already emitted it', () => {
    const entry = closingEntry(stateAt('asking', { callerTurns: 2 }).data, ctx);
    const r = handleClosing(entry.state, ev.hangup(), ctx);
    expect(keysOf(r.effects)).toEqual(['finish:hangup']);
    const all = [...keysOf(entry.effects), ...keysOf(r.effects)];
    expect(countOf(all, 'classify')).toBe(1);
  });

  it('reports no Haunt time', () => {
    const start = stateAt('closing', { callerTurns: 1, classifyEmitted: false });
    const r = handleClosing(start, ev.hangup(), ctx);
    const last = r.effects[r.effects.length - 1];
    expect(last).toEqual({ tag: 'finish', reason: 'hangup', urgent: false, hauntMs: null });
  });
});

describe('finish is the last effect', () => {
  const cases: ReadonlyArray<readonly [string, CallState, CallEvent]> = [
    ['speech_done', stateAt('closing', { callerTurns: 2, classifyEmitted: true }), ev.speechDone()],
    ['hangup with a caller turn', stateAt('closing', { callerTurns: 2, classifyEmitted: false }), ev.hangup()],
    ['hangup without a caller turn', stateAt('closing', { callerTurns: 0 }), ev.hangup()],
  ];

  for (const [name, state, event] of cases) {
    it(`${name}: exactly one finish, and it comes last`, () => {
      const r = handleClosing(state, event, ctx);
      const finishes = r.effects.filter((e) => e.tag === 'finish');
      expect(finishes).toHaveLength(1);
      expect(r.effects[r.effects.length - 1]?.tag).toBe('finish');
    });
  }
});

describe('classify is never repeated after closing (US-10.4)', () => {
  it('no further step from closing emits classify once classifyEmitted is set', () => {
    const entry = closingEntry(stateAt('asking', { callerTurns: 3 }).data, ctx);
    const events: CallEvent[] = [
      ev.silence(),
      ev.callerTurn('anything else'),
      ev.digitsTyped('900000000'),
      ev.confirmYes(),
      ev.speechDone(),
    ];
    let state = entry.state;
    for (const event of events) {
      const r = handleClosing(state, event, ctx);
      expect(keysOf(r.effects)).not.toContain('classify');
      state = r.state;
    }
  });
});

describe('ended is inert (US-06.4, US-10.6)', () => {
  const events: ReadonlyArray<readonly [string, CallEvent]> = [
    ['start', ev.start()],
    ['speech_done', ev.speechDone()],
    ['caller_turn', ev.callerTurn('hello again')],
    ['silence', ev.silence()],
    ['model_turn', ev.modelNull()],
    ['model_invalid_twice', ev.modelInvalidTwice()],
    ['digits_typed', ev.digitsTyped('+992900000000')],
    ['confirm_yes', ev.confirmYes()],
    ['confirm_no', ev.confirmNo()],
    ['keypad_opened', ev.keypadOpened()],
    ['refused_number', ev.refusedNumber()],
    ['owner_haunt', ev.ownerHaunt()],
    ['owner_stop', ev.ownerStop()],
    ['haunt_tick', ev.hauntTick()],
    ['hangup', ev.hangup()],
    ['rate_limited', ev.rateLimited()],
    ['budget_spent', ev.budgetSpent()],
  ];

  const reasons: readonly EndReason[] = [
    'completed',
    'hangup',
    'no_message',
    'not_taking_calls',
    'rate_limited',
    'budget_spent',
    'owner_stop',
    'haunt_cap',
  ];

  for (const [name, event] of events) {
    it(`ignores ${name}`, () => {
      for (const endReason of reasons) {
        const start = stateAt('ended', { callerTurns: 2, classifyEmitted: true }, { endReason });
        const r = handleClosing(start, event, ctx);
        expect(r.state).toEqual(start);
        expect(r.effects).toEqual([]);
      }
    });
  }

  it('also ignores events from a call that ended with no data change', () => {
    const start = initialState('en', false);
    const ended: CallState = { tag: 'ended', data: start.data, reason: 'no_message' };
    const r = handleClosing(ended, ev.callerTurn('late words'), ctx);
    expect(r.state).toEqual(ended);
    expect(r.effects).toEqual([]);
  });
});
