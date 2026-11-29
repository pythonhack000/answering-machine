// @project worker
// W112 (US-22.8, US-24.5, worker-api design 4.2 and 11.4). Red until W113 adds
// `src/worker/routes/owner-tracks.ts`.
//
// Properties of the owner tracks handlers, called with a `ParsedRequest` and fake `Deps`
// (task deviation 7), as in W111:
//
//   1. List. For arbitrary rows, filters and page size, the pages of `handleListTracks`
//      together hold exactly the tracks the filters allow, newest first with the id
//      tiebreak, and no track appears twice. A track the filters exclude never appears.
//      A held track (`notify_after` in the future) appears only with `held=1`.
//   2. No leak. No list page and no detail response contains a column name or value of
//      `device_hash`, `token_hash` or `phone_hash` (as a key, in hex or in base64), or an IP.
//   3. Delete. After `handleDeleteTrack`, GET of the id is 404, the id is in no column of
//      any table, the other tracks are untouched, and the id is gone from the list.
//
// Each case starts from an empty `calls` table and fresh default settings. All data is
// invented: the hashes are not real, and the IP is in the documentation range.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { buildBrief } from '../../src/core';
import type { Brief, CallFacts, Classification } from '../../src/core';
import type { ListTracksResponse, TrackSummary } from '../../src/shared/api';
import { insertCall } from '../../src/worker/db/calls';
import type { CallMeta, CtxSnapshot, StoredLine } from '../../src/worker/db/rows';
import { insertDefaults } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import {
  handleDeleteTrack,
  handleGetTrack,
  handleListTracks,
} from '../../src/worker/routes/owner-tracks';
import type { ParsedRequest } from '../../src/worker/router';
import { TEST_NUMBER, TEST_NUMBER_CONFIG, stateAt } from '../core/helpers/machine-fixtures';
import { RUNS } from '../core/helpers/fc-runs';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('owner-tracks.property: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const IP = '203.0.113.7';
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
    ai: createFakeAi(),
    assets: {
      fetch: () => {
        throw new Error('owner-tracks.property: the tracks routes must not use ASSETS');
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

function parsed(method: string, path: string, query = '', id?: string): ParsedRequest {
  const request = new Request(`${ORIGIN}${path}${query}`, {
    method,
    headers: { 'CF-Connecting-IP': IP },
  });
  const params: Record<string, string> = id === undefined ? {} : { id };
  return { request, url: new URL(request.url), params, body: null };
}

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

// A stored brief must not offer a call-back unless it is REAL with a confirmed number, and an
// UNCLASSIFIED brief has no confidence (rows.ts `isBrief`). Otherwise the mapper degrades the
// row to UNCLASSIFIED, so a SALES brief is the REAL one with the call-back switched off.
function briefOf(kind: Kind): Brief {
  switch (kind) {
    case 'REAL':
      return REAL_BRIEF;
    case 'SCAM':
      return SCAM_BRIEF;
    case 'SALES':
      return { ...REAL_BRIEF, kind, callbackAllowed: false, phoneTappable: false };
    case 'UNCLASSIFIED':
      return {
        ...REAL_BRIEF,
        kind,
        confidence: null,
        callbackAllowed: false,
        phoneTappable: false,
      } as unknown as Brief;
  }
}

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
];

// Invented byte values. They are not real hashes.
function bytes(fill: number, length = 32): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

const DEVICE_X = bytes(0xa1);
const DEVICE_Y = bytes(0xb2);

// Ids are 22 characters from [A-Za-z0-9_-]. Ordered by n.
const idOf = (n: number): string => `trk-${String(n).padStart(18, '0')}`;

// A unique 32-byte token hash per n (the column is UNIQUE).
function tokenOf(n: number): Uint8Array {
  const t = new Uint8Array(32).fill(0x55);
  t[0] = n & 0xff;
  t[1] = (n >> 8) & 0xff;
  return t;
}

const hexOf = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const b64Of = (b: Uint8Array): string => btoa(String.fromCharCode(...b));

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

type Kind = 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED';
type Status = 'live' | 'classifying' | 'done';

interface RowSpec {
  readonly at: number;
  readonly status: Status;
  readonly kind: Kind | null;
  readonly read: boolean;
  readonly held: boolean;
  readonly device: 'x' | 'y' | null;
}

// Few distinct creation times, so ties on `created_at` are common and the id tiebreak is
// exercised on almost every case.
const atArb = fc.constantFrom(T0, T0 + 1_000, T0 + 2_000, T0 + 3_000);

const rowArb: fc.Arbitrary<RowSpec> = fc.record({
  at: atArb,
  status: fc.constantFrom<Status>('live', 'classifying', 'done'),
  kind: fc.constantFrom<Kind | null>(null, 'REAL', 'SALES', 'SCAM', 'UNCLASSIFIED'),
  read: fc.boolean(),
  held: fc.boolean(),
  device: fc.constantFrom<'x' | 'y' | null>('x', 'y', null),
});

const rowsArb = fc.array(rowArb, { maxLength: 10 });

interface Filters {
  readonly kind: Kind | null;
  readonly read: boolean | null;
  readonly status: Status | null;
  readonly held: boolean;
  readonly limit: number | null;
}

const filtersArb: fc.Arbitrary<Filters> = fc.record({
  kind: fc.constantFrom<Kind | null>(null, null, 'REAL', 'SALES', 'SCAM', 'UNCLASSIFIED'),
  read: fc.constantFrom<boolean | null>(null, null, true, false),
  status: fc.constantFrom<Status | null>(null, null, 'live', 'classifying', 'done'),
  held: fc.boolean(),
  limit: fc.constantFrom<number | null>(null, 1, 2, 3, 5, 100),
});

function queryOf(f: Filters, cursor: string | null): string {
  const q = new URLSearchParams();
  if (f.kind !== null) q.set('kind', f.kind);
  if (f.read !== null) q.set('read', f.read ? 'true' : 'false');
  if (f.status !== null) q.set('status', f.status);
  if (f.held) q.set('held', '1');
  if (f.limit !== null) q.set('limit', String(f.limit));
  if (cursor !== null) q.set('cursor', cursor);
  const text = q.toString();
  return text === '' ? '' : `?${text}`;
}

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

async function reset(): Promise<void> {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM settings').run();
  await insertDefaults(db, T0);
}

async function setColumns(id: string, sql: string, ...values: unknown[]): Promise<void> {
  await db
    .prepare(`UPDATE calls SET ${sql} WHERE id = ?`)
    .bind(...values, id)
    .run();
}

// Inserts through the real writer, then sets the columns that have no writer in this task.
// A `done` row gets a valid brief, so the mapper has nothing to degrade.
async function seed(specs: readonly RowSpec[]): Promise<readonly string[]> {
  const ids: string[] = [];
  for (const [n, spec] of specs.entries()) {
    const id = idOf(n);
    const device = spec.device === 'x' ? DEVICE_X : spec.device === 'y' ? DEVICE_Y : null;
    await insertCall(
      db,
      {
        id,
        tokenHash: tokenOf(n),
        page: 'default',
        callerLang: 'en',
        stateJson: JSON.stringify(stateAt(spec.status === 'live' ? 'asking' : 'ended')),
        ctxJson: JSON.stringify(CTX),
        metaJson: JSON.stringify(META),
        dialogueJson: JSON.stringify(LINES),
        deviceHash: device,
      },
      spec.at,
    );
    await setColumns(id, 'status = ?, read = ?', spec.status, spec.read ? 1 : 0);
    if (spec.status === 'done') {
      const kind = spec.kind ?? 'REAL';
      await setColumns(id, 'kind = ?, brief_json = ?', kind, JSON.stringify(briefOf(kind)));
    } else if (spec.kind !== null) {
      await setColumns(id, 'kind = ?', spec.kind);
    }
    if (spec.held) await setColumns(id, 'notify_after = ?', NOW + HOUR);
    ids.push(id);
  }
  return ids;
}

// What the stored row says, after `seed`. A done row with no kind was stored as REAL.
function storedKind(spec: RowSpec): Kind | null {
  return spec.status === 'done' ? (spec.kind ?? 'REAL') : spec.kind;
}

function expectedIds(specs: readonly RowSpec[], f: Filters): string[] {
  return specs
    .map((spec, n) => ({ spec, id: idOf(n) }))
    .filter(({ spec }) => f.kind === null || storedKind(spec) === f.kind)
    .filter(({ spec }) => f.read === null || spec.read === f.read)
    .filter(({ spec }) => f.status === null || spec.status === f.status)
    .filter(({ spec }) => f.held || !spec.held)
    .sort((a, b) => (a.spec.at !== b.spec.at ? b.spec.at - a.spec.at : a.id < b.id ? 1 : -1))
    .map(({ id }) => id);
}

// Every text and integer column of every table, searched for a value. Table and column
// names come from the schema itself, never from input.
async function referencesTo(value: string): Promise<string[]> {
  const found: string[] = [];
  const tables = await db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'd1_%'",
    )
    .all<{ name: string }>();
  for (const { name: table } of tables.results) {
    const columns = await db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>();
    for (const { name: column } of columns.results) {
      const row = await db
        .prepare(`SELECT COUNT(*) AS n FROM "${table}" WHERE CAST("${column}" AS TEXT) = ?`)
        .bind(value)
        .first<{ n: number }>();
      if ((row?.n ?? 0) > 0) found.push(`${table}.${column}`);
    }
  }
  return found;
}

// Words that must not appear in any response: the column names, and the invented hash
// values as a client could see them (hex or base64), and the request IP.
function forbidden(ids: readonly string[]): string[] {
  const values = [DEVICE_X, DEVICE_Y, ...ids.map((_, n) => tokenOf(n))];
  return [
    'device_hash',
    'token_hash',
    'phone_hash',
    'deviceHash',
    'tokenHash',
    'phoneHash',
    'ip_hash',
    'key_hash',
    IP,
    ...values.map(hexOf),
    ...values.map(b64Of),
  ];
}

function expectNoLeak(text: string, ids: readonly string[]): void {
  for (const word of forbidden(ids)) expect(text.includes(word), word).toBe(false);
}

// ---------------------------------------------------------------------------
// Properties
// ---------------------------------------------------------------------------

describe('owner tracks list properties (US-22.8)', () => {
  it('the pages hold exactly the allowed tracks, in order, with no repeat', async () => {
    await fc.assert(
      fc.asyncProperty(rowsArb, filtersArb, async (specs, filters) => {
        await reset();
        const ids = await seed(specs);
        const expected = expectedIds(specs, filters);

        const seen: string[] = [];
        let cursor: string | null = null;
        // A page always holds at least one track, so more pages than rows is a loop.
        for (let page = 0; page <= ids.length + 1; page += 1) {
          const res = await handleListTracks(parsed('GET', '/api/owner/tracks', queryOf(filters, cursor)), makeDeps());
          expect(res.status).toBe(200);
          const text = await res.text();
          expectNoLeak(text, ids);
          const body = JSON.parse(text) as ListTracksResponse;
          if (filters.limit !== null) expect(body.tracks.length).toBeLessThanOrEqual(filters.limit);
          for (const track of body.tracks) seen.push(track.id);
          cursor = body.nextCursor;
          if (cursor === null) break;
          expect(body.tracks.length).toBeGreaterThan(0);
        }

        expect(cursor).toBeNull();
        expect(new Set(seen).size).toBe(seen.length);
        expect(seen).toEqual(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it('never lists a track the filters exclude, and marks held tracks held', async () => {
    await fc.assert(
      fc.asyncProperty(rowsArb, filtersArb, async (specs, filters) => {
        await reset();
        const ids = await seed(specs);
        const res = await handleListTracks(parsed('GET', '/api/owner/tracks', queryOf(filters, null)), makeDeps());
        const body = (await res.json()) as ListTracksResponse;
        const byId = new Map(ids.map((id, n) => [id, specs[n]] as const));

        for (const track of body.tracks as readonly TrackSummary[]) {
          const spec = byId.get(track.id);
          expect(spec, track.id).toBeDefined();
          if (spec === undefined) continue;
          if (filters.kind !== null) expect(track.brief?.kind ?? storedKind(spec)).toBe(filters.kind);
          if (filters.read !== null) expect(track.read).toBe(filters.read);
          if (filters.status !== null) expect(track.status).toBe(filters.status);
          expect(track.held).toBe(spec.held);
          if (!filters.held) expect(track.held).toBe(false);
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('owner tracks detail leaks nothing (US-22.8)', () => {
  it('no detail response holds a hash, a token or an IP', async () => {
    await fc.assert(
      fc.asyncProperty(rowsArb, async (specs) => {
        await reset();
        const ids = await seed(specs);
        for (const id of ids) {
          const res = await handleGetTrack(parsed('GET', `/api/owner/tracks/${id}`, '', id), makeDeps());
          expect(res.status).toBe(200);
          expectNoLeak(await res.text(), ids);
        }
      }),
      { numRuns: RUNS },
    );
    // Each run resets D1, seeds up to 10 rows and reads each back, so the default 5 s is too short.
    // The budget scales with RUNS so FC_RUNS=1000 in `npm run check` also fits.
  }, Math.max(30_000, RUNS * 100));
});

describe('owner tracks delete properties (US-24.5)', () => {
  it('after delete, GET is 404 and no row anywhere references the id', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(rowArb, { minLength: 1, maxLength: 8 }),
        fc.nat(),
        async (specs, pick) => {
          await reset();
          const ids = await seed(specs);
          const target = ids[pick % ids.length];
          if (target === undefined) throw new Error('owner-tracks.property: no target id');
          const others = ids.filter((id) => id !== target);
          expect(await referencesTo(target)).not.toEqual([]);

          const del = await handleDeleteTrack(parsed('DELETE', `/api/owner/tracks/${target}`, '', target), makeDeps());
          expect(del.status).toBe(204);

          const get = await handleGetTrack(parsed('GET', `/api/owner/tracks/${target}`, '', target), makeDeps());
          expect(get.status).toBe(404);
          expect(await referencesTo(target)).toEqual([]);

          // The other tracks are untouched and still open.
          for (const id of others) {
            const res = await handleGetTrack(parsed('GET', `/api/owner/tracks/${id}`, '', id), makeDeps());
            expect(res.status, id).toBe(200);
          }
          const listRes = await handleListTracks(parsed('GET', '/api/owner/tracks', '?held=1&limit=100'), makeDeps());
          const listed = ((await listRes.json()) as ListTracksResponse).tracks.map((t) => t.id).sort();
          expect(listed).toEqual([...others].sort());
        },
      ),
      { numRuns: RUNS },
    );
    // Each case scans every column of every table, so the default 5 s is too short.
  }, 120_000);
});
