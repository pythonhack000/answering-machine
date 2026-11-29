import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { scrubSpokenDigits } from '../../src/core/text/scrub-spoken';
import type { Lang } from '../../src/core/types';
import { RUNS } from './helpers/fc-runs';
import { spokenOf } from './helpers/spoken';

const MARK = '[number]';

describe('scrubSpokenDigits: runs of 6 or more', () => {
  it('replaces six English digit words', () => {
    expect(scrubSpokenDigits('one two three four five six', 'en', 6)).toBe(MARK);
  });

  it('keeps the words around the run', () => {
    const out = scrubSpokenDigits('my code is one two three four five six thanks', 'en', 6);
    expect(out).toContain(MARK);
    expect(out.startsWith('my code is')).toBe(true);
    expect(out.endsWith('thanks')).toBe(true);
    expect(out).not.toMatch(/\b(one|two|three|four|five|six)\b/);
  });

  it('replaces a longer English run as one marker', () => {
    const out = scrubSpokenDigits(spokenOf('99290000000', 'en'), 'en', 6);
    expect(out).toBe(MARK);
  });

  it('replaces six Russian digit words', () => {
    expect(scrubSpokenDigits('один два три четыре пять шесть', 'ru', 6)).toBe(MARK);
  });

  it('replaces a long Russian run inside a sentence', () => {
    const out = scrubSpokenDigits(`код ${spokenOf('123456789', 'ru')} вот`, 'ru', 6);
    expect(out).toBe(`код ${MARK} вот`);
  });

  it('replaces six Tajik digit words', () => {
    expect(scrubSpokenDigits(spokenOf('123456', 'tg'), 'tg', 6)).toBe(MARK);
  });

  it('accepts the Tajik spelling variants Whisper produces', () => {
    expect(scrubSpokenDigits('як ду се чор панч шаш хафт', 'tg', 6)).toBe(MARK);
  });

  it('replaces a run that mixes Russian and Tajik words, in a Tajik call', () => {
    const out = scrubSpokenDigits('панҷ шаш ҳафт ҳашт нӯҳ ноль', 'tg', 6);
    expect(out).toBe(MARK);
  });

  it('replaces a run that mixes Russian and Tajik words, in a Russian call', () => {
    const out = scrubSpokenDigits('один ду три чор пять шаш', 'ru', 6);
    expect(out).toBe(MARK);
  });

  it('ignores letter case', () => {
    const out = scrubSpokenDigits('One Two Three Four Five Six', 'en', 6);
    expect(out).toContain(MARK);
    expect(out).not.toMatch(/two/i);
  });

  it('replaces two separate runs separately', () => {
    const out = scrubSpokenDigits(
      'one two three four five six and then nine eight seven six five four',
      'en',
      6,
    );
    expect(out).toBe(`${MARK} and then ${MARK}`);
  });
});

describe('scrubSpokenDigits: runs of 5 or fewer', () => {
  it('leaves five English digit words alone', () => {
    const text = 'one two three four five';
    expect(scrubSpokenDigits(text, 'en', 6)).toBe(text);
  });

  it('leaves five Russian digit words alone', () => {
    const text = 'один два три четыре пять';
    expect(scrubSpokenDigits(text, 'ru', 6)).toBe(text);
  });

  it('leaves five Tajik digit words alone', () => {
    const text = 'як ду се чор панҷ';
    expect(scrubSpokenDigits(text, 'tg', 6)).toBe(text);
  });

  it('does not join digit words that an ordinary word separates', () => {
    const text = 'one two three and four five six';
    expect(scrubSpokenDigits(text, 'en', 6)).toBe(text);
  });

  it('does not join five digit words with a sixth after an unknown word', () => {
    const text = 'one two three four five please six';
    expect(scrubSpokenDigits(text, 'en', 6)).toBe(text);
  });

  it('follows the minRun argument', () => {
    expect(scrubSpokenDigits('one two three', 'en', 3)).toBe(MARK);
    expect(scrubSpokenDigits('one two three', 'en', 4)).toBe('one two three');
  });
});

describe('scrubSpokenDigits: repeat words', () => {
  it('counts "double five" as two digits', () => {
    expect(scrubSpokenDigits('nine double five one two three', 'en', 6)).toBe(MARK);
  });

  it('keeps the run at five when "double five" gives five digits', () => {
    const text = 'double five one two three';
    expect(scrubSpokenDigits(text, 'en', 6)).toBe(text);
  });

  it('counts "triple" as three digits', () => {
    expect(scrubSpokenDigits('triple five one two three', 'en', 6)).toBe(MARK);
  });

  it('counts the Russian repeat words', () => {
    expect(scrubSpokenDigits('трижды пять один два три', 'ru', 6)).toBe(MARK);
    const short = 'дважды пять один два три';
    expect(scrubSpokenDigits(short, 'ru', 6)).toBe(short);
  });
});

describe('scrubSpokenDigits: ordinary text', () => {
  const cases: ReadonlyArray<readonly [Lang, string]> = [
    ['en', 'Hello, I saw the listing and I would like to see the car on Saturday.'],
    ['en', 'I have two cats and three dogs'],
    ['en', 'The one and only offer'],
    ['ru', 'Здравствуйте, я видел объявление и хочу посмотреть машину в субботу.'],
    ['ru', 'Мне нужно два билета на пять человек'],
    ['tg', 'Салом, ман эълонро дидам ва мехоҳам мошинро бубинам.'],
    ['tg', ''],
  ];

  for (const [lang, text] of cases) {
    it(`leaves "${text}" (${lang}) unchanged`, () => {
      expect(scrubSpokenDigits(text, lang, 6)).toBe(text);
    });
  }

  it('returns an empty string for an empty string', () => {
    expect(scrubSpokenDigits('', 'en', 6)).toBe('');
  });

  it('does not touch numerals (scrubDigitRuns handles those)', () => {
    const text = 'call 123456 now';
    expect(scrubSpokenDigits(text, 'en', 6)).toBe(text);
  });
});

describe('scrubSpokenDigits: idempotence', () => {
  it('gives the same result when applied twice (examples)', () => {
    const inputs: ReadonlyArray<readonly [Lang, string]> = [
      ['en', 'one two three four five six seven'],
      ['en', 'nine double five one two three please'],
      ['ru', 'код один два три четыре пять шесть'],
      ['tg', 'панҷ шаш ҳафт ҳашт нӯҳ ноль'],
      ['en', 'nothing to scrub here'],
    ];
    for (const [lang, text] of inputs) {
      const once = scrubSpokenDigits(text, lang, 6);
      expect(scrubSpokenDigits(once, lang, 6)).toBe(once);
    }
  });

  it('is idempotent for arbitrary sequences of digit words and ordinary words', () => {
    const vocab: Readonly<Record<Lang, readonly string[]>> = {
      en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'double', 'triple', 'and', 'hello', 'call'],
      ru: ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'дважды', 'и', 'привет'],
      tg: ['нол', 'як', 'ду', 'се', 'чор', 'панҷ', 'шаш', 'ҳафт', 'ҳашт', 'нӯҳ', 'салом', 'ва'],
    };
    const langs: readonly Lang[] = ['en', 'ru', 'tg'];
    fc.assert(
      fc.property(
        fc.constantFrom(...langs),
        fc.nat({ max: 1000 }),
        fc.array(fc.nat({ max: 1000 }), { maxLength: 24 }),
        fc.integer({ min: 1, max: 8 }),
        (lang, _unused, picks, minRun) => {
          const words = vocab[lang];
          const text = picks.map((p) => words[p % words.length] ?? '').join(' ');
          const once = scrubSpokenDigits(text, lang, minRun);
          expect(scrubSpokenDigits(once, lang, minRun)).toBe(once);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('never throws on arbitrary strings', () => {
    const langs: readonly Lang[] = ['en', 'ru', 'tg'];
    fc.assert(
      fc.property(fc.constantFrom(...langs), fc.string(), fc.integer({ min: 1, max: 10 }), (lang, text, minRun) => {
        expect(typeof scrubSpokenDigits(text, lang, minRun)).toBe('string');
      }),
      { numRuns: RUNS },
    );
  });
});
