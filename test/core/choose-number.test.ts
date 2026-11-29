import { describe, expect, it } from 'vitest';
import { chooseNumber } from '../../src/core/phone/choose-number';
import type { NumberConfig } from '../../src/core/phone/normalise';
import type { Lang } from '../../src/core/types';

// Examples for US-04.1 to 04.3. All numbers are invented, in the +992 90 000 0000 style
// (privacy.md section 7).

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

const TJ: NumberConfig = {
  defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
};

const TYPED = '+992900000000';
const HEARD = '+992550000000';

describe('US-04.1: typed digits that normalise win', () => {
  it('returns the typed number when the transcript is invalid', () => {
    for (const lang of LANGS) {
      expect(chooseNumber('+992 90 000 0000', 'my number is blah', lang, TJ), lang).toEqual({
        number: TYPED,
        source: 'typed',
      });
    }
  });

  it('returns the typed number when the transcript is null', () => {
    expect(chooseNumber('900000000', null, 'en', TJ)).toEqual({ number: TYPED, source: 'typed' });
  });

  it('applies the default country to typed national digits', () => {
    expect(chooseNumber('900000000', null, 'en', TJ).number).toBe(TYPED);
  });
});

describe('US-04.1 and 04.4: typed beats transcribed when both are valid', () => {
  it('returns the typed number when both are valid and differ', () => {
    for (const lang of LANGS) {
      expect(chooseNumber('+992900000000', '+992550000000', lang, TJ), lang).toEqual({
        number: TYPED,
        source: 'typed',
      });
    }
  });

  it('returns the typed number with source typed when both are valid and equal', () => {
    expect(chooseNumber('+992900000000', 'plus 992 90 000 0000', 'en', TJ)).toEqual({
      number: TYPED,
      source: 'typed',
    });
  });

  it('accepts a spoken transcript as the losing side', () => {
    expect(
      chooseNumber('+992900000000', 'plus nine nine two five five zero zero zero zero zero zero', 'en', TJ),
    ).toEqual({ number: TYPED, source: 'typed' });
  });
});

describe('US-04.2 and 04.3: invalid typed digits fall back to a valid transcript', () => {
  it('returns the transcribed number with source transcribed when typed is invalid', () => {
    for (const lang of LANGS) {
      expect(chooseNumber('12345', '+992550000000', lang, TJ), lang).toEqual({
        number: HEARD,
        source: 'transcribed',
      });
    }
  });

  it('returns the transcribed number when typed is empty', () => {
    expect(chooseNumber('', '+992550000000', 'en', TJ)).toEqual({ number: HEARD, source: 'transcribed' });
  });

  it('returns the transcribed number when typed is null', () => {
    expect(chooseNumber(null, '+992550000000', 'en', TJ)).toEqual({ number: HEARD, source: 'transcribed' });
  });

  it('returns the transcribed number when typed is only whitespace', () => {
    expect(chooseNumber('   ', '+992550000000', 'en', TJ)).toEqual({ number: HEARD, source: 'transcribed' });
  });

  it('normalises a spoken transcript', () => {
    expect(
      chooseNumber(null, 'plus nine nine two five five zero zero zero zero zero zero zero', 'en', TJ),
    ).toEqual({ number: HEARD, source: 'transcribed' });
  });

  it('never mixes digits from the two inputs', () => {
    // Typed is one digit short, transcript is valid. The result is the whole transcript.
    const r = chooseNumber('99290000000', '+992550000000', 'en', TJ);
    expect(r).toEqual({ number: HEARD, source: 'transcribed' });
  });
});

describe('US-04.3: both invalid', () => {
  it('returns none when both inputs are invalid', () => {
    for (const lang of LANGS) {
      expect(chooseNumber('12345', 'no number here', lang, TJ), lang).toEqual({
        number: null,
        source: 'none',
      });
    }
  });

  it('returns none when typed is invalid and transcribed is null', () => {
    expect(chooseNumber('12345', null, 'en', TJ)).toEqual({ number: null, source: 'none' });
  });

  it('returns none when typed is null and transcribed is invalid', () => {
    expect(chooseNumber(null, 'my number is um', 'en', TJ)).toEqual({ number: null, source: 'none' });
  });
});

describe('empty and null inputs', () => {
  it('returns none for two nulls', () => {
    expect(chooseNumber(null, null, 'en', TJ)).toEqual({ number: null, source: 'none' });
  });

  it('returns none for two empty strings', () => {
    expect(chooseNumber('', '', 'en', TJ)).toEqual({ number: null, source: 'none' });
  });

  it('returns none for an empty string and null', () => {
    expect(chooseNumber('', null, 'ru', TJ)).toEqual({ number: null, source: 'none' });
    expect(chooseNumber(null, '', 'tg', TJ)).toEqual({ number: null, source: 'none' });
  });
});
