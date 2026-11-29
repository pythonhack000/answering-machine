// The `greeting_clip` singleton row (`id = 1`): US-20.2, US-20.4, US-20.5, worker-api
// design 5.1, open point O-1. This is the only module that writes audio bytes. The
// bytes are the owner's own Tajik greeting, never a recording of a caller. All SQL is
// `prepare().bind()`. The clock comes in as an argument, so this module never reads
// `Date.now()`. The size limit belongs to the route, so bytes are stored as given.

export interface ClipInput {
  readonly mime: string;
  readonly bytes: Uint8Array;
}

export interface ClipRecord extends ClipInput {
  readonly createdAt: number;
}

interface ClipRow {
  readonly mime: string;
  readonly bytes: unknown;
  readonly created_at: number;
}

// D1 takes an ArrayBuffer for a BLOB. Copy so a subarray view binds only its own bytes.
function toBlob(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

// D1 hands a BLOB back as an ArrayBuffer or as a number array, depending on the runtime.
function fromBlob(value: unknown): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(
      value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer,
    );
  }
  if (Array.isArray(value)) return Uint8Array.from(value.map((n) => Number(n)));
  return new Uint8Array(0);
}

/** Stores the clip, replacing the single row (mime, bytes and created time). */
export async function putClip(db: D1Database, clip: ClipInput, nowMs: number): Promise<void> {
  await db
    .prepare('INSERT OR REPLACE INTO greeting_clip (id, mime, bytes, created_at) VALUES (1, ?, ?, ?)')
    .bind(clip.mime, toBlob(clip.bytes), nowMs)
    .run();
}

/** Reads the clip, or `null` when there is none. Creates nothing. */
export async function getClip(db: D1Database): Promise<ClipRecord | null> {
  const row = await db
    .prepare('SELECT mime, bytes, created_at FROM greeting_clip WHERE id = 1')
    .first<ClipRow>();
  if (row === null) return null;
  return { mime: row.mime, bytes: fromBlob(row.bytes), createdAt: row.created_at };
}

/** Removes the row. A no-op when there is no clip. */
export async function deleteClip(db: D1Database): Promise<void> {
  await db.prepare('DELETE FROM greeting_clip WHERE id = 1').run();
}

/** Backs `Settings.hasGreetingClip`. Does not read the bytes. */
export async function hasClip(db: D1Database): Promise<boolean> {
  const row = await db.prepare('SELECT 1 AS present FROM greeting_clip WHERE id = 1').first<{
    present: number;
  }>();
  return row !== null;
}
