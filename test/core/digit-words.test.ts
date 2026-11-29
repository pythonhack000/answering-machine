import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SPOKEN_DIGIT, TABLES, tablesFor } from '../../src/core/phone/digit-words';
import type { Lang } from '../../src/core/types';
import { RUNS } from './helpers/fc-runs';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const DIGIT_CHARS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

// Words from a table the language accepts, folded the way the tokeniser folds them.
const fold = (w: string): string => w.toLowerCase().replace(/ё/g, 'е');

// Digit of a word in one table, or undefined.
const digitOf = (table: (typeof TABLES)[Lang], word: string): string | undefined =>
  table.digits[word];

describe('TABLES shape', () => {
  it('has a table for each language', () => {
    for (const lang of LANGS) {
      expect(TABLES[lang]).toBeDefined();
    }
  });

  it('maps every digit word to a single digit character', () => {
    for (const lang of LANGS) {
      for (const [word, digit] of Object.entries(TABLES[lang].digits)) {
        expect(word.length, `${lang}:${word}`).toBeGreaterThan(0);
        expect(DIGIT_CHARS, `${lang}:${word}`).toContain(digit);
      }
    }
  });

  it('covers all ten digits in every language', () => {
    for (const lang of LANGS) {
      const covered = new Set(Object.values(TABLES[lang].digits));
      for (const d of DIGIT_CHARS) {
        expect(covered.has(d as never), `${lang} lacks a word for ${d}`).toBe(true);
      }
    }
  });
});

describe('English words (US-02.1)', () => {
  const en = TABLES.en;

  it('accepts zero, oh and o as 0', () => {
    expect(digitOf(en, 'zero')).toBe('0');
    expect(digitOf(en, 'oh')).toBe('0');
    expect(digitOf(en, 'o')).toBe('0');
  });

  it('accepts one to nine', () => {
    const words = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    words.forEach((w, i) => {
      expect(digitOf(en, w)).toBe(String(i + 1));
    });
  });

  it('accepts the plus word', () => {
    expect(en.plus).toContain('plus');
  });

  it('has double and triple as repeat words', () => {
    expect(en.repeat['double']).toBe(2);
    expect(en.repeat['triple']).toBe(3);
  });
});

describe('Russian words (US-02.2, US-03.2)', () => {
  const ru = TABLES.ru;

  it('accepts ноль and нуль as 0', () => {
    expect(digitOf(ru, 'ноль')).toBe('0');
    expect(digitOf(ru, 'нуль')).toBe('0');
  });

  it('accepts один to девять', () => {
    const words = ['один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];
    words.forEach((w, i) => {
      expect(digitOf(ru, w)).toBe(String(i + 1));
    });
  });

  it('accepts плюс', () => {
    expect(ru.plus).toContain('плюс');
  });

  it('has дважды and трижды as repeat words', () => {
    expect(ru.repeat['дважды']).toBe(2);
    expect(ru.repeat['трижды']).toBe(3);
  });
});

describe('Tajik words (US-02.3, US-03.3)', () => {
  const tg = TABLES.tg;

  it('accepts the Tajik digit words in Cyrillic', () => {
    const expected: ReadonlyArray<readonly [string, string]> = [
      ['сифр', '0'],
      ['нол', '0'],
      ['як', '1'],
      ['ду', '2'],
      ['се', '3'],
      ['чор', '4'],
      ['панҷ', '5'],
      ['шаш', '6'],
      ['ҳафт', '7'],
      ['ҳашт', '8'],
      ['нӯҳ', '9'],
    ];
    for (const [word, digit] of expected) {
      expect(digitOf(tg, word), word).toBe(digit);
    }
  });

  it('accepts плюс', () => {
    expect(tg.plus).toContain('плюс');
  });

  it('may have an empty repeat table until native review', () => {
    // Only the shape is required: an object whose values are 2 or 3.
    for (const k of Object.values(tg.repeat)) {
      expect([2, 3]).toContain(k);
    }
  });
});

describe('tablesFor (US-02.4, US-02.7)', () => {
  it('en accepts the English table only', () => {
    expect(tablesFor('en')).toEqual([TABLES.en]);
  });

  it('ru accepts the Russian and Tajik tables', () => {
    expect(tablesFor('ru')).toEqual([TABLES.ru, TABLES.tg]);
  });

  it('tg accepts the Tajik and Russian tables', () => {
    expect(tablesFor('tg')).toEqual([TABLES.tg, TABLES.ru]);
  });

  it('en does not accept Russian or Tajik digit words', () => {
    const accepted = tablesFor('en');
    for (const word of ['пять', 'ноль', 'панҷ', 'як']) {
      expect(accepted.some((t) => digitOf(t, word) !== undefined), word).toBe(false);
    }
  });

  it('ru and tg do not accept English digit words', () => {
    for (const lang of ['ru', 'tg'] as const) {
      const accepted = tablesFor(lang);
      for (const word of ['five', 'zero', 'nine']) {
        expect(accepted.some((t) => digitOf(t, word) !== undefined), `${lang}:${word}`).toBe(
          false,
        );
      }
    }
  });

  it('ru accepts Tajik digit words and tg accepts Russian ones', () => {
    expect(tablesFor('ru').some((t) => digitOf(t, 'панҷ') === '5')).toBe(true);
    expect(tablesFor('tg').some((t) => digitOf(t, 'пять') === '5')).toBe(true);
  });
});

describe('SPOKEN_DIGIT (US-05)', () => {
  it('has ten distinct words for en and ru', () => {
    for (const lang of ['en', 'ru'] as const) {
      const words = SPOKEN_DIGIT[lang];
      expect(words).toHaveLength(10);
      expect(new Set(words.map(fold)).size, lang).toBe(10);
    }
  });

  it('reads word i back as digit i through the tables the language accepts', () => {
    for (const lang of ['en', 'ru'] as const) {
      SPOKEN_DIGIT[lang].forEach((word, i) => {
        const found = tablesFor(lang).map((t) => digitOf(t, word));
        expect(found, `${lang}:${word}`).toContain(String(i));
      });
    }
  });

  it('uses ноль for 0 in Russian and zero for 0 in English', () => {
    expect(SPOKEN_DIGIT.ru[0]).toBe('ноль');
    expect(SPOKEN_DIGIT.en[0]).toBe('zero');
  });
});

describe('P-N8 tables are functions with no collisions', () => {
  it('each digit word maps to one digit, in every table', () => {
    const entries = LANGS.flatMap((lang) =>
      Object.keys(TABLES[lang].digits).map((word) => ({ lang, word })),
    );
    fc.assert(
      fc.property(fc.constantFrom(...entries), ({ lang, word }) => {
        const digit = TABLES[lang].digits[word];
        expect(typeof digit).toBe('string');
        expect(digit).toHaveLength(1);
        expect(DIGIT_CHARS).toContain(digit);
      }),
      { numRuns: RUNS },
    );
  });

  it('a word shared by tables a language accepts together maps to the same digit', () => {
    fc.assert(
      fc.property(fc.constantFrom(...LANGS), (lang) => {
        const seen = new Map<string, string>();
        for (const table of tablesFor(lang)) {
          for (const [word, digit] of Object.entries(table.digits)) {
            const key = fold(word);
            const prior = seen.get(key);
            if (prior !== undefined) {
              expect(prior, `${lang}:${word}`).toBe(digit);
            }
            seen.set(key, digit);
          }
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('no digit word equals a repeat, filler or plus word across the tables a language accepts', () => {
    fc.assert(
      fc.property(fc.constantFrom(...LANGS), (lang) => {
        const tables = tablesFor(lang);
        const digitWords = new Set(
          tables.flatMap((t) => Object.keys(t.digits).map(fold)),
        );
        const others = tables.flatMap((t) => [
          ...Object.keys(t.repeat),
          ...t.plus,
          ...t.filler,
          // A filler is a phrase ("my number is"): none of its words may be a digit word either.
          ...t.filler.flatMap((f) => f.split(/\s+/)),
        ]);
        for (const other of others) {
          expect(digitWords.has(fold(other)), `${lang}:${other}`).toBe(false);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('repeat words map to 2 or 3 only', () => {
    fc.assert(
      fc.property(fc.constantFrom(...LANGS), (lang) => {
        for (const k of Object.values(TABLES[lang].repeat)) {
          expect([2, 3]).toContain(k);
        }
      }),
      { numRuns: RUNS },
    );
  });
});
