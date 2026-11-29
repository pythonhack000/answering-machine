// fast-check arbitraries for the phone number properties (design 8.2).
//
// Spoken forms come from helpers/spoken.ts, which keeps its own word lists, so a
// wrong table entry in src cannot cancel itself out in a round trip. Every messy
// form here is international (plus word, "+" or "00"), so the expected result is
// the source number whatever the default country config is.

import fc from 'fast-check';
import { asE164 } from '../../../src/core/phone/e164';
import type { E164, Lang } from '../../../src/core/types';
import { spokenOf } from './spoken';

// Same shape as NumberConfig in src/core/phone/normalise.ts. Declared here so this
// helper does not depend on a file that lands in a later task. Structural typing
// makes the two interchangeable.
export interface TestNumberConfig {
  readonly defaultCountry: {
    readonly callingCode: string;
    readonly nationalLength: readonly number[];
    readonly trunkPrefix: string | null;
  };
}

export const arbLang: fc.Arbitrary<Lang> = fc.constantFrom<Lang>('en', 'ru', 'tg');

const arbDigit = fc.integer({ min: 0, max: 9 }).map((d) => String(d));

// A repeated digit appears often so the double and triple forms are exercised.
const arbDigitRun = fc
  .tuple(arbDigit, fc.integer({ min: 1, max: 4 }))
  .map(([d, n]) => d.repeat(n));

function toE164(digits: string): E164 {
  const n = asE164(`+${digits}`);
  if (n === null) {
    throw new Error(`arbE164 built an invalid number: +${digits}`);
  }
  return n;
}

// Tajik-style numbers (+992 and 9 digits) are over-weighted, the rest cover every
// legal length from 7 to 15 digits.
export const arbE164: fc.Arbitrary<E164> = fc.oneof(
  { weight: 2, arbitrary: fc.array(arbDigit, { minLength: 9, maxLength: 9 }).map((d) => toE164(`992${d.join('')}`)) },
  {
    weight: 3,
    arbitrary: fc
      .tuple(
        fc.integer({ min: 1, max: 9 }).map((d) => String(d)),
        fc.array(arbDigit, { minLength: 6, maxLength: 14 }),
      )
      .map(([first, rest]) => toE164(`${first}${rest.join('')}`)),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(
        fc.integer({ min: 1, max: 9 }).map((d) => String(d)),
        fc.array(arbDigitRun, { minLength: 2, maxLength: 4 }),
      )
      .filter(([first, runs]) => {
        const len = first.length + runs.join('').length;
        return len >= 7 && len <= 15;
      })
      .map(([first, runs]) => toE164(`${first}${runs.join('')}`)),
  },
);

const FIXED_CONFIGS: readonly TestNumberConfig[] = [
  { defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null } },
  { defaultCountry: { callingCode: '7', nationalLength: [10], trunkPrefix: '8' } },
  { defaultCountry: { callingCode: '1', nationalLength: [10], trunkPrefix: null } },
];

// Generated configs keep callingCode.length + national length within 15 digits.
const arbGeneratedConfig: fc.Arbitrary<TestNumberConfig> = fc
  .tuple(
    fc.integer({ min: 1, max: 3 }),
    fc.integer({ min: 1, max: 9 }),
    fc.array(fc.integer({ min: 6, max: 12 }), { minLength: 1, maxLength: 2 }),
    fc.constantFrom<string | null>(null, '0', '8'),
  )
  .map(([codeLen, firstDigit, lengths, trunkPrefix]) => {
    const rest = String(firstDigit) + '0'.repeat(codeLen - 1);
    return {
      defaultCountry: {
        callingCode: rest.slice(0, codeLen),
        nationalLength: lengths.filter((n) => codeLen + n <= 15),
        trunkPrefix,
      },
    };
  })
  .filter((c) => c.defaultCountry.nationalLength.length > 0);

export const arbNumberConfig: fc.Arbitrary<TestNumberConfig> = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...FIXED_CONFIGS) },
  { weight: 1, arbitrary: arbGeneratedConfig },
);

// For crash tests: normaliser and parsers must return, never throw.
export const arbJunkString: fc.Arbitrary<string> = fc.oneof(
  fc.string(),
  fc.string({ unit: 'binary' }),
  fc.string({ unit: fc.constantFrom('{', '}', '"', '\\', ',', ':', '`', ' ', 'a', '1', '+', '-') }),
);

const FILLER: Readonly<Record<Lang, readonly string[]>> = {
  en: ['my number is', "it's", 'number', 'um'],
  ru: ['мой номер', 'номер', 'это'],
  tg: ['рақами ман', 'рақам', 'ин'],
};

export type MessyForm =
  | 'keypad'
  | 'spaced'
  | 'punctuated'
  | 'double_zero'
  | 'words'
  | 'words_repeat'
  | 'mixed';

export interface MessyNumberInput {
  readonly number: E164;
  readonly lang: Lang;
  readonly form: MessyForm;
  // What a caller or Whisper might produce. Normalising it with `lang` must give `number`.
  readonly input: string;
}

function digitsOf(n: E164): string {
  return n.slice(1);
}

// Splits `digits` into pieces of the given sizes, the last piece takes the rest.
function groupBy(digits: string, sizes: readonly number[]): string[] {
  const out: string[] = [];
  let pos = 0;
  for (const size of sizes) {
    if (pos >= digits.length) {
      break;
    }
    out.push(digits.slice(pos, pos + size));
    pos += size;
  }
  if (pos < digits.length) {
    out.push(digits.slice(pos));
  }
  return out;
}

const arbGroupSizes = fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 6 });
const arbSeparator = fc.constantFrom(' ', '-', '.', ' - ', '  ');

function render(
  n: E164,
  lang: Lang,
  form: MessyForm,
  sizes: readonly number[],
  sep: string,
  numeralPrefix: number,
): string {
  const digits = digitsOf(n);
  switch (form) {
    case 'keypad':
      return n;
    case 'spaced':
      return `+${groupBy(digits, sizes).join(sep)}`;
    case 'punctuated': {
      const groups = groupBy(digits, sizes);
      const wrapped = groups.map((g, i) => (i === 1 ? `(${g})` : g));
      return `+${wrapped.join(sep)}`;
    }
    case 'double_zero':
      return `00${groupBy(digits, sizes).join(sep)}`;
    case 'words':
      return spokenOf(n, lang);
    case 'words_repeat':
      return spokenOf(n, lang, { double: true, triple: true });
    case 'mixed':
      return spokenOf(n, lang, { double: true, numeralGroups: [numeralPrefix] });
  }
}

// A number rendered in one of several messy but unambiguous forms, with an optional
// leading filler phrase in the call language.
export const arbMessyNumberInput: fc.Arbitrary<MessyNumberInput> = fc
  .tuple(
    arbE164,
    arbLang,
    fc.constantFrom<MessyForm>(
      'keypad',
      'spaced',
      'punctuated',
      'double_zero',
      'words',
      'words_repeat',
      'mixed',
    ),
    arbGroupSizes,
    arbSeparator,
    fc.integer({ min: 1, max: 4 }),
    fc.boolean(),
    fc.nat(),
  )
  .map(([number, lang, form, sizes, sep, numeralPrefix, withFiller, fillerPick]) => {
    const body = render(number, lang, form, sizes, sep, numeralPrefix);
    const fillers = FILLER[lang];
    const filler = fillers[fillerPick % fillers.length];
    const input = withFiller && filler !== undefined ? `${filler} ${body}` : body;
    return { number, lang, form, input };
  });
