import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { step } from '../../src/core/machine/step';
import type { CallState, EndReason } from '../../src/core/machine/state';
import { arbGuidedRun } from './helpers/machine-arbitraries';
import { runEvents } from './helpers/run';

// Reachability of `arbGuidedRun` (design 8.5). Pure random events seldom reach
// `readback`, `keypad` or `haunt`. If the generator stopped reaching them, the Haunt
// and number properties would pass without testing anything. This test fails first.
//
// The run count is fixed at 500 and does not follow FC_RUNS, and the seed is fixed so
// a coverage drop shows up as a stable failure, not as a flaky one. A failure here
// means the generator or the machine changed: fix the prefixes in
// machine-arbitraries.ts, do not lower the list below.
//
// Refs: design 8.5.

const SAMPLE_RUNS = 500;
const SEED = 20261129;

type Tag = CallState['tag'];

const REQUIRED_TAGS: readonly Tag[] = ['readback', 'keypad', 'closing', 'haunt'];

const REQUIRED_END_REASONS: readonly EndReason[] = [
  'completed',
  'hangup',
  'no_message',
  'not_taking_calls',
  'rate_limited',
  'budget_spent',
  'owner_stop',
  'haunt_cap',
];

interface Coverage {
  readonly tags: Map<Tag, number>;
  readonly reasons: Map<EndReason, number>;
}

function collect(): Coverage {
  const tags = new Map<Tag, number>();
  const reasons = new Map<EndReason, number>();
  const runs = fc.sample(arbGuidedRun, { numRuns: SAMPLE_RUNS, seed: SEED });
  expect(runs).toHaveLength(SAMPLE_RUNS);
  for (const run of runs) {
    const trace = runEvents(step, run.initial, run.events, run.ctxFor);
    // Count each state once per run, so one long run cannot hide a rare state.
    const seenTags = new Set<Tag>();
    const seenReasons = new Set<EndReason>();
    for (const t of trace) {
      seenTags.add(t.after.tag);
      if (t.after.tag === 'ended') seenReasons.add(t.after.reason);
    }
    for (const tag of seenTags) tags.set(tag, (tags.get(tag) ?? 0) + 1);
    for (const reason of seenReasons) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return { tags, reasons };
}

function report(counts: ReadonlyMap<string, number>, wanted: readonly string[]): string {
  return wanted.map((k) => `${k}=${counts.get(k) ?? 0}`).join(', ');
}

describe('reachability of arbGuidedRun over 500 runs (design 8.5)', () => {
  const coverage = collect();

  for (const tag of REQUIRED_TAGS) {
    it(`reaches state ${tag} at least once`, () => {
      expect(
        coverage.tags.get(tag) ?? 0,
        `state ${tag} not reached. Counts: ${report(coverage.tags, REQUIRED_TAGS)}`,
      ).toBeGreaterThanOrEqual(1);
    });
  }

  for (const reason of REQUIRED_END_REASONS) {
    it(`reaches ended with reason ${reason} at least once`, () => {
      expect(
        coverage.reasons.get(reason) ?? 0,
        `end reason ${reason} not reached. Counts: ${report(coverage.reasons, REQUIRED_END_REASONS)}`,
      ).toBeGreaterThanOrEqual(1);
    });
  }

  it('reaches ended itself', () => {
    expect(coverage.tags.get('ended') ?? 0).toBeGreaterThanOrEqual(1);
  });
});
