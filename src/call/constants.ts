// Constants of the call page. One module so that every number is reviewed in one place.
// The Worker's caps are the real ones (tech.md). Values that mirror a cap say so.

/** Typing speed of a machine line (from call.html). */
export const TYPE_MS_PER_CHAR = 38;
/** Pause after a line before the next step (from call.html). */
export const LINE_PAUSE_MS = 500;
/** A shorter hold is an accident and is not sent. */
export const MIN_HOLD_MS = 400;
/** Interval of `haunt_tick` while waiting for the caller. */
export const HAUNT_TICK_MS = 5000;
/** Idle time before the page hangs up. Shorter than the Worker's 120 s abandon timer. */
export const IDLE_HANGUP_MS = 90_000;
/** A line not ended by `base + chars * perChar` is treated as ended. */
export const SPEECH_WATCHDOG_BASE_MS = 2000;
export const SPEECH_WATCHDOG_PER_CHAR_MS = 120;
/** How long to wait for `speechSynthesis` voices. */
export const VOICES_WAIT_MS = 1500;
/** Delay before the one network retry. */
export const NET_RETRY_DELAY_MS = 1000;
/** Retries on 409 `busy`. */
export const BUSY_RETRIES = 2;
/** E.164 maximum. */
export const KEYPAD_MAX_DIGITS = 15;
/** The beep (from tape-sound.js). */
export const BEEP_HZ = 1000;
export const BEEP_MS = 500;

/**
 * Longest hold. With RELEASE_TAIL_MS it stays under the strictest server cap
 * of 15 s per upload (number phase), so a full hold is never rejected.
 */
export const MAX_HOLD_MS = 14_000;
/** The recorder keeps running this long after release so the last syllable is kept. */
export const RELEASE_TAIL_MS = 150;
/** A click this soon after a pointer or key sequence is the same gesture and is ignored. */
export const CLICK_SUPPRESS_MS = 600;
/** Client timeout per request. A timeout counts as a network failure. */
export const REQUEST_TIMEOUT_MS = 45_000;
/** Largest owner greeting clip the page will play. */
export const CLIP_MAX_BYTES = 300_000;
/** Most actions executed from one response. */
export const MAX_ACTIONS = 16;

/** Voice rate and pitch per line style, from tape-sound.js. */
export const VOICE_STYLE = Object.freeze({
  normal: Object.freeze({ rate: 0.95, pitch: 1 }),
  possessed: Object.freeze({ rate: 0.78, pitch: 0.35 }),
});

/** MediaRecorder MIME types in order of preference (tech.md). */
export const MIME_PREFERENCE: readonly string[] = Object.freeze([
  'audio/webm;codecs=opus',
  'audio/mp4',
  'audio/webm',
  'audio/ogg;codecs=opus',
]);

/**
 * Ships false. Turning it on needs a privacy.md change first (open point C-4).
 * Typed as boolean so tests and later code can branch on it.
 */
export const DEVICE_ID_ENABLED: boolean = false;

/**
 * 'hold' keeps the mic stream open and mutes the tracks between turns.
 * 'per_turn' acquires the mic for each turn, in case iOS lowers output volume
 * while a stream is open (open point C-13).
 */
export const MIC_STRATEGY: 'hold' | 'per_turn' = 'hold';
