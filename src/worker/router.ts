// Route table matching and the request pipeline (design 2, US-02, US-03, US-06.5).
// The router takes its route table as an argument, so tests use stub routes and
// `routes/index.ts` builds the real one. The function it returns never rejects.

import type { Deps } from './env';
import { apiError, audioContentType, originAllowed, readBodyLimited, readJsonBody, withSecurityHeaders } from './http';
import { hit, ipKey, type BucketName } from './rate-limit';
import { verifySession } from './session';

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
