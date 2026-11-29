import { describe, expect, it } from 'vitest';
import { normalisePhone } from '../../src/core/phone/normalise';
import type { NumberConfig } from '../../src/core/phone/normalise';
import type { Lang } from '../../src/core/types';
import { spokenOf } from './helpers/spoken';

// One group of rows per acceptance criterion of US-01, US-02 and US-03.
// All numbers are invented, in the +992 90 000 0000 style (privacy.md section 7).
// Tajik and Russian words below are placeholders until native review
// (TODO(native review), listed in the README by T86).

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

const TJ: NumberConfig = {
  defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
};
const TJ_TRUNK0: NumberConfig = {
  defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: '0' },
};
const RU8: NumberConfig = {
  defaultCountry: { callingCode: '7', nationalLength: [10], trunkPrefix: '8' },
};
// Both readings of "7000000000" are valid here, so the answer must be null.
const AMBIGUOUS: NumberConfig = {
  defaultCountry: { callingCode: '7', nationalLength: [9, 10], trunkPrefix: null },
};

const N = '+992900000000';
const N55 = '+992550000000';

const norm = (input: string, lang: Lang = 'en', config: NumberConfig = TJ) =>
  normalisePhone(input, lang, config);

describe('US-01.2: a leading plus means a full international number', () => {
  it('keeps +992 90 000 0000 as it is, in every language', () => {
    for (const lang of LANGS) {
      expect(norm('+992 90 000 0000', lang), lang).toBe(N);
      expect(norm('+992900000000', lang), lang).toBe(N);
    }
  });

  it('does not prepend the default calling code to a plus number', () => {
    expect(norm('+79000000000')).toBe('+79000000000');
  });

  it('accepts a plus with a space before the digits', () => {
    expect(norm('+ 992 90 000 0000')).toBe(N);
  });
});

describe('US-01.3: 00 means plus', () => {
  it('turns 00992 90 000 0000 into +992900000000', () => {
    for (const lang of LANGS) {
      expect(norm('00992 90 000 0000', lang), lang).toBe(N);
      expect(norm('00992900000000', lang), lang).toBe(N);
    }
  });

  it('accepts the 00 prefix when it is spoken', () => {
    for (const lang of LANGS) {
      expect(norm(spokenOf('00992900000000', lang), lang), lang).toBe(N);
    }
  });
});

describe('US-01.4: national format gets the default calling code', () => {
  it('prepends 992 to nine national digits with any separators', () => {
    expect(norm('900000000')).toBe(N);
    expect(norm('90 000 0000')).toBe(N);
    expect(norm('90-000-0000')).toBe(N);
    expect(norm('90.000.0000')).toBe(N);
    expect(norm('(90) 000-00-00')).toBe(N);
  });
});

describe('US-01.5: one trunk prefix is removed from a national number', () => {
  it('removes a leading 8 for a config with trunk prefix 8', () => {
    expect(norm('8 900 000 00 00', 'en', RU8)).toBe('+79000000000');
    expect(norm('8 (900) 000-00-00', 'ru', RU8)).toBe('+79000000000');
  });

  it('removes a leading 0 for a config with trunk prefix 0', () => {
    expect(norm('0 90 000 0000', 'en', TJ_TRUNK0)).toBe(N);
    expect(norm('090 000 0000', 'en', TJ_TRUNK0)).toBe(N);
  });

  it('still accepts a national number that has no trunk prefix', () => {
    expect(norm('900 000 00 00', 'en', RU8)).toBe('+79000000000');
    expect(norm('90 000 0000', 'en', TJ_TRUNK0)).toBe(N);
  });
});

describe('US-01.6: the calling code without a plus is international', () => {
  it('reads 992 90 000 0000 as +992900000000', () => {
    expect(norm('992 90 000 0000')).toBe(N);
    expect(norm('992900000000')).toBe(N);
  });

  it('reads 7 900 000 00 00 as +79000000000 for a +7 config', () => {
    expect(norm('7 900 000 00 00', 'en', RU8)).toBe('+79000000000');
  });

  it('returns null when two valid readings differ (no guessing)', () => {
    expect(norm('7000000000', 'en', AMBIGUOUS)).toBeNull();
  });
});

describe('US-01.7 and US-01.8: bad lengths and no digits', () => {
  it('returns null for too few digits', () => {
    expect(norm('+123456')).toBeNull();
    expect(norm('+99290')).toBeNull();
    expect(norm('0000000')).toBeNull();
  });

  it('accepts the shortest and longest valid international numbers', () => {
    expect(norm('+1234567')).toBe('+1234567');
    expect(norm('+123456789012345')).toBe('+123456789012345');
  });

  it('returns null for too many digits', () => {
    expect(norm('+1234567890123456')).toBeNull();
    expect(norm('001234567890123456')).toBeNull();
  });

  it('returns null for an incomplete national number and never pads it', () => {
    expect(norm('90 000 000')).toBeNull();
    expect(norm('90 000 00000')).toBeNull();
  });

  it('returns null when there are no digits', () => {
    for (const lang of LANGS) {
      expect(norm('', lang), lang).toBeNull();
      expect(norm('   ', lang), lang).toBeNull();
      expect(norm('hello', lang), lang).toBeNull();
      expect(norm('+', lang), lang).toBeNull();
      expect(norm('- . ( ) ,', lang), lang).toBeNull();
    }
  });

  it('returns null for a leading zero after the plus', () => {
    expect(norm('+0123456789')).toBeNull();
  });
});

describe('US-01.10: separators and filler are ignored', () => {
  it('ignores spaces, dashes, dots, parentheses and commas', () => {
    expect(norm('+992-90-000-0000')).toBe(N);
    expect(norm('+992 (90) 000.00.00')).toBe(N);
    expect(norm('+992,90,000,0000')).toBe(N);
  });

  it('ignores filler words in each language', () => {
    expect(norm('my number is +992 90 000 0000', 'en')).toBe(N);
    expect(norm("it's um plus 992 90 000 0000", 'en')).toBe(N);
    expect(norm('мой номер плюс 992 90 000 0000', 'ru')).toBe(N);
    expect(norm('рақами ман плюс 992 90 000 0000', 'tg')).toBe(N);
  });

  it('does not turn a filler word into a digit', () => {
    expect(norm('my number is um', 'en')).toBeNull();
  });

  it('skips unknown words before the first digit and after the last digit', () => {
    expect(norm('hello plus 992 90 000 0000 thanks', 'en')).toBe(N);
  });
});

describe('US-01.11: an unknown word between digits gives null', () => {
  it('returns null instead of skipping a word that may hide a digit', () => {
    expect(norm('plus 992 nine zero banana 000 0000', 'en')).toBeNull();
    expect(norm('плюс 992 девять ноль банан 000 0000', 'ru')).toBeNull();
    expect(norm('плюс 992 нӯҳ сифр банан 000 0000', 'tg')).toBeNull();
  });

  it('returns null for a real number word that is not a digit word', () => {
    // двадцать is "twenty": a caller may have said two digits as one number.
    expect(norm('плюс девять девять два двадцать ноль ноль ноль ноль ноль ноль ноль', 'ru')).toBeNull();
  });

  it('returns null when a plus appears after a digit', () => {
    expect(norm('992 plus 90 000 0000', 'en')).toBeNull();
  });
});

describe('US-01.12: idempotent on its own output', () => {
  it('normalises its own result to itself', () => {
    for (const input of ['90 000 0000', '00992 90 000 0000', 'plus nine nine two double five 0 000 0000']) {
      const once = norm(input);
      expect(once, input).not.toBeNull();
      if (once !== null) {
        expect(norm(once), input).toBe(once);
      }
    }
  });
});

describe('US-02.1 to US-02.3: spoken digits per language', () => {
  it('reads English digit words, including oh and o', () => {
    expect(norm('plus nine nine two nine zero zero zero zero zero zero zero zero', 'en')).toBe(N);
    expect(norm('plus nine nine two nine oh oh o zero zero zero zero zero', 'en')).toBe(N);
  });

  it('reads every English digit word', () => {
    expect(norm('plus one two three four five six seven eight nine', 'en')).toBe('+123456789');
  });

  it('reads Russian digit words, case-insensitive, with ё and е equal', () => {
    expect(norm(spokenOf(N, 'ru'), 'ru')).toBe(N);
    expect(norm('ПЛЮС Девять девять ДВА девять нуль ноль ноль ноль ноль ноль ноль ноль', 'ru')).toBe(N);
    expect(norm('плюс один два три чётыре пять шесть семь восемь девять', 'ru')).toBe('+123456789');
  });

  it('reads Tajik digit words and their spelling variants', () => {
    expect(norm(spokenOf(N, 'tg'), 'tg')).toBe(N);
    expect(norm('плюс нуҳ нуҳ ду нӯҳ сифр сифр сифр сифр сифр сифр сифр сифр', 'tg')).toBe(N);
    expect(norm('плюс як ду се чор панч шаш хафт хашт нуҳ', 'tg')).toBe('+123456789');
    expect(norm('плюс як ду се чор панҷ шаш ҳафт ҳашт нӯҳ', 'tg')).toBe('+123456789');
  });

  it('reads the typed and the spoken number to the same result in every language', () => {
    for (const lang of LANGS) {
      expect(norm(spokenOf(N, lang), lang), lang).toBe(norm(N, lang));
    }
  });
});

describe('US-02.4: Russian and Tajik words mix', () => {
  const MIXED = 'плюс девять девять ду нӯҳ ноль сифр нол ноль сифр нол ноль сифр';

  it('accepts a mix of Russian and Tajik digit words for ru and for tg', () => {
    expect(norm(MIXED, 'ru')).toBe(N);
    expect(norm(MIXED, 'tg')).toBe(N);
  });

  it('accepts a Tajik word in a Russian number and the other way round', () => {
    expect(norm('плюс девять девять два нӯҳ ноль ноль ноль ноль ноль ноль ноль ноль', 'ru')).toBe(N);
    expect(norm('плюс нӯҳ нӯҳ два нӯҳ нол нол нол нол нол нол нол нол', 'tg')).toBe(N);
  });
});

describe('US-02.5 and US-02.6: numerals mixed with words, numerals in groups', () => {
  it('accepts numerals mixed with words in each language', () => {
    expect(norm('plus 992 nine zero 000 0000', 'en')).toBe(N);
    expect(norm('плюс 992 девять ноль 000 0000', 'ru')).toBe(N);
    expect(norm('плюс 992 нӯҳ сифр 000 0000', 'tg')).toBe(N);
  });

  it('accepts the numeral groups Whisper writes', () => {
    for (const lang of LANGS) {
      expect(norm('992 90 000 0000', lang), lang).toBe(N);
      expect(norm('+992 90 000 0000', lang), lang).toBe(N);
    }
  });

  it('accepts a spoken number with its first group written as numerals', () => {
    for (const lang of LANGS) {
      expect(norm(spokenOf(N, lang, { numeralGroups: [3] }), lang), lang).toBe(N);
    }
  });
});

describe('US-02.7: words of another language are unknown', () => {
  it('returns null for English digit words under ru and tg', () => {
    expect(norm(spokenOf(N, 'en'), 'ru')).toBeNull();
    expect(norm(spokenOf(N, 'en'), 'tg')).toBeNull();
  });

  it('returns null for Russian and Tajik digit words under en', () => {
    expect(norm(spokenOf(N, 'ru'), 'en')).toBeNull();
    expect(norm(spokenOf(N, 'tg'), 'en')).toBeNull();
  });

  it('returns null for an English word inside a Russian number', () => {
    expect(norm('плюс 992 девять five 000 0000', 'ru')).toBeNull();
  });
});

describe('US-03: repeat words', () => {
  it('reads "double five" in English', () => {
    expect(norm('plus nine nine two double five zero zero zero zero zero zero zero', 'en')).toBe(N55);
  });

  it('reads "triple seven" in English', () => {
    expect(norm('plus nine nine two triple seven zero zero zero zero zero zero', 'en')).toBe(
      '+992777000000',
    );
  });

  it('reads "дважды пять" and "трижды семь" in Russian', () => {
    expect(norm('плюс девять девять два дважды пять ноль ноль ноль ноль ноль ноль ноль', 'ru')).toBe(N55);
    expect(norm('плюс девять девять два трижды семь ноль ноль ноль ноль ноль ноль', 'ru')).toBe(
      '+992777000000',
    );
  });

  it('reads "два раза пять" as a repeat, not as the digit two', () => {
    expect(norm('плюс девять девять два два раза пять ноль ноль ноль ноль ноль ноль ноль', 'ru')).toBe(N55);
  });

  it('accepts a repeat word before a numeral digit', () => {
    expect(norm('plus 992 double 5 000 0000', 'en')).toBe(N55);
  });

  it('repeats one digit only: "double five five" gives three fives', () => {
    expect(norm('plus 992 double five five 0 000 0000', 'en')).toBe('+99255500000000');
    expect(norm('плюс 992 дважды пять пять 0 000 0000', 'ru')).toBe('+99255500000000');
  });

  it('round-trips double and triple runs per language that has the words', () => {
    for (const lang of ['en', 'ru'] as const) {
      for (const n of [N55, '+992777000000', N]) {
        expect(norm(spokenOf(n, lang, { double: true }), lang), `${lang} double ${n}`).toBe(n);
        expect(norm(spokenOf(n, lang, { double: true, triple: true }), lang), `${lang} triple ${n}`).toBe(n);
      }
    }
  });

  it('returns null for "five double": a repeat word must come first', () => {
    expect(norm('plus nine nine two five double', 'en')).toBeNull();
    expect(norm('five double', 'en')).toBeNull();
  });

  it('returns null for a trailing repeat word after a full number', () => {
    expect(norm('plus 992 90 000 0000 double', 'en')).toBeNull();
    expect(norm('плюс 992 90 000 0000 дважды', 'ru')).toBeNull();
  });

  it('returns null when a repeat word is followed by anything but one digit', () => {
    expect(norm('plus 992 double double five 000 0000', 'en')).toBeNull();
    expect(norm('plus 992 double 55 000 0000', 'en')).toBeNull();
    expect(norm('plus 992 double banana 000 0000', 'en')).toBeNull();
  });

  it('returns null for Tajik "double": the Tajik repeat table is empty', () => {
    expect(norm('плюс нӯҳ нӯҳ ду double панҷ панҷ нол нол нол нол нол нол нол', 'tg')).toBeNull();
    expect(norm('плюс нӯҳ нӯҳ ду double панҷ нол нол нол нол нол нол нол', 'tg')).toBeNull();
  });

  it('writes Tajik runs out digit by digit', () => {
    expect(norm(spokenOf(N55, 'tg', { double: true, triple: true }), 'tg')).toBe(N55);
  });
});
