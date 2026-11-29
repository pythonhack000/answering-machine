// @project worker
// W70 (US-21.8, US-21.9, US-21.10, design 7, design 5.1 `sessions`). Red until W71
// adds `src/worker/session.ts`.
//
// Pins the shape of `session.ts` (W71). Every function takes the database first
// and the clock value as an argument, so the module never reads `Date.now()`.
// A cookie header is the raw `Cookie:` request header value, or `null` when the
// request has none:
//
//   export const SESSION_TTL_MS: number;                 // 12 hours
//   createSession(db, nowMs): Promise<string>
//   verifySession(db, cookieHeader: string | null, nowMs): Promise<boolean>
//   deleteSession(db, cookieHeader: string | null): Promise<void>
//   deleteOtherSessions(db, keepCookieHeader: string | null): Promise<number>
//   clearCookie(): string
//
// `createSession` draws a random 256-bit token (43 base64url characters), stores
// only `SHA-256` of the token string (UTF-8 bytes) with `expires_at = nowMs +
// SESSION_TTL_MS`, and returns the `Set-Cookie` value for `__Host-session`. The
// token appears only in that cookie string. `verifySession` accepts a session
// while `nowMs < expires_at` (the expiry instant itself is expired). A missing
// header, a header without the cookie, an empty value, a value that is not 43
// base64url characters, and an unknown token all give `false` and never throw.
// The cookie name must match exactly: `x__Host-session` and `session` do not
// count. `deleteSession` removes the row of the presented token and is a no-op
// for a missing, malformed or unknown cookie. `deleteOtherSessions` removes
// every row except the presented token's row and returns how many it removed.
// `clearCookie` returns the `Set-Cookie` value that expires the cookie at once.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { sha256 } from '../../src/worker/crypto';
import {
  SESSION_TTL_MS,
  clearCookie,
  createSession,
  deleteOtherSessions,
  deleteSession,
  verifySession,
} from '../../src/worker/session';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('session.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instant.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);

const TTL_MS = 12 * 60 * 60 * 1000;
const COOKIE_NAME = '__Host-session';

interface RawSession {
  token_hash: unknown;
  expires_at: number;
}

// D1 hands a BLOB back as a number array or as an ArrayBuffer, depending on the
// runtime, so the raw reads normalise both.
function toArray(value: unknown): number[] {
  if (Array.isArray(value)) return value.map((n) => Number(n));
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return [];
}

async function rawRows(): Promise<RawSession[]> {
  const result = await db
    .prepare('SELECT token_hash, expires_at FROM sessions ORDER BY expires_at')
    .all<RawSession>();
  return result.results;
}

async function rowCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>();
  return r?.n ?? -1;
}

// The first `name=value` pair of a Set-Cookie string.
function pair(setCookie: string): { name: string; value: string } {
  const first = setCookie.split(';')[0] ?? '';
  const eq = first.indexOf('=');
  return { name: first.slice(0, eq), value: first.slice(eq + 1) };
}

// The attributes after the pair, trimmed, in the order given.
function attributes(setCookie: string): string[] {
  return setCookie
    .split(';')
    .slice(1)
    .map((a) => a.trim());
}

// What a browser sends back for a stored cookie.
function requestHeader(setCookie: string): string {
  const { name, value } = pair(setCookie);
  return `${name}=${value}`;
}

function tokenOf(setCookie: string): string {
  return pair(setCookie).value;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM sessions').run();
});

describe('SESSION_TTL_MS', () => {
  it('is 12 hours', () => {
    expect(SESSION_TTL_MS).toBe(TTL_MS);
  });
});

describe('createSession', () => {
  it('returns a __Host-session cookie with a 256-bit base64url token', async () => {
    const cookie = await createSession(db, T0);

    const { name, value } = pair(cookie);
    expect(name).toBe(COOKIE_NAME);
    expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('sets exactly the attributes HttpOnly, Secure, SameSite=Strict, Path=/ and Max-Age=43200', async () => {
    const cookie = await createSession(db, T0);

    expect([...attributes(cookie)].sort()).toEqual(
      ['HttpOnly', 'Max-Age=43200', 'Path=/', 'SameSite=Strict', 'Secure'].sort(),
    );
  });

  it('meets the __Host- prefix rules: Secure, Path=/ and no Domain', async () => {
    const cookie = await createSession(db, T0);
    const attrs = attributes(cookie);

    expect(attrs).toContain('Secure');
    expect(attrs).toContain('Path=/');
    expect(attrs.some((a) => a.toLowerCase().startsWith('domain'))).toBe(false);
  });

  it('keeps Max-Age equal to the stored lifetime', async () => {
    const cookie = await createSession(db, T0);

    const maxAge = attributes(cookie).find((a) => a.startsWith('Max-Age='));
    expect(Number(maxAge?.slice('Max-Age='.length))).toBe(SESSION_TTL_MS / 1000);
  });

  it('stores one row with the SHA-256 of the token and the expiry', async () => {
    const cookie = await createSession(db, T0);

    const rows = await rawRows();
    expect(rows).toHaveLength(1);
    expect(toArray(rows[0]?.token_hash)).toEqual(Array.from(await sha256(tokenOf(cookie))));
    expect(rows[0]?.expires_at).toBe(T0 + SESSION_TTL_MS);
  });

  it('stores only the hash: the token is in no column of the row', async () => {
    const cookie = await createSession(db, T0);
    const token = tokenOf(cookie);

    const rows = await rawRows();
    const text = JSON.stringify(rows);
    expect(text).not.toContain(token);
    // The stored hash is not the token's own bytes either.
    expect(toArray(rows[0]?.token_hash)).not.toEqual(Array.from(new TextEncoder().encode(token)));
    expect(toArray(rows[0]?.token_hash)).toHaveLength(32);
  });

  it('gives each session a different token and its own row', async () => {
    const a = await createSession(db, T0);
    const b = await createSession(db, T0);

    expect(tokenOf(a)).not.toBe(tokenOf(b));
    expect(await rowCount()).toBe(2);
  });

  it('measures the expiry from the clock it was given', async () => {
    const later = T0 + 90 * 60_000;

    await createSession(db, later);

    expect((await rawRows())[0]?.expires_at).toBe(later + SESSION_TTL_MS);
  });
});

describe('verifySession', () => {
  it('accepts a valid token from the cookie it was given', async () => {
    const cookie = await createSession(db, T0);

    expect(await verifySession(db, requestHeader(cookie), T0 + 1)).toBe(true);
  });

  it('accepts the token among other cookies, in any position', async () => {
    const cookie = await createSession(db, T0);
    const own = requestHeader(cookie);

    expect(await verifySession(db, `a=1; ${own}`, T0)).toBe(true);
    expect(await verifySession(db, `${own}; a=1`, T0)).toBe(true);
    expect(await verifySession(db, `a=1; ${own}; b=2`, T0)).toBe(true);
    expect(await verifySession(db, `a=1;${own};b=2`, T0)).toBe(true);
  });

  it('accepts a session until its expiry instant and rejects it at that instant', async () => {
    const cookie = await createSession(db, T0);
    const header = requestHeader(cookie);

    expect(await verifySession(db, header, T0 + SESSION_TTL_MS - 1)).toBe(true);
    expect(await verifySession(db, header, T0 + SESSION_TTL_MS)).toBe(false);
  });

  it('rejects an expired session long after its expiry', async () => {
    const cookie = await createSession(db, T0);

    expect(await verifySession(db, requestHeader(cookie), T0 + 7 * 86_400_000)).toBe(false);
  });

  it('rejects an unknown token of the right shape', async () => {
    await createSession(db, T0);
    const unknown = `${COOKIE_NAME}=${'A'.repeat(43)}`;

    expect(await verifySession(db, unknown, T0)).toBe(false);
  });

  it('rejects a token that was never created even with no sessions at all', async () => {
    expect(await verifySession(db, `${COOKIE_NAME}=${'B'.repeat(43)}`, T0)).toBe(false);
  });

  it('rejects a token that differs from a valid one by one character', async () => {
    const cookie = await createSession(db, T0);
    const token = tokenOf(cookie);
    const last = token.endsWith('A') ? 'B' : 'A';
    const changed = `${token.slice(0, -1)}${last}`;

    expect(await verifySession(db, `${COOKIE_NAME}=${changed}`, T0)).toBe(false);
  });

  it('rejects a missing header', async () => {
    await createSession(db, T0);

    expect(await verifySession(db, null, T0)).toBe(false);
  });

  it('rejects an empty header and a header without the cookie', async () => {
    await createSession(db, T0);

    expect(await verifySession(db, '', T0)).toBe(false);
    expect(await verifySession(db, '   ', T0)).toBe(false);
    expect(await verifySession(db, 'a=1; b=2', T0)).toBe(false);
  });

  it('rejects an empty cookie value', async () => {
    await createSession(db, T0);

    expect(await verifySession(db, `${COOKIE_NAME}=`, T0)).toBe(false);
    expect(await verifySession(db, `${COOKIE_NAME}`, T0)).toBe(false);
  });

  it('rejects malformed values: wrong length, wrong alphabet, padding, spaces, quotes', async () => {
    const cookie = await createSession(db, T0);
    const token = tokenOf(cookie);

    const malformed = [
      token.slice(0, 42),
      `${token}A`,
      `${token.slice(0, 42)}=`,
      `${token.slice(0, 40)}+/=`,
      `${token.slice(0, 42)}!`,
      `${token.slice(0, 20)} ${token.slice(21)}`,
      `"${token}"`,
      'x',
      '%00',
      '\u0000'.repeat(43),
      'я'.repeat(43),
    ];
    for (const value of malformed) {
      expect(await verifySession(db, `${COOKIE_NAME}=${value}`, T0)).toBe(false);
    }
  });

  it('does not accept the token under another cookie name', async () => {
    const cookie = await createSession(db, T0);
    const token = tokenOf(cookie);

    expect(await verifySession(db, `session=${token}`, T0)).toBe(false);
    expect(await verifySession(db, `x${COOKIE_NAME}=${token}`, T0)).toBe(false);
    expect(await verifySession(db, `${COOKIE_NAME}x=${token}`, T0)).toBe(false);
    expect(await verifySession(db, `${COOKIE_NAME.toLowerCase()}=${token}`, T0)).toBe(false);
  });

  it('never throws on arbitrary header text', async () => {
    const headers = [
      ';;;',
      '=',
      '==',
      `${COOKIE_NAME}==`,
      `${COOKIE_NAME}=;${COOKIE_NAME}=`,
      '\n\r\t',
      'a'.repeat(10_000),
      `${COOKIE_NAME}=${'A'.repeat(10_000)}`,
      '\uD800',
    ];
    for (const header of headers) {
      await expect(verifySession(db, header, T0)).resolves.toBe(false);
    }
  });

  it('does not change any row when it verifies', async () => {
    const cookie = await createSession(db, T0);
    const before = await rawRows();

    await verifySession(db, requestHeader(cookie), T0 + 1);
    await verifySession(db, `${COOKIE_NAME}=${'A'.repeat(43)}`, T0 + 1);

    expect(await rawRows()).toEqual(before);
  });

  it('checks each session on its own expiry', async () => {
    const old = await createSession(db, T0);
    const fresh = await createSession(db, T0 + 6 * 3_600_000);
    const probe = T0 + SESSION_TTL_MS + 1;

    expect(await verifySession(db, requestHeader(old), probe)).toBe(false);
    expect(await verifySession(db, requestHeader(fresh), probe)).toBe(true);
  });
});

describe('deleteSession', () => {
  it('removes the presented session and the next verify fails', async () => {
    const cookie = await createSession(db, T0);
    const header = requestHeader(cookie);

    await deleteSession(db, header);

    expect(await rowCount()).toBe(0);
    expect(await verifySession(db, header, T0)).toBe(false);
  });

  it('removes only the presented session', async () => {
    const a = await createSession(db, T0);
    const b = await createSession(db, T0);

    await deleteSession(db, requestHeader(a));

    expect(await rowCount()).toBe(1);
    expect(await verifySession(db, requestHeader(a), T0)).toBe(false);
    expect(await verifySession(db, requestHeader(b), T0)).toBe(true);
  });

  it('is a no-op for a missing header, a missing cookie and a malformed value', async () => {
    await createSession(db, T0);

    await deleteSession(db, null);
    await deleteSession(db, '');
    await deleteSession(db, 'a=1');
    await deleteSession(db, `${COOKIE_NAME}=`);
    await deleteSession(db, `${COOKIE_NAME}=short`);

    expect(await rowCount()).toBe(1);
  });

  it('is a no-op for an unknown token', async () => {
    await createSession(db, T0);

    await deleteSession(db, `${COOKIE_NAME}=${'C'.repeat(43)}`);

    expect(await rowCount()).toBe(1);
  });

  it('can be repeated', async () => {
    const cookie = await createSession(db, T0);
    const header = requestHeader(cookie);

    await deleteSession(db, header);
    await deleteSession(db, header);

    expect(await rowCount()).toBe(0);
  });
});

describe('deleteOtherSessions', () => {
  it('keeps the presented session and removes the rest', async () => {
    const keep = await createSession(db, T0);
    const other1 = await createSession(db, T0);
    const other2 = await createSession(db, T0 + 1);

    const removed = await deleteOtherSessions(db, requestHeader(keep));

    expect(removed).toBe(2);
    expect(await rowCount()).toBe(1);
    expect(await verifySession(db, requestHeader(keep), T0 + 1)).toBe(true);
    expect(await verifySession(db, requestHeader(other1), T0 + 1)).toBe(false);
    expect(await verifySession(db, requestHeader(other2), T0 + 1)).toBe(false);
  });

  it('removes nothing and reports 0 when the presented session is the only one', async () => {
    const keep = await createSession(db, T0);

    const removed = await deleteOtherSessions(db, requestHeader(keep));

    expect(removed).toBe(0);
    expect(await rowCount()).toBe(1);
  });

  it('removes expired other sessions too', async () => {
    const old = await createSession(db, T0 - 2 * SESSION_TTL_MS);
    const keep = await createSession(db, T0);

    const removed = await deleteOtherSessions(db, requestHeader(keep));

    expect(removed).toBe(1);
    expect(await verifySession(db, requestHeader(old), T0)).toBe(false);
    expect(await verifySession(db, requestHeader(keep), T0)).toBe(true);
  });

  it('works on an empty table', async () => {
    const removed = await deleteOtherSessions(db, `${COOKIE_NAME}=${'D'.repeat(43)}`);

    expect(removed).toBe(0);
    expect(await rowCount()).toBe(0);
  });

  it('leaves the kept row unchanged', async () => {
    const keep = await createSession(db, T0);
    await createSession(db, T0);
    const keepHash = await sha256(tokenOf(keep));

    await deleteOtherSessions(db, requestHeader(keep));

    const rows = await rawRows();
    expect(rows).toHaveLength(1);
    expect(toArray(rows[0]?.token_hash)).toEqual(Array.from(keepHash));
    expect(rows[0]?.expires_at).toBe(T0 + SESSION_TTL_MS);
  });
});

describe('clearCookie', () => {
  it('names the same cookie with an empty value', () => {
    const { name, value } = pair(clearCookie());

    expect(name).toBe(COOKIE_NAME);
    expect(value).toBe('');
  });

  it('expires at once and keeps the other attributes, so the browser replaces the cookie', () => {
    const attrs = attributes(clearCookie());

    expect([...attrs].sort()).toEqual(
      ['HttpOnly', 'Max-Age=0', 'Path=/', 'SameSite=Strict', 'Secure'].sort(),
    );
    expect(attrs.some((a) => a.toLowerCase().startsWith('domain'))).toBe(false);
  });

  it('is the same on every call', () => {
    expect(clearCookie()).toBe(clearCookie());
  });

  it('does not touch the database', async () => {
    await createSession(db, T0);

    clearCookie();

    expect(await rowCount()).toBe(1);
  });
});
