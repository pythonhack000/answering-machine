import { describe, expect, it } from 'vitest';
import {
  SPEECH_WATCHDOG_BASE_MS,
  SPEECH_WATCHDOG_PER_CHAR_MS,
  TYPE_MS_PER_CHAR,
} from '../../src/call/constants';
import {
  lineTimings,
  startLine,
  stepLine,
  typedPrefix,
  type LineEvent,
  type LineRun,
} from '../../src/call/speech/line';

/** Runs events in order and returns the final run and how many times finishNow was true. */
function play(run: LineRun, events: readonly LineEvent[]): { run: LineRun; finishes: number } {
  let current = run;
  let finishes = 0;
  for (const e of events) {
    const r = stepLine(current, e);
    current = r.run;
    if (r.finishNow) finishes += 1;
  }
  return { run: current, finishes };
}

describe('typedPrefix', () => {
  const ms = 38;

  it('is empty at time zero', () => {
    expect(typedPrefix('hello', 0, ms)).toBe('');
  });

  it('grows one character per msPerChar', () => {
    expect(typedPrefix('hello', ms, ms)).toBe('h');
    expect(typedPrefix('hello', ms * 3, ms)).toBe('hel');
  });

  it('equals the whole text at chars * msPerChar', () => {
    expect(typedPrefix('hello', 5 * ms, ms)).toBe('hello');
  });

  it('stays at the whole text after that', () => {
    expect(typedPrefix('hello', 5 * ms + 10_000, ms)).toBe('hello');
  });

  it('returns an empty string for empty text', () => {
    expect(typedPrefix('', 1000, ms)).toBe('');
  });

  it('never splits an emoji (code points, not UTF-16 units)', () => {
    const text = '😀😀a';
    expect(typedPrefix(text, ms, ms)).toBe('😀');
    expect(typedPrefix(text, 2 * ms, ms)).toBe('😀😀');
    expect(typedPrefix(text, 3 * ms, ms)).toBe(text);
  });

  it('counts a code point text by code points for the full-text time', () => {
    const text = '😀😀😀';
    // 3 code points, 6 UTF-16 units. The whole text is shown at 3 * msPerChar.
    expect(typedPrefix(text, 3 * ms, ms)).toBe(text);
  });

  it('works for Cyrillic and Tajik letters', () => {
    expect(typedPrefix('Салом ӯ', 3 * ms, ms)).toBe('Сал');
    expect(typedPrefix('Салом ӯ', 7 * ms, ms)).toBe('Салом ӯ');
  });
});

describe('lineTimings', () => {
  it('gives typingMs 0 under reduced motion', () => {
    expect(lineTimings('hello', { reducedMotion: true, speaks: true }).typingMs).toBe(0);
  });

  it('gives typingMs of chars * TYPE_MS_PER_CHAR otherwise', () => {
    expect(lineTimings('hello', { reducedMotion: false, speaks: true }).typingMs).toBe(5 * TYPE_MS_PER_CHAR);
  });

  it('sets the watchdog to base + chars * perChar', () => {
    const t = lineTimings('hello', { reducedMotion: false, speaks: true });
    expect(t.watchdogMs).toBe(SPEECH_WATCHDOG_BASE_MS + 5 * SPEECH_WATCHDOG_PER_CHAR_MS);
  });

  it('sets the watchdog the same under reduced motion', () => {
    const t = lineTimings('hello', { reducedMotion: true, speaks: true });
    expect(t.watchdogMs).toBe(SPEECH_WATCHDOG_BASE_MS + 5 * SPEECH_WATCHDOG_PER_CHAR_MS);
  });

  it('sets estimateMs to chars * TYPE_MS_PER_CHAR, also under reduced motion', () => {
    expect(lineTimings('hello', { reducedMotion: false, speaks: false }).estimateMs).toBe(5 * TYPE_MS_PER_CHAR);
    expect(lineTimings('hello', { reducedMotion: true, speaks: false }).estimateMs).toBe(5 * TYPE_MS_PER_CHAR);
  });

  it('counts code points, not UTF-16 units', () => {
    const t = lineTimings('😀😀', { reducedMotion: false, speaks: true });
    expect(t.typingMs).toBe(2 * TYPE_MS_PER_CHAR);
    expect(t.estimateMs).toBe(2 * TYPE_MS_PER_CHAR);
    expect(t.watchdogMs).toBe(SPEECH_WATCHDOG_BASE_MS + 2 * SPEECH_WATCHDOG_PER_CHAR_MS);
  });

  it('handles empty text', () => {
    const t = lineTimings('', { reducedMotion: false, speaks: true });
    expect(t.typingMs).toBe(0);
    expect(t.estimateMs).toBe(0);
    expect(t.watchdogMs).toBe(SPEECH_WATCHDOG_BASE_MS);
  });
});

describe('startLine', () => {
  it('starts with typed and spoken false when the line speaks', () => {
    const run = startLine(true);
    expect(run.typed).toBe(false);
    expect(run.spoken).toBe(false);
    expect(run.finished).toBe(false);
    expect(run.speaks).toBe(true);
  });

  it('starts with spoken true when the line does not speak', () => {
    const run = startLine(false);
    expect(run.typed).toBe(false);
    expect(run.spoken).toBe(true);
    expect(run.finished).toBe(false);
    expect(run.speaks).toBe(false);
  });
});

describe('stepLine', () => {
  it('does not finish on typed alone when the line speaks', () => {
    const r = stepLine(startLine(true), 'typed');
    expect(r.finishNow).toBe(false);
    expect(r.run.typed).toBe(true);
    expect(r.run.finished).toBe(false);
  });

  it('does not finish on spoken alone', () => {
    const r = stepLine(startLine(true), 'spoken');
    expect(r.finishNow).toBe(false);
    expect(r.run.spoken).toBe(true);
    expect(r.run.finished).toBe(false);
  });

  it('finishes once when typed then spoken', () => {
    const { run, finishes } = play(startLine(true), ['typed', 'spoken']);
    expect(finishes).toBe(1);
    expect(run.finished).toBe(true);
  });

  it('finishes once when spoken then typed', () => {
    const { run, finishes } = play(startLine(true), ['spoken', 'typed']);
    expect(finishes).toBe(1);
    expect(run.finished).toBe(true);
  });

  it('finishes on typed alone when speaks is false', () => {
    const r = stepLine(startLine(false), 'typed');
    expect(r.finishNow).toBe(true);
    expect(r.run.finished).toBe(true);
  });

  it('finishes on speech_error and counts the speech as done', () => {
    const r = stepLine(startLine(true), 'speech_error');
    expect(r.finishNow).toBe(true);
    expect(r.run.spoken).toBe(true);
    expect(r.run.finished).toBe(true);
  });

  it('finishes on watchdog and counts the speech as done', () => {
    const r = stepLine(startLine(true), 'watchdog');
    expect(r.finishNow).toBe(true);
    expect(r.run.spoken).toBe(true);
    expect(r.run.finished).toBe(true);
  });

  it('finishes on cancel', () => {
    const r = stepLine(startLine(true), 'cancel');
    expect(r.finishNow).toBe(true);
    expect(r.run.finished).toBe(true);
  });

  it('finishes on cancel before anything else, also when speaks is false', () => {
    const r = stepLine(startLine(false), 'cancel');
    expect(r.finishNow).toBe(true);
    expect(r.run.finished).toBe(true);
  });

  it('finishes on speech_error after typed', () => {
    const { run, finishes } = play(startLine(true), ['typed', 'speech_error']);
    expect(finishes).toBe(1);
    expect(run.finished).toBe(true);
  });

  it('finishes on watchdog after typed', () => {
    const { finishes } = play(startLine(true), ['typed', 'watchdog']);
    expect(finishes).toBe(1);
  });

  it.each<LineEvent>(['typed', 'spoken', 'speech_error', 'watchdog', 'cancel'])(
    'does nothing on %s after finished',
    (late) => {
      const finished = play(startLine(true), ['typed', 'spoken']).run;
      expect(finished.finished).toBe(true);
      const r = stepLine(finished, late);
      expect(r.finishNow).toBe(false);
      expect(r.run).toEqual(finished);
    },
  );

  it('reports a late spoken after a watchdog finish as nothing', () => {
    const { finishes } = play(startLine(true), ['watchdog', 'spoken', 'typed', 'cancel']);
    expect(finishes).toBe(1);
  });

  it('reports a second watchdog as nothing', () => {
    const { finishes } = play(startLine(true), ['watchdog', 'watchdog']);
    expect(finishes).toBe(1);
  });

  it('does not change the input run', () => {
    const start = startLine(true);
    const snapshot = { ...start };
    stepLine(start, 'typed');
    expect(start).toEqual(snapshot);
  });
});
