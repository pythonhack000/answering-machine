// Writes, lock and compare-and-set for the `calls` message row (US-15.3, US-15.4,
// US-10.5, US-24.2, US-27.3, worker-api design 6.2). Listing, detail and ghost queries
// live in `calls-query.ts`.
//
// All SQL is `prepare().bind()` with fixed text. The clock comes in as an argument, so
// this module never reads `Date.now()`. It never computes a hash and never sees a token:
// the route hashes the call token and the device id and passes the bytes in. The lock
// length is a parameter because `TURN_LOCK_MS` lives in `call/load.ts`.

import type { Lang, Result } from '../../core';
import type { CallRow } from './rows';

/** A live call, written at `/api/call/start`. */
export interface NewCall {
  readonly id: string;
  readonly tokenHash: Uint8Array;
  readonly page: string;
  readonly callerLang: Lang;
  readonly stateJson: string;
  readonly ctxJson: string;
  readonly metaJson: string;
  readonly dialogueJson: string;
  readonly deviceHash: Uint8Array | null;
}

/** The columns of the save statement. The three counters are deltas. */
export interface CallSave {
  readonly stateJson: string;
  readonly dialogueJson: string;
  readonly flagsJson: string;
  readonly metaJson: string;
  readonly phoneE164: string | null;
  readonly phoneStatus: 'confirmed' | 'refused' | 'withheld';
  readonly phoneHash: Uint8Array | null;
  readonly haunted: boolean;
  readonly hauntStartedAt: number | null;
  readonly hauntMs: number | null;
  readonly modelCalls: number;
  readonly hauntModelCalls: number;
  readonly audioBytes: number;
  readonly pendingCmd: 'haunt' | 'stop' | null;
  readonly status: 'live' | 'classifying' | 'done';
  // null clears the hash: the call is over and the token stops working.
  readonly tokenHash: Uint8Array | null;
  readonly endedAt: number | null;
  readonly endReason: string | null;
  readonly urgent: boolean;
}

export type LockError = 'busy' | 'stale' | 'unauthorized';

// D1 takes an ArrayBuffer for a BLOB. Copy so a subarray view binds only its own bytes.
function toBlob(bytes: Uint8Array | null): ArrayBuffer | null {
  return bytes === null ? null : bytes.slice().buffer;
}

/** Inserts a live call. A duplicate id or token hash rejects and leaves the first row alone. */
export async function insertCall(db: D1Database, input: NewCall, nowMs: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO calls
         (id, token_hash, created_at, last_activity_at, status, source, page, caller_lang,
          state_json, ctx_json, meta_json, version, busy_until, dialogue_json, flags_json,
          phone_status, device_hash)
       VALUES (?1, ?2, ?3, ?3, 'live', 'call', ?4, ?5, ?6, ?7, ?8, 1, 0, ?9, '[]',
               'withheld', ?10)`,
    )
    .bind(
      input.id,
      toBlob(input.tokenHash),
      nowMs,
      input.page,
      input.callerLang,
      input.stateJson,
      input.ctxJson,
      input.metaJson,
      input.dialogueJson,
      toBlob(input.deviceHash),
    )
    .run();
}

/**
 * One UPDATE ... RETURNING takes the lock, checks the sequence number and loads the row.
 * When no row changes, one SELECT picks the error. A failed lock writes nothing.
 */
export async function lockAndLoad(
  db: D1Database,
  tokenHash: Uint8Array,
  seq: number,
  nowMs: number,
  lockMs: number,
): Promise<Result<CallRow, LockError>> {
  const blob = toBlob(tokenHash);
  const locked = await db
    .prepare(
      `UPDATE calls
          SET busy_until = ?1, last_activity_at = ?2
        WHERE token_hash = ?3 AND status = 'live' AND version = ?4 AND busy_until <= ?2
        RETURNING *`,
    )
    .bind(nowMs + lockMs, nowMs, blob, seq)
    .first<CallRow>();
  if (locked !== null) return { ok: true, value: locked };

  const seen = await db
    .prepare('SELECT version, status FROM calls WHERE token_hash = ?')
    .bind(blob)
    .first<{ version: number; status: string }>();
  // Unknown and finished tokens give the same answer, so a caller cannot tell them apart.
  if (seen === null || seen.status !== 'live') return { ok: false, error: 'unauthorized' };
  if (seen.version !== seq) return { ok: false, error: 'stale' };
  return { ok: false, error: 'busy' };
}

/**
 * Saves with a compare-and-set on `version`. True when one row changed, false on a lost
 * race. Bumps the version, clears the lock, stamps activity and adds the counter deltas.
 */
export async function saveCas(
  db: D1Database,
  id: string,
  version: number,
  save: CallSave,
  nowMs: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE calls SET
         state_json = ?1, dialogue_json = ?2, flags_json = ?3, meta_json = ?4,
         phone_e164 = ?5, phone_status = ?6, phone_hash = ?7,
         haunted = ?8, haunt_started_at = ?9, haunt_ms = ?10,
         model_calls = model_calls + ?11,
         haunt_model_calls = haunt_model_calls + ?12,
         audio_bytes = audio_bytes + ?13,
         pending_cmd = ?14, status = ?15, token_hash = ?16,
         ended_at = ?17, end_reason = ?18, urgent = ?19,
         version = version + 1, busy_until = 0, last_activity_at = ?20
       WHERE id = ?21 AND version = ?22`,
    )
    .bind(
      save.stateJson,
      save.dialogueJson,
      save.flagsJson,
      save.metaJson,
      save.phoneE164,
      save.phoneStatus,
      toBlob(save.phoneHash),
      save.haunted ? 1 : 0,
      save.hauntStartedAt,
      save.hauntMs,
      save.modelCalls,
      save.hauntModelCalls,
      save.audioBytes,
      save.pendingCmd,
      save.status,
      toBlob(save.tokenHash),
      save.endedAt,
      save.endReason,
      save.urgent ? 1 : 0,
      nowMs,
      id,
      version,
    )
    .run();
  return result.meta.changes === 1;
}

/** Frees the lock only while the version is the one this request loaded. */
export async function releaseLock(db: D1Database, id: string, version: number): Promise<void> {
  await db
    .prepare('UPDATE calls SET busy_until = 0 WHERE id = ? AND version = ?')
    .bind(id, version)
    .run();
}

/** Removes the row. False when no row has this id. */
export async function deleteCall(db: D1Database, id: string): Promise<boolean> {
  const result = await db.prepare('DELETE FROM calls WHERE id = ?').bind(id).run();
  return result.meta.changes > 0;
}

/** A live query on the rows. The flag is never stored, so it ends with the last SCAM row. */
export async function deviceFlaggedScam(db: D1Database, hash: Uint8Array): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS hit FROM calls WHERE device_hash = ? AND kind = 'SCAM' LIMIT 1")
    .bind(toBlob(hash))
    .first<{ hit: number }>();
  return row !== null;
}

/**
 * Compare-and-set for the owner's Haunt tap. It does not bump `version` and does not
 * touch `last_activity_at`: a tap neither invalidates the caller's `seq` nor keeps an
 * abandoned call alive.
 */
export async function setPendingCmd(
  db: D1Database,
  id: string,
  cmd: 'haunt' | 'stop',
): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE calls SET pending_cmd = ? WHERE id = ? AND status = 'live' AND pending_cmd IS NULL",
    )
    .bind(cmd, id)
    .run();
  return result.meta.changes === 1;
}

/** Live calls idle since before `cutMs` (strict), oldest first. */
export async function selectStaleLive(
  db: D1Database,
  cutMs: number,
  limit: number,
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT id FROM calls
        WHERE status = 'live' AND last_activity_at < ?
        ORDER BY last_activity_at ASC, id ASC LIMIT ?`,
    )
    .bind(cutMs, limit)
    .all<{ id: string }>();
  return result.results.map((r) => r.id);
}

/** Classifying calls that ended before `cutMs` (strict), oldest first. */
export async function selectStaleClassifying(
  db: D1Database,
  cutMs: number,
  limit: number,
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT id FROM calls
        WHERE status = 'classifying' AND ended_at < ?
        ORDER BY ended_at ASC, id ASC LIMIT ?`,
    )
    .bind(cutMs, limit)
    .all<{ id: string }>();
  return result.results.map((r) => r.id);
}
