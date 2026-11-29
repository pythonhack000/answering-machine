// Route table matching and the request pipeline (design 2, US-02, US-03, US-06.5).
// The router takes its route table as an argument, so tests use stub routes and
// `routes/index.ts` builds the real one. The function it returns never rejects.

import { buildStepContext, seedFromRandom } from './call/context';
import { drive } from './call/drive';
import { finishCall, settleCall, type FinishOutcome } from './call/finalize';
import { withCall } from './call/load';
import type { Deps } from './env';
import { apiError, audioContentType, originAllowed, readBodyLimited, readJsonBody, withSecurityHeaders } from './http';
import { hit, ipKey, type BucketName } from './rate-limit';
import { verifySession } from './session';
import { validateCallEventRequest, validateTurnHeaders } from './validate';

export interface ParsedRequest {
  readonly request: Request; // the original, for headers
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>; // ':id' -> params.id
  // json: the parsed value. audio: Uint8Array. none: null.
  readonly body: unknown;
}

export interface Route {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly pattern: string; // '/api/owner/tracks/:id'
  // 'call-token' and 'setup' are checked by the handler, not by the router.
  readonly auth: 'none' | 'call-token' | 'session' | 'setup';
  readonly body: 'none' | 'json' | 'audio';
  readonly maxBytes: number;
  readonly bucket: BucketName | null; // null: no rate-limit write
  readonly handler: (req: ParsedRequest, deps: Deps) => Promise<Response>;
}

// Matches a path against a pattern segment by segment. Returns the parameters,
// or null when the path does not match. A malformed percent escape never matches.
function matchPattern(pattern: string, pathname: string): Record<string, string> | null {
  const want = pattern.split('/');
  const got = pathname.split('/');
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i += 1) {
    const w = want[i];
    const g = got[i];
    if (w === undefined || g === undefined) return null;
    if (w.startsWith(':')) {
      if (g === '') return null;
      try {
        params[w.slice(1)] = decodeURIComponent(g);
      } catch {
        return null;
      }
    } else if (w !== g) {
      return null;
    }
  }
  return params;
}

function isJsonType(header: string | null): boolean {
  if (header === null) return false;
  return (header.split(';')[0] ?? '').trim().toLowerCase() === 'application/json';
}

// Digits only, so "-1", "1e3" and "0x10" are rejected as missing.
function declaredLength(header: string | null): number | null {
  if (header === null || !/^\d{1,15}$/.test(header.trim())) return null;
  return Number(header.trim());
}

// Reads the call token and seq of a call request that is over its limit. The body of a
// turn is audio and is never read here. The event body was already capped by the
// Content-Length gate, so reading it costs no AI call and no more than 4 KiB.
async function limitedCallIds(
  request: Request,
  bucket: 'call_turn' | 'call_event',
): Promise<{ token: string; seq: number } | null> {
  if (bucket === 'call_turn') {
    const h = new Headers(request.headers);
    h.set('X-Audio-Ms', '0'); // only the token and seq matter here
    const v = validateTurnHeaders(h);
    return v.ok ? { token: v.value.token, seq: v.value.seq } : null;
  }
  const body = await readJsonBody(request, 4096);
  if (!body.ok) return null;
  const v = validateCallEventRequest(body.value, request.headers.get('X-Call-Token'));
  return v.ok ? { token: v.value.token, seq: v.value.seq } : null;
}

// Best effort: nothing here may change the 429 the caller gets. The `rate_limited` event
// ends the call with an UNCLASSIFIED brief (no model call, token dead). Nothing is logged
// beyond the shared 'unhandled' path, because errors may hold caller text.
async function endLimitedCall(
  request: Request,
  bucket: 'call_turn' | 'call_event',
  deps: Deps,
): Promise<void> {
  try {
    const ids = await limitedCallIds(request, bucket);
    if (ids === null) return;
    const nowMs = deps.now();
    const done = await withCall<FinishOutcome>(deps, ids.token, ids.seq, async (call) => {
      const ctx = buildStepContext(call.ctx, nowMs, seedFromRandom(deps.random));
      const d = await drive(deps, call, ctx, [{ tag: 'rate_limited' }]);
      const work = await finishCall(deps, call, d);
      return { save: work.save, value: work.value };
    });
    if (done.ok) await settleCall(deps, done.value);
  } catch {
    // The limiter answer still stands.
  }
}

export function createRouter(
  routes: readonly Route[],
): (request: Request, deps: Deps) => Promise<Response> {
  async function pipeline(request: Request, deps: Deps): Promise<Response> {
    const url = new URL(request.url);

    // 1 and 2. Path, then method.
    const candidates: Array<{ route: Route; params: Record<string, string> }> = [];
    for (const route of routes) {
      const params = matchPattern(route.pattern, url.pathname);
      if (params !== null) candidates.push({ route, params });
    }
    if (candidates.length === 0) return apiError('not_found');
    const match = candidates.find((c) => c.route.method === request.method);
    if (match === undefined) {
      const res = apiError('bad_request');
      const allowed = [...new Set(candidates.map((c) => c.route.method))].join(', ');
      const out = new Response(res.body, { status: 405, headers: res.headers });
      out.headers.set('Allow', allowed);
      return out;
    }
    const { route, params } = match;

    // 3. Origin.
    if (!originAllowed(request, deps.origin)) return apiError('forbidden');

    // 4 and 5. Content-Type, then Content-Length, before any body byte is read.
    if (route.body === 'json' && !isJsonType(request.headers.get('Content-Type'))) {
      return apiError('unsupported_media_type');
    }
    if (route.body === 'audio' && audioContentType(request.headers.get('Content-Type')) === null) {
      return apiError('unsupported_media_type');
    }
    if (route.body !== 'none') {
      const length = declaredLength(request.headers.get('Content-Length'));
      if (length === null || length > route.maxBytes) return apiError('payload_too_large');
    }

    // 6. Rate limit, before the body and the handler. It never fails open.
    if (route.bucket !== null) {
      if (deps.secrets === null) return apiError('internal');
      const key = await ipKey(request.headers.get('CF-Connecting-IP'), deps.secrets.ipSalt);
      const result = await hit(deps.db, route.bucket, key, deps.now());
      if (!result.allowed) {
        // US-06.6: a live call over its limit ends through the core, once. The answer is
        // 429 either way, so a dead token or a lost race changes nothing for the caller.
        if (route.bucket === 'call_turn' || route.bucket === 'call_event') {
          await endLimitedCall(request, route.bucket, deps);
        }
        const res = apiError('rate_limited');
        res.headers.set('Retry-After', String(result.retryAfterSec));
        return res;
      }
    }

    // 7. Session.
    if (route.auth === 'session') {
      const ok = await verifySession(deps.db, request.headers.get('Cookie'), deps.now());
      if (!ok) return apiError('unauthorized');
    }

    // 8. Body.
    let body: unknown = null;
    if (route.body === 'json') {
      const parsed = await readJsonBody(request, route.maxBytes);
      if (!parsed.ok) return apiError(parsed.error);
      body = parsed.value;
    } else if (route.body === 'audio') {
      const bytes = await readBodyLimited(request, route.maxBytes);
      if (!bytes.ok) return apiError(bytes.error);
      body = bytes.value;
    }

    // 9. Handler.
    // Awaited here so a rejection is handled inside the pipeline's own
    // promise chain and the outer catch turns it into a 500.
    return await route.handler({ request, url, params, body }, deps);
  }

  return async (request, deps) => {
    let isApi = true;
    try {
      isApi = new URL(request.url).pathname.startsWith('/api/');
      const response = await pipeline(request, deps);
      return withSecurityHeaders(response, isApi);
    } catch {
      // Nothing from the error is logged or returned: it may hold caller text.
      try {
        deps.log('unhandled');
      } catch {
        // A broken logger must not turn a 500 into a rejection.
      }
      return withSecurityHeaders(apiError('internal'), isApi);
    }
  };
}
