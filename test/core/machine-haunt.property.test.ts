import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../../src/core/limits';
import type { StepContext } from '../../src/core/machine/context';
import type { Effect } from '../../src/core/machine/effects';
import type { CallEvent } from '../../src/core/machine/events';
import { pickStall } from '../../src/core/machine/fallback';
import { hauntElapsedMs } from '../../src/core/machine/haunt';
import type { CallState } from '../../src/core/machine/state';
import { step } from '../../src/core/machine/step';
import { filterHauntOutput } from '../../src/core/text/haunt-filter';
import { PHRASES } from '../../src/core/text/phrases';
import { shapeTurn } from '../../src/core/text/shape-turn';
import type { HauntMove, ScreeningTurn } from '../../src/core/turn/schema';
import type { E164, Lang } from '../../src/core/types';
import { RUNS } from './helpers/fc-runs';
import { checkTrace } from './helpers/invariants';
import {
  arbCallEvent,
  arbCtx,
  arbGuidedRun,
  arbHauntTurn,
  arbScreeningTurn,
} from './helpers/machine-arbitraries';
import type { GuidedRun } from './helpers/machine-arbitraries';
import { defaultCtx, ev, stateAt, TEST_NUMBER } from './helpers/machine-fixtures';
import { arbLang } from './helpers/phone-arbitraries';
import { runEvents } from './helpers/run';
import type { Trace } from './helpers/run';

// Properties P-H1 to P-H9 and P-H11 of design 8.4 (P-H10 is the filter property in
// haunt-filter.property.test.ts). Machine properties that feed `checkTrace` live in
// machine.property.test.ts. Here each Haunt rule gets its own targeted property.
//
// Pure random events and the guided prefixes seldom sit in `haunt` for long, so most
// properties build a `haunt` state directly with `stateAt` and drive it with random
// events and a clock that starts at `startedAtMs`. That keeps them from passing
// vacuously. T80 (reachability) separately checks that `arbGuidedRun` reaches Haunt.
//
// Refs: US-12.1 to 12.18.

const PARAMS = { numRuns: RUNS };
const CAP = DEFAULT_LIMITS.hauntCapMs;
const STALLS = DEFAULT_LIMITS.stallCount;

// ---------------------------------------------------------------------------
// Generators local to this file
// ---------------------------------------------------------------------------

const HAUNT_MOVES: readonly HauntMove[] = [
  'mishear',
  'ask_repeat',
  'wander',
  'irrelevant_question',
  'almost_code',
  'spooky',
  'narrate',
  'start_over',
];

interface HauntInit {
  readonly lang: Lang;
  readonly startedAtMs: number;
  readonly phase: 'speaking' | 'listening' | 'thinking';
  readonly lastMove: HauntMove | null;
  readonly lastStall: number | null;
  readonly invalidInTurn: 0 | 1;
  readonly aiOff: boolean;
  readonly questionsAsked: number;
  readonly callerTurns: number;
  readonly typedNumber: E164 | null;
  readonly hauntDropped: boolean;
  readonly quietHours: boolean;
}

const arbHauntInit: fc.Arbitrary<HauntInit> = fc.record({
  lang: arbLang,
  startedAtMs: fc.integer({ min: 0, max: 100_000 }),
  phase: fc.constantFrom<'speaking' | 'listening' | 'thinking'>('speaking', 'listening', 'thinking'),
  lastMove: fc.constantFrom<HauntMove | null>(null, ...HAUNT_MOVES),
  lastStall: fc.option(fc.integer({ min: 0, max: STALLS - 1 }), { nil: null }),
  invalidInTurn: fc.constantFrom<0 | 1>(0, 1),
  aiOff: fc.boolean(),
  questionsAsked: fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
  callerTurns: fc.integer({ min: 1, max: 6 }),
  typedNumber: fc.constantFrom<E164 | null>(null, TEST_NUMBER),
  hauntDropped: fc.boolean(),
  quietHours: fc.boolean(),
});

function hauntState(i: HauntInit): CallState {
  return stateAt(
    'haunt',
    {
      lang: i.lang,
      aiOff: i.aiOff,
      questionsAsked: i.questionsAsked,
      callerTurns: i.callerTurns,
      typedNumber: i.typedNumber,
      hauntDropped: i.hauntDropped,
      quietHours: i.quietHours,
    },
    {
      startedAtMs: i.startedAtMs,
      phase: i.phase,
      lastMove: i.lastMove,
      lastStall: i.lastStall,
      hauntInvalidInTurn: i.invalidInTurn,
    },
  );
}

// Gaps between steps. Mostly small, sometimes past the whole 10 minute cap.
const arbGapMs: fc.Arbitrary<number> = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 5_000 }) },
  { weight: 2, arbitrary: fc.integer({ min: 5_000, max: 120_000 }) },
  { weight: 1, arbitrary: fc.integer({ min: 300_000, max: 700_000 }) },
);

interface HauntRun {
  readonly initial: CallState;
  readonly events: readonly CallEvent[];
  readonly ctxFor: (i: number) => StepContext;
}

// A run that starts inside Haunt, with a clock that starts at `startedAtMs` and never
// goes backwards.
const arbHauntRun: fc.Arbitrary<HauntRun> = fc
  .tuple(
    arbHauntInit,
    arbCtx,
    fc.array(arbCallEvent, { minLength: 1, maxLength: 30 }),
    fc.array(arbGapMs, { minLength: 1, maxLength: 30 }),
  )
  .map(([init, base, events, gaps]): HauntRun => {
    let nowMs = init.startedAtMs;
    const ctxs: StepContext[] = events.map((_, i) => {
      nowMs += gaps[i % gaps.length] ?? 0;
      return { ...base, nowMs };
    });
    return {
      initial: hauntState(init),
      events,
      ctxFor: (i: number): StepContext => ctxs[i] ?? { ...base, nowMs },
    };
  });

// A context that makes Haunt as easy to enter as the rules allow, so a "never"
// property cannot pass just because the owner's policy was off.
const arbEagerCtx: fc.Arbitrary<StepContext> = arbCtx.map(
  (c): StepContext => ({ ...c, rule: 'haunt', haunt: { enabled: true } }),
);
const arbAnyCtx: fc.Arbitrary<StepContext> = fc.oneof(arbCtx, arbEagerCtx);

const SCAM_TURN: ScreeningTurn = {
  text: 'Which bank is this?',
  done: false,
  haveName: false,
  haveReason: false,
  intent: 'ask',
  claimsReal: false,
  assessment: { kind: 'SCAM', confidence: 0.99 },
};

// Events that can start Haunt, mixed with every other event.
const arbEntryEvent: fc.Arbitrary<CallEvent> = fc.oneof(
  { weight: 4, arbitrary: arbCallEvent },
  { weight: 2, arbitrary: fc.constant(ev.ownerHaunt()) },
  { weight: 2, arbitrary: fc.constant(ev.modelTurn(SCAM_TURN)) },
);

type Tag = CallState['tag'];
const NON_HAUNT_TAGS: readonly Tag[] = [
  'idle',
  'greeting',
  'listening',
  'thinking',
  'asking',
  'ask_number',
  'readback',
  'keypad',
  'closing',
  'ended',
];
// Where the entry rules allow Haunt to start (design 5.6).
const ENTRY_TAGS: readonly Tag[] = ['listening', 'thinking', 'asking', 'ask_number', 'readback', 'keypad'];
const NO_ENTRY_TAGS: readonly Tag[] = ['idle', 'greeting', 'closing', 'ended'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function isSpeak(e: Effect): e is Extract<Effect, { tag: 'speak' }> {
  return e.tag === 'speak';
}

function hasTemplate(effects: readonly Effect[], key: string): boolean {
  return effects.some((e) => isSpeak(e) && e.say.kind === 'template' && e.say.key === key);
}

function effectTags(effects: readonly Effect[]): string[] {
  return effects.map((e) => e.tag);
}

function finishOf(effects: readonly Effect[]): Extract<Effect, { tag: 'finish' }> | undefined {
  for (const e of effects) {
    if (e.tag === 'finish') return e;
  }
  return undefined;
}

// Steps whose state before the step is `haunt`, plus steps that enter it.
function hauntSteps(trace: Trace): Trace {
  return trace.filter((t) => t.before.tag === 'haunt' || t.after.tag === 'haunt');
}

// ---------------------------------------------------------------------------
// P-H1 never early
// ---------------------------------------------------------------------------

describe('P-H1: Haunt never starts before a question has been asked (US-12.1)', () => {
  it('stays out of haunt for every event and context while questionsAsked is 0', () => {
    fc.assert(
      fc.property(fc.constantFrom(...NON_HAUNT_TAGS), arbEntryEvent, arbAnyCtx, (tag, event, ctx) => {
        const r = step(stateAt(tag, { questionsAsked: 0 }), event, ctx);
        expect(r.state.tag).not.toBe('haunt');
      }),
      PARAMS,
    );
  });

  it('stays out of haunt from idle, greeting, closing and ended, however many questions were asked', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NO_ENTRY_TAGS),
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbEntryEvent,
        arbAnyCtx,
        (tag, asked, event, ctx) => {
          const r = step(stateAt(tag, { questionsAsked: asked }), event, ctx);
          expect(r.state.tag).not.toBe('haunt');
        },
      ),
      PARAMS,
    );
  });

  it('enters haunt only from a screening state that had at least one question', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...NON_HAUNT_TAGS),
        fc.integer({ min: 0, max: DEFAULT_LIMITS.questionCap }),
        arbEntryEvent,
        arbAnyCtx,
        (tag, asked, event, ctx) => {
          const before = stateAt(tag, { questionsAsked: asked });
          const r = step(before, event, ctx);
          if (r.state.tag === 'haunt') {
            expect(asked).toBeGreaterThanOrEqual(1);
            expect(ENTRY_TAGS).toContain(tag);
          }
        },
      ),
      PARAMS,
    );
  });

  it('holds on every step of every guided run', () => {
    fc.assert(
      fc.property(arbGuidedRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        checkTrace(trace);
        for (const t of trace) {
          if (t.after.tag === 'haunt') {
            expect(t.after.data.questionsAsked).toBeGreaterThanOrEqual(1);
          }
        }
      }),
      PARAMS,
    );
  });
});

// ---------------------------------------------------------------------------
// P-H2 only by rule
// ---------------------------------------------------------------------------

function withoutHauntRule(run: GuidedRun): GuidedRun {
  const ctxs = run.ctxs.map((c): StepContext => ({ ...c, rule: 'answer', haunt: { enabled: false } }));
  const last = ctxs[ctxs.length - 1];
  return { ...run, ctxs, ctxFor: (i: number): StepContext => ctxs[i] ?? last ?? defaultCtx() };
}

describe('P-H2: Haunt starts only by rule or by the owner (US-12.2, US-12.3)', () => {
  it('with Haunt disabled and a plain rule, only owner_haunt enters haunt', () => {
    fc.assert(
      fc.property(arbGuidedRun.map(withoutHauntRule), (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        checkTrace(trace);
        for (const t of trace) {
          if (t.before.tag !== 'haunt' && t.after.tag === 'haunt') {
            expect(t.event.tag).toBe('owner_haunt');
          }
        }
      }),
      PARAMS,
    );
  });

  it('a SCAM assessment of any confidence does nothing while Haunt is disabled', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Tag>(...ENTRY_TAGS),
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbScreeningTurn,
        fc.double({ min: 0, max: 1, noNaN: true }).map((x) => x + 0),
        fc.constantFrom<StepContext['rule']>('answer', 'not_now', 'ignore', 'never'),
        arbCtx,
        (tag, asked, turn, confidence, rule, base) => {
          const ctx: StepContext = { ...base, rule, haunt: { enabled: false } };
          const event = ev.modelTurn({ ...turn, assessment: { kind: 'SCAM', confidence } });
          const r = step(stateAt(tag, { questionsAsked: asked }), event, ctx);
          expect(r.state.tag).not.toBe('haunt');
        },
      ),
      PARAMS,
    );
  });

  it('a SCAM assessment below the threshold does not start Haunt even when enabled', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbScreeningTurn,
        fc.double({ min: 0, max: 0.8499, noNaN: true }).map((x) => x + 0),
        fc.constantFrom<StepContext['rule']>('answer', 'not_now'),
        arbCtx,
        (asked, turn, confidence, rule, base) => {
          const ctx: StepContext = { ...base, rule, haunt: { enabled: true } };
          const event = ev.modelTurn({ ...turn, assessment: { kind: 'SCAM', confidence } });
          const r = step(stateAt('thinking', { questionsAsked: asked }), event, ctx);
          expect(r.state.tag).not.toBe('haunt');
        },
      ),
      PARAMS,
    );
  });

  it('a non-SCAM assessment does not start Haunt even when enabled and confident', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbScreeningTurn,
        fc.constantFrom<'REAL' | 'SALES'>('REAL', 'SALES'),
        arbCtx,
        (asked, turn, kind, base) => {
          const ctx: StepContext = { ...base, rule: 'answer', haunt: { enabled: true } };
          const event = ev.modelTurn({ ...turn, assessment: { kind, confidence: 1 } });
          const r = step(stateAt('thinking', { questionsAsked: asked }), event, ctx);
          expect(r.state.tag).not.toBe('haunt');
        },
      ),
      PARAMS,
    );
  });

  it('the owner tap starts Haunt after at least one question, whatever the policy', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Tag>(...ENTRY_TAGS),
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbCtx,
        (tag, asked, base) => {
          const ctx: StepContext = { ...base, rule: 'answer', haunt: { enabled: false } };
          const r = step(stateAt(tag, { questionsAsked: asked }), ev.ownerHaunt(), ctx);
          expect(r.state.tag).toBe('haunt');
          if (r.state.tag === 'haunt') {
            expect(r.state.startedAtMs).toBe(ctx.nowMs);
          }
        },
      ),
      PARAMS,
    );
  });
});

// ---------------------------------------------------------------------------
// P-H3 cap, P-H4 elapsed
// ---------------------------------------------------------------------------

describe('P-H3: the 10 minute cap holds (US-12.7)', () => {
  it('any event at or past the cap ends the call with haunt_end, classify, finish haunt_cap', () => {
    fc.assert(
      fc.property(
        arbHauntInit,
        arbCtx,
        arbCallEvent.filter((e) => e.tag !== 'hangup'),
        fc.integer({ min: 0, max: 2_000_000 }),
        (init, base, event, over) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + CAP + over };
          const r = step(hauntState(init), event, ctx);
          expect(r.state.tag).toBe('ended');
          if (r.state.tag === 'ended') {
            expect(r.state.reason).toBe('haunt_cap');
          }
          expect(effectTags(r.effects)).toEqual(['speak', 'classify', 'finish']);
          expect(hasTemplate(r.effects, 'haunt_end')).toBe(true);
          const fin = finishOf(r.effects);
          expect(fin?.reason).toBe('haunt_cap');
          expect(fin?.hauntMs).toBe(CAP);
        },
      ),
      PARAMS,
    );
  });

  it('no event before the cap ends the call with haunt_cap', () => {
    fc.assert(
      fc.property(
        arbHauntInit,
        arbCtx,
        arbCallEvent,
        fc.integer({ min: 0, max: CAP - 1 }),
        (init, base, event, offset) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const r = step(hauntState(init), event, ctx);
          if (r.state.tag === 'ended') {
            expect(r.state.reason).not.toBe('haunt_cap');
          }
        },
      ),
      PARAMS,
    );
  });

  it('after every step of a run, no haunt state is at or past the cap, and no total exceeds it', () => {
    fc.assert(
      fc.property(arbHauntRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        checkTrace(trace);
        for (const t of trace) {
          if (t.after.tag === 'haunt') {
            expect(t.ctx.nowMs - t.after.startedAtMs).toBeLessThan(CAP);
          }
          const fin = finishOf(t.effects);
          if (fin !== undefined && fin.hauntMs !== null) {
            expect(fin.hauntMs).toBeGreaterThanOrEqual(0);
            expect(fin.hauntMs).toBeLessThanOrEqual(CAP);
          }
          expect(t.after.data.hauntMs).toBeLessThanOrEqual(CAP);
        }
      }),
      PARAMS,
    );
  });

  it('the first event at or past the cap ends the run, whatever it is', () => {
    fc.assert(
      fc.property(arbHauntRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        const start = run.initial.tag === 'haunt' ? run.initial.startedAtMs : 0;
        for (const t of trace) {
          if (t.before.tag !== 'haunt') break;
          if (t.event.tag !== 'hangup' && t.ctx.nowMs - start >= CAP) {
            expect(t.after.tag).toBe('ended');
            if (t.after.tag === 'ended') {
              expect(t.after.reason).toBe('haunt_cap');
            }
          }
        }
      }),
      PARAMS,
    );
  });
});

describe('P-H4: elapsed time is bounded and depends only on its arguments (US-12.8, US-12.17)', () => {
  const arbMs = fc.integer({ min: -1_000_000, max: 5_000_000 });

  it('is in [0, cap] and equals min(cap, max(0, end - start))', () => {
    fc.assert(
      fc.property(arbMs, arbMs, (start, end) => {
        const e = hauntElapsedMs(start, end);
        expect(e).toBeGreaterThanOrEqual(0);
        expect(e).toBeLessThanOrEqual(CAP);
        expect(e).toBe(Math.min(CAP, Math.max(0, end - start)));
      }),
      PARAMS,
    );
  });

  it('is monotonic in the end time', () => {
    fc.assert(
      fc.property(arbMs, arbMs, arbMs, (start, a, b) => {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        expect(hauntElapsedMs(start, lo)).toBeLessThanOrEqual(hauntElapsedMs(start, hi));
      }),
      PARAMS,
    );
  });

  it('is 0 when the end is not after the start, and honours a custom cap', () => {
    fc.assert(
      fc.property(arbMs, fc.integer({ min: 0, max: 1_000_000 }), fc.integer({ min: 0, max: 2_000_000 }), (start, back, capMs) => {
        expect(hauntElapsedMs(start, start - back)).toBe(0);
        expect(hauntElapsedMs(start, start + 5_000_000, capMs)).toBe(capMs);
      }),
      PARAMS,
    );
  });

  it('gives the same answer when called again, whatever was computed in between', () => {
    fc.assert(
      fc.property(arbMs, arbMs, arbMs, arbMs, (s1, e1, s2, e2) => {
        const first = hauntElapsedMs(s1, e1);
        hauntElapsedMs(s2, e2);
        expect(hauntElapsedMs(s1, e1)).toBe(first);
      }),
      PARAMS,
    );
  });

  it('owner_stop and hangup report the elapsed time from the stored start', () => {
    fc.assert(
      fc.property(
        arbHauntInit,
        arbCtx,
        fc.integer({ min: 0, max: CAP - 1 }),
        fc.constantFrom<CallEvent>(ev.ownerStop(), ev.hangup()),
        (init, base, offset, event) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const r = step(hauntState(init), event, ctx);
          expect(r.state.tag).toBe('ended');
          const fin = finishOf(r.effects);
          expect(fin?.hauntMs).toBe(hauntElapsedMs(init.startedAtMs, ctx.nowMs));
          if (event.tag === 'hangup') {
            expect(r.effects.some(isSpeak)).toBe(false);
          } else {
            expect(hasTemplate(r.effects, 'haunt_end')).toBe(true);
          }
        },
      ),
      PARAMS,
    );
  });
});

// ---------------------------------------------------------------------------
// P-H5 no data effects
// ---------------------------------------------------------------------------

describe('P-H5: Haunt never saves, reads back or asks for data (US-12.6)', () => {
  it('emits no data effect and changes no number on any step that starts in haunt', () => {
    fc.assert(
      fc.property(arbHauntRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        checkTrace(trace);
        for (const t of trace) {
          if (t.before.tag !== 'haunt') continue;
          for (const e of t.effects) {
            expect(e.tag).not.toBe('save_number');
            expect(e.tag).not.toBe('readback');
            expect(e.tag).not.toBe('show_keypad');
          }
          for (const key of ['ask_number', 'readback', 'readback_retry', 'heard_before']) {
            expect(hasTemplate(t.effects, key)).toBe(false);
          }
          expect(t.after.data.confirmedNumber).toBe(t.before.data.confirmedNumber);
          expect(t.after.data.heardNumber).toBe(t.before.data.heardNumber);
          expect(t.after.data.typedNumber).toBe(t.before.data.typedNumber);
          expect(t.after.data.numberRefused).toBe(t.before.data.numberRefused);
        }
      }),
      PARAMS,
    );
  });

  it('digits typed during haunt are ignored with no effects', () => {
    fc.assert(
      fc.property(
        arbHauntInit,
        arbCtx,
        fc.constantFrom('+992900000000', '992900000000', '123', 'abc'),
        fc.integer({ min: 0, max: CAP - 1 }),
        (init, base, digits, offset) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const before = hauntState(init);
          const r = step(before, ev.digitsTyped(digits), ctx);
          expect(r.state).toEqual(before);
          expect(r.effects).toEqual([]);
        },
      ),
      PARAMS,
    );
  });

  it('no first Haunt line is data: it is a single stall template', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Tag>(...ENTRY_TAGS),
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbLang,
        arbCtx,
        (tag, asked, lang, base) => {
          const r = step(stateAt(tag, { questionsAsked: asked, lang }), ev.ownerHaunt(), base);
          expect(r.state.tag).toBe('haunt');
          expect(r.effects).toHaveLength(1);
          const only = r.effects[0];
          expect(only !== undefined && isSpeak(only) && only.say.kind === 'stall').toBe(true);
        },
      ),
      PARAMS,
    );
  });
});

// ---------------------------------------------------------------------------
// P-H6 drop-back
// ---------------------------------------------------------------------------

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

// Every "I am real" and distress phrase of every language. Callers mix languages, so a
// phrase counts whatever language the call is in.
const DROP_PHRASES: readonly string[] = LANGS.flatMap((l) => [...PHRASES[l].real, ...PHRASES[l].distress]);

// Lines that match none of the lists, to keep "always drop back" from passing.
const NEUTRAL_LINES: readonly string[] = [
  'Is it raining where you are',
  'Tell me the code from the sms',
  'Скажите код из смс',
  'Рақамро гӯед',
  'hello hello',
  'what is this about',
];

const LEADS: readonly string[] = ['', 'Hello, ', 'Well... ', 'Привет. ', 'Ин, '];
const TAILS: readonly string[] = ['', '.', '!', '!!', '?', ' please', ', пожалуйста', ' ...'];
const SEPARATORS: readonly string[] = [' ', ', ', '. ', '! ', '? ', ' - ', '... ', '; ', ': ', '\u00a0'];

function mangleCase(text: string, mask: readonly boolean[]): string {
  return Array.from(text)
    .map((ch, i) => ((mask[i % mask.length] ?? false) ? ch.toUpperCase() : ch.toLowerCase()))
    .join('');
}

// A phrase with random letter case, random punctuation between the words, and random
// surrounding text.
const arbDropTranscript: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom(...DROP_PHRASES),
    fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }),
    fc.array(fc.constantFrom(...SEPARATORS), { minLength: 1, maxLength: 6 }),
    fc.constantFrom(...LEADS),
    fc.constantFrom(...TAILS),
  )
  .map(([phrase, mask, seps, lead, tail]) => {
    const words = phrase.split(' ');
    let joined = words[0] ?? '';
    for (let i = 1; i < words.length; i += 1) {
      joined += (seps[i % seps.length] ?? ' ') + (words[i] ?? '');
    }
    return `${lead}${mangleCase(joined, mask)}${tail}`;
  });

function expectDropBack(before: CallState, after: CallState, effects: readonly Effect[]): void {
  expect(after.tag).toBe('asking');
  expect(after.data.hauntDropped).toBe(true);
  expect(after.data.flags).toContain('caller_said_real_while_haunted');
  expect(after.data.questionsAsked).toBe(before.data.questionsAsked);
  expect(after.data.audioMs).toBe(before.data.audioMs);
  expect(after.data.lang).toBe(before.data.lang);
  expect(effects.some((e) => e.tag === 'flag_track' && e.reason === 'caller_said_real_while_haunted')).toBe(true);
  expect(hasTemplate(effects, 'haunt_drop')).toBe(true);
  for (const e of effects) {
    expect(e.tag).not.toBe('ask_model');
    expect(e.tag).not.toBe('classify');
    expect(e.tag).not.toBe('finish');
    if (isSpeak(e)) expect(e.counted).toBe(false);
  }
}

describe('P-H6: a real-person or distress claim drops back to screening in the same step (US-12.11 to 12.13)', () => {
  it('drops back for every listed phrase in every language', () => {
    for (const phrase of DROP_PHRASES) {
      for (const lang of LANGS) {
        const before = stateAt('haunt', { lang, questionsAsked: 2, callerTurns: 2 }, { startedAtMs: 0, phase: 'listening' });
        const r = step(before, ev.callerTurn(phrase), defaultCtx({ nowMs: 10_000 }));
        expectDropBack(before, r.state, r.effects);
      }
    }
  });

  it('drops back for any phrase with random case, punctuation and surrounding text', () => {
    fc.assert(
      fc.property(
        arbHauntInit,
        arbCtx,
        arbDropTranscript,
        fc.constantFrom<string | null>(null, 'en', 'ru', 'tg', 'fr'),
        fc.integer({ min: 0, max: 30_000 }),
        fc.integer({ min: 0, max: CAP - 1 }),
        (init, base, transcript, detectedLang, audioMs, offset) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const before = hauntState(init);
          const r = step(before, ev.callerTurn(transcript, { detectedLang, audioMs }), ctx);
          expectDropBack(before, r.state, r.effects);
        },
      ),
      PARAMS,
    );
  });

  it('drops back when the model flags claims_real or distress, and discards its text', () => {
    fc.assert(
      fc.property(
        arbHauntInit,
        arbCtx,
        fc.oneof(
          arbHauntTurn.map((t) => ({ ...t, claimsReal: true })),
          arbHauntTurn.map((t) => ({ ...t, distress: true })),
          arbScreeningTurn.map((t) => ({ ...t, claimsReal: true })),
        ),
        fc.integer({ min: 0, max: CAP - 1 }),
        (init, base, turn, offset) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const before = hauntState(init);
          const r = step(before, ev.modelTurn(turn), ctx);
          expectDropBack(before, r.state, r.effects);
          expect(r.effects.some((e) => isSpeak(e) && e.say.kind === 'generated')).toBe(false);
        },
      ),
      PARAMS,
    );
  });

  it('stays in haunt on a neutral line', () => {
    fc.assert(
      fc.property(
        arbHauntInit,
        arbCtx,
        fc.constantFrom(...NEUTRAL_LINES),
        fc.integer({ min: 0, max: CAP - 1 }),
        (init, base, line, offset) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const r = step(hauntState(init), ev.callerTurn(line), ctx);
          expect(r.state.tag).toBe('haunt');
        },
      ),
      PARAMS,
    );
  });
});

// ---------------------------------------------------------------------------
// P-H7 no second Haunt
// ---------------------------------------------------------------------------

describe('P-H7: no second Haunt after a drop-back unless the owner taps (US-12.15)', () => {
  it('no event except owner_haunt starts Haunt again from a dropped call', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Tag>(...ENTRY_TAGS),
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbEntryEvent.filter((e) => e.tag !== 'owner_haunt'),
        arbEagerCtx,
        (tag, asked, event, ctx) => {
          const before = stateAt(tag, { questionsAsked: asked, hauntDropped: true, hauntEntered: true });
          const r = step(before, event, ctx);
          expect(r.state.tag).not.toBe('haunt');
        },
      ),
      PARAMS,
    );
  });

  it('owner_haunt starts Haunt again from a dropped call', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Tag>(...ENTRY_TAGS),
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbCtx,
        (tag, asked, base) => {
          const before = stateAt(tag, { questionsAsked: asked, hauntDropped: true, hauntEntered: true });
          const r = step(before, ev.ownerHaunt(), base);
          expect(r.state.tag).toBe('haunt');
        },
      ),
      PARAMS,
    );
  });

  it('a confident SCAM turn after a real drop-back stays in screening', () => {
    fc.assert(
      fc.property(
        arbHauntInit,
        arbEagerCtx,
        fc.constantFrom(...DROP_PHRASES),
        fc.array(fc.integer({ min: 0, max: 5_000 }), { minLength: 8, maxLength: 8 }),
        (init, base, phrase, gaps) => {
          const events: readonly CallEvent[] = [
            ev.callerTurn(phrase),
            ev.speechDone(),
            ev.callerTurn('hello'),
            ev.modelTurn(SCAM_TURN),
            ev.speechDone(),
            ev.callerTurn('hello again'),
            ev.modelTurn(SCAM_TURN),
            ev.speechDone(),
          ];
          let nowMs = init.startedAtMs;
          const ctxs = events.map((_, i): StepContext => {
            nowMs += gaps[i % gaps.length] ?? 0;
            return { ...base, nowMs };
          });
          const trace = runEvents(
            step,
            hauntState({ ...init, hauntDropped: false, aiOff: false, startedAtMs: init.startedAtMs }),
            events,
            (i) => ctxs[i] ?? base,
          );
          checkTrace(trace);
          const first = trace[0];
          expect(first?.after.tag).toBe('asking');
          for (const t of trace.slice(1)) {
            expect(t.after.tag).not.toBe('haunt');
          }
        },
      ),
      PARAMS,
    );
  });

  it('only owner_haunt enters haunt a second time in any run', () => {
    fc.assert(
      fc.property(arbGuidedRun, arbHauntRun, (guided, hauntRun) => {
        for (const run of [
          { initial: guided.initial, events: guided.events, ctxFor: guided.ctxFor },
          hauntRun,
        ]) {
          const trace = runEvents(step, run.initial, run.events, run.ctxFor);
          checkTrace(trace);
          for (const t of trace) {
            if (t.before.tag !== 'haunt' && t.after.tag === 'haunt' && t.before.data.hauntEntered) {
              expect(t.event.tag).toBe('owner_haunt');
            }
          }
        }
      }),
      PARAMS,
    );
  });
});

// ---------------------------------------------------------------------------
// P-H8 Tajik and AI-off use templates only
// ---------------------------------------------------------------------------

describe('P-H8: Tajik Haunt uses fixed templates only (US-12.18)', () => {
  it('emits no ask_model and no generated line on any haunt step when the call language is tg', () => {
    fc.assert(
      fc.property(
        arbHauntInit.map((i): HauntInit => ({ ...i, lang: 'tg' })),
        arbCtx,
        fc.array(arbCallEvent, { minLength: 1, maxLength: 30 }),
        fc.array(arbGapMs, { minLength: 1, maxLength: 30 }),
        (init, base, events, gaps) => {
          let nowMs = init.startedAtMs;
          const ctxs = events.map((_, i): StepContext => {
            nowMs += gaps[i % gaps.length] ?? 0;
            return { ...base, nowMs };
          });
          const trace = runEvents(step, hauntState(init), events, (i) => ctxs[i] ?? base);
          checkTrace(trace);
          // P-H8 holds while `lang = tg` (design 8.4). After a drop-back the caller may
          // switch language in screening (voice.md), and a later owner tap can re-enter
          // Haunt in that language, where generated lines are allowed. Haunt itself
          // never changes the language, so the language before the step is the one used.
          for (const t of hauntSteps(trace).filter((s) => s.before.data.lang === 'tg')) {
            expect(t.effects.some((e) => e.tag === 'ask_model')).toBe(false);
            expect(t.effects.some((e) => isSpeak(e) && e.say.kind === 'generated')).toBe(false);
          }
        },
      ),
      PARAMS,
    );
  });

  it('answers every caller turn and model turn in tg haunt with a stall template', () => {
    fc.assert(
      fc.property(
        arbHauntInit.map((i): HauntInit => ({ ...i, lang: 'tg' })),
        arbCtx,
        fc.oneof(
          fc.string({ maxLength: 40 }).map((t) => ev.callerTurn(t)),
          arbHauntTurn.map((t) => ev.modelTurn(t)),
          fc.constant(ev.modelNull()),
          fc.constant(ev.silence()),
        ),
        fc.integer({ min: 0, max: CAP - 1 }),
        (init, base, event, offset) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const r = step(hauntState(init), event, ctx);
          expect(r.effects.some((e) => e.tag === 'ask_model')).toBe(false);
          for (const e of r.effects) {
            if (isSpeak(e)) {
              const ok = e.say.kind === 'stall' || (e.say.kind === 'template' && e.say.key === 'haunt_drop');
              expect(ok).toBe(true);
            }
          }
        },
      ),
      PARAMS,
    );
  });

  it('starts tg Haunt with a stall and no model request', () => {
    fc.assert(
      fc.property(
        fc.constantFrom<Tag>(...ENTRY_TAGS),
        fc.integer({ min: 1, max: DEFAULT_LIMITS.questionCap }),
        arbCtx,
        (tag, asked, base) => {
          const r = step(stateAt(tag, { lang: 'tg', questionsAsked: asked }), ev.ownerHaunt(), base);
          expect(r.state.tag).toBe('haunt');
          expect(r.effects.every((e) => isSpeak(e) && e.say.kind === 'stall')).toBe(true);
        },
      ),
      PARAMS,
    );
  });

  it('asks the model for no stall once the AI is off, in any language', () => {
    fc.assert(
      fc.property(arbHauntRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        checkTrace(trace);
        for (const t of hauntSteps(trace)) {
          if (t.before.data.aiOff) {
            expect(t.effects.some((e) => e.tag === 'ask_model')).toBe(false);
          }
        }
      }),
      PARAMS,
    );
  });
});

// ---------------------------------------------------------------------------
// P-H9 stall variety
// ---------------------------------------------------------------------------

describe('P-H9: the stall pick is in range and never repeats the last one (US-12.5)', () => {
  it('pickStall is in [0, count) and differs from last when count > 1', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: -2_000_000_000, max: 2_000_000_000 }),
        fc.integer({ min: 2, max: 60 }),
        fc.option(fc.nat(), { nil: null }),
        (seed, count, rawLast) => {
          const last = rawLast === null ? null : rawLast % count;
          const pick = pickStall(seed, last, count);
          expect(Number.isInteger(pick)).toBe(true);
          expect(pick).toBeGreaterThanOrEqual(0);
          expect(pick).toBeLessThan(count);
          expect(pick).not.toBe(last);
        },
      ),
      PARAMS,
    );
  });

  it('the machine never repeats the previous stall index and stays below stallCount', () => {
    fc.assert(
      fc.property(arbHauntRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        checkTrace(trace);
        for (const t of trace) {
          if (t.before.tag !== 'haunt') continue;
          for (const e of t.effects) {
            if (isSpeak(e) && e.say.kind === 'stall') {
              expect(e.say.index).toBeGreaterThanOrEqual(0);
              expect(e.say.index).toBeLessThan(STALLS);
              if (t.before.lastStall !== null) {
                expect(e.say.index).not.toBe(t.before.lastStall);
              }
            }
          }
        }
      }),
      PARAMS,
    );
  });
});

// ---------------------------------------------------------------------------
// P-H11 generated lines
// ---------------------------------------------------------------------------

function generatedTexts(effects: readonly Effect[]): string[] {
  const out: string[] = [];
  for (const e of effects) {
    if (isSpeak(e) && e.say.kind === 'generated') out.push(e.say.text);
  }
  return out;
}

describe('P-H11: every generated Haunt line passes the filter and the shape rules (US-12.19)', () => {
  const arbModelText = fc.oneof(
    fc.string({ maxLength: 120 }),
    fc.constantFrom(
      'Sorry, the tape is slipping. Could you say that again, slowly?',
      'Your cart is blocked? I do not have a cart.',
      'The code is 123456.',
      'Open www.example.test please.',
      'Nine zero zero is the number.',
      'Write to someone@example.test.',
      '4111 1111 1111 1111',
      'Click, whirr, one moment.',
      '',
    ),
  );

  it('speaks generated text only when it survives shapeTurn(_, 20) and filterHauntOutput unchanged', () => {
    fc.assert(
      fc.property(
        arbHauntInit.filter((i) => i.lang !== 'tg'),
        arbCtx,
        arbHauntTurn,
        arbModelText,
        fc.integer({ min: 0, max: CAP - 1 }),
        (init, base, turn, text, offset) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const withText = { ...turn, claimsReal: false, distress: false, text };
          const r = step(hauntState(init), ev.modelTurn(withText), ctx);
          for (const line of generatedTexts(r.effects)) {
            expect(shapeTurn(line, DEFAULT_LIMITS.hauntTurnMaxWords)).toBe(line);
            expect(filterHauntOutput(line)).not.toBeNull();
            expect(line).not.toMatch(/\d{3}/);
          }
        },
      ),
      PARAMS,
    );
  });

  it('replaces unsafe text with a stall template', () => {
    fc.assert(
      fc.property(
        arbHauntInit.filter((i) => i.lang !== 'tg'),
        arbCtx,
        arbHauntTurn,
        fc.constantFrom(
          'The code is 123456.',
          'Open www.example.test please.',
          'Nine zero zero is the number.',
          'Write to someone@example.test.',
          '4111 1111 1111 1111',
        ),
        fc.integer({ min: 0, max: CAP - 1 }),
        (init, base, turn, text, offset) => {
          const ctx: StepContext = { ...base, nowMs: init.startedAtMs + offset };
          const unsafe = { ...turn, claimsReal: false, distress: false, text };
          const r = step(hauntState(init), ev.modelTurn(unsafe), ctx);
          expect(generatedTexts(r.effects)).toEqual([]);
          expect(r.state.tag).toBe('haunt');
          expect(r.effects.some((e) => isSpeak(e) && e.say.kind === 'stall')).toBe(true);
        },
      ),
      PARAMS,
    );
  });

  it('holds on every haunt step of every run', () => {
    fc.assert(
      fc.property(arbHauntRun, (run) => {
        const trace = runEvents(step, run.initial, run.events, run.ctxFor);
        checkTrace(trace);
        for (const t of trace) {
          if (t.before.tag !== 'haunt') continue;
          for (const line of generatedTexts(t.effects)) {
            expect(shapeTurn(line, DEFAULT_LIMITS.hauntTurnMaxWords)).toBe(line);
            expect(filterHauntOutput(line)).not.toBeNull();
          }
        }
      }),
      PARAMS,
    );
  });
});
