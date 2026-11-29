import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalisePhone } from '../../src/core/phone/normalise';
import { buildReadback } from '../../src/core/phone/readback';
import type { Lang } from '../../src/core/types';
import { RUNS } from './helpers/fc-runs';
import { arbE164, arbLang, arbNumberConfig } from './helpers/phone-arbitraries';

// Properties P-R1 to P-R5 of design 8.4 (US-05.1, 05.6, 05.8 to 05.11).
// The word lists below are kept here on purpose, so a wrong entry in src/core cannot
// cancel itself out in the round trips. Tajik calls are read by a Russian voice, so
// tg uses the Russian words (US-05.5).
// TODO(native review): Russian digit words, also used for tg.
// Failing seeds go into the test as regression cases (tasks.md, property runs).

const PARAMS = { numRuns: RUNS };

const WORDS: Readonly<Record<'en' | 'ru', readonly string[]>> = {
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
  ru: ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'],
};

function wordsFor(lang: Lang): readonly string[] {
  return lang === 'en' ? WORDS.en : WORDS.ru;
}

function plusWordFor(lang: Lang): string {
  return lang === 'en' ? 'plus' : 'плюс';
}

// Maps the spoken text back to digits. Returns null on any word that is not the plus
// word (first) or a digit word of the language, so a stray word fails the property.
function digitsFromSpoken(spoken: string, lang: Lang): string | null {
  const tokens = spoken.split(/[,\s]+/).filter((t) => t !== '');
  const [first, ...rest] = tokens;
  if (first !== plusWordFor(lang)) {
    return null;
  }
  const table = wordsFor(lang);
  let digits = '';
  for (const w of rest) {
    const i = table.indexOf(w);
    if (i < 0) {
      return null;
    }
    digits += String(i);
  }
  return digits;
}

describe('P-R1: total over valid E.164 and every language (US-05.9)', () => {
  it('returns non-empty spoken, display and chunks without throwing', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => {
        const rb = buildReadback(n, lang);
        return (
          rb.spoken !== '' &&
          rb.display !== '' &&
          rb.chunks.length > 0 &&
          rb.chunks.every((c) => c !== '')
        );
      }),
      PARAMS,
    );
  });

  it('gives the same spoken text for ru and tg', () => {
    fc.assert(
      fc.property(arbE164, (n) => buildReadback(n, 'ru').spoken === buildReadback(n, 'tg').spoken),
      PARAMS,
    );
  });
});

describe('P-R2: chunks and display rebuild the number (US-05.6, 05.11)', () => {
  it('chunks joined are the digits of the number, in order', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => buildReadback(n, lang).chunks.join('') === n.slice(1)),
      PARAMS,
    );
  });

  it('display without spaces equals the number', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => buildReadback(n, lang).display.replace(/ /g, '') === n),
      PARAMS,
    );
  });

  it('display is a plus followed by the chunks joined with single spaces', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => {
        const rb = buildReadback(n, lang);
        return rb.display === `+${rb.chunks.join(' ')}`;
      }),
      PARAMS,
    );
  });

  it('the number of spoken chunks equals the number of chunks', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => {
        const rb = buildReadback(n, lang);
        const afterPlus = rb.spoken.slice(plusWordFor(lang).length).replace(/^,?\s+/, '');
        return afterPlus.split(', ').length === rb.chunks.length;
      }),
      PARAMS,
    );
  });
});

describe('P-R3: spoken words map back to the digits (US-05.1)', () => {
  it('starts with the plus word and holds one digit word per digit, in order', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => digitsFromSpoken(buildReadback(n, lang).spoken, lang) === n.slice(1)),
      PARAMS,
    );
  });

  it('has exactly one digit word per digit and the plus word as the only other word', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => {
        const tokens = buildReadback(n, lang).spoken.split(/[,\s]+/).filter((t) => t !== '');
        return tokens.length === n.length;
      }),
      PARAMS,
    );
  });
});

describe('P-R4: read-back to normaliser round trip (US-05.10)', () => {
  it('normalisePhone(spoken) returns the number, whatever the default country is', () => {
    fc.assert(
      fc.property(arbE164, arbLang, arbNumberConfig, (n, lang, config) => {
        const rb = buildReadback(n, lang);
        return normalisePhone(rb.spoken, lang, config) === n;
      }),
      PARAMS,
    );
  });

  it('also returns the number for the Russian words read in a Tajik call', () => {
    fc.assert(
      fc.property(arbE164, arbNumberConfig, (n, config) => {
        const rb = buildReadback(n, 'ru');
        return normalisePhone(rb.spoken, 'tg', config) === n;
      }),
      PARAMS,
    );
  });
});

describe('P-R5: display has no words and spoken has no numerals (US-05.2, 05.8)', () => {
  it('display matches ^\\+?[0-9 ]+$', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => /^\+?[0-9 ]+$/.test(buildReadback(n, lang).display)),
      PARAMS,
    );
  });

  it('spoken has no numerals', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => !/[0-9]/.test(buildReadback(n, lang).spoken)),
      PARAMS,
    );
  });

  it('display has no markup characters', () => {
    fc.assert(
      fc.property(arbE164, arbLang, (n, lang) => !/[<>&"'`]/.test(buildReadback(n, lang).display)),
      PARAMS,
    );
  });
});

describe('sanity: the helper that maps words back to digits', () => {
  it('maps a short English reading back to its digits', () => {
    expect(digitsFromSpoken('plus, nine nine two, nine zero', 'en')).toBe('99290');
  });

  it('rejects a stray word', () => {
    expect(digitsFromSpoken('plus nine ninety', 'en')).toBeNull();
  });
});
