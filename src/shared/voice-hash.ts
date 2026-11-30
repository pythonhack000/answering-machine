// Names a pre-rendered MP3 by the voice family and the exact line text, so a changed
// line or voice never plays a stale file. Runs in the browser, the Worker and Node 20+.

import type { Lang } from '../core/types';

// Tajik has no voice of its own: the Russian voice reads it (voice.md, Tajik fallback).
export type VoiceFamily = 'en' | 'ru';

export function voiceFamily(lang: Lang): VoiceFamily {
  return lang === 'en' ? 'en' : 'ru';
}

// First 16 hex chars of SHA-256 over family + '\n' + trimmed text.
export async function voiceHash(family: VoiceFamily, text: string): Promise<string> {
  const data = new TextEncoder().encode(`${family}\n${text.trim()}`);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  let hex = '';
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0');
  return hex.slice(0, 16);
}
