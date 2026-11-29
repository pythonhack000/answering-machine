// Read-back text for a confirmed-looking number (US-05, design 4.4).
//
// The number is spoken digit by digit, never as grouped numbers, so the caller can hear
// a mistake. Tajik calls are read by a Russian voice (voice.md, Tajik fallback), so tg
// uses the Russian words. The output is only text: the shell speaks `spoken` and
// renders `display` with textContent.

import type { E164, Lang } from '../types';
import { SPOKEN_DIGIT } from './digit-words';

export interface Readback {
  // "plus 992 ..." as words, chunks joined by ", " so the speech engine pauses.
  readonly spoken: string;
  // "+992 90 000 0000" style: digits, "+" and single spaces only.
  readonly display: string;
  // Digit groups without separators. Joined, they are the digits of the number.
  readonly chunks: readonly string[];
}

// Known calling-code lengths, longest prefix first. Any other prefix falls back to
// three digits, which only changes where the first pause falls, never a digit.
const KNOWN_CALLING_CODES: readonly string[] = ['992', '7', '1'];
const DEFAULT_CODE_LENGTH = 3;

// TODO(native review): the Russian plus word, also used for tg.
const PLUS_WORD: Readonly<Record<'en' | 'ru', string>> = {
  en: 'plus',
  ru: 'плюс',
};

function splitCallingCode(digits: string): { readonly code: string; readonly rest: string } {
  const known = KNOWN_CALLING_CODES.find((c) => digits.startsWith(c));
  const length = known !== undefined ? known.length : Math.min(DEFAULT_CODE_LENGTH, digits.length);
  return { code: digits.slice(0, length), rest: digits.slice(length) };
}

// Groups the national part: a first group of 2, then groups of 3, and the last group
// takes up to 4 digits. A short rest stays one group. A group is never a single digit
// unless the whole rest is one digit.
function groupRest(rest: string): readonly string[] {
  if (rest.length <= 4) {
    return rest === '' ? [] : [rest];
  }
  const groups: string[] = [rest.slice(0, 2)];
  let i = 2;
  while (rest.length - i > 4) {
    groups.push(rest.slice(i, i + 3));
    i += 3;
  }
  groups.push(rest.slice(i));
  return groups;
}

function chunkDigits(digits: string): readonly string[] {
  const { code, rest } = splitCallingCode(digits);
  return [code, ...groupRest(rest)];
}

function wordsFor(chunk: string, table: readonly string[]): string {
  return [...chunk].map((d) => table[Number(d)] ?? '').join(' ');
}

export function buildReadback(number: E164, lang: Lang): Readback {
  const digits = number.slice(1);
  const chunks = chunkDigits(digits);
  const voice = lang === 'en' ? 'en' : 'ru';
  const table = SPOKEN_DIGIT[voice];
  const spokenChunks = chunks.map((c) => wordsFor(c, table)).join(', ');
  return {
    spoken: `${PLUS_WORD[voice]} ${spokenChunks}`,
    display: `+${chunks.join(' ')}`,
    chunks,
  };
}

// Replaces only the {digits} placeholder. A function replacer keeps "$" in the spoken
// text from being read as a replacement pattern.
export function renderReadbackSentence(template: string, rb: Readback): string {
  return template.replaceAll('{digits}', () => rb.spoken);
}
