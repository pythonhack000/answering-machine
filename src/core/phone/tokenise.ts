// Splits a spoken or typed number into tokens for normalisePhone (design 4.2).
//
// The tokeniser only classifies. It never decides whether the number is valid and it
// never guesses: a word that is not in an accepted table becomes `unknown`, and the
// normaliser decides what an unknown word means. `unknown` carries no text, so a
// caller's words travel no further than this module.

import type { Lang } from '../types';
import { tablesFor } from './digit-words';
import type { DigitChar } from './digit-words';

export type Token =
  | { readonly tag: 'digits'; readonly digits: string }
  | { readonly tag: 'word'; readonly digit: DigitChar }
  | { readonly tag: 'plus' }
  | { readonly tag: 'repeat'; readonly count: 2 | 3 }
  | { readonly tag: 'filler' }
  | { readonly tag: 'unknown' };

// Same folding on the input and on the table keys, so a spelling variant that Whisper
// or a keyboard produces ("ё", "ӯ", "ҷ", "ҳ") finds the table entry.
function fold(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/ӯ/g, 'у')
    .replace(/ҷ/g, 'ч')
    .replace(/ҳ/g, 'х')
    .replace(/[\u2018\u2019]/g, "'");
}

interface Lookup {
  readonly phrases: ReadonlyMap<string, Token>;
  readonly maxWords: number;
}

function wordsOf(s: string): string[] {
  return fold(s)
    .split(/\s+/u)
    .filter((w) => w.length > 0);
}

function buildLookup(lang: Lang): Lookup {
  const phrases = new Map<string, Token>();
  let maxWords = 1;
  // Tables come own-language first. The first entry for a phrase wins.
  const add = (phrase: string, token: Token): void => {
    const words = wordsOf(phrase);
    if (words.length === 0) return;
    const key = words.join(' ');
    if (!phrases.has(key)) phrases.set(key, token);
    if (words.length > maxWords) maxWords = words.length;
  };
  for (const table of tablesFor(lang)) {
    for (const [w, d] of Object.entries(table.digits)) add(w, { tag: 'word', digit: d });
    for (const w of table.plus) add(w, { tag: 'plus' });
    for (const [w, count] of Object.entries(table.repeat)) add(w, { tag: 'repeat', count });
    for (const w of table.filler) add(w, { tag: 'filler' });
  }
  return { phrases, maxWords };
}

const LOOKUPS: Readonly<Record<Lang, Lookup>> = {
  en: buildLookup('en'),
  ru: buildLookup('ru'),
  tg: buildLookup('tg'),
};

const NUMERALS = /^[0-9]+$/;

export function tokenise(input: string, lang: Lang): Token[] {
  // "+" is split off so "+992" and "+ 992" give the same tokens. The listed
  // separators become spaces, so they never turn into unknown tokens.
  const words = fold(input)
    .replace(/\+/g, ' + ')
    .replace(/[-.(),]/g, ' ')
    .split(/\s+/u)
    .filter((w) => w.length > 0);

  const { phrases, maxWords } = LOOKUPS[lang];
  const tokens: Token[] = [];
  let i = 0;
  while (i < words.length) {
    const w = words[i] ?? '';
    if (w === '+') {
      tokens.push({ tag: 'plus' });
      i += 1;
      continue;
    }
    if (NUMERALS.test(w)) {
      tokens.push({ tag: 'digits', digits: w });
      i += 1;
      continue;
    }
    // Longest phrase first, so "два раза" is one repeat token and not the digit two.
    let matched: Token | undefined;
    let used = 1;
    for (let len = Math.min(maxWords, words.length - i); len >= 1; len -= 1) {
      const hit = phrases.get(words.slice(i, i + len).join(' '));
      if (hit !== undefined) {
        matched = hit;
        used = len;
        break;
      }
    }
    tokens.push(matched ?? { tag: 'unknown' });
    i += used;
  }
  return tokens;
}
