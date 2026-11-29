// The `owner` singleton row (`id = 1`): US-21.1, US-21.10, worker-api design 5.1 and 7.
// All SQL is `prepare().bind()`. The clock comes in as an argument, so this module
// never reads `Date.now()`.

export interface PinColumns {
  readonly pinHash: Uint8Array; // PBKDF2 output
  readonly pinSalt: Uint8Array; // per install
  readonly pinIter: number;
}

export interface OwnerSecrets extends PinColumns {
  readonly linkHash: Uint8Array; // SHA-256 of the deck link token
}

export interface OwnerRecord extends OwnerSecrets {
  readonly createdAt: number;
}

interface OwnerRow {
  readonly pin_hash: unknown;
  readonly pin_salt: unknown;
  readonly pin_iter: number;
  readonly link_hash: unknown;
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

/**
 * Creates the owner in one `INSERT ... WHERE NOT EXISTS` statement, so two
 * simultaneous setups produce one owner. Reports `exists` when no row was written.
 */
export async function insertOwnerIfNone(
  db: D1Database,
  secrets: OwnerSecrets,
  nowMs: number,
): Promise<'created' | 'exists'> {
  const result = await db
    .prepare(
      `INSERT INTO owner (id, pin_hash, pin_salt, pin_iter, link_hash, created_at)
       SELECT 1, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM owner)`,
    )
    .bind(
      toBlob(secrets.pinHash),
      toBlob(secrets.pinSalt),
      secrets.pinIter,
      toBlob(secrets.linkHash),
      nowMs,
    )
    .run();
  return result.meta.changes > 0 ? 'created' : 'exists';
}

/** Reads the owner row, or `null` before setup. Creates nothing. */
export async function loadOwner(db: D1Database): Promise<OwnerRecord | null> {
  const row = await db
    .prepare(
      'SELECT pin_hash, pin_salt, pin_iter, link_hash, created_at FROM owner WHERE id = 1',
    )
    .first<OwnerRow>();
  if (row === null) return null;
  return {
    pinHash: fromBlob(row.pin_hash),
    pinSalt: fromBlob(row.pin_salt),
    pinIter: row.pin_iter,
    linkHash: fromBlob(row.link_hash),
    createdAt: row.created_at,
  };
}

/** Changes only the three PIN columns. A no-op when there is no owner. */
export async function replacePin(db: D1Database, pin: PinColumns): Promise<void> {
  await db
    .prepare('UPDATE owner SET pin_hash = ?, pin_salt = ?, pin_iter = ? WHERE id = 1')
    .bind(toBlob(pin.pinHash), toBlob(pin.pinSalt), pin.pinIter)
    .run();
}

/** Changes only `link_hash`. A no-op when there is no owner. */
export async function replaceLink(db: D1Database, linkHash: Uint8Array): Promise<void> {
  await db
    .prepare('UPDATE owner SET link_hash = ? WHERE id = 1')
    .bind(toBlob(linkHash))
    .run();
}
