import fc from 'fast-check';
import { describe, it } from 'vitest';
import { E164_PATTERN } from '../../src/core/phone/e164';
import { normalisePhone } from '../../src/core/phone/normalise';
import type { Lang } from '../../src/core/types';
import { RUNS } from './helpers/fc-runs';
import { arbE164, arbJunkString, arbLang, arbMessyNumberInput, arbNumberConfig } from './helpers/phone-arbitraries';
import { spokenOf } from './helpers/spoken';

// Properties P-N1 to P-N7 and P-N9 of design 8.4. P-N8 (word tables) lives in
// digit-words.test.ts. Spoken forms come from helpers/spoken.ts, which keeps its own
// word lists, so a wrong table entry in src cannot cancel itself out here.
// Failing seeds go into the test as regression cases (tasks.md, property runs).

const PARAMS = { numRuns: RUNS };

const DIGIT_CHARS = '0123456789'.split('');

// Digit-heavy input with the separators and words a real transcript holds.
const TOKEN_SOUP = [
  '+', '00', '992', '90', '000', '0000', '5', '12', '7',
  'nine', 'zero', 'plus', 'double', 'triple', 'banana',
  'девять', 'ноль', 'плюс', 'дважды', 'два раза',
  'нӯҳ', 'сифр', '-', '(', ')', '.', ',',
] as const;

const arbTokenSoup: fc.Arbitrary<string> = fc
  .array(fc.constantFrom(...TOKEN_SOUP), { maxLength: 16 })
  .map((parts) => parts.join(' '));

const arbDigitString = (min: number, max: number): fc.Arbitrary<string> =>
  fc.array(fc.constantFrom(...DIGIT_CHARS), { minLength: min, maxLength: max }).map((d) => d.join(''));

const arbAnyInput: fc.Arbitrary<string> = fc.oneof(
  arbJunkString,
  arbTokenSoup,
  arbDigitString(0, 20),
  arbDigitString(0, 20).map((d) => `+${d}`),
  arbMessyNumberInput.map((m) => m.input),
);

describe('P-N1: output is null or a valid E.164 number (US-01.1)', () => {
  it('holds for junk, token soup, digit strings and messy numbers', () => {
    fc.assert(
      fc.property(arbAnyInput, arbLang, arbNumberConfig, (input, lang, config) => {
        const out = normalisePhone(input, lang, config);
        return out === null || E164_PATTERN.test(out);
      }),
      PARAMS,
    );
  });
});

describe('P-N2: idempotent on its own output (US-01.12)', () => {
  it('normalising a result gives the same result, in every language and config', () => {
    fc.assert(
      fc.property(arbAnyInput, arbLang, arbNumberConfig, arbLang, arbNumberConfig, (input, lang, config, lang2, config2) => {
        const once = normalisePhone(input, lang, config);
        if (once === null) {
          return true;
        }
        return normalisePhone(once, lang2, config2) === once;
      }),
      PARAMS,
    );
  });
});

describe('P-N3: keypad round trip (US-01.13)', () => {
  it('a typed E.164 number normalises to itself', () => {
    fc.assert(
      fc.property(arbE164, arbLang, arbNumberConfig, (n, lang, config) => normalisePhone(n, lang, config) === n),
      PARAMS,
    );
  });

  it('the same digits with 00 in front instead of the plus give the same number', () => {
    fc.assert(
      fc.property(arbE164, arbLang, arbNumberConfig, (n, lang, config) => normalisePhone(`00${n.slice(1)}`, lang, config) === n),
      PARAMS,
    );
  });
});

describe('P-N4: spoken round trip per language (US-01.14, US-02.8, US-03.6)', () => {
  it('words, with double and triple where the language has them, give the typed result', () => {
    fc.assert(
      fc.property(
        arbE164,
        arbLang,
        arbNumberConfig,
        fc.boolean(),
        fc.boolean(),
        (n, lang, config, double, triple) => {
          const spoken = spokenOf(n, lang, { double, triple });
          return normalisePhone(spoken, lang, config) === normalisePhone(n, lang, config);
        },
      ),
      PARAMS,
    );
  });

  it('words with a leading numeral group (Whisper style) give the same number', () => {
    fc.assert(
      fc.property(
        arbE164,
        arbLang,
        arbNumberConfig,
        fc.integer({ min: 1, max: 4 }),
        fc.boolean(),
        (n, lang, config, group, double) => {
          const spoken = spokenOf(n, lang, { double, numeralGroups: [group] });
          return normalisePhone(spoken, lang, config) === n;
        },
      ),
      PARAMS,
    );
  });

  it('every messy but unambiguous form, with optional filler, gives the source number', () => {
    fc.assert(
      fc.property(arbMessyNumberInput, arbNumberConfig, (m, config) => normalisePhone(m.input, m.lang, config) === m.number),
      PARAMS,
    );
  });
});

describe('P-N5: pure (US-01.15)', () => {
  it('the same arguments give the same result, whatever was called in between', () => {
    fc.assert(
      fc.property(arbAnyInput, arbAnyInput, arbLang, arbLang, arbNumberConfig, arbNumberConfig, (x, y, lx, ly, cx, cy) => {
        const first = normalisePhone(x, lx, cx);
        normalisePhone(y, ly, cy);
        const second = normalisePhone(x, lx, cx);
        return first === second;
      }),
      PARAMS,
    );
  });
});

describe('P-N6: no invention (US-01.9)', () => {
  // A national number with one digit removed is incomplete. The result is null, or
  // another number that is itself a valid reading of the shortened digits (as typed,
  // behind the calling code, or behind a leading 00 international prefix). It is
  // never the original number and never a padded one.
  it('removing one digit never gives back the original number or a padded one', () => {
    const arbCase = arbNumberConfig.chain((config) => {
      const { callingCode, nationalLength, trunkPrefix } = config.defaultCountry;
      return fc
        .constantFrom(...nationalLength)
        .chain((len) =>
          fc.tuple(
            fc.integer({ min: 1, max: 9 }).filter((d) => trunkPrefix === null || String(d) !== trunkPrefix.charAt(0)),
            arbDigitString(len - 1, len - 1),
            fc.nat({ max: len - 1 }),
          ),
        )
        .map(([first, rest, at]) => ({ config, callingCode, trunkPrefix, national: `${first}${rest}`, at }));
    });

    fc.assert(
      fc.property(arbCase, arbLang, ({ config, callingCode, trunkPrefix, national, at }, lang) => {
        const original = `+${callingCode}${national}`;
        const shortened = national.slice(0, at) + national.slice(at + 1);
        const out = normalisePhone(shortened, lang, config);
        if (out === null) {
          return true;
        }
        const stripped =
          trunkPrefix !== null && shortened.startsWith(trunkPrefix) ? shortened.slice(trunkPrefix.length) : shortened;
        const valid = [`+${shortened}`, `+${callingCode}${stripped}`];
        // Design 4.2 step 4: digits that start with the international prefix 00 are
        // read as '+' plus the rest. Removing a digit can leave such a prefix, and
        // that reading uses only digits the caller gave, so it is valid. A leading
        // '+' cannot occur here (the shortened string is digits only), and design 4.2
        // lists no international prefix besides '+' and 00.
        if (shortened.startsWith('00')) {
          valid.push(`+${shortened.slice(2)}`);
        }
        return out !== original && valid.includes(out);
      }),
      PARAMS,
    );
  });
});

describe('P-N7: a hidden gap gives null (US-01.11)', () => {
  it('an unknown word between two spoken digits gives null', () => {
    fc.assert(
      fc.property(
        arbE164,
        arbLang,
        arbNumberConfig,
        fc.nat(),
        fc.constantFrom('banana', 'hello', 'xyz'),
        (n, lang, config, pick, unknown) => {
          const parts = spokenOf(n, lang).split(' ');
          // parts[0] is the plus word, parts[1..] are digit words. A gap needs a
          // digit on both sides, so it goes before an index in 2..length-1.
          const at = 2 + (pick % (parts.length - 2));
          const withGap = [...parts.slice(0, at), unknown, ...parts.slice(at)].join(' ');
          return normalisePhone(withGap, lang, config) === null;
        },
      ),
      PARAMS,
    );
  });
});

describe('P-N9: repeat words (US-03.4 to US-03.7)', () => {
  const LANGS_WITH_REPEAT: readonly Lang[] = ['en', 'ru'];
  const arbHead = fc
    .tuple(fc.integer({ min: 1, max: 9 }), arbDigitString(0, 8))
    .map(([first, rest]) => `${first}${rest}`);

  it('"repeat-word(k) d" gives the digit d written k times', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...LANGS_WITH_REPEAT),
        arbNumberConfig,
        arbHead,
        fc.constantFrom(...DIGIT_CHARS),
        fc.constantFrom(2, 3),
        arbDigitString(0, 4),
        (lang, config, head, d, k, tail) => {
          fc.pre(head.length + k + tail.length >= 7 && head.length + k + tail.length <= 15);
          const repeated = spokenOf(d.repeat(k), lang, k === 2 ? { double: true } : { triple: true });
          const parts = [spokenOf(`+${head}`, lang), repeated, tail === '' ? '' : spokenOf(tail, lang)];
          const input = parts.filter((p) => p !== '').join(' ');
          return normalisePhone(input, lang, config) === `+${head}${d.repeat(k)}${tail}`;
        },
      ),
      PARAMS,
    );
  });

  it('a repeat word as the last token gives null', () => {
    fc.assert(
      fc.property(arbE164, fc.constantFrom(...LANGS_WITH_REPEAT), arbNumberConfig, fc.constantFrom(2, 3), (n, lang, config, k) => {
        const word = spokenOf('5'.repeat(k), lang, k === 2 ? { double: true } : { triple: true }).split(' ')[0] ?? '';
        return normalisePhone(`${spokenOf(n, lang)} ${word}`, lang, config) === null;
      }),
      PARAMS,
    );
  });

  it('a repeat word followed by another repeat word gives null', () => {
    fc.assert(
      fc.property(arbE164, fc.constantFrom(...LANGS_WITH_REPEAT), arbNumberConfig, (n, lang, config) => {
        const word = spokenOf('55', lang, { double: true }).split(' ')[0] ?? '';
        const five = spokenOf('5', lang);
        return normalisePhone(`${spokenOf(n, lang)} ${word} ${word} ${five}`, lang, config) === null;
      }),
      PARAMS,
    );
  });

  it('English repeat words mean nothing under tg, because the Tajik repeat table is empty', () => {
    fc.assert(
      fc.property(arbE164, arbNumberConfig, fc.constantFrom('double', 'triple'), fc.nat(), (n, config, word, pick) => {
        const parts = spokenOf(n, 'tg').split(' ');
        const at = 1 + (pick % (parts.length - 1));
        const withRepeat = [...parts.slice(0, at), word, ...parts.slice(at)].join(' ');
        return normalisePhone(withRepeat, 'tg', config) === null;
      }),
      PARAMS,
    );
  });
});
