// @project core
import { describe, expect, it } from 'vitest';
import type { CallMeta } from '../../src/worker/db/rows';
import { slotsMissing } from '../../src/worker/call/slots';

// W72 (voice.md "What the follow-up questions are for", design 8.1). Pins the shape of
// call/slots.ts (W73):
//
//   slotsMissing(meta: CallMeta, questionsAsked: number): ('name' | 'reason' | 'subject' | 'source')[]
//
// Order of priority: name, reason, then 'subject' while questionsAsked < 3, then 'source' from
// question 3 on. Name and reason are dropped once the meta says they are known. Subject and
// source are only listed while name or reason is unknown: when both are known the list is empty
// at every question count. The function is pure.

function meta(haveName: boolean, haveReason: boolean): CallMeta {
  return { haveName, haveReason, lastHauntMove: null };
}

const NOTHING_KNOWN = meta(false, false);
const NAME_ONLY = meta(true, false);
const REASON_ONLY = meta(false, true);
const BOTH_KNOWN = meta(true, true);

describe('slotsMissing: order', () => {
  it('asks name first, then reason, then subject at the start of a call', () => {
    expect(slotsMissing(NOTHING_KNOWN, 0)).toEqual(['name', 'reason', 'subject']);
  });

  it('drops name once it is known and keeps reason before subject', () => {
    expect(slotsMissing(NAME_ONLY, 0)).toEqual(['reason', 'subject']);
  });

  it('drops reason once it is known and keeps name before subject', () => {
    expect(slotsMissing(REASON_ONLY, 0)).toEqual(['name', 'subject']);
  });

  it('asks for nothing when name and reason are known, even early in the call', () => {
    expect(slotsMissing(BOTH_KNOWN, 0)).toEqual([]);
    expect(slotsMissing(BOTH_KNOWN, 1)).toEqual([]);
    expect(slotsMissing(BOTH_KNOWN, 2)).toEqual([]);
  });

  it('returns [] when name and reason are known at questionsAsked 0, 2 and 4', () => {
    for (const asked of [0, 2, 4]) {
      expect(slotsMissing(BOTH_KNOWN, asked)).toEqual([]);
    }
  });
});

describe('slotsMissing: subject and source by question count', () => {
  it('has subject while questionsAsked is below 3 and name or reason is unknown', () => {
    for (const asked of [0, 1, 2]) {
      expect(slotsMissing(NOTHING_KNOWN, asked)).toContain('subject');
      expect(slotsMissing(NAME_ONLY, asked)).toContain('subject');
      expect(slotsMissing(REASON_ONLY, asked)).toContain('subject');
    }
  });

  it('has no subject while questionsAsked is below 3 when name and reason are known', () => {
    for (const asked of [0, 1, 2]) {
      expect(slotsMissing(BOTH_KNOWN, asked)).not.toContain('subject');
    }
  });

  it('has no source while questionsAsked is below 3', () => {
    for (const asked of [0, 1, 2]) {
      expect(slotsMissing(NOTHING_KNOWN, asked)).not.toContain('source');
      expect(slotsMissing(BOTH_KNOWN, asked)).not.toContain('source');
    }
  });

  it('asks nothing at question 3 when name and reason are known', () => {
    expect(slotsMissing(BOTH_KNOWN, 3)).toEqual([]);
  });

  it('keeps unknown name and reason ahead of source at question 3', () => {
    expect(slotsMissing(NOTHING_KNOWN, 3)).toEqual(['name', 'reason', 'source']);
    expect(slotsMissing(NAME_ONLY, 3)).toEqual(['reason', 'source']);
    expect(slotsMissing(REASON_ONLY, 3)).toEqual(['name', 'source']);
  });

  it('never has subject from question 3 on', () => {
    for (const asked of [3, 4, 5]) {
      expect(slotsMissing(NOTHING_KNOWN, asked)).not.toContain('subject');
      expect(slotsMissing(BOTH_KNOWN, asked)).not.toContain('subject');
    }
  });
});

describe('slotsMissing: nothing left to ask', () => {
  it('is empty when name and reason are known and questionsAsked is 4', () => {
    expect(slotsMissing(BOTH_KNOWN, 4)).toEqual([]);
  });

  it('stays empty past 4 questions', () => {
    expect(slotsMissing(BOTH_KNOWN, 5)).toEqual([]);
  });

  it('is not empty at 4 when name or reason is still unknown, and lists them first', () => {
    expect(slotsMissing(NOTHING_KNOWN, 4)[0]).toBe('name');
    expect(slotsMissing(NAME_ONLY, 4)[0]).toBe('reason');
    expect(slotsMissing(REASON_ONLY, 4)[0]).toBe('name');
  });
});

describe('slotsMissing: purity', () => {
  it('does not change the meta it is given', () => {
    const m = meta(false, true);
    const before = JSON.stringify(m);
    slotsMissing(m, 2);
    expect(JSON.stringify(m)).toBe(before);
  });

  it('returns the same answer for the same input', () => {
    expect(slotsMissing(NAME_ONLY, 2)).toEqual(slotsMissing(NAME_ONLY, 2));
  });

  it('ignores lastHauntMove', () => {
    const withMove: CallMeta = { haveName: true, haveReason: false, lastHauntMove: 'mishear' };
    expect(slotsMissing(withMove, 1)).toEqual(slotsMissing(NAME_ONLY, 1));
  });
});
