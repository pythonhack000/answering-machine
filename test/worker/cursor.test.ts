// @project core
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { decodeCursor, encodeCursor } from '../../src/worker/db/cursor';
import { RUNS } from '../core/helpers/fc-runs';

// W54 (US-22.2, design 4.2). Pins the shape of db/cursor.ts (W55):
//
//   encodeCursor(createdAt: number, id: string): string
//   decodeCursor(cursor: string): Result<{ createdAt: number; id: string }, 'bad_request'>
//
// The cursor is `base64url(`${createdAt}:${id}`)` without padding. After decoding, the text must
// match `^\d{1,16}:[A-Za-z0-9_-]{22}$`. Anything else is `bad_request`, which the list route turns
// into a 400. `decodeCursor` never throws. All data is invented.

const ID = 'AAAAAAAAAAAAAAAAAAAAAA'; // 22 characters, the id shape of design 4.2
const ID_2 = 'a1B2c3D4e5F6g7H8i9J0_-';
const T = 1_795_000_000_000;

// Encodes raw text the way a hostile client could, independent of the code under test.
function b64url(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

describe('encodeCursor', () => {
  it('returns base64url text with no padding and no unsafe characters', () => {
    const c = encodeCursor(T, ID);
    expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(c).not.toContain('=');
  });

  it('encodes `createdAt:id`', () => {
    expect(encodeCursor(T, ID)).toBe(b64url(`${T}:${ID}`));
  });

  it('gives different cursors for different times and different ids', () => {
    expect(encodeCursor(T, ID)).not.toBe(encodeCursor(T + 1, ID));
    expect(encodeCursor(T, ID)).not.toBe(encodeCursor(T, ID_2));
  });
});

describe('decodeCursor: round trip', () => {
  it.each([
    [0, ID],
    [1, ID_2],
    [T, ID],
    [T, ID_2],
    [9_999_999_999_999_999, ID], // 16 digits, the longest accepted
  ])('round-trips (%d, %s)', (createdAt, id) => {
    const r = decodeCursor(encodeCursor(createdAt, id));
    expect(r).toEqual({ ok: true, value: { createdAt, id } });
  });

  it('round-trips arbitrary valid pairs', () => {
    const idArb = fc.stringMatching(/^[A-Za-z0-9_-]{22}$/);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 4_102_444_800_000 }), idArb, (createdAt, id) => {
        expect(decodeCursor(encodeCursor(createdAt, id))).toEqual({
          ok: true,
          value: { createdAt, id },
        });
      }),
      { numRuns: RUNS },
    );
  });
});

describe('decodeCursor: rejects bad input', () => {
  const bad = { ok: false, error: 'bad_request' };

  it('rejects the empty string', () => {
    expect(decodeCursor('')).toEqual(bad);
  });

  it('rejects text that is not base64url', () => {
    expect(decodeCursor('not base64!')).toEqual(bad);
    expect(decodeCursor('%%%%')).toEqual(bad);
    expect(decodeCursor('abc=')).toEqual(bad); // padding is not part of the format
    expect(decodeCursor('a+b/c')).toEqual(bad); // standard alphabet, not url-safe
  });

  it('rejects base64 of the wrong length class', () => {
    expect(decodeCursor('A')).toEqual(bad);
  });

  it('rejects a cursor with the wrong separator', () => {
    expect(decodeCursor(b64url(`${T}-${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T}|${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T};${ID}`))).toEqual(bad);
  });

  it('rejects a missing separator or a missing part', () => {
    expect(decodeCursor(b64url(`${T}${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T}:`))).toEqual(bad);
    expect(decodeCursor(b64url(`:${ID}`))).toEqual(bad);
  });

  it('rejects extra separators', () => {
    expect(decodeCursor(b64url(`${T}:${ID}:${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T}::${ID}`))).toEqual(bad);
  });

  it('rejects a negative time', () => {
    expect(decodeCursor(b64url(`-1:${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`-${T}:${ID}`))).toEqual(bad);
  });

  it('rejects a time that is not whole decimal digits', () => {
    expect(decodeCursor(b64url(`1.5:${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`1e9:${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`0x10:${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`+5:${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(` 5:${ID}`))).toEqual(bad);
    expect(decodeCursor(b64url(`abc:${ID}`))).toEqual(bad);
  });

  it('rejects a time of 17 digits or more', () => {
    expect(decodeCursor(b64url(`${'9'.repeat(17)}:${ID}`))).toEqual(bad);
  });

  it('rejects an id that is too short or too long', () => {
    expect(decodeCursor(b64url(`${T}:${ID.slice(1)}`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T}:${ID}A`))).toEqual(bad);
  });

  it('rejects an id with characters outside the base64url alphabet', () => {
    expect(decodeCursor(b64url(`${T}:${ID.slice(1)}+`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T}:${ID.slice(1)}/`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T}:${ID.slice(1)}=`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T}:${ID.slice(1)}'`))).toEqual(bad);
    expect(decodeCursor(b64url(`${T}:${ID.slice(1)} `))).toEqual(bad);
  });

  it('rejects trailing or leading text and newlines', () => {
    expect(decodeCursor(b64url(`${T}:${ID}\n`))).toEqual(bad);
    expect(decodeCursor(b64url(`x${T}:${ID}`))).toEqual(bad);
  });

  it('rejects input that decodes to non-ASCII bytes', () => {
    expect(decodeCursor('_-8')).toEqual(bad);
    expect(decodeCursor('/+8')).toEqual(bad);
  });

  it('never throws and never returns ok for arbitrary strings that fail the shape', () => {
    const shape = /^\d{1,16}:[A-Za-z0-9_-]{22}$/;
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), (s) => {
        const r = decodeCursor(s);
        if (r.ok) {
          expect(`${r.value.createdAt}:${r.value.id}`).toMatch(shape);
        } else {
          expect(r.error).toBe('bad_request');
        }
      }),
      { numRuns: RUNS },
    );
  });
});
