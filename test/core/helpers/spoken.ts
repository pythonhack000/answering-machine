// Test-only renderer: digits to spoken words, per language.
//
// It keeps its own word lists on purpose. If it imported the tables from
// src/core/phone/digit-words.ts, a wrong table entry would be wrong on both sides
// of a round-trip test and the test would still pass. Only the `Lang` type comes
// from src. Used by normalise.test.ts, normalise.property.test.ts and the
// read-back tests.

import type { Lang } from '../../../src/core/types';

// Index = digit. Tajik uses the first spelling of each word in digit-words.ts.
const WORDS: Readonly<Record<Lang, readonly string[]>> = {
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
  ru: ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'],
  tg: ['нол', 'як', 'ду', 'се', 'чор', 'панҷ', 'шаш', 'ҳафт', 'ҳашт', 'нӯҳ'],
};

const PLUS: Readonly<Record<Lang, string>> = { en: 'plus', ru: 'плюс', tg: 'плюс' };

// Repeat words. Tajik has none until a native speaker supplies them (design D15),
// so a Tajik run is always written out digit by digit.
const REPEAT: Readonly<Record<Lang, { readonly double: string; readonly triple: string } | null>> = {
  en: { double: 'double', triple: 'triple' },
  ru: { double: 'дважды', triple: 'трижды' },
  tg: null,
};

export interface SpokenOpts {
  // Put the plus word first. Also set when `digits` starts with "+".
  readonly plus?: boolean;
  // Write a run of 2 equal digits as "double d", where the language has the word.
  readonly double?: boolean;
  // Write a run of 3 equal digits as "triple d", where the language has the word.
  // With both flags, a run of 3 or more takes triple first, then double.
  readonly triple?: boolean;
  // Lengths of consecutive groups, from the start of the digits, that stay as
  // numerals ("992") instead of words. The rest is spoken. [3] on 992900000000
  // gives "992 nine zero ...". Groups longer than the input are cut to fit.
  readonly numeralGroups?: readonly number[];
}

function wordRuns(digits: string, lang: Lang, opts: SpokenOpts): string[] {
  const words = WORDS[lang];
  const repeat = REPEAT[lang];
  const out: string[] = [];
  let i = 0;
  while (i < digits.length) {
    const ch = digits.charAt(i);
    const word = words[Number(ch)];
    if (word === undefined) {
      throw new Error(`spokenOf: not a digit: ${ch}`);
    }
    let run = 1;
    while (i + run < digits.length && digits.charAt(i + run) === ch) {
      run += 1;
    }
    let left = run;
    while (left > 0) {
      if (repeat !== null && opts.triple === true && left >= 3) {
        out.push(repeat.triple, word);
        left -= 3;
      } else if (repeat !== null && opts.double === true && left >= 2) {
        out.push(repeat.double, word);
        left -= 2;
      } else {
        out.push(word);
        left -= 1;
      }
    }
    i += run;
  }
  return out;
}

export function spokenOf(digits: string, lang: Lang, opts: SpokenOpts = {}): string {
  const hasPlus = digits.startsWith('+');
  const body = hasPlus ? digits.slice(1) : digits;
  const parts: string[] = [];
  if (hasPlus || opts.plus === true) {
    parts.push(PLUS[lang]);
  }

  let pos = 0;
  for (const size of opts.numeralGroups ?? []) {
    if (pos >= body.length) {
      break;
    }
    const take = Math.max(0, Math.min(size, body.length - pos));
    if (take > 0) {
      parts.push(body.slice(pos, pos + take));
    }
    pos += take;
  }

  parts.push(...wordRuns(body.slice(pos), lang, opts));
  return parts.join(' ');
}
