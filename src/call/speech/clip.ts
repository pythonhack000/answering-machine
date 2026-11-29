// Reducer for the Tajik greeting clip (design 7.4). Pure: the shell owns
// the fetch, the audio element and the 3 s start timer, and feeds events in.

export type ClipState = 'fetching' | 'starting' | 'playing' | 'text_fallback' | 'done';

export type ClipEvent =
  | { readonly tag: 'fetched'; readonly status: 'ok' | 'missing' | 'failed'; readonly canPlay: boolean }
  | { readonly tag: 'play_started' }
  | { readonly tag: 'play_failed' }
  | { readonly tag: 'start_timeout' }
  | { readonly tag: 'ended' }
  | { readonly tag: 'error_while_playing' };

export type ClipAction = 'none' | 'play' | 'show_text_line' | 'finish';

const STAY_QUIET = (state: ClipState): { state: ClipState; action: ClipAction } => ({
  state,
  action: 'none',
});

const TO_TEXT = { state: 'text_fallback', action: 'show_text_line' } as const;

export function stepClip(
  s: ClipState,
  e: ClipEvent,
): { state: ClipState; action: ClipAction } {
  switch (s) {
    case 'fetching':
      if (e.tag !== 'fetched') return STAY_QUIET(s);
      // A clip the browser cannot decode (for example webm on iOS Safari 15)
      // would give silence, so it takes the text path like a missing clip.
      if (e.status === 'ok' && e.canPlay) return { state: 'starting', action: 'play' };
      return { ...TO_TEXT };
    case 'starting':
      if (e.tag === 'play_started') return { state: 'playing', action: 'none' };
      if (e.tag === 'play_failed' || e.tag === 'start_timeout') return { ...TO_TEXT };
      return STAY_QUIET(s);
    case 'playing':
      // Once sound has started, an error counts as the end of the greeting.
      if (e.tag === 'ended' || e.tag === 'error_while_playing') {
        return { state: 'done', action: 'finish' };
      }
      return STAY_QUIET(s);
    case 'text_fallback':
    case 'done':
      return STAY_QUIET(s);
  }
}

const SAMPLE_RATE = 8000;
const SAMPLES = 100;
const BYTES_PER_SAMPLE = 2; // 16-bit mono PCM, so silence is plain zero bytes
const HEADER_BYTES = 44;

/** A valid PCM WAV of silence, played once to unlock the audio element (D9). */
export function silentWav(): Uint8Array {
  const dataBytes = SAMPLES * BYTES_PER_SAMPLE;
  const bytes = new Uint8Array(HEADER_BYTES + dataBytes);
  const view = new DataView(bytes.buffer);
  const tag = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(at + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * BYTES_PER_SAMPLE, true);
  view.setUint16(32, BYTES_PER_SAMPLE, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, dataBytes, true);
  return bytes;
}
