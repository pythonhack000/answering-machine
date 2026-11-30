// Property 1: Caller name priority and provenance (Requirements 2.3, 4.4).
//
// The owner-given name beats the name the model heard, and only the model's name is
// marked `heard`, so a model-written name is never shown as the owner's own.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { pickCallerName } from '../../../../src/web/deck/view/caller-name';
import { RUNS } from '../helpers/arbitraries';

// Names are never empty when present. The "absent" case is `null`, as in the signature.
const arbName: fc.Arbitrary<string | null> = fc.option(fc.string({ minLength: 1, maxLength: 60 }), {
  nil: null,
});

describe('Property 1: caller name priority and provenance', () => {
  it('returns the owner-given name, then the heard name, then the unknown text', () => {
    fc.assert(
      fc.property(arbName, arbName, fc.string({ minLength: 1, maxLength: 30 }), (owner, heard, unknown) => {
        const result = pickCallerName(owner, heard, unknown);
        if (owner !== null) {
          expect(result).toEqual({ from: owner, heard: false });
        } else if (heard !== null) {
          expect(result).toEqual({ from: heard, heard: true });
        } else {
          expect(result).toEqual({ from: unknown, heard: false });
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('marks a name as heard only when it came from the brief and no owner name exists', () => {
    fc.assert(
      fc.property(arbName, arbName, fc.string({ minLength: 1, maxLength: 30 }), (owner, heard, unknown) => {
        const result = pickCallerName(owner, heard, unknown);
        expect(result.heard).toBe(owner === null && heard !== null);
      }),
      { numRuns: RUNS },
    );
  });

  it('example: the owner name wins over the heard name', () => {
    expect(pickCallerName('Aziz', 'Someone', 'Unknown caller')).toEqual({
      from: 'Aziz',
      heard: false,
    });
  });

  it('example: the heard name is used and marked when there is no owner name', () => {
    expect(pickCallerName(null, 'Someone', 'Unknown caller')).toEqual({
      from: 'Someone',
      heard: true,
    });
  });

  it('example: the unknown text is used when neither name exists', () => {
    expect(pickCallerName(null, null, 'Unknown caller')).toEqual({
      from: 'Unknown caller',
      heard: false,
    });
  });
});
