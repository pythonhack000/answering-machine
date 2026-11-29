// Owner Haunt tap: start or stop Haunt on a live call, or remember Haunt for a caller
// (US-27, worker-api design 6.9).
//
// The route never runs the core and never calls the model. For a live call it only stores a
// pending command with a compare-and-set (`setPendingCmd`). The next caller request feeds the
// command to the core before the caller's own event. The route does not touch `version`,
// `last_activity_at` or the call token, so the caller's `seq` stays valid, and nothing is sent
// to the caller about the owner's tap (US-27.6).

import { hauntElapsedMs } from '../../core';
import type { ApiError, LiveInfo } from '../../shared/api';
import { updateCaller } from '../db/callers';
import { setPendingCmd } from '../db/calls';
import { parseState } from '../db/rows';
import type { Deps } from '../env';
import { apiError, json } from '../http';
import type { ParsedRequest } from '../router';
import { validateHauntRequest, validateId } from '../validate';

interface HauntRow {
  readonly status: 'live' | 'classifying' | 'done';
  readonly state_json: string;
  readonly haunt_started_at: number | null;
  readonly pending_cmd: 'haunt' | 'stop' | null;
  readonly caller_id: string | null;
}

async function loadRow(db: D1Database, id: string): Promise<HauntRow | null> {
  return db
    .prepare(
      'SELECT status, state_json, haunt_started_at, pending_cmd, caller_id FROM calls WHERE id = ?',
    )
    .bind(id)
    .first<HauntRow>();
}

// Same shape as `liveOf` in `db/tracks.ts`: the Haunt start counts only while the state is
// `haunt`, and `hauntElapsedMs` caps the total.
function liveInfo(row: HauntRow, serverNowMs: number): LiveInfo {
  const state = parseState(row.state_json);
  const inHaunt = state.ok && state.value.tag === 'haunt';
  const startedAt = inHaunt ? row.haunt_started_at : null;
  return {
    phase: inHaunt ? 'haunt' : 'screening',
    hauntStartedAtMs: startedAt,
    hauntMs: startedAt === null ? 0 : hauntElapsedMs(startedAt, serverNowMs),
    serverNowMs,
    pendingOwnerCommand: row.pending_cmd,
  };
}

// The one response that does not use the fixed text of `apiError` (the code and status do).
function nameCallerFirst(): Response {
  const body: ApiError = { error: { code: 'bad_request', message: 'Name the caller first' } };
  return json(body, 400);
}

export async function handleTrackHaunt(req: ParsedRequest, deps: Deps): Promise<Response> {
  // The id first, so a bad body on an unknown track is a 404 (US-23.4).
  const id = validateId(req.params['id']);
  if (!id.ok) return apiError(id.error);
  const row = await loadRow(deps.db, id.value);
  if (row === null) return apiError('not_found');

  const body = validateHauntRequest(req.body);
  if (!body.ok) return apiError(body.error);

  if (row.status !== 'live') {
    // The one exception to 409: remember Haunt for the caller of a finished track.
    if (body.value.action === 'start' && body.value.remember) {
      if (row.caller_id === null) return nameCallerFirst();
      const updated = await updateCaller(deps.db, row.caller_id, { rule: 'haunt' });
      if (updated === null) return nameCallerFirst();
      return json({ ok: true });
    }
    return apiError('not_live');
  }

  // Two taps give one command: the second compare-and-set changes nothing, and the answer
  // below reports the command that is stored.
  await setPendingCmd(deps.db, id.value, body.value.action === 'start' ? 'haunt' : 'stop');

  const after = await loadRow(deps.db, id.value);
  if (after === null) return apiError('not_found');
  // The call ended between the check and the write: nothing is pending for a dead call.
  if (after.status !== 'live') return apiError('not_live');
  return json(liveInfo(after, deps.now()), 202);
}
