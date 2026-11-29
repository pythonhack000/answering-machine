import { describe, expect, it } from 'vitest';
import * as C from '../../src/call/constants';

describe('call page constants: requirements table', () => {
  it('has the timing and size values of the table', () => {
    expect(C.TYPE_MS_PER_CHAR).toBe(38);
    expect(C.LINE_PAUSE_MS).toBe(500);
    expect(C.MIN_HOLD_MS).toBe(400);
    expect(C.HAUNT_TICK_MS).toBe(5000);
    expect(C.IDLE_HANGUP_MS).toBe(90_000);
    expect(C.SPEECH_WATCHDOG_BASE_MS).toBe(2000);
    expect(C.SPEECH_WATCHDOG_PER_CHAR_MS).toBe(120);
    expect(C.VOICES_WAIT_MS).toBe(1500);
    expect(C.NET_RETRY_DELAY_MS).toBe(1000);
    expect(C.BUSY_RETRIES).toBe(2);
    expect(C.KEYPAD_MAX_DIGITS).toBe(15);
    expect(C.BEEP_HZ).toBe(1000);
    expect(C.BEEP_MS).toBe(500);
  });

  it('keeps the idle hang-up below the Worker abandon timer of 120 s', () => {
    expect(C.IDLE_HANGUP_MS).toBeLessThan(120_000);
  });
});

describe('call page constants: R-4 additions', () => {
  it('has the hold, request and clip limits', () => {
    expect(C.MAX_HOLD_MS).toBe(14_000);
    expect(C.RELEASE_TAIL_MS).toBe(150);
    expect(C.CLICK_SUPPRESS_MS).toBe(600);
    expect(C.REQUEST_TIMEOUT_MS).toBe(45_000);
    expect(C.CLIP_MAX_BYTES).toBe(300_000);
    expect(C.MAX_ACTIONS).toBe(16);
  });

  it('keeps a full hold plus the release tail under the 15 s number-phase cap', () => {
    expect(C.MAX_HOLD_MS + C.RELEASE_TAIL_MS).toBeLessThan(15_000);
  });

  it('no longer exports MAX_TURN_MS (replaced by MAX_HOLD_MS)', () => {
    expect('MAX_TURN_MS' in C).toBe(false);
  });
});

describe('call page constants: voice style', () => {
  it('uses the normal rate and pitch of tape-sound.js', () => {
    expect(C.VOICE_STYLE.normal.rate).toBe(0.95);
    expect(C.VOICE_STYLE.normal.pitch).toBe(1);
  });

  it('uses the possessed rate and pitch of tape-sound.js', () => {
    expect(C.VOICE_STYLE.possessed.rate).toBe(0.78);
    expect(C.VOICE_STYLE.possessed.pitch).toBe(0.35);
  });

  it('has only the two styles', () => {
    expect(Object.keys(C.VOICE_STYLE).sort()).toEqual(['normal', 'possessed']);
  });
});

describe('call page constants: MIME preference', () => {
  it('lists webm-opus, mp4, webm, ogg-opus in that order', () => {
    expect([...C.MIME_PREFERENCE]).toEqual([
      'audio/webm;codecs=opus',
      'audio/mp4',
      'audio/webm',
      'audio/ogg;codecs=opus',
    ]);
  });
});

describe('call page constants: switches', () => {
  it('ships with the device id off', () => {
    expect(C.DEVICE_ID_ENABLED).toBe(false);
  });

  it('holds the microphone stream between turns', () => {
    expect(C.MIC_STRATEGY).toBe('hold');
  });
});

describe('call page constants: frozen objects', () => {
  it('freezes VOICE_STYLE and each style', () => {
    expect(Object.isFrozen(C.VOICE_STYLE)).toBe(true);
    expect(Object.isFrozen(C.VOICE_STYLE.normal)).toBe(true);
    expect(Object.isFrozen(C.VOICE_STYLE.possessed)).toBe(true);
  });

  it('freezes MIME_PREFERENCE', () => {
    expect(Object.isFrozen(C.MIME_PREFERENCE)).toBe(true);
  });
});
