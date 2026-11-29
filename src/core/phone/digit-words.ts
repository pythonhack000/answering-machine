// Spoken-digit word tables for en, ru and tg. Data only, no logic beyond tablesFor.
//
// All words are lower-case and use "е" in place of "ё", the same folding the
// tokeniser applies before lookup. A table is a plain object, so one word maps to
// one digit by construction. No digit word may equal a plus, repeat or filler word
// (checked by test/core/digit-words.test.ts, P-N8).

import type { Lang } from '../types';

export type DigitChar = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9';

export interface WordTable {
  readonly digits: Readonly<Record<string, DigitChar>>;
  readonly plus: readonly string[];
  // "double" style words. Maps the word to how many times the next digit repeats.
  readonly repeat: Readonly<Record<string, 2 | 3>>;
  // Words and short phrases that carry no digit and are skipped.
  readonly filler: readonly string[];
}

const EN: WordTable = {
  digits: {
    zero: '0',
    oh: '0',
    o: '0',
    one: '1',
    two: '2',
    three: '3',
    four: '4',
    five: '5',
    six: '6',
    seven: '7',
    eight: '8',
    nine: '9',
  },
  plus: ['plus'],
  repeat: { double: 2, triple: 3 },
  filler: ['my number is', "it's", 'its', 'number', 'um', 'uh'],
};

// TODO(native review): Russian digit words, repeat words, plus words and filler.
const RU: WordTable = {
  digits: {
    ноль: '0',
    нуль: '0',
    один: '1',
    два: '2',
    три: '3',
    четыре: '4',
    пять: '5',
    шесть: '6',
    семь: '7',
    восемь: '8',
    девять: '9',
  },
  plus: ['плюс'],
  repeat: { дважды: 2, трижды: 3, 'два раза': 2, 'три раза': 3 },
  filler: ['мой номер', 'номер', 'это', 'ну', 'эм'],
};

// TODO(native review): Tajik digit words, spelling variants Whisper produces
// ("ӯ"/"у", "ҷ"/"ч", "ҳ"/"х"), plus words and filler. The repeat table stays empty
// until a native speaker supplies the words, so Tajik "double five" gives null.
const TG: WordTable = {
  digits: {
    сифр: '0',
    нол: '0',
    як: '1',
    ду: '2',
    се: '3',
    чор: '4',
    панҷ: '5',
    панч: '5',
    шаш: '6',
    ҳафт: '7',
    хафт: '7',
    ҳашт: '8',
    хашт: '8',
    нӯҳ: '9',
    нуҳ: '9',
  },
  plus: ['плюс'],
  repeat: {},
  filler: ['рақами ман', 'рақам', 'ин'],
};

export const TABLES: Readonly<Record<Lang, WordTable>> = {
  en: EN,
  ru: RU,
  tg: TG,
};

// Canonical word per digit (index = digit), used by the read-back. Tajik calls are
// read by a Russian voice, so tg uses the ru list (voice.md, Tajik fallback).
export const SPOKEN_DIGIT: Readonly<Record<'en' | 'ru', readonly string[]>> = {
  en: ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
  ru: ['ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять'],
};

// Tables a language accepts together, own table first. Words from any other table
// are unknown (US-02.4, US-02.7).
export function tablesFor(lang: Lang): readonly WordTable[] {
  switch (lang) {
    case 'en':
      return [TABLES.en];
    case 'ru':
      return [TABLES.ru, TABLES.tg];
    case 'tg':
      return [TABLES.tg, TABLES.ru];
  }
}
