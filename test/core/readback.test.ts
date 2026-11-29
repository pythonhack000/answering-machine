import { describe, expect, it } from 'vitest';
import { asE164 } from '../../src/core/phone/e164';
import { buildReadback, renderReadbackSentence } from '../../src/core/phone/readback';
import type { E164, Lang } from '../../src/core/types';

// Examples for US-05.1 to 05.8. All numbers are invented, in the +992 90 000 0000 style
// (privacy.md section 7).

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

function num(s: string): E164 {
  const n = asE164(s);
  if (n === null) throw new Error(`test number is not E.164: ${s}`);
  return n;
}

const NUMBER = num('+992900000000');

const EN_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
// TODO(native review): Russian digit words, also used for tg (the Russian voice reads Tajik calls).
const RU_WORDS = ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'];

function wordsFor(lang: Lang): readonly string[] {
  return lang === 'en' ? EN_WORDS : RU_WORDS;
}

function plusWordFor(lang: Lang): string {
  return lang === 'en' ? 'plus' : 'плюс';
}

// Removes the plus word and an optional comma after it, so the tests do not depend on
// whether the builder writes "plus nine" or "plus, nine".
function afterPlus(spoken: string, lang: Lang): string {
  const plus = plusWordFor(lang);
  expect(spoken.startsWith(plus), `${lang}: ${spoken}`).toBe(true);
  return spoken.slice(plus.length).replace(/^,?\s+/, '');
}

function wordsOfDigits(digits: string, lang: Lang): string {
  return [...digits].map((d) => wordsFor(lang)[Number(d)]).join(' ');
}

describe('US-05.1: spoken text starts with the plus word and uses single digit words', () => {
  it('starts with "plus" in English', () => {
    expect(buildReadback(NUMBER, 'en').spoken.startsWith('plus')).toBe(true);
  });

  it('starts with "плюс" in Russian', () => {
    expect(buildReadback(NUMBER, 'ru').spoken.startsWith('плюс')).toBe(true);
  });

  it('starts with "плюс" in Tajik, read by the Russian voice', () => {
    expect(buildReadback(NUMBER, 'tg').spoken.startsWith('плюс')).toBe(true);
  });

  it('reads every digit of +992900000000 as one word, in order, in every language', () => {
    for (const lang of LANGS) {
      const rest = afterPlus(buildReadback(NUMBER, lang).spoken, lang);
      const words = rest.split(/[,\s]+/).filter((w) => w !== '');
      const digits = '992900000000';
      expect(words, lang).toEqual([...digits].map((d) => wordsFor(lang)[Number(d)]));
    }
  });

  it('never reads digits as grouped numbers (US-05.2)', () => {
    const grouped = ['ninety', 'nine hundred', 'девяносто', 'девятьсот', 'тысяча', 'thousand', 'hundred'];
    for (const lang of LANGS) {
      const spoken = buildReadback(NUMBER, lang).spoken;
      for (const g of grouped) expect(spoken.includes(g), `${lang}: ${g}`).toBe(false);
    }
  });

  it('contains no numerals in spoken text (US-05.2)', () => {
    for (const lang of LANGS) {
      expect(buildReadback(NUMBER, lang).spoken, lang).not.toMatch(/[0-9]/);
    }
  });
});

describe('US-05.3 to 05.5: language word tables', () => {
  it('reads zero as "zero" in English', () => {
    const spoken = buildReadback(NUMBER, 'en').spoken;
    expect(spoken).toContain('zero');
    expect(spoken).not.toMatch(/\b(oh|o)\b/);
  });

  it('uses Russian digit words in Russian', () => {
    const spoken = buildReadback(NUMBER, 'ru').spoken;
    expect(spoken).toContain('девять');
    expect(spoken).toContain('ноль');
    expect(spoken).not.toMatch(/[a-z]/);
  });

  it('uses Russian digit words in Tajik', () => {
    const tg = buildReadback(NUMBER, 'tg');
    const ru = buildReadback(NUMBER, 'ru');
    expect(tg.spoken).toBe(ru.spoken);
    expect(tg.spoken).not.toMatch(/[a-z]/);
  });

  it('shows numerals in display for Tajik', () => {
    expect(buildReadback(NUMBER, 'tg').display).toBe('+992 90 000 0000');
  });
});

describe('US-05.6: chunks joined by commas', () => {
  it('splits +992900000000 into the country code and groups', () => {
    for (const lang of LANGS) {
      expect(buildReadback(NUMBER, lang).chunks, lang).toEqual(['992', '90', '000', '0000']);
    }
  });

  it('keeps the digit order and count', () => {
    for (const lang of LANGS) {
      const rb = buildReadback(NUMBER, lang);
      expect(rb.chunks.join(''), lang).toBe('992900000000');
    }
  });

  it('joins the spoken chunks with ", " in English', () => {
    const rest = afterPlus(buildReadback(NUMBER, 'en').spoken, 'en');
    expect(rest.split(', ')).toEqual([
      'nine nine two',
      'nine zero',
      'zero zero zero',
      'zero zero zero zero',
    ]);
  });

  it('joins the spoken chunks with ", " in Russian and Tajik', () => {
    const expected = ['992', '90', '000', '0000'].map((c) => wordsOfDigits(c, 'ru'));
    for (const lang of ['ru', 'tg'] as const) {
      const rest = afterPlus(buildReadback(NUMBER, lang).spoken, lang);
      expect(rest.split(', '), lang).toEqual(expected);
    }
  });

  it('uses one chunk per comma-separated group', () => {
    for (const lang of LANGS) {
      const rb = buildReadback(NUMBER, lang);
      const rest = afterPlus(rb.spoken, lang);
      expect(rest.split(', ').length, lang).toBe(rb.chunks.length);
    }
  });
});

describe('US-05.3 and 05.8: display', () => {
  it('is +992 90 000 0000 for +992900000000 in every language', () => {
    for (const lang of LANGS) {
      expect(buildReadback(NUMBER, lang).display, lang).toBe('+992 90 000 0000');
    }
  });

  it('holds only digits, plus and spaces', () => {
    for (const lang of LANGS) {
      expect(buildReadback(NUMBER, lang).display, lang).toMatch(/^\+?[0-9 ]+$/);
    }
  });

  it('equals the number once spaces are removed (US-05.11)', () => {
    for (const lang of LANGS) {
      expect(buildReadback(NUMBER, lang).display.replace(/ /g, ''), lang).toBe(NUMBER);
    }
  });

  it('contains no markup', () => {
    for (const lang of LANGS) {
      expect(buildReadback(NUMBER, lang).display, lang).not.toMatch(/[<>&"'`]/);
    }
  });
});

describe('US-05.1: another number', () => {
  it('reads +992550000123 digit by digit', () => {
    const n = num('+992550000123');
    const rest = afterPlus(buildReadback(n, 'en').spoken, 'en');
    const words = rest.split(/[,\s]+/).filter((w) => w !== '');
    expect(words).toEqual(
      [...'992550000123'].map((d) => EN_WORDS[Number(d)]),
    );
    expect(buildReadback(n, 'en').chunks.join('')).toBe('992550000123');
  });
});

describe('US-05.7: renderReadbackSentence', () => {
  const rb = buildReadback(NUMBER, 'en');

  it('replaces {digits} with the spoken text', () => {
    expect(renderReadbackSentence('I heard: {digits}. Is that right?', rb)).toBe(
      `I heard: ${rb.spoken}. Is that right?`,
    );
  });

  it('leaves the rest of the template unchanged', () => {
    const out = renderReadbackSentence('I heard: {digits}. Is that right?', rb);
    expect(out.startsWith('I heard: ')).toBe(true);
    expect(out.endsWith('. Is that right?')).toBe(true);
  });

  it('replaces only {digits}, not other braces', () => {
    const out = renderReadbackSentence('{name} {digits} {other}', rb);
    expect(out).toBe(`{name} ${rb.spoken} {other}`);
  });

  it('returns a template without {digits} unchanged', () => {
    expect(renderReadbackSentence('Is that right?', rb)).toBe('Is that right?');
  });

  it('does not use display or chunks in place of spoken', () => {
    const out = renderReadbackSentence('{digits}', rb);
    expect(out).toBe(rb.spoken);
    expect(out).not.toMatch(/[0-9]/);
  });

  it('puts Russian digit words inside a Tajik sentence', () => {
    // TODO(native review): the Tajik sentence is a placeholder for the i18n `readback` text.
    const tg = buildReadback(NUMBER, 'tg');
    const out = renderReadbackSentence('Ман шунидам: {digits}. Дуруст аст?', tg);
    expect(out).toBe(`Ман шунидам: ${tg.spoken}. Дуруст аст?`);
  });
});
