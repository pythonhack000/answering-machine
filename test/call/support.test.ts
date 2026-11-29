import { describe, expect, it } from 'vitest';
import { MIME_PREFERENCE } from '../../src/call/constants';
import { checkSupport } from '../../src/call/model/support';
import type { Probe } from '../../src/call/model/support';

const WEBM_OPUS = 'audio/webm;codecs=opus';
const MP4 = 'audio/mp4';

const goodProbe = (overrides: Partial<Probe> = {}): Probe => ({
  isSecureContext: true,
  hasGetUserMedia: true,
  hasMediaRecorder: true,
  isTypeSupported: (mime: string) => mime === WEBM_OPUS,
  ...overrides,
});

describe('checkSupport examples', () => {
  it('returns ok when everything is present', () => {
    expect(checkSupport(goodProbe())).toEqual({ ok: true });
  });

  it('returns ok on Safari, which supports mp4 only', () => {
    expect(checkSupport(goodProbe({ isTypeSupported: (m) => m === MP4 }))).toEqual({ ok: true });
  });

  it('returns ok when only the last preferred type is supported', () => {
    const last = MIME_PREFERENCE[MIME_PREFERENCE.length - 1];
    expect(checkSupport(goodProbe({ isTypeSupported: (m) => m === last }))).toEqual({ ok: true });
  });

  it('gives insecure for an insecure context', () => {
    expect(checkSupport(goodProbe({ isSecureContext: false }))).toEqual({
      ok: false,
      reason: 'insecure',
    });
  });

  it('gives no_mic_api when getUserMedia is missing', () => {
    expect(checkSupport(goodProbe({ hasGetUserMedia: false }))).toEqual({
      ok: false,
      reason: 'no_mic_api',
    });
  });

  it('gives no_recorder when MediaRecorder is missing', () => {
    expect(checkSupport(goodProbe({ hasMediaRecorder: false }))).toEqual({
      ok: false,
      reason: 'no_recorder',
    });
  });

  it('gives no_mime when no MIME type is supported', () => {
    expect(checkSupport(goodProbe({ isTypeSupported: () => false }))).toEqual({
      ok: false,
      reason: 'no_mime',
    });
  });

  it('gives no_mime when only unlisted types are supported', () => {
    expect(
      checkSupport(goodProbe({ isTypeSupported: (m) => m === 'audio/wav' || m === 'audio/mpeg' })),
    ).toEqual({ ok: false, reason: 'no_mime' });
  });
});

describe('checkSupport order of reasons', () => {
  const nothing: Probe = {
    isSecureContext: false,
    hasGetUserMedia: false,
    hasMediaRecorder: false,
    isTypeSupported: () => false,
  };

  it('reports insecure first when everything fails', () => {
    expect(checkSupport(nothing)).toEqual({ ok: false, reason: 'insecure' });
  });

  it('reports no_mic_api before no_recorder and no_mime', () => {
    expect(checkSupport({ ...nothing, isSecureContext: true })).toEqual({
      ok: false,
      reason: 'no_mic_api',
    });
  });

  it('reports no_recorder before no_mime', () => {
    expect(checkSupport({ ...nothing, isSecureContext: true, hasGetUserMedia: true })).toEqual({
      ok: false,
      reason: 'no_recorder',
    });
  });

  it('reports no_mime last', () => {
    expect(
      checkSupport({
        ...nothing,
        isSecureContext: true,
        hasGetUserMedia: true,
        hasMediaRecorder: true,
      }),
    ).toEqual({ ok: false, reason: 'no_mime' });
  });

  it('tells the first failing reason for every combination of the four checks', () => {
    for (let bits = 0; bits < 16; bits++) {
      const secure = (bits & 1) !== 0;
      const mic = (bits & 2) !== 0;
      const recorder = (bits & 4) !== 0;
      const mime = (bits & 8) !== 0;
      const result = checkSupport({
        isSecureContext: secure,
        hasGetUserMedia: mic,
        hasMediaRecorder: recorder,
        isTypeSupported: (m) => mime && m === WEBM_OPUS,
      });
      if (!secure) expect(result).toEqual({ ok: false, reason: 'insecure' });
      else if (!mic) expect(result).toEqual({ ok: false, reason: 'no_mic_api' });
      else if (!recorder) expect(result).toEqual({ ok: false, reason: 'no_recorder' });
      else if (!mime) expect(result).toEqual({ ok: false, reason: 'no_mime' });
      else expect(result).toEqual({ ok: true });
    }
  });
});

describe('checkSupport probing', () => {
  it('does not ask isTypeSupported when an earlier check already failed', () => {
    let asked = 0;
    checkSupport(
      goodProbe({
        hasMediaRecorder: false,
        isTypeSupported: () => {
          asked++;
          return true;
        },
      }),
    );
    expect(asked).toBe(0);
  });

  it('asks isTypeSupported only about types in MIME_PREFERENCE', () => {
    const asked: string[] = [];
    checkSupport(
      goodProbe({
        isTypeSupported: (m) => {
          asked.push(m);
          return false;
        },
      }),
    );
    expect(asked).toEqual([...MIME_PREFERENCE]);
  });
});
