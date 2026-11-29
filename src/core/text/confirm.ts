// Spoken yes or no for the read-back confirmation (design D12, US-09.5, US-09.6).
// Anything that is not a clear yes or a clear no is "unclear", and the machine
// treats unclear as "not confirmed", so an unconfirmed number is never saved.

import type { Lang } from '../types';
import { PHRASES } from './phrases';
import { matchesAny, normaliseForMatch } from './match-phrase';

// Removes every whole-word occurrence of the phrases from the text. Needed because
// some "no" phrases contain a "yes" word ("not right", "дуруст нест"), and those
// must read as "no", not as an answer that holds both.
function withoutPhrases(text: string, phrases: readonly string[]): string {
  let rest = ` ${normaliseForMatch(text)} `;
  for (const phrase of phrases) {
    const needle = normaliseForMatch(phrase);
    if (needle === '') continue;
    rest = rest.split(` ${needle} `).join(' ');
  }
  return rest;
}

export function parseYesNo(text: string, lang: Lang): 'yes' | 'no' | 'unclear' {
  const lists = PHRASES[lang];
  if (matchesAny(text, lists.no)) {
    // A yes word that is left once the "no" phrases are gone means both were said.
    return matchesAny(withoutPhrases(text, lists.no), lists.yes) ? 'unclear' : 'no';
  }
  return matchesAny(text, lists.yes) ? 'yes' : 'unclear';
}
