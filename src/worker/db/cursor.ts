// List cursor for GET /api/owner/tracks (US-22.2, worker-api design 4.2).
//
// The cursor is base64url (no padding) of `${createdAt}:${id}`. It is opaque to the deck and
// validated on the way back in, because the client controls it. A bad cursor is `bad_request`,
// which the list route turns into a 400. `decodeCursor` never throws.

import type { Result } from '../../core';

export interface Cursor {
  readonly createdAt: number;
  readonly id: string;
}

const ALPHABET = /^[A-Za-z0-9_-]+$/;
const TEXT_SHAPE = /^(\d{1,17}):([A-Za-z0-9_-]{22})$/;

// The format allows 16 digits (9 999 999 999 999 999). That literal is not exactly
// representable as a double and prints as 10000000000000000, so the check is on the
// value rather than the digit count: 17 digits are accepted only up to this number.
const MAX_CREATED_AT = 9_999_999_999_999_999;

function toBase64Url(text: string): string {
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function encodeCursor(createdAt: number, id: string): string {
  return toBase64Url(`${createdAt}:${id}`);
}

export function decodeCursor(cursor: string): Result<Cursor, 'bad_request'> {
  const bad = { ok: false, error: 'bad_request' } as const;
  if (typeof cursor !== 'string' || !ALPHABET.test(cursor)) return bad;

  let text: string;
  try {
    const std = cursor.replace(/-/g, '+').replace(/_/g, '/');
    text = atob(std + '='.repeat((4 - (std.length % 4)) % 4));
  } catch {
    return bad;
  }

  const m = TEXT_SHAPE.exec(text);
  if (m === null) return bad;
  const createdAt = Number(m[1]);
  const id = m[2];
  if (id === undefined || createdAt > MAX_CREATED_AT) return bad;
  return { ok: true, value: { createdAt, id } };
}
