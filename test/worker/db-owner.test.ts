// @project worker
// W58 (US-21.1, US-21.10, design 7 setup, design 5.1). Red until W59 adds
// `src/worker/db/owner.ts`.
//
// Pins the shape of `db/owner.ts` (W59). `owner` is a singleton table
// (`id = 1`). The functions take the clock value as an argument, so the module
// never reads `Date.now()`. Hashes are `Uint8Array` values, as `crypto.ts`
// (W26) produces them:
//
//   interface OwnerSecrets {
//     readonly pinHash: Uint8Array;   // PBKDF2 output
//     readonly pinSalt: Uint8Array;   // per install
//     readonly pinIter: number;
//     readonly linkHash: Uint8Array;  // SHA-256 of the deck link token
//   }
//   interface OwnerRecord extends OwnerSecrets { readonly createdAt: number }
//
//   insertOwnerIfNone(db, secrets: OwnerSecrets, nowMs): Promise<'created' | 'exists'>
//   loadOwner(db): Promise<OwnerRecord | null>
//   replacePin(db, pin: { pinHash; pinSalt; pinIter }): Promise<void>
//   replaceLink(db, linkHash: Uint8Array): Promise<void>
//
// `insertOwnerIfNone` is one `INSERT ... WHERE NOT EXISTS` statement, so two
// simultaneous setups produce one owner. It reports `exists` when no row was
// written. `loadOwner` returns `null` before setup. `replacePin` changes only
// the three PIN columns and `replaceLink` only `link_hash`; `created_at` and
// the other columns stay as they were.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  insertOwnerIfNone,
  loadOwner,
  replaceLink,
  replacePin,
} from '../../src/worker/db/owner';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('db-owner.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const T1 = T0 + 60_000;

// Invented byte values. They are not real hashes or salts.
function bytes(fill: number, length: number): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

const FIRST = {
  pinHash: bytes(0x11, 32),
  pinSalt: bytes(0x22, 16),
  pinIter: 50_000,
  linkHash: bytes(0x33, 32),
};

const SECOND = {
  pinHash: bytes(0x44, 32),
  pinSalt: bytes(0x55, 16),
  pinIter: 100_000,
  linkHash: bytes(0x66, 32),
};

interface RawRow {
  id: number;
  pin_hash: unknown;
  pin_salt: unknown;
  pin_iter: number;
  link_hash: unknown;
  created_at: number;
}

// D1 hands a BLOB back as a number array or as an ArrayBuffer, depending on the
// runtime, so the raw reads normalise both.
function toArray(value: unknown): number[] {
  if (Array.isArray(value)) return value.map((n) => Number(n));
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return [];
}

async function rawRow(): Promise<RawRow | null> {
  return db
    .prepare(
      'SELECT id, pin_hash, pin_salt, pin_iter, link_hash, created_at FROM owner WHERE id = 1',
    )
    .first<RawRow>();
}

async function rowCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM owner').first<{ n: number }>();
  return r?.n ?? -1;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM owner').run();
});

describe('loadOwner', () => {
  it('returns null before setup', async () => {
    expect(await rowCount()).toBe(0);

    expect(await loadOwner(db)).toBeNull();
  });

  it('does not create a row when it reads a missing one', async () => {
    await loadOwner(db);

    expect(await rowCount()).toBe(0);
  });

  it('returns the stored hashes, salt, iteration count and creation time', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    const owner = await loadOwner(db);

    expect(owner).not.toBeNull();
    expect(Array.from(owner?.pinHash ?? [])).toEqual(Array.from(FIRST.pinHash));
    expect(Array.from(owner?.pinSalt ?? [])).toEqual(Array.from(FIRST.pinSalt));
    expect(owner?.pinIter).toBe(FIRST.pinIter);
    expect(Array.from(owner?.linkHash ?? [])).toEqual(Array.from(FIRST.linkHash));
    expect(owner?.createdAt).toBe(T0);
  });

  it('returns Uint8Array values for the byte fields', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    const owner = await loadOwner(db);

    expect(owner?.pinHash).toBeInstanceOf(Uint8Array);
    expect(owner?.pinSalt).toBeInstanceOf(Uint8Array);
    expect(owner?.linkHash).toBeInstanceOf(Uint8Array);
  });
});

describe('insertOwnerIfNone', () => {
  it('creates the single owner row and reports created', async () => {
    const result = await insertOwnerIfNone(db, FIRST, T0);

    expect(result).toBe('created');
    expect(await rowCount()).toBe(1);
    expect((await rawRow())?.id).toBe(1);
  });

  it('stores the bytes as given', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    const raw = await rawRow();
    expect(toArray(raw?.pin_hash)).toEqual(Array.from(FIRST.pinHash));
    expect(toArray(raw?.pin_salt)).toEqual(Array.from(FIRST.pinSalt));
    expect(toArray(raw?.link_hash)).toEqual(Array.from(FIRST.linkHash));
    expect(raw?.pin_iter).toBe(FIRST.pinIter);
    expect(raw?.created_at).toBe(T0);
  });

  it('reports exists and changes nothing on a second call', async () => {
    await insertOwnerIfNone(db, FIRST, T0);
    const before = await rawRow();

    const result = await insertOwnerIfNone(db, SECOND, T1);

    expect(result).toBe('exists');
    expect(await rowCount()).toBe(1);
    expect(await rawRow()).toEqual(before);
  });

  it('keeps the first owner after a rejected second setup', async () => {
    await insertOwnerIfNone(db, FIRST, T0);
    await insertOwnerIfNone(db, SECOND, T1);

    const owner = await loadOwner(db);
    expect(Array.from(owner?.pinHash ?? [])).toEqual(Array.from(FIRST.pinHash));
    expect(Array.from(owner?.linkHash ?? [])).toEqual(Array.from(FIRST.linkHash));
    expect(owner?.pinIter).toBe(FIRST.pinIter);
    expect(owner?.createdAt).toBe(T0);
  });

  it('stays closed on repeated calls', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    const results = [
      await insertOwnerIfNone(db, SECOND, T1),
      await insertOwnerIfNone(db, SECOND, T1 + 1),
      await insertOwnerIfNone(db, FIRST, T1 + 2),
    ];

    expect(results).toEqual(['exists', 'exists', 'exists']);
    expect(await rowCount()).toBe(1);
  });

  it('lets exactly one of two concurrent calls create the owner', async () => {
    const results = await Promise.all([
      insertOwnerIfNone(db, FIRST, T0),
      insertOwnerIfNone(db, SECOND, T0),
    ]);

    expect([...results].sort()).toEqual(['created', 'exists']);
    expect(await rowCount()).toBe(1);
  });

  it('keeps one consistent row after several concurrent calls', async () => {
    const results = await Promise.all([
      insertOwnerIfNone(db, FIRST, T0),
      insertOwnerIfNone(db, SECOND, T0 + 1),
      insertOwnerIfNone(db, FIRST, T0 + 2),
      insertOwnerIfNone(db, SECOND, T0 + 3),
    ]);

    expect(results.filter((r) => r === 'created')).toHaveLength(1);
    expect(results.filter((r) => r === 'exists')).toHaveLength(3);
    expect(await rowCount()).toBe(1);

    // The stored row is one whole owner, not a mix of the two inputs.
    const raw = await rawRow();
    const pin = toArray(raw?.pin_hash);
    const link = toArray(raw?.link_hash);
    const fromFirst =
      pin[0] === 0x11 && link[0] === 0x33 && raw?.pin_iter === FIRST.pinIter;
    const fromSecond =
      pin[0] === 0x44 && link[0] === 0x66 && raw?.pin_iter === SECOND.pinIter;
    expect(fromFirst || fromSecond).toBe(true);
  });

  it('creates a new owner after the table was emptied', async () => {
    await insertOwnerIfNone(db, FIRST, T0);
    await db.prepare('DELETE FROM owner').run();

    const result = await insertOwnerIfNone(db, SECOND, T1);

    expect(result).toBe('created');
    expect((await loadOwner(db))?.createdAt).toBe(T1);
  });
});

describe('replacePin', () => {
  it('updates the PIN hash, salt and iteration count', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    await replacePin(db, {
      pinHash: SECOND.pinHash,
      pinSalt: SECOND.pinSalt,
      pinIter: SECOND.pinIter,
    });

    const owner = await loadOwner(db);
    expect(Array.from(owner?.pinHash ?? [])).toEqual(Array.from(SECOND.pinHash));
    expect(Array.from(owner?.pinSalt ?? [])).toEqual(Array.from(SECOND.pinSalt));
    expect(owner?.pinIter).toBe(SECOND.pinIter);
  });

  it('leaves the link hash and creation time alone', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    await replacePin(db, {
      pinHash: SECOND.pinHash,
      pinSalt: SECOND.pinSalt,
      pinIter: SECOND.pinIter,
    });

    const owner = await loadOwner(db);
    expect(Array.from(owner?.linkHash ?? [])).toEqual(Array.from(FIRST.linkHash));
    expect(owner?.createdAt).toBe(T0);
  });

  it('keeps one row', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    await replacePin(db, {
      pinHash: SECOND.pinHash,
      pinSalt: SECOND.pinSalt,
      pinIter: SECOND.pinIter,
    });

    expect(await rowCount()).toBe(1);
    expect((await rawRow())?.id).toBe(1);
  });

  it('does not create a row when there is no owner', async () => {
    await replacePin(db, {
      pinHash: SECOND.pinHash,
      pinSalt: SECOND.pinSalt,
      pinIter: SECOND.pinIter,
    });

    expect(await rowCount()).toBe(0);
    expect(await loadOwner(db)).toBeNull();
  });

  it('keeps the last PIN after two changes', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    await replacePin(db, {
      pinHash: SECOND.pinHash,
      pinSalt: SECOND.pinSalt,
      pinIter: SECOND.pinIter,
    });
    await replacePin(db, {
      pinHash: bytes(0x77, 32),
      pinSalt: bytes(0x88, 16),
      pinIter: 75_000,
    });

    const owner = await loadOwner(db);
    expect(Array.from(owner?.pinHash ?? [])).toEqual(Array.from(bytes(0x77, 32)));
    expect(Array.from(owner?.pinSalt ?? [])).toEqual(Array.from(bytes(0x88, 16)));
    expect(owner?.pinIter).toBe(75_000);
  });
});

describe('replaceLink', () => {
  it('updates the link hash', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    await replaceLink(db, SECOND.linkHash);

    const owner = await loadOwner(db);
    expect(Array.from(owner?.linkHash ?? [])).toEqual(Array.from(SECOND.linkHash));
  });

  it('leaves the PIN columns and creation time alone', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    await replaceLink(db, SECOND.linkHash);

    const owner = await loadOwner(db);
    expect(Array.from(owner?.pinHash ?? [])).toEqual(Array.from(FIRST.pinHash));
    expect(Array.from(owner?.pinSalt ?? [])).toEqual(Array.from(FIRST.pinSalt));
    expect(owner?.pinIter).toBe(FIRST.pinIter);
    expect(owner?.createdAt).toBe(T0);
  });

  it('keeps one row', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    await replaceLink(db, SECOND.linkHash);

    expect(await rowCount()).toBe(1);
    expect((await rawRow())?.id).toBe(1);
  });

  it('does not create a row when there is no owner', async () => {
    await replaceLink(db, SECOND.linkHash);

    expect(await rowCount()).toBe(0);
    expect(await loadOwner(db)).toBeNull();
  });

  it('keeps the last link after two changes', async () => {
    await insertOwnerIfNone(db, FIRST, T0);

    await replaceLink(db, SECOND.linkHash);
    await replaceLink(db, bytes(0x99, 32));

    const owner = await loadOwner(db);
    expect(Array.from(owner?.linkHash ?? [])).toEqual(Array.from(bytes(0x99, 32)));
  });

  it('does not disturb a PIN change made before it', async () => {
    await insertOwnerIfNone(db, FIRST, T0);
    await replacePin(db, {
      pinHash: SECOND.pinHash,
      pinSalt: SECOND.pinSalt,
      pinIter: SECOND.pinIter,
    });

    await replaceLink(db, bytes(0x99, 32));

    const owner = await loadOwner(db);
    expect(Array.from(owner?.pinHash ?? [])).toEqual(Array.from(SECOND.pinHash));
    expect(owner?.pinIter).toBe(SECOND.pinIter);
  });
});
