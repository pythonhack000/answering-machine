// Phrase matching on caller transcripts and model text (design 2, US-12.12).
// Both sides are reduced to one form, so case, punctuation, "ё" and spacing never
// decide a match.

// Apostrophes are removed, not turned into spaces, so "I'm" becomes "im" as the
// phrase tables in phrases.ts expect.
const APOSTROPHES = /['\u2019\u02BC\u2018`]/g;
// Anything that is not a letter, a combining mark (Tajik "ӣ" can arrive decomposed)
// or a digit separates words.
const NOT_WORD_CHAR = /[^\p{L}\p{M}\p{N}]+/gu;

export function normaliseForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(APOSTROPHES, '')
    .replace(/ё/g, 'е')
    .replace(NOT_WORD_CHAR, ' ')
    .trim();
}

export function matchesAny(text: string, phrases: readonly string[]): boolean {
  const haystack = ` ${normaliseForMatch(text)} `;
  for (const phrase of phrases) {
    const needle = normaliseForMatch(phrase);
    if (needle === '') continue;
    // Padding with spaces makes the match whole-word: "real" is not found in "surreal".
    if (haystack.includes(` ${needle} `)) return true;
  }
  return false;
}
