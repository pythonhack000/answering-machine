// The one file allowed to call ElevenLabs, for Russian and Tajik machine lines
// (read with the same Russian voice). Callers decide what may be sent: only the
// machine's own fixed lines, never caller text, and never a line with a digit.
// Any failure returns null so the browser voice takes over and the call never
// goes silent. Neither the key nor the text is ever logged here: this file does
// not log at all.

export const ELEVEN_ORIGIN = 'https://api.elevenlabs.io';
export const ELEVEN_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL'; // Sarah
export const ELEVEN_MODEL = 'eleven_flash_v2_5';
export const ELEVEN_FORMAT = 'mp3_44100_64';

// Sanity bound, far above one short spoken line.
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;

/**
 * Synthesises one line. Returns the MP3 bytes for a 200 audio/mpeg answer and
 * null for everything else (quota, 401, 429, timeout, network error, wrong
 * content type, empty or oversized body). Never throws.
 */
export async function elevenSynthesize(
  fetchFn: typeof fetch,
  apiKey: string,
  text: string,
  timeoutMs = 6000,
): Promise<ArrayBuffer | null> {
  if (apiKey === '' || text === '') return null;
  const controller = new AbortController();
  // One timer covers the headers and the body read.
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const url = `${ELEVEN_ORIGIN}/v1/text-to-speech/${ELEVEN_VOICE_ID}?output_format=${ELEVEN_FORMAT}`;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'xi-api-key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      },
      body: JSON.stringify({ text, model_id: ELEVEN_MODEL }),
      signal: controller.signal,
    });
    if (response.status !== 200) return null;
    const type = response.headers.get('Content-Type') ?? '';
    if (!type.toLowerCase().startsWith('audio/mpeg')) return null;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) return null;
    return bytes;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
