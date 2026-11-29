import { describe, expect, it } from 'vitest';
import type { StepContext } from '../../src/core/machine/context';
import type { Effect } from '../../src/core/machine/effects';
import type { CallEvent } from '../../src/core/machine/events';
import type { CallData, CallState, EndReason } from '../../src/core/machine/state';
import { step } from '../../src/core/machine/step';
import { DEFAULT_LIMITS } from '../../src/core/limits';
import { defaultCtx, ev, keysOf, stateAt } from './helpers/machine-fixtures';
import type { StateTag } from './helpers/machine-fixtures';

// Global guards G0 to G5 of design 5.2, tested through `step` only. Handler-level
// behaviour is covered by the per-handler tests (closing, number, haunt, screening).

const CAP = DEFAULT_LIMITS.hauntCapMs;

const ALL_TAGS: readonly StateTag[] = [
  'idle',
  'greeting',
  'listening',
  'thinking',
  'asking',
  'ask_number',
  'readback',
  'keypad',
  'closing',
  'haunt',
  'ended',
];

const LIVE_TAGS: readonly StateTag[] = ALL_TAGS.filter((t) => t !== 'ended');
const NON_HAUNT_LIVE_TAGS: readonly StateTag[] = LIVE_TAGS.filter((t) => t !== 'haunt');

const END_REASONS: readonly EndReason[] = [
  'completed',
  'hangup',
  'no_message',
  'not_taking_calls',
  'rate_limited',
  'budget_spent',
  'owner_stop',
  'haunt_cap',
];

const ALL_EVENTS: ReadonlyArray<readonly [string, () => CallEvent]> = [
  ['start', ev.start],
  ['speech_done', ev.speechDone],
  ['caller_turn', () => ev.callerTurn('hello again')],
  ['silence', ev.silence],
  ['model_turn (invalid)', ev.modelNull],
  ['model_invalid_twice', ev.modelInvalidTwice],
  ['digits_typed', () => ev.digitsTyped('+992900000000')],
  ['confirm_yes', ev.confirmYes],
  ['confirm_no', ev.confirmNo],
  ['keypad_opened', ev.keypadOpened],
  ['refused_number', ev.refusedNumber],
  ['owner_haunt', ev.ownerHaunt],
  ['owner_stop', ev.ownerStop],
  ['haunt_tick', ev.hauntTick],
  ['hangup', ev.hangup],
  ['rate_limited', ev.rateLimited],
  ['budget_spent', ev.budgetSpent],
];

function endedReason(state: CallState): EndReason {
  if (state.tag !== 'ended') {
    throw new Error(`expected ended, got ${state.tag}`);
  }
  return state.reason;
}

function hasAskModel(effects: readonly Effect[]): boolean {
  return effects.some((e) => e.tag === 'ask_model');
}

function finishOf(effects: readonly Effect[]): Extract<Effect, { tag: 'finish' }> {
  const last = effects[effects.length - 1];
  if (last === undefined || last.tag !== 'finish') {
    throw new Error('expected finish as the last effect');
  }
  return last;
}

// A state of the given tag with one caller turn already taken. Haunt starts at 0.
function liveState(tag: StateTag, dataOverrides: Partial<CallData> = {}): CallState {
  return stateAt(tag, { callerTurns: 2, questionsAsked: 1, ...dataOverrides });
}

describe('G0: ended is inert (US-06.4)', () => {
  for (const [name, make] of ALL_EVENTS) {
    it(`ignores ${name} for every end reason`, () => {
      for (const endReason of END_REASONS) {
        const start = stateAt('ended', { callerTurns: 2, classifyEmitted: true }, { endReason });
        const r = step(start, make(), defaultCtx({ nowMs: 5 * CAP }));
        expect(r.state).toEqual(start);
        expect(r.effects).toEqual([]);
      }
    });
  }
});

describe('G1: hangup in every state (US-10.2, US-10.3)', () => {
  for (const tag of NON_HAUNT_LIVE_TAGS) {
    it(`${tag}: after a caller turn emits classify then finish(hangup), with no speak`, () => {
      const r = step(liveState(tag), ev.hangup(), defaultCtx());
      expect(keysOf(r.effects)).toEqual(['classify', 'finish:hangup']);
      expect(endedReason(r.state)).toBe('hangup');
      expect(r.state.data.classifyEmitted).toBe(true);
      expect(r.effects.some((e) => e.tag === 'speak')).toBe(false);
    });

    it(`${tag}: with no caller turn emits finish(no_message) and no classify`, () => {
      const r = step(stateAt(tag, { callerTurns: 0 }), ev.hangup(), defaultCtx());
      expect(keysOf(r.effects)).toEqual(['finish:no_message']);
      expect(endedReason(r.state)).toBe('no_message');
      expect(r.state.data.classifyEmitted).toBe(false);
    });

    it(`${tag}: does not repeat classify when it was already emitted`, () => {
      const r = step(liveState(tag, { classifyEmitted: true }), ev.hangup(), defaultCtx());
      expect(keysOf(r.effects)).toEqual(['finish:hangup']);
    });

    it(`${tag}: reports no Haunt time`, () => {
      const r = step(liveState(tag), ev.hangup(), defaultCtx());
      expect(finishOf(r.effects).hauntMs).toBeNull();
    });
  }

  it('haunt: emits classify then finish(hangup) with the elapsed Haunt time and no speak', () => {
    const start = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 1_000 });
    const r = step(start, ev.hangup(), defaultCtx({ nowMs: 121_000 }));
    expect(keysOf(r.effects)).toEqual(['classify', 'finish:hangup']);
    expect(endedReason(r.state)).toBe('hangup');
    expect(finishOf(r.effects).hauntMs).toBe(120_000);
    expect(r.effects.some((e) => e.tag === 'speak')).toBe(false);
  });

  it('haunt: a hangup after the cap is a hangup, not a cap end, and Haunt time stays capped', () => {
    const start = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 0 });
    const r = step(start, ev.hangup(), defaultCtx({ nowMs: CAP + 30_000 }));
    expect(keysOf(r.effects)).toEqual(['classify', 'finish:hangup']);
    expect(endedReason(r.state)).toBe('hangup');
    expect(finishOf(r.effects).hauntMs).toBe(CAP);
  });

  it('finish.urgent is true when flagged urgent and not quiet hours', () => {
    const r = step(liveState('listening', { flags: ['urgent'] }), ev.hangup(), defaultCtx());
    expect(finishOf(r.effects).urgent).toBe(true);
  });

  it('finish.urgent is false in quiet hours', () => {
    const r = step(
      liveState('listening', { flags: ['urgent'], quietHours: true }),
      ev.hangup(),
      defaultCtx({ quietHours: true }),
    );
    expect(finishOf(r.effects).urgent).toBe(false);
  });
});

describe('G2: budget_spent outside Haunt (US-07.6)', () => {
  for (const tag of NON_HAUNT_LIVE_TAGS) {
    it(`${tag}: speaks out_of_tape and finishes, with no classify`, () => {
      const r = step(liveState(tag), ev.budgetSpent(), defaultCtx());
      expect(keysOf(r.effects)).toEqual(['speak:out_of_tape', 'finish:budget_spent']);
      expect(endedReason(r.state)).toBe('budget_spent');
      expect(hasAskModel(r.effects)).toBe(false);
    });
  }

  it('speaks the out_of_tape template in the call language, uncounted', () => {
    const base = liveState('thinking').data;
    const r = step(stateAt('thinking', { ...base, lang: 'ru' }), ev.budgetSpent(), defaultCtx());
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'out_of_tape', lang: 'ru' },
      counted: false,
    });
  });

  it('finish is the last effect and appears once', () => {
    const r = step(liveState('asking'), ev.budgetSpent(), defaultCtx());
    expect(r.effects.filter((e) => e.tag === 'finish')).toHaveLength(1);
    expect(r.effects[r.effects.length - 1]?.tag).toBe('finish');
  });

  it('does not start a call that has not begun: idle ends the same way', () => {
    const r = step(stateAt('idle'), ev.budgetSpent(), defaultCtx());
    expect(keysOf(r.effects)).toEqual(['speak:out_of_tape', 'finish:budget_spent']);
  });
});

describe('G3: rate_limited outside Haunt (US-07.6)', () => {
  for (const tag of NON_HAUNT_LIVE_TAGS) {
    it(`${tag}: ends silently with finish(rate_limited) only`, () => {
      const r = step(liveState(tag), ev.rateLimited(), defaultCtx());
      expect(keysOf(r.effects)).toEqual(['finish:rate_limited']);
      expect(endedReason(r.state)).toBe('rate_limited');
      expect(r.effects.some((e) => e.tag === 'speak')).toBe(false);
    });
  }
});

describe('no ask_model after budget_spent or rate_limited (US-07.6)', () => {
  const later: ReadonlyArray<readonly [string, () => CallEvent]> = ALL_EVENTS;

  for (const [guardName, trigger] of [
    ['budget_spent', ev.budgetSpent],
    ['rate_limited', ev.rateLimited],
  ] as const) {
    for (const tag of NON_HAUNT_LIVE_TAGS) {
      it(`${guardName} in ${tag}, then any event: no ask_model`, () => {
        const first = step(liveState(tag), trigger(), defaultCtx());
        expect(hasAskModel(first.effects)).toBe(false);
        for (const [, make] of later) {
          const next = step(first.state, make(), defaultCtx({ nowMs: 1_000 }));
          expect(hasAskModel(next.effects)).toBe(false);
          expect(next.effects).toEqual([]);
        }
      });
    }
  }

  const modelFacing: ReadonlyArray<readonly [string, () => CallEvent]> = [
    ['caller_turn', () => ev.callerTurn('please call me back')],
    ['silence', ev.silence],
    ['model_turn (invalid)', ev.modelNull],
    ['owner_haunt', ev.ownerHaunt],
    ['haunt_tick', ev.hauntTick],
  ];

  for (const guardName of ['budget_spent', 'rate_limited'] as const) {
    it(`${guardName} inside Haunt: a stall template, then no ask_model for any later event`, () => {
      const trigger = guardName === 'budget_spent' ? ev.budgetSpent() : ev.rateLimited();
      const first = step(
        stateAt('haunt', { callerTurns: 2, questionsAsked: 1 }, { startedAtMs: 0 }),
        trigger,
        defaultCtx({ nowMs: 10_000 }),
      );
      expect(first.state.tag).toBe('haunt');
      expect(first.state.data.aiOff).toBe(true);
      expect(first.effects).toHaveLength(1);
      expect(first.effects[0]?.tag).toBe('speak');
      expect(first.effects[0]).toMatchObject({ say: { kind: 'stall' } });
      expect(hasAskModel(first.effects)).toBe(false);

      let state = first.state;
      let nowMs = 10_000;
      for (const [, make] of modelFacing) {
        nowMs += 1_000;
        const next = step(state, make(), defaultCtx({ nowMs }));
        expect(hasAskModel(next.effects)).toBe(false);
        state = next.state;
      }
    });
  }
});

describe('G4: the Haunt cap runs on any event (US-12.7)', () => {
  const capEvents: ReadonlyArray<readonly [string, () => CallEvent]> = ALL_EVENTS.filter(
    ([name]) => name !== 'hangup',
  );

  for (const [name, make] of capEvents) {
    it(`${name} at the cap ends with haunt_end, classify, finish(haunt_cap)`, () => {
      const start = stateAt('haunt', { callerTurns: 2, questionsAsked: 1 }, { startedAtMs: 2_000 });
      const r = step(start, make(), defaultCtx({ nowMs: 2_000 + CAP }));
      expect(keysOf(r.effects)).toEqual(['speak:haunt_end', 'classify', 'finish:haunt_cap']);
      expect(endedReason(r.state)).toBe('haunt_cap');
      expect(finishOf(r.effects).hauntMs).toBe(CAP);
    });
  }

  it('one millisecond before the cap Haunt carries on', () => {
    const start = stateAt('haunt', { callerTurns: 2, questionsAsked: 1 }, { startedAtMs: 2_000 });
    const r = step(start, ev.hauntTick(), defaultCtx({ nowMs: 2_000 + CAP - 1 }));
    expect(r.state.tag).toBe('haunt');
    expect(r.effects).toEqual([]);
  });

  it('far past the cap the reported Haunt time is still the cap', () => {
    const start = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 0 });
    const r = step(start, ev.digitsTyped('+992900000000'), defaultCtx({ nowMs: 10 * CAP }));
    expect(finishOf(r.effects).hauntMs).toBe(CAP);
    expect(r.state.data.hauntMs).toBe(CAP);
  });

  it('speaks haunt_end as an uncounted template in the call language', () => {
    const base = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 0 }).data;
    const start = stateAt('haunt', { ...base, lang: 'tg' }, { startedAtMs: 0 });
    const r = step(start, ev.hauntTick(), defaultCtx({ nowMs: CAP }));
    expect(r.effects[0]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'haunt_end', lang: 'tg' },
      counted: false,
    });
  });

  it('does not repeat classify when it was already emitted', () => {
    const start = stateAt('haunt', { callerTurns: 2, classifyEmitted: true }, { startedAtMs: 0 });
    const r = step(start, ev.hauntTick(), defaultCtx({ nowMs: CAP }));
    expect(keysOf(r.effects)).toEqual(['speak:haunt_end', 'finish:haunt_cap']);
  });

  it('budget_spent and rate_limited at the cap end the call too', () => {
    for (const make of [ev.budgetSpent, ev.rateLimited]) {
      const start = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 0 });
      const r = step(start, make(), defaultCtx({ nowMs: CAP }));
      expect(endedReason(r.state)).toBe('haunt_cap');
      expect(keysOf(r.effects)).toEqual(['speak:haunt_end', 'classify', 'finish:haunt_cap']);
    }
  });

  it('owner_stop at the cap is reported as the cap', () => {
    const start = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 0 });
    const r = step(start, ev.ownerStop(), defaultCtx({ nowMs: CAP + 1 }));
    expect(endedReason(r.state)).toBe('haunt_cap');
  });

  it('measures from the stored start, not from zero', () => {
    const start = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 500_000 });
    const early = step(start, ev.hauntTick(), defaultCtx({ nowMs: 600_000 }));
    expect(early.state.tag).toBe('haunt');
    const late = step(start, ev.hauntTick(), defaultCtx({ nowMs: 1_100_000 }));
    expect(endedReason(late.state)).toBe('haunt_cap');
  });

  it('does not apply outside Haunt, however late the clock', () => {
    for (const tag of NON_HAUNT_LIVE_TAGS) {
      const r = step(liveState(tag), ev.hauntTick(), defaultCtx({ nowMs: 100 * CAP }));
      expect(r.state.tag).toBe(tag);
      expect(r.effects).toEqual([]);
    }
  });

  it('honours a shorter cap from ctx.limits', () => {
    const limits = { ...DEFAULT_LIMITS, hauntCapMs: 30_000 } as unknown as StepContext['limits'];
    const start = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 0 });
    const r = step(start, ev.hauntTick(), defaultCtx({ nowMs: 30_000, limits }));
    expect(endedReason(r.state)).toBe('haunt_cap');
    expect(finishOf(r.effects).hauntMs).toBe(30_000);
  });
});

describe('G5: owner_stop outside Haunt does nothing', () => {
  for (const tag of NON_HAUNT_LIVE_TAGS) {
    it(`${tag}: same state, no effects`, () => {
      const start = liveState(tag);
      const r = step(start, ev.ownerStop(), defaultCtx());
      expect(r.state).toEqual(start);
      expect(r.effects).toEqual([]);
    });
  }

  it('in Haunt below the cap it ends the call with owner_stop', () => {
    const start = stateAt('haunt', { callerTurns: 2 }, { startedAtMs: 0 });
    const r = step(start, ev.ownerStop(), defaultCtx({ nowMs: 60_000 }));
    expect(endedReason(r.state)).toBe('owner_stop');
    expect(keysOf(r.effects)).toEqual(['speak:haunt_end', 'classify', 'finish:owner_stop']);
    expect(finishOf(r.effects).hauntMs).toBe(60_000);
  });
});

describe('final pass: classify and finish ordering', () => {
  it('finish is the last effect of every terminal step and appears once', () => {
    const triggers: ReadonlyArray<() => CallEvent> = [ev.hangup, ev.budgetSpent, ev.rateLimited];
    for (const tag of LIVE_TAGS) {
      for (const make of triggers) {
        const start = tag === 'haunt' ? stateAt('haunt', { callerTurns: 2 }) : liveState(tag);
        const r = step(start, make(), defaultCtx({ nowMs: 1_000 }));
        if (r.state.tag !== 'ended') {
          continue;
        }
        expect(r.effects.filter((e) => e.tag === 'finish')).toHaveLength(1);
        expect(r.effects[r.effects.length - 1]?.tag).toBe('finish');
        expect(r.effects.filter((e) => e.tag === 'classify').length).toBeLessThanOrEqual(1);
      }
    }
  });

  it('sets classifyEmitted whenever a step emits classify', () => {
    const r = step(liveState('asking'), ev.hangup(), defaultCtx());
    expect(r.effects.some((e) => e.tag === 'classify')).toBe(true);
    expect(r.state.data.classifyEmitted).toBe(true);
  });

  it('does not mutate its inputs', () => {
    const start = liveState('listening');
    const before = JSON.stringify(start);
    step(start, ev.hangup(), defaultCtx());
    expect(JSON.stringify(start)).toBe(before);
  });

  it('is deterministic for the same inputs', () => {
    const start = liveState('thinking');
    const a = step(start, ev.budgetSpent(), defaultCtx());
    const b = step(start, ev.budgetSpent(), defaultCtx());
    expect(a).toEqual(b);
  });
});
