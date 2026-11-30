import { describe, expect, it } from 'vitest';
import { HAUNT_TICK_MS, IDLE_HANGUP_MS } from '../../src/call/constants';
import { timersFor } from '../../src/call/model/timers';
import type { InFlight, Live, Model, ShownLine } from '../../src/call/model/types';
import { introModel, liveModel } from './helpers/model-fixtures';

const LINE: ShownLine = { id: 1, text: 'Who is calling, please?', lang: 'en', style: 'normal', clip: false };

const turnInFlight: InFlight = { kind: 'turn', event: null };
const tickInFlight: InFlight = { kind: 'tick', event: { tag: 'haunt_tick' } };

const plan = (live: Partial<Live>) => timersFor(liveModel(live));

describe('timersFor: live stage, waiting for the caller', () => {
  it('a calm normal wait runs the idle timer and no tick', () => {
    const p = plan({});
    expect(p.tickMs).toBeNull();
    expect(p.idleMs).toBe(IDLE_HANGUP_MS);
  });

  it('a Haunt wait runs the tick and no idle timer', () => {
    const p = plan({ hauntWait: true });
    expect(p.tickMs).toBe(HAUNT_TICK_MS);
    expect(p.idleMs).toBeNull();
  });

  it('a tick in flight does not count as a request, so the plan is unchanged', () => {
    expect(plan({ hauntWait: true, inFlight: tickInFlight })).toEqual(plan({ hauntWait: true }));
    expect(plan({ inFlight: tickInFlight }).idleMs).toBe(IDLE_HANGUP_MS);
  });

  it('the plan holds for every idle talk state and with an open keypad', () => {
    for (const talk of ['off', 'arming', 'ready'] as const) {
      expect(plan({ talk }).idleMs).toBe(IDLE_HANGUP_MS);
      expect(plan({ talk, hauntWait: true }).tickMs).toBe(HAUNT_TICK_MS);
    }
    expect(plan({ keypad: { open: true, value: '', invalid: false } }).idleMs).toBe(IDLE_HANGUP_MS);
  });

  it('a shown line that is no longer active still allows the timers', () => {
    expect(plan({ line: LINE, lineActive: false }).idleMs).toBe(IDLE_HANGUP_MS);
    expect(plan({ line: LINE, lineActive: false, hauntWait: true }).tickMs).toBe(HAUNT_TICK_MS);
  });
});

describe('timersFor: live stage, not waiting for the caller', () => {
  const blockers: ReadonlyArray<readonly [string, Partial<Live>]> = [
    ['an active line', { line: LINE, lineActive: true }],
    ['a held talk button', { talk: 'held' }],
    ['a stopping recording', { talk: 'stopping' }],
    ['a turn in flight', { inFlight: turnInFlight }],
    ['a queued action', { queue: [{ tag: 'listen' }] }],
    ['a server end', { respEnded: 'done' }],
    ['speech_done due', { speechDoneDue: true }],
  ];

  for (const [name, blocker] of blockers) {
    it(`${name} gives no tick and no idle timer, in normal and Haunt wait`, () => {
      expect(plan(blocker)).toMatchObject({ tickMs: null, idleMs: null });
      expect(plan({ ...blocker, hauntWait: true })).toMatchObject({ tickMs: null, idleMs: null });
    });
  }
});

describe('timersFor: the two timers never run together', () => {
  it('at most one of tickMs and idleMs is set, across the flag combinations', () => {
    for (const hauntWait of [false, true]) {
      for (const lineActive of [false, true]) {
        for (const talk of ['off', 'ready', 'held', 'stopping'] as const) {
          const p = plan({ hauntWait, lineActive, talk });
          expect(p.tickMs !== null && p.idleMs !== null).toBe(false);
        }
      }
    }
  });
});

describe('timersFor: epoch', () => {
  it('equals activity', () => {
    expect(plan({ activity: 0 }).epoch).toBe(0);
    expect(plan({ activity: 7 }).epoch).toBe(7);
    expect(plan({ activity: 7, hauntWait: true }).epoch).toBe(7);
    expect(plan({ activity: 3, lineActive: true, line: LINE }).epoch).toBe(3);
  });

  it('a bump of activity changes only the epoch', () => {
    const a = plan({ activity: 1 });
    const b = plan({ activity: 2 });
    expect(b.epoch).not.toBe(a.epoch);
    expect({ ...b, epoch: 0 }).toEqual({ ...a, epoch: 0 });
  });
});

describe('timersFor: stages other than live', () => {
  it('intro has no timers', () => {
    const p = timersFor(introModel());
    expect(p.tickMs).toBeNull();
    expect(p.idleMs).toBeNull();
  });

  it('connecting has no timers for both steps', () => {
    for (const step of ['mic', 'start'] as const) {
      const m: Model = { ...introModel(), stage: { tag: 'connecting', step } };
      const p = timersFor(m);
      expect(p.tickMs).toBeNull();
      expect(p.idleMs).toBeNull();
    }
  });

  it('ended has no timers for every end screen', () => {
    const screens = [
      { kind: 'done' },
      { kind: 'hung_up' },
      { kind: 'not_taking_calls' },
      { kind: 'out_of_tape' },
      { kind: 'unavailable' },
      { kind: 'line_dropped' },
      { kind: 'rate_limited', waitMin: null },
      { kind: 'rate_limited', waitMin: 5 },
    ] as const;
    for (const end of screens) {
      const m: Model = { ...introModel(), stage: { tag: 'ended', end, line: null, number: null, tail: null } };
      const p = timersFor(m);
      expect(p.tickMs).toBeNull();
      expect(p.idleMs).toBeNull();
    }
  });
});
