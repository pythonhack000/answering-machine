import fc from 'fast-check';
import { describe, it } from 'vitest';
import { chooseNumber } from '../../src/core/phone/choose-number';
import { normalisePhone } from '../../src/core/phone/normalise';
import { RUNS } from './helpers/fc-runs';
import { arbE164, arbJunkString, arbLang, arbMessyNumberInput, arbNumberConfig } from './helpers/phone-arbitraries';

// Properties P-C1 to P-C3 of design 8.4. Expected values come from normalisePhone
// itself, so these properties test the choice, not the normaliser (covered by T23, T24).
// Failing seeds go into the test as regression cases (tasks.md, property runs).

const PARAMS = { numRuns: RUNS };

// Any input a caller or Whisper might produce, or nothing at all.
const arbInput: fc.Arbitrary<string | null> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  { weight: 1, arbitrary: fc.constant('') },
  { weight: 2, arbitrary: arbJunkString },
  { weight: 3, arbitrary: arbMessyNumberInput.map((m) => m.input) },
  { weight: 2, arbitrary: arbE164 },
);

// Input that is certain to be a valid number: international, so any config accepts it.
const arbValidInput: fc.Arbitrary<string> = fc.oneof(arbE164, arbMessyNumberInput.map((m) => m.input));

describe('P-C1: typed wins when it normalises (US-04.1, 04.4)', () => {
  it('returns the normalised typed number with source typed, whatever the transcript is', () => {
    fc.assert(
      fc.property(arbValidInput, arbInput, arbLang, arbNumberConfig, (typed, transcribed, lang, config) => {
        const expected = normalisePhone(typed, lang, config);
        if (expected === null) {
          return true;
        }
        const r = chooseNumber(typed, transcribed, lang, config);
        return r.number === expected && r.source === 'typed';
      }),
      PARAMS,
    );
  });

  it('holds for any typed input that happens to normalise, not only the valid generators', () => {
    fc.assert(
      fc.property(arbInput, arbInput, arbLang, arbNumberConfig, (typed, transcribed, lang, config) => {
        const expected = typed === null ? null : normalisePhone(typed, lang, config);
        if (expected === null) {
          return true;
        }
        const r = chooseNumber(typed, transcribed, lang, config);
        return r.number === expected && r.source === 'typed';
      }),
      PARAMS,
    );
  });
});

describe('P-C2: typed wins when both are valid and differ (US-04.4)', () => {
  it('returns the typed number, not the transcribed one', () => {
    fc.assert(
      fc.property(arbE164, arbE164, arbLang, arbNumberConfig, (typed, heard, lang, config) => {
        fc.pre(typed !== heard);
        const r = chooseNumber(typed, heard, lang, config);
        return r.number === typed && r.source === 'typed';
      }),
      PARAMS,
    );
  });

  it('holds when the transcript is a messy spoken or spaced form of a different number', () => {
    fc.assert(
      fc.property(arbE164, arbMessyNumberInput, arbNumberConfig, (typed, heard, config) => {
        fc.pre(typed !== heard.number);
        const r = chooseNumber(typed, heard.input, heard.lang, config);
        return r.number === typed && r.source === 'typed';
      }),
      PARAMS,
    );
  });
});

describe('P-C3: the result is one of the two normalised inputs or null, never mixed (US-04.5)', () => {
  it('returns normalise(typed), normalise(transcribed) or null, with a matching source', () => {
    fc.assert(
      fc.property(arbInput, arbInput, arbLang, arbNumberConfig, (typed, transcribed, lang, config) => {
        const nTyped = typed === null ? null : normalisePhone(typed, lang, config);
        const nHeard = transcribed === null ? null : normalisePhone(transcribed, lang, config);
        const r = chooseNumber(typed, transcribed, lang, config);

        if (nTyped !== null) {
          return r.number === nTyped && r.source === 'typed';
        }
        if (nHeard !== null) {
          return r.number === nHeard && r.source === 'transcribed';
        }
        return r.number === null && r.source === 'none';
      }),
      PARAMS,
    );
  });

  it('source is none if and only if the number is null', () => {
    fc.assert(
      fc.property(arbInput, arbInput, arbLang, arbNumberConfig, (typed, transcribed, lang, config) => {
        const r = chooseNumber(typed, transcribed, lang, config);
        return (r.source === 'none') === (r.number === null);
      }),
      PARAMS,
    );
  });

  it('does not depend on the other input when typed is invalid', () => {
    fc.assert(
      fc.property(arbJunkString, arbInput, arbLang, arbNumberConfig, (typed, transcribed, lang, config) => {
        fc.pre(normalisePhone(typed, lang, config) === null);
        const withBoth = chooseNumber(typed, transcribed, lang, config);
        const alone = chooseNumber(null, transcribed, lang, config);
        return withBoth.number === alone.number && withBoth.source === alone.source;
      }),
      PARAMS,
    );
  });
});
