// `GET /d/<token>` (US-01.3, worker-api design 4.2, D14). Returns the deck HTML from the
// `ASSETS` binding. The token in the path is not checked here: it is checked at login
// (US-21), so any `/d/<anything>` gives the same page. This is the only `fetch(` under
// `src/worker/` and it goes to the binding, never to a network host (US-32.5).

import { apiError, withSecurityHeaders } from '../http';
import type { Deps } from '../env';
import type { ParsedRequest } from '../router';

const DECK_PATH = '/deck';
const DEFAULT_TYPE = 'text/html; charset=utf-8';
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

function fail(): Response {
  return withSecurityHeaders(apiError('internal'), true);
}

function notAllowed(): Response {
  const base = apiError('bad_request');
  const res = new Response(base.body, {
    status: 405,
    headers: { 'Content-Type': 'application/json', Allow: 'GET' },
  });
  return withSecurityHeaders(res, true);
}

// A fresh request with no headers: the caller's cookie, query and token never reach ASSETS.
// `redirect: 'manual'` lets this handler follow a redirect itself, once (D14).
function ask(assets: Fetcher, url: URL): Promise<Response> {
  return assets.fetch(new Request(url.toString(), { method: 'GET', redirect: 'manual' }));
}

export async function handleDeckPage(req: ParsedRequest, deps: Deps): Promise<Response> {
  if (req.request.method !== 'GET') return notAllowed();

  try {
    const first = new URL(DECK_PATH, deps.origin);
    let res = await ask(deps.assets, first);

    if (REDIRECTS.has(res.status)) {
      const location = res.headers.get('Location');
      await res.body?.cancel();
      if (location === null || location === '') return fail();
      const next = new URL(location, first);
      // Only a path on our own origin is followed.
      if (next.origin !== first.origin) return fail();
      res = await ask(deps.assets, next);
    }

    if (res.status !== 200) {
      await res.body?.cancel();
      return fail();
    }

    const page = new Response(res.body, {
      status: 200,
      headers: { 'Content-Type': res.headers.get('Content-Type') ?? DEFAULT_TYPE },
    });
    return withSecurityHeaders(page, false);
  } catch {
    // The error text is never echoed (US-02.6).
    return fail();
  }
}
