// Property 12: Ghost stack is capped, deduplicated, self-excluding and order-preserving
// (Requirements 10.6, 10.9).
//
// Contract assumed from the design (Components and Interfaces, ghosts.ts):
//   ghostStack(ghostIds, selfId, loadedIds) => readonly string[]
// The result holds at most 5 ids, has no repeated id, never holds `selfId`, keeps the order
// of `ghostIds` (first occurrence wins), and drops ids that are not in `loadedIds`.
// The cap applies after filtering, so unknown ids do not use up the five places.
// All ids are invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ghostStack } from '../../../../src/web/deck/view/ghosts';
import { RUNS } from '../helpers/arbitraries';

const MAX_GHOSTS = 5;

// A small id alphabet makes repeats, self ids and loaded ids collide often.
const arbId: fc.Arbitrary<string> = fc.constantFrom(
  'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l',
);

const arbWideId: fc.Arbitrary<string> = fc.oneof(
  arbId,
  fc.string({ minLength: 0, maxLength: 12 }),
);

const arbIds: fc.Arbitrary<readonly string[]> = fc.array(arbWideId, { maxLength: 30 });

const arbLoaded: fc.Arbitrary<ReadonlySet<string>> = fc
  .array(arbWideId, { maxLength: 30 })
  .map((ids) => new Set(ids));

// Reference model: drop self and unknown ids, keep the first occurrence, then cap.
function reference(
  ids: readonly string[],
  selfId: string,
  loaded: ReadonlySet<string>,
): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    if (id === selfId || !loaded.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.slice(0, MAX_GHOSTS);
}

function isSubsequence(small: readonly string[], big: readonly string[]): boolean {
  let i = 0;
  for (const item of big) {
    if (i < small.length && small[i] === item) i += 1;
  }
  return i === small.length;
}

describe('Property 12: ghost stack', () => {
  it('returns at most 5 ids', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        expect(ghostStack(ids, selfId, loaded).length).toBeLessThanOrEqual(MAX_GHOSTS);
      }),
      { numRuns: RUNS },
    );
  });

  it('has no repeated id', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        const result = ghostStack(ids, selfId, loaded);
        expect(new Set(result).size).toBe(result.length);
      }),
      { numRuns: RUNS },
    );
  });

  it('never contains the id of the track it belongs to, even when that id is loaded', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        const withSelf = new Set([...loaded, selfId]);
        const result = ghostStack([...ids, selfId, ...ids], selfId, withSelf);
        expect(result).not.toContain(selfId);
      }),
      { numRuns: RUNS },
    );
  });

  it('contains only ids that are in the loaded set', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        for (const id of ghostStack(ids, selfId, loaded)) {
          expect(loaded.has(id)).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('keeps the order given by the Owner_API', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        expect(isSubsequence(ghostStack(ids, selfId, loaded), ids)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('matches the reference model: first occurrences of known ids, then the cap', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        expect(ghostStack(ids, selfId, loaded)).toEqual(reference(ids, selfId, loaded));
      }),
      { numRuns: RUNS },
    );
  });

  it('does not use up places on unknown ids', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(arbId, { minLength: 1, maxLength: 5 }),
        fc.integer({ min: 0, max: 10 }),
        (known, unknownCount) => {
          const unknown = Array.from({ length: unknownCount }, (_, i) => `unknown-${i}`);
          const loaded = new Set(known);
          const result = ghostStack([...unknown, ...known], 'self', loaded);
          expect(result).toEqual(known);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('does not throw and returns an empty list for an empty input or an empty loaded set', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        expect(ghostStack([], selfId, loaded)).toEqual([]);
        expect(ghostStack(ids, selfId, new Set())).toEqual([]);
      }),
      { numRuns: RUNS },
    );
  });

  it('does not change its input', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        const idsBefore = [...ids];
        const loadedBefore = [...loaded];
        ghostStack(ids, selfId, loaded);
        expect(ids).toEqual(idsBefore);
        expect([...loaded]).toEqual(loadedBefore);
      }),
      { numRuns: RUNS },
    );
  });

  it('is idempotent: running the result through again changes nothing', () => {
    fc.assert(
      fc.property(arbIds, arbWideId, arbLoaded, (ids, selfId, loaded) => {
        const once = ghostStack(ids, selfId, loaded);
        expect(ghostStack(once, selfId, loaded)).toEqual(once);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('ghost stack examples', () => {
  const loaded = new Set(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'self']);

  it('returns the ids in order when all are loaded', () => {
    expect(ghostStack(['a', 'b', 'c'], 'self', loaded)).toEqual(['a', 'b', 'c']);
  });

  it('caps the stack at 5 and keeps the first five', () => {
    expect(ghostStack(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 'self', loaded)).toEqual([
      'a', 'b', 'c', 'd', 'e',
    ]);
  });

  it('removes repeated ids and keeps the first place of each', () => {
    expect(ghostStack(['a', 'b', 'a', 'c', 'b'], 'self', loaded)).toEqual(['a', 'b', 'c']);
  });

  it('removes the id of its own track', () => {
    expect(ghostStack(['a', 'self', 'b'], 'self', loaded)).toEqual(['a', 'b']);
  });

  it('ignores ids that are not loaded', () => {
    expect(ghostStack(['x', 'a', 'y', 'b'], 'self', loaded)).toEqual(['a', 'b']);
  });

  it('returns an empty list for no ghost ids', () => {
    expect(ghostStack([], 'self', loaded)).toEqual([]);
  });
});
