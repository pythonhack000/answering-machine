import { describe, expect, it } from 'vitest';
import { tokenise } from '../../src/core/phone/tokenise';

// Token shape this test fixes for src/core/phone/tokenise.ts (design 4.2):
//   { tag: 'digits'; digits: string }   numerals, one token per group
//   { tag: 'word'; digit: string }      a spoken digit word, mapped to '0'..'9'
//   { tag: 'plus' }                     "+" or a plus word
//   { tag: 'repeat'; count: 2 | 3 }     "double", "дважды", "два раза", ...
//   { tag: 'filler' }                   a skipped filler word or phrase
//   { tag: 'unknown' }                  anything else, including words of a table
//                                       the language does not accept
// `unknown` carries no text, so a caller word never travels further than the tokeniser.

const digits = (d: string) => ({ tag: 'digits', digits: d }) as const;
const word = (d: string) => ({ tag: 'word', digit: d }) as const;
const plus = { tag: 'plus' } as const;
const repeat = (count: 2 | 3) => ({ tag: 'repeat', count }) as const;
const unknown = { tag: 'unknown' } as const;

// Fillers are checked by tag, not by count: whether "my number is" is one token or
// three is not part of the contract.
const withoutFiller = (tokens: ReturnType<typeof tokenise>) =>
  tokens.filter((t) => t.tag !== 'filler');

describe('tokenise: numerals and plus (US-01.10, US-02.6)', () => {
  it('splits +992 90 000 0000 into a plus and four digit groups', () => {
    expect(tokenise('+992 90 000 0000', 'en')).toEqual([
      plus,
      digits('992'),
      digits('90'),
      digits('000'),
      digits('0000'),
    ]);
  });

  it('gives the same tokens in every language for numerals', () => {
    const expected = [plus, digits('992'), digits('90'), digits('000'), digits('0000')];
    for (const lang of ['en', 'ru', 'tg'] as const) {
      expect(tokenise('+992 90 000 0000', lang), lang).toEqual(expected);
    }
  });

  it('splits a plus that is glued to the digits', () => {
    expect(tokenise('+992900000000', 'en')).toEqual([plus, digits('992900000000')]);
  });

  it('accepts a plus with a space before the digits', () => {
    expect(tokenise('+ 992 90', 'en')).toEqual([plus, digits('992'), digits('90')]);
  });

  it('recognises the plus word in each language', () => {
    expect(tokenise('plus', 'en')).toEqual([plus]);
    expect(tokenise('Plus', 'en')).toEqual([plus]);
    expect(tokenise('плюс', 'ru')).toEqual([plus]);
    expect(tokenise('плюс', 'tg')).toEqual([plus]);
  });

  it('returns no tokens for an empty or blank string', () => {
    expect(tokenise('', 'en')).toEqual([]);
    expect(tokenise('   ', 'ru')).toEqual([]);
  });
});

describe('tokenise: spoken digits (US-02.1 to 02.3)', () => {
  it('turns "nine zero" into two word tokens', () => {
    expect(tokenise('nine zero', 'en')).toEqual([word('9'), word('0')]);
  });

  it('is case-insensitive', () => {
    expect(tokenise('NINE Zero', 'en')).toEqual([word('9'), word('0')]);
    expect(tokenise('ПЯТЬ Ноль', 'ru')).toEqual([word('5'), word('0')]);
  });

  it('reads oh and o as zero in English', () => {
    expect(tokenise('oh o', 'en')).toEqual([word('0'), word('0')]);
  });

  it('reads Russian digit words', () => {
    expect(tokenise('девять ноль один', 'ru')).toEqual([word('9'), word('0'), word('1')]);
  });

  it('reads Tajik digit words', () => {
    expect(tokenise('нӯҳ сифр як', 'tg')).toEqual([word('9'), word('0'), word('1')]);
  });

  it('mixes words and numerals in one input', () => {
    expect(tokenise('plus 992 nine zero 000', 'en')).toEqual([
      plus,
      digits('992'),
      word('9'),
      word('0'),
      digits('000'),
    ]);
  });
});

describe('tokenise: unknown words (US-01.10, US-02.7)', () => {
  it('marks a number word the table does not hold as unknown', () => {
    // двадцать is a real Russian number word, but not a digit word.
    expect(tokenise('девять двадцать пять', 'ru')).toEqual([word('9'), unknown, word('5')]);
  });

  it('marks an unrelated word as unknown', () => {
    expect(tokenise('banana', 'en')).toEqual([unknown]);
  });

  it('marks Russian and Tajik digit words as unknown for English', () => {
    expect(tokenise('пять', 'en')).toEqual([unknown]);
    expect(tokenise('панҷ', 'en')).toEqual([unknown]);
  });

  it('marks English digit words as unknown for Russian and Tajik', () => {
    expect(tokenise('five', 'ru')).toEqual([unknown]);
    expect(tokenise('five', 'tg')).toEqual([unknown]);
  });

  it('marks the English repeat word as unknown for Russian and Tajik', () => {
    expect(tokenise('double five', 'ru')).toEqual([unknown, unknown]);
    expect(tokenise('double five', 'tg')).toEqual([unknown, unknown]);
  });

  it('accepts Tajik words for Russian and Russian words for Tajik (US-02.4)', () => {
    expect(tokenise('панҷ', 'ru')).toEqual([word('5')]);
    expect(tokenise('пять', 'tg')).toEqual([word('5')]);
    expect(tokenise('пять панҷ', 'ru')).toEqual([word('5'), word('5')]);
  });
});

describe('tokenise: repeat words (US-03)', () => {
  it('reads "double" and "triple" as repeat tokens in English', () => {
    expect(tokenise('double five', 'en')).toEqual([repeat(2), word('5')]);
    expect(tokenise('triple seven', 'en')).toEqual([repeat(3), word('7')]);
  });

  it('reads "два раза" as one repeat token, not as the digit two', () => {
    expect(tokenise('два раза пять', 'ru')).toEqual([repeat(2), word('5')]);
  });

  it('reads "три раза" as one repeat token', () => {
    expect(tokenise('три раза пять', 'ru')).toEqual([repeat(3), word('5')]);
  });

  it('reads дважды and трижды as repeat tokens', () => {
    expect(tokenise('дважды пять', 'ru')).toEqual([repeat(2), word('5')]);
    expect(tokenise('трижды пять', 'ru')).toEqual([repeat(3), word('5')]);
  });

  it('keeps "два" alone as the digit two', () => {
    expect(tokenise('два пять', 'ru')).toEqual([word('2'), word('5')]);
    expect(tokenise('два', 'ru')).toEqual([word('2')]);
  });

  it('gives no repeat token for Tajik while the Tajik repeat table is empty', () => {
    for (const t of tokenise('double five', 'tg')) {
      expect(t.tag).not.toBe('repeat');
    }
  });

  it('leaves a trailing repeat word as a repeat token (the normaliser decides)', () => {
    expect(tokenise('five double', 'en')).toEqual([word('5'), repeat(2)]);
  });
});

describe('tokenise: letter folding (US-02.2, US-02.3)', () => {
  it('treats ё and е as the same letter', () => {
    // чётыре is "четыре" typed with ё. Whisper and keyboards both produce this swap.
    expect(tokenise('чётыре', 'ru')).toEqual([word('4')]);
    expect(tokenise('ЧЁТЫРЕ', 'ru')).toEqual([word('4')]);
    expect(tokenise('четыре', 'ru')).toEqual([word('4')]);
  });

  it('treats ӯ and у as the same Tajik letter', () => {
    expect(tokenise('нӯҳ', 'tg')).toEqual([word('9')]);
    expect(tokenise('нуҳ', 'tg')).toEqual([word('9')]);
  });

  it('treats ҷ and ч as the same Tajik letter', () => {
    expect(tokenise('панҷ', 'tg')).toEqual([word('5')]);
    expect(tokenise('панч', 'tg')).toEqual([word('5')]);
  });

  it('treats ҳ and х as the same Tajik letter', () => {
    expect(tokenise('ҳафт', 'tg')).toEqual([word('7')]);
    expect(tokenise('хафт', 'tg')).toEqual([word('7')]);
    expect(tokenise('ҳашт', 'tg')).toEqual([word('8')]);
    expect(tokenise('хашт', 'tg')).toEqual([word('8')]);
  });

  it('accepts every variant at once', () => {
    expect(tokenise('нух', 'tg')).toEqual([word('9')]);
    expect(tokenise('нӯх', 'tg')).toEqual([word('9')]);
  });

  it('does not let the folding turn the Tajik word чор into another digit', () => {
    expect(tokenise('чор', 'tg')).toEqual([word('4')]);
  });
});

describe('tokenise: separators (US-01.10)', () => {
  it('drops - . ( ) , between groups', () => {
    expect(tokenise('(916) 000-00-00', 'en')).toEqual([
      digits('916'),
      digits('000'),
      digits('00'),
      digits('00'),
    ]);
  });

  it('drops separators that sit between words', () => {
    expect(tokenise('nine, zero. one-two', 'en')).toEqual([
      word('9'),
      word('0'),
      word('1'),
      word('2'),
    ]);
  });

  it('drops separators with no spaces around them', () => {
    expect(tokenise('+992(90)000.0000', 'en')).toEqual([
      plus,
      digits('992'),
      digits('90'),
      digits('000'),
      digits('0000'),
    ]);
  });

  it('produces no token for a string of separators only', () => {
    expect(tokenise('-.(),', 'en')).toEqual([]);
    expect(tokenise(' ( - ) ', 'ru')).toEqual([]);
  });

  it('does not turn a dropped separator into an unknown token', () => {
    for (const t of tokenise('9 - 0 , 1 . 2', 'en')) {
      expect(t.tag).toBe('digits');
    }
  });
});

describe('tokenise: fillers (US-01.10)', () => {
  it('recognises the English filler phrase and keeps the digits', () => {
    const tokens = tokenise('my number is nine zero', 'en');
    expect(tokens.some((t) => t.tag === 'filler')).toBe(true);
    expect(tokens.some((t) => t.tag === 'unknown')).toBe(false);
    expect(withoutFiller(tokens)).toEqual([word('9'), word('0')]);
  });

  it('recognises single English filler words', () => {
    for (const filler of ["it's", 'number', 'um']) {
      const tokens = tokenise(`${filler} nine`, 'en');
      expect(tokens.some((t) => t.tag === 'filler'), filler).toBe(true);
      expect(tokens.some((t) => t.tag === 'unknown'), filler).toBe(false);
      expect(withoutFiller(tokens), filler).toEqual([word('9')]);
    }
  });

  it('recognises Russian filler', () => {
    const tokens = tokenise('мой номер девять ноль', 'ru');
    expect(tokens.some((t) => t.tag === 'filler')).toBe(true);
    expect(tokens.some((t) => t.tag === 'unknown')).toBe(false);
    expect(withoutFiller(tokens)).toEqual([word('9'), word('0')]);
  });

  it('recognises Tajik filler', () => {
    const tokens = tokenise('рақами ман нӯҳ сифр', 'tg');
    expect(tokens.some((t) => t.tag === 'filler')).toBe(true);
    expect(tokens.some((t) => t.tag === 'unknown')).toBe(false);
    expect(withoutFiller(tokens)).toEqual([word('9'), word('0')]);
  });

  it('does not produce a digit from a filler word', () => {
    for (const t of tokenise('my number is um', 'en')) {
      expect(t.tag).toBe('filler');
    }
  });

  it('treats a filler of another language as unknown', () => {
    expect(tokenise('мой номер', 'en').every((t) => t.tag === 'unknown')).toBe(true);
  });
});
