// @project worker
// W111 (US-22, US-23, US-24, worker-api design 4.2). Red until W113 adds
// `src/worker/routes/owner-tracks.ts`.
//
// Pins the shape of `routes/owner-tracks.ts` (W113). Handlers are called with a `ParsedRequest`
// and fake `Deps` (task deviation 7), so the router, the session gate and the JSON body parse
// are not exercised here. For the JSON routes `ParsedRequest.body` already holds the parsed
// value, `ParsedRequest.params.id` holds the path id, and the query string is read from
// `ParsedRequest.url.searchParams`.
//
//   export function handleListTracks(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleGetTrack(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handlePatchTrack(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleDeleteTrack(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleDeleteAllTracks(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Contract the tests rely on. Every row is mapped with `toSummary` or `toDetail` (W67), with
// `serverNowMs = deps.now()` and `ownerLang` from the stored settings.
//
//   List  `GET /api/owner/tracks?kind=&read=&status=&held=&cursor=&limit=`
//     - 200 `ListTracksResponse` `{ tracks, nextCursor }`, newest first, through `listTracks`.
//     - `kind` is one of REAL, SALES, SCAM, UNCLASSIFIED. `read` is `true` or `false`.
//       `status` is one of live, classifying, done. `held` is `1` (include held tracks) or
//       `0`. `limit` is a plain integer from 1 to 100 and defaults to 30. Any other value of
//       any of these, and a cursor that fails `decodeCursor`, gives 400 `bad_request`.
//       Unknown parameter names are ignored (US-02.5).
//     - Held tracks (`notify_after` still in the future) are left out unless `held=1`.
//   Detail  `GET /api/owner/tracks/:id`
//     - 200 `TrackDetail`, with `lines` in time order. A held track can be opened by id.
//     - An id that is malformed or unknown gives 404 `not_found`, never 400 (US-23.4).
//   Patch  `PATCH /api/owner/tracks/:id`, body `{ read: boolean }`
//     - 200 `TrackSummary` with the new `read`. The id is checked first (404). A body with
//       any other field, a missing `read`, a non-boolean `read` or a non-object body gives
//       400 and changes nothing (US-23.3).
//   Delete  `DELETE /api/owner/tracks/:id`
//     - 204. The row is removed from D1, so the device flag (a live query for a SCAM row
//       with the same device hash) goes with it. A live call is ended by the delete: its
//       token hash goes with the row, so the caller's next request gets `unauthorized`
//       (US-24.1). Caller rules stay (US-24.4). A second delete is 404.
//   Delete all  `DELETE /api/owner/tracks`, body `{ confirm: 'delete-all' }`
//     - Any other body gives 400 and deletes nothing.
//     - Removes every call row, every caller rule, the greeting clip, every session except
//       the presented one (the `Cookie` header), and every `usage_daily` and `rate_limit`
//       row. Keeps `owner` and `settings`.
//     - 200 `DeleteAllResponse` `{ deleted: { tracks, callers, clip, sessions } }`.
//       `sessions` counts the sessions that were removed, not the one kept. `clip` is 1 or 0.
//
// All data is invented. The hashes are not real, and the numbers are in the +992 90 000 0000
// style. The salts are not real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildBrief } from '../../src/core';
import type { Brief, CallFacts, Classification } from '../../src/core';
import type {
  ApiError,
  DeleteAllResponse,
  ListTracksResponse,
  TrackDetail,
  TrackSummary,
} from '../../src/shared/api';
import { sha256 } from '../../src/worker/crypto';
import { addNeurons } from '../../src/worker/db/usage';
import { createCaller, getCaller, listCallers } from '../../src/worker/db/callers';
import { deviceFlaggedScam, insertCall, lockAndLoad } from '../../src/worker/db/calls';
import { getClip, putClip } from '../../src/worker/db/clip';
import { encodeCursor } from '../../src/worker/db/cursor';
import { insertOwnerIfNone, loadOwner } from '../../src/worker/db/owner';
import type { CtxSnapshot, CallMeta, StoredLine } from '../../src/worker/db/rows';
import { insertDefaults, loadSettings } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { hit, ipKey } from '../../src/worker/rate-limit';
import {
  handleDeleteAllTracks,
  handleDeleteTrack,
  handleGetTrack,
  handleListTracks,
  handlePatchTrack,
} from '../../src/worker/routes/owner-tracks';
import type { ParsedRequest } from '../../src/worker/router';
import { createSession, verifySession } from '../../src/worker/session';
import { TEST_NUMBER, TEST_NUMBER_CONFIG, stateAt } from '../core/helpers/machine-fixtures';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('owner-tracks.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const NOW = T0 + 1_000_000;
const HOUR = 3_600_000;

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};

function makeDeps(): Deps {
  const clock = createFakeClock(NOW);
  return {
    db,
    // The tracks routes must not use the model or the assets.
    ai: createFakeAi(),
    assets: {
      fetch: () => {
        throw new Error('owner-tracks.test: the tracks routes must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: (n) => new Uint8Array(n).map((_, i) => (i * 29 + 7) % 256),
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
  };
}

interface ReqOptions {
  readonly query?: string;
  readonly id?: string;
  readonly body?: unknown;
  readonly cookie?: string;
}

function parsed(method: string, path: string, opts: ReqOptions = {}): ParsedRequest {
  const headers: Record<string, string> = { 'CF-Connecting-IP': '203.0.113.7' };
  if (opts.cookie !== undefined) headers['Cookie'] = opts.cookie;
  const request = new Request(`${ORIGIN}${path}${opts.query ?? ''}`, { method, headers });
  const params: Record<string, string> = opts.id === undefined ? {} : { id: opts.id };
  return { request, url: new URL(request.url), params, body: opts.body ?? null };
}

const list = (query = '') => parsed('GET', '/api/owner/tracks', { query });
const detail = (id: string) => parsed('GET', `/api/owner/tracks/${id}`, { id });
const patch = (id: string, body: unknown) => parsed('PATCH', `/api/owner/tracks/${id}`, { id, body });
const del = (id: string) => parsed('DELETE', `/api/owner/tracks/${id}`, { id });
const delAll = (body: unknown, cookie?: string) =>
  parsed('DELETE', '/api/owner/tracks', cookie === undefined ? { body } : { body, cookie });

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const FACTS: CallFacts = {
  confirmedNumber: TEST_NUMBER,
  numberRefused: false,
  callerLang: 'en',
  haunted: false,
  hauntMs: null,
  claimedRealWhileHaunted: false,
  quietHours: false,
  transcript: 'MACHINE: Who is calling?\nCALLER: Test Caller about the listing.',
  source: 'call',
};

const CLASSIFICATION: Classification = {
  kind: 'REAL',
  confidence: 0.9,
  reason: 'Asked about the listing and left a number.',
  summary: 'Saw the listing. Asked about the mileage.',
  callerName: 'Model Heard Name',
  callbackNumber: null,
  numberRefused: false,
  ticks: ['please_call'],
  claimsReal: false,
  callerLang: 'en',
};

const REAL_BRIEF: Brief = buildBrief({ ok: true, value: CLASSIFICATION }, FACTS, 'en');
const SCAM_BRIEF: Brief = buildBrief(
  { ok: true, value: { ...CLASSIFICATION, kind: 'SCAM', reason: 'Asked for an SMS code.' } },
  FACTS,
  'en',
);

const CTX: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: TEST_NUMBER_CONFIG,
};

const META: CallMeta = { haveName: true, haveReason: true, lastHauntMove: null };

const LINES: readonly StoredLine[] = [
  { r: 'm', say: { kind: 'template', key: 'greeting', lang: 'en' }, at: 1_000, p: 'screen' },
  { r: 'c', t: 'Hello, about the listing', at: 2_000, p: 'screen' },
  { r: 'm', say: { kind: 'generated', text: 'Which item is it?', lang: 'en' }, at: 3_000, p: 'screen' },
  { r: 'c', t: 'The blue one', at: 4_000, p: 'screen' },
];

// Invented byte values. They are not real hashes.
function bytes(fill: number, length = 32): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

const DEVICE_X = bytes(0xa1);
const DEVICE_Y = bytes(0xb2);

// Ids are 22 characters from [A-Za-z0-9_-]. Invented fixed ones, ordered by n.
function idOf(n: number): string {
  return `trk-${String(n).padStart(18, '0')}`;
}

// A unique 32-byte token hash per n (the column is UNIQUE).
function tokenOf(n: number): Uint8Array {
  const t = new Uint8Array(32).fill(0x55);
  t[0] = n & 0xff;
  t[1] = (n >> 8) & 0xff;
  return t;
}

interface Spec {
  readonly n: number;
  readonly at?: number;
  readonly device?: Uint8Array | null;
  readonly kind?: 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED';
  readonly read?: boolean;
  readonly status?: 'live' | 'classifying' | 'done';
  readonly notifyAfter?: number;
  readonly callerId?: string;
}

async function setColumns(id: string, sql: string, ...values: unknown[]): Promise<void> {
  await db
    .prepare(`UPDATE calls SET ${sql} WHERE id = ?`)
    .bind(...values, id)
    .run();
}

// Inserts through the real writer, then sets the columns that have no writer in this task.
// A `done` row gets a valid brief, so the mapper has nothing to degrade.
async function add(spec: Spec): Promise<string> {
  const id = idOf(spec.n);
  const status = spec.status ?? 'done';
  await insertCall(
    db,
    {
      id,
      tokenHash: tokenOf(spec.n),
      page: 'default',
      callerLang: 'en',
      stateJson: JSON.stringify(stateAt(status === 'live' ? 'asking' : 'ended')),
      ctxJson: JSON.stringify(CTX),
      metaJson: JSON.stringify(META),
      dialogueJson: JSON.stringify(LINES),
      deviceHash: spec.device ?? null,
    },
    spec.at ?? T0 + spec.n * 1_000,
  );
  await setColumns(id, 'status = ?', status);
  if (status === 'done') {
    const kind = spec.kind ?? 'REAL';
    const brief = kind === 'SCAM' ? SCAM_BRIEF : REAL_BRIEF;
    await setColumns(id, 'kind = ?, brief_json = ?', kind, JSON.stringify({ ...brief, kind }));
  } else if (spec.kind !== undefined) {
    await setColumns(id, 'kind = ?', spec.kind);
  }
  if (spec.read !== undefined) await setColumns(id, 'read = ?', spec.read ? 1 : 0);
  if (spec.notifyAfter !== undefined) await setColumns(id, 'notify_after = ?', spec.notifyAfter);
  if (spec.callerId !== undefined) await setColumns(id, 'caller_id = ?', spec.callerId);
  return id;
}

async function addMany(count: number, extra: Partial<Spec> = {}): Promise<string[]> {
  const out: string[] = [];
  for (let n = 1; n <= count; n += 1) out.push(await add({ n, ...extra }));
  return out;
}

async function rowCount(table: string): Promise<number> {
  // The table name is a constant in this file, never input.
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row?.n ?? 0;
}

async function readColumn(id: string): Promise<number | null> {
  const row = await db.prepare('SELECT read FROM calls WHERE id = ?').bind(id).first<{ read: number }>();
  return row === null ? null : row.read;
}

async function listed(query = ''): Promise<ListTracksResponse> {
  const res = await handleListTracks(list(query), makeDeps());
  expect(res.status).toBe(200);
  return res.json<ListTracksResponse>();
}

function idsOf(tracks: readonly TrackSummary[]): string[] {
  return tracks.map((t) => t.id);
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] ?? '';
}

async function errorCode(res: Response): Promise<string> {
  return (await res.json<ApiError>()).error.code;
}

beforeEach(async () => {
  // Calls first: `calls.caller_id` points at `callers`.
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM sessions').run();
  await db.prepare('DELETE FROM rate_limit').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await db.prepare('DELETE FROM greeting_clip').run();
  await db.prepare('DELETE FROM owner').run();
  await db.prepare('DELETE FROM settings').run();
  await insertDefaults(db, T0);
});

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

describe('GET /api/owner/tracks: the list', () => {
  it('returns 200 JSON with tracks and a null cursor for an empty tape', async () => {
    const res = await handleListTracks(list(), makeDeps());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect(await res.json<ListTracksResponse>()).toEqual({ tracks: [], nextCursor: null });
  });

  it('lists newest first and maps each row to a summary', async () => {
    const [a, b, c] = await addMany(3);
    const body = await listed();
    expect(idsOf(body.tracks)).toEqual([c, b, a]);
    const first = body.tracks[0];
    expect(first?.status).toBe('done');
    expect(first?.source).toBe('call');
    expect(first?.brief?.kind).toBe('REAL');
    expect(first?.read).toBe(false);
    expect(first?.held).toBe(false);
    expect(first?.live).toBeNull();
  });

  it('puts the owner-given caller name in `caller`, never the name the model heard', async () => {
    await createCaller(
      db,
      {
        id: 'caller-aziz-0000000000',
        name: 'Aziz',
        deviceHash: null,
        phoneHash: null,
        rule: 'answer',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
      },
      T0,
    );
    await add({ n: 1, callerId: 'caller-aziz-0000000000' });
    await add({ n: 2 });
    const body = await listed();
    const named = body.tracks.find((t) => t.id === idOf(1));
    const unnamed = body.tracks.find((t) => t.id === idOf(2));
    expect(named?.caller).toEqual({ id: 'caller-aziz-0000000000', name: 'Aziz' });
    expect(unnamed?.caller).toBeNull();
    expect(named?.brief?.callerName).toBe('Model Heard Name');
  });

  it('carries the repeat count and the ghost ids of the same device', async () => {
    const first = await add({ n: 1, device: DEVICE_X });
    const second = await add({ n: 2, device: DEVICE_X });
    await add({ n: 3, device: DEVICE_Y });
    const body = await listed();
    const newest = body.tracks.find((t) => t.id === second);
    expect(newest?.repeatCount).toBe(2);
    expect(newest?.ghostIds).toEqual([first]);
    const other = body.tracks.find((t) => t.id === idOf(3));
    expect(other?.repeatCount).toBe(1);
    expect(other?.ghostIds).toEqual([]);
  });

  it('never returns a hash, a token or an internal column', async () => {
    await add({ n: 1, device: DEVICE_X });
    const res = await handleListTracks(list(), makeDeps());
    const text = await res.text();
    for (const word of [
      'device_hash',
      'token_hash',
      'phone_hash',
      'deviceHash',
      'tokenHash',
      'phoneHash',
      'state_json',
      'dialogue_json',
    ]) {
      expect(text, word).not.toContain(word);
    }
  });
});

describe('GET /api/owner/tracks: filters', () => {
  it('filters by kind', async () => {
    const real = await add({ n: 1, kind: 'REAL' });
    const scam = await add({ n: 2, kind: 'SCAM' });
    await add({ n: 3, kind: 'SALES' });
    expect(idsOf((await listed('?kind=SCAM')).tracks)).toEqual([scam]);
    expect(idsOf((await listed('?kind=REAL')).tracks)).toEqual([real]);
  });

  it('filters by read, true and false', async () => {
    const seen = await add({ n: 1, read: true });
    const unseen = await add({ n: 2, read: false });
    expect(idsOf((await listed('?read=true')).tracks)).toEqual([seen]);
    expect(idsOf((await listed('?read=false')).tracks)).toEqual([unseen]);
  });

  it('filters by status', async () => {
    await add({ n: 1, status: 'done' });
    const live = await add({ n: 2, status: 'live' });
    const classifying = await add({ n: 3, status: 'classifying' });
    expect(idsOf((await listed('?status=live')).tracks)).toEqual([live]);
    expect(idsOf((await listed('?status=classifying')).tracks)).toEqual([classifying]);
  });

  it('combines filters with AND', async () => {
    await add({ n: 1, kind: 'SCAM', read: true });
    const both = await add({ n: 2, kind: 'SCAM', read: false });
    await add({ n: 3, kind: 'REAL', read: false });
    expect(idsOf((await listed('?kind=SCAM&read=false')).tracks)).toEqual([both]);
  });

  it('ignores a parameter name it does not know', async () => {
    const id = await add({ n: 1 });
    expect(idsOf((await listed('?colour=red')).tracks)).toEqual([id]);
  });
});

describe('GET /api/owner/tracks: bad query values give 400 and read nothing', () => {
  const BAD: ReadonlyArray<[string, string]> = [
    ['an unknown kind', '?kind=MAYBE'],
    ['a lower-case kind', '?kind=scam'],
    ['an empty kind', '?kind='],
    ['an unknown read value', '?read=maybe'],
    ['read as a digit', '?read=1'],
    ['an unknown status', '?status=x'],
    ['an unknown held value', '?held=2'],
    ['held as a word', '?held=yes'],
    ['a limit over 100', '?limit=101'],
    ['a huge limit', '?limit=1000000'],
    ['a zero limit', '?limit=0'],
    ['a negative limit', '?limit=-1'],
    ['a fractional limit', '?limit=1.5'],
    ['a limit in words', '?limit=ten'],
    ['an empty limit', '?limit='],
    ['an exponent limit', '?limit=1e2'],
  ];

  for (const [label, query] of BAD) {
    it(`returns 400 for ${label}`, async () => {
      await add({ n: 1 });
      const res = await handleListTracks(list(query), makeDeps());
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('bad_request');
    });
  }

  it('returns 400 for a cursor that does not decode', async () => {
    await add({ n: 1 });
    for (const cursor of ['not*a*cursor', 'AAAA', 'bm90LWEtY3Vyc29y']) {
      const res = await handleListTracks(list(`?cursor=${encodeURIComponent(cursor)}`), makeDeps());
      expect(res.status, cursor).toBe(400);
    }
  });

  it('accepts a limit of 1 and a limit of 100', async () => {
    await addMany(3);
    expect((await listed('?limit=1')).tracks).toHaveLength(1);
    expect((await listed('?limit=100')).tracks).toHaveLength(3);
  });
});

describe('GET /api/owner/tracks: paging', () => {
  it('defaults to 30 rows', async () => {
    await addMany(32);
    const body = await listed();
    expect(body.tracks).toHaveLength(30);
    expect(body.nextCursor).not.toBeNull();
  });

  it('pages with the cursor, with no repeat and no gap', async () => {
    const all = await addMany(5);
    const newestFirst = [...all].reverse();

    const one = await listed('?limit=2');
    expect(idsOf(one.tracks)).toEqual(newestFirst.slice(0, 2));
    expect(one.nextCursor).not.toBeNull();

    const two = await listed(`?limit=2&cursor=${encodeURIComponent(one.nextCursor ?? '')}`);
    expect(idsOf(two.tracks)).toEqual(newestFirst.slice(2, 4));
    expect(two.nextCursor).not.toBeNull();

    const three = await listed(`?limit=2&cursor=${encodeURIComponent(two.nextCursor ?? '')}`);
    expect(idsOf(three.tracks)).toEqual(newestFirst.slice(4));
    expect(three.nextCursor).toBeNull();
  });

  it('keeps the filters on every page', async () => {
    await add({ n: 1, kind: 'SCAM' });
    await add({ n: 2, kind: 'REAL' });
    await add({ n: 3, kind: 'SCAM' });
    await add({ n: 4, kind: 'REAL' });
    await add({ n: 5, kind: 'SCAM' });
    const one = await listed('?kind=SCAM&limit=2');
    const two = await listed(`?kind=SCAM&limit=2&cursor=${encodeURIComponent(one.nextCursor ?? '')}`);
    expect(idsOf(one.tracks)).toEqual([idOf(5), idOf(3)]);
    expect(idsOf(two.tracks)).toEqual([idOf(1)]);
  });

  it('breaks a tie on the creation time by id, newest id first', async () => {
    await add({ n: 1, at: T0 });
    await add({ n: 2, at: T0 });
    await add({ n: 3, at: T0 });
    const one = await listed('?limit=2');
    expect(idsOf(one.tracks)).toEqual([idOf(3), idOf(2)]);
    const two = await listed(`?limit=2&cursor=${encodeURIComponent(one.nextCursor ?? '')}`);
    expect(idsOf(two.tracks)).toEqual([idOf(1)]);
  });

  it('accepts a well-formed cursor that points past the oldest row', async () => {
    await addMany(2);
    const body = await listed(`?cursor=${encodeURIComponent(encodeCursor(0, idOf(0)))}`);
    expect(body.tracks).toEqual([]);
    expect(body.nextCursor).toBeNull();
  });
});

describe('GET /api/owner/tracks: held tracks (a snoozed caller)', () => {
  it('leaves a held track out of the default list', async () => {
    const shown = await add({ n: 1 });
    await add({ n: 2, notifyAfter: NOW + HOUR });
    expect(idsOf((await listed()).tracks)).toEqual([shown]);
  });

  it('includes held tracks with held=1 and marks them held', async () => {
    const shown = await add({ n: 1 });
    const held = await add({ n: 2, notifyAfter: NOW + HOUR });
    const body = await listed('?held=1');
    expect(idsOf(body.tracks)).toEqual([held, shown]);
    expect(body.tracks.find((t) => t.id === held)?.held).toBe(true);
    expect(body.tracks.find((t) => t.id === shown)?.held).toBe(false);
  });

  it('accepts held=0 as the default', async () => {
    const shown = await add({ n: 1 });
    await add({ n: 2, notifyAfter: NOW + HOUR });
    expect(idsOf((await listed('?held=0')).tracks)).toEqual([shown]);
  });

  it('shows a track again once the snooze has ended', async () => {
    const ended = await add({ n: 1, notifyAfter: NOW - 1 });
    const exactly = await add({ n: 2, notifyAfter: NOW });
    expect(idsOf((await listed()).tracks)).toEqual([exactly, ended]);
  });
});

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

describe('GET /api/owner/tracks/:id: the detail', () => {
  it('returns the detail with the whole brief and the lines in time order', async () => {
    const id = await add({ n: 1 });
    const res = await handleGetTrack(detail(id), makeDeps());
    expect(res.status).toBe(200);
    const body = await res.json<TrackDetail>();
    expect(body.id).toBe(id);
    expect(body.status).toBe('done');
    expect(body.brief?.transcript).toBe(FACTS.transcript);
    expect(body.lines.map((l) => l.atMs)).toEqual([1_000, 2_000, 3_000, 4_000]);
    expect(body.lines.map((l) => l.role)).toEqual(['machine', 'caller', 'machine', 'caller']);
    expect(body.lines[1]).toEqual({ role: 'caller', text: 'Hello, about the listing', atMs: 2_000 });
    expect(body.lines[2]).toEqual({
      role: 'machine',
      say: { kind: 'generated', text: 'Which item is it?', lang: 'en' },
      atMs: 3_000,
    });
  });

  it('returns no audio, hash or token', async () => {
    const id = await add({ n: 1, device: DEVICE_X });
    const text = await (await handleGetTrack(detail(id), makeDeps())).text();
    for (const word of ['device_hash', 'token_hash', 'phone_hash', 'deviceHash', 'tokenHash', 'audio']) {
      expect(text, word).not.toContain(word);
    }
  });

  it('opens a held track by id', async () => {
    const id = await add({ n: 1, notifyAfter: NOW + HOUR });
    const res = await handleGetTrack(detail(id), makeDeps());
    expect(res.status).toBe(200);
    expect((await res.json<TrackDetail>()).held).toBe(true);
  });

  it('returns a live track with no brief and its live info', async () => {
    const id = await add({ n: 1, status: 'live' });
    const body = await (await handleGetTrack(detail(id), makeDeps())).json<TrackDetail>();
    expect(body.status).toBe('live');
    expect(body.brief).toBeNull();
    expect(body.live?.phase).toBe('screening');
    expect(body.live?.serverNowMs).toBe(NOW);
  });

  it('returns 404, not 400, for an id that is unknown', async () => {
    await add({ n: 1 });
    const res = await handleGetTrack(detail(idOf(99)), makeDeps());
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('not_found');
  });

  it('returns 404, not 400, for an id that is malformed', async () => {
    await add({ n: 1 });
    const malformed = [
      '',
      'short',
      `${idOf(1)}x`,
      'a'.repeat(200),
      '../../etc/passwd',
      "x' OR '1'='1xxxxxxxxxxx",
      'ÄÄÄÄÄÄÄÄÄÄÄÄÄÄÄÄÄÄÄÄÄÄ',
      '                      ',
    ];
    for (const id of malformed) {
      const res = await handleGetTrack(detail(id), makeDeps());
      expect(res.status, JSON.stringify(id)).toBe(404);
      expect(await errorCode(res)).toBe('not_found');
    }
  });

  it('has the same 404 body for an unknown id and a malformed one', async () => {
    const unknown = await handleGetTrack(detail(idOf(99)), makeDeps());
    const malformed = await handleGetTrack(detail('short'), makeDeps());
    expect(await unknown.text()).toBe(await malformed.text());
  });

  it('returns 404 when the route has no id parameter at all', async () => {
    const res = await handleGetTrack(parsed('GET', '/api/owner/tracks/'), makeDeps());
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Patch
// ---------------------------------------------------------------------------

describe('PATCH /api/owner/tracks/:id: read and unread', () => {
  it('marks a track read and returns the summary', async () => {
    const id = await add({ n: 1 });
    expect(await readColumn(id)).toBe(0);
    const res = await handlePatchTrack(patch(id, { read: true }), makeDeps());
    expect(res.status).toBe(200);
    const body = await res.json<TrackSummary>();
    expect(body.id).toBe(id);
    expect(body.read).toBe(true);
    expect(await readColumn(id)).toBe(1);
  });

  it('marks a track unread again', async () => {
    const id = await add({ n: 1, read: true });
    const res = await handlePatchTrack(patch(id, { read: false }), makeDeps());
    expect(res.status).toBe(200);
    expect((await res.json<TrackSummary>()).read).toBe(false);
    expect(await readColumn(id)).toBe(0);
  });

  it('is idempotent', async () => {
    const id = await add({ n: 1 });
    await handlePatchTrack(patch(id, { read: true }), makeDeps());
    const again = await handlePatchTrack(patch(id, { read: true }), makeDeps());
    expect(again.status).toBe(200);
    expect(await readColumn(id)).toBe(1);
  });

  it('returns a summary, not a detail: no lines', async () => {
    const id = await add({ n: 1 });
    const body = (await (await handlePatchTrack(patch(id, { read: true }), makeDeps())).json()) as Record<
      string,
      unknown
    >;
    expect(body['lines']).toBeUndefined();
  });

  it('touches only the one track', async () => {
    const one = await add({ n: 1 });
    const two = await add({ n: 2 });
    await handlePatchTrack(patch(one, { read: true }), makeDeps());
    expect(await readColumn(two)).toBe(0);
  });

  const BAD_BODIES: ReadonlyArray<[string, unknown]> = [
    ['an empty object', {}],
    ['read as a string', { read: 'true' }],
    ['read as a number', { read: 1 }],
    ['read as null', { read: null }],
    ['an extra field next to read', { read: true, kind: 'SCAM' }],
    ['another field instead of read', { kind: 'SCAM' }],
    ['a field that is not allowed', { notes: 'x' }],
    ['an array', [{ read: true }]],
    ['null', null],
    ['a string', 'read'],
  ];

  for (const [label, body] of BAD_BODIES) {
    it(`returns 400 for ${label} and changes nothing`, async () => {
      const id = await add({ n: 1, kind: 'REAL' });
      const res = await handlePatchTrack(patch(id, body), makeDeps());
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('bad_request');
      expect(await readColumn(id)).toBe(0);
      const row = await db.prepare('SELECT kind FROM calls WHERE id = ?').bind(id).first<{ kind: string }>();
      expect(row?.kind).toBe('REAL');
    });
  }

  it('returns 404 for an unknown id and for a malformed id', async () => {
    await add({ n: 1 });
    for (const id of [idOf(99), 'short', '']) {
      const res = await handlePatchTrack(patch(id, { read: true }), makeDeps());
      expect(res.status, JSON.stringify(id)).toBe(404);
    }
  });

  it('checks the id before the body: a bad body on an unknown id is 404', async () => {
    const res = await handlePatchTrack(patch(idOf(99), { nope: true }), makeDeps());
    expect(res.status).toBe(404);
  });
});

// ---------------------------------------------------------------------------
// Delete one
// ---------------------------------------------------------------------------

describe('DELETE /api/owner/tracks/:id', () => {
  it('returns 204 with no body and removes the row from D1', async () => {
    const id = await add({ n: 1 });
    const other = await add({ n: 2 });
    const res = await handleDeleteTrack(del(id), makeDeps());
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(await db.prepare('SELECT 1 FROM calls WHERE id = ?').bind(id).first()).toBeNull();
    expect(await rowCount('calls')).toBe(1);
    expect(await readColumn(other)).toBe(0);
  });

  it('makes GET of the same id a 404 and drops it from the list', async () => {
    const id = await add({ n: 1 });
    await handleDeleteTrack(del(id), makeDeps());
    expect((await handleGetTrack(detail(id), makeDeps())).status).toBe(404);
    expect((await listed()).tracks).toEqual([]);
  });

  it('returns 404 for a second delete, an unknown id and a malformed id', async () => {
    const id = await add({ n: 1 });
    expect((await handleDeleteTrack(del(id), makeDeps())).status).toBe(204);
    expect((await handleDeleteTrack(del(id), makeDeps())).status).toBe(404);
    expect((await handleDeleteTrack(del(idOf(99)), makeDeps())).status).toBe(404);
    expect((await handleDeleteTrack(del('short'), makeDeps())).status).toBe(404);
  });

  it('removes the device flag with the last SCAM row of that device', async () => {
    const scam = await add({ n: 1, device: DEVICE_X, kind: 'SCAM' });
    const real = await add({ n: 2, device: DEVICE_X, kind: 'REAL' });
    expect(await deviceFlaggedScam(db, DEVICE_X)).toBe(true);

    await handleDeleteTrack(del(real), makeDeps());
    expect(await deviceFlaggedScam(db, DEVICE_X)).toBe(true);

    await handleDeleteTrack(del(scam), makeDeps());
    expect(await deviceFlaggedScam(db, DEVICE_X)).toBe(false);
  });

  it('keeps the flag while another SCAM row from the device exists', async () => {
    const first = await add({ n: 1, device: DEVICE_X, kind: 'SCAM' });
    await add({ n: 2, device: DEVICE_X, kind: 'SCAM' });
    await handleDeleteTrack(del(first), makeDeps());
    expect(await deviceFlaggedScam(db, DEVICE_X)).toBe(true);
  });

  it('does not touch the flag of another device', async () => {
    const x = await add({ n: 1, device: DEVICE_X, kind: 'SCAM' });
    await add({ n: 2, device: DEVICE_Y, kind: 'SCAM' });
    await handleDeleteTrack(del(x), makeDeps());
    expect(await deviceFlaggedScam(db, DEVICE_Y)).toBe(true);
  });

  it('ends a live call: the caller token stops working (US-24.1)', async () => {
    const id = await add({ n: 1, status: 'live' });
    const seq = (await db.prepare('SELECT version FROM calls WHERE id = ?').bind(id).first<{ version: number }>())
      ?.version;
    expect(seq).toBe(1);

    const res = await handleDeleteTrack(del(id), makeDeps());
    expect(res.status).toBe(204);

    const next = await lockAndLoad(db, tokenOf(1), 1, NOW, 30_000);
    expect(next.ok).toBe(false);
    if (!next.ok) expect(next.error).toBe('unauthorized');
    expect(await db.prepare('SELECT 1 FROM calls WHERE id = ?').bind(id).first()).toBeNull();
  });

  it('leaves the caller rules alone (US-24.4)', async () => {
    await createCaller(
      db,
      {
        id: 'caller-aziz-0000000000',
        name: 'Aziz',
        deviceHash: DEVICE_X,
        phoneHash: null,
        rule: 'never',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
      },
      T0,
    );
    const id = await add({ n: 1, callerId: 'caller-aziz-0000000000' });
    await handleDeleteTrack(del(id), makeDeps());
    const caller = await getCaller(db, 'caller-aziz-0000000000');
    expect(caller?.name).toBe('Aziz');
    expect(caller?.rule).toBe('never');
  });
});

// ---------------------------------------------------------------------------
// Delete all
// ---------------------------------------------------------------------------

async function seedEverything(): Promise<{ readonly mine: string; readonly others: readonly string[] }> {
  await add({ n: 1, device: DEVICE_X, kind: 'SCAM' });
  await add({ n: 2, device: DEVICE_X, kind: 'REAL' });
  await add({ n: 3, status: 'live' });
  for (const [i, name] of ['Aziz', 'Dilya'].entries()) {
    await createCaller(
      db,
      {
        id: `caller-${i}-000000000000`,
        name,
        deviceHash: null,
        phoneHash: null,
        rule: 'answer',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
      },
      T0,
    );
  }
  await putClip(db, { mime: 'audio/webm', bytes: bytes(0x07, 64) }, T0);
  await addNeurons(db, '2026-11-15', 120);
  await hit(db, 'owner_api', await ipKey('203.0.113.7', SECRETS.ipSalt), T0);

  await insertOwnerIfNone(
    db,
    {
      pinHash: bytes(0x11),
      pinSalt: bytes(0x22, 16),
      pinIter: 1_000,
      linkHash: await sha256('invented-deck-link-token'),
    },
    T0,
  );

  const mine = cookiePair(await createSession(db, NOW));
  const others = [cookiePair(await createSession(db, NOW)), cookiePair(await createSession(db, NOW))];
  return { mine, others };
}

describe('DELETE /api/owner/tracks: delete all', () => {
  it('removes calls, callers, the clip, other sessions, usage and rate limits', async () => {
    const { mine } = await seedEverything();
    expect(await rowCount('calls')).toBe(3);
    expect(await rowCount('callers')).toBe(2);
    expect(await getClip(db)).not.toBeNull();
    expect(await rowCount('sessions')).toBe(3);
    expect(await rowCount('usage_daily')).toBe(1);
    expect(await rowCount('rate_limit')).toBe(1);

    const res = await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());
    expect(res.status).toBe(200);

    expect(await rowCount('calls')).toBe(0);
    expect(await rowCount('callers')).toBe(0);
    expect(await getClip(db)).toBeNull();
    expect(await rowCount('usage_daily')).toBe(0);
    expect(await rowCount('rate_limit')).toBe(0);
    expect(await listCallers(db)).toEqual([]);
  });

  it('returns the counts of what was removed', async () => {
    const { mine } = await seedEverything();
    const res = await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());
    expect(await res.json<DeleteAllResponse>()).toEqual({
      deleted: { tracks: 3, callers: 2, clip: 1, sessions: 2 },
    });
  });

  it('reports a clip count of 0 when there was no clip', async () => {
    await add({ n: 1 });
    const mine = cookiePair(await createSession(db, NOW));
    const res = await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());
    expect((await res.json<DeleteAllResponse>()).deleted.clip).toBe(0);
  });

  it('keeps the presented session and removes the others', async () => {
    const { mine, others } = await seedEverything();
    await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());
    expect(await verifySession(db, mine, NOW)).toBe(true);
    for (const other of others) expect(await verifySession(db, other, NOW)).toBe(false);
    expect(await rowCount('sessions')).toBe(1);
  });

  it('keeps the owner and the settings', async () => {
    const { mine } = await seedEverything();
    const settingsBefore = await loadSettings(db);
    const ownerBefore = await loadOwner(db);
    expect(ownerBefore).not.toBeNull();

    await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());

    expect(await loadSettings(db)).toEqual(settingsBefore);
    const ownerAfter = await loadOwner(db);
    expect(ownerAfter).not.toBeNull();
    expect(Array.from(ownerAfter?.linkHash ?? new Uint8Array(0))).toEqual(
      Array.from(ownerBefore?.linkHash ?? new Uint8Array(1)),
    );
    expect(await rowCount('owner')).toBe(1);
    expect(await rowCount('settings')).toBe(1);
  });

  it('ends live calls: their tokens stop working', async () => {
    const { mine } = await seedEverything();
    await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());
    const next = await lockAndLoad(db, tokenOf(3), 1, NOW, 30_000);
    expect(next.ok).toBe(false);
    if (!next.ok) expect(next.error).toBe('unauthorized');
  });

  it('clears every device flag', async () => {
    const { mine } = await seedEverything();
    expect(await deviceFlaggedScam(db, DEVICE_X)).toBe(true);
    await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());
    expect(await deviceFlaggedScam(db, DEVICE_X)).toBe(false);
  });

  it('is safe to repeat: the second run deletes nothing and keeps its own session', async () => {
    const { mine } = await seedEverything();
    await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());
    const again = await handleDeleteAllTracks(delAll({ confirm: 'delete-all' }, mine), makeDeps());
    expect(again.status).toBe(200);
    expect(await again.json<DeleteAllResponse>()).toEqual({
      deleted: { tracks: 0, callers: 0, clip: 0, sessions: 0 },
    });
    expect(await verifySession(db, mine, NOW)).toBe(true);
  });

  const BAD_BODIES: ReadonlyArray<[string, unknown]> = [
    ['no body', null],
    ['an empty object', {}],
    ['a wrong confirm word', { confirm: 'yes' }],
    ['confirm in the wrong case', { confirm: 'DELETE-ALL' }],
    ['confirm as a boolean', { confirm: true }],
    ['confirm as null', { confirm: null }],
    ['a string body', 'delete-all'],
    ['an array', ['delete-all']],
  ];

  for (const [label, body] of BAD_BODIES) {
    it(`returns 400 for ${label} and deletes nothing`, async () => {
      const { mine } = await seedEverything();
      const res = await handleDeleteAllTracks(delAll(body, mine), makeDeps());
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('bad_request');

      expect(await rowCount('calls')).toBe(3);
      expect(await rowCount('callers')).toBe(2);
      expect(await getClip(db)).not.toBeNull();
      expect(await rowCount('sessions')).toBe(3);
      expect(await rowCount('usage_daily')).toBe(1);
      expect(await rowCount('rate_limit')).toBe(1);
    });
  }
});


// ---------------------------------------------------------------------------
// Detail: re-brief into the deck language
// ---------------------------------------------------------------------------

describe('GET /api/owner/tracks/:id: re-brief into the owner language', () => {
  const RU_REASON = 'Спросил про объявление и оставил номер.';
  const RU_SUMMARY = 'Увидел объявление. Спросил про пробег.';

  async function storedBrief(id: string): Promise<Brief> {
    const row = await db
      .prepare('SELECT brief_json FROM calls WHERE id = ?')
      .bind(id)
      .first<{ brief_json: string }>();
    return JSON.parse(row?.brief_json ?? 'null') as Brief;
  }

  it('translates once, stores the new brief, and makes no model call on the second get', async () => {
    const id = await add({ n: 1 });
    await db.prepare('UPDATE settings SET owner_lang = ?').bind('ru').run();
    expect((await storedBrief(id)).ownerLang).toBe('en');

    const ai = createFakeAi();
    ai.script.chat(JSON.stringify({ reason: RU_REASON, summary: RU_SUMMARY }));
    const deps: Deps = { ...makeDeps(), ai };

    const first = await handleGetTrack(detail(id), deps);
    expect(first.status).toBe(200);
    const firstBody = await first.json<TrackDetail>();
    expect(ai.calls.chat).toHaveLength(1);
    expect(firstBody.brief?.reason).toBe(RU_REASON);
    expect(firstBody.brief?.summary).toBe(RU_SUMMARY);
    expect(firstBody.brief?.ownerLang).toBe('ru');

    const stored = await storedBrief(id);
    expect(stored.ownerLang).toBe('ru');
    expect(stored.reason).toBe(RU_REASON);
    expect(stored.summary).toBe(RU_SUMMARY);
    // Only reason, summary and ownerLang may change.
    expect(stored).toEqual({
      ...REAL_BRIEF,
      reason: RU_REASON,
      summary: RU_SUMMARY,
      ownerLang: 'ru',
    });

    const second = await handleGetTrack(detail(id), deps);
    expect(second.status).toBe(200);
    const secondBody = await second.json<TrackDetail>();
    expect(ai.calls.chat).toHaveLength(1);
    expect(secondBody.brief?.reason).toBe(RU_REASON);
    expect(secondBody.brief?.summary).toBe(RU_SUMMARY);
    expect(secondBody.brief?.ownerLang).toBe('ru');
  });
});
