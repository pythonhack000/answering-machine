import { describe, expect, it } from 'vitest';
import { CLICK_SUPPRESS_MS, MAX_HOLD_MS } from '../../src/call/constants';
import { stepHold } from '../../src/call/input/hold';
import type { HoldEvent, HoldIntent, HoldState } from '../../src/call/input/hold';

const IDLE: HoldState = { tag: 'idle', lastSequenceEndMs: null };

/** Feeds events in order and collects every intent, so tests read as a script. */
function run(events: readonly HoldEvent[], start: HoldState = IDLE): { state: HoldState; intents: HoldIntent[] } {
  let state = start;
  const intents: HoldIntent[] = [];
  for (const event of events) {
    const out = stepHold(state, event);
    state = out.state;
    intents.push(...out.intents);
  }
  return { state, intents };
}

describe('stepHold: pointer', () => {
  it('pointer down gives press', () => {
    const out = stepHold(IDLE, { tag: 'pointerdown', id: 1, nowMs: 1000 });
    expect(out.intents).toEqual([{ tag: 'press' }]);
    expect(out.state.tag).toBe('pointer');
  });

  it('pointer down then up gives press then release with heldMs', () => {
    const { state, intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointerup', id: 1, nowMs: 2500 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: 1500 }]);
    expect(state.tag).toBe('idle');
  });

  it('pointercancel gives cancel and returns to idle', () => {
    const { state, intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointercancel', id: 1 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'cancel' }]);
    expect(state.tag).toBe('idle');
  });

  it('abort gives cancel and returns to idle', () => {
    const { state, intents } = run([{ tag: 'pointerdown', id: 1, nowMs: 1000 }, { tag: 'abort' }]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'cancel' }]);
    expect(state.tag).toBe('idle');
  });

  it('abort while idle does nothing', () => {
    const out = stepHold(IDLE, { tag: 'abort' });
    expect(out.intents).toEqual([]);
    expect(out.state).toEqual(IDLE);
  });

  it('pointerup of another id is ignored and the hold continues', () => {
    const { state, intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointerup', id: 2, nowMs: 1500 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }]);
    expect(state.tag).toBe('pointer');
  });

  it('pointercancel of another id is ignored', () => {
    const { state, intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointercancel', id: 2 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }]);
    expect(state.tag).toBe('pointer');
  });

  it('pointerup while idle does nothing', () => {
    const out = stepHold(IDLE, { tag: 'pointerup', id: 1, nowMs: 1000 });
    expect(out.intents).toEqual([]);
    expect(out.state.tag).toBe('idle');
  });

  it('a second pointerdown while holding is ignored', () => {
    const { state, intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointerdown', id: 2, nowMs: 1200 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }]);
    expect(state.tag).toBe('pointer');
  });

  it('the original pointer still releases after an ignored second press, measured from the first', () => {
    const { intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointerdown', id: 2, nowMs: 1200 },
      { tag: 'pointerup', id: 1, nowMs: 3000 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: 2000 }]);
  });

  it('a keydown while a pointer hold is active is ignored', () => {
    const { intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'keydown', key: ' ', repeat: false, nowMs: 1100 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }]);
  });
});

describe('stepHold: keyboard', () => {
  it.each([' ', 'Enter'])('%j keydown with repeat false starts and keyup releases', (key) => {
    const { state, intents } = run([
      { tag: 'keydown', key, repeat: false, nowMs: 1000 },
      { tag: 'keyup', key, nowMs: 1800 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: 800 }]);
    expect(state.tag).toBe('idle');
  });

  it('keydown with repeat true while idle is ignored', () => {
    const out = stepHold(IDLE, { tag: 'keydown', key: ' ', repeat: true, nowMs: 1000 });
    expect(out.intents).toEqual([]);
    expect(out.state.tag).toBe('idle');
  });

  it('repeat keydowns during a hold are ignored', () => {
    const { state, intents } = run([
      { tag: 'keydown', key: ' ', repeat: false, nowMs: 1000 },
      { tag: 'keydown', key: ' ', repeat: true, nowMs: 1030 },
      { tag: 'keydown', key: ' ', repeat: true, nowMs: 1060 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }]);
    expect(state.tag).toBe('key');
  });

  it('other keys do not start a hold', () => {
    const out = stepHold(IDLE, { tag: 'keydown', key: 'a', repeat: false, nowMs: 1000 });
    expect(out.intents).toEqual([]);
    expect(out.state.tag).toBe('idle');
  });

  it('keyup while idle does nothing', () => {
    const out = stepHold(IDLE, { tag: 'keyup', key: ' ', nowMs: 1000 });
    expect(out.intents).toEqual([]);
    expect(out.state.tag).toBe('idle');
  });

  it('keyup of an unrelated key does not release', () => {
    const { state, intents } = run([
      { tag: 'keydown', key: ' ', repeat: false, nowMs: 1000 },
      { tag: 'keyup', key: 'a', nowMs: 1500 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }]);
    expect(state.tag).toBe('key');
  });

  it('abort during a key hold gives cancel', () => {
    const { state, intents } = run([
      { tag: 'keydown', key: 'Enter', repeat: false, nowMs: 1000 },
      { tag: 'abort' },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'cancel' }]);
    expect(state.tag).toBe('idle');
  });
});

describe('stepHold: click', () => {
  it('a click within CLICK_SUPPRESS_MS after a pointer sequence is ignored', () => {
    const { state, intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointerup', id: 1, nowMs: 1500 },
      { tag: 'click', nowMs: 1500 + CLICK_SUPPRESS_MS - 1 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: 500 }]);
    expect(state.tag).toBe('idle');
  });

  it('a click right after a pointer sequence (same instant) is ignored', () => {
    const { intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointerup', id: 1, nowMs: 1500 },
      { tag: 'click', nowMs: 1500 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: 500 }]);
  });

  it('a click within CLICK_SUPPRESS_MS after a key sequence is ignored', () => {
    const { intents } = run([
      { tag: 'keydown', key: ' ', repeat: false, nowMs: 1000 },
      { tag: 'keyup', key: ' ', nowMs: 1400 },
      { tag: 'click', nowMs: 1450 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: 400 }]);
  });

  it('a click after a cancelled sequence, inside the window, is ignored', () => {
    const { intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointercancel', id: 1 },
      { tag: 'click', nowMs: 1001 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'cancel' }]);
  });

  it('a click after the suppress window counts as a lone click and presses', () => {
    const { state, intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'pointerup', id: 1, nowMs: 1500 },
      { tag: 'click', nowMs: 1500 + CLICK_SUPPRESS_MS + 1 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: 500 }, { tag: 'press' }]);
    expect(state.tag).toBe('toggled');
  });

  it('a lone click presses, the next click releases with heldMs', () => {
    const first = stepHold(IDLE, { tag: 'click', nowMs: 5000 });
    expect(first.intents).toEqual([{ tag: 'press' }]);
    expect(first.state.tag).toBe('toggled');

    const second = stepHold(first.state, { tag: 'click', nowMs: 7200 });
    expect(second.intents).toEqual([{ tag: 'release', heldMs: 2200 }]);
    expect(second.state.tag).toBe('idle');
  });

  it('abort while toggled gives cancel', () => {
    const toggled = stepHold(IDLE, { tag: 'click', nowMs: 5000 }).state;
    const out = stepHold(toggled, { tag: 'abort' });
    expect(out.intents).toEqual([{ tag: 'cancel' }]);
    expect(out.state.tag).toBe('idle');
  });

  it('a pointerdown while toggled is ignored', () => {
    const toggled = stepHold(IDLE, { tag: 'click', nowMs: 5000 }).state;
    const out = stepHold(toggled, { tag: 'pointerdown', id: 1, nowMs: 5100 });
    expect(out.intents).toEqual([]);
    expect(out.state.tag).toBe('toggled');
  });
});

describe('stepHold: timeout', () => {
  it('gives release with heldMs MAX_HOLD_MS during a pointer hold', () => {
    const { state, intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'timeout', nowMs: 1000 + MAX_HOLD_MS },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: MAX_HOLD_MS }]);
    expect(state.tag).toBe('idle');
  });

  it('gives release with heldMs MAX_HOLD_MS during a key hold', () => {
    const { state, intents } = run([
      { tag: 'keydown', key: ' ', repeat: false, nowMs: 1000 },
      { tag: 'timeout', nowMs: 1000 + MAX_HOLD_MS },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: MAX_HOLD_MS }]);
    expect(state.tag).toBe('idle');
  });

  it('gives release with heldMs MAX_HOLD_MS during a toggled hold', () => {
    const { state, intents } = run([
      { tag: 'click', nowMs: 1000 },
      { tag: 'timeout', nowMs: 1000 + MAX_HOLD_MS },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: MAX_HOLD_MS }]);
    expect(state.tag).toBe('idle');
  });

  it('does nothing while idle', () => {
    const out = stepHold(IDLE, { tag: 'timeout', nowMs: 99_000 });
    expect(out.intents).toEqual([]);
    expect(out.state.tag).toBe('idle');
  });

  it('a late pointerup after the timeout gives no second release', () => {
    const { intents } = run([
      { tag: 'pointerdown', id: 1, nowMs: 1000 },
      { tag: 'timeout', nowMs: 1000 + MAX_HOLD_MS },
      { tag: 'pointerup', id: 1, nowMs: 1000 + MAX_HOLD_MS + 50 },
    ]);
    expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: MAX_HOLD_MS }]);
  });
});
