// fast-check arbitraries for the state machine properties (design 8.2).
//
// Test-only. Pure random events almost never reach `readback`, `keypad` or `haunt`,
// so `arbGuidedRun` starts from a scripted prefix (a named path through the machine)
// and appends random events. Without the prefixes the Haunt properties would pass
// vacuously. test/core/reachability.test.ts (T80) guards that.
//
// Numbers are invented, in the +992 90 000 0000 style (privacy.md section 7). The
// scripted number is spoken with the plus word, so it is international and the
// result does not depend on the default country config.

import fc from 'fast-check';
import type { ClassKind } from '../../../src/core/classifier/schema';
import { DEFAULT_LIMITS } from '../../../src/core/limits';
import type { StepContext } from '../../../src/core/machine/context';
import type { CallEvent } from '../../../src/core/machine/events';
import { initialState } from '../../../src/core/machine/state';
import type { CallState } from '../../../src/core/machine/state';
import { PHRASES } from '../../../src/core/text/phrases';
import type { HauntMove, HauntTurn, ScreeningTurn } from '../../../src/core/turn/schema';
import type { CallerRule, Lang, TemplateKey } from '../../../src/core/types';
import { ev, TEST_NUMBER, TEST_NUMBER_CONFIG } from './machine-fixtures';
import { arbLang } from './phone-arbitraries';
import { spokenOf } from './spoken';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

// Every phrase the machine matches in code, in every language. Callers mix Tajik and
// Russian, so the pool is not filtered by the call language.
const PHRASE_POOL: readonly string[] = LANGS.flatMap((l) => {
  const p = PHRASES[l];
  return [...p.real, ...p.distress, ...p.emergency, ...p.refusal, ...p.yes, ...p.no, ...p.verdict, ...p.promise];
});

const PLAIN_ANSWERS: readonly string[] = [
  'my name is Aziz and I saw your listing',
  'я звоню по объявлению',
  'ман дар бораи эълон занг задам',
  'what is the mileage',
  'is the price final',
  'that is all',
  'hello',
  'Which company is this',
];

const arbDigitRunText: fc.Arbitrary<string> = fc
  .tuple(
    fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 3, maxLength: 20 }),
    fc.constantFrom('', ' ', '-'),
  )
  .map(([digits, sep]) => digits.join(sep));

const arbPhraseInSentence: fc.Arbitrary<string> = fc
  .tuple(fc.string({ maxLength: 20 }), fc.constantFrom(...PHRASE_POOL), fc.string({ maxLength: 20 }))
  .map(([a, phrase, b]) => `${a} ${phrase} ${b}`);

// A mix of random strings, matched phrases, long digit runs, spoken numbers and
// plain answers. Mostly short, with a rare long one to hit the transcript bounds.
export const arbTranscript: fc.Arbitrary<string> = fc.oneof(
  { weight: 3, arbitrary: fc.string({ maxLength: 80 }) },
  { weight: 2, arbitrary: fc.constantFrom(...PLAIN_ANSWERS) },
  { weight: 3, arbitrary: fc.constantFrom(...PHRASE_POOL) },
  { weight: 3, arbitrary: arbPhraseInSentence },
  { weight: 2, arbitrary: arbDigitRunText },
  { weight: 2, arbitrary: arbLang.map((l) => spokenOf(TEST_NUMBER, l)) },
  { weight: 1, arbitrary: fc.string({ minLength: 1_000, maxLength: 1_500 }) },
  { weight: 1, arbitrary: fc.constant('') },
);

// ---------------------------------------------------------------------------
// Model turns
// ---------------------------------------------------------------------------

const TURN_TEXTS: readonly string[] = [
  'Which company is this?',
  'What is it about, in a few words?',
  'Which branch are you calling from?',
  'Is that for the item in the listing?',
  'Какая это компания?',
  'Дар бораи чӣ занг задед?',
  // Too long for 25 words.
  'Could you please tell me once again and very slowly who exactly you are, which company you call from, what the reason is, and where you got this number?',
  // More than one question mark.
  'Who is calling? What is it about?',
  // Markdown and quotes.
  '**Who** is "calling"? `now`',
  // Digits, URL, email.
  'Call 555 0100 now?',
  'Please open www.example.test and tell me what you see?',
  'Write to someone@example.test please?',
  // Verdict and promise words.
  'Are you a scammer?',
  'He will call you back, is that fine?',
  'It is still available, what else?',
  '',
  '   ',
];

const HAUNT_TEXTS: readonly string[] = [
  'Sorry, the tape is slipping. Could you say that again, slowly?',
  'Your cart is blocked? I do not have a cart.',
  'Click, whirr, one moment.',
  'Is it raining where you are?',
  'The code is, wait, was it on the other tape?',
  // Data the filter must reject.
  'The code is 123456.',
  'Open www.example.test please.',
  'Nine zero zero is the number.',
  'Write to someone@example.test.',
  '4111 1111 1111 1111',
  '',
];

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

// `+ 0` turns -0 into 0, because toEqual tells them apart after a JSON round trip.
const arbConfidence: fc.Arbitrary<number> = fc.oneof(
  fc.double({ min: 0, max: 1, noNaN: true }).map((x) => x + 0),
  fc.constantFrom(0, 0.84, 0.85, 0.86, 0.95, 1),
);

const arbKind: fc.Arbitrary<ClassKind> = fc.constantFrom<ClassKind>('REAL', 'SALES', 'SCAM');

// SCAM is over-weighted and the confidence sits around the 0.85 threshold, so the
// Haunt switch is exercised on both sides.
const arbAssessment: fc.Arbitrary<ScreeningTurn['assessment']> = fc.oneof(
  { weight: 3, arbitrary: fc.constant(null) },
  {
    weight: 3,
    arbitrary: fc.record({ kind: fc.constant<ClassKind>('SCAM'), confidence: arbConfidence }),
  },
  { weight: 1, arbitrary: fc.record({ kind: arbKind, confidence: arbConfidence }) },
);

export const arbScreeningTurn: fc.Arbitrary<ScreeningTurn> = fc.record({
  text: fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom(...TURN_TEXTS) },
    { weight: 1, arbitrary: fc.string({ maxLength: 120 }) },
  ),
  done: fc.boolean(),
  haveName: fc.boolean(),
  haveReason: fc.boolean(),
  intent: fc.constantFrom<ScreeningTurn['intent']>('ask', 'ask', 'ask', 'says_machine', 'cant_answer'),
  claimsReal: fc.boolean(),
  assessment: arbAssessment,
});

export const arbHauntTurn: fc.Arbitrary<HauntTurn> = fc.record({
  text: fc.oneof(
    { weight: 4, arbitrary: fc.constantFrom(...HAUNT_TEXTS) },
    { weight: 1, arbitrary: fc.string({ maxLength: 120 }) },
  ),
  move: fc.constantFrom(...HAUNT_MOVES),
  claimsReal: fc.boolean(),
  distress: fc.boolean(),
});

// Valid screening or Haunt turns, plus null for invalid model output.
export const arbModelTurn: fc.Arbitrary<ScreeningTurn | HauntTurn | null> = fc.oneof(
  { weight: 4, arbitrary: arbScreeningTurn },
  { weight: 3, arbitrary: arbHauntTurn },
  { weight: 2, arbitrary: fc.constant(null) },
);

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const GREETING_KEYS: readonly TemplateKey[] = ['greeting'];

const arbGreeting: fc.Arbitrary<StepContext['greeting']> = fc.oneof(
  { weight: 3, arbitrary: fc.constant<StepContext['greeting']>({ kind: 'standard', key: 'greeting' }) },
  {
    weight: 1,
    arbitrary: fc.constantFrom(...GREETING_KEYS).map((key): StepContext['greeting'] => ({ kind: 'page', key })),
  },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom('Mom, I am in class, I will call after four.', 'Мама, я на уроке.')
      .map((text): StepContext['greeting'] => ({ kind: 'personal', text })),
  },
);

// `answer` dominates so most runs actually take the call. The other rules still
// appear, to cover the not_taking_calls and snoozed paths.
const arbRule: fc.Arbitrary<CallerRule> = fc.oneof(
  { weight: 8, arbitrary: fc.constant<CallerRule>('answer') },
  { weight: 1, arbitrary: fc.constant<CallerRule>('not_now') },
  { weight: 1, arbitrary: fc.constant<CallerRule>('haunt') },
  { weight: 1, arbitrary: fc.constant<CallerRule>('ignore') },
  { weight: 1, arbitrary: fc.constant<CallerRule>('never') },
);

interface CtxBase {
  readonly seed: number;
  readonly rule: CallerRule;
  readonly quietHours: boolean;
  readonly hauntEnabled: boolean;
  readonly deviceFlaggedScam: boolean;
  readonly greeting: StepContext['greeting'];
}

const arbCtxBase: fc.Arbitrary<CtxBase> = fc.record({
  seed: fc.integer({ min: 0, max: 1_000_000 }),
  rule: arbRule,
  quietHours: fc.boolean(),
  hauntEnabled: fc.boolean(),
  deviceFlaggedScam: fc.boolean(),
  greeting: arbGreeting,
});

function makeCtx(base: CtxBase, nowMs: number): StepContext {
  return {
    nowMs,
    seed: base.seed,
    rule: base.rule,
    quietHours: base.quietHours,
    haunt: { enabled: base.hauntEnabled },
    deviceFlaggedScam: base.deviceFlaggedScam,
    greeting: base.greeting,
    numberConfig: TEST_NUMBER_CONFIG,
    limits: DEFAULT_LIMITS,
  };
}

// One random context. Used when a test needs a single step, not a run.
export const arbCtx: fc.Arbitrary<StepContext> = fc
  .tuple(arbCtxBase, fc.integer({ min: 0, max: 2_000_000 }))
  .map(([base, nowMs]) => makeCtx(base, nowMs));

// Gaps between steps. Mostly small, sometimes past the whole 10 minute Haunt cap, so
// the cap is reached from a prefix that has entered Haunt.
const arbGapMs: fc.Arbitrary<number> = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 0, max: 5_000 }) },
  { weight: 2, arbitrary: fc.integer({ min: 5_000, max: 120_000 }) },
  { weight: 1, arbitrary: fc.integer({ min: 300_000, max: 700_000 }) },
);

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

const DETECTED_LANGS: readonly (string | null)[] = [null, null, 'en', 'ru', 'tg', 'fr', 'de'];

const arbDigitsTyped: fc.Arbitrary<string> = fc.oneof(
  { weight: 3, arbitrary: fc.constant(TEST_NUMBER) },
  { weight: 2, arbitrary: fc.constant(TEST_NUMBER.slice(1)) },
  { weight: 2, arbitrary: fc.array(fc.integer({ min: 0, max: 9 }), { maxLength: 18 }).map((d) => d.join('')) },
  { weight: 1, arbitrary: fc.string({ maxLength: 12 }) },
);

// A weighted union of every event tag. The terminal ones (hangup, rate_limited,
// budget_spent) are rare, so runs stay long enough to reach later states.
export const arbCallEvent: fc.Arbitrary<CallEvent> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(ev.start()) },
  { weight: 5, arbitrary: fc.constant(ev.speechDone()) },
  {
    weight: 7,
    arbitrary: fc
      .tuple(arbTranscript, fc.constantFrom(...DETECTED_LANGS), fc.integer({ min: 0, max: 30_000 }))
      .map(([t, detectedLang, audioMs]) => ev.callerTurn(t, { detectedLang, audioMs })),
  },
  { weight: 2, arbitrary: fc.constant(ev.silence()) },
  { weight: 7, arbitrary: arbModelTurn.map((turn) => (turn === null ? ev.modelNull() : ev.modelTurn(turn))) },
  { weight: 1, arbitrary: fc.constant(ev.modelInvalidTwice()) },
  { weight: 3, arbitrary: arbDigitsTyped.map((d) => ev.digitsTyped(d)) },
  { weight: 2, arbitrary: fc.constant(ev.confirmYes()) },
  { weight: 2, arbitrary: fc.constant(ev.confirmNo()) },
  { weight: 1, arbitrary: fc.constant(ev.keypadOpened()) },
  { weight: 1, arbitrary: fc.constant(ev.refusedNumber()) },
  { weight: 1, arbitrary: fc.constant(ev.ownerHaunt()) },
  { weight: 1, arbitrary: fc.constant(ev.ownerStop()) },
  { weight: 1, arbitrary: fc.constant(ev.hauntTick()) },
  { weight: 1, arbitrary: fc.constant(ev.hangup()) },
  { weight: 1, arbitrary: fc.constant(ev.rateLimited()) },
  { weight: 1, arbitrary: fc.constant(ev.budgetSpent()) },
);

// ---------------------------------------------------------------------------
// Guided runs
// ---------------------------------------------------------------------------

export type GuidedPrefixName =
  | 'happy_path'
  | 'silence_twice'
  | 'refused_number'
  | 'double_confirm_no'
  | 'early_typed_digits'
  | 'scam_then_haunt'
  | 'haunt_real_buyer'
  | 'early_hangup';

export const GUIDED_PREFIX_NAMES: readonly GuidedPrefixName[] = [
  'happy_path',
  'silence_twice',
  'refused_number',
  'double_confirm_no',
  'early_typed_digits',
  'scam_then_haunt',
  'haunt_real_buyer',
  'early_hangup',
];

export interface GuidedRun {
  readonly prefix: GuidedPrefixName;
  readonly lang: Lang;
  readonly initial: CallState;
  readonly events: readonly CallEvent[];
  // One context per event. `nowMs` never decreases.
  readonly ctxs: readonly StepContext[];
  // For `runEvents`. Past the end it repeats the last context.
  readonly ctxFor: (i: number) => StepContext;
}

const ASK_TURN: ScreeningTurn = {
  text: 'Which company is this?',
  done: false,
  haveName: false,
  haveReason: false,
  intent: 'ask',
  claimsReal: false,
  assessment: null,
};

const DONE_TURN: ScreeningTurn = {
  text: 'Anything else you want me to pass on?',
  done: true,
  haveName: true,
  haveReason: true,
  intent: 'ask',
  claimsReal: false,
  assessment: null,
};

// Confidence is above the 0.85 threshold, so with `haunt.enabled` it starts Haunt.
const SCAM_TURN: ScreeningTurn = {
  text: 'Which bank is this?',
  done: false,
  haveName: false,
  haveReason: false,
  intent: 'ask',
  claimsReal: false,
  assessment: { kind: 'SCAM', confidence: 0.95 },
};

const HAUNT_STALL_TURN: HauntTurn = {
  text: 'Sorry, the tape is slipping. Could you say that again, slowly?',
  move: 'ask_repeat',
  claimsReal: false,
  distress: false,
};

const FIRST_REAL_PHRASE: Readonly<Record<Lang, string>> = {
  en: PHRASES.en.real[0] ?? 'i am a real buyer',
  ru: PHRASES.ru.real[0] ?? 'я реальный покупатель',
  tg: PHRASES.tg.real[0] ?? 'ман харидори воқеӣ ҳастам',
};

const BEGIN: readonly CallEvent[] = [ev.start(), ev.speechDone()];

function round(text: string, turn: ScreeningTurn): CallEvent[] {
  return [ev.callerTurn(text), ev.modelTurn(turn), ev.speechDone()];
}

// Everything up to the number question: one round, then a model turn that says it has
// enough, then the shell finishes speaking `ask_number`.
function toNumberQuestion(): CallEvent[] {
  return [
    ...round('hello, my name is Aziz', ASK_TURN),
    ev.callerTurn('I saw your listing'),
    ev.modelTurn(DONE_TURN),
    ev.speechDone(),
  ];
}

function prefixEvents(name: GuidedPrefixName, lang: Lang): CallEvent[] {
  const number = spokenOf(TEST_NUMBER, lang);
  switch (name) {
    case 'happy_path':
      return [
        ...BEGIN,
        ...toNumberQuestion(),
        ev.callerTurn(number),
        ev.confirmYes(),
        ev.speechDone(),
      ];
    case 'silence_twice':
      return [...BEGIN, ev.silence(), ev.silence(), ev.speechDone(), ev.callerTurn('hello')];
    case 'refused_number':
      return [...BEGIN, ...toNumberQuestion(), ev.refusedNumber(), ev.speechDone()];
    case 'double_confirm_no':
      return [
        ...BEGIN,
        ...toNumberQuestion(),
        ev.callerTurn(number),
        ev.confirmNo(),
        ev.callerTurn(number),
        ev.confirmNo(),
      ];
    case 'early_typed_digits':
      return [
        ...BEGIN,
        ev.digitsTyped(TEST_NUMBER),
        ...round('hello, my name is Aziz', ASK_TURN),
        ev.callerTurn('I saw your listing'),
        ev.modelTurn(DONE_TURN),
        ev.confirmYes(),
      ];
    case 'scam_then_haunt':
      return [
        ...BEGIN,
        ev.callerTurn('your card is blocked'),
        ev.modelTurn(SCAM_TURN),
        ev.speechDone(),
        ev.callerTurn('tell me the code from the sms'),
        ev.modelTurn(HAUNT_STALL_TURN),
        ev.speechDone(),
      ];
    case 'haunt_real_buyer':
      return [
        ...prefixEvents('scam_then_haunt', lang),
        ev.callerTurn(FIRST_REAL_PHRASE[lang]),
        ev.speechDone(),
      ];
    case 'early_hangup':
      // Hang up after the greeting and before any caller turn. This is the only way
      // to end with `no_message`.
      return [...BEGIN, ev.hangup()];
  }
}

function isHauntPrefix(name: GuidedPrefixName): boolean {
  return name === 'scam_then_haunt' || name === 'haunt_real_buyer';
}

// A scripted prefix followed by 0 to 8 random events. The Haunt prefixes force
// `rule: answer` and `haunt.enabled`, so the high-confidence SCAM turn does switch to
// Haunt. The other prefixes use a random context, so quiet hours, snooze, flagged
// devices and the other rules are still covered.
export const arbGuidedRun: fc.Arbitrary<GuidedRun> = fc
  .tuple(
    fc.constantFrom(...GUIDED_PREFIX_NAMES),
    arbLang,
    arbCtxBase,
    fc.array(arbCallEvent, { maxLength: 8 }),
    fc.array(arbGapMs, { minLength: 1, maxLength: 64 }),
  )
  .map(([prefix, lang, rawBase, suffix, gaps]): GuidedRun => {
    // `early_hangup` needs the call to be taken. Ignore and never end the call at
    // `start`, so the hangup would come too late to give `no_message`.
    const base: CtxBase = isHauntPrefix(prefix)
      ? { ...rawBase, rule: 'answer', hauntEnabled: true }
      : prefix === 'early_hangup'
        ? { ...rawBase, rule: 'answer' }
        : rawBase;
    const events: readonly CallEvent[] = [...prefixEvents(prefix, lang), ...suffix];
    let nowMs = 0;
    const ctxs: StepContext[] = events.map((_, i) => {
      nowMs += gaps[i % gaps.length] ?? 0;
      return makeCtx(base, nowMs);
    });
    const fallback = makeCtx(base, nowMs);
    return {
      prefix,
      lang,
      initial: initialState(lang, base.quietHours),
      events,
      ctxs,
      ctxFor: (i: number): StepContext => ctxs[i] ?? ctxs[ctxs.length - 1] ?? fallback,
    };
  });
