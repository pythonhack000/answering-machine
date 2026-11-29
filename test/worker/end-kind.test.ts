// @project core
import { describe, expect, it } from 'vitest';
import { initialState } from '../../src/core';
import type { CallData, CallState, EndReason } from '../../src/core';
import type { EndKind } from '../../src/shared/api';
import { endKind, speakStyle } from '../../src/worker/call/end-kind';

// W74 (US-13.3, US-13.4, design 3). Pins the shape of call/end-kind.ts (W75):
//
//   endKind(reason: EndReason): EndKind
//   speakStyle(before: CallState, after: CallState): 'normal' | 'possessed'
//
// endKind: completed, hangup, no_message, owner_stop and haunt_cap map to 'done'. The other
// reasons (not_taking_calls, out_of_tape, rate_limited) map to themselves. The core's own
// reason `budget_spent` is the one reason that has no EndKind of its own name: the caller
// hears the `out_of_tape` line, so it maps to 'out_of_tape'.
//
// speakStyle is possessed iff after.tag === 'haunt', or after.tag === 'ended' and before.tag
// === 'haunt' (the Haunt end line). The drop-back line (haunt -> asking) is normal: the "old
// calm voice" of voice.md.

// Typed as a Record so that adding a reason to the core fails to compile here until the
// expectation is written. The runtime check below then pins the values.
const EXPECTED: Record<EndReason, EndKind> = {
  completed: 'done',
  hangup: 'done',
  no_message: 'done',
  owner_stop: 'done',
  haunt_cap: 'done',
  not_taking_calls: 'not_taking_calls',
  rate_limited: 'rate_limited',
  budget_spent: 'out_of_tape',
};

const ALL_REASONS = Object.keys(EXPECTED) as EndReason[];

const DATA: CallData = initialState('en', false).data;

function plain(tag: 'idle' | 'greeting' | 'listening' | 'thinking' | 'asking' | 'ask_number' | 'keypad' | 'closing'): CallState {
  return { tag, data: DATA };
}

function haunt(): CallState {
  return {
    tag: 'haunt',
    data: DATA,
    startedAtMs: 1_000,
    phase: 'speaking',
    lastMove: null,
    lastStall: null,
    invalidInTurn: 0,
  };
}

function ended(reason: EndReason): CallState {
  return { tag: 'ended', data: DATA, reason };
}

describe('endKind', () => {
  it.each(['completed', 'hangup', 'no_message', 'owner_stop', 'haunt_cap'] as const)(
    'maps %s to done',
    (reason) => {
      expect(endKind(reason)).toBe('done');
    },
  );

  it.each(['not_taking_calls', 'rate_limited'] as const)('leaves %s as it is', (reason) => {
    expect(endKind(reason)).toBe(reason);
  });

  it('maps the core budget_spent reason to out_of_tape, the line the caller hears', () => {
    expect(endKind('budget_spent')).toBe('out_of_tape');
  });

  it('covers every EndReason with the expected EndKind', () => {
    for (const reason of ALL_REASONS) {
      expect(endKind(reason), reason).toBe(EXPECTED[reason]);
    }
  });

  it('only ever returns one of the four wire values', () => {
    const allowed: readonly EndKind[] = ['done', 'not_taking_calls', 'out_of_tape', 'rate_limited'];
    for (const reason of ALL_REASONS) {
      expect(allowed).toContain(endKind(reason));
    }
  });

  it('never throws on a value outside the union', () => {
    expect(() => endKind('nonsense' as EndReason)).not.toThrow();
  });
});

describe('speakStyle', () => {
  it('is possessed while the state is haunt', () => {
    expect(speakStyle(haunt(), haunt())).toBe('possessed');
  });

  it('is possessed on the line that enters Haunt', () => {
    expect(speakStyle(plain('asking'), haunt())).toBe('possessed');
  });

  it.each(ALL_REASONS)('is possessed on the Haunt end line (haunt -> ended, %s)', (reason) => {
    expect(speakStyle(haunt(), ended(reason))).toBe('possessed');
  });

  it('is normal on the drop-back line (haunt -> asking)', () => {
    expect(speakStyle(haunt(), plain('asking'))).toBe('normal');
  });

  it('is normal on the closing line of a screening call (closing -> ended)', () => {
    expect(speakStyle(plain('closing'), ended('completed'))).toBe('normal');
  });

  it.each(ALL_REASONS)('is normal when a call that never haunted ends (%s)', (reason) => {
    expect(speakStyle(plain('listening'), ended(reason))).toBe('normal');
  });

  it('is normal between ordinary screening states', () => {
    const tags = ['idle', 'greeting', 'listening', 'thinking', 'asking', 'ask_number', 'keypad', 'closing'] as const;
    for (const a of tags) {
      for (const b of tags) {
        expect(speakStyle(plain(a), plain(b)), `${a} -> ${b}`).toBe('normal');
      }
    }
  });

  it('is normal for an ended state that stays ended after a Haunt call is over', () => {
    expect(speakStyle(ended('haunt_cap'), ended('haunt_cap'))).toBe('normal');
  });
});
