// The read side of the `calls` table, for the deck (US-22, US-28.1, US-28.5, worker-api
// design 4.2 and 5.1). Writes, the lock and compare-and-set are in `calls.ts`.
//
// All SQL is `prepare().bind()` with fixed text. The clock comes in as an argument, so this
// module never reads `Date.now()`. It never computes a hash and never takes one. The three
// hash columns are not in the SELECT list, so no hash can leave this module (US-22.8).
// Filters use the `?n IS NULL OR column = ?n` form, so the statement text never changes.

import type { Result } from '../../core';
import type { ListTracksQuery } from '../../shared/api';
import { decodeCursor, encodeCursor } from './cursor';
import type { CallRow } from './rows';

export const LIVE_MAX = 20; // US-28.5
export const DEFAULT_LIST_LIMIT = 30; // US-22.1
export const MAX_LIST_LIMIT = 100; // US-22.1

const GHOST_MAX = 5;

/** A message row as the mapper (`db/tracks.ts`) needs it: no hash columns, three derived fields. */
export type TrackRow = Omit<CallRow, 'token_hash' | 'device_hash' | 'phone_hash'> & {
  readonly caller_name: string | null;
  readonly repeat_count: number;
  readonly ghost_ids: readonly string[];
};

export interface TrackPage {
  readonly rows: readonly TrackRow[];
  readonly nextCursor: string | null;
}

// Every column of `calls` except `token_hash`, `device_hash` and `phone_hash`.
// `repeat_count` counts rows that share this row's caller or device (this row included).
// A null never matches another null: the `IS NOT NULL` guards and `=` on NULL both see to it.
const SELECT_TRACK = `
  SELECT c.id, c.created_at, c.last_activity_at, c.ended_at, c.status, c.source, c.page,
         c.caller_lang, c.state_json, c.ctx_json, c.meta_json, c.version, c.busy_until,
         c.pending_cmd, c.dialogue_json, c.flags_json, c.phone_e164, c.phone_status,
         c.caller_id, c.kind, c.confidence, c.urgent, c.brief_json, c.haunted,
         c.haunt_started_at, c.haunt_ms, c.model_calls, c.haunt_model_calls, c.audio_bytes,
         c.end_reason, c.notify_after, c."read" AS "read",
         k.name AS caller_name,
         (SELECT COUNT(*) FROM calls o
           WHERE o.id = c.id
              OR (c.caller_id IS NOT NULL AND o.caller_id = c.caller_id)
              OR (c.device_hash IS NOT NULL AND o.device_hash = c.device_hash)) AS repeat_count
    FROM calls c
    LEFT JOIN callers k ON k.id = c.caller_id`;

type QueryRow = Omit<TrackRow, 'ghost_ids'>;

// Earlier rows of the same device, in list order, newest first. The device comes from the
// row itself, so the hash is never read into this module. A null hash matches nothing.
const GHOSTS_SQL = `
  SELECT o.id FROM calls o, calls c
   WHERE c.id = ?1
     AND o.device_hash = c.device_hash
     AND (o.created_at < c.created_at OR (o.created_at = c.created_at AND o.id < c.id))
   ORDER BY o.created_at DESC, o.id DESC
   LIMIT ${GHOST_MAX}`;

async function withGhosts(db: D1Database, rows: readonly QueryRow[]): Promise<TrackRow[]> {
  if (rows.length === 0) return [];
  const results = await db.batch<{ id: string }>(
    rows.map((r) => db.prepare(GHOSTS_SQL).bind(r.id)),
  );
  return rows.map((r, i) => ({
    ...r,
    ghost_ids: (results[i]?.results ?? []).map((g) => g.id),
  }));
}

function pageLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  return Math.min(Math.max(Math.trunc(limit), 1), MAX_LIST_LIMIT);
}

export async function listTracks(
  db: D1Database,
  query: ListTracksQuery,
  nowMs: number,
): Promise<Result<TrackPage, 'bad_request'>> {
  let cursorAt: number | null = null;
  let cursorId: string | null = null;
  if (query.cursor !== undefined) {
    const decoded = decodeCursor(query.cursor);
    if (!decoded.ok) return { ok: false, error: 'bad_request' };
    cursorAt = decoded.value.createdAt;
    cursorId = decoded.value.id;
  }
  const limit = pageLimit(query.limit);

  // One extra row tells whether more follow.
  const result = await db
    .prepare(
      `${SELECT_TRACK}
        WHERE (?1 IS NULL OR c.kind = ?1)
          AND (?2 IS NULL OR c."read" = ?2)
          AND (?3 IS NULL OR c.status = ?3)
          AND (?4 = 1 OR c.notify_after IS NULL OR c.notify_after <= ?5)
          AND (?6 IS NULL OR c.created_at < ?6 OR (c.created_at = ?6 AND c.id < ?7))
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT ?8`,
    )
    .bind(
      query.kind ?? null,
      query.read === undefined ? null : query.read ? 1 : 0,
      query.status ?? null,
      query.held === true ? 1 : 0,
      nowMs,
      cursorAt,
      cursorId,
      limit + 1,
    )
    .all<QueryRow>();

  const fetched = result.results;
  const more = fetched.length > limit;
  const pageRows = more ? fetched.slice(0, limit) : fetched;
  const rows = await withGhosts(db, pageRows);
  const last = rows.at(-1);
  return {
    ok: true,
    value: {
      rows,
      nextCursor: more && last !== undefined ? encodeCursor(last.created_at, last.id) : null,
    },
  };
}

/** One row by id, held rows included. Null for an unknown or odd id. */
export async function getTrack(
  db: D1Database,
  id: string,
  _nowMs?: number,
): Promise<TrackRow | null> {
  const row = await db.prepare(`${SELECT_TRACK} WHERE c.id = ?`).bind(id).first<QueryRow>();
  if (row === null) return null;
  const [withGhost] = await withGhosts(db, [row]);
  return withGhost ?? null;
}

/** Live calls, newest first, at most `LIVE_MAX`. Held is a list rule, so it does not apply. */
export async function liveCalls(db: D1Database): Promise<TrackRow[]> {
  const result = await db
    .prepare(
      `${SELECT_TRACK}
        WHERE c.status = 'live'
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT ?`,
    )
    .bind(LIVE_MAX)
    .all<QueryRow>();
  return withGhosts(db, result.results);
}
