// Lock, load, validate, run, save (US-15.1 to 15.6, worker-api design 6.2).
//
// `withCall` is the one place that takes the per-call lock, loads and validates the stored
// row, runs a handler and saves with a compare-and-set on `version`. Every call route
// (turn, event, sweep) goes through it, so the 401, `stale` and `busy` answers and the lock
// release live in one function. It never reads `Date.now()` (the clock is `deps.now`, read
// once) and never calls the AI itself.

import type { CallState, FlagReason, Result } from '../../core';
import { sha256 } from '../crypto';
import { lockAndLoad, releaseLock, saveCas } from '../db/calls';
import type { CallSave } from '../db/calls';
import { parseRow } from '../db/rows';
import type { CallMeta, CallRow, CtxSnapshot, StoredLine } from '../db/rows';
import type { Deps } from '../env';

// A request that dies without saving leaves the lock for at most this long.
export const TURN_LOCK_MS = 30_000;

export interface LoadedCall {
  // The row as locked: row.version is the seq.
  readonly row: CallRow;
  // SHA-256 of the token, so a save can keep it.
  readonly tokenHash: Uint8Array;
  readonly state: CallState;
  readonly ctx: CtxSnapshot;
  readonly meta: CallMeta;
  // A damaged dialogue column gives the readable lines.
  readonly lines: readonly StoredLine[];
  // A damaged flags column gives [].
  readonly flags: readonly FlagReason[];
}

export interface CallWork<T> {
  readonly save: CallSave;
  readonly value: T;
}

// The route maps these to 401, 409 and 409.
export type LoadError = 'unauthorized' | 'stale' | 'busy';

// Ends a call whose stored JSON cannot be used. The JSON columns stay as they were, so
// the deck can still show what was readable (design 5.2).
function hangupSave(row: CallRow, tokenHashNow: null, nowMs: number): CallSave {
  return {
    stateJson: row.state_json,
    dialogueJson: row.dialogue_json,
    flagsJson: row.flags_json,
    metaJson: row.meta_json,
    phoneE164: row.phone_e164,
    phoneStatus: row.phone_status,
    phoneHash: row.phone_hash === null ? null : new Uint8Array(row.phone_hash),
    haunted: row.haunted !== 0,
    hauntStartedAt: row.haunt_started_at,
    hauntMs: row.haunt_ms,
    modelCalls: 0,
    hauntModelCalls: 0,
    audioBytes: 0,
    pendingCmd: row.pending_cmd,
    status: 'done',
    tokenHash: tokenHashNow,
    endedAt: nowMs,
    endReason: 'hangup',
    urgent: row.urgent !== 0,
  };
}

export async function withCall<T>(
  deps: Deps,
  token: string,
  seq: number,
  fn: (call: LoadedCall) => Promise<CallWork<T>>,
): Promise<Result<T, LoadError>> {
  const now = deps.now();
  const tokenHash = await sha256(token);

  const locked = await lockAndLoad(deps.db, tokenHash, seq, now, TURN_LOCK_MS);
  if (!locked.ok) return { ok: false, error: locked.error };
  const row = locked.value;

  // The brief is not needed for a live row, so the owner language is only a placeholder.
  const parsed = parseRow(row, 'en');
  if (parsed.state === null || parsed.ctx === null || parsed.meta === null) {
    deps.log('bad_state');
    const saved = await saveCas(deps.db, row.id, row.version, hangupSave(row, null, now), now);
    // A lost race means another request already moved the row on.
    return { ok: false, error: saved ? 'unauthorized' : 'stale' };
  }

  const call: LoadedCall = {
    row,
    tokenHash,
    state: parsed.state,
    ctx: parsed.ctx,
    meta: parsed.meta,
    lines: parsed.lines,
    flags: parsed.flags,
  };

  let work: CallWork<T>;
  try {
    work = await fn(call);
  } catch (error) {
    // Free the lock so the caller can retry. Only the loaded version is released, so a
    // newer request's lock stays. The error text is never logged.
    await releaseLock(deps.db, row.id, row.version);
    throw error;
  }

  const saved = await saveCas(deps.db, row.id, row.version, work.save, now);
  if (!saved) return { ok: false, error: 'stale' };
  return { ok: true, value: work.value };
}
