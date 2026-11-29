// Voice choice for machine lines. Pure: the speech adapter passes in the voice list.
import type { Lang } from '../../core';
import { VOICE_STYLE } from '../constants';

export interface VoiceInfo {
  readonly name: string;
  readonly lang: string;
  readonly localService: boolean;
  readonly isDefault: boolean;
}

export type VoiceChoice =
  | { readonly tag: 'voice'; readonly voice: VoiceInfo }
  // The voice list was empty after the wait: let the engine pick, rely on the watchdog.
  | { readonly tag: 'engine_default' }
  // The list is loaded and has nothing for this language.
  | { readonly tag: 'none' };

export type SpeechLang = 'en-US' | 'ru-RU';

/** Tajik has no browser voice, so it is read with a Russian one (voice.md). */
export function speechLang(lang: Lang): SpeechLang {
  return lang === 'en' ? 'en-US' : 'ru-RU';
}

// Android Chrome reports `ru_RU`, and some engines change the case.
function normalise(tag: string): string {
  return tag.replace(/_/g, '-').toLowerCase();
}

function subtag(tag: string): string {
  return normalise(tag).split('-')[0] ?? '';
}

// Lower is better. null means the voice does not fit the language.
function tierOf(v: VoiceInfo, target: SpeechLang): number | null {
  if (normalise(v.lang) === target.toLowerCase()) return v.localService ? 1 : 2;
  if (subtag(v.lang) === subtag(target)) return v.localService ? 3 : 4;
  return null;
}

export function pickVoice(voices: readonly VoiceInfo[], lang: Lang): VoiceChoice {
  if (voices.length === 0) return { tag: 'engine_default' };
  const target = speechLang(lang);
  let best: VoiceInfo | null = null;
  let bestTier = Infinity;
  for (const v of voices) {
    const tier = tierOf(v, target);
    if (tier === null) continue;
    // Strictly better tier wins. In the same tier a default voice replaces a non-default one.
    // Otherwise the first listed stays, so the result is stable.
    const better =
      best === null ||
      tier < bestTier ||
      (tier === bestTier && v.isDefault && !best.isDefault);
    if (better) {
      best = v;
      bestTier = tier;
    }
  }
  return best === null ? { tag: 'none' } : { tag: 'voice', voice: best };
}

export interface UtterancePlan {
  readonly text: string;
  readonly bcp47: SpeechLang;
  readonly rate: number;
  readonly pitch: number;
  readonly voice: VoiceInfo | null;
}

// Style selects rate and pitch and nothing else (US-18.3).
export function planUtterance(
  line: { readonly text: string; readonly lang: Lang; readonly style: 'normal' | 'possessed' },
  choice: VoiceChoice,
): UtterancePlan | null {
  if (choice.tag === 'none') return null;
  const { rate, pitch } = VOICE_STYLE[line.style];
  return {
    text: line.text,
    bcp47: speechLang(line.lang),
    rate,
    pitch,
    voice: choice.tag === 'voice' ? choice.voice : null,
  };
}
