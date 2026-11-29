// @project worker
// W114 (US-25, worker-api design 4.2, 5.1). Red until W115 adds
// `src/worker/routes/owner-callers.ts`.
//
// Pins the shape of `routes/owner-callers.ts` (W115). Handlers are called with a `ParsedRequest`
// and fake `Deps` (task deviation 7), so the router, the session gate and the JSON body parse
// are not exercised here. For the JSON routes `ParsedRequest.body` already holds the parsed
// value and `ParsedRequest.params.id` holds the path id.
//
//   export function handlePutTrackCaller(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleListCallers(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handlePutCaller(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleDeleteCaller(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Contract the tests rely on.
//
//   Name a caller  `PUT /api/owner/tracks/:id/caller`, body `PutTrackCallerRequest`
//     - The track id is checked first: a malformed or unknown id gives 404 `not_found`, even
//       when the body is bad. Then the body goes through `validatePutTrackCaller`: any failure
//       is 400 `bad_request` and nothing is written. Unknown fields are ignored (US-02.5).
//     - Success is 200 with a `CallerRecord`. The caller row takes the track's `device_hash`
//       and `phone_hash` as they are stored on the call row (the route computes no hash), and
//       the track's `caller_id` is set to the new caller id. `matchesDevice` and `matchesNumber`
//       say which hashes the row holds. A track with neither hash gives a caller with neither.
//     - The caller id is 16 random bytes from `deps.random`, base64url (22 characters).
//     - `name` is 1 to 60 characters with control characters stripped (US-25.2). `rule` defaults
//       to `answer`. `personalGreeting` is at most 200 characters, control characters stripped.
//     - `snoozeFor` sets `snoozeUntilMs`: `1h` is `deps.now() + 3 600 000`, `tonight` is
//       `nextLocalMidnight(now, settings.quietHours.tz)`, and `until_cleared` is null. The tests
//       send `rule: 'not_now'` with every `snoozeFor`.
//     - A track that already has a `caller_id` updates that caller. It does not create a second
//       one.
//   List  `GET /api/owner/callers`: 200 `{ callers }`, oldest first, through `listCallers`.
//   Update  `PUT /api/owner/callers/:id`, body `PutCallerRequest`: only the fields present
//     change (`validatePutCaller`). 200 with the updated `CallerRecord`. A malformed or unknown
//     id is 404, checked before the body. A bad body is 400 and changes nothing.
//   Delete  `DELETE /api/owner/callers/:id`: 204 with no body. The foreign key sets `caller_id`
//     to NULL on the tracks that pointed at it. A second delete, an unknown id and a malformed
//     id are 404.
//
// No response carries a hash, a hash column name or the raw device id (US-25.6). The call start
// route applies a rule by device hash only. A rule that has only a number hash never changes a
// new call, because the number is unknown at call start (US-25.7).
//
// All data is invented. The hashes are not real, and the numbers are in the +992 90 000 0000
// style. The salts are not real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiError, CallerRecord, ListCallersResponse, StartResponse } from '../../src/shared/api';
import { hmac } from '../../src/worker/crypto';
import { createCaller, findByDevice, findByPhone, getCaller, listCallers } from '../../src/worker/db/callers';
import { insertCall } from '../../src/worker/db/calls';
import type { CtxSnapshot, CallMeta, CallerRow } from '../../src/worker/db/rows';
import { insertDefaults, loadSettings, saveSettings } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import {
  handleDeleteCaller,
  handleListCallers,
  handlePutCaller,
  handlePutTrackCaller,
} from '../../src/worker/routes/owner-callers';
import { handleCallStart } from '../../src/worker/routes/call-start';
import type { ParsedRequest } from '../../src/worker/router';
import { nextLocalMidnight } from '../../src/worker/rules';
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
  throw new Error('owner-callers.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
// 2026-11-15 12:00 UTC is 17:00 in Asia/Dushanbe (UTC+5, no DST).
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

const DEVICE_ID = 'device-id-aaaaaaaaaaaa-0001';
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

// A counter-based `random`, so two callers made in one test get different ids.
function makeRandom(): (n: number) => Uint8Array {
  let calls = 0;
  return (n) => {
    calls += 1;
    return new Uint8Array(n).map((_, i) => (calls * 37 + i * 11 + 1) % 256);
  };
}

// One generator for the whole file. `makeDeps` runs once per request, so a generator made inside
// it would restart its counter and hand every request the same id.
const random = makeRandom();

function makeDeps(): Deps {
  const clock = createFakeClock(NOW);
  return {
    db,
    // The callers routes must not use the model or the assets.
    ai: createFakeAi(),
    assets: {
      fetch: () => {
        throw new Error('owner-callers.test: the callers routes must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random,
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
  };
}

function parsed(method: string, path: string, opts: { id?: string; body?: unknown } = {}): ParsedRequest {
  const request = new Request(`${ORIGIN}${path}`, {
    method,
    headers: { 'CF-Connecting-IP': '203.0.113.7' },
  });
  const params: Record<string, string> = opts.id === undefined ? {} : { id: opts.id };
  return { request, url: new URL(request.url), params, body: opts.body ?? null };
}

const putTrackCaller = (trackId: string, body: unknown) =>
  parsed('PUT', `/api/owner/tracks/${trackId}/caller`, { id: trackId, body });
const listReq = () => parsed('GET', '/api/owner/callers');
const putCaller = (id: string, body: unknown) => parsed('PUT', `/api/owner/callers/${id}`, { id, body });
const delCaller = (id: string) => parsed('DELETE', `/api/owner/callers/${id}`, { id });

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CTX: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: TEST_NUMBER_CONFIG,
};

const META: CallMeta = { haveName: true, haveReason: true, lastHauntMove: null };

function idOf(n: number): string {
  return `trk-${String(n).padStart(18, '0')}`;
}

function tokenOf(n: number): Uint8Array {
  const t = new Uint8Array(32).fill(0x55);
  t[0] = n & 0xff;
  return t;
}

async function deviceHash(deviceId: string): Promise<Uint8Array> {
  return hmac(SECRETS.deviceSalt, deviceId);
}

async function phoneHash(e164: string): Promise<Uint8Array> {
  return hmac(SECRETS.phoneSalt, e164);
}

function arr(bytes: Uint8Array): number[] {
  return Array.from(bytes);
}

function bytesOf(buffer: ArrayBuffer | null): number[] | null {
  return buffer === null ? null : Array.from(new Uint8Array(buffer));
}

interface TrackSpec {
  readonly n: number;
  readonly device?: Uint8Array | null;
  readonly phone?: Uint8Array | null;
  readonly callerId?: string;
}

// A finished track. The phone hash has no writer in this task, so it is set with one statement.
async function addTrack(spec: TrackSpec): Promise<string> {
  const id = idOf(spec.n);
  await insertCall(
    db,
    {
      id,
      tokenHash: tokenOf(spec.n),
      page: 'default',
      callerLang: 'en',
      stateJson: JSON.stringify(stateAt('ended')),
      ctxJson: JSON.stringify(CTX),
      metaJson: JSON.stringify(META),
      dialogueJson: '[]',
      deviceHash: spec.device ?? null,
    },
    T0 + spec.n * 1_000,
  );
  await db.prepare("UPDATE calls SET status = 'done', kind = 'REAL' WHERE id = ?").bind(id).run();
  if (spec.phone !== undefined && spec.phone !== null) {
    await db
      .prepare("UPDATE calls SET phone_e164 = ?, phone_status = 'confirmed', phone_hash = ? WHERE id = ?")
      .bind(TEST_NUMBER, spec.phone.slice().buffer, id)
      .run();
  }
  if (spec.callerId !== undefined) {
    await db.prepare('UPDATE calls SET caller_id = ? WHERE id = ?').bind(spec.callerId, id).run();
  }
  return id;
}

let nextId = 0;
function id22(prefix: string): string {
  nextId += 1;
  return `${prefix}${String(nextId).padStart(22 - prefix.length, '0')}`;
}

async function addCaller(
  overrides: Partial<Parameters<typeof createCaller>[1]> = {},
  at = T0,
): Promise<string> {
  const id = id22('caller');
  await createCaller(
    db,
    {
      id,
      name: 'Aziz',
      deviceHash: null,
      phoneHash: null,
      rule: 'answer',
      snoozeUntilMs: null,
      personalGreeting: null,
      hauntEnabled: null,
      ...overrides,
    },
    at,
  );
  return id;
}

async function callerIdOf(trackId: string): Promise<string | null> {
  const row = await db
    .prepare('SELECT caller_id FROM calls WHERE id = ?')
    .bind(trackId)
    .first<{ caller_id: string | null }>();
  if (row === null) throw new Error('owner-callers.test: track row is missing');
  return row.caller_id;
}

async function callerRowCount(): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM callers').first<{ n: number }>();
  return row?.n ?? 0;
}

async function errorCode(res: Response): Promise<string> {
  return (await res.json<ApiError>()).error.code;
}

async function named(trackId: string, body: unknown): Promise<CallerRecord> {
  const res = await handlePutTrackCaller(putTrackCaller(trackId, body), makeDeps());
  expect(res.status).toBe(200);
  return res.json<CallerRecord>();
}

const RECORD_KEYS = [
  'createdAt',
  'hauntEnabled',
  'id',
  'lastSeenAt',
  'matchesDevice',
  'matchesNumber',
  'name',
  'personalGreeting',
  'rule',
  'snoozeUntilMs',
];

const HASH_WORDS = ['device_hash', 'phone_hash', 'token_hash', 'deviceHash', 'phoneHash', 'tokenHash'];

beforeEach(async () => {
  // Calls first: `calls.caller_id` points at `callers`.
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, T0 - 10_000);
});

// ---------------------------------------------------------------------------
// PUT tracks/:id/caller
// ---------------------------------------------------------------------------

describe('PUT /api/owner/tracks/:id/caller: naming a caller', () => {
  it('creates a caller linked to the track hashes and sets caller_id', async () => {
    const device = await deviceHash(DEVICE_ID);
    const phone = await phoneHash(TEST_NUMBER);
    const trackId = await addTrack({ n: 1, device, phone });

    const record = await named(trackId, { name: 'Aziz' });

    expect(record.id).toMatch(ID_RE);
    expect(record.name).toBe('Aziz');
    expect(record.rule).toBe('answer');
    expect(record.snoozeUntilMs).toBeNull();
    expect(record.personalGreeting).toBeNull();
    expect(record.hauntEnabled).toBeNull();
    expect(record.createdAt).toBe(NOW);
    expect(record.lastSeenAt).toBeNull();
    expect(record.matchesDevice).toBe(true);
    expect(record.matchesNumber).toBe(true);

    expect(await callerIdOf(trackId)).toBe(record.id);
    expect(await callerRowCount()).toBe(1);

    const byDevice: CallerRow | null = await findByDevice(db, device);
    const byPhone: CallerRow | null = await findByPhone(db, phone);
    expect(byDevice?.id).toBe(record.id);
    expect(byPhone?.id).toBe(record.id);
    expect(bytesOf(byDevice?.device_hash ?? null)).toEqual(arr(device));
    expect(bytesOf(byDevice?.phone_hash ?? null)).toEqual(arr(phone));
  });

  it('links only the device hash when the track has no confirmed number', async () => {
    const device = await deviceHash(DEVICE_ID);
    const trackId = await addTrack({ n: 1, device });
    const record = await named(trackId, { name: 'Aziz' });
    expect(record.matchesDevice).toBe(true);
    expect(record.matchesNumber).toBe(false);
    expect((await findByDevice(db, device))?.id).toBe(record.id);
  });

  it('links only the number hash when the track has no device hash', async () => {
    const phone = await phoneHash(TEST_NUMBER);
    const trackId = await addTrack({ n: 1, phone });
    const record = await named(trackId, { name: 'Aziz' });
    expect(record.matchesDevice).toBe(false);
    expect(record.matchesNumber).toBe(true);
    expect((await findByPhone(db, phone))?.id).toBe(record.id);
  });

  it('creates a caller with no hash when the track has neither', async () => {
    const trackId = await addTrack({ n: 1 });
    const record = await named(trackId, { name: 'Aziz' });
    expect(record.matchesDevice).toBe(false);
    expect(record.matchesNumber).toBe(false);
    expect(await callerIdOf(trackId)).toBe(record.id);
  });

  it('returns the same record that GET callers returns', async () => {
    const trackId = await addTrack({ n: 1, device: await deviceHash(DEVICE_ID) });
    const record = await named(trackId, { name: 'Aziz', rule: 'haunt', hauntEnabled: true });
    expect(await getCaller(db, record.id)).toEqual(record);
  });

  it('keeps the raw device id and the number out of the caller row', async () => {
    const trackId = await addTrack({
      n: 1,
      device: await deviceHash(DEVICE_ID),
      phone: await phoneHash(TEST_NUMBER),
    });
    await named(trackId, { name: 'Aziz' });
    const row = await db.prepare('SELECT * FROM callers').first<Record<string, unknown>>();
    const text = JSON.stringify(row, (_k, v: unknown) => (v instanceof ArrayBuffer ? 'blob' : v));
    expect(text).not.toContain(DEVICE_ID);
    expect(text).not.toContain(TEST_NUMBER);
  });

  it('updates the linked caller when the track already has one', async () => {
    const device = await deviceHash(DEVICE_ID);
    const existing = await addCaller({ name: 'Old name', deviceHash: device });
    const trackId = await addTrack({ n: 1, device, callerId: existing });

    const record = await named(trackId, { name: 'Aziz', rule: 'ignore' });

    expect(record.id).toBe(existing);
    expect(record.name).toBe('Aziz');
    expect(record.rule).toBe('ignore');
    expect(await callerRowCount()).toBe(1);
    expect(await callerIdOf(trackId)).toBe(existing);
  });

  it('ignores a field it does not know', async () => {
    const trackId = await addTrack({ n: 1 });
    const record = await named(trackId, { name: 'Aziz', kind: 'SCAM', device_hash: 'x' });
    expect(record.name).toBe('Aziz');
  });

  it('returns 404, checked before the body, for an unknown or malformed track id', async () => {
    await addTrack({ n: 1 });
    for (const id of [idOf(99), 'short', '', '../../etc/passwd']) {
      const good = await handlePutTrackCaller(putTrackCaller(id, { name: 'Aziz' }), makeDeps());
      expect(good.status, JSON.stringify(id)).toBe(404);
      expect(await errorCode(good)).toBe('not_found');
      const bad = await handlePutTrackCaller(putTrackCaller(id, { nope: 1 }), makeDeps());
      expect(bad.status, JSON.stringify(id)).toBe(404);
    }
    expect(await callerRowCount()).toBe(0);
  });
});

describe('PUT /api/owner/tracks/:id/caller: the name', () => {
  it('accepts a name of 1 character and a name of 60 characters', async () => {
    const one = await addTrack({ n: 1 });
    const two = await addTrack({ n: 2 });
    expect((await named(one, { name: 'A' })).name).toBe('A');
    expect((await named(two, { name: 'B'.repeat(60) })).name).toBe('B'.repeat(60));
  });

  it('strips control characters and surrounding spaces', async () => {
    const trackId = await addTrack({ n: 1 });
    const record = await named(trackId, { name: '  Az\u0000i\u0007z\u001b  ' });
    expect(record.name).toBe('Aziz');
    expect((await getCaller(db, record.id))?.name).toBe('Aziz');
  });

  const BAD_NAMES: ReadonlyArray<[string, unknown]> = [
    ['a missing name', undefined],
    ['an empty name', ''],
    ['a name of spaces', '    '],
    ['a name of only control characters', '\u0000\u0007\u001b'],
    ['a name of 61 characters', 'B'.repeat(61)],
    ['a name that is a number', 42],
    ['a name that is null', null],
    ['a name that is an array', ['Aziz']],
  ];

  for (const [label, name] of BAD_NAMES) {
    it(`returns 400 for ${label} and writes nothing`, async () => {
      const trackId = await addTrack({ n: 1 });
      const body = name === undefined ? {} : { name };
      const res = await handlePutTrackCaller(putTrackCaller(trackId, body), makeDeps());
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('bad_request');
      expect(await callerRowCount()).toBe(0);
      expect(await callerIdOf(trackId)).toBeNull();
    });
  }

  for (const [label, body] of [
    ['null', null],
    ['a string', 'Aziz'],
    ['an array', [{ name: 'Aziz' }]],
  ] as const) {
    it(`returns 400 for a body that is ${label}`, async () => {
      const trackId = await addTrack({ n: 1 });
      const res = await handlePutTrackCaller(putTrackCaller(trackId, body), makeDeps());
      expect(res.status).toBe(400);
      expect(await callerRowCount()).toBe(0);
    });
  }
});

describe('PUT /api/owner/tracks/:id/caller: rule, snooze and greeting', () => {
  it('stores each rule', async () => {
    const rules = ['answer', 'ignore', 'haunt', 'not_now', 'never'] as const;
    for (const [i, rule] of rules.entries()) {
      const trackId = await addTrack({ n: i + 1 });
      expect((await named(trackId, { name: 'Aziz', rule })).rule).toBe(rule);
    }
  });

  it('returns 400 for a rule that is not in the set', async () => {
    const trackId = await addTrack({ n: 1 });
    for (const rule of ['block', 'ANSWER', '', 7, null]) {
      const res = await handlePutTrackCaller(putTrackCaller(trackId, { name: 'Aziz', rule }), makeDeps());
      expect(res.status, JSON.stringify(rule)).toBe(400);
    }
    expect(await callerRowCount()).toBe(0);
  });

  it('snoozeFor 1h ends one hour after now', async () => {
    const trackId = await addTrack({ n: 1 });
    const record = await named(trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: '1h' });
    expect(record.rule).toBe('not_now');
    expect(record.snoozeUntilMs).toBe(NOW + HOUR);
    expect((await getCaller(db, record.id))?.snoozeUntilMs).toBe(NOW + HOUR);
  });

  it('snoozeFor tonight ends at the next midnight of the owner time zone', async () => {
    const current = await loadSettings(db);
    if (current === null) throw new Error('owner-callers.test: settings row is missing');
    await saveSettings(
      db,
      { ...current, quietHours: { ...current.quietHours, tz: 'Asia/Dushanbe' } },
      T0,
    );
    const trackId = await addTrack({ n: 1 });
    const record = await named(trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: 'tonight' });
    expect(record.snoozeUntilMs).toBe(nextLocalMidnight(NOW, 'Asia/Dushanbe'));
    // NOW is 12:16 UTC, which is 17:16 in Dushanbe. Midnight there is 19:00 UTC.
    expect(record.snoozeUntilMs).toBe(Date.UTC(2026, 10, 15, 19, 0, 0));
  });

  it('snoozeFor until_cleared keeps rule not_now with no end time', async () => {
    const trackId = await addTrack({ n: 1 });
    const record = await named(trackId, { name: 'Aziz', rule: 'not_now', snoozeFor: 'until_cleared' });
    expect(record.rule).toBe('not_now');
    expect(record.snoozeUntilMs).toBeNull();
  });

  it('returns 400 for a snoozeFor that is not in the set', async () => {
    const trackId = await addTrack({ n: 1 });
    for (const snoozeFor of ['2h', 'forever', '1H', '', 60, null]) {
      const res = await handlePutTrackCaller(
        putTrackCaller(trackId, { name: 'Aziz', rule: 'not_now', snoozeFor }),
        makeDeps(),
      );
      expect(res.status, JSON.stringify(snoozeFor)).toBe(400);
    }
    expect(await callerRowCount()).toBe(0);
  });

  it('stores a personal greeting of 200 characters as written', async () => {
    const trackId = await addTrack({ n: 1 });
    const text = `Mom, I'm in class. ${'x'.repeat(181)}`;
    expect(text).toHaveLength(200);
    const record = await named(trackId, { name: 'Mom', personalGreeting: text });
    expect(record.personalGreeting).toBe(text);
    expect((await getCaller(db, record.id))?.personalGreeting).toBe(text);
  });

  it('strips control characters from the personal greeting', async () => {
    const trackId = await addTrack({ n: 1 });
    const record = await named(trackId, {
      name: 'Mom',
      personalGreeting: "Mom, I'm in class.\u0000 I'll call after four.\u0007",
    });
    expect(record.personalGreeting).toBe("Mom, I'm in class. I'll call after four.");
  });

  it('returns 400 for a personal greeting of 201 characters or a wrong type', async () => {
    const trackId = await addTrack({ n: 1 });
    for (const personalGreeting of ['g'.repeat(201), 5, null, ['hi']]) {
      const res = await handlePutTrackCaller(
        putTrackCaller(trackId, { name: 'Mom', personalGreeting }),
        makeDeps(),
      );
      expect(res.status, JSON.stringify(personalGreeting)).toBe(400);
    }
    expect(await callerRowCount()).toBe(0);
  });

  it('stores hauntEnabled true and false, and rejects a non-boolean', async () => {
    const one = await addTrack({ n: 1 });
    const two = await addTrack({ n: 2 });
    expect((await named(one, { name: 'Aziz', hauntEnabled: true })).hauntEnabled).toBe(true);
    expect((await named(two, { name: 'Dilya', hauntEnabled: false })).hauntEnabled).toBe(false);
    const three = await addTrack({ n: 3 });
    const res = await handlePutTrackCaller(
      putTrackCaller(three, { name: 'Nina', hauntEnabled: 'yes' }),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// GET callers
// ---------------------------------------------------------------------------

describe('GET /api/owner/callers', () => {
  it('returns an empty list for a new install', async () => {
    const res = await handleListCallers(listReq(), makeDeps());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    expect(await res.json<ListCallersResponse>()).toEqual({ callers: [] });
  });

  it('lists the callers oldest first with the hash flags', async () => {
    const first = await addCaller({ name: 'Aziz', deviceHash: await deviceHash(DEVICE_ID) }, T0 + 1);
    const second = await addCaller({ name: 'Dilya', phoneHash: await phoneHash(TEST_NUMBER) }, T0 + 2);
    const third = await addCaller({ name: 'Nina' }, T0 + 3);

    const body = await (await handleListCallers(listReq(), makeDeps())).json<ListCallersResponse>();
    expect(body.callers.map((c) => c.id)).toEqual([first, second, third]);
    expect(body.callers.map((c) => [c.matchesDevice, c.matchesNumber])).toEqual([
      [true, false],
      [false, true],
      [false, false],
    ]);
    expect(body.callers).toEqual(await listCallers(db));
  });

  it('returns the exact public keys and no hash', async () => {
    await addCaller({
      deviceHash: await deviceHash(DEVICE_ID),
      phoneHash: await phoneHash(TEST_NUMBER),
    });
    const res = await handleListCallers(listReq(), makeDeps());
    const text = await res.clone().text();
    for (const word of HASH_WORDS) expect(text, word).not.toContain(word);
    expect(text).not.toContain(DEVICE_ID);
    const body = await res.json<ListCallersResponse>();
    expect(Object.keys(body.callers[0] ?? {}).sort()).toEqual(RECORD_KEYS);
  });
});

// ---------------------------------------------------------------------------
// PUT callers/:id
// ---------------------------------------------------------------------------

describe('PUT /api/owner/callers/:id', () => {
  it('changes only the fields that are present', async () => {
    const device = await deviceHash(DEVICE_ID);
    const id = await addCaller({
      name: 'Aziz',
      deviceHash: device,
      rule: 'haunt',
      personalGreeting: 'Hello Aziz.',
      hauntEnabled: true,
    });
    const res = await handlePutCaller(putCaller(id, { name: 'Aziz K.' }), makeDeps());
    expect(res.status).toBe(200);
    const record = await res.json<CallerRecord>();
    expect(record.id).toBe(id);
    expect(record.name).toBe('Aziz K.');
    expect(record.rule).toBe('haunt');
    expect(record.personalGreeting).toBe('Hello Aziz.');
    expect(record.hauntEnabled).toBe(true);
    expect(record.matchesDevice).toBe(true);
    expect(await getCaller(db, id)).toEqual(record);
  });

  it('changes the rule and the snooze', async () => {
    const id = await addCaller({ name: 'Aziz' });
    const record = await (
      await handlePutCaller(putCaller(id, { rule: 'not_now', snoozeFor: '1h' }), makeDeps())
    ).json<CallerRecord>();
    expect(record.rule).toBe('not_now');
    expect(record.snoozeUntilMs).toBe(NOW + HOUR);

    const cleared = await (
      await handlePutCaller(putCaller(id, { rule: 'not_now', snoozeFor: 'until_cleared' }), makeDeps())
    ).json<CallerRecord>();
    expect(cleared.snoozeUntilMs).toBeNull();

    const back = await (await handlePutCaller(putCaller(id, { rule: 'answer' }), makeDeps())).json<CallerRecord>();
    expect(back.rule).toBe('answer');
  });

  it('applies the same name and greeting bounds as naming a track', async () => {
    const id = await addCaller({ name: 'Aziz' });
    const text = 'g'.repeat(200);
    const ok = await handlePutCaller(putCaller(id, { name: '  Az\u0000iz ', personalGreeting: text }), makeDeps());
    expect(ok.status).toBe(200);
    const record = await ok.json<CallerRecord>();
    expect(record.name).toBe('Aziz');
    expect(record.personalGreeting).toBe(text);
  });

  it('accepts an empty body and changes nothing', async () => {
    const id = await addCaller({ name: 'Aziz', rule: 'haunt' });
    const before = await getCaller(db, id);
    const res = await handlePutCaller(putCaller(id, {}), makeDeps());
    expect(res.status).toBe(200);
    expect(await res.json<CallerRecord>()).toEqual(before);
  });

  const BAD_BODIES: ReadonlyArray<[string, unknown]> = [
    ['an empty name', { name: '' }],
    ['a name of 61 characters', { name: 'B'.repeat(61) }],
    ['a bad rule', { rule: 'block' }],
    ['a bad snoozeFor', { snoozeFor: '2h' }],
    ['a greeting of 201 characters', { personalGreeting: 'g'.repeat(201) }],
    ['a non-boolean hauntEnabled', { hauntEnabled: 1 }],
    ['one good and one bad field', { name: 'Nina', rule: 'block' }],
    ['null', null],
    ['an array', [{ name: 'Nina' }]],
  ];

  for (const [label, body] of BAD_BODIES) {
    it(`returns 400 for ${label} and changes nothing`, async () => {
      const id = await addCaller({ name: 'Aziz', rule: 'haunt' });
      const before = await getCaller(db, id);
      const res = await handlePutCaller(putCaller(id, body), makeDeps());
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('bad_request');
      expect(await getCaller(db, id)).toEqual(before);
    });
  }

  it('returns 404, checked before the body, for an unknown or malformed id', async () => {
    await addCaller({ name: 'Aziz' });
    for (const id of [id22('nothere'), 'short', '']) {
      const good = await handlePutCaller(putCaller(id, { name: 'Nina' }), makeDeps());
      expect(good.status, JSON.stringify(id)).toBe(404);
      expect(await errorCode(good)).toBe('not_found');
      const bad = await handlePutCaller(putCaller(id, { rule: 'block' }), makeDeps());
      expect(bad.status, JSON.stringify(id)).toBe(404);
    }
  });

  it('does not touch another caller', async () => {
    const one = await addCaller({ name: 'Aziz' }, T0 + 1);
    const two = await addCaller({ name: 'Dilya' }, T0 + 2);
    await handlePutCaller(putCaller(one, { name: 'Changed', rule: 'never' }), makeDeps());
    const other = await getCaller(db, two);
    expect(other?.name).toBe('Dilya');
    expect(other?.rule).toBe('answer');
  });

  it('returns no hash in the response', async () => {
    const id = await addCaller({
      deviceHash: await deviceHash(DEVICE_ID),
      phoneHash: await phoneHash(TEST_NUMBER),
    });
    const res = await handlePutCaller(putCaller(id, { name: 'Aziz K.' }), makeDeps());
    const text = await res.clone().text();
    for (const word of HASH_WORDS) expect(text, word).not.toContain(word);
    expect(Object.keys(await res.json<CallerRecord>()).sort()).toEqual(RECORD_KEYS);
  });
});

// ---------------------------------------------------------------------------
// DELETE callers/:id
// ---------------------------------------------------------------------------

describe('DELETE /api/owner/callers/:id', () => {
  it('returns 204 with no body and removes the caller', async () => {
    const id = await addCaller({ name: 'Aziz' });
    const other = await addCaller({ name: 'Dilya' });
    const res = await handleDeleteCaller(delCaller(id), makeDeps());
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(await getCaller(db, id)).toBeNull();
    expect(await getCaller(db, other)).not.toBeNull();
  });

  it('clears caller_id on the tracks that pointed at the caller and keeps the tracks', async () => {
    const id = await addCaller({ name: 'Aziz', deviceHash: await deviceHash(DEVICE_ID) });
    const other = await addCaller({ name: 'Dilya' });
    const one = await addTrack({ n: 1, callerId: id });
    const two = await addTrack({ n: 2, callerId: id });
    const three = await addTrack({ n: 3, callerId: other });

    await handleDeleteCaller(delCaller(id), makeDeps());

    expect(await callerIdOf(one)).toBeNull();
    expect(await callerIdOf(two)).toBeNull();
    expect(await callerIdOf(three)).toBe(other);
    const row = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
    expect(row?.n).toBe(3);
  });

  it('returns 404 for a second delete, an unknown id and a malformed id', async () => {
    const id = await addCaller({ name: 'Aziz' });
    expect((await handleDeleteCaller(delCaller(id), makeDeps())).status).toBe(204);
    expect((await handleDeleteCaller(delCaller(id), makeDeps())).status).toBe(404);
    expect((await handleDeleteCaller(delCaller(id22('nothere')), makeDeps())).status).toBe(404);
    expect((await handleDeleteCaller(delCaller('short'), makeDeps())).status).toBe(404);
    expect((await handleDeleteCaller(delCaller(''), makeDeps())).status).toBe(404);
  });

  it('undoes an ignore rule: the same device is answered again', async () => {
    const device = await deviceHash(DEVICE_ID);
    const trackId = await addTrack({ n: 1, device });
    const record = await named(trackId, { name: 'Spammer', rule: 'never' });

    const blocked = await startCall();
    expect(blocked.ended).toBe(true);
    expect(blocked.endKind).toBe('not_taking_calls');

    expect((await handleDeleteCaller(delCaller(record.id), makeDeps())).status).toBe(204);

    const open = await startCall();
    expect(open.ended).toBe(false);
    expect(open.endKind).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// How a rule reaches a new call
// ---------------------------------------------------------------------------

function startReq(): ParsedRequest {
  const url = new URL(`${ORIGIN}/api/call/start`);
  return {
    request: new Request(url, { method: 'POST' }),
    url,
    params: {},
    body: { lang: 'en', deviceId: DEVICE_ID },
  };
}

async function startCall(): Promise<StartResponse> {
  const res = await handleCallStart(startReq(), makeDeps());
  expect(res.status).toBe(200);
  return res.json<StartResponse>();
}

describe('a caller rule and a new call (US-25.7)', () => {
  it('applies an ignore rule by device hash', async () => {
    const trackId = await addTrack({ n: 1, device: await deviceHash(DEVICE_ID) });
    await named(trackId, { name: 'Spammer', rule: 'ignore' });
    const res = await startCall();
    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('not_taking_calls');
  });

  it('does not let a number-only rule change a new call', async () => {
    // The track has a confirmed number but no device hash, so the caller row holds only
    // the number hash. The number is unknown at call start, so the rule cannot match.
    const trackId = await addTrack({ n: 1, phone: await phoneHash(TEST_NUMBER) });
    const record = await named(trackId, { name: 'Spammer', rule: 'never' });
    expect(record.matchesDevice).toBe(false);
    expect(record.matchesNumber).toBe(true);

    const res = await startCall();
    expect(res.ended).toBe(false);
    expect(res.endKind).toBeNull();
    expect(res.actions[0]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'greeting', lang: 'en' },
      style: 'normal',
    });
    const rows = await db.prepare("SELECT COUNT(*) AS n FROM calls WHERE status = 'live'").first<{ n: number }>();
    expect(rows?.n).toBe(1);
  });

  it('keeps a caller with both hashes matching by device only', async () => {
    const trackId = await addTrack({
      n: 1,
      device: await deviceHash(DEVICE_ID),
      phone: await phoneHash(TEST_NUMBER),
    });
    await named(trackId, { name: 'Spammer', rule: 'never' });
    const res = await startCall();
    expect(res.endKind).toBe('not_taking_calls');
  });
});
