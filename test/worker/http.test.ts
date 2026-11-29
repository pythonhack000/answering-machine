// @project core
import { describe, expect, it } from 'vitest';
import type { ErrorCode } from '../../src/shared/api';
import {
  apiError,
  json,
  originAllowed,
  readBodyLimited,
  withSecurityHeaders,
} from '../../src/worker/http';

// W37 (US-02.2 to 02.7, US-03). HTTP plumbing for the Worker. The task text
// leaves the signatures open, so this file pins them:
//
//   json(body: unknown, status?: number): Response
//        status defaults to 200; Content-Type is `application/json` (charset allowed).
//   apiError(code: ErrorCode): Response
//        status from the US-02.7 table, body `{ error: { code, message } }` with a
//        fixed message per code. A value that is not a known code (a hostile cast)
//        becomes 500 `internal`, so input is never echoed.
//   readBodyLimited(request: Request, maxBytes: number)
//        : Promise<Result<Uint8Array, 'payload_too_large'>>
//        Reads the stream chunk by chunk and cancels it as soon as the running
//        total passes `maxBytes`. It never trusts Content-Length. A body of
//        exactly `maxBytes` is accepted. No body gives an empty array.
//   withSecurityHeaders(response: Response, isApi: boolean): Response
//        Same status and body. Adds the four always-on headers; adds
//        `Cache-Control: no-store` when `isApi`; adds the CSP only when the
//        Content-Type is text/html. Adds no Access-Control-* and no Set-Cookie,
//        and keeps a Set-Cookie the caller already put there.
//   originAllowed(request: Request, ownOrigin: string): boolean
//        GET and HEAD are always allowed. Other methods: a missing Origin is
//        allowed, an Origin equal to `ownOrigin` is allowed, anything else
//        (including the literal "null") is rejected.
//
// The Content-Length header on the lying-body test is set on the Request, and
// the check must hold whether or not the runtime keeps it.

const OWN = 'https://answering-machine.pythonhack000.workers.dev';

// US-02.7 table.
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
const CODES = Object.keys(STATUS) as ErrorCode[];

async function bodyJson(res: Response): Promise<unknown> {
  return JSON.parse(await res.text());
}

describe('apiError', () => {
  it.each(CODES)('%s has the status of the US-02.7 table', (code) => {
    expect(apiError(code).status).toBe(STATUS[code]);
  });

  it.each(CODES)('%s body is { error: { code, message } } with a non-empty message', async (code) => {
    const body = (await bodyJson(apiError(code))) as {
      error: { code: unknown; message: unknown };
    };
    expect(Object.keys(body)).toEqual(['error']);
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
    expect(body.error.code).toBe(code);
    expect(typeof body.error.message).toBe('string');
    expect((body.error.message as string).length).toBeGreaterThan(0);
  });

  it('is JSON', () => {
    expect(apiError('bad_request').headers.get('Content-Type')).toMatch(/^application\/json/);
  });

  it('uses the same message every time for a code', async () => {
    for (const code of CODES) {
      const a = (await bodyJson(apiError(code))) as { error: { message: string } };
      const b = (await bodyJson(apiError(code))) as { error: { message: string } };
      expect(a.error.message).toBe(b.error.message);
    }
  });

  it('keeps messages short and free of markup', async () => {
    for (const code of CODES) {
      const body = (await bodyJson(apiError(code))) as { error: { message: string } };
      expect(body.error.message.length).toBeLessThanOrEqual(80);
      expect(body.error.message).not.toMatch(/[<>{}]/);
    }
  });

  it('never echoes an unknown code', async () => {
    const hostile = '<script>alert(1)</script>';
    const res = apiError(hostile as ErrorCode);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain('script');
    expect(text).not.toContain('alert');
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'internal' } });
  });
});

describe('json', () => {
  it('sets Content-Type and defaults to 200', async () => {
    const res = json({ ok: true });
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    expect(await bodyJson(res)).toEqual({ ok: true });
  });

  it('uses the status it is given', async () => {
    const res = json({ id: 'x' }, 201);
    expect(res.status).toBe(201);
    expect(await bodyJson(res)).toEqual({ id: 'x' });
  });

  it('serialises non-ASCII text as valid JSON', async () => {
    const res = json({ say: 'Привет, шумо' });
    expect(await bodyJson(res)).toEqual({ say: 'Привет, шумо' });
  });
});

function streamOf(chunks: Uint8Array[], onCancel?: () => void, onPull?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      onPull?.();
      const chunk = chunks[i];
      i += 1;
      if (chunk === undefined) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() {
      onCancel?.();
    },
  });
}

function postWith(body: ReadableStream<Uint8Array> | Uint8Array | null, headers: Record<string, string> = {}): Request {
  const init: RequestInit & { duplex?: 'half' } = { method: 'POST', headers };
  if (body !== null) {
    // Uint8Array<ArrayBufferLike> is valid at runtime but not in this TS lib's BodyInit.
    init.body = body as BodyInit;
    init.duplex = 'half';
  }
  return new Request(`${OWN}/api/call/turn`, init);
}

describe('readBodyLimited', () => {
  it('returns the bytes when the body is under the cap', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const r = await readBodyLimited(postWith(bytes), 10);
    expect(r.ok).toBe(true);
    if (r.ok) expect(Array.from(r.value)).toEqual([1, 2, 3, 4, 5]);
  });

  it('accepts a body of exactly the cap', async () => {
    const r = await readBodyLimited(postWith(new Uint8Array(10).fill(7)), 10);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.length).toBe(10);
  });

  it('rejects a body one byte over the cap', async () => {
    const r = await readBodyLimited(postWith(new Uint8Array(11)), 10);
    expect(r).toEqual({ ok: false, error: 'payload_too_large' });
  });

  it('returns an empty array when there is no body', async () => {
    const r = await readBodyLimited(postWith(null), 10);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.length).toBe(0);
  });

  it('joins chunks in order', async () => {
    const stream = streamOf([new Uint8Array([1, 2]), new Uint8Array([3]), new Uint8Array([4, 5, 6])]);
    const r = await readBodyLimited(postWith(stream), 100);
    expect(r.ok).toBe(true);
    if (r.ok) expect(Array.from(r.value)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('aborts with payload_too_large when the stream passes the cap even if Content-Length lied', async () => {
    let cancelled = false;
    let pulls = 0;
    const chunks = Array.from({ length: 1000 }, () => new Uint8Array(10));
    const stream = streamOf(
      chunks,
      () => {
        cancelled = true;
      },
      () => {
        pulls += 1;
      },
    );
    const r = await readBodyLimited(postWith(stream, { 'Content-Length': '5' }), 100);
    expect(r).toEqual({ ok: false, error: 'payload_too_large' });
    expect(cancelled).toBe(true);
    // Stops reading soon after the cap (100 bytes = 10 chunks), not at 10 000 bytes.
    expect(pulls).toBeLessThan(50);
  });
});

describe('withSecurityHeaders', () => {
  const ALWAYS = ['X-Content-Type-Options', 'Referrer-Policy', 'X-Frame-Options', 'Permissions-Policy'];

  function jsonRes(status = 200): Response {
    return new Response('{"a":1}', { status, headers: { 'Content-Type': 'application/json' } });
  }
  function htmlRes(): Response {
    return new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }

  it('sets the four always-on headers with the design values', () => {
    const h = withSecurityHeaders(jsonRes(), true).headers;
    expect(h.get('X-Content-Type-Options')).toBe('nosniff');
    expect(h.get('Referrer-Policy')).toBe('no-referrer');
    expect(h.get('X-Frame-Options')).toBe('DENY');
    expect(h.get('Permissions-Policy')).toBe('microphone=(self), camera=(), geolocation=(), payment=()');
  });

  it.each([200, 201, 204, 400, 401, 404, 409, 413, 429, 500, 503])(
    'sets the always-on headers on status %i, for API and non-API',
    (status) => {
      for (const isApi of [true, false]) {
        const body = status === 204 ? null : '{}';
        const res = withSecurityHeaders(new Response(body, { status }), isApi);
        expect(res.status).toBe(status);
        for (const name of ALWAYS) expect(res.headers.get(name), name).not.toBeNull();
      }
    },
  );

  it('sets the always-on headers on an apiError response', () => {
    const res = withSecurityHeaders(apiError('rate_limited'), true);
    expect(res.status).toBe(429);
    for (const name of ALWAYS) expect(res.headers.get(name), name).not.toBeNull();
  });

  it('sets Cache-Control: no-store on API responses', () => {
    expect(withSecurityHeaders(jsonRes(), true).headers.get('Cache-Control')).toBe('no-store');
    expect(withSecurityHeaders(apiError('not_found'), true).headers.get('Cache-Control')).toBe('no-store');
  });

  it('does not add no-store to a non-API response', () => {
    expect(withSecurityHeaders(htmlRes(), false).headers.get('Cache-Control')).toBeNull();
  });

  it('keeps the status and the body', async () => {
    const res = withSecurityHeaders(jsonRes(201), true);
    expect(res.status).toBe(201);
    expect(await res.text()).toBe('{"a":1}');
  });

  it('keeps the Content-Type', () => {
    expect(withSecurityHeaders(jsonRes(), true).headers.get('Content-Type')).toBe('application/json');
  });

  describe('Content-Security-Policy', () => {
    it('is set on text/html', () => {
      expect(withSecurityHeaders(htmlRes(), false).headers.get('Content-Security-Policy')).not.toBeNull();
    });

    it('is not set on JSON, plain text or audio', () => {
      for (const type of ['application/json', 'text/plain', 'audio/webm']) {
        const res = withSecurityHeaders(new Response('x', { headers: { 'Content-Type': type } }), true);
        expect(res.headers.get('Content-Security-Policy'), type).toBeNull();
      }
    });

    it('is not set when there is no Content-Type', () => {
      expect(withSecurityHeaders(new Response(null, { status: 204 }), true).headers.get('Content-Security-Policy')).toBeNull();
    });

    function directives(): Map<string, string[]> {
      const csp = withSecurityHeaders(htmlRes(), false).headers.get('Content-Security-Policy') ?? '';
      const map = new Map<string, string[]>();
      for (const part of csp.split(';')) {
        const [name, ...values] = part.trim().split(/\s+/);
        if (name !== undefined && name !== '') map.set(name, values);
      }
      return map;
    }

    it("has script-src 'self' and nothing else", () => {
      expect(directives().get('script-src')).toEqual(["'self'"]);
    });

    it("has default-src 'self'", () => {
      expect(directives().get('default-src')).toEqual(["'self'"]);
    });

    it('has no unsafe-inline or unsafe-eval for script', () => {
      const script = directives().get('script-src') ?? [];
      expect(script).not.toContain("'unsafe-inline'");
      expect(script).not.toContain("'unsafe-eval'");
      const csp = withSecurityHeaders(htmlRes(), false).headers.get('Content-Security-Policy') ?? '';
      expect(csp).not.toContain('unsafe-eval');
    });

    it('names no http or https origin and no wildcard', () => {
      const csp = withSecurityHeaders(htmlRes(), false).headers.get('Content-Security-Policy') ?? '';
      expect(csp).not.toMatch(/https?:/i);
      expect(csp).not.toContain('*');
    });

    it('has the other directives of US-03.3', () => {
      const d = directives();
      expect(d.get('connect-src')).toEqual(["'self'"]);
      expect(d.get('font-src')).toEqual(["'self'"]);
      expect(d.get('img-src')).toEqual(["'self'", 'data:']);
      expect(d.get('media-src')).toEqual(["'self'", 'blob:']);
      expect(d.get('base-uri')).toEqual(["'none'"]);
      expect(d.get('form-action')).toEqual(["'self'"]);
      expect(d.get('frame-ancestors')).toEqual(["'none'"]);
    });
  });

  it('sets no Access-Control-* header on any kind of response', () => {
    for (const res of [jsonRes(), htmlRes(), apiError('forbidden')]) {
      for (const isApi of [true, false]) {
        const out = withSecurityHeaders(res.clone(), isApi);
        for (const [name] of out.headers) expect(name.toLowerCase().startsWith('access-control-')).toBe(false);
      }
    }
  });

  it('sets no Set-Cookie of its own', () => {
    for (const res of [jsonRes(), htmlRes(), apiError('unauthorized')]) {
      expect(withSecurityHeaders(res, true).headers.get('Set-Cookie')).toBeNull();
    }
  });

  it('keeps a Set-Cookie that the caller added', () => {
    const res = new Response('{}', {
      headers: { 'Content-Type': 'application/json', 'Set-Cookie': '__Host-session=abc; HttpOnly; Secure; SameSite=Strict; Path=/' },
    });
    expect(withSecurityHeaders(res, true).headers.get('Set-Cookie')).toBe(
      '__Host-session=abc; HttpOnly; Secure; SameSite=Strict; Path=/',
    );
  });
});

describe('originAllowed', () => {
  function req(method: string, origin?: string): Request {
    const headers: Record<string, string> = {};
    if (origin !== undefined) headers['Origin'] = origin;
    const init: RequestInit = { method, headers };
    if (method !== 'GET' && method !== 'HEAD') init.body = '{}';
    return new Request(`${OWN}/api/owner/login`, init);
  }

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s with a foreign Origin is rejected', (method) => {
    expect(originAllowed(req(method, 'https://evil.example'), OWN)).toBe(false);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s with a missing Origin is accepted', (method) => {
    expect(originAllowed(req(method), OWN)).toBe(true);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s with our own Origin is accepted', (method) => {
    expect(originAllowed(req(method, OWN), OWN)).toBe(true);
  });

  it('rejects the literal Origin "null" on a state-changing request', () => {
    expect(originAllowed(req('POST', 'null'), OWN)).toBe(false);
  });

  it('rejects a look-alike origin (different scheme, port or suffix)', () => {
    expect(originAllowed(req('POST', 'http://answering-machine.pythonhack000.workers.dev'), OWN)).toBe(false);
    expect(originAllowed(req('POST', `${OWN}:8443`), OWN)).toBe(false);
    expect(originAllowed(req('POST', `${OWN}.evil.example`), OWN)).toBe(false);
  });

  it('accepts GET and HEAD whatever the Origin is', () => {
    expect(originAllowed(req('GET', 'https://evil.example'), OWN)).toBe(true);
    expect(originAllowed(req('HEAD', 'https://evil.example'), OWN)).toBe(true);
  });
});
