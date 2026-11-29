// @project worker
// W109 (US-21.12, worker-api design 11.4). Red until W110 adds `src/worker/routes/owner-auth.ts`.
//
// Properties of `handleLogin` and `handleSetup` (the contract is pinned in W108,
// `owner-auth.test.ts`), with fake `Deps` and a real SQLite-backed D1:
//
//   1. For arbitrary PIN and link strings, login never throws. Every failed login is a 401
//      with no cookie and no session.
//   2. A wrong link and a wrong PIN give the same status, the same body and the same
//      Content-Type. A failed login is one outcome, so a malformed PIN or link (too short,
//      not digits, control characters) is also a plain 401 and never a 400. Otherwise the
//      status would tell a prober which field was well formed.
//   3. For arbitrary JSON values as the body (null, arrays, numbers, nested objects), login
//      never throws and answers 400 or 401, with no cookie and no session.
//   4. Secrets are compared only through `timingSafeEqual`. `src/worker/crypto` is mocked so
//      the real function runs and every call is recorded. For each login the record must hold:
//        - the link comparison: SHA-256 of the presented link against the stored `link_hash`;
//        - when the link is valid and the PIN has 6 to 12 digits, the PIN comparison: the
//          PBKDF2 output (stored salt, stored `pin_iter`) against the stored `pin_hash`.
//      Every recorded comparison is between two byte arrays. Setup does the same for the
//      setup token: a wrong non-empty token reaches `timingSafeEqual` at least once.
//
// The per-IP and global counters would stop a long run (5 failures per IP, 20 globally), so
// `rate_limit` and `sessions` are emptied at the start of every case. The seeded owner uses
// few PBKDF2 iterations, which also shows that the route reads `pin_iter`.
//
// All data is invented. The salts and the setup token are not real secrets.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pbkdf2, sha256, timingSafeEqual } from '../../src/worker/crypto';
import { insertOwnerIfNone, loadOwner } from '../../src/worker/db/owner';
import { insertDefaults } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { handleLogin, handleSetup } from '../../src/worker/routes/owner-auth';
import type { ParsedRequest } from '../../src/worker/router';
import { RUNS } from '../core/helpers/fc-runs';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

// The real `timingSafeEqual` still runs, wrapped so every call is recorded. This is a spy on
// the compare function, not a replacement, so the route behaves exactly as in production.
vi.mock('../../src/worker/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/worker/crypto')>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('auth.property: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const IP = '203.0.113.7';

const SETUP_TOKEN = 'invented-setup-token';
const PIN = '482915';
const LINK = 'invented-deck-link-token-0123456789abcdefghijk';
const SEED_ITER = 1_000;

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: SETUP_TOKEN,
};

const PIN_SHAPE = /^[0-9]{6,12}$/;

const spy = vi.mocked(timingSafeEqual);

function makeDeps(): Deps {
  const clock = createFakeClock(T0);
  let counter = 0;
  return {
    db,
    ai: createFakeAi(),
    assets: {
      fetch: () => {
        throw new Error('auth.property: the auth routes must not use ASSETS');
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
  };
}

function parsed(path: string, body: unknown, setupToken?: string): ParsedRequest {
  const headers: Record<string, string> = { 'CF-Connecting-IP': IP };
  if (setupToken !== undefined) headers['X-Setup-Token'] = setupToken;
  const request = new Request(`${ORIGIN}${path}`, { method: 'POST', headers });
  return { request, url: new URL(request.url), params: {}, body };
}

const login = (body: unknown): ParsedRequest => parsed('/api/owner/login', body);

async function seedOwner(): Promise<void> {
  const pinSalt = new Uint8Array(16).map((_, i) => (i * 7 + 41) % 256);
  const pinHash = await pbkdf2(PIN, pinSalt, SEED_ITER);
  const linkHash = await sha256(LINK);
  await insertOwnerIfNone(db, { pinHash, pinSalt, pinIter: SEED_ITER, linkHash }, T0);
  await insertDefaults(db, T0);
}

// Empties what a long run would otherwise fill: the per-IP and global counters and sessions.
async function resetCase(): Promise<void> {
  await db.prepare('DELETE FROM rate_limit').run();
  await db.prepare('DELETE FROM sessions').run();
  spy.mockClear();
}

async function sessionCount(): Promise<number> {
  const row = await db.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>();
  return row?.n ?? 0;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// True when some recorded comparison was between `x` and `y`, in either order.
function compared(x: Uint8Array, y: Uint8Array): boolean {
  return spy.mock.calls.some(
    ([a, b]) => (sameBytes(a, x) && sameBytes(b, y)) || (sameBytes(a, y) && sameBytes(b, x)),
  );
}

// Strings that can hold anything a client could send, including control characters,
// lone surrogates and very long values.
const textArb = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.string({ unit: 'binary', maxLength: 40 }),
  fc.stringMatching(/^[0-9]{0,14}$/),
  fc.constant(''),
);
const wrongLinkArb = textArb.filter((s) => s !== LINK);
const wrongPinArb = textArb.filter((s) => s !== PIN);

// Headers reject characters outside Latin-1 and control characters, so the setup token is
// drawn from the characters a real token uses.
const headerTokenArb = fc
  .stringMatching(/^[A-Za-z0-9._~+/=-]{1,64}$/)
  .filter((s) => s !== SETUP_TOKEN);

beforeEach(async () => {
  await db.prepare('DELETE FROM owner').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM sessions').run();
  await db.prepare('DELETE FROM rate_limit').run();
  spy.mockClear();
});

describe('login properties (US-21.12)', () => {
  it('sanity: the spy sees the real comparisons of a good login', async () => {
    await seedOwner();
    const owner = await loadOwner(db);
    expect(owner).not.toBeNull();
    if (owner === null) return;
    spy.mockClear();

    const res = await handleLogin(login({ link: LINK, pin: PIN }), makeDeps());
    expect(res.status).toBe(200);
    expect(compared(await sha256(LINK), owner.linkHash)).toBe(true);
    expect(compared(await pbkdf2(PIN, owner.pinSalt, owner.pinIter), owner.pinHash)).toBe(true);
  });

  it('never throws, and every failed login is a bare 401, for arbitrary PIN and link strings', async () => {
    await seedOwner();
    await fc.assert(
      fc.asyncProperty(textArb, textArb, async (link, pin) => {
        fc.pre(link !== LINK || pin !== PIN);
        await resetCase();
        const res = await handleLogin(login({ link, pin }), makeDeps());
        expect(res.status).toBe(401);
        expect(res.headers.get('Set-Cookie')).toBeNull();
        expect(await sessionCount()).toBe(0);
      }),
      { numRuns: RUNS },
    );
  });

  it('gives the same status and body for a wrong link and a wrong PIN', async () => {
    await seedOwner();
    await fc.assert(
      fc.asyncProperty(wrongLinkArb, wrongPinArb, async (badLink, badPin) => {
        await resetCase();
        const deps = makeDeps();
        const wrongLink = await handleLogin(login({ link: badLink, pin: PIN }), deps);
        const wrongPin = await handleLogin(login({ link: LINK, pin: badPin }), deps);
        const bothWrong = await handleLogin(login({ link: badLink, pin: badPin }), deps);

        expect(wrongLink.status).toBe(401);
        expect(wrongPin.status).toBe(401);
        expect(bothWrong.status).toBe(401);

        const body = await wrongLink.text();
        expect(await wrongPin.text()).toBe(body);
        expect(await bothWrong.text()).toBe(body);
        const type = wrongLink.headers.get('Content-Type');
        expect(wrongPin.headers.get('Content-Type')).toBe(type);
        expect(bothWrong.headers.get('Content-Type')).toBe(type);
      }),
      { numRuns: RUNS },
    );
  });

  it('never echoes the presented link or PIN', async () => {
    await seedOwner();
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Za-z0-9]{8,24}$/).filter((s) => s !== LINK),
        fc.stringMatching(/^[0-9]{6,12}$/).filter((s) => s !== PIN),
        async (link, pin) => {
          await resetCase();
          const res = await handleLogin(login({ link, pin }), makeDeps());
          const text = await res.text();
          expect(text).not.toContain(link);
          expect(text).not.toContain(pin);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('never throws for an arbitrary JSON body and answers 400 or 401 with no session', async () => {
    await seedOwner();
    await fc.assert(
      fc.asyncProperty(fc.jsonValue(), async (body) => {
        await resetCase();
        const res = await handleLogin(login(body), makeDeps());
        expect([400, 401]).toContain(res.status);
        expect(res.headers.get('Set-Cookie')).toBeNull();
        expect(await sessionCount()).toBe(0);
      }),
      { numRuns: RUNS },
    );
  });

  it('never throws when link or pin has the wrong type', async () => {
    await seedOwner();
    const odd = fc.oneof(
      fc.constant(null),
      fc.integer(),
      fc.boolean(),
      fc.array(fc.string(), { maxLength: 3 }),
      fc.dictionary(fc.string({ maxLength: 5 }), fc.string({ maxLength: 5 }), { maxKeys: 3 }),
    );
    await fc.assert(
      fc.asyncProperty(odd, odd, async (link, pin) => {
        await resetCase();
        const res = await handleLogin(login({ link, pin }), makeDeps());
        expect([400, 401]).toContain(res.status);
        expect(res.headers.get('Set-Cookie')).toBeNull();
        expect(await sessionCount()).toBe(0);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('secret comparisons use timingSafeEqual (US-21.12)', () => {
  it('compares the presented link hash with the stored link hash on every login', async () => {
    await seedOwner();
    const owner = await loadOwner(db);
    expect(owner).not.toBeNull();
    if (owner === null) return;

    await fc.assert(
      fc.asyncProperty(textArb, textArb, async (link, pin) => {
        await resetCase();
        await handleLogin(login({ link, pin }), makeDeps());
        expect(spy).toHaveBeenCalled();
        expect(compared(await sha256(link), owner.linkHash)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('compares the PBKDF2 output with the stored PIN hash when the link is valid', async () => {
    await seedOwner();
    const owner = await loadOwner(db);
    expect(owner).not.toBeNull();
    if (owner === null) return;

    await fc.assert(
      fc.asyncProperty(textArb, async (pin) => {
        fc.pre(PIN_SHAPE.test(pin));
        await resetCase();
        await handleLogin(login({ link: LINK, pin }), makeDeps());
        const derived = await pbkdf2(pin, owner.pinSalt, owner.pinIter);
        expect(compared(derived, owner.pinHash)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('only ever compares byte arrays, never a string, on a login', async () => {
    await seedOwner();
    await fc.assert(
      fc.asyncProperty(textArb, textArb, async (link, pin) => {
        await resetCase();
        await handleLogin(login({ link, pin }), makeDeps());
        for (const [a, b] of spy.mock.calls) {
          expect(a).toBeInstanceOf(Uint8Array);
          expect(b).toBeInstanceOf(Uint8Array);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('compares a wrong, non-empty setup token through timingSafeEqual and refuses it', async () => {
    await fc.assert(
      fc.asyncProperty(headerTokenArb, async (token) => {
        await resetCase();
        await db.prepare('DELETE FROM owner').run();
        const res = await handleSetup(parsed('/api/owner/setup', { pin: PIN }, token), makeDeps());
        expect(res.status).toBe(401);
        expect(spy).toHaveBeenCalled();
        const owner = await loadOwner(db);
        expect(owner).toBeNull();
      }),
      { numRuns: RUNS },
    );
  });
});
