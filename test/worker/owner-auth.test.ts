// @project worker
// W108 (US-21, US-31.1, D9, worker-api design 7). Red until W110 adds
// `src/worker/routes/owner-auth.ts`.
//
// Pins the shape of `routes/owner-auth.ts` (W110). Handlers are called with a `ParsedRequest`
// and fake `Deps` (task deviation 7), so the router, the body parse and the session gate are
// not exercised here. For the JSON routes `ParsedRequest.body` already holds the parsed value.
//
//   export const PIN_ITERATIONS: number;     // integer, 1 to 100 000 (Workers Web Crypto cap)
//   export const GLOBAL_PIN_FAILS: number;   // 20, equal to LIMITS.pin_global.limit (D9)
//   export function handleSetup(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleLogin(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleLogout(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleChangePin(req: ParsedRequest, deps: Deps): Promise<Response>;
//   export function handleChangeLink(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Contract the tests rely on:
//   Setup  `POST /api/owner/setup`, body `{ pin }`, header `X-Setup-Token`.
//     - The token is compared with `deps.secrets.setupToken` (an empty configured token never
//       matches, not even an empty or missing header). Wrong or missing: 401.
//     - A PIN that is not a string of 6 to 12 digits: 400, nothing stored.
//     - Success: 201 `{ deckPath: '/d/<token>', deckUrl: '<deps.origin>/d/<token>' }`. Only the
//       SHA-256 of the token is stored (`owner.link_hash`). The PIN is stored as PBKDF2 output
//       with a fresh random salt and `PIN_ITERATIONS`. Default settings rows are inserted.
//     - Once an owner exists: 409 `setup_closed`, also for two concurrent calls (one wins).
//     - `deps.secrets === null`: 503, nothing stored.
//   Login  `POST /api/owner/login`, body `{ link, pin }`. The route has no router bucket; the
//     handler counts failures itself, so a success writes no rate-limit row.
//     - Wrong link and wrong PIN: the same status (401) and the same body.
//     - Wrong link: counts `owner_login` only. `pin_global` is not touched.
//     - Link valid, PIN wrong: counts `owner_login` and `pin_global`.
//     - The 6th failure from one IP in the `owner_login` window: 429 with `Retry-After`.
//     - Once `pin_global` has reached GLOBAL_PIN_FAILS failures, every login (even with the
//       right link and PIN, from any IP) is 429 with `Retry-After` until the window ends.
//     - Success: 200 `{ ok: true }` and `Set-Cookie` with the exact `__Host-session` attributes.
//       The PIN is checked with the stored `pin_salt` and `pin_iter`, not with constants.
//     - `deps.secrets === null`: 503, no session.
//   Logout  `POST /api/owner/logout` (the router has checked the session): 204, the session
//     row is deleted and `Set-Cookie` is the clearing cookie.
//   PUT pin  `{ oldPin, newPin }`: the old PIN is verified, a new salt and hash are stored, all
//     other sessions are deleted, the presented one stays. 204.
//   PUT link `{ pin }`: the PIN is verified, the link hash is replaced, every session is
//     deleted, the new link is returned once as in setup. 200.
//
// All data is invented. The salts and the setup token are not real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiError, DeckLinkResponse, LoginResponse } from '../../src/shared/api';
import { pbkdf2, sha256 } from '../../src/worker/crypto';
import { insertOwnerIfNone, loadOwner } from '../../src/worker/db/owner';
import { insertDefaults, loadSettings } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { LIMITS } from '../../src/worker/rate-limit';
import {
  GLOBAL_PIN_FAILS,
  PIN_ITERATIONS,
  handleChangeLink,
  handleChangePin,
  handleLogin,
  handleLogout,
  handleSetup,
} from '../../src/worker/routes/owner-auth';
import type { ParsedRequest } from '../../src/worker/router';
import { clearCookie, createSession, verifySession } from '../../src/worker/session';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('owner-auth.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
// 12:00:00 UTC is the start of a 15 minute window, so `advance(windowMs)` always enters the next one.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);

const SETUP_TOKEN = 'invented-setup-token';
const PIN = '482915';
const OTHER_PIN = '730164';
const NEW_PIN = '905731';
const LINK = 'invented-deck-link-token-0123456789abcdefghijk';
// Few iterations keep the many seeded logins fast. They also prove the route reads `pin_iter`.
const SEED_ITER = 1_000;

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: SETUP_TOKEN,
};

const SESSION_COOKIE =
  /^__Host-session=[A-Za-z0-9_-]{43}; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=43200$/;

function pattern(length: number, seed = 3): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (i * 7 + seed) % 256;
  return out;
}

function makeDeps(clock: FakeClock, overrides: Partial<Deps> = {}): Deps {
  // Every call returns different bytes, so two tokens or salts never collide by accident.
  let counter = 0;
  return {
    db,
    // The auth routes must not use the model or the assets.
    ai: createFakeAi(),
    assets: {
      fetch: () => {
        throw new Error('owner-auth.test: the auth routes must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: (n) => {
      counter += 1;
      return new Uint8Array(n).map((_, i) => (i * 29 + counter * 53 + 7) % 256);
    },
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
    ...overrides,
  };
}

interface ReqOptions {
  readonly body?: unknown;
  readonly ip?: string;
  readonly cookie?: string;
  readonly setupToken?: string;
}

function parsed(method: string, path: string, opts: ReqOptions = {}): ParsedRequest {
  const headers: Record<string, string> = { 'CF-Connecting-IP': opts.ip ?? '203.0.113.7' };
  if (opts.cookie !== undefined) headers['Cookie'] = opts.cookie;
  if (opts.setupToken !== undefined) headers['X-Setup-Token'] = opts.setupToken;
  const request = new Request(`${ORIGIN}${path}`, { method, headers });
  return { request, url: new URL(request.url), params: {}, body: opts.body ?? null };
}

// An explicit `undefined` means "no header". A default parameter would turn it into the valid
// token, so the argument count decides instead.
const setup = (body: unknown, ...token: [] | [string | undefined]) => {
  const setupToken = token.length === 0 ? SETUP_TOKEN : token[0];
  return parsed('POST', '/api/owner/setup', setupToken === undefined ? { body } : { body, setupToken });
};
const login = (body: unknown, ip?: string) =>
  parsed('POST', '/api/owner/login', ip === undefined ? { body } : { body, ip });

// "name=value" from a Set-Cookie string, as a browser would send it back.
function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0] ?? '';
}

function tokenOf(link: DeckLinkResponse): string {
  return link.deckPath.slice('/d/'.length);
}

async function seedOwner(pin = PIN, link = LINK, iter = SEED_ITER): Promise<void> {
  const pinSalt = pattern(16, 41);
  const pinHash = await pbkdf2(pin, pinSalt, iter);
  const linkHash = await sha256(link);
  await insertOwnerIfNone(db, { pinHash, pinSalt, pinIter: iter, linkHash }, T0);
  await insertDefaults(db, T0);
}

async function counter(bucket: string): Promise<number> {
  const row = await db
    .prepare('SELECT COALESCE(SUM(count), 0) AS n FROM rate_limit WHERE bucket = ?')
    .bind(bucket)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

async function sessionCount(): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>();
  return row?.n ?? 0;
}

async function ownerCount(): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM owner').first<{ n: number }>();
  return row?.n ?? 0;
}

function bytes(a: Uint8Array): number[] {
  return Array.from(a);
}

beforeEach(async () => {
  await db.prepare('DELETE FROM owner').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM sessions').run();
  await db.prepare('DELETE FROM rate_limit').run();
});

describe('constants', () => {
  it('keeps PIN_ITERATIONS an integer within the Workers Web Crypto cap', () => {
    expect(Number.isInteger(PIN_ITERATIONS)).toBe(true);
    expect(PIN_ITERATIONS).toBeGreaterThan(0);
    expect(PIN_ITERATIONS).toBeLessThanOrEqual(100_000);
  });

  it('keeps GLOBAL_PIN_FAILS at the pin_global limit of 20 (D9)', () => {
    expect(GLOBAL_PIN_FAILS).toBe(20);
    expect(GLOBAL_PIN_FAILS).toBe(LIMITS.pin_global.limit);
  });
});

describe('POST /api/owner/setup: the setup token', () => {
  it('returns 401 for a wrong token and creates nothing', async () => {
    const res = await handleSetup(setup({ pin: PIN }, 'wrong-token'), makeDeps(createFakeClock(T0)));
    expect(res.status).toBe(401);
    expect((await res.json<ApiError>()).error.code).toBe('unauthorized');
    expect(await ownerCount()).toBe(0);
  });

  it('returns 401 for a missing token header', async () => {
    const res = await handleSetup(setup({ pin: PIN }, undefined), makeDeps(createFakeClock(T0)));
    expect(res.status).toBe(401);
    expect(await ownerCount()).toBe(0);
  });

  it('returns 401 for a token that is a prefix of the real one', async () => {
    const res = await handleSetup(
      setup({ pin: PIN }, SETUP_TOKEN.slice(0, -1)),
      makeDeps(createFakeClock(T0)),
    );
    expect(res.status).toBe(401);
  });

  it('never matches an empty header against an unset (empty) secret', async () => {
    const deps = makeDeps(createFakeClock(T0), { secrets: { ...SECRETS, setupToken: '' } });
    const missing = await handleSetup(setup({ pin: PIN }, undefined), deps);
    const empty = await handleSetup(setup({ pin: PIN }, ''), deps);
    expect(missing.status).toBe(401);
    expect(empty.status).toBe(401);
    expect(await ownerCount()).toBe(0);
  });

  it('checks the token before the PIN, so a wrong token with a bad PIN is not a 400', async () => {
    const res = await handleSetup(setup({ pin: '1' }, 'wrong-token'), makeDeps(createFakeClock(T0)));
    expect(res.status).toBe(401);
  });
});

describe('POST /api/owner/setup: the PIN', () => {
  const BAD: ReadonlyArray<[string, unknown]> = [
    ['5 digits', '12345'],
    ['13 digits', '1234567890123'],
    ['letters', 'abcdef'],
    ['digits with a space', '123 456'],
    ['digits with a sign', '+123456'],
    ['a number, not a string', 123456],
    ['null', null],
    ['empty', ''],
  ];

  for (const [label, pin] of BAD) {
    it(`returns 400 for ${label} and stores nothing`, async () => {
      const res = await handleSetup(setup({ pin }), makeDeps(createFakeClock(T0)));
      expect(res.status).toBe(400);
      expect((await res.json<ApiError>()).error.code).toBe('bad_request');
      expect(await ownerCount()).toBe(0);
    });
  }

  it('returns 400 when the body has no pin', async () => {
    const res = await handleSetup(setup({}), makeDeps(createFakeClock(T0)));
    expect(res.status).toBe(400);
  });

  it('returns 400 when the body is not an object', async () => {
    const res = await handleSetup(setup(null), makeDeps(createFakeClock(T0)));
    expect(res.status).toBe(400);
  });

  it('accepts the shortest and the longest PIN', async () => {
    const short = await handleSetup(setup({ pin: '123456' }), makeDeps(createFakeClock(T0)));
    expect(short.status).toBe(201);
    await db.prepare('DELETE FROM owner').run();
    await db.prepare('DELETE FROM settings').run();
    const long = await handleSetup(setup({ pin: '123456789012' }), makeDeps(createFakeClock(T0)));
    expect(long.status).toBe(201);
  });
});

describe('POST /api/owner/setup: success', () => {
  it('returns 201 with the deck link, once, as JSON', async () => {
    const res = await handleSetup(setup({ pin: PIN }), makeDeps(createFakeClock(T0)));
    expect(res.status).toBe(201);
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const link = await res.json<DeckLinkResponse>();
    expect(link.deckPath).toMatch(/^\/d\/[A-Za-z0-9_-]{43}$/);
    expect(link.deckUrl).toBe(`${ORIGIN}${link.deckPath}`);
  });

  it('stores only the SHA-256 of the link, never the link', async () => {
    const res = await handleSetup(setup({ pin: PIN }), makeDeps(createFakeClock(T0)));
    const token = tokenOf(await res.json<DeckLinkResponse>());
    const owner = await loadOwner(db);
    expect(owner).not.toBeNull();
    expect(bytes(owner?.linkHash ?? new Uint8Array(0))).toEqual(bytes(await sha256(token)));
    const tokenBytes = new TextEncoder().encode(token);
    expect(bytes(owner?.linkHash ?? new Uint8Array(0))).not.toEqual(bytes(tokenBytes));
    expect(bytes(owner?.pinHash ?? new Uint8Array(0))).not.toEqual(bytes(tokenBytes));
  });

  it('stores the PIN as PBKDF2 output with a random salt and PIN_ITERATIONS', async () => {
    await handleSetup(setup({ pin: PIN }), makeDeps(createFakeClock(T0)));
    const owner = await loadOwner(db);
    expect(owner).not.toBeNull();
    if (owner === null) return;
    expect(owner.pinIter).toBe(PIN_ITERATIONS);
    expect(owner.pinSalt.length).toBeGreaterThanOrEqual(16);
    expect(bytes(owner.pinHash)).toEqual(bytes(await pbkdf2(PIN, owner.pinSalt, owner.pinIter)));
    expect(bytes(owner.pinHash)).not.toEqual(bytes(new TextEncoder().encode(PIN)));
    expect(owner.createdAt).toBe(T0);
  });

  it('inserts the default settings of design 7', async () => {
    await handleSetup(setup({ pin: PIN }), makeDeps(createFakeClock(T0)));
    const settings = await loadSettings(db);
    expect(settings).not.toBeNull();
    expect(settings?.ownerLang).toBe('en');
    expect(settings?.defaultRule).toBe('answer');
    expect(settings?.hauntEnabled).toBe(true);
    expect(settings?.quietHours.enabled).toBe(false);
    expect(settings?.quietHours.tz).toBe('UTC');
    expect(settings?.defaultCountry).toEqual({
      callingCode: '992',
      nationalLength: [9],
      trunkPrefix: null,
    });
  });

  it('lets the new owner log in with the returned link and the PIN', async () => {
    const deps = makeDeps(createFakeClock(T0));
    const link = tokenOf(await (await handleSetup(setup({ pin: PIN }), deps)).json<DeckLinkResponse>());
    const res = await handleLogin(login({ link, pin: PIN }), deps);
    expect(res.status).toBe(200);
  });

  it('does not write the PIN or the link into the response of a later setup', async () => {
    const deps = makeDeps(createFakeClock(T0));
    const first = await (await handleSetup(setup({ pin: PIN }), deps)).json<DeckLinkResponse>();
    const second = await handleSetup(setup({ pin: OTHER_PIN }), deps);
    const text = await second.text();
    expect(text).not.toContain(tokenOf(first));
    expect(text).not.toContain(OTHER_PIN);
  });
});

describe('POST /api/owner/setup: closed after the first owner', () => {
  it('returns 409 setup_closed for a second setup and keeps the first owner', async () => {
    const deps = makeDeps(createFakeClock(T0));
    const first = await handleSetup(setup({ pin: PIN }), deps);
    expect(first.status).toBe(201);
    const before = await loadOwner(db);

    const second = await handleSetup(setup({ pin: OTHER_PIN }), deps);
    expect(second.status).toBe(409);
    expect((await second.json<ApiError>()).error.code).toBe('setup_closed');

    const after = await loadOwner(db);
    expect(bytes(after?.pinHash ?? new Uint8Array(0))).toEqual(bytes(before?.pinHash ?? new Uint8Array(1)));
    expect(bytes(after?.linkHash ?? new Uint8Array(0))).toEqual(bytes(before?.linkHash ?? new Uint8Array(1)));
    expect(await ownerCount()).toBe(1);
  });

  it('gives one 201 and one 409 for two concurrent setups, and one owner row', async () => {
    const deps = makeDeps(createFakeClock(T0));
    const [a, b] = await Promise.all([
      handleSetup(setup({ pin: PIN }), deps),
      handleSetup(setup({ pin: OTHER_PIN }), deps),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const loser = a.status === 409 ? a : b;
    expect((await loser.json<ApiError>()).error.code).toBe('setup_closed');
    expect(await ownerCount()).toBe(1);
  });

  it('returns 409 for a seeded owner too', async () => {
    await seedOwner();
    const res = await handleSetup(setup({ pin: PIN }), makeDeps(createFakeClock(T0)));
    expect(res.status).toBe(409);
  });
});

describe('POST /api/owner/setup: a missing salt', () => {
  it('returns 503 and stores nothing when the secrets are not usable', async () => {
    const res = await handleSetup(
      setup({ pin: PIN }),
      makeDeps(createFakeClock(T0), { secrets: null }),
    );
    expect(res.status).toBe(503);
    expect(await ownerCount()).toBe(0);
  });
});

describe('POST /api/owner/login: success', () => {
  it('returns 200 { ok: true } and sets the session cookie with the exact attributes', async () => {
    await seedOwner();
    const res = await handleLogin(login({ link: LINK, pin: PIN }), makeDeps(createFakeClock(T0)));
    expect(res.status).toBe(200);
    expect((await res.json<LoginResponse>()).ok).toBe(true);
    const setCookie = res.headers.get('Set-Cookie');
    expect(setCookie).not.toBeNull();
    expect(setCookie).toMatch(SESSION_COOKIE);
  });

  it('stores one session, only as a hash, and the cookie verifies', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const res = await handleLogin(login({ link: LINK, pin: PIN }), makeDeps(clock));
    const pair = cookiePair(res.headers.get('Set-Cookie') ?? '');
    expect(await sessionCount()).toBe(1);
    expect(await verifySession(db, pair, clock.now())).toBe(true);

    const token = pair.slice('__Host-session='.length);
    const row = await db.prepare('SELECT token_hash FROM sessions').first<{ token_hash: ArrayBuffer }>();
    expect(bytes(new Uint8Array(row?.token_hash ?? new ArrayBuffer(0)))).toEqual(
      bytes(await sha256(token)),
    );
  });

  it('writes no rate-limit row on success (failures only)', async () => {
    await seedOwner();
    await handleLogin(login({ link: LINK, pin: PIN }), makeDeps(createFakeClock(T0)));
    expect(await counter('owner_login')).toBe(0);
    expect(await counter('pin_global')).toBe(0);
  });

  it('creates a different session on each login', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    const a = await handleLogin(login({ link: LINK, pin: PIN }), deps);
    const b = await handleLogin(login({ link: LINK, pin: PIN }), deps);
    expect(cookiePair(a.headers.get('Set-Cookie') ?? '')).not.toBe(
      cookiePair(b.headers.get('Set-Cookie') ?? ''),
    );
    expect(await sessionCount()).toBe(2);
  });

  it('uses the stored salt and pin_iter, not constants', async () => {
    // Seeded with a salt and an iteration count that differ from the route's constants.
    expect(SEED_ITER).not.toBe(PIN_ITERATIONS);
    await seedOwner();
    const ok = await handleLogin(login({ link: LINK, pin: PIN }), makeDeps(createFakeClock(T0)));
    expect(ok.status).toBe(200);
  });

  it('reads the new salt and iteration count after a replacement', async () => {
    await seedOwner(PIN, LINK, 2_000);
    const ok = await handleLogin(login({ link: LINK, pin: PIN }), makeDeps(createFakeClock(T0)));
    expect(ok.status).toBe(200);
  });
});

describe('POST /api/owner/login: failures look the same', () => {
  it('gives the same status and body for a wrong link and a wrong PIN', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    const wrongLink = await handleLogin(login({ link: 'not-the-link', pin: PIN }), deps);
    const wrongPin = await handleLogin(login({ link: LINK, pin: OTHER_PIN }), deps);
    expect(wrongLink.status).toBe(401);
    expect(wrongPin.status).toBe(401);
    expect(await wrongLink.text()).toBe(await wrongPin.text());
    expect(wrongLink.headers.get('Content-Type')).toBe(wrongPin.headers.get('Content-Type'));
  });

  it('sets no cookie and creates no session on a failure', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    const wrongLink = await handleLogin(login({ link: 'not-the-link', pin: PIN }), deps);
    const wrongPin = await handleLogin(login({ link: LINK, pin: OTHER_PIN }), deps);
    expect(wrongLink.headers.get('Set-Cookie')).toBeNull();
    expect(wrongPin.headers.get('Set-Cookie')).toBeNull();
    expect(await sessionCount()).toBe(0);
  });

  it('answers the 401 body with the fixed unauthorized error', async () => {
    await seedOwner();
    const res = await handleLogin(login({ link: LINK, pin: OTHER_PIN }), makeDeps(createFakeClock(T0)));
    expect((await res.json<ApiError>()).error.code).toBe('unauthorized');
  });

  it('does not echo the link or the PIN', async () => {
    await seedOwner();
    const res = await handleLogin(
      login({ link: 'probe-link-value', pin: '600600' }),
      makeDeps(createFakeClock(T0)),
    );
    const text = await res.text();
    expect(text).not.toContain('probe-link-value');
    expect(text).not.toContain('600600');
  });
});

describe('POST /api/owner/login: counters', () => {
  it('counts owner_login but not pin_global for a wrong link', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    await handleLogin(login({ link: 'wrong-1', pin: PIN }), deps);
    await handleLogin(login({ link: 'wrong-2', pin: PIN }), deps);
    expect(await counter('owner_login')).toBe(2);
    expect(await counter('pin_global')).toBe(0);
  });

  it('counts owner_login and pin_global for a wrong PIN with a valid link', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    await handleLogin(login({ link: LINK, pin: OTHER_PIN }), deps);
    expect(await counter('owner_login')).toBe(1);
    expect(await counter('pin_global')).toBe(1);
  });

  it('stores no raw IP in the counters', async () => {
    await seedOwner();
    const ip = '203.0.113.99';
    await handleLogin(login({ link: LINK, pin: OTHER_PIN }, ip), makeDeps(createFakeClock(T0)));
    const rows = await db
      .prepare('SELECT bucket, key_hash FROM rate_limit')
      .all<{ bucket: string; key_hash: ArrayBuffer }>();
    expect(rows.results.length).toBeGreaterThan(0);
    const ipBytes = new TextEncoder().encode(ip);
    for (const row of rows.results) {
      expect(bytes(new Uint8Array(row.key_hash))).not.toEqual(bytes(ipBytes));
    }
  });
});

describe('POST /api/owner/login: per-IP limit', () => {
  it('answers 401 for five wrong PINs and 429 with Retry-After for the sixth', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    const ip = '203.0.113.20';
    for (let i = 0; i < LIMITS.owner_login.limit; i += 1) {
      const res = await handleLogin(login({ link: LINK, pin: OTHER_PIN }, ip), deps);
      expect(res.status).toBe(401);
    }
    const sixth = await handleLogin(login({ link: LINK, pin: OTHER_PIN }, ip), deps);
    expect(sixth.status).toBe(429);
    const retry = Number(sixth.headers.get('Retry-After'));
    expect(Number.isInteger(retry)).toBe(true);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(LIMITS.owner_login.windowMs / 1000);
    expect((await sixth.json<ApiError>()).error.code).toBe('rate_limited');
    expect(sixth.headers.get('Set-Cookie')).toBeNull();
  });

  it('does not limit a different IP', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    for (let i = 0; i <= LIMITS.owner_login.limit; i += 1) {
      await handleLogin(login({ link: LINK, pin: OTHER_PIN }, '203.0.113.21'), deps);
    }
    const other = await handleLogin(login({ link: LINK, pin: PIN }, '203.0.113.22'), deps);
    expect(other.status).toBe(200);
  });

  it('lets the same IP try again in the next window', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const deps = makeDeps(clock);
    const ip = '203.0.113.23';
    for (let i = 0; i <= LIMITS.owner_login.limit; i += 1) {
      await handleLogin(login({ link: LINK, pin: OTHER_PIN }, ip), deps);
    }
    clock.advance(LIMITS.owner_login.windowMs);
    const res = await handleLogin(login({ link: LINK, pin: PIN }, ip), deps);
    expect(res.status).toBe(200);
  });

  it('counts wrong links toward the per-IP limit too', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    const ip = '203.0.113.24';
    for (let i = 0; i < LIMITS.owner_login.limit; i += 1) {
      const res = await handleLogin(login({ link: `wrong-${i}`, pin: PIN }, ip), deps);
      expect(res.status).toBe(401);
    }
    const sixth = await handleLogin(login({ link: 'wrong-last', pin: PIN }, ip), deps);
    expect(sixth.status).toBe(429);
  });
});

describe('POST /api/owner/login: the global PIN lock (D9)', () => {
  // Four IPs of five failures each reach 20 without any IP passing its own limit.
  async function failTwentyTimes(deps: Deps): Promise<void> {
    const ips = ['203.0.113.31', '203.0.113.32', '203.0.113.33', '203.0.113.34'];
    for (const ip of ips) {
      for (let i = 0; i < LIMITS.owner_login.limit; i += 1) {
        const res = await handleLogin(login({ link: LINK, pin: OTHER_PIN }, ip), deps);
        expect(res.status).toBe(401);
      }
    }
  }

  it('locks every login for the window after 20 link-valid failures', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    await failTwentyTimes(deps);
    expect(await counter('pin_global')).toBe(GLOBAL_PIN_FAILS);

    // A fresh IP, the right link and the right PIN.
    const locked = await handleLogin(login({ link: LINK, pin: PIN }, '203.0.113.35'), deps);
    expect(locked.status).toBe(429);
    const retry = Number(locked.headers.get('Retry-After'));
    expect(Number.isInteger(retry)).toBe(true);
    expect(retry).toBeGreaterThan(0);
    expect(retry).toBeLessThanOrEqual(LIMITS.pin_global.windowMs / 1000);
    expect(locked.headers.get('Set-Cookie')).toBeNull();
    expect(await sessionCount()).toBe(0);
  });

  it('lets the owner in again when the window has ended', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const deps = makeDeps(clock);
    await failTwentyTimes(deps);
    clock.advance(LIMITS.pin_global.windowMs);
    const res = await handleLogin(login({ link: LINK, pin: PIN }, '203.0.113.36'), deps);
    expect(res.status).toBe(200);
  });

  it('is not tripped by 19 failures', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    const ips = ['203.0.113.41', '203.0.113.42', '203.0.113.43', '203.0.113.44'];
    let done = 0;
    for (const ip of ips) {
      for (let i = 0; i < LIMITS.owner_login.limit && done < GLOBAL_PIN_FAILS - 1; i += 1) {
        await handleLogin(login({ link: LINK, pin: OTHER_PIN }, ip), deps);
        done += 1;
      }
    }
    expect(done).toBe(GLOBAL_PIN_FAILS - 1);
    const res = await handleLogin(login({ link: LINK, pin: PIN }, '203.0.113.45'), deps);
    expect(res.status).toBe(200);
  });

  it('is not tripped by wrong links, so a stranger cannot lock the owner out', async () => {
    await seedOwner();
    const deps = makeDeps(createFakeClock(T0));
    const ips = ['203.0.113.51', '203.0.113.52', '203.0.113.53', '203.0.113.54', '203.0.113.55'];
    for (const ip of ips) {
      for (let i = 0; i < LIMITS.owner_login.limit; i += 1) {
        await handleLogin(login({ link: `stranger-${ip}-${i}`, pin: PIN }, ip), deps);
      }
    }
    expect(await counter('pin_global')).toBe(0);
    const res = await handleLogin(login({ link: LINK, pin: PIN }, '203.0.113.56'), deps);
    expect(res.status).toBe(200);
  });
});

describe('POST /api/owner/login: a missing salt', () => {
  it('returns 503 and creates no session when the secrets are not usable', async () => {
    await seedOwner();
    const res = await handleLogin(
      login({ link: LINK, pin: PIN }),
      makeDeps(createFakeClock(T0), { secrets: null }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('Set-Cookie')).toBeNull();
    expect(await sessionCount()).toBe(0);
  });
});

describe('POST /api/owner/logout', () => {
  it('returns 204, deletes the session and clears the cookie', async () => {
    const clock = createFakeClock(T0);
    const pair = cookiePair(await createSession(db, clock.now()));
    expect(await verifySession(db, pair, clock.now())).toBe(true);

    const res = await handleLogout(
      parsed('POST', '/api/owner/logout', { cookie: pair }),
      makeDeps(clock),
    );
    expect(res.status).toBe(204);
    expect(res.headers.get('Set-Cookie')).toBe(clearCookie());
    expect(await verifySession(db, pair, clock.now())).toBe(false);
    expect(await sessionCount()).toBe(0);
  });

  it('deletes only the presented session', async () => {
    const clock = createFakeClock(T0);
    const mine = cookiePair(await createSession(db, clock.now()));
    const other = cookiePair(await createSession(db, clock.now()));
    await handleLogout(parsed('POST', '/api/owner/logout', { cookie: mine }), makeDeps(clock));
    expect(await verifySession(db, other, clock.now())).toBe(true);
    expect(await sessionCount()).toBe(1);
  });

  it('a logged-in owner cannot use the old cookie after logout', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const deps = makeDeps(clock);
    const res = await handleLogin(login({ link: LINK, pin: PIN }), deps);
    const pair = cookiePair(res.headers.get('Set-Cookie') ?? '');
    await handleLogout(parsed('POST', '/api/owner/logout', { cookie: pair }), deps);
    expect(await verifySession(db, pair, clock.now())).toBe(false);
  });
});

describe('PUT /api/owner/pin', () => {
  it('returns 204, stores a new salt and hash, and the new PIN logs in', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const deps = makeDeps(clock);
    const before = await loadOwner(db);
    const pair = cookiePair(await createSession(db, clock.now()));

    const res = await handleChangePin(
      parsed('PUT', '/api/owner/pin', { cookie: pair, body: { oldPin: PIN, newPin: NEW_PIN } }),
      deps,
    );
    expect(res.status).toBe(204);

    const after = await loadOwner(db);
    expect(after).not.toBeNull();
    if (after === null || before === null) return;
    expect(bytes(after.pinSalt)).not.toEqual(bytes(before.pinSalt));
    expect(bytes(after.pinHash)).not.toEqual(bytes(before.pinHash));
    expect(bytes(after.pinHash)).toEqual(bytes(await pbkdf2(NEW_PIN, after.pinSalt, after.pinIter)));
    // The link is not touched.
    expect(bytes(after.linkHash)).toEqual(bytes(before.linkHash));

    expect((await handleLogin(login({ link: LINK, pin: NEW_PIN }), deps)).status).toBe(200);
    expect((await handleLogin(login({ link: LINK, pin: PIN }, '203.0.113.61'), deps)).status).toBe(401);
  });

  it('deletes the other sessions and keeps the presented one', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const mine = cookiePair(await createSession(db, clock.now()));
    const otherA = cookiePair(await createSession(db, clock.now()));
    const otherB = cookiePair(await createSession(db, clock.now()));

    await handleChangePin(
      parsed('PUT', '/api/owner/pin', { cookie: mine, body: { oldPin: PIN, newPin: NEW_PIN } }),
      makeDeps(clock),
    );
    expect(await verifySession(db, mine, clock.now())).toBe(true);
    expect(await verifySession(db, otherA, clock.now())).toBe(false);
    expect(await verifySession(db, otherB, clock.now())).toBe(false);
    expect(await sessionCount()).toBe(1);
  });

  it('refuses a wrong old PIN and changes nothing', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const before = await loadOwner(db);
    const mine = cookiePair(await createSession(db, clock.now()));
    const other = cookiePair(await createSession(db, clock.now()));

    const res = await handleChangePin(
      parsed('PUT', '/api/owner/pin', { cookie: mine, body: { oldPin: OTHER_PIN, newPin: NEW_PIN } }),
      makeDeps(clock),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);

    const after = await loadOwner(db);
    expect(bytes(after?.pinHash ?? new Uint8Array(0))).toEqual(bytes(before?.pinHash ?? new Uint8Array(1)));
    expect(bytes(after?.pinSalt ?? new Uint8Array(0))).toEqual(bytes(before?.pinSalt ?? new Uint8Array(1)));
    expect(await verifySession(db, other, clock.now())).toBe(true);
  });

  it('returns 400 for a new PIN outside 6 to 12 digits and changes nothing', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const before = await loadOwner(db);
    const mine = cookiePair(await createSession(db, clock.now()));

    for (const newPin of ['12345', '1234567890123', 'abcdef']) {
      const res = await handleChangePin(
        parsed('PUT', '/api/owner/pin', { cookie: mine, body: { oldPin: PIN, newPin } }),
        makeDeps(clock),
      );
      expect(res.status).toBe(400);
    }
    const after = await loadOwner(db);
    expect(bytes(after?.pinHash ?? new Uint8Array(0))).toEqual(bytes(before?.pinHash ?? new Uint8Array(1)));
  });

  it('never echoes either PIN', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const mine = cookiePair(await createSession(db, clock.now()));
    const res = await handleChangePin(
      parsed('PUT', '/api/owner/pin', { cookie: mine, body: { oldPin: OTHER_PIN, newPin: NEW_PIN } }),
      makeDeps(clock),
    );
    const text = await res.text();
    expect(text).not.toContain(OTHER_PIN);
    expect(text).not.toContain(NEW_PIN);
  });
});

describe('PUT /api/owner/link', () => {
  it('returns 200 with a new link once, and the new link logs in', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const deps = makeDeps(clock);
    const pair = cookiePair(await createSession(db, clock.now()));

    const res = await handleChangeLink(
      parsed('PUT', '/api/owner/link', { cookie: pair, body: { pin: PIN } }),
      deps,
    );
    expect(res.status).toBe(200);
    const link = await res.json<DeckLinkResponse>();
    expect(link.deckPath).toMatch(/^\/d\/[A-Za-z0-9_-]{43}$/);
    expect(link.deckUrl).toBe(`${ORIGIN}${link.deckPath}`);
    expect(tokenOf(link)).not.toBe(LINK);

    const owner = await loadOwner(db);
    expect(bytes(owner?.linkHash ?? new Uint8Array(0))).toEqual(bytes(await sha256(tokenOf(link))));

    expect((await handleLogin(login({ link: tokenOf(link), pin: PIN }), deps)).status).toBe(200);
  });

  it('stops the old link from working', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const deps = makeDeps(clock);
    const pair = cookiePair(await createSession(db, clock.now()));
    await handleChangeLink(parsed('PUT', '/api/owner/link', { cookie: pair, body: { pin: PIN } }), deps);
    const res = await handleLogin(login({ link: LINK, pin: PIN }, '203.0.113.71'), deps);
    expect(res.status).toBe(401);
  });

  it('deletes every session, the presented one included', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const mine = cookiePair(await createSession(db, clock.now()));
    const other = cookiePair(await createSession(db, clock.now()));
    await handleChangeLink(
      parsed('PUT', '/api/owner/link', { cookie: mine, body: { pin: PIN } }),
      makeDeps(clock),
    );
    expect(await verifySession(db, mine, clock.now())).toBe(false);
    expect(await verifySession(db, other, clock.now())).toBe(false);
    expect(await sessionCount()).toBe(0);
  });

  it('leaves the PIN as it was', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const before = await loadOwner(db);
    const pair = cookiePair(await createSession(db, clock.now()));
    await handleChangeLink(
      parsed('PUT', '/api/owner/link', { cookie: pair, body: { pin: PIN } }),
      makeDeps(clock),
    );
    const after = await loadOwner(db);
    expect(bytes(after?.pinHash ?? new Uint8Array(0))).toEqual(bytes(before?.pinHash ?? new Uint8Array(1)));
    expect(bytes(after?.pinSalt ?? new Uint8Array(0))).toEqual(bytes(before?.pinSalt ?? new Uint8Array(1)));
  });

  it('refuses a wrong PIN, keeps the link and keeps the sessions', async () => {
    await seedOwner();
    const clock = createFakeClock(T0);
    const before = await loadOwner(db);
    const pair = cookiePair(await createSession(db, clock.now()));

    const res = await handleChangeLink(
      parsed('PUT', '/api/owner/link', { cookie: pair, body: { pin: OTHER_PIN } }),
      makeDeps(clock),
    );
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    const text = await res.text();
    expect(text).not.toContain('/d/');

    const after = await loadOwner(db);
    expect(bytes(after?.linkHash ?? new Uint8Array(0))).toEqual(bytes(before?.linkHash ?? new Uint8Array(1)));
    expect(await verifySession(db, pair, clock.now())).toBe(true);
  });
});
