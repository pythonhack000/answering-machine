// @project worker
// W139 (US-02.9, worker-api design 11.4). Red until W147 adds `src/worker/index.ts`.
//
// Property: for arbitrary method, path, headers and body on every route in `routes/index.ts`,
// the Worker
//   1. answers (`app.fetch` resolves, it never rejects),
//   2. answers with a status of the US-02.7 set (the success codes 200, 201, 202 and 204, plus
//      400, 401, 403, 404, 405, 409, 413, 415, 429 and 503),
//   3. answers with a body that parses as JSON, except for the three response kinds that are not
//      JSON by design: a static response (not reachable through the Worker, so none here), the
//      greeting clip (`GET /api/call/greeting-clip`, audio bytes) and the deck page (`/d/*` and
//      the public `/demo`, HTML). A 204 has an empty body. Every error body is the fixed `ApiError` shape
//      `{ error: { code, message } }` (US-02.6),
//   4. never reports an unexpected exception: no `unhandled` log event, and no 500.
//
// Item 4 is what "the handler never throws" means in practice. The router turns a throwing
// handler into 500 `internal` and logs `unhandled`, so checking only that `fetch` resolves
// would hide a bug. The deps here are healthy (salts present, real D1, a model that always
// answers), so a 500 can only come from a bug.
//
// The generated requests mix three things so that both the early gates and the handlers get
// reached: route-derived paths and methods (so most requests match a route), free paths and
// methods (so 404 and 405 are covered), and a body, content type and headers that match the
// route about two times in three. A valid session cookie, call token and setup token are
// sometimes sent, so the owner and call handlers run past their auth gate. The per-IP counters
// and the Neuron total are emptied before every case, so the limits do not turn the run into
// a wall of 429.
//
// All data is invented. The salts, PIN, setup token and call token are not credentials.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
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

// US-02.7: the success codes the routes use, plus the error table. 500 is left out on purpose
// (see the header): with healthy deps it means a handler threw.
const ALLOWED_STATUS: ReadonlySet<number> = new Set([
  200, 201, 202, 204, 400, 401, 403, 404, 405, 409, 413, 415, 429, 503,
]);

// The model the Worker talks to here. It always answers, and every few calls it fails, so both
// the success and the repair or fallback paths of the call routes run. It needs no scripting,
// which the strict `FakeAi` would demand for every fuzzed request.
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
// World: one app, one owner with a session, one live call, a few tracks
// ---------------------------------------------------------------------------

interface World {
  readonly app: App;
  readonly owner: OwnerClient;
  readonly callToken: string;
  readonly ids: readonly string[];
  readonly logs: string[];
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
  const logs: string[] = [];
  const app = makeApp({
    clock: createFakeClock(NOON),
    ai: createLenientAi(),
    logSink: (line) => {
      logs.push(line);
    },
  });
  await clearTables(app);

  const owner = new OwnerClient({ app });
  expect((await owner.setup()).status).toBe(201);
  expect((await owner.login()).status).toBe(200);

  // A done track from Check a message, then a live track from a started call, so the id
  // routes find real rows. A named caller gives the caller routes a real id too.
  expect((await owner.check('Your parcel is held. Pay a small fee to release it.')).status).toBe(200);
  const caller = new CallerClient({ app });
  const started = await caller.start();
  expect(started.status).toBe(200);
  const callToken = caller.token;
  if (callToken === null) throw new Error('http.property: the started call returned no token');

  const listed = await owner.list();
  const tracks = listed.body?.tracks ?? [];
  const ids: string[] = tracks.map((t) => t.id);
  const first = tracks[0];
  if (first !== undefined) {
    const named = await owner.nameCaller(first.id, { name: 'Aziz' });
    if (named.body !== null && typeof named.body.id === 'string') ids.push(named.body.id);
  }
  expect(ids.length).toBeGreaterThan(0);

  logs.length = 0;
  return { app, owner, callToken, ids, logs };
}

// Per-case reset. The counters and the Neuron total would otherwise end the run in 429 and 503.
// A fuzzed logout can end the session, so it is restored through a real login.
async function resetCase(w: World): Promise<void> {
  await w.app.db.prepare('DELETE FROM rate_limit').run();
  await w.app.db.prepare('DELETE FROM usage_daily').run();
  const probe = await w.owner.settings();
  if (probe.status === 401) {
    const login = await w.owner.login();
    expect(login.status).toBe(200);
    await w.app.db.prepare('DELETE FROM rate_limit').run();
  }
  w.logs.length = 0;
}

beforeAll(async () => {
  world = await makeWorld();
}, 120_000);

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
type Method = (typeof METHODS)[number];

// Printable ASCII only: `Headers` rejects anything else, and that is a client error before the
// Worker is reached.
const headerText = fc.stringMatching(/^[ -~]{0,40}$/);

const BODY_KEYS = [
  'lang', 'page', 'deviceId', 'token', 'seq', 'event', 'tag', 'digits',
  'pin', 'link', 'oldPin', 'newPin', 'read', 'confirm', 'name', 'rule', 'snoozeFor',
  'personalGreeting', 'hauntEnabled', 'action', 'remember', 'text', 'ownerLang',
  'defaultRule', 'quietHours', 'defaultCountry', 'retentionDays', 'hasGreetingClip',
] as const;

const KNOWN_WORDS = [
  'en', 'ru', 'tg', 'answer', 'ignore', 'haunt', 'not_now', 'never', 'start', 'stop',
  '1h', 'tonight', 'until_cleared', 'delete-all', 'page100', 'speech_done', 'silence',
  'digits_typed', 'confirm_yes', 'confirm_no', 'keypad_opened', 'refused_number',
  'haunt_tick', 'hangup', 'caller_turn', 'budget_spent', '+992 90 000 0000',
] as const;

interface Arbs {
  readonly spec: fc.Arbitrary<Spec>;
}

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
  readonly anyBodyKind: 'json' | 'text' | 'bytes' | 'none';
  readonly jsonValue: unknown;
  readonly rawText: string;
  readonly rawBytes: Uint8Array;
  readonly typeChoice: number;
  readonly anyType: string;
  readonly lengthMode: 'exact' | 'zero' | 'larger' | 'garbage' | 'missing' | 'huge';
  readonly auth: 'valid' | 'none' | 'garbage';
  readonly callToken: 'valid-header' | 'garbage-header' | 'none';
  readonly seq: string;
  readonly audioMs: string;
  readonly setupToken: 'valid' | 'garbage' | 'none';
  readonly origin: 'none' | 'own' | 'foreign' | 'null';
  readonly ip: 'none' | 'one' | 'garbage';
  readonly extraHeaderName: string;
  readonly extraHeaderValue: string;
}

function makeArbs(w: World): Arbs {
  const segment = fc.oneof(
    fc.constantFrom(...w.ids, 'x', '0', 'abc'),
    fc.stringMatching(/^[A-Za-z0-9_%.-]{0,40}$/),
  );

  const smallValue: fc.Arbitrary<unknown> = fc.oneof(
    fc.string({ maxLength: 12 }),
    fc.integer(),
    fc.nat(6),
    fc.boolean(),
    fc.constant(null),
    fc.constantFrom(...KNOWN_WORDS),
    fc.constantFrom(w.callToken, ...w.ids),
  );
  const nested = fc.dictionary(fc.constantFrom(...BODY_KEYS), smallValue, { maxKeys: 4 });
  const plausible = fc.dictionary(fc.constantFrom(...BODY_KEYS), fc.oneof(smallValue, nested), {
    maxKeys: 8,
  });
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
          fc.constantFrom('REAL', 'SCAM', 'SALES', 'UNCLASSIFIED', 'true', 'false', '0', '1', '100', '101', 'live', 'done'),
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

  const spec = fc.record({
    route: fc.constantFrom(...ROUTES),
    pathKind: fc.constantFrom('route', 'route', 'route', 'free') as fc.Arbitrary<'route' | 'free'>,
    segment,
    freeRoot: fc.constantFrom('/api', '/d') as fc.Arbitrary<'/api' | '/d'>,
    freeSegments: fc.array(segment, { maxLength: 4 }),
    query,
    useRouteMethod: fc.nat(5),
    altMethod: fc.constantFrom(...METHODS),
    bodyChoice: fc.nat(5),
    anyBodyKind: fc.constantFrom('json', 'text', 'bytes', 'none') as fc.Arbitrary<Spec['anyBodyKind']>,
    jsonValue,
    rawText: fc.string({ maxLength: 120 }),
    rawBytes: fc.uint8Array({ maxLength: 3_000 }),
    typeChoice: fc.nat(5),
    anyType: fc.constantFrom(
      'application/json',
      'application/json; charset=utf-8',
      'audio/webm;codecs=opus',
      'audio/mp4',
      'audio/ogg',
      'audio/mpeg',
      'text/plain',
      'application/x-www-form-urlencoded',
      'garbage',
      '',
    ),
    lengthMode: fc.constantFrom('exact', 'exact', 'exact', 'zero', 'larger', 'garbage', 'missing', 'huge') as fc.Arbitrary<Spec['lengthMode']>,
    auth: fc.constantFrom('valid', 'valid', 'none', 'garbage') as fc.Arbitrary<Spec['auth']>,
    callToken: fc.constantFrom('valid-header', 'garbage-header', 'none') as fc.Arbitrary<Spec['callToken']>,
    seq: fc.oneof(fc.constantFrom('0', '1', '2', '-1', '1.5', 'abc', ''), fc.nat(6).map(String)),
    audioMs: fc.oneof(
      fc.constantFrom('0', '1', '5000', '20000', '20001', '60000', '60001', '-1', '1.5', 'abc', ''),
      fc.nat(120_000).map(String),
    ),
    setupToken: fc.constantFrom('valid', 'garbage', 'none') as fc.Arbitrary<Spec['setupToken']>,
    origin: fc.constantFrom('none', 'none', 'own', 'foreign', 'null') as fc.Arbitrary<Spec['origin']>,
    ip: fc.constantFrom('one', 'one', 'none', 'garbage') as fc.Arbitrary<Spec['ip']>,
    extraHeaderName: fc.constantFrom('X-Forwarded-For', 'User-Agent', 'Accept', 'X-Test', 'Authorization'),
    extraHeaderValue: headerText,
  });

  return { spec };
}

// ---------------------------------------------------------------------------
// From a generated spec to a Request
// ---------------------------------------------------------------------------

function pathOf(spec: Spec): string {
  if (spec.pathKind === 'free') {
    return `${spec.freeRoot}/${spec.freeSegments.join('/')}`;
  }
  // `:id` and `:token` are the only parameters in the table.
  return spec.route.pattern.replace(/:[A-Za-z]+/g, spec.segment);
}

// The binary body is copied into a fresh ArrayBuffer so it is a `Uint8Array<ArrayBuffer>`,
// which is what `BodyInit` accepts under TypeScript 5.9.
function bodyOf(spec: Spec, method: Method): string | Uint8Array<ArrayBuffer> | null {
  if (method === 'GET' || method === 'HEAD') return null;
  // Two cases in three follow what the route expects, so the handlers are reached.
  const follow = spec.bodyChoice < 4;
  const kind: Spec['anyBodyKind'] = follow
    ? spec.route.body === 'json'
      ? 'json'
      : spec.route.body === 'audio'
        ? 'bytes'
        : 'none'
    : spec.anyBodyKind;
  switch (kind) {
    case 'json':
      return JSON.stringify(spec.jsonValue);
    case 'text':
      return spec.rawText;
    case 'bytes':
      return new Uint8Array(spec.rawBytes);
    case 'none':
      return null;
  }
}

function typeOf(spec: Spec): string {
  if (spec.typeChoice < 4) {
    if (spec.route.body === 'json') return 'application/json';
    if (spec.route.body === 'audio') return 'audio/webm;codecs=opus';
    return '';
  }
  return spec.anyType;
}

function byteLength(body: string | Uint8Array): number {
  return typeof body === 'string' ? new TextEncoder().encode(body).byteLength : body.byteLength;
}

function buildRequest(spec: Spec, w: World): Request {
  const pathname = pathOf(spec);
  const method: Method = spec.useRouteMethod > 0 ? spec.route.method : spec.altMethod;
  const body = bodyOf(spec, method);

  const headers = new Headers();
  const type = typeOf(spec);
  if (type !== '') headers.set('Content-Type', type);

  // A lying or missing Content-Length must be handled at the gate (US-02.4).
  if (body !== null) {
    const actual = byteLength(body);
    switch (spec.lengthMode) {
      case 'exact':
        headers.set('Content-Length', String(actual));
        break;
      case 'zero':
        headers.set('Content-Length', '0');
        break;
      case 'larger':
        headers.set('Content-Length', String(actual + 1_000));
        break;
      case 'garbage':
        headers.set('Content-Length', 'abc');
        break;
      case 'huge':
        headers.set('Content-Length', '99999999999');
        break;
      case 'missing':
        break;
    }
  }

  if (spec.auth === 'valid' && w.owner.cookie !== null) headers.set('Cookie', w.owner.cookie);
  else if (spec.auth === 'garbage') headers.set('Cookie', '__Host-session=not-a-real-session');

  if (spec.callToken === 'valid-header') headers.set('X-Call-Token', w.callToken);
  else if (spec.callToken === 'garbage-header') headers.set('X-Call-Token', 'garbage-token');
  headers.set('X-Call-Seq', spec.seq);
  headers.set('X-Audio-Ms', spec.audioMs);

  if (spec.setupToken === 'valid') headers.set('X-Setup-Token', TEST_SECRETS.setupToken);
  else if (spec.setupToken === 'garbage') headers.set('X-Setup-Token', 'garbage-setup-token');

  if (spec.origin === 'own') headers.set('Origin', ORIGIN);
  else if (spec.origin === 'foreign') headers.set('Origin', 'https://evil.example');
  else if (spec.origin === 'null') headers.set('Origin', 'null');

  if (spec.ip === 'one') headers.set('CF-Connecting-IP', '203.0.113.50');
  else if (spec.ip === 'garbage') headers.set('CF-Connecting-IP', 'not an ip');

  headers.set(spec.extraHeaderName, spec.extraHeaderValue);

  const init: RequestInit = { method, headers };
  if (body !== null) init.body = body;
  return new Request(`${ORIGIN}${pathname}${spec.query}`, init);
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

function loggedEvents(logs: readonly string[]): string[] {
  const events: string[] = [];
  for (const line of logs) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null) {
        const event = (parsed as { event?: unknown }).event;
        if (typeof event === 'string') events.push(event);
      }
    } catch {
      events.push('<not json>');
    }
  }
  return events;
}

// Asserts the four items of the header. Messages never include a request or response body, so
// a failing run does not print caller data.
async function expectWellBehaved(app: App, request: Request, logs: string[]): Promise<void> {
  const { pathname } = new URL(request.url);
  const method = request.method;

  // 1. `fetch` resolves. A rejection fails the property.
  const response = await app.fetch(request);
  const text = await response.text();

  // 2. Status set.
  expect(ALLOWED_STATUS.has(response.status), `unexpected status ${String(response.status)} for ${method} ${pathname}`).toBe(true);

  // 3. JSON body, except the clip and the deck page when they succeed, and an empty 204.
  // A HEAD response has no body to check.
  if (method !== 'HEAD') {
    const type = (response.headers.get('Content-Type') ?? '').toLowerCase();
    const isJson = type.startsWith('application/json');
    const exempt =
      response.status >= 200 &&
      response.status < 300 &&
      !isJson &&
      (pathname.startsWith('/d/') || pathname === '/demo' || pathname === '/api/call/greeting-clip');
    if (response.status === 204) {
      expect(text, `204 with a body for ${method} ${pathname}`).toBe('');
    } else if (!exempt) {
      let parsed: unknown;
      let ok = true;
      try {
        parsed = JSON.parse(text);
      } catch {
        ok = false;
      }
      expect(ok, `non-JSON body (status ${String(response.status)}) for ${method} ${pathname}`).toBe(true);
      if (response.status >= 400) {
        const error = (parsed as { error?: { code?: unknown; message?: unknown } } | null)?.error;
        expect(typeof error?.code, `error body without a code for ${method} ${pathname}`).toBe('string');
        expect(typeof error?.message, `error body without a message for ${method} ${pathname}`).toBe('string');
      }
    }
  }

  // 4. No unexpected exception.
  expect(loggedEvents(logs), `unhandled exception for ${method} ${pathname}`).not.toContain('unhandled');
}

describe('every route answers with a known status and a JSON body (US-02.9)', () => {
  it(
    'for arbitrary method, path, headers and body, the Worker never throws',
    async () => {
      const arbs = makeArbs(world);
      await fc.assert(
        fc.asyncProperty(arbs.spec, async (spec) => {
          await resetCase(world);
          await expectWellBehaved(world.app, buildRequest(spec, world), world.logs);
        }),
        { numRuns: RUNS },
      );
    },
    600_000,
  );

  it('answers every route of the table once with a matching, minimal request', async () => {
    const id = world.ids[0] ?? 'x';
    for (const route of ROUTES) {
      await resetCase(world);
      const headers = new Headers({ 'CF-Connecting-IP': '203.0.113.51' });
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
      await expectWellBehaved(world.app, new Request(`${ORIGIN}${path}`, init), world.logs);
    }
  }, 120_000);

  it('answers an unknown path under /api/ with 404 JSON and a known method with 405 and Allow', async () => {
    await resetCase(world);
    const unknown = await world.app.fetch(new Request(`${ORIGIN}/api/nothing/here`));
    expect(unknown.status).toBe(404);
    expect(JSON.parse(await unknown.text())).toEqual({
      error: { code: 'not_found', message: expect.any(String) as string },
    });

    const wrongMethod = await world.app.fetch(new Request(`${ORIGIN}/api/owner/settings`, { method: 'DELETE' }));
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('Allow')).not.toBeNull();
    await wrongMethod.text();
  });
});
