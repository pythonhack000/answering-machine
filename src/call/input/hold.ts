// Pure gesture reducer for the talk button. It turns pointer, key and click
// events into press, release and cancel intents, so the logic runs in Node.
// The model decides what a short hold means (MIN_HOLD_MS); this file does not.
import { CLICK_SUPPRESS_MS, MAX_HOLD_MS } from '../constants';

export type HoldState =
  | { readonly tag: 'idle'; readonly lastSequenceEndMs: number | null }
  | { readonly tag: 'pointer'; readonly pointerId: number; readonly startMs: number }
  | { readonly tag: 'key'; readonly startMs: number }
  | { readonly tag: 'toggled'; readonly startMs: number };

export type HoldEvent =
  | { readonly tag: 'pointerdown'; readonly id: number; readonly nowMs: number }
  | { readonly tag: 'pointerup'; readonly id: number; readonly nowMs: number }
  | { readonly tag: 'pointercancel'; readonly id: number }
  | { readonly tag: 'keydown'; readonly key: string; readonly repeat: boolean; readonly nowMs: number }
  | { readonly tag: 'keyup'; readonly key: string; readonly nowMs: number }
  | { readonly tag: 'click'; readonly nowMs: number }
  | { readonly tag: 'timeout'; readonly nowMs: number } // MAX_HOLD_MS reached
  | { readonly tag: 'abort' }; // blur, pagehide, hidden

export type HoldIntent =
  | { readonly tag: 'press' }
  | { readonly tag: 'release'; readonly heldMs: number }
  | { readonly tag: 'cancel' };

interface Step {
  readonly state: HoldState;
  readonly intents: readonly HoldIntent[];
}

const PRESS: HoldIntent = { tag: 'press' };
const CANCEL: HoldIntent = { tag: 'cancel' };

function isHoldKey(key: string): boolean {
  return key === ' ' || key === 'Enter';
}

function idle(lastSequenceEndMs: number | null): HoldState {
  return { tag: 'idle', lastSequenceEndMs };
}

function release(startMs: number, nowMs: number): HoldIntent {
  // A clock that went back must not produce a negative duration.
  return { tag: 'release', heldMs: Math.max(0, nowMs - startMs) };
}

function ignore(state: HoldState): Step {
  return { state, intents: [] };
}

export function stepHold(s: HoldState, e: HoldEvent): Step {
  switch (s.tag) {
    case 'idle':
      return stepIdle(s, e);
    case 'pointer':
      return stepPointer(s, e);
    case 'key':
      return stepKey(s, e);
    case 'toggled':
      return stepToggled(s, e);
  }
}

function stepIdle(s: Extract<HoldState, { tag: 'idle' }>, e: HoldEvent): Step {
  switch (e.tag) {
    case 'pointerdown':
      return { state: { tag: 'pointer', pointerId: e.id, startMs: e.nowMs }, intents: [PRESS] };
    case 'keydown':
      if (e.repeat || !isHoldKey(e.key)) return ignore(s);
      return { state: { tag: 'key', startMs: e.nowMs }, intents: [PRESS] };
    case 'click': {
      // The browser fires a click after a pointer or key sequence. It is the same gesture.
      const last = s.lastSequenceEndMs;
      if (last !== null && e.nowMs - last < CLICK_SUPPRESS_MS) return ignore(s);
      // A lone click is assistive technology activating the control: toggle.
      return { state: { tag: 'toggled', startMs: e.nowMs }, intents: [PRESS] };
    }
    default:
      // pointerup, pointercancel, keyup, timeout and abort with nothing held.
      return ignore(s);
  }
}

function stepPointer(s: Extract<HoldState, { tag: 'pointer' }>, e: HoldEvent): Step {
  switch (e.tag) {
    case 'pointerup':
      if (e.id !== s.pointerId) return ignore(s);
      return { state: idle(e.nowMs), intents: [release(s.startMs, e.nowMs)] };
    case 'pointercancel':
      if (e.id !== s.pointerId) return ignore(s);
      // The event has no clock, so the start marks the sequence for click suppression.
      return { state: idle(s.startMs), intents: [CANCEL] };
    case 'timeout':
      return { state: idle(e.nowMs), intents: [{ tag: 'release', heldMs: MAX_HOLD_MS }] };
    case 'abort':
      return { state: idle(s.startMs), intents: [CANCEL] };
    default:
      return ignore(s);
  }
}

function stepKey(s: Extract<HoldState, { tag: 'key' }>, e: HoldEvent): Step {
  switch (e.tag) {
    case 'keyup':
      if (!isHoldKey(e.key)) return ignore(s);
      return { state: idle(e.nowMs), intents: [release(s.startMs, e.nowMs)] };
    case 'timeout':
      return { state: idle(e.nowMs), intents: [{ tag: 'release', heldMs: MAX_HOLD_MS }] };
    case 'abort':
      return { state: idle(s.startMs), intents: [CANCEL] };
    default:
      return ignore(s);
  }
}

function stepToggled(s: Extract<HoldState, { tag: 'toggled' }>, e: HoldEvent): Step {
  switch (e.tag) {
    case 'click':
      return { state: idle(e.nowMs), intents: [release(s.startMs, e.nowMs)] };
    case 'timeout':
      return { state: idle(e.nowMs), intents: [{ tag: 'release', heldMs: MAX_HOLD_MS }] };
    case 'abort':
      return { state: idle(s.startMs), intents: [CANCEL] };
    default:
      return ignore(s);
  }
}
