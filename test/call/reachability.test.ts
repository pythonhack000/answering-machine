// Reachability of `arbGuidedRun` for the call page (P68, design 13.3).
// Pure random inputs seldom reach the read-back, the keypad or a Haunt tick, and a run that never
// ticks would make PW-15 (a tick only under Haunt waiting) pass for nothing. If the generator or
// the reducer changed so that one of these stopped being visited, this test fails first.
//
// The run count is fixed at 500 and does not follow FC_RUNS, and the seed is fixed, so a coverage
// drop shows up as a stable failure and not as a flaky one. A failure here means the generator or
// the page changed: fix the prefixes in helpers/loopback.ts, do not lower the lists below.
//
// Visited means: some step of some run has this value after it. Each value is counted once per
// run, so one long run cannot hide a rare one.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { derivePhase } from '../../src/call/model/derive';
import { reduce } from '../../src/call/model/reduce';
import type { EndScreen } from '../../src/call/model/types';
import { toViewModel } from '../../src/call/model/view-model';
import { arbGuidedRun, runGuided } from './helpers/loopback';

const SAMPLE_RUNS = 500;
const SEED = 20261129;

type EndKind = EndScreen['kind'];

// The phases of design 5.7 that a live call passes through, plus the two screens of 5.9 that
// `derivePhase` does not name: the read-back and the keypad.
type Visit = 'speaking' | 'your_turn' | 'recording' | 'thinking' | 'readback' | 'keypad';

const REQUIRED_VISITS: readonly Visit[] = ['speaking', 'your_turn', 'recording', 'thinking', 'readback', 'keypad'];

const REQUIRED_END_KINDS: readonly EndKind[] = [
  'done',
  'hung_up',
  'not_taking_calls',
  'out_of_tape',
  'rate_limited',
  'unavailable',
  'line_dropped',
];

interface Coverage {
  readonly visits: Map<Visit, number>;
  readonly ends: Map<EndKind, number>;
  /** Runs with at least one `haunt_tick` request emitted by the page. */
  hauntTicks: number;
}

function collect(): Coverage {
  const coverage: Coverage = { visits: new Map(), ends: new Map(), hauntTicks: 0 };
  const runs = fc.sample(arbGuidedRun, { numRuns: SAMPLE_RUNS, seed: SEED });
  expect(runs).toHaveLength(SAMPLE_RUNS);
  for (const g of runs) {
    const run = runGuided(reduce, g);
    const visits = new Set<Visit>();
    const ends = new Set<EndKind>();
    let ticked = false;
    for (const s of run.trace) {
      const phase = derivePhase(s.model2);
      if (phase === 'speaking' || phase === 'your_turn' || phase === 'recording' || phase === 'thinking') {
        visits.add(phase);
      }
      const screen = toViewModel(s.model2).screen.kind;
      if (screen === 'readback' || screen === 'keypad') visits.add(screen);
      if (s.model2.stage.tag === 'ended') ends.add(s.model2.stage.end.kind);
      for (const c of s.cmds) {
        if (c.tag === 'api_event' && c.kind === 'tick') ticked = true;
      }
    }
    for (const v of visits) coverage.visits.set(v, (coverage.visits.get(v) ?? 0) + 1);
    for (const e of ends) coverage.ends.set(e, (coverage.ends.get(e) ?? 0) + 1);
    if (ticked) coverage.hauntTicks += 1;
  }
  return coverage;
}

function report(counts: ReadonlyMap<string, number>, wanted: readonly string[]): string {
  return wanted.map((k) => `${k}=${counts.get(k) ?? 0}`).join(', ');
}

describe('reachability of arbGuidedRun over 500 runs (design 13.3)', () => {
  const coverage = collect();

  for (const visit of REQUIRED_VISITS) {
    it(`visits ${visit} at least once`, () => {
      expect(
        coverage.visits.get(visit) ?? 0,
        `${visit} not visited. Counts: ${report(coverage.visits, REQUIRED_VISITS)}`,
      ).toBeGreaterThanOrEqual(1);
    });
  }

  it('sends at least one Haunt tick', () => {
    expect(coverage.hauntTicks, 'no run sent a haunt_tick, so PW-15 would pass for nothing').toBeGreaterThanOrEqual(1);
  });

  for (const kind of REQUIRED_END_KINDS) {
    it(`reaches the ${kind} end screen at least once`, () => {
      expect(
        coverage.ends.get(kind) ?? 0,
        `end screen ${kind} not reached. Counts: ${report(coverage.ends, REQUIRED_END_KINDS)}`,
      ).toBeGreaterThanOrEqual(1);
    });
  }
});
