// @project worker
// W68 (US-20.2, US-20.4, US-20.5, design 5.1 `greeting_clip`, O-1). Red until W69
// adds `src/worker/db/clip.ts`.
//
// Pins the shape of `db/clip.ts` (W69). `greeting_clip` is a singleton table
// (`id = 1`) holding the owner's Tajik greeting clip: the one audio the Worker
// ever stores, and never a recording of a caller. The functions take the clock
// value as an argument, so the module never reads `Date.now()`. Bytes are
// `Uint8Array` values:
//
//   interface ClipInput { readonly mime: string; readonly bytes: Uint8Array }
//   interface ClipRecord extends ClipInput { readonly createdAt: number }
//
//   putClip(db, clip: ClipInput, nowMs): Promise<void>
//   getClip(db): Promise<ClipRecord | null>
//   deleteClip(db): Promise<void>
//   hasClip(db): Promise<boolean>
//
// `putClip` replaces the single row (mime, bytes and created time all change).
// `getClip` returns `null` when there is no clip and creates nothing. `deleteClip`
// removes the row and is a no-op when there is none. `hasClip` backs
// `Settings.hasGreetingClip`. The size is stored as given: the module does not
// trim, pad, re-encode or cap the bytes (the size limit is the route's job), so
// the bytes read back equal the bytes written. The test bytes are invented
// and never a real recording.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { deleteClip, getClip, hasClip, putClip } from '../../src/worker/db/clip';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('db-clip.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const T1 = T0 + 60_000;

// Invented byte values. They are not a real recording.
function bytes(fill: number, length: number): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

// A non-uniform pattern, so a truncated or shifted copy cannot pass by accident.
function pattern(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 7 + 3) % 256;
  return out;
}

const FIRST = { mime: 'audio/webm;codecs=opus', bytes: pattern(1_000) };
const SECOND = { mime: 'audio/mp4', bytes: bytes(0x5a, 400) };

// The route limit (US-20.1). The module must store a clip of this size as given.
const MAX_CLIP_BYTES = 262_144;

interface RawRow {
  id: number;
  mime: string;
  bytes: unknown;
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
    .prepare('SELECT id, mime, bytes, created_at FROM greeting_clip WHERE id = 1')
    .first<RawRow>();
}

async function rowCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM greeting_clip').first<{ n: number }>();
  return r?.n ?? -1;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM greeting_clip').run();
});

describe('getClip', () => {
  it('returns null when there is no clip', async () => {
    expect(await rowCount()).toBe(0);

    expect(await getClip(db)).toBeNull();
  });

  it('does not create a row when it reads a missing one', async () => {
    await getClip(db);

    expect(await rowCount()).toBe(0);
  });

  it('returns the stored mime type, bytes and creation time', async () => {
    await putClip(db, FIRST, T0);

    const clip = await getClip(db);

    expect(clip).not.toBeNull();
    expect(clip?.mime).toBe(FIRST.mime);
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(FIRST.bytes));
    expect(clip?.createdAt).toBe(T0);
  });

  it('returns a Uint8Array for the bytes', async () => {
    await putClip(db, FIRST, T0);

    const clip = await getClip(db);

    expect(clip?.bytes).toBeInstanceOf(Uint8Array);
  });

  it('reads the same value twice', async () => {
    await putClip(db, FIRST, T0);

    const a = await getClip(db);
    const b = await getClip(db);

    expect(Array.from(b?.bytes ?? [])).toEqual(Array.from(a?.bytes ?? []));
    expect(b?.mime).toBe(a?.mime);
    expect(b?.createdAt).toBe(a?.createdAt);
  });
});

describe('putClip', () => {
  it('creates the single clip row', async () => {
    await putClip(db, FIRST, T0);

    expect(await rowCount()).toBe(1);
    expect((await rawRow())?.id).toBe(1);
  });

  it('stores the mime type, the bytes and the clock value as given', async () => {
    await putClip(db, FIRST, T0);

    const raw = await rawRow();
    expect(raw?.mime).toBe(FIRST.mime);
    expect(toArray(raw?.bytes)).toEqual(Array.from(FIRST.bytes));
    expect(raw?.created_at).toBe(T0);
  });

  it('replaces the single row on a second put', async () => {
    await putClip(db, FIRST, T0);

    await putClip(db, SECOND, T1);

    expect(await rowCount()).toBe(1);
    const clip = await getClip(db);
    expect(clip?.mime).toBe(SECOND.mime);
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(SECOND.bytes));
    expect(clip?.createdAt).toBe(T1);
  });

  it('leaves nothing of the old clip after a replace', async () => {
    await putClip(db, FIRST, T0);

    await putClip(db, SECOND, T1);

    const raw = await rawRow();
    expect(toArray(raw?.bytes)).toHaveLength(SECOND.bytes.length);
    expect(toArray(raw?.bytes).every((b) => b === 0x5a)).toBe(true);
  });

  it('replaces a longer clip with a shorter one, and the reverse', async () => {
    await putClip(db, FIRST, T0);
    await putClip(db, { mime: 'audio/ogg', bytes: bytes(0x01, 10) }, T1);
    expect((await getClip(db))?.bytes).toHaveLength(10);

    await putClip(db, FIRST, T1 + 1);
    expect((await getClip(db))?.bytes).toHaveLength(FIRST.bytes.length);
  });

  it('keeps the last clip after several puts', async () => {
    await putClip(db, FIRST, T0);
    await putClip(db, SECOND, T1);
    await putClip(db, { mime: 'audio/ogg', bytes: bytes(0x07, 50) }, T1 + 1);

    const clip = await getClip(db);
    expect(await rowCount()).toBe(1);
    expect(clip?.mime).toBe('audio/ogg');
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(bytes(0x07, 50)));
    expect(clip?.createdAt).toBe(T1 + 1);
  });

  it('stores a subarray view as only its own bytes', async () => {
    const whole = pattern(100);

    await putClip(db, { mime: 'audio/webm', bytes: whole.subarray(10, 30) }, T0);

    const clip = await getClip(db);
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(whole.subarray(10, 30)));
  });

  it('does not change the caller-side buffer', async () => {
    const input = pattern(64);
    const copy = Array.from(input);

    await putClip(db, { mime: 'audio/webm', bytes: input }, T0);

    expect(Array.from(input)).toEqual(copy);
  });
});

describe('size', () => {
  it('stores the size as given for a small clip', async () => {
    await putClip(db, { mime: 'audio/webm', bytes: pattern(1) }, T0);

    expect(toArray((await rawRow())?.bytes)).toHaveLength(1);
    expect((await getClip(db))?.bytes).toHaveLength(1);
  });

  it('stores a clip of exactly MAX_CLIP_BYTES without cutting it', async () => {
    const input = pattern(MAX_CLIP_BYTES);

    await putClip(db, { mime: 'audio/webm;codecs=opus', bytes: input }, T0);

    const clip = await getClip(db);
    expect(clip?.bytes).toHaveLength(MAX_CLIP_BYTES);
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(input));
  });

  it('keeps the byte length equal to the length written, for several sizes', async () => {
    for (const size of [1, 2, 255, 256, 4_096, 65_535, 100_000]) {
      await putClip(db, { mime: 'audio/mp4', bytes: pattern(size) }, T0);

      expect((await getClip(db))?.bytes).toHaveLength(size);
    }
  });
});

describe('hasClip', () => {
  it('is false before any clip', async () => {
    expect(await hasClip(db)).toBe(false);
  });

  it('is true after a put', async () => {
    await putClip(db, FIRST, T0);

    expect(await hasClip(db)).toBe(true);
  });

  it('is still true after a replace', async () => {
    await putClip(db, FIRST, T0);
    await putClip(db, SECOND, T1);

    expect(await hasClip(db)).toBe(true);
  });

  it('is false after a delete', async () => {
    await putClip(db, FIRST, T0);
    await deleteClip(db);

    expect(await hasClip(db)).toBe(false);
  });

  it('does not create a row', async () => {
    await hasClip(db);

    expect(await rowCount()).toBe(0);
  });
});

describe('deleteClip', () => {
  it('removes the row, so it is gone and not hidden', async () => {
    await putClip(db, FIRST, T0);

    await deleteClip(db);

    expect(await rowCount()).toBe(0);
    expect(await rawRow()).toBeNull();
    expect(await getClip(db)).toBeNull();
  });

  it('is a no-op when there is no clip', async () => {
    await deleteClip(db);

    expect(await rowCount()).toBe(0);
    expect(await getClip(db)).toBeNull();
  });

  it('can run twice in a row', async () => {
    await putClip(db, FIRST, T0);

    await deleteClip(db);
    await deleteClip(db);

    expect(await rowCount()).toBe(0);
  });

  it('allows a new clip after a delete', async () => {
    await putClip(db, FIRST, T0);
    await deleteClip(db);

    await putClip(db, SECOND, T1);

    const clip = await getClip(db);
    expect(clip?.mime).toBe(SECOND.mime);
    expect(Array.from(clip?.bytes ?? [])).toEqual(Array.from(SECOND.bytes));
    expect(clip?.createdAt).toBe(T1);
    expect(await rowCount()).toBe(1);
  });

  it('touches only the clip table', async () => {
    await putClip(db, FIRST, T0);
    const before = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();

    await deleteClip(db);

    const after = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
    expect(after?.n).toBe(before?.n);
  });
});
