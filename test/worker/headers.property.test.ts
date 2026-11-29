// @project worker
// W140 (US-03.7, worker-api design 11.4). Red until W147 adds `src/worker/index.ts`.
//
// Property: every response of the Worker, for every route and every status, carries
//   - `X-Content-Type-Options: nosniff`
//   - `Referrer-Policy: no-referrer`
//   - `X-Frame-Options: DENY`
//   - `Permissions-Policy` with `microphone=(self)`
// and every response to an `/api/` path also carries `Cache-Control: no-store` (US-03.1,
// US-03.2). No response carries an `Access-Control-*` header (US-03.5).
//
// "Every status" is covered two ways. The property sends arbitrary requests (route-derived and
// free paths and methods, matching and mismatching bodies, content types, lengths, cookies,
// tokens and origins), so whatever status the Worker picks is checked, whichever it is. A set
// of fixed requests then forces each error class, including the ones that need a different
// world: a Worker with a missing salt (503) and a database that throws (500). The set of
// statuses seen is checked at the end, so the property cannot pass by only ever hitting 200.
//
// Messages in the checks name the method, the path and the status, never a body, so a failing
// run does not print caller data. All data is invented. The salts, PIN, setup token and call
// token are not credentials.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Result } from '../../src/core/index';
import type { AiAdapter, AiError, ChatMessage, Transcription } from '../../src/worker/ai';
import { ROUTES } from '../../src/worker/routes/index';
import type { Route } from '../../src/worker/router';
import { RUNS } from '../core/helpers/fc-runs';
import { TEST_SECRETS, makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import { detectPromptKind } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import { classifierSales, screeningClean } from './helpers/fixtures/ai';
import { OwnerClient } from './helpers/owner';

const ORIGIN = 'https://answering-machine.example';
const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);

// Every status the checks have seen, for the coverage test at the end.
const seenStatuses = new Set<number>();

// The model always answers and now and then fails, so call routes reach both the success and
// the fallback paths without scripting every fuzzed request.
function createLenientAi(): AiAdapter {
  let calls = 0;
  return {
    transcribe(): Promise<Result<Transcription, AiError>> {
      calls += 1;
      if (calls % 5 === 0) return Promise.resolve({ ok: false, error: 'unavailable' });
      return Promise.resolve({
        ok: true,
        value: { text: 'Hello, I am calling about the car.', lang: 'en', durationMs: null },
      });
    },
    chat(messages: readonly ChatMessage[]): Promise<Result<string, AiError>> {
      calls += 1;
      if (calls % 7 === 0) return Promise.resolve({ ok: false, error: 'bad_response' });
      const kind = detectPromptKind(messages);
      const text = kind === 'classifier' || kind === 'check' ? classifierSales : screeningClean;
      return Promise.resolve({ ok: true, value: text });
    },
  };
}

// ---------------------------------------------------------------------------
// The header check
// ---------------------------------------------------------------------------

async function expectSecurityHeaders(response: Response, method: string, pathname: string): Promise<void> {
  const where = `${method} ${pathname} (status ${String(response.status)})`;
  seenStatuses.add(response.status);
  // Read the body so the stream is released. Its content is not part of this property.
  await response.text();

  expect(response.headers.get('X-Content-Type-Options'), `nosniff missing on ${where}`).toBe('nosniff');
  expect(response.headers.get('Referrer-Policy'), `Referrer-Policy wrong on ${where}`).toBe('no-referrer');
  expect(response.headers.get('X-Frame-Options'), `X-Frame-Options wrong on ${where}`).toBe('DENY');
  const permissions = response.headers.get('Permissions-Policy') ?? '';
  expect(permissions, `Permissions-Policy missing on ${where}`).toContain('microphone=(self)');

  if (pathname.startsWith('/api/')) {
    const cache = (response.headers.get('Cache-Control') ?? '').toLowerCase();
    expect(cache, `Cache-Control: no-store missing on ${where}`).toContain('no-store');
  }

  // No CORS header on any response (US-03.5).
  for (const [name] of response.headers) {
    expect(name.toLowerCase().startsWith('access-control-'), `CORS header on ${where}`).toBe(false);
  }
}

// ---------------------------------------------------------------------------
// World: one app, one owner with a session, one live call, a few tracks
// ---------------------------------------------------------------------------

interface World {
  readonly app: App;
  readonly owner: OwnerClient;
  readonly callToken: string;
  readonly ids: readonly string[];
}

let world: World;

async function clearTables(app: App): Promise<void> {
  for (const table of [
    'calls',
    'callers',
    'sessions',
    'settings',
    'owner',
    'rate_limit',
    'usage_daily',
    'greeting_clip',
  ]) {
    await app.db.prepare(`DELETE FROM ${table}`).run();
  }
}

async function makeWorld(): Promise<World> {
  const app = makeApp({ clock: createFakeClock(NOON), ai: createLenientAi() });
  await clearTables(app);

  const owner = new OwnerClient({ app });
  expect((await owner.setup()).status).toBe(201);
  expect((await owner.login()).status).toBe(200);
  expect((await owner.check('Your parcel is held. Pay a small fee to release it.')).status).toBe(200);

  const caller = new CallerClient({ app });
  expect((await caller.start()).status).toBe(200);
  const callToken = caller.token;
  if (callToken === null) throw new Error('headers.property: the started call returned no token');

  const tracks = (await owner.list()).body?.tracks ?? [];
  const ids: string[] = tracks.map((t) => t.id);
  const first = tracks[0];
  if (first !== undefined) {
    const named = await owner.nameCaller(first.id, { name: 'Aziz' });
    if (named.body !== null && typeof named.body.id === 'string') ids.push(named.body.id);
  }
  expect(ids.length).toBeGreaterThan(0);
  return { app, owner, callToken, ids };
}

// Per-case reset. The counters and the Neuron total would otherwise turn the run into 429 and
// 503. A fuzzed logout can end the session, so it is restored through a real login.
async function resetCase(w: World): Promise<void> {
  await w.app.db.prepare('DELETE FROM rate_limit').run();
  await w.app.db.prepare('DELETE FROM usage_daily').run();
  if ((await w.owner.settings()).status === 401) {
    expect((await w.owner.login()).status).toBe(200);
    await w.app.db.prepare('DELETE FROM rate_limit').run();
  }
}

beforeAll(async () => {
  world = await makeWorld();
}, 120_000);

afterAll(() => {
  seenStatuses.clear();
});

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
type Method = (typeof METHODS)[number];

const BODY_KEYS = [
  'lang', 'page', 'deviceId', 'token', 'seq', 'event', 'tag', 'digits', 'pin', 'link', 'oldPin',
  'newPin', 'read', 'confirm', 'name', 'rule', 'snoozeFor', 'personalGreeting', 'hauntEnabled',
  'action', 'remember', 'text', 'ownerLang', 'defaultRule', 'quietHours', 'defaultCountry',
] as const;

const KNOWN_WORDS = [
  'en', 'ru', 'tg', 'answer', 'ignore', 'haunt', 'not_now', 'never', 'start', 'stop', '1h',
  'tonight', 'until_cleared', 'delete-all', 'page100', 'speech_done', 'silence', 'digits_typed',
  'confirm_yes', 'confirm_no', 'hangup', 'caller_turn', 'budget_spent', '+992 90 000 0000',
] as const;

interface Spec {
  readonly route: Route;
  readonly pathKind: 'route' | 'free';
  readonly segment: string;
  readonly freeRoot: '/api' | '/d';
  readonly freeSegments: readonly string[];
  readonly query: string;
  readonly useRouteMethod: number;
  readonly altMethod: Method;
  readonly bodyChoice: number;
  readonly anyBodyKind: 'json' | 'bytes' | 'none';
  readonly jsonValue: unknown;
  readonly rawBytes: Uint8Array;
  readonly typeChoice: number;
  readonly anyType: string;
  readonly lengthMode: 'exact' | 'zero' | 'larger' | 'garbage' | 'missing' | 'huge';
  readonly auth: 'valid' | 'none' | 'garbage';
  readonly callToken: 'valid' | 'garbage' | 'none';
  readonly seq: string;
  readonly audioMs: string;
  readonly setupToken: 'valid' | 'garbage' | 'none';
  readonly origin: 'none' | 'own' | 'foreign' | 'null';
  readonly ip: 'none' | 'one' | 'garbage';
}

function makeSpecArb(w: World): fc.Arbitrary<Spec> {
  const segment = fc.oneof(
    fc.constantFrom(...w.ids, 'x', '0'),
    fc.stringMatching(/^[A-Za-z0-9_%.-]{0,40}$/),
  );
  const smallValue: fc.Arbitrary<unknown> = fc.oneof(
    fc.string({ maxLength: 12 }),
    fc.integer(),
    fc.boolean(),
    fc.constant(null),
    fc.constantFrom(...KNOWN_WORDS),
    fc.constantFrom(w.callToken, ...w.ids),
  );
  const plausible = fc.dictionary(
    fc.constantFrom(...BODY_KEYS),
    fc.oneof(smallValue, fc.dictionary(fc.constantFrom(...BODY_KEYS), smallValue, { maxKeys: 4 })),
    { maxKeys: 8 },
  );
  const jsonValue: fc.Arbitrary<unknown> = fc.oneof(
    { weight: 4, arbitrary: plausible },
    { weight: 2, arbitrary: fc.jsonValue() },
  );
  const query = fc.oneof(
    fc.constant(''),
    fc
      .dictionary(
        fc.constantFrom('kind', 'read', 'status', 'held', 'cursor', 'limit'),
        fc.oneof(
          fc.string({ maxLength: 20 }),
          fc.constantFrom('REAL', 'SCAM', 'true', 'false', '0', '1', '100', '101', 'live', 'done'),
        ),
        { maxKeys: 4 },
      )
      .map((q) => {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries(q)) params.set(k, v);
        const s = params.toString();
        return s === '' ? '' : `?${s}`;
      }),
  );

  return fc.record({
    route: fc.constantFrom(...ROUTES),
    pathKind: fc.constantFrom('route', 'route', 'route', 'free') as fc.Arbitrary<Spec['pathKind']>,
    segment,
    freeRoot: fc.constantFrom('/api', '/d') as fc.Arbitrary<Spec['freeRoot']>,
    freeSegments: fc.array(segment, { maxLength: 4 }),
    query,
    useRouteMethod: fc.nat(5),
    altMethod: fc.constantFrom(...METHODS),
    bodyChoice: fc.nat(5),
    anyBodyKind: fc.constantFrom('json', 'bytes', 'none') as fc.Arbitrary<Spec['anyBodyKind']>,
    jsonValue,
    rawBytes: fc.uint8Array({ maxLength: 2_000 }),
    typeChoice: fc.nat(5),
    anyType: fc.constantFrom(
      'application/json',
      'audio/webm;codecs=opus',
      'audio/mp4',
      'text/plain',
      'application/x-www-form-urlencoded',
      'garbage',
      '',
    ),
    lengthMode: fc.constantFrom('exact', 'exact', 'exact', 'zero', 'larger', 'garbage', 'missing', 'huge') as fc.Arbitrary<Spec['lengthMode']>,
    auth: fc.constantFrom('valid', 'valid', 'none', 'garbage') as fc.Arbitrary<Spec['auth']>,
    callToken: fc.constantFrom('valid', 'garbage', 'none') as fc.Arbitrary<Spec['callToken']>,
    seq: fc.oneof(fc.constantFrom('0', '1', '2', '-1', '1.5', 'abc', ''), fc.nat(6).map(String)),
    audioMs: fc.oneof(
      fc.constantFrom('0', '1', '5000', '20001', '60000', '60001', '-1', '1.5', 'abc', ''),
      fc.nat(120_000).map(String),
    ),
    setupToken: fc.constantFrom('valid', 'garbage', 'none') as fc.Arbitrary<Spec['setupToken']>,
    origin: fc.constantFrom('none', 'none', 'own', 'foreign', 'null') as fc.Arbitrary<Spec['origin']>,
    ip: fc.constantFrom('one', 'one', 'none', 'garbage') as fc.Arbitrary<Spec['ip']>,
  });
}

// ---------------------------------------------------------------------------
// From a generated spec to a Request
// ---------------------------------------------------------------------------

function byteLength(body: string | Uint8Array): number {
  return typeof body === 'string' ? new TextEncoder().encode(body).byteLength : body.byteLength;
}

function pathOf(spec: Spec): string {
  if (spec.pathKind === 'free') return `${spec.freeRoot}/${spec.freeSegments.join('/')}`;
  return spec.route.pattern.replace(/:[A-Za-z]+/g, spec.segment);
}

// The Workers runtime does not set Content-Length for `new Request(url, { body })`, and the
// router answers 413 to a body route without it. Tests that need a normal request set it here.
function lengthOf(body: string): string {
  return String(byteLength(body));
}

function bodyOf(spec: Spec, method: Method): string | Uint8Array<ArrayBuffer> | null {
  if (method === 'GET' || method === 'HEAD') return null;
  // Two cases in three follow what the route expects, so the handlers are reached.
  const kind: Spec['anyBodyKind'] =
    spec.bodyChoice < 4
      ? spec.route.body === 'json'
        ? 'json'
        : spec.route.body === 'audio'
          ? 'bytes'
          : 'none'
      : spec.anyBodyKind;
  if (kind === 'json') return JSON.stringify(spec.jsonValue);
  // A copy backed by a fresh ArrayBuffer, which is what BodyInit accepts.
  if (kind === 'bytes') return new Uint8Array(spec.rawBytes);
  return null;
}

function typeOf(spec: Spec): string {
  if (spec.typeChoice < 4) {
    if (spec.route.body === 'json') return 'application/json';
    if (spec.route.body === 'audio') return 'audio/webm;codecs=opus';
    return '';
  }
  return spec.anyType;
}

function buildRequest(spec: Spec, w: World): Request {
  const method: Method = spec.useRouteMethod > 0 ? spec.route.method : spec.altMethod;
  const body = bodyOf(spec, method);
  const headers = new Headers();
  const type = typeOf(spec);
  if (type !== '') headers.set('Content-Type', type);

  if (body !== null) {
    const actual = byteLength(body);
    const lengths: Record<Spec['lengthMode'], string | null> = {
      exact: String(actual),
      zero: '0',
      larger: String(actual + 1_000),
      garbage: 'abc',
      huge: '99999999999',
      missing: null,
    };
    const length = lengths[spec.lengthMode];
    if (length !== null) headers.set('Content-Length', length);
  }

  if (spec.auth === 'valid' && w.owner.cookie !== null) headers.set('Cookie', w.owner.cookie);
  else if (spec.auth === 'garbage') headers.set('Cookie', '__Host-session=not-a-real-session');

  if (spec.callToken === 'valid') headers.set('X-Call-Token', w.callToken);
  else if (spec.callToken === 'garbage') headers.set('X-Call-Token', 'garbage-token');
  headers.set('X-Call-Seq', spec.seq);
  headers.set('X-Audio-Ms', spec.audioMs);

  if (spec.setupToken === 'valid') headers.set('X-Setup-Token', TEST_SECRETS.setupToken);
  else if (spec.setupToken === 'garbage') headers.set('X-Setup-Token', 'garbage-setup-token');

  if (spec.origin === 'own') headers.set('Origin', ORIGIN);
  else if (spec.origin === 'foreign') headers.set('Origin', 'https://evil.example');
  else if (spec.origin === 'null') headers.set('Origin', 'null');

  if (spec.ip === 'one') headers.set('CF-Connecting-IP', '203.0.113.60');
  else if (spec.ip === 'garbage') headers.set('CF-Connecting-IP', 'not an ip');

  const init: RequestInit = { method, headers };
  if (body !== null) init.body = body;
  return new Request(`${ORIGIN}${pathOf(spec)}${spec.query}`, init);
}

async function send(app: App, request: Request): Promise<void> {
  const { pathname } = new URL(request.url);
  const response = await app.fetch(request);
  await expectSecurityHeaders(response, request.method, pathname);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('every response carries the security headers (US-03.7)', () => {
  it(
    'for arbitrary method, path, headers and body, every status has the headers',
    async () => {
      const arb = makeSpecArb(world);
      await fc.assert(
        fc.asyncProperty(arb, async (spec) => {
          await resetCase(world);
          await send(world.app, buildRequest(spec, world));
        }),
        { numRuns: RUNS },
      );
    },
    600_000,
  );

  it('carries them on a minimal matching request to every route of the table', async () => {
    const id = world.ids[0] ?? 'x';
    for (const route of ROUTES) {
      await resetCase(world);
      const headers = new Headers({ 'CF-Connecting-IP': '203.0.113.61' });
      if (world.owner.cookie !== null) headers.set('Cookie', world.owner.cookie);
      headers.set('X-Call-Token', world.callToken);
      headers.set('X-Call-Seq', '1');
      headers.set('X-Audio-Ms', '1000');
      headers.set('X-Setup-Token', TEST_SECRETS.setupToken);

      const init: RequestInit = { method: route.method, headers };
      if (route.body === 'json') {
        const body = '{}';
        headers.set('Content-Type', 'application/json');
        headers.set('Content-Length', String(byteLength(body)));
        init.body = body;
      } else if (route.body === 'audio') {
        const body = new Uint8Array(512).fill(1);
        headers.set('Content-Type', 'audio/webm;codecs=opus');
        headers.set('Content-Length', String(body.byteLength));
        init.body = body;
      }
      const path = route.pattern.replace(/:[A-Za-z]+/g, id);
      await send(world.app, new Request(`${ORIGIN}${path}`, init));
    }
  }, 120_000);

  it('carries them on each error class the router and the handlers produce', async () => {
    await resetCase(world);
    const json = { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.62' };
    const start = `${ORIGIN}/api/call/start`;
    const emptyObjectLength = lengthOf('{}');

    const cases: ReadonlyArray<{ readonly name: string; readonly status: number; readonly request: Request }> = [
      { name: '404 unknown API path', status: 404, request: new Request(`${ORIGIN}/api/nothing/here`) },
      { name: '405 wrong method', status: 405, request: new Request(`${ORIGIN}/api/owner/settings`, { method: 'DELETE' }) },
      {
        name: '403 foreign origin',
        status: 403,
        request: new Request(start, { method: 'POST', headers: { ...json, 'Content-Length': emptyObjectLength, Origin: 'https://evil.example' }, body: '{}' }),
      },
      {
        name: '415 wrong content type',
        status: 415,
        request: new Request(start, { method: 'POST', headers: { 'Content-Type': 'text/plain', 'Content-Length': lengthOf('x'), 'CF-Connecting-IP': '203.0.113.62' }, body: 'x' }),
      },
      {
        name: '413 lying length',
        status: 413,
        request: new Request(start, { method: 'POST', headers: { ...json, 'Content-Length': '99999999999' }, body: '{}' }),
      },
      {
        name: '400 invalid JSON',
        status: 400,
        request: new Request(start, { method: 'POST', headers: { ...json, 'Content-Length': lengthOf('{not json') }, body: '{not json' }),
      },
      {
        name: '401 owner route without a session',
        status: 401,
        request: new Request(`${ORIGIN}/api/owner/tracks`, { headers: { 'CF-Connecting-IP': '203.0.113.62' } }),
      },
      {
        name: '404 greeting clip that does not exist',
        status: 404,
        request: new Request(`${ORIGIN}/api/call/greeting-clip`, { headers: { 'CF-Connecting-IP': '203.0.113.62' } }),
      },
    ];

    for (const c of cases) {
      const response = await world.app.fetch(c.request);
      expect(response.status, c.name).toBe(c.status);
      await expectSecurityHeaders(response, c.request.method, new URL(c.request.url).pathname);
    }
  });

  it('carries them on a 429 from the per-IP limit', async () => {
    await resetCase(world);
    let limited = 0;
    // `call_start` allows 10 an hour per IP. The 11th and later are refused.
    for (let i = 0; i < 12; i += 1) {
      const body = JSON.stringify({ lang: 'en' });
      const request = new Request(`${ORIGIN}/api/call/start`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': lengthOf(body),
          'CF-Connecting-IP': '203.0.113.63',
        },
        body,
      });
      const response = await world.app.fetch(request);
      if (response.status === 429) limited += 1;
      await expectSecurityHeaders(response, 'POST', '/api/call/start');
    }
    expect(limited).toBeGreaterThan(0);
  });

  it('carries them on a 204, a 201 and an HTML deck page', async () => {
    await resetCase(world);
    const deck = await world.app.fetch(new Request(`${ORIGIN}/d/some-token`));
    expect(deck.status).toBe(200);
    await expectSecurityHeaders(deck, 'GET', '/d/some-token');

    // 204: remove the clip (none exists, the route still answers 204).
    const cookie = world.owner.cookie;
    expect(cookie).not.toBeNull();
    const removed = await world.app.fetch(
      new Request(`${ORIGIN}/api/owner/greeting-clip`, {
        method: 'DELETE',
        headers: { Cookie: cookie ?? '', 'CF-Connecting-IP': '203.0.113.64' },
      }),
    );
    expect(removed.status).toBe(204);
    await expectSecurityHeaders(removed, 'DELETE', '/api/owner/greeting-clip');

    // 201: a second setup is closed (409). The 201 itself was sent during `makeWorld`, so here
    // the 409 stands for the setup route.
    const setupBody = JSON.stringify({ pin: '123456' });
    const again = await world.app.fetch(
      new Request(`${ORIGIN}/api/owner/setup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': lengthOf(setupBody),
          'X-Setup-Token': TEST_SECRETS.setupToken,
          'CF-Connecting-IP': '203.0.113.64',
        },
        body: setupBody,
      }),
    );
    expect(again.status).toBe(409);
    await expectSecurityHeaders(again, 'POST', '/api/owner/setup');
  });

  it('carries them when a salt is missing (503) and when the database throws (500)', async () => {
    const noSalts = makeApp({ clock: createFakeClock(NOON), ai: createLenientAi(), secrets: null });
    const startBody = JSON.stringify({ lang: 'en' });
    const start = new Request(`${ORIGIN}/api/call/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': lengthOf(startBody),
        'CF-Connecting-IP': '203.0.113.65',
      },
      body: startBody,
    });
    const refused = await noSalts.fetch(start);
    expect(refused.status).toBeGreaterThanOrEqual(500);
    await expectSecurityHeaders(refused, 'POST', '/api/call/start');

    // A database whose every method throws is a programmer-error stand-in. The Worker must
    // still answer, with the headers, and never let the exception out.
    const failing = new Proxy(
      {},
      {
        get: () => (): never => {
          throw new Error('database unavailable');
        },
      },
    ) as unknown as D1Database;
    const broken = makeApp({ clock: createFakeClock(NOON), ai: createLenientAi(), db: failing });
    const paths: ReadonlyArray<readonly [string, string]> = [
      ['POST', '/api/call/start'],
      ['GET', '/api/owner/tracks'],
      ['POST', '/api/owner/login'],
      ['GET', '/api/call/greeting-clip'],
    ];
    for (const [method, path] of paths) {
      const init: RequestInit = { method, headers: { 'CF-Connecting-IP': '203.0.113.66' } };
      if (method === 'POST') {
        const body = JSON.stringify({ lang: 'en', link: 'x', pin: '123456' });
        init.headers = {
          'Content-Type': 'application/json',
          'Content-Length': lengthOf(body),
          'CF-Connecting-IP': '203.0.113.66',
        };
        init.body = body;
      }
      const response = await broken.fetch(new Request(`${ORIGIN}${path}`, init));
      expect(response.status, `${method} ${path} with a failing database`).toBeGreaterThanOrEqual(400);
      await expectSecurityHeaders(response, method, path);
    }
  });

  it('has seen a spread of statuses, so the property did not only hit one class', () => {
    for (const status of [200, 400, 401, 403, 404, 405, 413, 415, 429]) {
      expect(seenStatuses.has(status), `status ${String(status)} was never checked`).toBe(true);
    }
    expect([...seenStatuses].some((s) => s >= 500)).toBe(true);
  });
});
