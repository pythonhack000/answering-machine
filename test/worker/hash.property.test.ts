// @project core
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { hmac, sha256 } from '../../src/worker/crypto';
import { RUNS } from '../core/helpers/fc-runs';

// W25 (US-31.7). Properties of the hashing helpers, with the signatures pinned
// in W24 (`crypto.test.ts`):
//
//   sha256(data: string | Uint8Array): Promise<Uint8Array>
//   hmac(key: string | Uint8Array, data: string | Uint8Array): Promise<Uint8Array>
//
// The IP, device and phone hashes are all `hmac(salt, value)` (design 7), so
// these properties cover them.
//
// "Different salts give different digests" is probabilistic in principle (a
// 256-bit collision), so it is checked for salts that differ as byte strings
// and is expected to hold for every generated case.

const enc = new TextEncoder();

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function b64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// An empty HMAC key is rejected by some Web Crypto implementations, and the
// Worker never uses one (US-31.1: salts are at least 32 bytes), so salts here
// are never empty. Data may be empty.
const saltArb = fc.string({ minLength: 1, maxLength: 64 });
const dataArb = fc.string({ maxLength: 200 });
const saltBytesArb = fc.uint8Array({ minLength: 1, maxLength: 64 });

const opts = { numRuns: RUNS };

describe('hmac (US-31.7)', () => {
  it('is deterministic: the same salt and value give the same digest', async () => {
    await fc.assert(
      fc.asyncProperty(saltArb, dataArb, async (salt, value) => {
        const first = await hmac(salt, value);
        const second = await hmac(salt, value);
        expect(hex(first)).toBe(hex(second));
        expect(first).toHaveLength(32);
      }),
      opts,
    );
  });

  it('is deterministic for byte inputs too', async () => {
    await fc.assert(
      fc.asyncProperty(saltBytesArb, fc.uint8Array({ maxLength: 200 }), async (salt, value) => {
        expect(hex(await hmac(salt, value))).toBe(hex(await hmac(salt, value)));
      }),
      opts,
    );
  });

  it('gives different digests for different salts over the same value', async () => {
    await fc.assert(
      fc.asyncProperty(saltArb, saltArb, dataArb, async (saltA, saltB, value) => {
        fc.pre(saltA !== saltB);
        expect(hex(await hmac(saltA, value))).not.toBe(hex(await hmac(saltB, value)));
      }),
      opts,
    );
  });

  it('gives different digests for different salts given as bytes', async () => {
    await fc.assert(
      fc.asyncProperty(saltBytesArb, saltBytesArb, dataArb, async (saltA, saltB, value) => {
        fc.pre(!sameBytes(saltA, saltB));
        expect(hex(await hmac(saltA, value))).not.toBe(hex(await hmac(saltB, value)));
      }),
      opts,
    );
  });

  it('treats a string and its UTF-8 bytes alike, for the salt and for the value', async () => {
    await fc.assert(
      fc.asyncProperty(saltArb, dataArb, async (salt, value) => {
        expect(hex(await hmac(salt, value))).toBe(
          hex(await hmac(enc.encode(salt), enc.encode(value))),
        );
      }),
      opts,
    );
  });

  it('never returns the input string or its bytes, in raw, hex or base64 form', async () => {
    await fc.assert(
      fc.asyncProperty(saltArb, dataArb, async (salt, value) => {
        const digest = await hmac(salt, value);
        expect(sameBytes(digest, enc.encode(value))).toBe(false);
        expect(sameBytes(digest, enc.encode(salt))).toBe(false);
        expect(hex(digest)).not.toBe(value);
        expect(b64(digest)).not.toBe(value);
      }),
      opts,
    );
  });

  it('does not contain a long input as a substring of its hex or base64 digest', async () => {
    await fc.assert(
      fc.asyncProperty(
        saltArb,
        fc.string({ minLength: 8, maxLength: 200 }),
        async (salt, value) => {
          const digest = await hmac(salt, value);
          expect(hex(digest).includes(value)).toBe(false);
          expect(b64(digest).includes(value)).toBe(false);
        },
      ),
      opts,
    );
  });
});

describe('sha256 (US-31.7)', () => {
  it('gives equal digests for equal inputs', async () => {
    await fc.assert(
      fc.asyncProperty(dataArb, async (value) => {
        const first = await sha256(value);
        const second = await sha256(value);
        expect(hex(first)).toBe(hex(second));
        expect(first).toHaveLength(32);
      }),
      opts,
    );
  });

  it('gives equal digests for equal byte inputs, and for a string and its bytes', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 200 }), async (bytes) => {
        const copy = Uint8Array.from(bytes);
        expect(hex(await sha256(bytes))).toBe(hex(await sha256(copy)));
      }),
      opts,
    );
    await fc.assert(
      fc.asyncProperty(dataArb, async (value) => {
        expect(hex(await sha256(value))).toBe(hex(await sha256(enc.encode(value))));
      }),
      opts,
    );
  });

  it('gives different digests for different inputs', async () => {
    await fc.assert(
      fc.asyncProperty(dataArb, dataArb, async (a, b) => {
        fc.pre(a !== b);
        expect(hex(await sha256(a))).not.toBe(hex(await sha256(b)));
      }),
      opts,
    );
  });

  it('never returns the input string or its bytes, in raw, hex or base64 form', async () => {
    await fc.assert(
      fc.asyncProperty(dataArb, async (value) => {
        const digest = await sha256(value);
        expect(sameBytes(digest, enc.encode(value))).toBe(false);
        expect(hex(digest)).not.toBe(value);
        expect(b64(digest)).not.toBe(value);
      }),
      opts,
    );
  });

  it('never returns the input bytes for byte inputs', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 200 }), async (bytes) => {
        expect(sameBytes(await sha256(bytes), bytes)).toBe(false);
      }),
      opts,
    );
  });
});

describe('hash properties: sanity', () => {
  it('the guard in the "never equals the input" checks can fail (32-byte input equal to its own digest is not generated)', async () => {
    // A hash of the empty string is not the empty string: the length alone differs.
    expect((await sha256('')).length).toBe(32);
    expect((await hmac('k', '')).length).toBe(32);
  });
});
