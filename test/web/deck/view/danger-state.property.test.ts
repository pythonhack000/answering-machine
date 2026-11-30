// Property 9: Danger state is SCAM if and only if the kind is SCAM (Requirements 6.1, 6.13).
//
// `dangerStateOf(kind, trackStatus)` takes the brief kind, or `null` when there is no
// brief (a live or classifying track, or no selection), and the track status, or `null`
// when no track is selected. It returns `real`, `sales` or `scam`, the value the shell
// sets as `data-state` on the body.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Brief } from '../../../../src/core';
import type { TrackStatus } from '../../../../src/shared/api';
import { dangerStateOf } from '../../../../src/web/deck/view/danger-state';
import { RUNS } from '../helpers/arbitraries';

const arbKind: fc.Arbitrary<Brief['kind'] | null> = fc.constantFrom<Brief['kind'] | null>(
  'REAL',
  'SALES',
  'SCAM',
  'UNCLASSIFIED',
  null,
);

const arbStatus: fc.Arbitrary<TrackStatus | null> = fc.constantFrom<TrackStatus | null>(
  'live',
  'classifying',
  'done',
  null,
);

describe('Property 9: danger state is SCAM if and only if the kind is SCAM', () => {
  it('returns scam exactly when the kind is SCAM, whatever the track status', () => {
    fc.assert(
      fc.property(arbKind, arbStatus, (kind, status) => {
        expect(dangerStateOf(kind, status) === 'scam').toBe(kind === 'SCAM');
      }),
      { numRuns: RUNS },
    );
  });

  it('always returns one of real, sales or scam', () => {
    fc.assert(
      fc.property(arbKind, arbStatus, (kind, status) => {
        expect(['real', 'sales', 'scam']).toContain(dangerStateOf(kind, status));
      }),
      { numRuns: RUNS },
    );
  });

  it('returns sales for a finished SALES track', () => {
    expect(dangerStateOf('SALES', 'done')).toBe('sales');
  });

  it('returns real for REAL and UNCLASSIFIED whatever the status', () => {
    fc.assert(
      fc.property(fc.constantFrom<Brief['kind']>('REAL', 'UNCLASSIFIED'), arbStatus, (kind, status) => {
        expect(dangerStateOf(kind, status)).toBe('real');
      }),
      { numRuns: RUNS },
    );
  });

  it('gives the same answer when called twice with the same input', () => {
    fc.assert(
      fc.property(arbKind, arbStatus, (kind, status) => {
        expect(dangerStateOf(kind, status)).toBe(dangerStateOf(kind, status));
      }),
      { numRuns: RUNS },
    );
  });
});

describe('dangerStateOf examples', () => {
  it('a live track, which has no brief yet, is real', () => {
    expect(dangerStateOf(null, 'live')).toBe('real');
  });

  it('a classifying track, which has no brief yet, is real', () => {
    expect(dangerStateOf(null, 'classifying')).toBe('real');
  });

  it('an UNCLASSIFIED brief is real', () => {
    expect(dangerStateOf('UNCLASSIFIED', 'done')).toBe('real');
  });

  it('no selection is real', () => {
    expect(dangerStateOf(null, null)).toBe('real');
  });

  it('a REAL brief is real', () => {
    expect(dangerStateOf('REAL', 'done')).toBe('real');
  });

  it('a SALES brief is sales', () => {
    expect(dangerStateOf('SALES', 'done')).toBe('sales');
  });

  it('a SCAM brief is scam', () => {
    expect(dangerStateOf('SCAM', 'done')).toBe('scam');
  });
});
