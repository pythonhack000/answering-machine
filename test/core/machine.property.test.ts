import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { StepContext } from '../../src/core/machine/context';
import type { Effect } from '../../src/core/machine/effects';
import type { CallEvent } from '../../src/core/machine/events';
import { initialState } from '../../src/core/machine/state';
import { step } from '../../src/core/machine/step';
import { RUNS } from './helpers/fc-runs';
import { checkTrace } from './helpers/invariants';
import { arbCallEvent, arbCtx, arbGuidedRun } from './helpers/machine-arbitraries';
import { ev } from './helpers/machine-fixtures';
import { arbLang } from './helpers/phone-arbitraries';
import { runEvents } from './helpers/run';
import type { Trace } from './helpers/run';

// Properties P-M1 to P-M20 of design 8.4, over guided runs (a named prefix plus random
// events) and over purely random event sequences. Every run goes through `checkTrace`
// (T65), which asserts the invariants that can be decided from one trace: totality,
// serialisability, terminal states, caps, number rules, classify and finish counts,
// verdict-free keys, fallbacks, emergency, quiet hours and heard_before, plus the Haunt
// rules P-H1 to P-H8 that apply on the way. The two properties that compare two runs
// (P-M3 determinism, P-M14 classifier independence) are written out below.
// Failing seeds go into the test as regression cases (tasks.md, property runs).
//
// Refs: US-06.1 to 06.5, US-07.2 to 07.6, US-08.3 to 08.12, US-09.8 to 09.14,
// US-10.4 to 10.6, US-11.1, 11.2, US-12.16.

const PARAMS = { numRuns: RUNS };

// Random events from `start`, with a clock that never goes backwards. Pure random
// events seldom get far, so this complements the guided runs and finds the early
// states that the scripted prefixes skip.
const arbRandomRun = fc
  .tuple(
    arbLang,
    arbCtx,
    fc.array(arbCallEvent, { minLength: 1, maxLength: 40 }),
    fc.array(fc.integer({ min: 0, max: 200_000 }), { minLength: 1, maxLength: 41 }),
  )
  .map(([lang, base, suffix, gaps]) => {
    const events: readonly CallEvent[] = [ev.start(), ...suffix];
    let nowMs = base.nowMs;
    const ctxs: StepContext[] = events.map((_, i) => {
      nowMs += gaps[i % gaps.length] ?? 0;
      return { ...base, nowMs };
    });
    return {
      initial: initialState(lang, base.quietHours),
      events,
      ctxFor: (i: number): StepContext => ctxs[i] ?? base,
    };
  });

function spokenKeys(trace: Trace): string[] {
  const out: string[] = [];
  for (const t of trace) {
    for (const e of t.effects) {
      if (e.tag === 'speak') {
        out.push(e.say.kind === 'template' ? e.say.key : e.say.kind);
      }
    }
  }
  return out;
}

function enteredHaunt(trace: Trace): boolean {
  return trace.some((t) => t.after.tag === 'haunt' || t.before.tag === 'haunt');
}

describe('P-M1 to P-M20, P-H1 to P-H8: every guided run satisfies the trace invariants', () => {
  it('holds over arbGuidedRun', () => {
    fc.assert(
      fc.property(arbGuidedRun, (run) => {
        checkTrace(runEvents(step, run.initial, run.events, run.ctxFor));
      }),
      PARAMS,
    );
  });

  it('holds over random event sequences from start', () => {
    fc.assert(
      fc.property(arbRandomRun, (run) => {
        checkTrace(runEvents(step, run.initial, run.events, run.ctxFor));
      }),
      PARAMS,
    );
  });
});

describe('P-M3: step is deterministic (US-06.5)', () => {
  it('gives deep-equal output for the same state, event and context', () => {
    fc.assert(
      fc.property(arbGuidedRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        for (const t of trace) {
          const again = step(t.before, t.event, t.ctx);
          expect(again.state).toEqual(t.after);
          expect(again.effects).toEqual(t.effects);
        }
      }),
      PARAMS,
    );
  });

  it('does not change its inputs', () => {
    fc.assert(
      fc.property(arbGuidedRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        for (const t of trace) {
          const stateBefore = JSON.stringify(t.before);
          const eventBefore = JSON.stringify(t.event);
          step(t.before, t.event, t.ctx);
          expect(JSON.stringify(t.before)).toBe(stateBefore);
          expect(JSON.stringify(t.event)).toBe(eventBefore);
        }
      }),
      PARAMS,
    );
  });
});

describe('P-M4: terminal states stay terminal (US-06.4, US-10.6)', () => {
  it('returns the same ended state and no effects for any event after the end', () => {
    fc.assert(
      fc.property(arbGuidedRun, fc.array(arbCallEvent, { minLength: 1, maxLength: 10 }), (run, extra) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        const last = trace[trace.length - 1];
        if (last === undefined || last.after.tag !== 'ended') {
          return;
        }
        const ended = last.after;
        for (const e of extra) {
          const r = step(ended, e, last.ctx);
          expect(r.state).toEqual(ended);
          expect(r.effects).toEqual([]);
        }
      }),
      PARAMS,
    );
  });
});

describe('P-M14: the classifier does not change what the machine says (US-11.2)', () => {
  // The assessment on a screening turn is an input to the Haunt switch only. In a run
  // that never enters Haunt, replacing every assessment must leave the spoken lines and
  // every effect unchanged. The comparison is skipped when either run enters Haunt,
  // which is the one allowed dependency (design D11).
  function withAssessment(e: CallEvent, assessment: { kind: 'REAL' | 'SALES' | 'SCAM'; confidence: number } | null): CallEvent {
    if (e.tag !== 'model_turn' || e.turn === null || !('assessment' in e.turn)) {
      return e;
    }
    return { tag: 'model_turn', turn: { ...e.turn, assessment } };
  }

  const arbAssessment = fc.oneof(
    fc.constant(null),
    fc.record({
      kind: fc.constantFrom<'REAL' | 'SALES' | 'SCAM'>('REAL', 'SALES', 'SCAM'),
      confidence: fc.double({ min: 0, max: 1, noNaN: true }).map((x) => x + 0),
    }),
  );

  it('gives the same effects when only the assessments differ and Haunt is never entered', () => {
    fc.assert(
      fc.property(arbGuidedRun, arbAssessment, (run, replacement) => {
        const original = runEvents(step, run.initial, run.events, run.ctxFor);
        const changedEvents = run.events.map((e) => withAssessment(e, replacement));
        const changed = runEvents(step, run.initial, changedEvents, run.ctxFor);
        if (enteredHaunt(original) || enteredHaunt(changed)) {
          return;
        }
        expect(spokenKeys(changed)).toEqual(spokenKeys(original));
        const effectsOf = (t: Trace): Effect[][] => t.map((s) => [...s.effects]);
        expect(effectsOf(changed)).toEqual(effectsOf(original));
      }),
      PARAMS,
    );
  });
});
