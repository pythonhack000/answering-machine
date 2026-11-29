// The abandoned-call sweep (US-18.1 to 18.6, US-16.3, D2, worker-api design 6.8).
//
// `sweep` runs from the `*/5 * * * *` cron. It reads the clock once and makes two passes:
//   1. Live calls idle for more than `ABANDON_AFTER_MS` get a `hangup`, exactly as if the
//      caller had hung up: `drive`, `finishCall`, then `settleCall` (classify, or delete
//      when nobody spoke).
//   2. Classifying rows older than 5 minutes get the UNCLASSIFIED brief, with no model call.
// Each pass takes at most `SWEEP_BATCH` rows, so a run stays inside the free CPU and D1
// limits. Finished rows match neither query, so a second run with the same clock does
// nothing (US-18.6).
//
// Neurons: the sweep itself calls no model except through `classifyCall` (about 53 per
// classified call, see finalize.ts). Pass 2 calls none.

import type { CallEvent } from '../../core';
import { releaseLock, saveCas, selectStaleClassifying, selectStaleLive } from '../db/calls';
import type { CallSave } from '../db/calls';
import { parseRow } from '../db/rows';
import type { CallRow } from '../db/rows';
import type { Deps } from '../env';
import { buildStepContext, seedFromRandom } from './context';
import { drive } from './drive';
import { classifyCall, finishCall, settleCall } from './finalize';
import { TURN_LOCK_MS } from './load';
import type { LoadedCall } from './load';

// A live call with no request for this long is abandoned (US-18.1).
export const ABANDON_AFTER_MS = 120_000;
// Rows per pass, per run (US-18.5).
export const SWEEP_BATCH = 20;
// A call that waits for the classifier this long is given the UNCLASSIFIED brief (US-18.1).
const CLASSIFYING_STALE_MS = 300_000;

const HANGUP: CallEvent = { tag: 'hangup' };

// Takes the lock by id. Unlike `lockAndLoad` it keeps `last_activity_at`, because that is
// the clock of the hangup (US-18.4). The idle check is repeated here, so a caller request
// that arrived after the SELECT keeps its call. No row changes when the call is busy,
// finished or no longer idle.
async function lockStale(db: D1Database, id: string, nowMs: number): Promise<CallRow | null> {
  return db
    .prepare(
      `UPDATE calls
          SET busy_until = ?1
        WHERE id = ?2 AND status = 'live' AND busy_until <= ?3 AND last_activity_at < ?4
        RETURNING *`,
    )
    .bind(nowMs + TURN_LOCK_MS, id, nowMs, nowMs - ABANDON_AFTER_MS)
    .first<CallRow>();
}

// A row whose stored JSON cannot be used is ended as `hangup` and keeps its columns, so
// the deck still shows what was readable (US-15.6). Without this it would match the
// query on every run.
function brokenRowSave(row: CallRow, nowMs: number): CallSave {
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
    tokenHash: null,
    endedAt: nowMs,
    endReason: 'hangup',
    urgent: row.urgent !== 0,
  };
}

// True when this run ended the call.
async function endLive(deps: Deps, id: string, nowMs: number): Promise<boolean> {
  const row = await lockStale(deps.db, id, nowMs);
  if (row === null) return false;

  try {
    // The brief is not needed for a live row, so the owner language is a placeholder.
    const parsed = parseRow(row, 'en');
    if (parsed.state === null || parsed.ctx === null || parsed.meta === null) {
      deps.log('bad_state');
      return await saveCas(deps.db, row.id, row.version, brokenRowSave(row, nowMs), nowMs);
    }

    const call: LoadedCall = {
      row,
      tokenHash: row.token_hash === null ? new Uint8Array(0) : new Uint8Array(row.token_hash),
      state: parsed.state,
      ctx: parsed.ctx,
      meta: parsed.meta,
      lines: parsed.lines,
      flags: parsed.flags,
    };

    // The row's last activity is the instant of the hangup, so an abandoned Haunt reports
    // the time up to its last request and never more than the cap (US-18.4, US-16.3).
    const ctx = buildStepContext(call.ctx, row.last_activity_at, seedFromRandom(deps.random));
    const d = await drive(deps, call, ctx, [HANGUP]);
    const work = await finishCall(deps, call, d);

    // A lost race (a caller request saved first) skips the row. Nothing of ours was written.
    const saved = await saveCas(deps.db, row.id, row.version, work.save, nowMs);
    if (!saved) return false;
    await settleCall(deps, work.value);
    return true;
  } catch (error) {
    // Free the lock so a later run or a late caller can go on. The error text is not logged.
    await releaseLock(deps.db, row.id, row.version);
    deps.log('sweep_row_failed');
    void error;
    return false;
  }
}

export async function sweep(deps: Deps): Promise<{ readonly ended: number; readonly settled: number }> {
  const nowMs = deps.now();

  let ended = 0;
  const live = await selectStaleLive(deps.db, nowMs - ABANDON_AFTER_MS, SWEEP_BATCH);
  for (const id of live) {
    if (await endLive(deps, id, nowMs)) ended += 1;
  }

  // No model call: the classifier that should have run is gone (design 6.8).
  let settled = 0;
  const stuck = await selectStaleClassifying(deps.db, nowMs - CLASSIFYING_STALE_MS, SWEEP_BATCH);
  for (const id of stuck) {
    try {
      if ((await classifyCall(deps, id, { useModel: false })) === 'done') settled += 1;
    } catch {
      deps.log('sweep_row_failed');
    }
  }

  deps.log('sweep', { ended, settled });
  return { ended, settled };
}
