import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BRIEF_KEYS, buildBrief } from '../../src/core/classifier/brief';
import type { Brief, CallFacts } from '../../src/core/classifier/brief';
import type { Classification, ParseError } from '../../src/core/classifier/schema';
import type { Lang, Result } from '../../src/core/types';
import { arbClassification } from './helpers/classifier-arbitraries';
import { RUNS } from './helpers/fc-runs';
import { arbE164, arbLang } from './helpers/phone-arbitraries';

// Properties P-B1 to P-B8 of design 8.4 (US-14.2, 14.5, 14.7, 14.9, 14.10, 14.13, 14.14).
// Expected values are written here from the requirements, not taken from buildBrief.
// Failing seeds go into the test as regression cases (tasks.md, property runs).

const PARAMS = { numRuns: RUNS };

type Parsed = Result<Classification, ParseError> | 'failed_twice';

const arbParseError: fc.Arbitrary<ParseError> = fc.oneof(
  fc.constant<ParseError>({ code: 'empty' }),
  fc.constant<ParseError>({ code: 'no_json' }),
  fc.constant<ParseError>({ code: 'bad_json' }),
  fc.string({ minLength: 1, maxLength: 20 }).map((field): ParseError => ({ code: 'bad_shape', field })),
  fc.string({ minLength: 1, maxLength: 20 }).map((field): ParseError => ({ code: 'out_of_range', field })),
);

// Anything that is not a usable classification.
const arbFailure: fc.Arbitrary<Parsed> = fc.oneof(
  fc.constant<Parsed>('failed_twice'),
  arbParseError.map((error): Parsed => ({ ok: false, error })),
);

const arbOwnerLang: fc.Arbitrary<Lang> = arbLang;

const arbOk = (ownerLang: Lang): fc.Arbitrary<Parsed> =>
  arbClassification(ownerLang).map((value): Parsed => ({ ok: true, value }));

const arbParsed: fc.Arbitrary<Parsed> = arbOwnerLang.chain((lang) =>
  fc.oneof({ weight: 3, arbitrary: arbOk(lang) }, { weight: 1, arbitrary: arbFailure }),
);

// Facts the machine can produce: a confirmed number and a refusal never coexist, a
// checked message has no confirmed number, and hauntMs exists only for haunted calls.
const arbFacts: fc.Arbitrary<CallFacts> = fc
  .record({
    number: fc.oneof(fc.constant(null), arbE164),
    refused: fc.boolean(),
    callerLang: arbLang,
    haunted: fc.boolean(),
    hauntMs: fc.integer({ min: 0, max: 600_000 }),
    claimedReal: fc.boolean(),
    quietHours: fc.boolean(),
    transcript: fc.string({ maxLength: 200 }),
    source: fc.constantFrom<'call' | 'check_message'>('call', 'check_message'),
  })
  .map((r): CallFacts => {
    const confirmedNumber = r.source === 'check_message' ? null : r.number;
    return {
      confirmedNumber,
      numberRefused: confirmedNumber === null && r.refused,
      callerLang: r.callerLang,
      haunted: r.haunted,
      hauntMs: r.haunted ? r.hauntMs : null,
      claimedRealWhileHaunted: r.haunted && r.claimedReal,
      quietHours: r.quietHours,
      transcript: r.transcript,
      source: r.source,
    };
  });

function expectedPhone(f: CallFacts): Brief['phone'] {
  if (f.source === 'check_message') return { status: 'withheld' };
  if (f.confirmedNumber !== null) return { status: 'confirmed', e164: f.confirmedNumber };
  if (f.numberRefused) return { status: 'refused' };
  return { status: 'withheld' };
}

describe('P-B1 phone comes from CallFacts only', () => {
  it('matches the confirmed, refused or withheld status of the facts', () => {
    fc.assert(
      fc.property(arbParsed, arbFacts, arbOwnerLang, (parsed, facts, owner) => {
        expect(buildBrief(parsed, facts, owner).phone).toEqual(expectedPhone(facts));
      }),
      PARAMS,
    );
  });

  it('ignores the number the model returned', () => {
    fc.assert(
      fc.property(
        arbOwnerLang.chain((lang) => fc.tuple(arbClassification(lang), arbE164, fc.constant(lang))),
        arbFacts,
        ([c, modelNumber, owner], facts) => {
          const withNumber: Parsed = { ok: true, value: { ...c, callbackNumber: modelNumber, numberRefused: false } };
          const withoutNumber: Parsed = { ok: true, value: { ...c, callbackNumber: null } };
          const a = buildBrief(withNumber, facts, owner);
          const b = buildBrief(withoutNumber, facts, owner);
          expect(a.phone).toEqual(expectedPhone(facts));
          expect(a.phone).toEqual(b.phone);
        },
      ),
      PARAMS,
    );
  });
});

describe('P-B2 failure is UNCLASSIFIED with no call back', () => {
  it('never reports REAL or SCAM and never offers a call back', () => {
    fc.assert(
      fc.property(arbFailure, arbFacts, arbOwnerLang, (parsed, facts, owner) => {
        const b = buildBrief(parsed, facts, owner);
        expect(b.kind).toBe('UNCLASSIFIED');
        expect(b.reasonKey).toBe('could_not_classify');
        expect(b.callbackAllowed).toBe(false);
        expect(b.doNotCallBack).toBe(false);
        expect(b.phoneTappable).toBe(false);
        expect(b.reason).toBeNull();
        expect(b.summary).toBeNull();
        expect(b.confidence).toBeNull();
        expect(b.transcript).toBe(facts.transcript);
      }),
      PARAMS,
    );
  });
});

describe('P-B3 SCAM is never callable or tappable', () => {
  it('sets do not call back for every SCAM, whatever the number facts', () => {
    fc.assert(
      fc.property(
        arbOwnerLang.chain((lang) =>
          fc.tuple(
            arbClassification(lang).map((c): Parsed => ({ ok: true, value: { ...c, kind: 'SCAM', callbackNumber: null } })),
            fc.constant(lang),
          ),
        ),
        arbFacts,
        ([parsed, owner], facts) => {
          const b = buildBrief(parsed, facts, owner);
          expect(b.kind).toBe('SCAM');
          expect(b.callbackAllowed).toBe(false);
          expect(b.phoneTappable).toBe(false);
          expect(b.doNotCallBack).toBe(true);
          expect(b.reasonFirst).toBe(true);
        },
      ),
      PARAMS,
    );
  });

  it('holds for any brief of kind SCAM, however it was produced', () => {
    fc.assert(
      fc.property(arbParsed, arbFacts, arbOwnerLang, (parsed, facts, owner) => {
        const b = buildBrief(parsed, facts, owner);
        if (b.kind === 'SCAM') {
          expect(b.callbackAllowed).toBe(false);
          expect(b.phoneTappable).toBe(false);
          expect(b.doNotCallBack).toBe(true);
        }
      }),
      PARAMS,
    );
  });
});

describe('P-B4 transcript marker if and only if tg', () => {
  it('is set exactly when the caller language is tg', () => {
    fc.assert(
      fc.property(arbParsed, arbFacts, arbOwnerLang, (parsed, facts, owner) => {
        const b = buildBrief(parsed, facts, owner);
        expect(b.callerLang).toBe(facts.callerLang);
        expect(b.transcriptMarker).toBe(
          facts.callerLang === 'tg' ? 'auto_transcribed_check_wording' : null,
        );
      }),
      PARAMS,
    );
  });
});

describe('P-B5 quiet hours', () => {
  it('is never urgent and carries no urgent tick during quiet hours', () => {
    fc.assert(
      fc.property(arbParsed, arbFacts, arbOwnerLang, (parsed, facts, owner) => {
        const b = buildBrief(parsed, { ...facts, quietHours: true }, owner);
        expect(b.urgent).toBe(false);
        expect(b.ticks).not.toContain('urgent');
      }),
      PARAMS,
    );
  });

  it('drops only the urgent tick and keeps the others in order', () => {
    fc.assert(
      fc.property(
        arbOwnerLang.chain((lang) => fc.tuple(arbClassification(lang), fc.constant(lang))),
        arbFacts,
        ([c, owner], facts) => {
          const b = buildBrief({ ok: true, value: c }, { ...facts, quietHours: true }, owner);
          expect(b.ticks).toEqual(c.ticks.filter((t) => t !== 'urgent'));
        },
      ),
      PARAMS,
    );
  });

  it('is urgent outside quiet hours exactly when the model gave the urgent tick', () => {
    fc.assert(
      fc.property(
        arbOwnerLang.chain((lang) => fc.tuple(arbClassification(lang), fc.constant(lang))),
        arbFacts,
        ([c, owner], facts) => {
          const b = buildBrief({ ok: true, value: c }, { ...facts, quietHours: false }, owner);
          expect(b.urgent).toBe(c.ticks.includes('urgent'));
          expect(b.ticks).toEqual(c.ticks);
        },
      ),
      PARAMS,
    );
  });
});

describe('P-B6 confidence changes only confidence', () => {
  it('gives briefs equal except for the confidence field', () => {
    fc.assert(
      fc.property(
        arbOwnerLang.chain((lang) =>
          fc.tuple(
            arbClassification(lang),
            fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }).map((x) => x + 0),
            fc.constant(lang),
          ),
        ),
        arbFacts,
        ([c, otherConfidence, owner], facts) => {
          const a = buildBrief({ ok: true, value: c }, facts, owner);
          const b = buildBrief({ ok: true, value: { ...c, confidence: otherConfidence } }, facts, owner);
          expect(a.kind).toBe(c.kind);
          expect(b.kind).toBe(c.kind);
          expect(b.confidence).toBe(otherConfidence);
          expect({ ...a, confidence: 0 }).toEqual({ ...b, confidence: 0 });
        },
      ),
      PARAMS,
    );
  });
});

describe('P-B7 keys within BRIEF_KEYS', () => {
  it('has no key outside the fixed list', () => {
    const allowed: readonly string[] = BRIEF_KEYS;
    fc.assert(
      fc.property(arbParsed, arbFacts, arbOwnerLang, (parsed, facts, owner) => {
        const b = buildBrief(parsed, facts, owner);
        for (const key of Object.keys(b)) {
          expect(allowed).toContain(key);
        }
      }),
      PARAMS,
    );
  });
});

describe('P-B8 serialisable', () => {
  it('survives a JSON round trip unchanged', () => {
    fc.assert(
      fc.property(arbParsed, arbFacts, arbOwnerLang, (parsed, facts, owner) => {
        const b = buildBrief(parsed, facts, owner);
        expect(JSON.parse(JSON.stringify(b))).toEqual(b);
      }),
      PARAMS,
    );
  });

  it('does not change its inputs', () => {
    fc.assert(
      fc.property(arbParsed, arbFacts, arbOwnerLang, (parsed, facts, owner) => {
        const before = JSON.stringify([parsed, facts]);
        buildBrief(parsed, facts, owner);
        expect(JSON.stringify([parsed, facts])).toBe(before);
      }),
      PARAMS,
    );
  });
});
