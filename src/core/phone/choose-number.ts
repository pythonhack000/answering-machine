// Picks the callback number from typed digits and the transcript (design 4.1, US-04).
//
// Typed digits beat transcribed digits (voice.md, tech.md) because Whisper can mishear
// numbers and the keypad cannot. The two inputs are never mixed: the result is one
// whole normalised input or nothing.

import type { E164, Lang } from '../types';
import { normalisePhone } from './normalise';
import type { NumberConfig } from './normalise';

export type NumberSource = 'typed' | 'transcribed' | 'none';

export function chooseNumber(
  typed: string | null,
  transcribed: string | null,
  lang: Lang,
  config: NumberConfig,
): { readonly number: E164 | null; readonly source: NumberSource } {
  const fromTyped = typed === null ? null : normalisePhone(typed, lang, config);
  if (fromTyped !== null) {
    return { number: fromTyped, source: 'typed' };
  }
  const fromHeard = transcribed === null ? null : normalisePhone(transcribed, lang, config);
  if (fromHeard !== null) {
    return { number: fromHeard, source: 'transcribed' };
  }
  return { number: null, source: 'none' };
}
