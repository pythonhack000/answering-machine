// Neural voice for English machine lines. Russian and Tajik keep the browser
// voice, and any failure here returns null so the caller falls back to it and
// the call never goes silent. The text is caller-independent machine copy, but
// it is still never logged (privacy.md section 3).

import { utcDay } from './budget';
import { addNeurons, markQuotaHit, readBudget } from './db/usage';
import { isQuotaError } from './ai-errors';
import type { Log } from './log';

export const TTS_MODEL = '@cf/deepgram/aura-2-en';
export const TTS_SPEAKER = 'luna';
export const TTS_MAX_CHARS = 400;

const CACHE_CONTROL = 'public, max-age=604800';
// Sanity bound on what the model may hand back. Far above one 400 char line.
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
// Neurons: Aura-2 is priced per character, recalled as USD 0.030 per 1 000
// characters, which is about 2 727 Neurons per 1 000 characters at USD 0.011 per
// 1 000 Neurons. A 60 character line is about 190 Neurons (with the 1.15
// margin), a 400 character line about 1 255. Cache hits cost nothing, so fixed
// lines are paid once per week. These rates must be checked against the
// Cloudflare dashboard (O-11) before release.
const NEURONS_PER_CHAR = 2.727;
const SAFETY = 1.15;

export const ttsNeurons = (chars: number): number => chars * NEURONS_PER_CHAR * SAFETY;

export type TtsLang = 'en' | 'ru' | 'tg';

export interface TtsBody {
  readonly text: string;
  readonly lang: TtsLang;
}

// C0, DEL and C1 controls. Newlines and tabs count: a spoken line is one line.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function isLang(x: unknown): x is TtsLang {
  return x === 'en' || x === 'ru' || x === 'tg';
}

/** Pure. Returns the cleaned body, or null for any shape, length or content problem. */
export function validateTtsBody(raw: unknown): TtsBody | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const text = record['text'];
  const lang = record['lang'];
  if (typeof text !== 'string' || !isLang(lang)) return null;
  const trimmed = text.trim();
  const length = Array.from(trimmed).length;
  if (length < 1 || length > TTS_MAX_CHARS) return null;
  if (CONTROL.test(trimmed)) return null;
  return { text: trimmed, lang };
}

// The binding's `run` is typed per model name. One narrow shape keeps this
// file free of `any`, as in ai.ts.
export interface TtsBinding {
  run(model: string, input: unknown): Promise<unknown>;
}

export interface TtsDeps {
  readonly db: D1Database;
  readonly ai: TtsBinding; // env.AI
  readonly now: () => number;
  readonly log: Log;
  readonly waitUntil: (p: Promise<unknown>) => void;
  // Tests pass a fake. Production uses caches.default.
  readonly cache?: Cache;
  // The site's own origin. The cache key lives under it, so the Worker names no other host.
  readonly cacheOrigin: string;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  let hex = '';
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

// The cache needs a Request key. It is never fetched.
async function cacheKey(text: string, origin: string): Promise<Request> {
  const hash = await sha256Hex(`${TTS_MODEL}\n${TTS_SPEAKER}\n${text}`);
  return new Request(new URL(`/__tts-cache/${hash}`, origin).toString());
}

function audioResponse(bytes: ArrayBuffer): Response {
  return new Response(bytes, {
    status: 200,
    headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': CACHE_CONTROL },
  });
}

// Accepts a stream, an ArrayBuffer or a Uint8Array. Anything else, or an empty
// or oversized result, is null.
async function readAudio(result: unknown): Promise<ArrayBuffer | null> {
  let bytes: ArrayBuffer;
  if (result instanceof ReadableStream) {
    bytes = await new Response(result).arrayBuffer();
  } else if (result instanceof ArrayBuffer) {
    bytes = result;
  } else if (result instanceof Uint8Array) {
    bytes = result.slice().buffer;
  } else {
    return null;
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) return null;
  return bytes;
}

/**
 * Synthesises one English line. Returns an audio/mpeg response, or null when the
 * caller should use the browser voice (budget spent, model error, bad output).
 * Never throws.
 */
export async function synthesize(deps: TtsDeps, text: string): Promise<Response | null> {
  try {
    const cache = deps.cache ?? (caches as unknown as { readonly default: Cache }).default;
    const key = await cacheKey(text, deps.cacheOrigin);

    const hit = await cache.match(key);
    if (hit !== undefined) {
      deps.log('tts_cache_hit');
      return hit;
    }

    // Same gate as the other AI calls: anything but `ok` means no model call.
    const day = utcDay(deps.now());
    const budget = await readBudget(deps.db, day);
    if (budget.state !== 'ok') {
      deps.log('tts_budget_spent');
      return null;
    }

    let result: unknown;
    try {
      result = await deps.ai.run(TTS_MODEL, { text, speaker: TTS_SPEAKER });
    } catch (e: unknown) {
      // A failed call may still have cost Neurons, so count it (US-07.4).
      const chars = Array.from(text).length;
      await addNeurons(deps.db, day, ttsNeurons(chars));
      if (isQuotaError(e)) await markQuotaHit(deps.db, day);
      deps.log('tts_failed', { quota: isQuotaError(e) ? 1 : 0 });
      return null;
    }

    await addNeurons(deps.db, day, ttsNeurons(Array.from(text).length));

    const bytes = await readAudio(result);
    if (bytes === null) {
      deps.log('tts_bad_response');
      return null;
    }

    const response = audioResponse(bytes);
    // A copy goes to the cache after the reply is on its way.
    deps.waitUntil(cache.put(key, response.clone()).catch(() => undefined));
    deps.log('tts_synthesized');
    return response;
  } catch {
    deps.log('tts_error');
    return null;
  }
}
