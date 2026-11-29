// The `callers` table: the owner's names and rules per caller (US-25.3 to 25.6,
// worker-api design 5.1). All SQL is `prepare().bind()` with fixed text. The clock comes
// in as an argument, so this module never reads `Date.now()`.
//
// The module never computes a hash. The route hashes the device id and the number, then
// passes the bytes in. A hash never leaves in a public record: `CallerRecord` carries only
// `matchesDevice` and `matchesNumber`. The Worker's own lookups (`findByDevice`,
// `findByPhone`) return the internal `CallerRow`.

import type { CallerRule } from '../../core';
import type { CallerRecord } from '../../shared/api';
import type { CallerRow } from './rows';

export interface NewCaller {
  readonly id: string;
  readonly name: string;
  readonly deviceHash: Uint8Array | null;
  readonly phoneHash: Uint8Array | null;
  readonly rule: CallerRule;
  readonly snoozeUntilMs: number | null;
  readonly personalGreeting: string | null;
  readonly hauntEnabled: boolean | null;
}

// A missing key means "leave as is". null means "clear" for the nullable fields.
export interface CallerPatch {
  readonly name?: string;
  readonly rule?: CallerRule;
  readonly snoozeUntilMs?: number | null;
  readonly personalGreeting?: string | null;
  readonly hauntEnabled?: boolean | null;
  readonly deviceHash?: Uint8Array | null;
  readonly phoneHash?: Uint8Array | null;
  readonly lastSeenAt?: number | null;
}

// Public columns plus the two hash columns, which are reduced to flags before they leave.
const COLUMNS =
  'id, name, device_hash, phone_hash, rule, snooze_until, personal_greeting, haunt_enabled, created_at, last_seen_at';

// D1 takes an ArrayBuffer for a BLOB. Copy so a subarray view binds only its own bytes.
function toBlob(bytes: Uint8Array | null): ArrayBuffer | null {
  return bytes === null ? null : bytes.slice().buffer;
}

function toRecord(row: CallerRow): CallerRecord {
  return {
    id: row.id,
    name: row.name,
    rule: row.rule,
    snoozeUntilMs: row.snooze_until,
    personalGreeting: row.personal_greeting,
    hauntEnabled: row.haunt_enabled === null ? null : row.haunt_enabled !== 0,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    matchesDevice: row.device_hash !== null,
    matchesNumber: row.phone_hash !== null,
  };
}

function flag(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

/** Inserts a caller. A duplicate id rejects and leaves the first row alone. */
export async function createCaller(
  db: D1Database,
  input: NewCaller,
  nowMs: number,
): Promise<CallerRecord> {
  await db
    .prepare(
      `INSERT INTO callers
         (id, name, device_hash, phone_hash, rule, snooze_until, personal_greeting,
          haunt_enabled, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .bind(
      input.id,
      input.name,
      toBlob(input.deviceHash),
      toBlob(input.phoneHash),
      input.rule,
      input.snoozeUntilMs,
      input.personalGreeting,
      flag(input.hauntEnabled),
      nowMs,
    )
    .run();
  return {
    id: input.id,
    name: input.name,
    rule: input.rule,
    snoozeUntilMs: input.snoozeUntilMs,
    personalGreeting: input.personalGreeting,
    hauntEnabled: input.hauntEnabled,
    createdAt: nowMs,
    lastSeenAt: null,
    matchesDevice: input.deviceHash !== null,
    matchesNumber: input.phoneHash !== null,
  };
}

export async function getCaller(db: D1Database, id: string): Promise<CallerRecord | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM callers WHERE id = ?`)
    .bind(id)
    .first<CallerRow>();
  return row === null ? null : toRecord(row);
}

/** Oldest first, with the id as a stable tiebreak. */
export async function listCallers(db: D1Database): Promise<CallerRecord[]> {
  const result = await db
    .prepare(`SELECT ${COLUMNS} FROM callers ORDER BY created_at ASC, id ASC`)
    .all<CallerRow>();
  return result.results.map(toRecord);
}

/**
 * Applies the keys present in the patch and leaves the rest. Fixed SQL: each column
 * has a "set?" flag, so no statement text is built from input. Returns null when no
 * caller has this id.
 */
export async function updateCaller(
  db: D1Database,
  id: string,
  patch: CallerPatch,
): Promise<CallerRecord | null> {
  const has = (key: keyof CallerPatch): number => (patch[key] !== undefined ? 1 : 0);
  const result = await db
    .prepare(
      `UPDATE callers SET
         name              = CASE WHEN ?1  = 1 THEN ?2  ELSE name END,
         rule              = CASE WHEN ?3  = 1 THEN ?4  ELSE rule END,
         snooze_until      = CASE WHEN ?5  = 1 THEN ?6  ELSE snooze_until END,
         personal_greeting = CASE WHEN ?7  = 1 THEN ?8  ELSE personal_greeting END,
         haunt_enabled     = CASE WHEN ?9  = 1 THEN ?10 ELSE haunt_enabled END,
         device_hash       = CASE WHEN ?11 = 1 THEN ?12 ELSE device_hash END,
         phone_hash        = CASE WHEN ?13 = 1 THEN ?14 ELSE phone_hash END,
         last_seen_at      = CASE WHEN ?15 = 1 THEN ?16 ELSE last_seen_at END
       WHERE id = ?17`,
    )
    .bind(
      has('name'),
      patch.name ?? null,
      has('rule'),
      patch.rule ?? null,
      has('snoozeUntilMs'),
      patch.snoozeUntilMs ?? null,
      has('personalGreeting'),
      patch.personalGreeting ?? null,
      has('hauntEnabled'),
      flag(patch.hauntEnabled ?? null),
      has('deviceHash'),
      toBlob(patch.deviceHash ?? null),
      has('phoneHash'),
      toBlob(patch.phoneHash ?? null),
      has('lastSeenAt'),
      patch.lastSeenAt ?? null,
      id,
    )
    .run();
  if (result.meta.changes === 0) return null;
  return getCaller(db, id);
}

/** Removes the row. `calls.caller_id` is set to NULL by the foreign key. */
export async function deleteCaller(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM callers WHERE id = ?').bind(id).run();
  return result.meta.changes > 0;
}

/** Newest match first when several rows share a hash. Never creates a row. */
export async function findByDevice(db: D1Database, hash: Uint8Array): Promise<CallerRow | null> {
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM callers WHERE device_hash = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .bind(toBlob(hash))
    .first<CallerRow>();
}

/** Newest match first when several rows share a hash. Never creates a row. */
export async function findByPhone(db: D1Database, hash: Uint8Array): Promise<CallerRow | null> {
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM callers WHERE phone_hash = ?
        ORDER BY created_at DESC, id DESC LIMIT 1`,
    )
    .bind(toBlob(hash))
    .first<CallerRow>();
}
