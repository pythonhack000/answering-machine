// Web Crypto helpers for the Worker (design 7). No Node APIs, no dependencies.
// Strings are hashed as their UTF-8 bytes.

const encoder = new TextEncoder();

// Copies into a fresh ArrayBuffer-backed array so Web Crypto always accepts it,
// including when the caller passes a subarray view.
function toBytes(data: string | Uint8Array): Uint8Array<ArrayBuffer> {
  const source = typeof data === 'string' ? encoder.encode(data) : data;
  const out = new Uint8Array(new ArrayBuffer(source.length));
  out.set(source);
  return out;
}

export async function sha256(data: string | Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest('SHA-256', toBytes(data));
  return new Uint8Array(digest);
}

// HMAC-SHA-256. The IP, device and phone hashes are all this function with
// three different salts.
export async function hmac(
  key: string | Uint8Array,
  data: string | Uint8Array,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toBytes(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', cryptoKey, toBytes(data));
  return new Uint8Array(signature);
}

// PBKDF2-HMAC-SHA-256, 32 bytes. The caller chooses the iteration count
// (at most 100 000 on Workers, design 7).
export async function pbkdf2(
  secret: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey('raw', toBytes(secret), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toBytes(salt), iterations },
    cryptoKey,
    256,
  );
  return new Uint8Array(bits);
}

// Compares every byte of the longer input, so timing does not reveal where the
// first difference is. Unequal lengths are unequal, and never throw.
export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

// Chunks are a multiple of 3 bytes, so each chunk encodes without padding and
// the pieces concatenate into valid base64. Chunking keeps the binary string
// and any argument list small for large audio buffers.
const BASE64_CHUNK = 0x6000; // 24 576 bytes, divisible by 3

export function base64Chunked(bytes: Uint8Array): string {
  let out = '';
  for (let start = 0; start < bytes.length; start += BASE64_CHUNK) {
    const end = Math.min(start + BASE64_CHUNK, bytes.length);
    let binary = '';
    for (let i = start; i < end; i += 1) {
      binary += String.fromCharCode(bytes[i] as number);
    }
    out += btoa(binary);
  }
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  return base64Chunked(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text: string): Uint8Array {
  const standard = text.replace(/-/g, '+').replace(/_/g, '/');
  const padded = standard + '='.repeat((4 - (standard.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

// `bytes` random bytes as base64url without padding.
export function randomToken(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return b64urlEncode(buffer);
}
