// Owner setup, login, logout and credential changes (US-21, US-31.1, design 7, D9).
// Handlers take a `ParsedRequest` and `Deps`. The router has already checked the session
// for logout, pin and link, and has read and parsed the JSON body.

import type { DeckLinkResponse, LoginResponse } from '../../shared/api';
import { b64urlEncode, pbkdf2, sha256, timingSafeEqual } from '../crypto';
import { loadOwner, insertOwnerIfNone, replaceLink, replacePin } from '../db/owner';
import type { OwnerRecord } from '../db/owner';
import { insertDefaults } from '../db/settings';
import type { Deps, Secrets } from '../env';
import { apiError, json } from '../http';
import { LIMITS, hit, ipKey, windowStart } from '../rate-limit';
import type { BucketName } from '../rate-limit';
import type { ParsedRequest } from '../router';
import { clearCookie, createSession, deleteOtherSessions, deleteSession } from '../session';
import { validatePin, validateSetupRequest } from '../validate';

// The Workers Web Crypto cap is 100 000. 50 000 is the starting value until the smoke script
// (W148) measures PBKDF2 CPU on the Free plan (O-6). The count used is stored in `owner.pin_iter`,
// so raising this later still verifies old hashes.
export const PIN_ITERATIONS = 50_000;

// D9: one `pin_global` counter. Equal to LIMITS.pin_global.limit.
export const GLOBAL_PIN_FAILS = 20;

const SALT_BYTES = 16;
const LINK_BYTES = 32; // 256-bit deck link token, 43 characters of base64url

// Derived against when the presented PIN is malformed, so a malformed PIN costs the same
// as a well-formed one and the response never tells a prober which field was well formed.
const PLACEHOLDER_PIN = '000000';

// Fixed text for the global counter's key. It is not a valid IP, so it cannot collide with a visitor.
const GLOBAL_KEY_TEXT = 'pin-global';

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// US-31.1: a missing or weak salt is 503, with the fixed `internal` body. `apiError('internal')`
// alone would be 500.
function saltsUnavailable(): Response {
  const base = apiError('internal');
  return new Response(base.body, { status: 503, headers: base.headers });
}

function rateLimited(retryAfterSec: number): Response {
  const res = apiError('rate_limited');
  res.headers.set('Retry-After', String(retryAfterSec));
  return res;
}

function secondsLeft(nowMs: number, windowMs: number): number {
  return Math.max(1, Math.ceil((windowStart(nowMs, windowMs) + windowMs - nowMs) / 1000));
}

// Reads a counter without counting. `hit` only increments, and the lock checks must not.
async function peek(
  db: D1Database,
  bucket: BucketName,
  key: Uint8Array,
  nowMs: number,
): Promise<number> {
  const row = await db
    .prepare('SELECT count FROM rate_limit WHERE bucket = ? AND key_hash = ? AND window_start = ?')
    .bind(bucket, key.slice().buffer, windowStart(nowMs, LIMITS[bucket].windowMs))
    .first<{ count: number }>();
  return row === null ? 0 : row.count;
}

function newLink(deps: Deps): { readonly token: string; readonly response: DeckLinkResponse } {
  const token = b64urlEncode(deps.random(LINK_BYTES));
  const deckPath = `/d/${token}`;
  return { token, response: { deckPath, deckUrl: `${deps.origin}${deckPath}` } };
}

function sessionCookieHeader(request: Request): string | null {
  return request.headers.get('Cookie');
}

// ---------------------------------------------------------------------------
// Failure counting shared by login and the two credential changes
// ---------------------------------------------------------------------------

interface Gate {
  readonly ipKeyHash: Uint8Array;
  readonly globalKeyHash: Uint8Array;
}

async function makeGate(req: ParsedRequest, secrets: Secrets): Promise<Gate> {
  return {
    ipKeyHash: await ipKey(req.request.headers.get('CF-Connecting-IP'), secrets.ipSalt),
    globalKeyHash: await ipKey(GLOBAL_KEY_TEXT, secrets.ipSalt),
  };
}

// A response when this IP or every login is locked, else null. Runs before any PBKDF2,
// so a locked client cannot make the Worker spend CPU.
async function lockedResponse(deps: Deps, gate: Gate): Promise<Response | null> {
  const now = deps.now();
  const globalCount = await peek(deps.db, 'pin_global', gate.globalKeyHash, now);
  if (globalCount >= GLOBAL_PIN_FAILS) return rateLimited(secondsLeft(now, LIMITS.pin_global.windowMs));
  const ipCount = await peek(deps.db, 'owner_login', gate.ipKeyHash, now);
  if (ipCount >= LIMITS.owner_login.limit) {
    return rateLimited(secondsLeft(now, LIMITS.owner_login.windowMs));
  }
  return null;
}

// Counts one failure. A wrong link counts per IP only, so a stranger cannot lock the owner out (D9).
async function recordFailure(deps: Deps, gate: Gate, linkWasValid: boolean): Promise<Response> {
  const now = deps.now();
  const ip = await hit(deps.db, 'owner_login', gate.ipKeyHash, now);
  if (linkWasValid) await hit(deps.db, 'pin_global', gate.globalKeyHash, now);
  return ip.allowed ? apiError('unauthorized') : rateLimited(ip.retryAfterSec);
}

// PBKDF2 with the stored salt and iteration count, compared in constant time.
// Always derives and always compares, whatever the shape of `pin`.
async function pinMatches(owner: OwnerRecord, pin: string): Promise<boolean> {
  const shaped = validatePin(pin).ok;
  const derived = await pbkdf2(shaped ? pin : PLACEHOLDER_PIN, owner.pinSalt, owner.pinIter);
  const equal = timingSafeEqual(derived, owner.pinHash);
  return shaped && equal;
}

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

export async function handleSetup(req: ParsedRequest, deps: Deps): Promise<Response> {
  const secrets = deps.secrets;
  if (secrets === null) return saltsUnavailable();

  // The token is checked before the PIN, so a stranger learns nothing about the PIN rules.
  // Both sides are hashed so the compare has equal lengths and the token length does not leak.
  const presented = req.request.headers.get('X-Setup-Token') ?? '';
  const [presentedHash, expectedHash] = await Promise.all([sha256(presented), sha256(secrets.setupToken)]);
  const same = timingSafeEqual(presentedHash, expectedHash);
  // An unset secret is the empty string. It never matches, not even an empty or missing header.
  if (!same || secrets.setupToken === '' || presented === '') return apiError('unauthorized');

  const parsed = validateSetupRequest(req.body);
  if (!parsed.ok) return apiError('bad_request');

  const now = deps.now();
  const pinSalt = deps.random(SALT_BYTES);
  const pinHash = await pbkdf2(parsed.value.pin, pinSalt, PIN_ITERATIONS);
  const link = newLink(deps);
  const linkHash = await sha256(link.token);

  // One INSERT ... WHERE NOT EXISTS, so two simultaneous setups produce one owner.
  const outcome = await insertOwnerIfNone(
    deps.db,
    { pinHash, pinSalt, pinIter: PIN_ITERATIONS, linkHash },
    now,
  );
  if (outcome === 'exists') return apiError('setup_closed');

  await insertDefaults(deps.db, now);
  return json(link.response, 201);
}

// ---------------------------------------------------------------------------
// Login and logout
// ---------------------------------------------------------------------------

export async function handleLogin(req: ParsedRequest, deps: Deps): Promise<Response> {
  const secrets = deps.secrets;
  if (secrets === null) return saltsUnavailable();

  const body = req.body;
  if (!isRecord(body)) return apiError('bad_request');
  const link = body['link'];
  const pin = body['pin'];
  if (typeof link !== 'string' || typeof pin !== 'string') return apiError('bad_request');

  const gate = await makeGate(req, secrets);
  const locked = await lockedResponse(deps, gate);
  if (locked !== null) return locked;

  const owner = await loadOwner(deps.db);
  if (owner === null) return recordFailure(deps, gate, false);

  // The link is checked first. A wrong link answers like a wrong PIN, and a PBKDF2 still runs
  // so both take similar time.
  const linkOk = timingSafeEqual(await sha256(link), owner.linkHash);
  const pinOk = await pinMatches(owner, pin);
  if (!linkOk) return recordFailure(deps, gate, false);
  if (!pinOk) return recordFailure(deps, gate, true);

  const res = json({ ok: true } satisfies LoginResponse);
  res.headers.set('Set-Cookie', await createSession(deps.db, deps.now()));
  return res;
}

export async function handleLogout(req: ParsedRequest, deps: Deps): Promise<Response> {
  await deleteSession(deps.db, sessionCookieHeader(req.request));
  return new Response(null, { status: 204, headers: { 'Set-Cookie': clearCookie() } });
}

// ---------------------------------------------------------------------------
// Credential changes (session already checked by the router)
// ---------------------------------------------------------------------------

// Checks the current PIN for the two change routes. Failures count like login failures,
// so a stolen session cannot be used to guess the PIN. Returns the owner or a response.
async function verifyCurrentPin(
  req: ParsedRequest,
  deps: Deps,
  secrets: Secrets,
  pin: string,
): Promise<OwnerRecord | Response> {
  const gate = await makeGate(req, secrets);
  const locked = await lockedResponse(deps, gate);
  if (locked !== null) return locked;

  const owner = await loadOwner(deps.db);
  if (owner === null) return apiError('unauthorized');
  if (await pinMatches(owner, pin)) return owner;

  const failure = await recordFailure(deps, gate, true);
  // 401 means "show the login screen" for the deck, so a wrong PIN here is a 403.
  return failure.status === 429 ? failure : apiError('forbidden');
}

export async function handleChangePin(req: ParsedRequest, deps: Deps): Promise<Response> {
  const secrets = deps.secrets;
  if (secrets === null) return saltsUnavailable();

  const body = req.body;
  if (!isRecord(body)) return apiError('bad_request');
  const oldPin = body['oldPin'];
  const newPin = validatePin(body['newPin']);
  if (typeof oldPin !== 'string' || !newPin.ok) return apiError('bad_request');

  const verified = await verifyCurrentPin(req, deps, secrets, oldPin);
  if (verified instanceof Response) return verified;

  const pinSalt = deps.random(SALT_BYTES);
  const pinHash = await pbkdf2(newPin.value, pinSalt, PIN_ITERATIONS);
  await replacePin(deps.db, { pinHash, pinSalt, pinIter: PIN_ITERATIONS });
  await deleteOtherSessions(deps.db, sessionCookieHeader(req.request));
  return new Response(null, { status: 204 });
}

export async function handleChangeLink(req: ParsedRequest, deps: Deps): Promise<Response> {
  const secrets = deps.secrets;
  if (secrets === null) return saltsUnavailable();

  const body = req.body;
  if (!isRecord(body)) return apiError('bad_request');
  const pin = body['pin'];
  if (typeof pin !== 'string') return apiError('bad_request');

  const verified = await verifyCurrentPin(req, deps, secrets, pin);
  if (verified instanceof Response) return verified;

  const link = newLink(deps);
  await replaceLink(deps.db, await sha256(link.token));
  // Every session goes, the presented one too: nothing is kept without a valid token to keep.
  await deleteOtherSessions(deps.db, null);
  return json(link.response);
}
