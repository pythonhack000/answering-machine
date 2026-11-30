// Property 13: Check-message text validation is total and bounded (Requirements 11.2, 11.12).
//
// Contract assumed from the design (Components and Interfaces, check-message.ts):
//   validateCheckText(raw) => { ok: true, text } | { ok: false, error: 'empty' | 'too_long' }
// It never throws. A success holds the trimmed text, 1 to 4000 characters long. A text that is
// empty after trimming is 'empty'. A trimmed text over 4000 characters is 'too_long'.
// The tests do not fix whether the limit is checked before or after trimming for a text whose
// raw length is over 4000 and whose trimmed length is not, because the requirements do not say.
// All texts are invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { validateCheckText } from '../../../../src/web/deck/view/check-message';
import { RUNS } from '../helpers/arbitraries';

const MAX_CHARS = 4000;

const arbAnyString: fc.Arbitrary<string> = fc.oneof(
  fc.string({ maxLength: 200 }),
  fc.string({ unit: 'binary', maxLength: 200 }),
  fc.constantFrom('', ' ', '\n', '\t', ' \u00a0\u2003 ', '\r\n\r\n'),
);

const arbSpace: fc.Arbitrary<string> = fc
  .array(fc.constantFrom(' ', '\n', '\t', '\r', '\u00a0', '\u2003'), { maxLength: 6 })
  .map((parts) => parts.join(''));

// Text with a visible first and last character, so trim() keeps its length.
const arbCore: fc.Arbitrary<string> = fc
  .tuple(fc.constantFrom('a', 'Z', '7', 'ж', 'қ'), fc.string({ maxLength: 60 }), fc.constantFrom('b', '.', '9', 'я'))
  .map(([first, middle, last]) => `${first}${middle}${last}`);

describe('Property 13: check-message validation', () => {
  it('never throws and returns a well-formed result for any string', () => {
    fc.assert(
      fc.property(arbAnyString, (raw) => {
        const result = validateCheckText(raw);
        if (result.ok) {
          expect(typeof result.text).toBe('string');
        } else {
          expect(['empty', 'too_long']).toContain(result.error);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('a success holds a trimmed text of 1 to 4000 characters', () => {
    fc.assert(
      fc.property(arbAnyString, (raw) => {
        const result = validateCheckText(raw);
        if (!result.ok) return;
        expect(result.text).toBe(result.text.trim());
        expect(result.text.length).toBeGreaterThanOrEqual(1);
        expect(result.text.length).toBeLessThanOrEqual(MAX_CHARS);
      }),
      { numRuns: RUNS },
    );
  });

  it('a success text is the trimmed input', () => {
    fc.assert(
      fc.property(arbSpace, arbCore, arbSpace, (before, core, after) => {
        const result = validateCheckText(`${before}${core}${after}`);
        expect(result).toEqual({ ok: true, text: core });
      }),
      { numRuns: RUNS },
    );
  });

  it('a text that is empty after trimming is empty', () => {
    fc.assert(
      fc.property(arbSpace, (blank) => {
        expect(validateCheckText(blank)).toEqual({ ok: false, error: 'empty' });
      }),
      { numRuns: RUNS },
    );
  });

  it('an error is empty only for blank input and too_long only for long input', () => {
    fc.assert(
      fc.property(arbAnyString, (raw) => {
        const result = validateCheckText(raw);
        if (result.ok) return;
        if (result.error === 'empty') expect(raw.trim()).toBe('');
        else expect(raw.length).toBeGreaterThan(MAX_CHARS);
      }),
      { numRuns: RUNS },
    );
  });

  it('a trimmed text over 4000 characters is too_long, whatever surrounds it', () => {
    fc.assert(
      fc.property(
        arbSpace,
        fc.integer({ min: MAX_CHARS + 1, max: MAX_CHARS + 500 }),
        arbSpace,
        (before, length, after) => {
          const body = 'a'.repeat(length);
          expect(validateCheckText(`${before}${body}${after}`)).toEqual({
            ok: false,
            error: 'too_long',
          });
        },
      ),
      { numRuns: Math.min(RUNS, 100) },
    );
  });

  it('a text of 1 to 4000 non-space characters is accepted unchanged', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: MAX_CHARS }), (length) => {
        const body = 'x'.repeat(length);
        expect(validateCheckText(body)).toEqual({ ok: true, text: body });
      }),
      { numRuns: Math.min(RUNS, 100) },
    );
  });

  it('is idempotent on its own success text', () => {
    fc.assert(
      fc.property(arbAnyString, (raw) => {
        const first = validateCheckText(raw);
        if (!first.ok) return;
        expect(validateCheckText(first.text)).toEqual(first);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('check-message examples', () => {
  it('rejects the empty string as empty', () => {
    expect(validateCheckText('')).toEqual({ ok: false, error: 'empty' });
  });

  it('rejects whitespace only as empty', () => {
    expect(validateCheckText('   \n\t  ')).toEqual({ ok: false, error: 'empty' });
  });

  it('accepts exactly 4000 characters', () => {
    const text = 'a'.repeat(4000);
    expect(validateCheckText(text)).toEqual({ ok: true, text });
  });

  it('rejects 4001 characters as too_long', () => {
    expect(validateCheckText('a'.repeat(4001))).toEqual({ ok: false, error: 'too_long' });
  });

  it('trims the surrounding space of a short message', () => {
    expect(validateCheckText('  Your parcel is held. Pay the fee.\n')).toEqual({
      ok: true,
      text: 'Your parcel is held. Pay the fee.',
    });
  });

  it('accepts one character', () => {
    expect(validateCheckText('a')).toEqual({ ok: true, text: 'a' });
  });
});
