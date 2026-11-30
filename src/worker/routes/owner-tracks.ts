// Owner tracks: list, detail, read flag, delete one, delete all (US-22, US-23, US-24,
// worker-api design 4.2). Handlers take a `ParsedRequest` and `Deps`. The router has already
// checked the session and has read and parsed the JSON body.
//
// Every row goes through `toSummary` or `toDetail`, so no hash column and no storage field
// name can reach the deck. The three hash columns are not in the query side's SELECT list
// either. The model is used in one place only: `handleGetTrack` re-briefs an old brief into the
// deck language. No salts and no ASSETS are used here.

import type { Lang } from '../../core';
import type {
  DeleteAllResponse,
  ListTracksQuery,
  ListTracksResponse,
  TrackStatus,
} from '../../shared/api';
import { getTrack, listTracks, MAX_LIST_LIMIT } from '../db/calls-query';
import { translateBrief } from '../call/rebrief';
import { deleteCall } from '../db/calls';
import { loadSettings } from '../db/settings';
import { toDetail, toSummary } from '../db/tracks';
import type { Deps } from '../env';
import { apiError, json } from '../http';
import type { ParsedRequest } from '../router';
import { deleteOtherSessions } from '../session';
import { validateDeleteAll, validateId } from '../validate';

type Kind = NonNullable<ListTracksQuery['kind']>;

const KINDS: readonly Kind[] = ['REAL', 'SALES', 'SCAM', 'UNCLASSIFIED'];
const STATUSES: readonly TrackStatus[] = ['live', 'classifying', 'done'];

// Plain decimal digits only, so "1.5", "1e2", "-1", "" and "0x10" are all rejected.
const LIMIT_RE = /^[0-9]{1,4}$/;

type Parsed<T> = { readonly ok: true; readonly value: T } | { readonly ok: false };

type MutableQuery = { -readonly [K in keyof ListTracksQuery]: ListTracksQuery[K] };

// A present parameter with a bad value is an error, an absent one is not. Unknown parameter
// names are never read (US-02.5). A cursor is only checked for being present here: `listTracks`
// decodes it and reports a bad one.
function parseListQuery(params: URLSearchParams): Parsed<ListTracksQuery> {
  const query: MutableQuery = {};

  const kind = params.get('kind');
  if (kind !== null) {
    const match = KINDS.find((k) => k === kind);
    if (match === undefined) return { ok: false };
    query.kind = match;
  }

  const read = params.get('read');
  if (read !== null) {
    if (read !== 'true' && read !== 'false') return { ok: false };
    query.read = read === 'true';
  }

  const status = params.get('status');
  if (status !== null) {
    const match = STATUSES.find((s) => s === status);
    if (match === undefined) return { ok: false };
    query.status = match;
  }

  const held = params.get('held');
  if (held !== null) {
    if (held !== '1' && held !== '0') return { ok: false };
    query.held = held === '1';
  }

  const limit = params.get('limit');
  if (limit !== null) {
    if (!LIMIT_RE.test(limit)) return { ok: false };
    const n = Number(limit);
    if (n < 1 || n > MAX_LIST_LIMIT) return { ok: false };
    query.limit = n;
  }

  const cursor = params.get('cursor');
  if (cursor !== null) query.cursor = cursor;

  return { ok: true, value: query };
}

async function ownerLang(deps: Deps): Promise<Lang> {
  const settings = await loadSettings(deps.db);
  return settings === null ? 'en' : settings.ownerLang;
}

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

export async function handleListTracks(req: ParsedRequest, deps: Deps): Promise<Response> {
  const parsed = parseListQuery(req.url.searchParams);
  if (!parsed.ok) return apiError('bad_request');

  const nowMs = deps.now();
  const page = await listTracks(deps.db, parsed.value, nowMs);
  if (!page.ok) return apiError(page.error);

  const lang = await ownerLang(deps);
  const body: ListTracksResponse = {
    tracks: page.value.rows.map((row) => toSummary(row, nowMs, lang)),
    nextCursor: page.value.nextCursor,
  };
  return json(body);
}

export async function handleGetTrack(req: ParsedRequest, deps: Deps): Promise<Response> {
  const id = validateId(req.params['id']);
  if (!id.ok) return apiError(id.error);

  const nowMs = deps.now();
  const row = await getTrack(deps.db, id.value, nowMs);
  if (row === null) return apiError('not_found');
  const lang = await ownerLang(deps);
  const detail = toDetail(row, nowMs, lang);

  // Re-brief into the current deck language. Only a brief that was really stored is
  // translated: a degraded brief is built in `lang` and so never differs. `translateBrief`
  // returns its input unchanged on any failure, so a failed translation writes nothing.
  const stored = detail.brief;
  if (row.brief_json === null || stored === null || stored.ownerLang === lang) return json(detail);
  const translated = await translateBrief(deps, stored, lang);
  if (translated.ownerLang === stored.ownerLang) return json(detail);

  // The old brief_json in the WHERE clause keeps a concurrent write (finalize) from being
  // overwritten. If it lost the race, the translation is still returned for this response.
  await deps.db
    .prepare('UPDATE calls SET brief_json = ? WHERE id = ? AND brief_json = ?')
    .bind(JSON.stringify(translated), id.value, row.brief_json)
    .run();
  return json({ ...detail, brief: translated });
}

export async function handlePatchTrack(req: ParsedRequest, deps: Deps): Promise<Response> {
  // The id first, so a bad body on an unknown id is a 404 (US-23.4).
  const id = validateId(req.params['id']);
  if (!id.ok) return apiError(id.error);
  const existing = await getTrack(deps.db, id.value);
  if (existing === null) return apiError('not_found');

  // `read` is the only field the owner may change here (US-23.3). Anything else is rejected
  // whole, so nothing is written.
  const body = req.body;
  if (!isPlainObject(body)) return apiError('bad_request');
  const keys = Object.keys(body);
  const read = body['read'];
  if (keys.length !== 1 || typeof read !== 'boolean') return apiError('bad_request');

  // One fixed statement. The calls write module has no read-flag writer, and this task is
  // limited to this file.
  const result = await deps.db
    .prepare('UPDATE calls SET "read" = ? WHERE id = ?')
    .bind(read ? 1 : 0, id.value)
    .run();
  if (result.meta.changes === 0) return apiError('not_found');

  const nowMs = deps.now();
  const row = await getTrack(deps.db, id.value, nowMs);
  if (row === null) return apiError('not_found');
  return json(toSummary(row, nowMs, await ownerLang(deps)));
}

export async function handleDeleteTrack(req: ParsedRequest, deps: Deps): Promise<Response> {
  const id = validateId(req.params['id']);
  if (!id.ok) return apiError(id.error);

  // The row holds the token hash and the device hash. Removing it ends a live call (the
  // caller's next request is `unauthorized`) and drops the device flag with the last SCAM row.
  const removed = await deleteCall(deps.db, id.value);
  if (!removed) return apiError('not_found');
  return new Response(null, { status: 204 });
}

export async function handleDeleteAllTracks(req: ParsedRequest, deps: Deps): Promise<Response> {
  // Validate before anything is deleted.
  const confirmed = validateDeleteAll(req.body);
  if (!confirmed.ok) return apiError(confirmed.error);

  // Calls first: `calls.caller_id` points at `callers`. The owner and settings rows stay.
  const results = await deps.db.batch([
    deps.db.prepare('DELETE FROM calls'),
    deps.db.prepare('DELETE FROM callers'),
    deps.db.prepare('DELETE FROM greeting_clip'),
    deps.db.prepare('DELETE FROM usage_daily'),
    deps.db.prepare('DELETE FROM rate_limit'),
  ]);
  const changes = (i: number): number => results[i]?.meta.changes ?? 0;

  // Every session except the presented one, so the owner stays signed in.
  const sessions = await deleteOtherSessions(deps.db, req.request.headers.get('Cookie'));

  const body: DeleteAllResponse = {
    deleted: {
      tracks: changes(0),
      callers: changes(1),
      clip: changes(2) > 0 ? 1 : 0,
      sessions,
    },
  };
  return json(body);
}
