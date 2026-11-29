// @project core
import { describe, expect, it } from 'vitest';
import type { Deps } from '../../src/worker/env';
import { handleDeckPage } from '../../src/worker/routes/deck-page';
import type { ParsedRequest } from '../../src/worker/router';

// W126 (US-01.3, D14, design 2, design 4 `GET /d/<token>`). Handler-level test with a
// fake `ASSETS` binding. The task text leaves the signature open, so this file pins it:
//
//   handleDeckPage(req: ParsedRequest, deps: Deps): Promise<Response>
//
//   GET: asks `deps.assets` for the path `/deck` (never the token path, never a query),
//        with `redirect: 'manual'` so the handler can follow a redirect itself, once (D14).
//        A 200 answer comes back as 200 with the same body and Content-Type, plus the deck
//        security headers (the same set `withSecurityHeaders(res, false)` adds, CSP included).
//        The handler sets them itself so the page is safe even without the router.
//        The token is never checked: any `/d/<anything>` gives the page.
//   One redirect (301, 302, 303, 307, 308) with a `Location`, relative or absolute, is
//        followed once. A second redirect, a redirect with no `Location`, a non-200
//        answer, or a rejected fetch gives 500 `internal` JSON (fixed body, nothing echoed).
//   Any method other than GET (HEAD included): 405 `bad_request` JSON with `Allow: GET`,
//        and `ASSETS` is not called.
//
// The deck HTML is a page, not an API answer, so it carries no `Cache-Control: no-store`
// requirement here. The fake HTML below is invented.

const ORIGIN = 'https://answering-machine.pythonhack000.workers.dev';
const DECK_HTML = '<!doctype html><html><head><title>Deck</title></head><body><div id="deck"></div></body></html>';

interface Seen {
  readonly method: string;
  readonly pathname: string;
  readonly search: string;
  readonly redirect: string;
  readonly cookie: string | null;
}

type Answer = (url: URL, call: number) => Response;

function fakeAssets(answer: Answer): { assets: Fetcher; seen: Seen[] } {
  const seen: Seen[] = [];
  const assets = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : new Request(input, init);
      const url = new URL(request.url);
      seen.push({
        method: request.method,
        pathname: url.pathname,
        search: url.search,
        redirect: init?.redirect ?? request.redirect,
        cookie: request.headers.get('Cookie'),
      });
      return answer(url, seen.length);
    },
  } as unknown as Fetcher;
  return { assets, seen };
}

function html(body: string = DECK_HTML, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

function redirect(status: number, location: string | null): Response {
  const headers = new Headers();
  if (location !== null) headers.set('Location', location);
  return new Response(null, { status, headers });
}

function deps(assets: Fetcher): Deps {
  // Only `assets` is read by this handler. Anything else it touched would throw.
  return { assets, origin: ORIGIN } as unknown as Deps;
}

function parsed(path: string, method = 'GET', init: RequestInit = {}): ParsedRequest {
  const url = new URL(path, ORIGIN);
  const request = new Request(url, { method, ...init });
  const token = decodeURIComponent(url.pathname.split('/')[2] ?? '');
  return { request, url, params: { token }, body: null };
}

async function bodyJson(res: Response): Promise<unknown> {
  return JSON.parse(await res.text());
}

describe('GET /d/<token>', () => {
  it('returns the deck HTML fetched from ASSETS at /deck', async () => {
    const { assets, seen } = fakeAssets(() => html());
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(DECK_HTML);
    expect(res.headers.get('Content-Type')?.toLowerCase()).toContain('text/html');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.pathname).toBe('/deck');
    expect(seen[0]?.method).toBe('GET');
  });

  it('asks ASSETS with redirect manual, so the handler controls the follow (D14)', async () => {
    const { assets, seen } = fakeAssets(() => html());
    await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(seen[0]?.redirect).toBe('manual');
  });

  it('never puts the token, a query string or the caller cookie in the ASSETS request', async () => {
    const { assets, seen } = fakeAssets(() => html());
    const req = parsed('/d/secret-token-value?x=1&pin=123456', 'GET', {
      headers: { Cookie: '__Host-session=abc' },
    });
    await handleDeckPage(req, deps(assets));
    expect(seen[0]?.pathname).toBe('/deck');
    expect(seen[0]?.search).toBe('');
    expect(seen[0]?.cookie).toBeNull();
    expect(JSON.stringify(seen)).not.toContain('secret-token-value');
  });

  it('adds the deck security headers, with the CSP for HTML', async () => {
    const { assets } = fakeAssets(() => html());
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res.headers.get('Permissions-Policy')).toContain('microphone=(self)');
    const csp = res.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toMatch(/https?:\/\//);
  });

  it('adds no CORS header and no cookie', async () => {
    const { assets } = fakeAssets(() => html());
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect([...res.headers.keys()].filter((k) => k.toLowerCase().startsWith('access-control-'))).toEqual([]);
    expect(res.headers.get('Set-Cookie')).toBeNull();
  });

  it('does not check the token: any value gives the page', async () => {
    const tokens = [
      'abc123',
      'x',
      'A'.repeat(500),
      '%E4%BD%A0%E5%A5%BD',
      '..%2F..%2Fetc%2Fpasswd',
      '%00',
      'not-a-real-token',
      '__proto__',
    ];
    for (const token of tokens) {
      const { assets, seen } = fakeAssets(() => html());
      const res = await handleDeckPage(parsed(`/d/${token}`), deps(assets));
      expect(res.status, token).toBe(200);
      expect(await res.text(), token).toBe(DECK_HTML);
      expect(seen[0]?.pathname, token).toBe('/deck');
    }
  });

  it('gives the same page for an empty token param', async () => {
    const { assets } = fakeAssets(() => html());
    const req: ParsedRequest = { ...parsed('/d/abc123'), params: {} };
    const res = await handleDeckPage(req, deps(assets));
    expect(res.status).toBe(200);
  });
});

describe('redirects from ASSETS (D14)', () => {
  it.each([301, 302, 303, 307, 308])('follows one %i redirect with a relative Location', async (status) => {
    const { assets, seen } = fakeAssets((url) =>
      url.pathname === '/deck' ? redirect(status, '/deck.html') : html(),
    );
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(DECK_HTML);
    expect(seen.map((s) => s.pathname)).toEqual(['/deck', '/deck.html']);
    expect(seen.every((s) => s.method === 'GET')).toBe(true);
  });

  it('follows one redirect with an absolute Location', async () => {
    const { assets, seen } = fakeAssets((url) =>
      url.pathname === '/deck' ? redirect(308, `${ORIGIN}/deck/`) : html(),
    );
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(200);
    expect(seen.map((s) => s.pathname)).toEqual(['/deck', '/deck/']);
  });

  it('keeps the security headers on a page reached through a redirect', async () => {
    const { assets } = fakeAssets((url) => (url.pathname === '/deck' ? redirect(307, '/deck/') : html()));
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.headers.get('Content-Security-Policy')).not.toBeNull();
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('does not return the redirect to the client', async () => {
    const { assets } = fakeAssets((url) => (url.pathname === '/deck' ? redirect(302, '/deck/') : html()));
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(200);
    expect(res.headers.get('Location')).toBeNull();
  });

  it('follows only once: a second redirect gives 500 internal', async () => {
    const { assets, seen } = fakeAssets((url) =>
      url.pathname === '/deck' ? redirect(301, '/deck/') : redirect(301, '/deck'),
    );
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(500);
    expect(seen).toHaveLength(2);
    expect(await bodyJson(res)).toMatchObject({ error: { code: 'internal' } });
  });

  it('a redirect loop to the same path stops after two requests', async () => {
    const { assets, seen } = fakeAssets(() => redirect(302, '/deck'));
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(500);
    expect(seen).toHaveLength(2);
  });

  it('a redirect without Location gives 500 internal', async () => {
    const { assets, seen } = fakeAssets(() => redirect(302, null));
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(500);
    expect(seen).toHaveLength(1);
  });
});

describe('ASSETS failures', () => {
  it.each([404, 500, 503])('an ASSETS answer of %i gives 500 internal JSON', async (status) => {
    const { assets } = fakeAssets(() => new Response('upstream body must not leak', { status }));
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('upstream body must not leak');
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'internal' } });
  });

  it('a rejected ASSETS fetch gives 500 internal and does not echo the error', async () => {
    const assets = {
      fetch: async (): Promise<Response> => {
        throw new Error('boom: secret detail');
      },
    } as unknown as Fetcher;
    const res = await handleDeckPage(parsed('/d/abc123'), deps(assets));
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('secret detail');
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'internal' } });
  });
});

describe('methods other than GET', () => {
  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])('%s gives 405 with Allow: GET', async (method) => {
    const { assets, seen } = fakeAssets(() => html());
    const res = await handleDeckPage(parsed('/d/abc123', method), deps(assets));
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET');
    expect(seen).toEqual([]);
  });

  it('the 405 body is the fixed ApiError JSON', async () => {
    const { assets } = fakeAssets(() => html());
    const res = await handleDeckPage(parsed('/d/abc123', 'POST', { body: 'x' }), deps(assets));
    expect(res.headers.get('Content-Type')).toContain('application/json');
    const body = (await bodyJson(res)) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('bad_request');
    expect(body.error.message.length).toBeGreaterThan(0);
  });
});
