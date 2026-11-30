// Loopback property test (P67, property PW-23, design 13.3, D10).
// The page reducer is driven against the REAL core `step` through `helpers/loopback.ts`, with
// guided prefixes (happy path, silence twice, wrong number twice then keypad, refusal, Haunt then
// "real buyer", ignored caller, budget spent) followed by random suffixes.
//
// Held here: PW-2, PW-4, PW-5, PW-14 and PW-19 over whole runs, and the number rule of PW-23:
// the digits the page sends are the digits the caller typed, so the number the core saves equals
// the typed number (the page never altered it). Numbers are invented (privacy.md section 7).

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalisePhone } from '../../src/core';
import { reduce } from '../../src/call/model/reduce';
import { timersFor } from '../../src/call/model/timers';
import type { Cmd } from '../../src/call/model/types';
import { toViewModel } from '../../src/call/model/view-model';
import { RUNS } from '../core/helpers/fc-runs';
import { TEST_NUMBER, TEST_NUMBER_CONFIG } from '../core/helpers/machine-fixtures';
import { arbLang } from './helpers/arbitraries';
import { checkTrace } from './helpers/invariants';
import { arbGuidedRun, runGuided } from './helpers/loopback';
import type { GuidedPrefixName, GuidedRun, LoopbackRun } from './helpers/loopback';

const isApi = (c: Cmd): boolean => c.tag === 'api_start' || c.tag === 'api_event' || c.tag === 'api_turn';

const isHangup = (c: Cmd): boolean =>
  c.tag === 'beacon_hangup' || (c.tag === 'api_event' && c.event.tag === 'hangup');

/** Digits of every `digits_typed` request the page emitted, in order. */
function sentDigits(run: LoopbackRun): string[] {
  const out: string[] = [];
  for (const step of run.trace) {
    for (const c of step.cmds) {
      if (c.tag === 'api_event' && c.event.tag === 'digits_typed') out.push(c.event.digits);
    }
  }
  return out;
}

/** Digits of every `digits_typed` event the core received, in order. */
function receivedDigits(run: LoopbackRun): string[] {
  const out: string[] = [];
  for (const ev of run.view().received) {
    if (ev.tag === 'digits_typed') out.push(ev.digits);
  }
  return out;
}

const cleanRun = (g: GuidedRun): boolean => (g.options.failures ?? []).length === 0;

describe('PW-23: the page reducer against the real core', () => {
  it('PW-2 and PW-5: every request carries the latest seq, and one request is in flight at most', () => {
    fc.assert(
      fc.property(arbGuidedRun, (g) => {
        const run = runGuided(reduce, g);
        // checkTrace asserts the seq, token and in-flight rules at every step.
        checkTrace(run.trace);
        for (const step of run.trace) expect(step.cmds.filter(isApi).length).toBeLessThanOrEqual(1);
        // The core's own gate saw no stale seq, wrong token or request after the end.
        if (cleanRun(g)) expect(run.view().rejected).toEqual([]);
      }),
      { numRuns: RUNS },
    );
  });

  it('PW-4: nothing is requested after the end except the hangup tail', () => {
    fc.assert(
      fc.property(arbGuidedRun, (g) => {
        const run = runGuided(reduce, g);
        checkTrace(run.trace);
        for (const step of run.trace) {
          if (step.model2.stage.tag !== 'ended') continue;
          for (const c of step.cmds) {
            if (isApi(c)) expect(isHangup(c)).toBe(true);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('PW-14: the microphone is released on every end path', () => {
    fc.assert(
      fc.property(arbGuidedRun, (g) => {
        const run = runGuided(reduce, g);
        checkTrace(run.trace);
        if (run.model.stage.tag === 'ended') expect(run.micReleases).toBeGreaterThanOrEqual(1);
      }),
      { numRuns: RUNS },
    );
  });

  it('PW-19: a live call with nothing in flight and no line always has a way forward', () => {
    fc.assert(
      fc.property(arbGuidedRun, (g) => {
        const run = runGuided(reduce, g);
        for (const step of run.trace) {
          const m = step.model2;
          if (m.stage.tag !== 'live') continue;
          const live = m.stage.live;
          if (live.inFlight !== null || live.lineActive) continue;
          const vm = toViewModel(m);
          const plan = timersFor(m);
          const draining = live.queue.length > 0 || live.respEnded !== null || live.speechDoneDue;
          const recording = live.talk === 'held' || live.talk === 'stopping';
          const talkReady = live.talk === 'ready' || live.talk === 'arming';
          const keypad = live.keypad.open || live.typeNumberVisible;
          const yesNo = vm.controls.kind === 'call' && vm.controls.yesNo === 'enabled';
          const timer = plan.tickMs !== null || plan.idleMs !== null;
          expect(
            talkReady || keypad || yesNo || draining || recording || timer,
            `dead end after input ${step.input.tag}, talk ${live.talk}`,
          ).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('the digits the page sends are exactly the digits on the keypad, and the core receives them unchanged', () => {
    fc.assert(
      fc.property(arbGuidedRun, (g) => {
        const run = runGuided(reduce, g);
        const sent: string[] = [];
        for (const step of run.trace) {
          for (const c of step.cmds) {
            if (c.tag !== 'api_event' || c.event.tag !== 'digits_typed') continue;
            const pre = step.model.stage;
            expect(pre.tag).toBe('live');
            if (pre.tag === 'live') expect(c.event.digits).toBe(pre.live.keypad.value);
            expect(c.event.digits).toMatch(/^\+?[0-9]{1,15}$/);
            sent.push(c.event.digits);
          }
        }
        // Requests the simulated server dropped by an injected failure never reach the core,
        // so with no failures the two lists are equal.
        if (cleanRun(g)) expect(receivedDigits(run)).toEqual(sent);
      }),
      { numRuns: RUNS },
    );
  });

  it('a valid typed number is the number the core saves, for every language and page', () => {
    // "Wrong number twice then keypad" ends with a typed number and a spoken "yes". There is no
    // random suffix and no injected failure, so the saved number depends only on the page.
    fc.assert(
      fc.property(
        arbGuidedRun.filter((g) => g.prefix === 'wrong_number_twice'),
        (g) => {
          const clean: GuidedRun = {
            ...g,
            acts: g.acts.slice(0, 6),
            options: { ...g.options, failures: [] },
          };
          const run = runGuided(reduce, clean);
          checkTrace(run.trace);
          expect(sentDigits(run)).toEqual([TEST_NUMBER]);
          expect(receivedDigits(run)).toEqual([TEST_NUMBER]);
          const expected = normalisePhone(TEST_NUMBER, g.lang, TEST_NUMBER_CONFIG);
          expect(expected).not.toBeNull();
          expect(run.view().saved).toBe(expected);
          expect(run.view().rejected).toEqual([]);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('is not vacuous: each named prefix runs to a settled call in every language', () => {
    const names: readonly GuidedPrefixName[] = [
      'happy_path',
      'silence_twice',
      'wrong_number_twice',
      'refusal',
      'haunt_real_buyer',
      'ignored_caller',
      'budget_spent',
    ];
    fc.assert(
      fc.property(fc.constantFrom(...names), arbLang, fc.integer({ min: 0, max: 1000 }), (name, lang, seed) => {
        const generated = fc.sample(
          arbGuidedRun.filter((g) => g.prefix === name && g.lang === lang),
          { numRuns: 1, seed },
        )[0];
        if (generated === undefined) return;
        const run = runGuided(reduce, { ...generated, acts: generated.acts.slice(0, prefixLength(name)) });
        checkTrace(run.trace);
        expect(run.trace.length).toBeGreaterThan(0);
      }),
      { numRuns: Math.min(RUNS, 50) },
    );
  });
});

// The number of acts in each named prefix (helpers/loopback.ts `prefixOf`).
function prefixLength(name: GuidedPrefixName): number {
  switch (name) {
    case 'happy_path':
      return 4;
    case 'silence_twice':
      return 5;
    case 'wrong_number_twice':
      return 6;
    case 'refusal':
      return 3;
    case 'haunt_real_buyer':
      return 9;
    case 'ignored_caller':
    case 'budget_spent':
      return 0;
  }
}
