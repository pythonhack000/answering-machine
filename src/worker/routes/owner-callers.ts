// Owner callers: name a caller from a track, list, update, delete (US-25, worker-api design 4.2).
// Handlers take a `ParsedRequest` and `Deps`. The router has already checked the session and
// parsed the JSON body.
//
// The route computes no hash. A caller row takes the `device_hash` and `phone_hash` stored on
// the track as they are, so the raw device id and the raw number never reach this module.
// A hash never leaves in a response: `CallerRecord` carries only `matchesDevice` and
// `matchesNumber`. No model, no salts and no ASSETS are used here.

import type { CallerRecord, PutCallerRequest, SnoozeFor } from '../../shared/api';
import { b64urlEncode } from '../crypto';
import {
  createCaller,
  deleteCaller,
  getCaller,
  listCallers,
  updateCaller,
  type CallerPatch,
} from '../db/callers';
import { loadSettings } from '../db/settings';
import type { Deps } from '../env';
import { apiError, json } from '../http';
import type { ParsedRequest } from '../router';
import { nextLocalMidnight } from '../rules';
import { validateId, validatePutCaller, validatePutTrackCaller } from '../validate';

const HOUR_MS = 3_600_000;
const ID_BYTES = 16;

type MutablePatch = { -readonly [K in keyof CallerPatch]: CallerPatch[K] };

interface TrackLink {
  readonly callerId: string | null;
  readonly deviceHash: Uint8Array | null;
  readonly phoneHash: Uint8Array | null;
}

interface TrackLinkRow {
  readonly caller_id: string | null;
  readonly device_hash: ArrayBuffer | null;
  readonly phone_hash: ArrayBuffer | null;
}

function toBytes(buffer: ArrayBuffer | null): Uint8Array | null {
  return buffer === null ? null : new Uint8Array(buffer);
}

// Reads the stored hash columns of one track. They are read here and nowhere else in the
// route, and only to be copied onto the caller row.
async function loadTrackLink(db: D1Database, trackId: string): Promise<TrackLink | null> {
  const row = await db
    .prepare('SELECT caller_id, device_hash, phone_hash FROM calls WHERE id = ?')
    .bind(trackId)
    .first<TrackLinkRow>();
  if (row === null) return null;
  return {
    callerId: row.caller_id,
    deviceHash: toBytes(row.device_hash),
    phoneHash: toBytes(row.phone_hash),
  };
}

// `until_cleared` is no end time: with rule `not_now` the snooze lasts until the owner clears it.
async function snoozeEnd(deps: Deps, snoozeFor: SnoozeFor, nowMs: number): Promise<number | null> {
  switch (snoozeFor) {
    case '1h':
      return nowMs + HOUR_MS;
    case 'tonight': {
      const settings = await loadSettings(deps.db);
      return nextLocalMidnight(nowMs, settings === null ? 'UTC' : settings.quietHours.tz);
    }
    case 'until_cleared':
      return null;
  }
}

// Turns the validated owner fields into the fields of the table. A key left out stays out, so
// an update changes only what the owner sent.
async function toPatch(deps: Deps, fields: PutCallerRequest, nowMs: number): Promise<MutablePatch> {
  const patch: MutablePatch = {};
  if (fields.name !== undefined) patch.name = fields.name;
  if (fields.rule !== undefined) patch.rule = fields.rule;
  if (fields.snoozeFor !== undefined) {
    patch.snoozeUntilMs = await snoozeEnd(deps, fields.snoozeFor, nowMs);
  } else if (fields.rule !== undefined && fields.rule !== 'not_now') {
    // A snooze belongs to `not_now` only. Another rule starts without a stale end time.
    patch.snoozeUntilMs = null;
  }
  if (fields.personalGreeting !== undefined) patch.personalGreeting = fields.personalGreeting;
  if (fields.hauntEnabled !== undefined) patch.hauntEnabled = fields.hauntEnabled;
  return patch;
}

export async function handlePutTrackCaller(req: ParsedRequest, deps: Deps): Promise<Response> {
  // The id first, so a bad body on an unknown track is a 404 (US-23.4).
  const id = validateId(req.params['id']);
  if (!id.ok) return apiError(id.error);
  const link = await loadTrackLink(deps.db, id.value);
  if (link === null) return apiError('not_found');

  const body = validatePutTrackCaller(req.body);
  if (!body.ok) return apiError(body.error);

  const nowMs = deps.now();
  const patch = await toPatch(deps, body.value, nowMs);

  // A track that already has a caller updates it, so one person never gets two rows.
  if (link.callerId !== null) {
    if (link.deviceHash !== null) patch.deviceHash = link.deviceHash;
    if (link.phoneHash !== null) patch.phoneHash = link.phoneHash;
    const updated = await updateCaller(deps.db, link.callerId, patch);
    if (updated !== null) return json(updated);
    // The caller row is gone, so fall through and create a new one.
  }

  const callerId = b64urlEncode(deps.random(ID_BYTES));
  const record = await createCaller(
    deps.db,
    {
      id: callerId,
      name: body.value.name,
      deviceHash: link.deviceHash,
      phoneHash: link.phoneHash,
      rule: patch.rule ?? 'answer',
      snoozeUntilMs: patch.snoozeUntilMs ?? null,
      personalGreeting: patch.personalGreeting ?? null,
      hauntEnabled: patch.hauntEnabled ?? null,
    },
    nowMs,
  );
  await deps.db.prepare('UPDATE calls SET caller_id = ? WHERE id = ?').bind(callerId, id.value).run();
  return json(record satisfies CallerRecord);
}

export async function handleListCallers(_req: ParsedRequest, deps: Deps): Promise<Response> {
  return json({ callers: await listCallers(deps.db) });
}

export async function handlePutCaller(req: ParsedRequest, deps: Deps): Promise<Response> {
  const id = validateId(req.params['id']);
  if (!id.ok) return apiError(id.error);
  if ((await getCaller(deps.db, id.value)) === null) return apiError('not_found');

  const body = validatePutCaller(req.body);
  if (!body.ok) return apiError(body.error);

  const patch = await toPatch(deps, body.value, deps.now());
  const updated = await updateCaller(deps.db, id.value, patch);
  if (updated === null) return apiError('not_found');
  return json(updated);
}

export async function handleDeleteCaller(req: ParsedRequest, deps: Deps): Promise<Response> {
  const id = validateId(req.params['id']);
  if (!id.ok) return apiError(id.error);
  // The foreign key sets `caller_id` to NULL on the tracks that pointed at this caller.
  const removed = await deleteCaller(deps.db, id.value);
  if (!removed) return apiError('not_found');
  return new Response(null, { status: 204 });
}
