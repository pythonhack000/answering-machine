// @project core
import { describe, expect, it } from 'vitest';
import {
  b64urlDecode,
  b64urlEncode,
  base64Chunked,
  hmac,
  pbkdf2,
  randomToken,
  sha256,
  timingSafeEqual,
} from '../../src/worker/crypto';

// W24 (US-21.5, US-31.2, US-04.3, design 7). Web Crypto helpers for the Worker.
// The task text leaves the signatures open, so this file pins them:
//
//   sha256(data: string | Uint8Array): Promise<Uint8Array>            32 bytes
//   hmac(key: string | Uint8Array, data: string | Uint8Array)
//        : Promise<Uint8Array>                                        HMAC-SHA-256, 32 bytes
//   pbkdf2(secret: string, salt: Uint8Array, iterations: number)
//        : Promise<Uint8Array>                                        PBKDF2-HMAC-SHA-256, 32 bytes
//   timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean            never throws
//   randomToken(bytes: number): string                                `bytes` random bytes as
//                                                                     base64url, no padding, so the
//                                                                     length is ceil(bytes * 4 / 3)
//   b64urlEncode(bytes: Uint8Array): string                           base64url, no padding
//   b64urlDecode(text: string): Uint8Array                            inverse of b64urlEncode
//   base64Chunked(bytes: Uint8Array): string                          standard base64 with padding,
//                                                                     safe for large audio buffers
//
// Strings are hashed as their UTF-8 bytes. Vectors are public: FIPS 180-2
// (SHA-256), RFC 4231 test case 2 (HMAC) and the PBKDF2-HMAC-SHA-256 vectors
// published with RFC 7914 / the common "password" and "salt" test set.

const enc = new TextEncoder();

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesOf(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 31 + 7) & 0xff;
  return out;
}

// Reference base64 that goes one byte at a time, so it cannot share a chunking
// bug with the code under test. Only used where `btoa` is cheap enough.
function referenceBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  return btoa(binary);
}

describe('sha256', () => {
  it('matches the vector for the empty string', async () => {
    expect(hex(await sha256(''))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  it('matches the vector for "abc"', async () => {
    expect(hex(await sha256('abc'))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('hashes a string and its UTF-8 bytes to the same digest', async () => {
    const text = 'привет, шумо';
    expect(hex(await sha256(text))).toBe(hex(await sha256(enc.encode(text))));
  });

  it('returns 32 bytes', async () => {
    expect((await sha256('x')).length).toBe(32);
  });

  it('gives different digests for different inputs', async () => {
    expect(hex(await sha256('a'))).not.toBe(hex(await sha256('b')));
  });
});

describe('hmac', () => {
  it('matches RFC 4231 test case 2', async () => {
    const digest = await hmac('Jefe', 'what do ya want for nothing?');
    expect(hex(digest)).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  it('accepts the key and the data as bytes', async () => {
    const digest = await hmac(enc.encode('Jefe'), enc.encode('what do ya want for nothing?'));
    expect(hex(digest)).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    );
  });

  it('returns 32 bytes', async () => {
    expect((await hmac('salt', 'value')).length).toBe(32);
  });

  it('changes when the key changes', async () => {
    expect(hex(await hmac('salt-1', 'value'))).not.toBe(hex(await hmac('salt-2', 'value')));
  });

  it('changes when the data changes', async () => {
    expect(hex(await hmac('salt', 'value-1'))).not.toBe(hex(await hmac('salt', 'value-2')));
  });
});

describe('pbkdf2', () => {
  it('matches the vector for "password", "salt", 1 iteration', async () => {
    const out = await pbkdf2('password', enc.encode('salt'), 1);
    expect(hex(out)).toBe('120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b');
  });

  it('matches the vector for "password", "salt", 2 iterations', async () => {
    const out = await pbkdf2('password', enc.encode('salt'), 2);
    expect(hex(out)).toBe('ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43');
  });

  it('returns 32 bytes', async () => {
    expect((await pbkdf2('123456', enc.encode('s'), 1)).length).toBe(32);
  });

  it('is deterministic for the same secret, salt and iterations', async () => {
    const salt = enc.encode('install-salt');
    expect(hex(await pbkdf2('123456', salt, 3))).toBe(hex(await pbkdf2('123456', salt, 3)));
  });

  it('changes with the secret, the salt and the iteration count', async () => {
    const salt = enc.encode('install-salt');
    const base = hex(await pbkdf2('123456', salt, 3));
    expect(hex(await pbkdf2('123457', salt, 3))).not.toBe(base);
    expect(hex(await pbkdf2('123456', enc.encode('other-salt'), 3))).not.toBe(base);
    expect(hex(await pbkdf2('123456', salt, 4))).not.toBe(base);
  });
});

describe('timingSafeEqual', () => {
  it('is true for equal bytes', () => {
    expect(timingSafeEqual(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 3))).toBe(true);
  });

  it('is true for two empty arrays', () => {
    expect(timingSafeEqual(new Uint8Array(0), new Uint8Array(0))).toBe(true);
  });

  it('is false for equal length and different content', () => {
    expect(timingSafeEqual(Uint8Array.of(1, 2, 3), Uint8Array.of(1, 2, 4))).toBe(false);
    expect(timingSafeEqual(Uint8Array.of(0, 2, 3), Uint8Array.of(1, 2, 3))).toBe(false);
  });

  it('is false for unequal lengths, in both orders, without throwing', () => {
    const short = Uint8Array.of(1, 2, 3);
    const long = Uint8Array.of(1, 2, 3, 4);
    expect(() => timingSafeEqual(short, long)).not.toThrow();
    expect(timingSafeEqual(short, long)).toBe(false);
    expect(timingSafeEqual(long, short)).toBe(false);
    expect(timingSafeEqual(new Uint8Array(0), short)).toBe(false);
  });

  it('is false when one array is a prefix of the other', () => {
    expect(timingSafeEqual(Uint8Array.of(9), Uint8Array.of(9, 0))).toBe(false);
  });

  it('compares 32-byte digests', async () => {
    const a = await sha256('same');
    const b = await sha256('same');
    const c = await sha256('different');
    expect(timingSafeEqual(a, b)).toBe(true);
    expect(timingSafeEqual(a, c)).toBe(false);
  });
});

describe('randomToken', () => {
  it('has the base64url length without padding', () => {
    for (const n of [1, 2, 3, 4, 16, 24, 32, 33, 48]) {
      expect(randomToken(n)).toHaveLength(Math.ceil((n * 4) / 3));
    }
  });

  it('uses only the base64url alphabet, with no padding', () => {
    for (let i = 0; i < 50; i += 1) {
      const token = randomToken(32);
      expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(token).not.toContain('=');
      expect(token).not.toContain('+');
      expect(token).not.toContain('/');
    }
  });

  it('returns an empty string for zero bytes', () => {
    expect(randomToken(0)).toBe('');
  });

  it('decodes back to the requested number of bytes', () => {
    for (const n of [1, 5, 16, 32]) {
      expect(b64urlDecode(randomToken(n))).toHaveLength(n);
    }
  });

  it('does not repeat across calls', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 100; i += 1) seen.add(randomToken(32));
    expect(seen.size).toBe(100);
  });
});

describe('b64urlEncode and b64urlDecode', () => {
  it('encodes known values with the url-safe alphabet and no padding', () => {
    expect(b64urlEncode(new Uint8Array(0))).toBe('');
    expect(b64urlEncode(enc.encode('f'))).toBe('Zg');
    expect(b64urlEncode(enc.encode('fo'))).toBe('Zm8');
    expect(b64urlEncode(enc.encode('foo'))).toBe('Zm9v');
    // 0xfb 0xff 0xfe is "+//+" in standard base64.
    expect(b64urlEncode(Uint8Array.of(0xfb, 0xff, 0xfe))).toBe('-__-');
  });

  it('decodes known values', () => {
    expect(Array.from(b64urlDecode('-__-'))).toEqual([0xfb, 0xff, 0xfe]);
    expect(Array.from(b64urlDecode('Zg'))).toEqual(Array.from(enc.encode('f')));
  });

  it('decode inverts encode for every length from 0 to 300', () => {
    for (let n = 0; n <= 300; n += 1) {
      const bytes = bytesOf(n);
      const text = b64urlEncode(bytes);
      expect(text).toMatch(/^[A-Za-z0-9_-]*$/);
      expect(Array.from(b64urlDecode(text))).toEqual(Array.from(bytes));
    }
  });

  it('decode inverts encode for all 256 byte values', () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(Array.from(b64urlDecode(b64urlEncode(all)))).toEqual(Array.from(all));
  });
});

describe('base64Chunked', () => {
  it('matches known values', () => {
    expect(base64Chunked(new Uint8Array(0))).toBe('');
    expect(base64Chunked(enc.encode('f'))).toBe('Zg==');
    expect(base64Chunked(enc.encode('fo'))).toBe('Zm8=');
    expect(base64Chunked(enc.encode('foo'))).toBe('Zm9v');
    expect(base64Chunked(enc.encode('foobar'))).toBe('Zm9vYmFy');
  });

  it('matches btoa on small inputs of every length from 0 to 300', () => {
    for (let n = 0; n <= 300; n += 1) {
      const bytes = bytesOf(n);
      expect(base64Chunked(bytes)).toBe(referenceBase64(bytes));
    }
  });

  it('round-trips every length from 0 to 70 000 in steps, including the chunk edges', () => {
    const lengths = new Set<number>();
    for (let n = 0; n <= 70_000; n += 997) lengths.add(n);
    // Typical chunk sizes are powers of two, so test both sides of them.
    for (const edge of [0x2000, 0x4000, 0x8000, 0x10000]) {
      for (const d of [-3, -2, -1, 0, 1, 2, 3]) lengths.add(edge + d);
    }
    lengths.add(70_000);

    for (const n of [...lengths].sort((a, b) => a - b)) {
      const bytes = bytesOf(n);
      const text = base64Chunked(bytes);
      expect(text).toHaveLength(Math.ceil(n / 3) * 4);
      expect(text).toBe(referenceBase64(bytes));
      const decoded = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
      expect(decoded.length).toBe(n);
      expect(decoded.every((b, i) => b === bytes[i])).toBe(true);
    }
  });

  it('does not throw on a large buffer', () => {
    expect(() => base64Chunked(bytesOf(1_048_576))).not.toThrow();
  });

  it('does not read past a subarray view', () => {
    const whole = bytesOf(100);
    const view = whole.subarray(10, 40);
    expect(base64Chunked(view)).toBe(referenceBase64(Uint8Array.from(view)));
  });
});
