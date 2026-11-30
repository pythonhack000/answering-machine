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

// macOS novelty voices. They fit the language tag but are unusable for a call.
const NOVELTY_NAMES: ReadonlySet<string> = new Set([
  'albert', 'bad news', 'bahh', 'bells', 'boing', 'bubbles', 'cellos', 'wobble', 'eddy',
  'flo', 'fred', 'good news', 'grandma', 'grandpa', 'jester', 'junior', 'kathy', 'organ',
  'superstar', 'ralph', 'reed', 'rocko', 'sandy', 'shelley', 'trinoids', 'whisper', 'zarvox',
]);

// Network neural voices (Chrome, Edge) and the better Apple voices carry these words.
const QUALITY_MARKS = /natural|neural|online|premium|enhanced|google|siri/i;

// Recent macOS lists novelty voices as "Eddy (English (US))", so compare the part before " (".
function isNovelty(v: VoiceInfo): boolean {
  const base = (v.name.split(' (')[0] ?? v.name).trim().toLowerCase();
  return NOVELTY_NAMES.has(base);
}

function isQuality(v: VoiceInfo): boolean {
  return QUALITY_MARKS.test(v.name);
}

// The owner wants the machine to speak with a female voice. Engines expose no gender field,
// so it is read from the name. Evan is left out on purpose.
const FEMALE_NAMES: ReadonlySet<string> = new Set([
  'samantha', 'karen', 'moira', 'tessa', 'fiona', 'victoria', 'allison', 'ava', 'susan', 'zoe',
  'serena', 'kate', 'nicky', 'joelle', 'milena', 'katya', 'alena', 'anna', 'irina', 'aria',
  'jenny', 'sonia', 'libby', 'michelle', 'emma', 'svetlana', 'dariya',
  'google us english', 'google русский', 'google uk english female',
]);

const MALE_NAMES: ReadonlySet<string> = new Set([
  'daniel', 'alex', 'tom', 'aaron', 'arthur', 'gordon', 'rishi', 'oliver', 'yuri', 'maxim',
  'pavel', 'dmitry', 'guy', 'ryan', 'christopher', 'eric', 'davis', 'google uk english male',
]);

// 0 female, 1 unknown, 2 male. "female" contains "male", so test it first.
function genderRank(v: VoiceInfo): number {
  const full = v.name.trim().toLowerCase();
  const base = (v.name.split(' (')[0] ?? v.name).trim().toLowerCase();
  if (full.includes('female') || FEMALE_NAMES.has(base)) return 0;
  if (full.includes('male') || MALE_NAMES.has(base)) return 2;
  return 1;
}

// Lower is better. null means the voice does not fit the language.
function localeRank(v: VoiceInfo, target: SpeechLang): number | null {
  if (normalise(v.lang) === target.toLowerCase()) return 0;
  if (subtag(v.lang) === subtag(target)) return 1;
  return null;
}

// Compare in order: not novelty, local service, female, quality, exact locale, default.
// Negative means `a` is better. Local ranks above network because Chrome's network Google
// voices on desktop can fire 'end' without 'start' and say nothing, or cut long lines off.
// On Android the Google voices are local, so they still win there.
function compareVoices(a: VoiceInfo, b: VoiceInfo, target: SpeechLang): number {
  const keys = (v: VoiceInfo): number[] => [
    isNovelty(v) ? 1 : 0,
    v.localService ? 0 : 1,
    genderRank(v),
    isQuality(v) ? 0 : 1,
    localeRank(v, target) ?? 2,
    v.isDefault ? 0 : 1,
  ];
  const ka = keys(a);
  const kb = keys(b);
  for (let i = 0; i < ka.length; i++) {
    const d = (ka[i] ?? 0) - (kb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function pickVoice(voices: readonly VoiceInfo[], lang: Lang): VoiceChoice {
  if (voices.length === 0) return { tag: 'engine_default' };
  const target = speechLang(lang);
  let best: VoiceInfo | null = null;
  for (const v of voices) {
    if (localeRank(v, target) === null) continue;
    // Only a strictly better voice replaces the current one, so the first listed wins a tie
    // and the result is stable.
    if (best === null || compareVoices(v, best, target) < 0) best = v;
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
