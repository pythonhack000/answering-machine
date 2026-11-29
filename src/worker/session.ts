// Owner sessions (US-21.8 to 21.10, design 7). Only the SHA-256 of the session
// token is stored. The token itself exists only in the Set-Cookie string.
// The clock comes in as an argument, so this module never reads it.

import { randomToken, sha256 } from './crypto';

export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const COOKIE_NAME = '__Host-session';
const TOKEN_BYTES = 32;
// 32 random bytes as base64url without padding.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// D1 takes an ArrayBuffer for a BLOB. Copy so a subarray view binds only its own bytes.
function toBlob(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

// Reads the session token from a raw `Cookie:` header. The name must match
// exactly. Returns null for anything that is not a well-formed token.
function tokenFromHeader(cookieHeader: string | null): string | null {
  if (cookieHeader === null) return null;
  for (const part of cookieHeader.split(';')) {
    const piece = part.trim();
    const eq = piece.indexOf('=');
    if (eq === -1) continue;
    if (piece.slice(0, eq) !== COOKIE_NAME) continue;
    const value = piece.slice(eq + 1);
    return TOKEN_PATTERN.test(value) ? value : null;
  }
  return null;
}

// The attributes are fixed by the `__Host-` prefix rules: Secure, Path=/, no Domain.
function cookie(value: string, maxAgeSec: number): string {
  return `${COOKIE_NAME}=${value}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}`;
}

export async function createSession(db: D1Database, nowMs: number): Promise<string> {
  const token = randomToken(TOKEN_BYTES);
  const hash = await sha256(token);
  await db
    .prepare('INSERT INTO sessions (token_hash, expires_at) VALUES (?, ?)')
    .bind(toBlob(hash), nowMs + SESSION_TTL_MS)
    .run();
  return cookie(token, SESSION_TTL_MS / 1000);
}

export async function verifySession(
  db: D1Database,
  cookieHeader: string | null,
  nowMs: number,
): Promise<boolean> {
  const token = tokenFromHeader(cookieHeader);
  if (token === null) return false;
  const hash = await sha256(token);
  const row = await db
    .prepare('SELECT expires_at FROM sessions WHERE token_hash = ?')
    .bind(toBlob(hash))
    .first<{ expires_at: number }>();
  return row !== null && nowMs < row.expires_at;
}

export async function deleteSession(db: D1Database, cookieHeader: string | null): Promise<void> {
  const token = tokenFromHeader(cookieHeader);
  if (token === null) return;
  const hash = await sha256(token);
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(toBlob(hash)).run();
}

// Removes every session except the presented one and returns how many went.
// With no valid presented token nothing is kept, so every row goes.
export async function deleteOtherSessions(
  db: D1Database,
  keepCookieHeader: string | null,
): Promise<number> {
  const token = tokenFromHeader(keepCookieHeader);
  const result =
    token === null
      ? await db.prepare('DELETE FROM sessions').run()
      : await db
          .prepare('DELETE FROM sessions WHERE token_hash != ?')
          .bind(toBlob(await sha256(token)))
          .run();
  return result.meta.changes;
}

export function clearCookie(): string {
  return cookie('', 0);
}
