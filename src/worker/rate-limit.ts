// Per-IP fixed-window rate limits (US-06, design 3, D8, D9). The counters live in
// the D1 table `rate_limit`. They hold a salted IP hash, a window start and a
// count, and nothing that links them to a call, a track or a device.

import { hmac } from './crypto';

export type BucketName =
  | 'call_start'
  | 'call_turn'
  | 'call_event'
  | 'call_tts'
  | 'check_message'
  | 'owner_login'
  | 'owner_api'
  | 'setup'
  | 'pin_global';

export interface BucketLimit {
  readonly limit: number;
  readonly windowMs: number;
}

// Every window is one hour or less, so the daily cron can prune windows older
// than 2 h (US-06.8, design 10). `pin_global` is the D9 counter: 20 link-valid
// PIN failures per 15 minutes, then all logins get 429 until the window ends.
export const LIMITS: Readonly<Record<BucketName, BucketLimit>> = {
  call_start: { limit: 10, windowMs: 3_600_000 },
  call_turn: { limit: 90, windowMs: 600_000 },
  call_event: { limit: 240, windowMs: 600_000 },
  // One line per machine turn plus the greeting, so 40 a minute is far above a real call.
  // It bounds Neuron spend from a looping client on cache misses.
  call_tts: { limit: 40, windowMs: 60_000 },
  check_message: { limit: 10, windowMs: 3_600_000 },
  owner_login: { limit: 5, windowMs: 900_000 },
  owner_api: { limit: 300, windowMs: 600_000 },
  setup: { limit: 5, windowMs: 3_600_000 },
  pin_global: { limit: 20, windowMs: 900_000 },
};

export interface HitResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly retryAfterSec: number;
}

/** Start of the fixed window that contains `nowMs`. */
export function windowStart(nowMs: number, windowMs: number): number {
  return nowMs - (nowMs % windowMs);
}

// A request without `CF-Connecting-IP` hashes this fixed text, so all such
// requests share one counter and the missing header is no way round the limit
// (US-06.2). It is not a valid IP, so it cannot equal the key of a real visitor.
const MISSING_IP = 'missing-cf-connecting-ip';

/** HMAC-SHA-256(IP_SALT, ip). The raw IP is never stored or logged. */
export function ipKey(ip: string | null, salt: Uint8Array): Promise<Uint8Array> {
  return hmac(salt, ip ?? MISSING_IP);
}

interface CountRow {
  readonly count: number;
}

/**
 * Counts one request in the bucket's current window with a single atomic upsert.
 * A D1 failure rejects: the limiter never fails open (US-06.9). The caller maps
 * the rejection to 503 for AI routes and 500 otherwise.
 */
export async function hit(
  db: D1Database,
  bucket: BucketName,
  keyHash: Uint8Array,
  nowMs: number,
): Promise<HitResult> {
  const { limit, windowMs } = LIMITS[bucket];
  const start = windowStart(nowMs, windowMs);
  // D1 takes an ArrayBuffer for a BLOB. Copy so a subarray view binds only its own bytes.
  const keyBuffer = keyHash.slice().buffer;

  const row = await db
    .prepare(
      'INSERT INTO rate_limit (bucket, key_hash, window_start, count) VALUES (?, ?, ?, 1) ' +
        'ON CONFLICT (bucket, key_hash, window_start) DO UPDATE SET count = count + 1 ' +
        'RETURNING count',
    )
    .bind(bucket, keyBuffer, start)
    .first<CountRow>();

  if (row === null || typeof row.count !== 'number') {
    // Programmer or platform error. Reject instead of letting the request through.
    throw new Error('rate_limit: upsert returned no count');
  }

  // Never 0: nowMs is inside the window, so at least 1 ms is left, which rounds up to 1 s.
  const retryAfterSec = Math.max(1, Math.ceil((start + windowMs - nowMs) / 1000));
  return { allowed: row.count <= limit, count: row.count, retryAfterSec };
}
