// @project worker
// W100 (US-08, US-09, US-10, US-07.10, worker-api design 4.1, 6.1, 6.2). Red until W101 adds
// `src/worker/routes/call-start.ts`.
//
// Pins the shape of `routes/call-start.ts` (W101). The handler is called with a `ParsedRequest`
// and fake `Deps` (task deviation 7). The router has already applied the `call_start` rate limit
// and parsed the JSON body, so this file does not test the limit. It does test the validation of
// the parsed body.
//
//   export function handleCallStart(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// `req.body` is the parsed JSON value (`unknown`). The handler validates it with
// `validateStartRequest`. The call page sends the value of `?from=` as `page` in the body.
//
// Normal start (200 `StartResponse`):
//   - `seq` is 1 and `serverNowMs` is `deps.now()`.
//   - `callToken` is 128 random bits, base64url (22 characters). Only its SHA-256 is stored, in
//     `calls.token_hash`. The token itself appears in no column.
//   - One `calls` row is inserted: status `live`, source `call`, version 1, `page` and
//     `caller_lang` from the request, `state_json` after the first `step` (tag `greeting`),
//     `ctx_json` the snapshot of `snapshotAtStart`, `meta_json` all false, `dialogue_json` holding
//     the greeting machine line, `device_hash = HMAC(DEVICE_SALT, deviceId)` or NULL.
//   - `actions` are the core's client-visible effects of `start`, in order. The greeting is the
//     core template `greeting` for the default page and for `page100` (the client resolves the
//     page text from PAGES, design O-4). `heard_before` comes first for a flagged device and
//     `snoozed` last for a snoozed caller. The owner's personal line is a `personal` speak.
//   - A `deviceId` that fails the shape check is ignored, not rejected: the call starts with a
//     NULL `device_hash`. An unknown `page` becomes `default`.
//
// Refusals:
//   - Budget `low` or `spent` (US-07.2, 07.6): 200 with `ended: true`, `endKind: 'out_of_tape'`,
//     `retryAfterSec = secondsToUtcMidnight(now)`, one `out_of_tape` speak. No row. No AI call.
//   - No settings row yet (no owner, US-08.6): 503 `ai_unavailable`. No row.
//   - Salts missing (`deps.secrets === null`, US-31.1): a 5xx error. No row.
//   - Rule `ignore` or `never` (US-08.7): 200 with `ended: true`, `endKind: 'not_taking_calls'`,
//     one `not_taking_calls` speak, a random token that is not stored, no row, no AI call, and
//     no more D1 reads than a normal start. The key set equals the normal response's.
//   - A body that fails `validateStartRequest`: 400 `bad_request`. No row.
//
// The response never holds the rule, a snooze, a flag, a verdict or the owner's name for the
// caller (US-08.10), except what the spoken template lines themselves say.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { StartResponse } from '../../src/shared/api';
import { secondsToUtcMidnight, utcDay } from '../../src/worker/budget';
import { hmac, sha256 } from '../../src/worker/crypto';
import { createCaller } from '../../src/worker/db/callers';
import type { NewCaller } from '../../src/worker/db/callers';
import { insertCall } from '../../src/worker/db/calls';
import { parseCtx, parseDialogue, parseMeta, parseState } from '../../src/worker/db/rows';
import type { CallRow } from '../../src/worker/db/rows';
import { insertDefaults, loadSettings, saveSettings } from '../../src/worker/db/settings';
import { addNeurons, markQuotaHit } from '../../src/worker/db/usage';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { handleCallStart } from '../../src/worker/routes/call-start';
import type { ParsedRequest } from '../../src/worker/router';
import type { PutSettingsRequest } from '../../src/shared/api';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('call-start.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
// 2026-11-15 12:00 UTC is 17:00 in Asia/Dushanbe (UTC+5, no DST).
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = utcDay(T0);

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};

// Invented device ids that pass the 16 to 64 character shape check.
const DEVICE_ID = 'device-id-aaaaaaaaaaaa-0001';
const OTHER_DEVICE_ID = 'device-id-bbbbbbbbbbbb-0002';

const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;
const KEYS = [
  'actions',
  'callToken',
  'endKind',
  'ended',
  'page',
  'retryAfterSec',
  'seq',
  'serverNowMs',
];

interface Harness {
  readonly deps: Deps;
  readonly ai: FakeAi;
}

// A counter-based `random`, so ids and tokens differ from one call to the next.
function makeRandom(): (n: number) => Uint8Array {
  let calls = 0;
  return (n) => {
    calls += 1;
    return new Uint8Array(n).map((_, i) => (calls * 37 + i * 11 + 1) % 256);
  };
}

function harness(overrides: Partial<Deps> = {}): Harness {
  const ai = createFakeAi();
  const clock = createFakeClock(T0);
  const deps: Deps = {
    db,
    ai,
    // Start never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('call-start.test: start must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: makeRandom(),
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: () => undefined,
    origin: ORIGIN,
    ...overrides,
  };
  return { deps, ai };
}

function parsed(body: unknown): ParsedRequest {
  const url = new URL(`${ORIGIN}/api/call/start`);
  return {
    request: new Request(url, { method: 'POST' }),
    url,
    params: {},
    body,
  };
}

async function start(h: Harness, body: unknown): Promise<Response> {
  return handleCallStart(parsed(body), h.deps);
}

async function startOk(h: Harness, body: unknown): Promise<StartResponse> {
  const res = await start(h, body);
  expect(res.status).toBe(200);
  return res.json<StartResponse>();
}

function bytesOf(buffer: ArrayBuffer | null): number[] | null {
  return buffer === null ? null : Array.from(new Uint8Array(buffer));
}

function arr(bytes: Uint8Array): number[] {
  return Array.from(bytes);
}

async function allCalls(): Promise<CallRow[]> {
  const result = await db.prepare('SELECT * FROM calls ORDER BY created_at, id').all<CallRow>();
  return result.results;
}

async function onlyCall(): Promise<CallRow> {
  const rows = await allCalls();
  expect(rows).toHaveLength(1);
  const row = rows[0];
  if (row === undefined) throw new Error('call-start.test: expected one call row');
  return row;
}

async function deviceHash(deviceId: string): Promise<Uint8Array> {
  return hmac(SECRETS.deviceSalt, deviceId);
}

async function setSettings(patch: Partial<PutSettingsRequest>): Promise<void> {
  const current = await loadSettings(db);
  if (current === null) throw new Error('call-start.test: settings row is missing');
  await saveSettings(db, { ...current, ...patch }, T0);
}

let nextId = 0;
function id22(prefix: string): string {
  nextId += 1;
  return `${prefix}${String(nextId).padStart(22 - prefix.length, '0')}`;
}

async function addCaller(overrides: Partial<NewCaller> = {}): Promise<string> {
  const id = id22('caller');
  await createCaller(
    db,
    {
      id,
      name: 'Aziz',
      deviceHash: await deviceHash(DEVICE_ID),
      phoneHash: null,
      rule: 'answer',
      snoozeUntilMs: null,
      personalGreeting: null,
      hauntEnabled: null,
      ...overrides,
    },
    T0 - 1_000,
  );
  return id;
}

// An earlier finished call from a device, so the SCAM flag has a row to find.
async function addEarlierScam(hash: Uint8Array): Promise<void> {
  const id = id22('earlier');
  await insertCall(
    db,
    {
      id,
      tokenHash: new Uint8Array(32).fill(0x40 + (nextId % 100)),
      page: 'default',
      callerLang: 'en',
      stateJson: '{}',
      ctxJson: '{}',
      metaJson: '{}',
      dialogueJson: '[]',
      deviceHash: hash,
    },
    T0 - 5_000,
  );
  await db.prepare("UPDATE calls SET kind = 'SCAM' WHERE id = ?").bind(id).run();
}

// Counts the statements a handler prepares, split into reads and writes.
interface Counting {
  readonly db: D1Database;
  readonly sql: string[];
  reads(): number;
}

function counting(inner: D1Database): Counting {
  const sql: string[] = [];
  const proxy = new Proxy(inner, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (prop === 'prepare' && typeof args[0] === 'string') sql.push(args[0]);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return {
    db: proxy,
    sql,
    reads: () => sql.filter((s) => /^\s*SELECT\b/i.test(s)).length,
  };
}

// Template keys are spoken lines, so they may hold words like "snoozed". Everything else in a
// caller-facing body must be free of rule, snooze, flag and verdict words.
// The random token is dropped too, so a chance substring cannot trip the word check.
function withoutTemplateKeys(text: string): string {
  return text
    .replace(/"key":"[a-z_0-9]+"/g, '"key":""')
    .replace(/"callToken":"[A-Za-z0-9_-]+"/g, '"callToken":""');
}

const FORBIDDEN = /rule|snooze|flag|scam|sales|haunt|blocked|ignore|never|not_now|answer|Aziz/i;

beforeEach(async () => {
  nextId = 0;
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, T0 - 10_000);
});

describe('normal start (US-08.8, 08.9, 08.11)', () => {
  it('returns a StartResponse with seq 1 and the greeting speak', async () => {
    const h = harness();
    const res = await startOk(h, { lang: 'en' });
    expect(Object.keys(res).sort()).toEqual(KEYS);
    expect(res.seq).toBe(1);
    expect(res.serverNowMs).toBe(T0);
    expect(res.ended).toBe(false);
    expect(res.endKind).toBeNull();
    expect(res.retryAfterSec).toBeNull();
    expect(res.page).toBe('default');
    expect(res.callToken).toMatch(TOKEN_RE);
    expect(res.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
  });

  it('speaks the greeting in the language of the request', async () => {
    const h = harness();
    for (const lang of ['en', 'ru', 'tg'] as const) {
      const res = await startOk(h, { lang });
      expect(res.actions).toEqual([
        { tag: 'speak', say: { kind: 'template', key: 'greeting', lang }, style: 'normal' },
      ]);
    }
  });

  it('sends the response as JSON', async () => {
    const h = harness();
    const res = await start(h, { lang: 'en' });
    expect(res.headers.get('Content-Type')?.toLowerCase()).toContain('application/json');
  });

  it('stores one live call row for the request', async () => {
    const h = harness();
    await startOk(h, { lang: 'ru', deviceId: DEVICE_ID });
    const row = await onlyCall();
    expect(row.status).toBe('live');
    expect(row.source).toBe('call');
    expect(row.version).toBe(1);
    expect(row.page).toBe('default');
    expect(row.caller_lang).toBe('ru');
    expect(row.created_at).toBe(T0);
    expect(row.last_activity_at).toBe(T0);
    expect(row.busy_until).toBe(0);
    expect(row.ended_at).toBeNull();
    expect(row.kind).toBeNull();
    expect(row.brief_json).toBeNull();
  });

  it('stores the SHA-256 of the token and not the token', async () => {
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    const row = await onlyCall();

    expect(bytesOf(row.token_hash)).toEqual(arr(await sha256(res.callToken)));
    // The token's own bytes are not what was stored.
    expect(bytesOf(row.token_hash)).not.toEqual(arr(new TextEncoder().encode(res.callToken)));
    // No text column holds the token.
    for (const [name, value] of Object.entries(row)) {
      if (typeof value === 'string') {
        expect(value, name).not.toContain(res.callToken);
      }
    }
    const matches = await db
      .prepare('SELECT COUNT(*) AS n FROM calls WHERE token_hash = ?')
      .bind((await sha256(res.callToken)).slice().buffer)
      .first<{ n: number }>();
    expect(matches?.n).toBe(1);
  });

  it('gives two starts different tokens and different row ids', async () => {
    const h = harness();
    const a = await startOk(h, { lang: 'en' });
    const b = await startOk(h, { lang: 'en' });
    expect(a.callToken).not.toBe(b.callToken);
    const rows = await allCalls();
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  });

  it('stores the state after the first step, the snapshot and empty meta', async () => {
    const h = harness();
    await startOk(h, { lang: 'en' });
    const row = await onlyCall();

    const state = parseState(row.state_json);
    expect(state.ok).toBe(true);
    if (state.ok) {
      expect(state.value.tag).toBe('greeting');
      expect(state.value.data.lang).toBe('en');
      expect(state.value.data.questionsAsked).toBe(0);
    }

    const ctx = parseCtx(row.ctx_json);
    expect(ctx.ok).toBe(true);
    if (ctx.ok) {
      expect(ctx.value.rule).toBe('answer');
      expect(ctx.value.greeting).toEqual({ kind: 'standard', key: 'greeting' });
    }

    const meta = parseMeta(row.meta_json);
    expect(meta).toEqual({ ok: true, value: { haveName: false, haveReason: false, lastHauntMove: null } });
    expect(JSON.parse(row.flags_json)).toEqual([]);
    expect(row.phone_status).toBe('withheld');
    expect(row.phone_e164).toBeNull();
  });

  it('stores the greeting as the first machine line', async () => {
    const h = harness();
    await startOk(h, { lang: 'ru' });
    const row = await onlyCall();
    const lines = parseDialogue(row.dialogue_json);
    expect(lines).toEqual({
      ok: true,
      value: [
        {
          r: 'm',
          say: { kind: 'template', key: 'greeting', lang: 'ru' },
          at: T0,
          p: 'screen',
        },
      ],
    });
  });

  it('makes no AI call', async () => {
    const h = harness();
    await startOk(h, { lang: 'en' });
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(h.ai.neurons).toBe(0);
  });

  it('starts while the budget is still ok', async () => {
    await addNeurons(db, DAY, 7_999);
    const h = harness();
    const res = await startOk(h, { lang: 'en' });
    expect(res.ended).toBe(false);
    expect(await allCalls()).toHaveLength(1);
  });

  it('uses the clock of deps, not the real clock', async () => {
    const clock = createFakeClock(T0 + 5 * HOUR);
    const h = harness({ now: clock.now });
    const res = await startOk(h, { lang: 'en' });
    expect(res.serverNowMs).toBe(T0 + 5 * HOUR);
    expect((await onlyCall()).created_at).toBe(T0 + 5 * HOUR);
  });
});

describe('device id (US-08.1, 08.3, US-31.4, 31.5)', () => {
  it('stores HMAC(DEVICE_SALT, deviceId) and never the raw id', async () => {
    const h = harness();
    await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    const row = await onlyCall();
    expect(bytesOf(row.device_hash)).toEqual(arr(await deviceHash(DEVICE_ID)));
    for (const [name, value] of Object.entries(row)) {
      if (typeof value === 'string') {
        expect(value, name).not.toContain(DEVICE_ID);
      }
    }
  });

  it('gives different devices different hashes', async () => {
    const h = harness();
    await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    await startOk(h, { lang: 'en', deviceId: OTHER_DEVICE_ID });
    const hashes = (await allCalls()).map((r) => JSON.stringify(bytesOf(r.device_hash)));
    expect(new Set(hashes).size).toBe(2);
  });

  it('stores no device hash when no id was sent', async () => {
    const h = harness();
    await startOk(h, { lang: 'en' });
    expect((await onlyCall()).device_hash).toBeNull();
  });

  it.each([
    'short',
    '',
    'has spaces in it and is long enough',
    'bad/chars/in/this/id/aaaaaaaa',
    'a'.repeat(65),
    42,
    null,
    { id: 'x' },
  ])('ignores a bad deviceId %j and still starts the call', async (deviceId) => {
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId });
    expect(res.ended).toBe(false);
    expect(res.actions).toHaveLength(1);
    expect((await onlyCall()).device_hash).toBeNull();
  });
});

describe('page (US-09)', () => {
  it('stores page100 and returns it', async () => {
    const h = harness();
    const res = await startOk(h, { lang: 'en', page: 'page100' });
    expect(res.page).toBe('page100');
    expect((await onlyCall()).page).toBe('page100');
  });

  it('uses the page greeting for page100, with the core key', async () => {
    const h = harness();
    const res = await startOk(h, { lang: 'en', page: 'page100' });
    const row = await onlyCall();
    const ctx = parseCtx(row.ctx_json);
    expect(ctx.ok).toBe(true);
    if (ctx.ok) expect(ctx.value.greeting).toEqual({ kind: 'page', key: 'greeting' });
    // The client resolves the page text from PAGES, so the action is the core template.
    expect(res.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
  });

  it.each([undefined, '', 'PAGE100', 'page 100', '__proto__', 'constructor', 'other', 42, null])(
    'turns an unknown page %j into default without an error',
    async (page) => {
      const h = harness();
      const res = await startOk(h, { lang: 'en', page });
      expect(res.page).toBe('default');
      expect((await onlyCall()).page).toBe('default');
    },
  );

  it('rejects a page string over 64 characters', async () => {
    const h = harness();
    const res = await start(h, { lang: 'en', page: 'p'.repeat(65) });
    expect(res.status).toBe(400);
    expect(await allCalls()).toHaveLength(0);
  });

  it('changes nothing but the page greeting: the response has the same keys', async () => {
    const h = harness();
    const normal = await startOk(h, { lang: 'en' });
    const page = await startOk(h, { lang: 'en', page: 'page100' });
    expect(Object.keys(page).sort()).toEqual(Object.keys(normal).sort());
    expect(page.seq).toBe(normal.seq);
    expect(page.ended).toBe(normal.ended);
  });
});

describe('request validation (US-08.1, US-02.5)', () => {
  it.each([
    [{}],
    [{ lang: 'de' }],
    [{ lang: 'EN' }],
    [{ lang: 7 }],
    [{ lang: null }],
    [null],
    ['en'],
    [[]],
    [undefined],
  ])('answers 400 bad_request for %j and stores no row', async (body) => {
    const h = harness();
    const res = await start(h, body);
    expect(res.status).toBe(400);
    const parsedBody = await res.json<{ error: { code: string } }>();
    expect(parsedBody.error.code).toBe('bad_request');
    expect(await allCalls()).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('ignores unknown fields and never copies them into the row', async () => {
    const h = harness();
    await startOk(h, { lang: 'en', rule: 'never', kind: 'SCAM', extra: 'zzz-unknown-field' });
    const row = await onlyCall();
    expect(row.kind).toBeNull();
    expect(JSON.stringify(row)).not.toContain('zzz-unknown-field');
  });
});

describe('budget refusal (US-07.6, 07.10, US-08.6)', () => {
  async function expectOutOfTape(h: Harness, lang: 'en' | 'ru' | 'tg' = 'en'): Promise<void> {
    const normalKeys = KEYS;
    const res = await start(h, { lang, deviceId: DEVICE_ID });
    expect(res.status).toBe(200);
    const body = await res.json<StartResponse>();
    expect(Object.keys(body).sort()).toEqual(normalKeys);
    expect(body.ended).toBe(true);
    expect(body.endKind).toBe('out_of_tape');
    expect(body.retryAfterSec).toBe(secondsToUtcMidnight(T0));
    expect(body.retryAfterSec).toBeGreaterThan(0);
    expect(body.seq).toBe(1);
    expect(body.serverNowMs).toBe(T0);
    expect(body.callToken).toMatch(TOKEN_RE);
    expect(body.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'out_of_tape', lang }, style: 'normal' },
    ]);
    // No row, so the token cannot match anything.
    expect(await allCalls()).toHaveLength(0);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  }

  it('refuses at the low line, with out_of_tape and retryAfterSec', async () => {
    await addNeurons(db, DAY, 8_000);
    await expectOutOfTape(harness());
  });

  it('refuses just under the spent line', async () => {
    await addNeurons(db, DAY, 9_499);
    await expectOutOfTape(harness());
  });

  it('refuses at the spent line', async () => {
    await addNeurons(db, DAY, 9_500);
    await expectOutOfTape(harness());
  });

  it('refuses after the adapter reported quota, even with a small estimate', async () => {
    await addNeurons(db, DAY, 10);
    await markQuotaHit(db, DAY);
    await expectOutOfTape(harness());
  });

  it('speaks the line in the language of the request', async () => {
    await addNeurons(db, DAY, 9_500);
    await expectOutOfTape(harness(), 'ru');
  });

  it('counts the seconds to the next UTC midnight from the injected clock', async () => {
    const lateClock = createFakeClock(Date.UTC(2026, 10, 15, 23, 59, 30));
    await addNeurons(db, utcDay(lateClock.now()), 9_000);
    const h = harness({ now: lateClock.now });
    const body = await startOk(h, { lang: 'en' });
    expect(body.retryAfterSec).toBe(30);
  });

  it("does not use yesterday's usage", async () => {
    await addNeurons(db, utcDay(T0 - 24 * HOUR), 9_900);
    const h = harness();
    const res = await startOk(h, { lang: 'en' });
    expect(res.ended).toBe(false);
  });

  it('starts a normal call again on a new UTC day', async () => {
    await addNeurons(db, DAY, 9_900);
    const nextDay = createFakeClock(T0 + 24 * HOUR);
    const h = harness({ now: nextDay.now });
    const res = await startOk(h, { lang: 'en' });
    expect(res.ended).toBe(false);
    expect(await allCalls()).toHaveLength(1);
  });
});

describe('no owner and missing salts (US-08.6, US-31.1)', () => {
  it('answers 503 ai_unavailable when no settings row exists, and stores no row', async () => {
    await db.prepare('DELETE FROM settings').run();
    const h = harness();
    const res = await start(h, { lang: 'en' });
    expect(res.status).toBe(503);
    const body = await res.json<{ error: { code: string } }>();
    expect(body.error.code).toBe('ai_unavailable');
    expect(await allCalls()).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('refuses with a 5xx and stores no row when the salts are missing', async () => {
    const h = harness({ secrets: null });
    const res = await start(h, { lang: 'en', deviceId: DEVICE_ID });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(await allCalls()).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });
});

describe('Ignore and Never (US-08.7, US-10.8, tech.md)', () => {
  async function ignoredBody(h: Harness): Promise<StartResponse> {
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    return res;
  }

  it.each(['ignore', 'never'] as const)(
    'a caller with rule %s gets not_taking_calls, ended, and no row',
    async (rule) => {
      await addCaller({ rule });
      const h = harness();
      const res = await ignoredBody(h);
      expect(Object.keys(res).sort()).toEqual(KEYS);
      expect(res.ended).toBe(true);
      expect(res.endKind).toBe('not_taking_calls');
      expect(res.retryAfterSec).toBeNull();
      expect(res.seq).toBe(1);
      expect(res.serverNowMs).toBe(T0);
      expect(res.actions).toEqual([
        { tag: 'speak', say: { kind: 'template', key: 'not_taking_calls', lang: 'en' }, style: 'normal' },
      ]);
      expect(await allCalls()).toHaveLength(0);
    },
  );

  it('the owner default rule ignore also ends the call, for an unknown device', async () => {
    await setSettings({ defaultRule: 'ignore' });
    const h = harness();
    const res = await startOk(h, { lang: 'en' });
    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('not_taking_calls');
    expect(await allCalls()).toHaveLength(0);
  });

  it('has the same key set and token shape as a normal start', async () => {
    const normalHarness = harness();
    const normal = await startOk(normalHarness, { lang: 'en', deviceId: OTHER_DEVICE_ID });

    await addCaller({ rule: 'never' });
    const h = harness();
    const ignored = await ignoredBody(h);

    expect(Object.keys(ignored).sort()).toEqual(Object.keys(normal).sort());
    expect(typeof ignored.callToken).toBe(typeof normal.callToken);
    expect(ignored.callToken).toMatch(TOKEN_RE);
    expect(ignored.page).toBe(normal.page);
  });

  it('returns a random token that is not stored anywhere', async () => {
    await addCaller({ rule: 'never' });
    const h = harness();
    const a = await ignoredBody(h);
    const b = await ignoredBody(h);
    expect(a.callToken).toMatch(TOKEN_RE);
    expect(a.callToken).not.toBe(b.callToken);
    for (const token of [a.callToken, b.callToken]) {
      const found = await db
        .prepare('SELECT COUNT(*) AS n FROM calls WHERE token_hash = ?')
        .bind((await sha256(token)).slice().buffer)
        .first<{ n: number }>();
      expect(found?.n).toBe(0);
    }
    expect(await allCalls()).toHaveLength(0);
  });

  it('makes no AI call and no more D1 reads than a normal start', async () => {
    const normalCounter = counting(db);
    const normalHarness = harness({ db: normalCounter.db });
    await startOk(normalHarness, { lang: 'en', deviceId: DEVICE_ID });
    const normalReads = normalCounter.reads();
    await db.prepare('DELETE FROM calls').run();

    await addCaller({ rule: 'never' });
    const ignoredCounter = counting(db);
    const h = harness({ db: ignoredCounter.db });
    await ignoredBody(h);

    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(ignoredCounter.reads()).toBeLessThanOrEqual(normalReads);
    expect(ignoredCounter.sql.some((s) => /INSERT\s+INTO\s+calls/i.test(s))).toBe(false);
    expect(normalReads).toBeGreaterThan(0);
  });

  it('the response holds no rule, no verdict and no name outside the template key', async () => {
    await addCaller({ name: 'Aziz', rule: 'never' });
    const h = harness();
    const res = await start(h, { lang: 'en', deviceId: DEVICE_ID });
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(FORBIDDEN);
  });

  it('a Never caller is not counted as a normal call on the next day either', async () => {
    await addCaller({ rule: 'never' });
    const later = createFakeClock(T0 + 400 * 24 * HOUR);
    const h = harness({ now: later.now });
    const res = await ignoredBody(h);
    expect(res.endKind).toBe('not_taking_calls');
  });

  it('is applied by device hash only: a rule that has only a number hash does nothing', async () => {
    await addCaller({ deviceHash: null, phoneHash: new Uint8Array(32).fill(0xc3), rule: 'never' });
    const h = harness();
    const res = await ignoredBody(h);
    expect(res.ended).toBe(false);
    expect(await allCalls()).toHaveLength(1);
  });
});

describe('flagged device (US-10.5, voice.md)', () => {
  it('says heard_before and then the greeting', async () => {
    await addEarlierScam(await deviceHash(DEVICE_ID));
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    expect(res.ended).toBe(false);
    expect(res.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'heard_before', lang: 'en' }, style: 'normal' },
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
  });

  it('stores both lines and the flag in the snapshot, not in the response', async () => {
    const hash = await deviceHash(DEVICE_ID);
    await addEarlierScam(hash);
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    const rows = (await allCalls()).filter((r) => r.kind === null);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (row === undefined) throw new Error('call-start.test: expected the new row');
    const ctx = parseCtx(row.ctx_json);
    expect(ctx.ok).toBe(true);
    if (ctx.ok) expect(ctx.value.deviceFlaggedScam).toBe(true);
    const lines = parseDialogue(row.dialogue_json);
    expect(lines.ok).toBe(true);
    if (lines.ok) expect(lines.value).toHaveLength(2);
    expect(JSON.stringify(res)).not.toMatch(/deviceFlaggedScam|SCAM/);
  });

  it('does not say it for another device or for no device', async () => {
    await addEarlierScam(await deviceHash(OTHER_DEVICE_ID));
    const h = harness();
    const other = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    const none = await startOk(h, { lang: 'en' });
    for (const res of [other, none]) {
      expect(res.actions).toEqual([
        { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
      ]);
    }
  });

  it('is the same normal style, never possessed', async () => {
    await addEarlierScam(await deviceHash(DEVICE_ID));
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    for (const action of res.actions) {
      if (action.tag === 'speak') expect(action.style).toBe('normal');
    }
  });
});

describe('snoozed caller (US-10.1, voice.md)', () => {
  it('says the greeting and then snoozed, and starts a normal live call', async () => {
    await addCaller({ rule: 'not_now', snoozeUntilMs: T0 + HOUR });
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    expect(res.ended).toBe(false);
    expect(res.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
      { tag: 'speak', say: { kind: 'template', key: 'snoozed', lang: 'en' }, style: 'normal' },
    ]);
    const row = await onlyCall();
    expect(row.status).toBe('live');
  });

  it('keeps the response free of the rule and the snooze end', async () => {
    await addCaller({ rule: 'not_now', snoozeUntilMs: T0 + HOUR });
    const h = harness();
    const res = await start(h, { lang: 'en', deviceId: DEVICE_ID });
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(FORBIDDEN);
    expect(text).not.toContain(String(T0 + HOUR));
  });

  it('speaks snoozed for a snooze that is until cleared', async () => {
    await addCaller({ rule: 'not_now', snoozeUntilMs: null });
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    expect(res.actions).toHaveLength(2);
  });

  it('does not say snoozed once the snooze has ended', async () => {
    await addCaller({ rule: 'not_now', snoozeUntilMs: T0 });
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    expect(res.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
  });
});

describe('personal greeting (US-10.7)', () => {
  it("speaks the owner's own words for the matched caller", async () => {
    await addCaller({ personalGreeting: "Mom, I'm in class, I'll call after four." });
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: DEVICE_ID });
    expect(res.actions).toEqual([
      {
        tag: 'speak',
        say: { kind: 'personal', text: "Mom, I'm in class, I'll call after four.", lang: 'en' },
        style: 'normal',
      },
    ]);
  });

  it('does not use it for another device', async () => {
    await addCaller({ personalGreeting: 'Not for you.' });
    const h = harness();
    const res = await startOk(h, { lang: 'en', deviceId: OTHER_DEVICE_ID });
    expect(res.actions).toEqual([
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
    ]);
  });

  it('keeps the caller name out of the response', async () => {
    await addCaller({ name: 'Zebulon Quux', personalGreeting: 'Hello there.' });
    const h = harness();
    const res = await start(h, { lang: 'en', deviceId: DEVICE_ID });
    expect(await res.text()).not.toContain('Zebulon');
  });
});

describe('quiet hours (US-10.3, voice.md)', () => {
  const quiet = { enabled: true, start: '16:00', end: '18:00', tz: 'Asia/Dushanbe' };

  it('changes no spoken line', async () => {
    const hNormal = harness();
    const normal = await startOk(hNormal, { lang: 'en' });
    await db.prepare('DELETE FROM calls').run();

    await setSettings({ quietHours: quiet });
    const hQuiet = harness();
    const inQuiet = await startOk(hQuiet, { lang: 'en' });

    expect(inQuiet.actions).toEqual(normal.actions);
    expect(inQuiet.ended).toBe(false);
    expect(Object.keys(inQuiet).sort()).toEqual(Object.keys(normal).sort());
  });

  it('is kept in the snapshot and the state for the brief, not in the response', async () => {
    await setSettings({ quietHours: quiet });
    const h = harness();
    const res = await start(h, { lang: 'en' });
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(/quiet/i);

    const row = await onlyCall();
    const ctx = parseCtx(row.ctx_json);
    expect(ctx.ok).toBe(true);
    if (ctx.ok) expect(ctx.value.quietHours).toBe(true);
    const state = parseState(row.state_json);
    expect(state.ok).toBe(true);
    if (state.ok) expect(state.value.data.quietHours).toBe(true);
  });

  it('is false outside the range', async () => {
    await setSettings({ quietHours: { ...quiet, start: '22:00', end: '23:00' } });
    const h = harness();
    await startOk(h, { lang: 'en' });
    const ctx = parseCtx((await onlyCall()).ctx_json);
    expect(ctx.ok).toBe(true);
    if (ctx.ok) expect(ctx.value.quietHours).toBe(false);
  });
});

describe('what the response never holds (US-08.10, US-13.3)', () => {
  it('a normal start has no rule, flag, verdict or counter words outside template keys', async () => {
    const h = harness();
    const res = await start(h, { lang: 'en', deviceId: DEVICE_ID, page: 'page100' });
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(FORBIDDEN);
  });

  it('the stored call token is not echoed anywhere but the callToken field', async () => {
    const h = harness();
    const res = await startOk(h, { lang: 'en' });
    const { callToken, ...rest } = res;
    expect(JSON.stringify(rest)).not.toContain(callToken);
  });
});
