// Spoken or typed callback number to E.164 (design 4.2).
//
// The rule that shapes everything here: never guess. A word that is not a digit word
// but sits between digits may hide a dropped digit, so the answer is null. Two valid
// readings that differ also give null. The only creators of E164 values are this file
// (through asE164) and e164.ts.

import type { E164, Lang } from '../types';
import { asE164 } from './e164';
import { tokenise } from './tokenise';
import type { Token } from './tokenise';

export interface CountryConfig {
  readonly callingCode: string;
  readonly nationalLength: readonly number[];
  readonly trunkPrefix: string | null;
}

export interface NumberConfig {
  readonly defaultCountry: CountryConfig;
}

interface Scanned {
  readonly plus: boolean;
  readonly digits: string;
}

// Left-to-right scan over the tokens. Returns null for any shape that could hide or
// invent a digit.
function scan(tokens: readonly Token[]): Scanned | null {
  // Fillers carry no digit and may sit anywhere, so they are dropped first.
  const toks = tokens.filter((t) => t.tag !== 'filler');
  let digits = '';
  let plus = false;
  let seenDigit = false;
  // An unknown word after the first digit is only harmless if no digit follows it.
  let gap = false;

  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t === undefined) {
      return null;
    }
    switch (t.tag) {
      case 'plus':
        // A plus is valid once, before the first digit.
        if (seenDigit || plus) {
          return null;
        }
        plus = true;
        break;
      case 'unknown':
        if (seenDigit) {
          gap = true;
        } else if (plus) {
          // Between the plus and the first digit a word may hide a digit.
          return null;
        }
        break;
      case 'digits':
        if (gap) {
          return null;
        }
        digits += t.digits;
        seenDigit = true;
        break;
      case 'word':
        if (gap) {
          return null;
        }
        digits += t.digit;
        seenDigit = true;
        break;
      case 'repeat': {
        if (gap) {
          return null;
        }
        // A repeat word applies to exactly one following digit (US-03.4, 03.5, 03.7).
        const next = toks[i + 1];
        let digit: string | null = null;
        if (next !== undefined && next.tag === 'word') {
          digit = next.digit;
        } else if (next !== undefined && next.tag === 'digits' && next.digits.length === 1) {
          digit = next.digits;
        }
        if (digit === null) {
          return null;
        }
        digits += digit.repeat(t.count);
        seenDigit = true;
        i += 1;
        break;
      }
    }
  }
  return { plus, digits };
}

export function normalisePhone(input: string, lang: Lang, config: NumberConfig): E164 | null {
  const scanned = scan(tokenise(input, lang));
  if (scanned === null || scanned.digits === '') {
    return null;
  }
  const { plus, digits } = scanned;

  if (plus) {
    return asE164(`+${digits}`);
  }
  if (digits.startsWith('00')) {
    return asE164(`+${digits.slice(2)}`);
  }

  const { callingCode, nationalLength, trunkPrefix } = config.defaultCountry;

  // National reading: remove one trunk prefix, then the length must be one the
  // country uses.
  const national =
    trunkPrefix !== null && trunkPrefix !== '' && digits.startsWith(trunkPrefix)
      ? digits.slice(trunkPrefix.length)
      : digits;
  const nationalResult = nationalLength.includes(national.length) ? asE164(`+${callingCode}${national}`) : null;

  // International reading without the plus: the calling code is already there.
  const international =
    digits.startsWith(callingCode) && nationalLength.includes(digits.length - callingCode.length)
      ? asE164(`+${digits}`)
      : null;

  if (nationalResult !== null && international !== null) {
    return nationalResult === international ? nationalResult : null;
  }
  return nationalResult ?? international;
}
