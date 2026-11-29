// HTTP plumbing for the Worker (US-02, US-03, design 2). Pure functions over
// Request and Response, no I/O of their own. Error bodies are fixed per code, so
// nothing from a request, a model or SQL is ever echoed.

import type { Result } from '../core/index';
import type { ApiError, ErrorCode } from '../shared/api';

const STATUS: Readonly<Record<ErrorCode, number>> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  busy: 409,
  stale: 409,
  setup_closed: 409,
  not_live: 409,
  payload_too_large: 413,
  audio_too_long: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  ai_unavailable: 503,
  internal: 500,
};

// One fixed message per code (US-02.6). Plain text, no markup.
const MESSAGE: Readonly<Record<ErrorCode, string>> = {
  bad_request: 'The request is not valid.',
  unauthorized: 'Not signed in.',
  forbidden: 'Not allowed.',
  not_found: 'Not found.',
  busy: 'The call is busy. Try again.',
  stale: 'The call state is out of date.',
  setup_closed: 'Setup is already done.',
  not_live: 'The call is not live.',
  payload_too_large: 'The request is too large.',
  audio_too_long: 'The audio is too long.',
  unsupported_media_type: 'Unsupported content type.',
  rate_limited: 'Too many requests.',
  ai_unavailable: 'The machine is out of tape for now.',
  internal: 'Something went wrong.',
};

function isErrorCode(x: unknown): x is ErrorCode {
  return typeof x === 'string' && Object.prototype.hasOwnProperty.call(STATUS, x);
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// An unknown code (a hostile cast) becomes 500 `internal`, never an echo.
export function apiError(code: ErrorCode): Response {
  const safe: ErrorCode = isErrorCode(code) ? code : 'internal';
  const body: ApiError = { error: { code: safe, message: MESSAGE[safe] } };
  return json(body, STATUS[safe]);
}

// Reads the stream chunk by chunk and cancels it once the running total passes
// the cap. Content-Length is never trusted: a client can lie about it.
export async function readBodyLimited(
  request: Request,
  maxBytes: number,
): Promise<Result<Uint8Array, 'payload_too_large'>> {
  const body = request.body;
  if (body === null) return { ok: true, value: new Uint8Array(0) };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { ok: false, error: 'payload_too_large' };
    }
    chunks.push(value);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, value: out };
}

// Bounded read, strict UTF-8, then JSON.parse. Schema checks belong to validate.ts.
export async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<Result<unknown, 'payload_too_large' | 'bad_request'>> {
  const bytes = await readBodyLimited(request, maxBytes);
  if (!bytes.ok) return bytes;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.value);
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, error: 'bad_request' };
  }
}

const AUDIO_TYPES: ReadonlySet<string> = new Set(['audio/webm', 'audio/mp4', 'audio/ogg', 'audio/mpeg']);

// Returns the bare media type when it is one of the four audio types of
// US-02.3 (parameters such as `;codecs=opus` are allowed and dropped), else null.
export function audioContentType(header: string | null): string | null {
  if (header === null) return null;
  const base = (header.split(';')[0] ?? '').trim().toLowerCase();
  return AUDIO_TYPES.has(base) ? base : null;
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

// Copies the response into fresh headers because a Response from another
// source can have immutable ones. Adds no CORS header and no cookie.
export function withSecurityHeaders(response: Response, isApi: boolean): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Permissions-Policy', 'microphone=(self), camera=(), geolocation=(), payment=()');
  if (isApi) headers.set('Cache-Control', 'no-store');
  const type = headers.get('Content-Type');
  if (type !== null && type.trim().toLowerCase().startsWith('text/html')) {
    headers.set('Content-Security-Policy', CSP);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// US-03.4. A missing Origin is allowed (same-origin fetches and non-browser
// clients). A present Origin must equal ours exactly, including "null".
export function originAllowed(request: Request, ownOrigin: string): boolean {
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  const origin = request.headers.get('Origin');
  return origin === null || origin === ownOrigin;
}
