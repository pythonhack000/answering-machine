// @project worker
// W116 (US-26, worker-api design 4.2, 5.1). Red until W117 adds
// `src/worker/routes/owner-settings.ts`.
//
// Pins the shape of `routes/owner-settings.ts` (W117). Handlers are called with a `ParsedRequest`
// and fake `Deps` (task deviation 7), so the router, the session gate and the JSON body parse
// are not exercised here. For `PUT` the `ParsedRequest.body` already holds the parsed value.
//
//   export function handleGetSettings(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handlePutSettings(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Contract the tests rely on.
//
//   Read  `GET /api/owner/settings`: 200 `Settings`. The writable fields come from the settings
//     row (`loadSettings`). `retentionDays` is always 30 (`RETENTION_DAYS`) and `hasGreetingClip`
//     comes from `hasClip`. Nothing else is in the body.
//   Write  `PUT /api/owner/settings`, body `PutSettingsRequest`: the body goes through
//     `validatePutSettings`. Any failure is 400 `bad_request` and nothing is written.
//       - `ownerLang` is en, ru or tg. `defaultRule` is answer, ignore or haunt: the caller-only
//         rules `not_now` and `never` are rejected (US-26.5).
//       - `quietHours.start` and `.end` are `HH:MM` 24-hour strings, `tz` is an IANA name that
//         `Intl.DateTimeFormat` accepts (US-26.3).
//       - `defaultCountry` is a `CountryConfig` with `callingCode.length + n <= 15` for every
//         national length (US-26.4).
//       - `retentionDays` and `hasGreetingClip` in the body are rejected with 400 (US-26.1,
//         US-26.6), so a client can never believe it changed them. The route enforces this for
//         `hasGreetingClip` itself if `validatePutSettings` ignores it.
//     Success is 200 with the stored values as a full `Settings` (read back from D1, with the
//     two read-only fields), and a later `GET` returns the same body.
//
// All data is invented. The salts are not real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiError, PutSettingsRequest, Settings } from '../../src/shared/api';
import { RETENTION_DAYS } from '../../src/shared/retention';
import { putClip } from '../../src/worker/db/clip';
import { insertDefaults, loadSettings } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { handleGetSettings, handlePutSettings } from '../../src/worker/routes/owner-settings';
import type { ParsedRequest } from '../../src/worker/router';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('owner-settings.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const NOW = T0 + 1_000_000;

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
    // The settings routes must not use the model or the assets.
    ai: createFakeAi(),
    assets: {
      fetch: () => {
        throw new Error('owner-settings.test: the settings routes must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: (n) => new Uint8Array(n).map((_, i) => (i * 5 + 1) % 256),
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
  };
}

function parsed(method: string, body: unknown = null): ParsedRequest {
  const url = new URL(`${ORIGIN}/api/owner/settings`);
  const request = new Request(url, { method, headers: { 'CF-Connecting-IP': '203.0.113.7' } });
  return { request, url, params: {}, body };
}

const getReq = () => parsed('GET');
const putReq = (body: unknown) => parsed('PUT', body);

const GOOD: PutSettingsRequest = {
  ownerLang: 'ru',
  defaultRule: 'haunt',
  hauntEnabled: false,
  quietHours: { enabled: true, start: '22:30', end: '07:15', tz: 'Asia/Dushanbe' },
  defaultCountry: { callingCode: '7', nationalLength: [10], trunkPrefix: '8' },
};

const SETTINGS_KEYS = [
  'defaultCountry',
  'defaultRule',
  'hasGreetingClip',
  'hauntEnabled',
  'ownerLang',
  'quietHours',
  'retentionDays',
];

async function errorCode(res: Response): Promise<string> {
  return (await res.json<ApiError>()).error.code;
}

async function put(body: unknown): Promise<Settings> {
  const res = await handlePutSettings(putReq(body), makeDeps());
  expect(res.status).toBe(200);
  return res.json<Settings>();
}

// The stored row as the db module reads it, to prove a rejected body wrote nothing.
async function stored(): Promise<PutSettingsRequest> {
  const row = await loadSettings(db);
  if (row === null) throw new Error('owner-settings.test: settings row is missing');
  return row;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM greeting_clip').run();
  await db.prepare('DELETE FROM settings').run();
  await insertDefaults(db, T0 - 10_000);
});

// ---------------------------------------------------------------------------
// GET
// ---------------------------------------------------------------------------

describe('GET /api/owner/settings', () => {
  it('returns the install defaults with retentionDays 30 and no clip', async () => {
    const res = await handleGetSettings(getReq(), makeDeps());
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const body = await res.json<Settings>();
    expect(body).toEqual({
      ownerLang: 'en',
      defaultRule: 'answer',
      hauntEnabled: true,
      quietHours: { enabled: false, start: '22:00', end: '07:00', tz: 'UTC' },
      defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
      retentionDays: 30,
      hasGreetingClip: false,
    });
  });

  it('reads retentionDays from the shared constant', async () => {
    expect(RETENTION_DAYS).toBe(30);
    const body = await (await handleGetSettings(getReq(), makeDeps())).json<Settings>();
    expect(body.retentionDays).toBe(RETENTION_DAYS);
  });

  it('returns exactly the Settings keys', async () => {
    const body = await (await handleGetSettings(getReq(), makeDeps())).json<Settings>();
    expect(Object.keys(body).sort()).toEqual(SETTINGS_KEYS);
  });

  it('reports hasGreetingClip true while a clip exists and false after it goes', async () => {
    await putClip(db, { mime: 'audio/webm', bytes: new Uint8Array([1, 2, 3]) }, T0);
    const withClip = await (await handleGetSettings(getReq(), makeDeps())).json<Settings>();
    expect(withClip.hasGreetingClip).toBe(true);

    await db.prepare('DELETE FROM greeting_clip').run();
    const without = await (await handleGetSettings(getReq(), makeDeps())).json<Settings>();
    expect(without.hasGreetingClip).toBe(false);
  });

  it('does not return the clip bytes or the mime type', async () => {
    await putClip(db, { mime: 'audio/webm', bytes: new Uint8Array([1, 2, 3]) }, T0);
    const text = await (await handleGetSettings(getReq(), makeDeps())).text();
    expect(text).not.toContain('audio/webm');
    expect(text).not.toContain('bytes');
  });
});

// ---------------------------------------------------------------------------
// PUT: success
// ---------------------------------------------------------------------------

describe('PUT /api/owner/settings: stored values', () => {
  it('returns the stored values as Settings with the two read-only fields', async () => {
    const body = await put(GOOD);
    expect(body).toEqual({ ...GOOD, retentionDays: 30, hasGreetingClip: false });
    expect(Object.keys(body).sort()).toEqual(SETTINGS_KEYS);
  });

  it('stores every writable field', async () => {
    await put(GOOD);
    expect(await stored()).toEqual(GOOD);
  });

  it('is returned unchanged by a later GET', async () => {
    const written = await put(GOOD);
    const read = await (await handleGetSettings(getReq(), makeDeps())).json<Settings>();
    expect(read).toEqual(written);
  });

  it('stamps updated_at from the injected clock', async () => {
    await put(GOOD);
    const row = await db.prepare('SELECT updated_at FROM settings WHERE id = 1').first<{ updated_at: number }>();
    expect(row?.updated_at).toBe(NOW);
  });

  it('keeps one settings row', async () => {
    await put(GOOD);
    await put({ ...GOOD, ownerLang: 'tg' });
    const row = await db.prepare('SELECT COUNT(*) AS n FROM settings').first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it('reports hasGreetingClip true in the response when a clip exists', async () => {
    await putClip(db, { mime: 'audio/webm', bytes: new Uint8Array([9, 9]) }, T0);
    expect((await put(GOOD)).hasGreetingClip).toBe(true);
  });

  it('ignores a field it does not know', async () => {
    const body = await put({ ...GOOD, kind: 'SCAM', device_hash: 'x' });
    expect(body).toEqual({ ...GOOD, retentionDays: 30, hasGreetingClip: false });
    expect(Object.keys(body)).not.toContain('kind');
  });
});

// ---------------------------------------------------------------------------
// PUT: ownerLang and defaultRule
// ---------------------------------------------------------------------------

describe('PUT /api/owner/settings: ownerLang and defaultRule', () => {
  it.each(['en', 'ru', 'tg'] as const)('accepts ownerLang %s', async (ownerLang) => {
    expect((await put({ ...GOOD, ownerLang })).ownerLang).toBe(ownerLang);
  });

  it.each(['answer', 'ignore', 'haunt'] as const)('accepts defaultRule %s', async (defaultRule) => {
    expect((await put({ ...GOOD, defaultRule })).defaultRule).toBe(defaultRule);
  });

  it('accepts hauntEnabled true and false', async () => {
    expect((await put({ ...GOOD, hauntEnabled: true })).hauntEnabled).toBe(true);
    expect((await put({ ...GOOD, hauntEnabled: false })).hauntEnabled).toBe(false);
  });

  it.each(['not_now', 'never', 'block', 'ANSWER', '', 5, null])(
    'rejects defaultRule %j',
    async (defaultRule) => {
      const res = await handlePutSettings(putReq({ ...GOOD, defaultRule }), makeDeps());
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('bad_request');
    },
  );

  it.each(['de', 'EN', '', 'russian', 7, null])('rejects ownerLang %j', async (ownerLang) => {
    const res = await handlePutSettings(putReq({ ...GOOD, ownerLang }), makeDeps());
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
  });

  it.each(['yes', 1, null])('rejects hauntEnabled %j', async (hauntEnabled) => {
    const res = await handlePutSettings(putReq({ ...GOOD, hauntEnabled }), makeDeps());
    expect(res.status).toBe(400);
  });

  it('rejects a missing field', async () => {
    for (const key of Object.keys(GOOD)) {
      const body: Record<string, unknown> = { ...GOOD };
      delete body[key];
      const res = await handlePutSettings(putReq(body), makeDeps());
      expect(res.status, key).toBe(400);
    }
  });
});

// ---------------------------------------------------------------------------
// PUT: quiet hours
// ---------------------------------------------------------------------------

describe('PUT /api/owner/settings: quiet hours', () => {
  const quiet = (patch: Record<string, unknown>) => ({ ...GOOD.quietHours, ...patch });

  it.each([
    ['00:00', '23:59'],
    ['22:00', '07:00'],
    ['09:05', '09:05'],
  ])('accepts start %s and end %s', async (start, end) => {
    const body = await put({ ...GOOD, quietHours: quiet({ start, end }) });
    expect(body.quietHours.start).toBe(start);
    expect(body.quietHours.end).toBe(end);
  });

  it.each(['UTC', 'Europe/London', 'Asia/Dushanbe', 'America/Argentina/Buenos_Aires'])(
    'accepts the time zone %s',
    async (tz) => {
      expect((await put({ ...GOOD, quietHours: quiet({ tz }) })).quietHours.tz).toBe(tz);
    },
  );

  it('accepts enabled false', async () => {
    expect((await put({ ...GOOD, quietHours: quiet({ enabled: false }) })).quietHours.enabled).toBe(false);
  });

  it.each(['24:00', '7:00', '07:60', '0700', '07:00:00', '07-00', '', 'ab:cd', ' 07:00', 700, null])(
    'rejects the time %j',
    async (bad) => {
      const asStart = await handlePutSettings(putReq({ ...GOOD, quietHours: quiet({ start: bad }) }), makeDeps());
      expect(asStart.status).toBe(400);
      const asEnd = await handlePutSettings(putReq({ ...GOOD, quietHours: quiet({ end: bad }) }), makeDeps());
      expect(asEnd.status).toBe(400);
    },
  );

  it.each(['Mars/Olympus', 'Not/AZone', '', 'UTC+5 ', '../etc/passwd', 'x'.repeat(100), 5, null])(
    'rejects the time zone %j',
    async (tz) => {
      const res = await handlePutSettings(putReq({ ...GOOD, quietHours: quiet({ tz }) }), makeDeps());
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('bad_request');
    },
  );

  it.each(['true', 1, null])('rejects enabled %j', async (enabled) => {
    const res = await handlePutSettings(putReq({ ...GOOD, quietHours: quiet({ enabled }) }), makeDeps());
    expect(res.status).toBe(400);
  });

  it.each([null, 'quiet', [], 5])('rejects quietHours %j', async (quietHours) => {
    const res = await handlePutSettings(putReq({ ...GOOD, quietHours }), makeDeps());
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// PUT: country config
// ---------------------------------------------------------------------------

describe('PUT /api/owner/settings: defaultCountry', () => {
  const country = (patch: Record<string, unknown>) => ({ ...GOOD.defaultCountry, ...patch });

  it('accepts a country with no trunk prefix', async () => {
    const defaultCountry = { callingCode: '992', nationalLength: [9], trunkPrefix: null };
    expect((await put({ ...GOOD, defaultCountry })).defaultCountry).toEqual(defaultCountry);
  });

  it('accepts several national lengths', async () => {
    const defaultCountry = { callingCode: '44', nationalLength: [9, 10], trunkPrefix: '0' };
    expect((await put({ ...GOOD, defaultCountry })).defaultCountry).toEqual(defaultCountry);
  });

  it('accepts callingCode.length + n of exactly 15', async () => {
    // 3 + 12 = 15, 1 + 14 = 15.
    expect((await put({ ...GOOD, defaultCountry: country({ callingCode: '992', nationalLength: [12] }) })).defaultCountry
      .nationalLength).toEqual([12]);
    expect((await put({ ...GOOD, defaultCountry: country({ callingCode: '7', nationalLength: [14] }) })).defaultCountry
      .nationalLength).toEqual([14]);
  });

  it('rejects callingCode.length + n above 15', async () => {
    for (const [callingCode, n] of [
      ['992', 13],
      ['7', 15],
      ['44', 14],
    ] as const) {
      const res = await handlePutSettings(
        putReq({ ...GOOD, defaultCountry: country({ callingCode, nationalLength: [n] }) }),
        makeDeps(),
      );
      expect(res.status, `${callingCode} + ${n}`).toBe(400);
    }
  });

  it('rejects one bad length in a list of good ones', async () => {
    const res = await handlePutSettings(
      putReq({ ...GOOD, defaultCountry: country({ callingCode: '992', nationalLength: [9, 13] }) }),
      makeDeps(),
    );
    expect(res.status).toBe(400);
  });

  it.each(['', '+992', 'abc', '9922', '0x7', ' 7', 7, null])('rejects callingCode %j', async (callingCode) => {
    const res = await handlePutSettings(putReq({ ...GOOD, defaultCountry: country({ callingCode }) }), makeDeps());
    expect(res.status).toBe(400);
  });

  it.each([[[]], [[0]], [[-9]], [[9.5]], [['9']], ['9'], [null], [[null]]])(
    'rejects nationalLength %j',
    async (nationalLength) => {
      const res = await handlePutSettings(putReq({ ...GOOD, defaultCountry: country({ nationalLength }) }), makeDeps());
      expect(res.status).toBe(400);
    },
  );

  it.each(['', 'ab', '0000', '+8', 8, undefined])('rejects trunkPrefix %j', async (trunkPrefix) => {
    const res = await handlePutSettings(putReq({ ...GOOD, defaultCountry: country({ trunkPrefix }) }), makeDeps());
    expect(res.status).toBe(400);
  });

  it.each([null, 'RU', [], 7])('rejects defaultCountry %j', async (defaultCountry) => {
    const res = await handlePutSettings(putReq({ ...GOOD, defaultCountry }), makeDeps());
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// PUT: read-only fields and bad bodies
// ---------------------------------------------------------------------------

describe('PUT /api/owner/settings: read-only fields', () => {
  it.each([30, 7, 0, 365, '30', null])('rejects retentionDays %j in the body', async (retentionDays) => {
    const res = await handlePutSettings(putReq({ ...GOOD, retentionDays }), makeDeps());
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
  });

  it.each([true, false, 'yes', 0, null])('rejects hasGreetingClip %j in the body', async (hasGreetingClip) => {
    const res = await handlePutSettings(putReq({ ...GOOD, hasGreetingClip }), makeDeps());
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
  });

  it('rejects a body that carries both, and writes nothing', async () => {
    const before = await stored();
    const res = await handlePutSettings(
      putReq({ ...GOOD, retentionDays: 30, hasGreetingClip: true }),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    expect(await stored()).toEqual(before);
  });

  it('does not create or remove a clip, whatever the body says', async () => {
    await handlePutSettings(putReq({ ...GOOD, hasGreetingClip: true }), makeDeps());
    const none = await db.prepare('SELECT COUNT(*) AS n FROM greeting_clip').first<{ n: number }>();
    expect(none?.n).toBe(0);

    await putClip(db, { mime: 'audio/webm', bytes: new Uint8Array([1]) }, T0);
    await handlePutSettings(putReq({ ...GOOD, hasGreetingClip: false }), makeDeps());
    const kept = await db.prepare('SELECT COUNT(*) AS n FROM greeting_clip').first<{ n: number }>();
    expect(kept?.n).toBe(1);
  });
});

describe('PUT /api/owner/settings: rejected bodies change nothing', () => {
  it.each([
    ['null', null],
    ['a string', 'settings'],
    ['an array', [GOOD]],
    ['a number', 5],
    ['an empty object', {}],
  ])('returns 400 for %s', async (_label, body) => {
    const before = await stored();
    const res = await handlePutSettings(putReq(body), makeDeps());
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    expect(await stored()).toEqual(before);
  });

  it('keeps the previous values when one field of a full body is bad', async () => {
    await put(GOOD);
    const before = await stored();
    const res = await handlePutSettings(
      putReq({ ...GOOD, ownerLang: 'en', defaultRule: 'never' }),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    expect(await stored()).toEqual(before);
  });

  it('returns a fixed error body that does not echo the input', async () => {
    const res = await handlePutSettings(
      putReq({ ...GOOD, quietHours: { ...GOOD.quietHours, tz: 'Evil/<script>' } }),
      makeDeps(),
    );
    expect(res.status).toBe(400);
    expect(await res.text()).not.toContain('script');
  });
});
