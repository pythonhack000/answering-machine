import { describe, expect, it } from 'vitest';
import {
  silentWav,
  stepClip,
  type ClipEvent,
  type ClipState,
} from '../../src/call/speech/clip';

const ok = (canPlay: boolean): ClipEvent => ({ tag: 'fetched', status: 'ok', canPlay });
const missing: ClipEvent = { tag: 'fetched', status: 'missing', canPlay: true };
const failed: ClipEvent = { tag: 'fetched', status: 'failed', canPlay: false };
const playStarted: ClipEvent = { tag: 'play_started' };
const playFailed: ClipEvent = { tag: 'play_failed' };
const startTimeout: ClipEvent = { tag: 'start_timeout' };
const ended: ClipEvent = { tag: 'ended' };
const errorWhilePlaying: ClipEvent = { tag: 'error_while_playing' };

const ALL_EVENTS: readonly ClipEvent[] = [
  ok(true),
  ok(false),
  missing,
  failed,
  playStarted,
  playFailed,
  startTimeout,
  ended,
  errorWhilePlaying,
];

describe('stepClip: fetching', () => {
  it('fetched ok and playable goes to starting and plays', () => {
    expect(stepClip('fetching', ok(true))).toEqual({ state: 'starting', action: 'play' });
  });

  it('fetched ok but not playable goes to text_fallback (C-14)', () => {
    expect(stepClip('fetching', ok(false))).toEqual({
      state: 'text_fallback',
      action: 'show_text_line',
    });
  });

  it('fetched missing goes to text_fallback', () => {
    expect(stepClip('fetching', missing)).toEqual({
      state: 'text_fallback',
      action: 'show_text_line',
    });
  });

  it('fetched failed goes to text_fallback', () => {
    expect(stepClip('fetching', failed)).toEqual({
      state: 'text_fallback',
      action: 'show_text_line',
    });
  });
});

describe('stepClip: starting', () => {
  it('play_started goes to playing with no action', () => {
    expect(stepClip('starting', playStarted)).toEqual({ state: 'playing', action: 'none' });
  });

  it('play_failed before any sound goes to text', () => {
    expect(stepClip('starting', playFailed)).toEqual({
      state: 'text_fallback',
      action: 'show_text_line',
    });
  });

  it('start_timeout before any sound goes to text', () => {
    expect(stepClip('starting', startTimeout)).toEqual({
      state: 'text_fallback',
      action: 'show_text_line',
    });
  });
});

describe('stepClip: playing', () => {
  it('ended finishes', () => {
    expect(stepClip('playing', ended)).toEqual({ state: 'done', action: 'finish' });
  });

  it('an error after play_started counts as finished, not as a text fallback', () => {
    expect(stepClip('playing', errorWhilePlaying)).toEqual({ state: 'done', action: 'finish' });
  });
});

describe('stepClip: text_fallback is absorbing', () => {
  for (const e of ALL_EVENTS) {
    it(`stays in text_fallback on ${e.tag}${e.tag === 'fetched' ? ` ${e.status}` : ''}`, () => {
      expect(stepClip('text_fallback', e)).toEqual({ state: 'text_fallback', action: 'none' });
    });
  }
});

describe('stepClip: whole runs', () => {
  function run(events: readonly ClipEvent[]): { state: ClipState; actions: string[] } {
    let state: ClipState = 'fetching';
    const actions: string[] = [];
    for (const e of events) {
      const r = stepClip(state, e);
      state = r.state;
      actions.push(r.action);
    }
    return { state, actions };
  }

  it('happy path: fetch, start, end', () => {
    expect(run([ok(true), playStarted, ended])).toEqual({
      state: 'done',
      actions: ['play', 'none', 'finish'],
    });
  });

  it('a late start_timeout after a text fallback does nothing', () => {
    expect(run([ok(true), playFailed, startTimeout])).toEqual({
      state: 'text_fallback',
      actions: ['play', 'show_text_line', 'none'],
    });
  });

  it('shows the text line exactly once on any failure path before sound', () => {
    const paths: readonly (readonly ClipEvent[])[] = [
      [ok(false), startTimeout, playFailed],
      [missing, ok(true), playStarted],
      [failed, ended],
      [ok(true), startTimeout, playFailed, errorWhilePlaying],
    ];
    for (const p of paths) {
      expect(run(p).actions.filter((a) => a === 'show_text_line')).toHaveLength(1);
    }
  });
});

describe('silentWav', () => {
  const bytes = silentWav();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number, len: number): string =>
    String.fromCharCode(...Array.from(bytes.subarray(at, at + len)));

  it('has a 44-byte header followed by the data chunk', () => {
    expect(bytes.byteLength).toBe(44 + view.getUint32(40, true));
  });

  it('has RIFF, WAVE, "fmt " and "data" markers in place', () => {
    expect(ascii(0, 4)).toBe('RIFF');
    expect(ascii(8, 4)).toBe('WAVE');
    expect(ascii(12, 4)).toBe('fmt ');
    expect(ascii(36, 4)).toBe('data');
  });

  it('has a RIFF size equal to the file length minus 8', () => {
    expect(view.getUint32(4, true)).toBe(bytes.byteLength - 8);
  });

  it('declares a 16-byte PCM fmt chunk', () => {
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1);
  });

  it('is 8 kHz', () => {
    expect(view.getUint32(24, true)).toBe(8000);
  });

  it('has consistent byte rate and block align', () => {
    const channels = view.getUint16(22, true);
    const bits = view.getUint16(34, true);
    const blockAlign = view.getUint16(32, true);
    expect(channels).toBeGreaterThanOrEqual(1);
    expect(bits % 8).toBe(0);
    expect(blockAlign).toBe((channels * bits) / 8);
    expect(view.getUint32(28, true)).toBe(8000 * blockAlign);
  });

  it('holds exactly 100 samples', () => {
    const blockAlign = view.getUint16(32, true);
    expect(view.getUint32(40, true)).toBe(100 * blockAlign);
  });

  it('is all zero after the header', () => {
    expect(bytes.subarray(44).every((b) => b === 0)).toBe(true);
  });

  it('returns the same bytes on every call', () => {
    expect(Array.from(silentWav())).toEqual(Array.from(bytes));
  });
});
