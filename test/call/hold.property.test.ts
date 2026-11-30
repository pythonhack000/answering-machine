import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CLICK_SUPPRESS_MS, MAX_HOLD_MS } from '../../src/call/constants';
import { stepHold } from '../../src/call/input/hold';
import type { HoldEvent, HoldIntent, HoldState } from '../../src/call/input/hold';
import { RUNS } from '../core/helpers/fc-runs';

// PW-22.

const IDLE: HoldState = { tag: 'idle', lastSequenceEndMs: null };
const STATE_TAGS: readonly string[] = ['idle', 'pointer', 'key', 'toggled'];
const INTENT_TAGS: readonly string[] = ['press', 'release', 'cancel'];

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

const arbStartMs = fc.integer({ min: 0, max: 1_000_000 });
const arbHeldMs = fc.integer({ min: 0, max: MAX_HOLD_MS });
const arbPointerId = fc.integer({ min: 0, max: 5 });
const arbKeyName = fc.constantFrom(' ', 'Enter', 'a', 'Escape', 'Tab');
const arbHoldKey = fc.constantFrom(' ', 'Enter');

type StreamKind =
  | 'pointerdown'
  | 'pointerup'
  | 'pointercancel'
  | 'keydown'
  | 'keydown_repeat'
  | 'keyup'
  | 'click'
  | 'timeout'
  | 'abort';

// Arbitrary event streams with a non-decreasing clock, so heldMs is never negative.
const arbEventStream: fc.Arbitrary<HoldEvent[]> = fc
  .array(
    fc.record({
      delta: fc.integer({ min: 0, max: 3000 }),
      // Typed explicitly: without it the kind widens to string and the switch below is not exhaustive.
      kind: fc.constantFrom<StreamKind[]>(
        'pointerdown',
        'pointerup',
        'pointercancel',
        'keydown',
        'keydown_repeat',
        'keyup',
        'click',
        'timeout',
        'abort',
      ),
      id: arbPointerId,
      key: arbKeyName,
    }),
    { maxLength: 40 },
  )
  .map((steps) => {
    let now = 0;
    return steps.map((s): HoldEvent => {
      now += s.delta;
      switch (s.kind) {
        case 'pointerdown':
          return { tag: 'pointerdown', id: s.id, nowMs: now };
        case 'pointerup':
          return { tag: 'pointerup', id: s.id, nowMs: now };
        case 'pointercancel':
          return { tag: 'pointercancel', id: s.id };
        case 'keydown':
          return { tag: 'keydown', key: s.key, repeat: false, nowMs: now };
        case 'keydown_repeat':
          return { tag: 'keydown', key: s.key, repeat: true, nowMs: now };
        case 'keyup':
          return { tag: 'keyup', key: s.key, nowMs: now };
        case 'click':
          return { tag: 'click', nowMs: now };
        case 'timeout':
          return { tag: 'timeout', nowMs: now };
        case 'abort':
          return { tag: 'abort' };
      }
    });
  });

// Events that must not disturb a pointer hold on `id`: other pointers, repeats,
// and a keydown, which the design says is ignored while a hold is active.
// `offset` picks a pointer id that differs from `id` (ids are 0 to 5).
const arbNoiseSpec = fc.record({
  kind: fc.constantFrom('down', 'up', 'cancel', 'key', 'key_repeat'),
  offset: fc.integer({ min: 1, max: 5 }),
  key: arbHoldKey,
});
function noiseEvent(spec: { kind: string; offset: number; key: string }, id: number, at: number): HoldEvent {
  const other = (id + spec.offset) % 6;
  switch (spec.kind) {
    case 'down':
      return { tag: 'pointerdown', id: other, nowMs: at };
    case 'up':
      return { tag: 'pointerup', id: other, nowMs: at };
    case 'cancel':
      return { tag: 'pointercancel', id: other };
    case 'key':
      return { tag: 'keydown', key: spec.key, repeat: false, nowMs: at };
    default:
      return { tag: 'keydown', key: spec.key, repeat: true, nowMs: at };
  }
}

describe('stepHold, one sequence (PW-22)', () => {
  it('a pointer sequence yields exactly one press and one release, with the right heldMs', () => {
    fc.assert(
      fc.property(
        arbStartMs,
        arbHeldMs,
        arbPointerId,
        fc.array(arbNoiseSpec, { maxLength: 8 }),
        (start, held, id, specs) => {
          const mid = start + Math.floor(held / 2);
          const noise = specs.map((spec) => noiseEvent(spec, id, mid));
          const events: HoldEvent[] = [
            { tag: 'pointerdown', id, nowMs: start },
            ...noise,
            { tag: 'pointerup', id, nowMs: start + held },
          ];
          const { state, intents } = run(events);
          expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: held }]);
          expect(state.tag).toBe('idle');
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('a key sequence yields exactly one press and one release, repeats included', () => {
    fc.assert(
      fc.property(arbStartMs, arbHeldMs, arbHoldKey, fc.integer({ min: 0, max: 10 }), (start, held, key, repeats) => {
        const events: HoldEvent[] = [{ tag: 'keydown', key, repeat: false, nowMs: start }];
        for (let i = 0; i < repeats; i++) {
          events.push({ tag: 'keydown', key, repeat: true, nowMs: start + Math.floor(held / 2) });
        }
        events.push({ tag: 'keyup', key, nowMs: start + held });
        const { state, intents } = run(events);
        expect(intents).toEqual([{ tag: 'press' }, { tag: 'release', heldMs: held }]);
        expect(state.tag).toBe('idle');
      }),
      { numRuns: RUNS },
    );
  });
});

describe('stepHold, click suppression (PW-22)', () => {
  const arbEndedSequence = fc.oneof(
    fc.tuple(arbStartMs, arbHeldMs, arbPointerId).map(([start, held, id]) => ({
      events: [
        { tag: 'pointerdown', id, nowMs: start },
        { tag: 'pointerup', id, nowMs: start + held },
      ] as HoldEvent[],
      endMs: start + held,
    })),
    fc.tuple(arbStartMs, arbHeldMs, arbHoldKey).map(([start, held, key]) => ({
      events: [
        { tag: 'keydown', key, repeat: false, nowMs: start },
        { tag: 'keyup', key, nowMs: start + held },
      ] as HoldEvent[],
      endMs: start + held,
    })),
  );

  it('a click within CLICK_SUPPRESS_MS of the end of a sequence yields no intent', () => {
    fc.assert(
      fc.property(arbEndedSequence, fc.integer({ min: 0, max: CLICK_SUPPRESS_MS - 1 }), ({ events, endMs }, delta) => {
        const before = run(events);
        const out = stepHold(before.state, { tag: 'click', nowMs: endMs + delta });
        expect(out.intents).toEqual([]);
        expect(out.state.tag).toBe('idle');
      }),
      { numRuns: RUNS },
    );
  });

  it('a click after the window is a lone click and presses (so the property above can fail)', () => {
    fc.assert(
      fc.property(
        arbEndedSequence,
        fc.integer({ min: CLICK_SUPPRESS_MS + 1, max: CLICK_SUPPRESS_MS + 100_000 }),
        ({ events, endMs }, delta) => {
          const before = run(events);
          const out = stepHold(before.state, { tag: 'click', nowMs: endMs + delta });
          expect(out.intents).toEqual([{ tag: 'press' }]);
          expect(out.state.tag).toBe('toggled');
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe('stepHold, second press (PW-22)', () => {
  const arbActive: fc.Arbitrary<{ events: HoldEvent[]; startMs: number }> = fc.oneof(
    fc.tuple(arbStartMs, arbPointerId).map(([startMs, id]) => ({
      events: [{ tag: 'pointerdown', id, nowMs: startMs }] as HoldEvent[],
      startMs,
    })),
    fc.tuple(arbStartMs, arbHoldKey).map(([startMs, key]) => ({
      events: [{ tag: 'keydown', key, repeat: false, nowMs: startMs }] as HoldEvent[],
      startMs,
    })),
    arbStartMs.map((startMs) => ({ events: [{ tag: 'click', nowMs: startMs }] as HoldEvent[], startMs })),
  );

  it('a pointerdown or a fresh keydown while holding gives no intent and changes nothing', () => {
    fc.assert(
      fc.property(
        arbActive,
        fc.integer({ min: 0, max: 5000 }),
        arbPointerId,
        arbHoldKey,
        fc.boolean(),
        ({ events, startMs }, delta, id, key, usePointer) => {
          const active = run(events);
          expect(active.intents).toEqual([{ tag: 'press' }]);
          const second: HoldEvent = usePointer
            ? { tag: 'pointerdown', id: id + 10, nowMs: startMs + delta }
            : { tag: 'keydown', key, repeat: false, nowMs: startMs + delta };
          const out = stepHold(active.state, second);
          expect(out.intents).toEqual([]);
          expect(out.state).toEqual(active.state);
        },
      ),
      { numRuns: RUNS },
    );
  });
});

describe('stepHold, arbitrary event streams (PW-22)', () => {
  it('the state never leaves the declared union and intents are always declared ones', () => {
    fc.assert(
      fc.property(arbEventStream, (events) => {
        let state: HoldState = IDLE;
        for (const event of events) {
          const out = stepHold(state, event);
          state = out.state;
          expect(STATE_TAGS).toContain(state.tag);
          for (const intent of out.intents) expect(INTENT_TAGS).toContain(intent.tag);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('presses and ends alternate: never two presses in a row, never an end without a press', () => {
    fc.assert(
      fc.property(arbEventStream, (events) => {
        let state: HoldState = IDLE;
        let open = false;
        for (const event of events) {
          const out = stepHold(state, event);
          state = out.state;
          for (const intent of out.intents) {
            if (intent.tag === 'press') {
              expect(open).toBe(false);
              open = true;
            } else {
              expect(open).toBe(true);
              open = false;
            }
          }
          // The state is idle exactly when no press is open.
          expect(state.tag === 'idle').toBe(!open);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('heldMs is always a finite, non-negative number when the clock never goes back', () => {
    fc.assert(
      fc.property(arbEventStream, (events) => {
        let state: HoldState = IDLE;
        for (const event of events) {
          const out = stepHold(state, event);
          state = out.state;
          for (const intent of out.intents) {
            if (intent.tag === 'release') {
              expect(Number.isFinite(intent.heldMs)).toBe(true);
              expect(intent.heldMs).toBeGreaterThanOrEqual(0);
            }
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('abort always ends in idle, with a cancel only if a press was open', () => {
    fc.assert(
      fc.property(arbEventStream, (events) => {
        const { state } = run(events);
        const out = stepHold(state, { tag: 'abort' });
        expect(out.state.tag).toBe('idle');
        expect(out.intents).toEqual(state.tag === 'idle' ? [] : [{ tag: 'cancel' }]);
      }),
      { numRuns: RUNS },
    );
  });
});
