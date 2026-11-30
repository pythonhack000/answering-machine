// Optional device id (US-06, C-4). The only file in src/call/ allowed to touch storage.
// The id is a random value kept by this browser for this origin. It is not a fingerprint and
// carries no device data. While DEVICE_ID_ENABLED is false the caller never reaches storage.

export interface DeviceIdStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface DeviceIdEnv {
  // The value of DEVICE_ID_ENABLED, injected so a test can flip it.
  readonly enabled: boolean;
  // A getter in the browser: reading it can throw in private mode, so it is read only when enabled.
  readonly storage: DeviceIdStorage | null;
  // crypto.getRandomValues over a fresh Uint8Array(n).
  readonly randomBytes: (n: number) => Uint8Array;
}

const STORAGE_KEY = 'am.device';
const ID_BYTES = 16;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

// Unpadded base64url, written out so the file needs no btoa and no string-to-binary detour.
function base64url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const b1 = bytes[i + 1] ?? 0;
    const b2 = bytes[i + 2] ?? 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    const left = bytes.length - i;
    out += ALPHABET.charAt((n >> 18) & 63) + ALPHABET.charAt((n >> 12) & 63);
    if (left > 1) out += ALPHABET.charAt((n >> 6) & 63);
    if (left > 2) out += ALPHABET.charAt(n & 63);
  }
  return out;
}

export function getDeviceId(env: DeviceIdEnv): string | null {
  if (!env.enabled) return null;
  try {
    const storage = env.storage;
    if (storage === null) return null;
    const stored = storage.getItem(STORAGE_KEY);
    if (stored !== null && stored !== '') return stored;
    const bytes = env.randomBytes(ID_BYTES);
    if (bytes.length !== ID_BYTES) return null;
    const id = base64url(bytes);
    // An id that could not be saved would change on every call, so it is not returned.
    storage.setItem(STORAGE_KEY, id);
    return id;
  } catch {
    return null;
  }
}
