// P81 (US-06, C-4). Red until P82 adds src/call/io/device-id.ts.
//
// Contract assumed for P82. The browser is reached only through `DeviceIdEnv`, so nothing here
// touches a real `localStorage` or `crypto`:
//   getDeviceId(env: DeviceIdEnv): string | null
//   env.enabled                the value of DEVICE_ID_ENABLED, injected so the test can flip it.
//   env.storage                `{ getItem(key): string | null; setItem(key, value): void }`, or
//                              `null` when the browser has no usable storage.
//   env.randomBytes(n)         `crypto.getRandomValues` over a fresh `Uint8Array(n)`.
// Disabled: returns `null` and makes no call on `storage` or `randomBytes`, and does not even
// read the `storage` property (a getter that throws or counts must stay untouched).
// Enabled: reads the one fixed key. A stored value is returned as is, with no new bytes drawn.
// With nothing stored it draws exactly 16 random bytes, encodes them as base64url without padding
// (22 characters from [A-Za-z0-9_-]), stores them under the same key, and returns the id.
// Any throw from `storage` (read, write, or a throwing `storage` getter) or from `randomBytes`
// gives `null`. The function itself never throws. The id is created only by a call, never at import.

import { describe, expect, it } from 'vitest';
import { getDeviceId } from '../../src/call/io/device-id';
import type { DeviceIdEnv } from '../../src/call/io/device-id';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface Rig {
  readonly env: DeviceIdEnv;
  readonly data: Map<string, string>;
  readonly calls: { gets: string[]; sets: [string, string][]; random: number[]; storageReads: number };
}

interface RigOptions {
  readonly enabled: boolean;
  readonly bytes?: () => Uint8Array;
  readonly seed?: Readonly<Record<string, string>>;
  readonly throwOn?: 'get' | 'set' | 'storage' | 'random';
  readonly noStorage?: boolean;
}

function counter(): Uint8Array {
  return Uint8Array.from({ length: 16 }, (_, i) => i);
}

function makeRig(o: RigOptions): Rig {
  const data = new Map<string, string>(Object.entries(o.seed ?? {}));
  const calls: Rig['calls'] = { gets: [], sets: [], random: [], storageReads: 0 };
  const storage = {
    getItem(key: string): string | null {
      calls.gets.push(key);
      if (o.throwOn === 'get') throw new Error('storage blocked');
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      calls.sets.push([key, value]);
      if (o.throwOn === 'set') throw new Error('quota exceeded');
      data.set(key, value);
    },
  };
  const env = {
    enabled: o.enabled,
    get storage() {
      calls.storageReads += 1;
      if (o.throwOn === 'storage') throw new Error('SecurityError');
      return o.noStorage === true ? null : storage;
    },
    randomBytes(n: number): Uint8Array {
      calls.random.push(n);
      if (o.throwOn === 'random') throw new Error('no entropy');
      const b = (o.bytes ?? counter)();
      return b.slice(0, n);
    },
  } satisfies DeviceIdEnv;
  return { env, data, calls };
}

const ID_SHAPE = /^[A-Za-z0-9_-]{22}$/;

// ---------------------------------------------------------------------------
// Disabled (the shipped state)
// ---------------------------------------------------------------------------

describe('getDeviceId with DEVICE_ID_ENABLED false', () => {
  it('returns no id', () => {
    const r = makeRig({ enabled: false });
    expect(getDeviceId(r.env)).toBeNull();
  });

  it('reads and writes no storage and draws no random bytes', () => {
    const r = makeRig({ enabled: false });
    getDeviceId(r.env);
    expect(r.calls.gets).toEqual([]);
    expect(r.calls.sets).toEqual([]);
    expect(r.calls.random).toEqual([]);
    expect(r.calls.storageReads).toBe(0);
    expect(r.data.size).toBe(0);
  });

  it('ignores an id that is already in storage', () => {
    const r = makeRig({ enabled: false, seed: { anything: 'AAAAAAAAAAAAAAAAAAAAAA' } });
    expect(getDeviceId(r.env)).toBeNull();
    expect(r.calls.gets).toEqual([]);
  });

  it('does not throw when storage would throw, because it is never touched', () => {
    const r = makeRig({ enabled: false, throwOn: 'storage' });
    expect(() => getDeviceId(r.env)).not.toThrow();
    expect(getDeviceId(r.env)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Enabled (injected)
// ---------------------------------------------------------------------------

describe('getDeviceId with DEVICE_ID_ENABLED injected as true', () => {
  it('creates a 22-character base64url id', () => {
    const r = makeRig({ enabled: true });
    const id = getDeviceId(r.env);
    expect(id).not.toBeNull();
    expect(id).toMatch(ID_SHAPE);
  });

  it('draws exactly 16 random bytes, once', () => {
    const r = makeRig({ enabled: true });
    getDeviceId(r.env);
    expect(r.calls.random).toEqual([16]);
  });

  it('encodes the bytes as unpadded base64url (known vectors)', () => {
    const low = makeRig({ enabled: true, bytes: counter });
    expect(getDeviceId(low.env)).toBe('AAECAwQFBgcICQoLDA0ODw');

    // 0xfb and 0xff give '+' and '/' in plain base64, which must become '-' and '_'.
    const high = makeRig({ enabled: true, bytes: () => new Uint8Array(16).fill(0xff) });
    expect(getDeviceId(high.env)).toBe('_____________________w');

    const mixed = makeRig({
      enabled: true,
      bytes: () => Uint8Array.from({ length: 16 }, (_, i) => (i % 2 === 0 ? 0xfb : 0xef)),
    });
    const id = getDeviceId(mixed.env);
    expect(id).toMatch(ID_SHAPE);
    expect(id).not.toMatch(/[+/=]/);
  });

  it('stores the new id under one key', () => {
    const r = makeRig({ enabled: true });
    const id = getDeviceId(r.env);
    expect(r.calls.sets).toHaveLength(1);
    const [key, value] = r.calls.sets[0] ?? ['', ''];
    expect(key.length).toBeGreaterThan(0);
    expect(value).toBe(id);
    expect(r.data.get(key)).toBe(id);
    expect(r.calls.gets).toEqual([key]);
  });

  it('creates the id only on first use: nothing is stored before the call', () => {
    const r = makeRig({ enabled: true });
    expect(r.data.size).toBe(0);
    expect(r.calls.random).toEqual([]);
    expect(r.calls.sets).toEqual([]);
  });

  it('reuses the stored id and draws no new bytes', () => {
    const r = makeRig({ enabled: true });
    const first = getDeviceId(r.env);
    const second = getDeviceId(r.env);
    expect(second).toBe(first);
    expect(r.calls.random).toEqual([16]);
    expect(r.calls.sets).toHaveLength(1);
  });

  it('returns an id found in storage as it is', () => {
    const first = makeRig({ enabled: true });
    getDeviceId(first.env);
    const [key] = first.calls.sets[0] ?? [''];
    const stored = 'QUJDREVGR0hJSktMTU5PUA';
    const r = makeRig({ enabled: true, seed: { [key as string]: stored } });
    expect(getDeviceId(r.env)).toBe(stored);
    expect(r.calls.random).toEqual([]);
    expect(r.calls.sets).toEqual([]);
  });

  it('gives different ids for different random bytes', () => {
    const a = getDeviceId(makeRig({ enabled: true, bytes: counter }).env);
    const b = getDeviceId(makeRig({ enabled: true, bytes: () => new Uint8Array(16).fill(7) }).env);
    expect(a).not.toBe(b);
  });
});

// ---------------------------------------------------------------------------
// Failing storage (private mode, blocked cookies)
// ---------------------------------------------------------------------------

describe('getDeviceId when storage or entropy fails', () => {
  it.each(['get', 'set', 'storage', 'random'] as const)('gives no id and no error when %s throws', (where) => {
    const r = makeRig({ enabled: true, throwOn: where });
    let id: string | null | undefined;
    expect(() => {
      id = getDeviceId(r.env);
    }).not.toThrow();
    expect(id).toBeNull();
  });

  it('gives no id when the browser has no storage at all', () => {
    const r = makeRig({ enabled: true, noStorage: true });
    expect(getDeviceId(r.env)).toBeNull();
  });

  it('does not return an unsaved id when the write fails', () => {
    // An id that was never stored would change on every call and mean nothing to the Worker.
    const r = makeRig({ enabled: true, throwOn: 'set' });
    expect(getDeviceId(r.env)).toBeNull();
    expect(r.data.size).toBe(0);
  });
});
