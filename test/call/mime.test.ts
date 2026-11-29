import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { pickMime } from '../../src/call/audio/mime';
import { MIME_PREFERENCE } from '../../src/call/constants';
import { RUNS } from '../core/helpers/fc-runs';

const WEBM_OPUS = 'audio/webm;codecs=opus';
const MP4 = 'audio/mp4';
const WEBM = 'audio/webm';
const OGG_OPUS = 'audio/ogg;codecs=opus';

const supports = (...types: string[]) => (t: string) => types.includes(t);

describe('pickMime examples', () => {
  it('picks webm opus on Chrome', () => {
    expect(pickMime(supports(WEBM_OPUS, WEBM, OGG_OPUS))).toBe(WEBM_OPUS);
  });

  it('picks webm opus on Chrome even when mp4 is also supported', () => {
    expect(pickMime(supports(MP4, WEBM_OPUS))).toBe(WEBM_OPUS);
  });

  it('picks mp4 on Safari, which supports mp4 only', () => {
    expect(pickMime(supports(MP4))).toBe(MP4);
  });

  it('picks plain webm when only webm and ogg opus are supported', () => {
    expect(pickMime(supports(WEBM, OGG_OPUS))).toBe(WEBM);
  });

  it('picks ogg opus when it is the only supported type', () => {
    expect(pickMime(supports(OGG_OPUS))).toBe(OGG_OPUS);
  });

  it('returns null when nothing is supported', () => {
    expect(pickMime(() => false)).toBeNull();
  });

  it('returns null when only unlisted types are supported', () => {
    expect(pickMime(supports('audio/wav', 'audio/mpeg'))).toBeNull();
  });

  it('asks only about types in MIME_PREFERENCE', () => {
    const asked: string[] = [];
    pickMime((t) => {
      asked.push(t);
      return false;
    });
    expect(asked).toEqual([...MIME_PREFERENCE]);
  });

  it('stops asking after the first supported type', () => {
    const asked: string[] = [];
    pickMime((t) => {
      asked.push(t);
      return true;
    });
    expect(asked).toEqual([MIME_PREFERENCE[0]]);
  });
});

describe('pickMime property (PW-10)', () => {
  // Every subset of MIME_PREFERENCE, as a support function.
  const arbSupported = fc.subarray([...MIME_PREFERENCE]);

  it('returns the first supported entry of MIME_PREFERENCE, or null', () => {
    fc.assert(
      fc.property(arbSupported, (supported) => {
        const set = new Set(supported);
        const expected = MIME_PREFERENCE.find((t) => set.has(t)) ?? null;
        expect(pickMime((t) => set.has(t))).toBe(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it('returns null if and only if no preferred type is supported', () => {
    fc.assert(
      fc.property(arbSupported, (supported) => {
        const set = new Set(supported);
        expect(pickMime((t) => set.has(t)) === null).toBe(supported.length === 0);
      }),
      { numRuns: RUNS },
    );
  });

  it('works for arbitrary support functions over arbitrary strings', () => {
    fc.assert(
      fc.property(fc.func(fc.boolean()), (isSupported) => {
        const result = pickMime(isSupported);
        const expected = MIME_PREFERENCE.find((t) => isSupported(t)) ?? null;
        expect(result).toBe(expected);
        if (result !== null) {
          expect(MIME_PREFERENCE).toContain(result);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('never returns a type the support function rejects', () => {
    fc.assert(
      fc.property(arbSupported, (supported) => {
        const set = new Set(supported);
        const result = pickMime((t) => set.has(t));
        if (result !== null) {
          expect(set.has(result)).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });
});
