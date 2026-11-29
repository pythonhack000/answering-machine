// One machine line: typed text, speech and the pause. Pure, no timers and no DOM.
// The shell feeds events in and adds LINE_PAUSE_MS after `finishNow` (design 7.3).
import {
  SPEECH_WATCHDOG_BASE_MS,
  SPEECH_WATCHDOG_PER_CHAR_MS,
  TYPE_MS_PER_CHAR,
} from '../constants';

export interface LineRun {
  readonly typed: boolean;
  readonly spoken: boolean;
  readonly finished: boolean;
  readonly speaks: boolean;
}

export type LineEvent = 'typed' | 'spoken' | 'speech_error' | 'watchdog' | 'cancel';

/** A line that does not speak counts its speech as already done. */
export function startLine(speaks: boolean): LineRun {
  return { typed: false, spoken: !speaks, finished: false, speaks };
}

/**
 * Exactly one `finishNow` per line, whatever the speech engine does.
 * Engines drop `onend` events, so `watchdog` and `speech_error` force the speech to done.
 */
export function stepLine(r: LineRun, e: LineEvent): { run: LineRun; finishNow: boolean } {
  if (r.finished) return { run: r, finishNow: false };

  let next: LineRun;
  switch (e) {
    case 'typed':
      next = { ...r, typed: true };
      break;
    case 'spoken':
      next = { ...r, spoken: true };
      break;
    case 'speech_error':
    case 'watchdog':
      next = { ...r, spoken: true };
      break;
    case 'cancel':
      return { run: { ...r, finished: true }, finishNow: true };
  }

  const forced = e === 'speech_error' || e === 'watchdog';
  if (forced || (next.typed && next.spoken)) {
    return { run: { ...next, finished: true }, finishNow: true };
  }
  return { run: next, finishNow: false };
}

function codePointCount(text: string): number {
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

export function lineTimings(
  text: string,
  o: { readonly reducedMotion: boolean; readonly speaks: boolean },
): { typingMs: number; watchdogMs: number; estimateMs: number } {
  const chars = codePointCount(text);
  return {
    typingMs: o.reducedMotion ? 0 : chars * TYPE_MS_PER_CHAR,
    watchdogMs: SPEECH_WATCHDOG_BASE_MS + chars * SPEECH_WATCHDOG_PER_CHAR_MS,
    // Pace of the line when there is no voice or no sound, so it lasts as long as reading it.
    estimateMs: chars * TYPE_MS_PER_CHAR,
  };
}

/**
 * The part of `text` typed after `elapsedMs`. Counts code points so a surrogate pair is
 * never split. Uses elapsed wall time, so a throttled background tab does not drift.
 */
export function typedPrefix(text: string, elapsedMs: number, msPerChar: number): string {
  if (!(msPerChar > 0)) return text;
  if (!(elapsedMs > 0)) return '';
  const count = Math.floor(elapsedMs / msPerChar);
  const points = Array.from(text);
  if (count >= points.length) return text;
  return points.slice(0, count).join('');
}
