// Properties 2 and 3 (Requirements 2.6, 2.13).
//
// Property 2: the query the deck sends is always one the Owner_API accepts.
// Property 3: filtering by kind is exact, keeps the input order and returns every
// matching track once. Live and classifying tracks have no brief and so no kind
// (Requirements 2.8, 2.9): they appear under "all" only.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { TrackSummary } from '../../../../src/shared/api';
import {
  buildTracksQuery,
  filterByKind,
  type FilterKey,
} from '../../../../src/web/deck/view/track-filter';
import { arbTrackList, arbTrackSummary, RUNS } from '../helpers/arbitraries';

const FILTER_KEYS: readonly FilterKey[] = ['all', 'real', 'sales', 'scam', 'unsorted'];

const KIND_OF: Readonly<Record<FilterKey, string | null>> = {
  all: null,
  real: 'REAL',
  sales: 'SALES',
  scam: 'SCAM',
  unsorted: 'UNCLASSIFIED',
};

const ACCEPTED_KINDS: readonly (string | null)[] = ['REAL', 'SALES', 'SCAM', 'UNCLASSIFIED', null];

const arbFilter: fc.Arbitrary<FilterKey> = fc.constantFrom(...FILTER_KEYS);

// An empty cursor string is left out: whether "" counts as "given" is not fixed by the
// requirements, and the Worker never issues one.
const arbCursor: fc.Arbitrary<string | null> = fc.option(
  fc.string({ minLength: 1, maxLength: 80 }),
  { nil: null },
);

function track(overrides: Partial<TrackSummary>): TrackSummary {
  return {
    id: 'id',
    createdAt: 1_700_000_000_000,
    status: 'done',
    source: 'call',
    page: 'default',
    read: false,
    held: false,
    brief: null,
    flags: [],
    caller: null,
    repeatCount: 1,
    ghostIds: [],
    live: null,
    ...overrides,
  };
}

function matches(t: TrackSummary, filter: FilterKey): boolean {
  if (filter === 'all') return true;
  return t.brief !== null && t.brief.kind === KIND_OF[filter];
}

describe('Property 2: track query is always API-acceptable', () => {
  it('has an accepted kind, a limit from 1 to 100, and a cursor only when one was given', () => {
    fc.assert(
      fc.property(arbFilter, arbCursor, (filter, cursor) => {
        const q = buildTracksQuery(filter, cursor);
        expect(ACCEPTED_KINDS).toContain(q.kind);
        expect(Number.isInteger(q.limit)).toBe(true);
        expect(q.limit).toBeGreaterThanOrEqual(1);
        expect(q.limit).toBeLessThanOrEqual(100);
        if (cursor === null) {
          expect(q.cursor).toBeNull();
        } else {
          expect(q.cursor).toBe(cursor);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('maps each filter to its kind', () => {
    fc.assert(
      fc.property(arbFilter, arbCursor, (filter, cursor) => {
        expect(buildTracksQuery(filter, cursor).kind).toBe(KIND_OF[filter]);
      }),
      { numRuns: RUNS },
    );
  });

  it('keeps the limit inside 1 to 100 for any limit the caller passes', () => {
    fc.assert(
      fc.property(arbFilter, arbCursor, fc.integer({ min: 1, max: 100 }), (filter, cursor, limit) => {
        const q = buildTracksQuery(filter, cursor, limit);
        expect(q.limit).toBeGreaterThanOrEqual(1);
        expect(q.limit).toBeLessThanOrEqual(100);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('Property 3: filtering by kind is exact, order-preserving and complete', () => {
  it('returns only matching tracks, in input order, each matching track once', () => {
    fc.assert(
      fc.property(arbTrackList, arbFilter, (tracks, filter) => {
        const result = filterByKind(tracks, filter);
        const expected = tracks.filter((t) => matches(t, filter));
        // Same objects, same order: exact, ordered and complete in one comparison.
        expect(result.length).toBe(expected.length);
        result.forEach((t, i) => expect(t).toBe(expected[i]));
        // No track appears twice.
        expect(new Set(result.map((t) => t.id)).size).toBe(result.length);
      }),
      { numRuns: RUNS },
    );
  });

  it('"all" returns the whole list, including live and classifying tracks', () => {
    fc.assert(
      fc.property(arbTrackList, (tracks) => {
        const result = filterByKind(tracks, 'all');
        expect(result.length).toBe(tracks.length);
        result.forEach((t, i) => expect(t).toBe(tracks[i]));
      }),
      { numRuns: RUNS },
    );
  });

  it('never returns a live or classifying track for a kind filter', () => {
    fc.assert(
      fc.property(fc.array(arbTrackSummary, { maxLength: 12 }), arbFilter, (tracks, filter) => {
        fc.pre(filter !== 'all');
        for (const t of filterByKind(tracks, filter)) {
          expect(t.status).toBe('done');
          expect(t.brief).not.toBeNull();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('the filters other than "all" never overlap', () => {
    fc.assert(
      fc.property(arbTrackList, (tracks) => {
        const seen = new Set<string>();
        for (const key of FILTER_KEYS.filter((k) => k !== 'all')) {
          for (const t of filterByKind(tracks, key)) {
            expect(seen.has(t.id)).toBe(false);
            seen.add(t.id);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('examples: one per FilterKey', () => {
  const brief = (kind: 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED'): TrackSummary['brief'] => ({
    kind,
    confidence: null,
    reason: null,
    reasonKey: null,
    summary: null,
    callerName: null,
    phone: { status: 'withheld' },
    callerLang: 'en',
    ownerLang: 'en',
    ticks: [],
    urgent: false,
    callbackAllowed: false,
    doNotCallBack: false,
    phoneTappable: false,
    reasonFirst: false,
    transcriptMarker: null,
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
  });

  const tracks: readonly TrackSummary[] = [
    track({ id: 'live', status: 'live' }),
    track({ id: 'real', brief: brief('REAL') }),
    track({ id: 'sorting', status: 'classifying' }),
    track({ id: 'scam', brief: brief('SCAM') }),
    track({ id: 'sales', brief: brief('SALES') }),
    track({ id: 'none', brief: brief('UNCLASSIFIED') }),
    track({ id: 'real2', brief: brief('REAL') }),
  ];
  const ids = (list: readonly TrackSummary[]): string[] => list.map((t) => t.id);

  it('all: every track in order', () => {
    expect(ids(filterByKind(tracks, 'all'))).toEqual([
      'live',
      'real',
      'sorting',
      'scam',
      'sales',
      'none',
      'real2',
    ]);
    expect(buildTracksQuery('all', null)).toMatchObject({ kind: null, cursor: null });
  });

  it('real: REAL tracks only', () => {
    expect(ids(filterByKind(tracks, 'real'))).toEqual(['real', 'real2']);
    expect(buildTracksQuery('real', null).kind).toBe('REAL');
  });

  it('sales: SALES tracks only', () => {
    expect(ids(filterByKind(tracks, 'sales'))).toEqual(['sales']);
    expect(buildTracksQuery('sales', null).kind).toBe('SALES');
  });

  it('scam: SCAM tracks only', () => {
    expect(ids(filterByKind(tracks, 'scam'))).toEqual(['scam']);
    expect(buildTracksQuery('scam', null).kind).toBe('SCAM');
  });

  it('unsorted: UNCLASSIFIED tracks only', () => {
    expect(ids(filterByKind(tracks, 'unsorted'))).toEqual(['none']);
    expect(buildTracksQuery('unsorted', null).kind).toBe('UNCLASSIFIED');
  });

  it('carries a cursor when one is given', () => {
    expect(buildTracksQuery('all', 'abc').cursor).toBe('abc');
  });
});
