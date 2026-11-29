import type { Lang } from '../types';

// This is a script test, not a language detector. It only checks whether the letters
// are Latin (en) or Cyrillic (ru, tg). It cannot tell Russian from Tajik, or English
// from any other Latin-script language, so `ru` and `tg` always give the same answer.
// Its job is to catch a model that answered in the wrong alphabet (US-13.19).

// Text inside quotes is a phrase quoted as spoken, and keeps the caller's language
// (voice.md). Straight, curly, low-9 and guillemet pairs are removed before counting.
// Single quotes are left alone because they are apostrophes in English.
const QUOTED = /"[^"]*"|“[^”]*”|„[^“”]*[“”]|«[^»]*»/gu;

const LATIN = /\p{Script=Latin}/gu;
const CYRILLIC = /\p{Script=Cyrillic}/gu;

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

export function looksLikeLang(text: string, lang: Lang): boolean {
  const unquoted = text.replace(QUOTED, ' ');
  const latin = countMatches(unquoted, LATIN);
  const cyrillic = countMatches(unquoted, CYRILLIC);
  // Text with no letters at all (digits, punctuation, or only a quoted phrase) proves
  // nothing about the language, so it does not pass.
  if (latin + cyrillic === 0) return false;
  // Majority, not purity, so one unquoted brand name such as "SMS" in a Russian
  // sentence does not fail the whole field.
  return lang === 'en' ? latin > cyrillic : cyrillic > latin;
}
