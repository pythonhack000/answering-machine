// Output filter for generated Haunt lines (US-12.19, D8, voice.md "Hard rules for Haunt").
//
// A scammer might try any data the machine says on a real person, so a line that
// carries digits, a link, an address or a card-like number never reaches the speaker.
// The machine replaces a rejected line with a stall template. The filter does not
// repair text: it returns the input unchanged or null.

import { TABLES } from '../phone/digit-words';

// Digits that are only separated by spaces or dashes are one run ("1 2 3", "1-2-3").
// Unicode dashes and any whitespace count as separators, so a model cannot slip a run
// through with a no-break space.
const DIGIT_GAP = /(?<=\p{Nd})[\s\-\u2010-\u2015]+(?=\p{Nd})/gu;
const DIGIT_RUN = /\p{Nd}{3}/u;
// A 13 to 19 digit card number is always caught by DIGIT_RUN, because it holds a run of
// 3 or more. It has no separate pattern on purpose.

const SCHEME = /[a-z][a-z0-9+.-]*:\/\//i;
const WWW = /www\./i;
// A dotted host needs a known-looking top-level domain, so "Hold on. Where was I?"
// and "Mr. Smith" pass. The list is short and common, not exhaustive.
const TLDS =
  'com|org|net|io|ru|tj|info|biz|me|co|app|xyz|top|site|online|edu|gov|uz|kz|ua|de|uk|us|su|ir|cn';
const DOTTED_HOST = new RegExp(`[\\p{L}\\p{N}-]\\.(?:${TLDS})(?![\\p{L}\\p{N}])`, 'iu');

// Any "@" between two non-space characters. Stricter than a full address check on purpose.
const EMAIL = /[^\s@\uFF20]\s*[@\uFF20]\s*[^\s@\uFF20]/u;

// Spelled digits: three in a row carry the same data as three numerals.
const MAX_SPELLED_RUN = 2;
const WORD_SPLIT = /[^\p{L}\p{M}\d]+/u;

// Same folding as the tokeniser, so spelling variants Whisper or a model produces
// ("ё", "ӯ", "ҷ", "ҳ") still hit a table entry.
function fold(s: string): string {
  return s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/ӯ/g, 'у')
    .replace(/ҷ/g, 'ч')
    .replace(/ҳ/g, 'х');
}

// All three languages are checked together, whatever the call language is, because
// callers and models mix Russian and Tajik.
const DIGIT_WORDS: ReadonlySet<string> = new Set(
  (['en', 'ru', 'tg'] as const).flatMap((lang) => Object.keys(TABLES[lang].digits).map(fold)),
);

function hasDigitRun(text: string): boolean {
  return DIGIT_RUN.test(text.replace(DIGIT_GAP, ''));
}

function hasUrl(text: string): boolean {
  return SCHEME.test(text) || WWW.test(text) || DOTTED_HOST.test(text);
}

function hasSpelledDigitRun(text: string): boolean {
  let run = 0;
  for (const token of fold(text).split(WORD_SPLIT)) {
    if (token === '') continue;
    if (DIGIT_WORDS.has(token)) {
      run += 1;
      if (run > MAX_SPELLED_RUN) return true;
    } else {
      run = 0;
    }
  }
  return false;
}

export function filterHauntOutput(text: string): string | null {
  if (hasDigitRun(text)) return null;
  if (hasUrl(text)) return null;
  if (EMAIL.test(text)) return null;
  if (hasSpelledDigitRun(text)) return null;
  return text;
}
