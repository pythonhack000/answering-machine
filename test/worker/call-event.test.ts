// @project worker
// W104 (US-12, US-16.2, US-16.4, US-13, US-14.7, worker-api design 4.1, 6.2, 6.3, 6.9).
// Red until W105 adds `src/worker/routes/call-event.ts`.
//
// Pins the shape of `routes/call-event.ts` (W105). The handler is called with a `ParsedRequest`
// and fake `Deps` (task deviation 7). The router has already applied the `call_event` rate
// limit, the `Content-Type` gate and the byte cap, and has parsed the JSON body into
// `req.body`, so this file does not test those. It does test everything the handler decides.
//
//   export function handleCallEvent(req: ParsedRequest, deps: Deps): Promise<Response>;
//
// Body: `{ token?, seq, event }`. The token may instead come in the `X-Call-Token` header, so
// `navigator.sendBeacon` can carry a hangup. `req.request.body` is never read.
//
// Order of work:
//   1. `validateCallEventRequest(req.body, req.request.headers.get('X-Call-Token'))`. A bad
//      shape, a missing token or seq, an unknown tag, a Worker-only tag or bad `digits` gives
//      400 `bad_request`. No D1 write and no AI call.
//   2. `withCall(deps, token, seq, ...)`. An unknown or finished token gives 401 `unauthorized`,
//      a wrong `seq` gives 409 `stale`, a held lock gives 409 `busy`. No AI call on any of
//      these. Exception: a `hangup` whose token is unknown or finished is not an error. It
//      answers 200 with `ended: true`, `endKind: 'done'` and no actions, so a repeated or
//      beaconed hangup is idempotent (US-12.6).
//   3. A pending owner command (`pending_cmd`) is fed first (`owner_haunt` or `owner_stop`),
//      then the caller's event. The command is cleared in the save.
//   4. `drive`, `finishCall` and the save through `withCall`, then `settleCall`. A finishing
//      event never waits for the classifier: it is handed to `deps.waitUntil` (US-12.4).
//
// No event of the nine ever calls Whisper, and none of them asks the model. The only AI call
// a request can cause is the classifier, after the response is ready.
//
// Response (200 `CallResponse`): `seq` is the new stored `version`, `serverNowMs` is
// `deps.now()`, `ended` and `endKind` come from the finish, `actions` are the core's
// client-visible effects in order. The body never holds a verdict, flag, rule or counter
// (US-13.3).
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { CallState } from '../../src/core';
import type { CallResponse } from '../../src/shared/api';
import { sha256 } from '../../src/worker/crypto';
import { insertCall } from '../../src/worker/db/calls';
import { parseDialogue, parseState } from '../../src/worker/db/rows';
import type { CallMeta, CallRow, CtxSnapshot, StoredLine } from '../../src/worker/db/rows';
import { insertDefaults } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { handleCallEvent } from '../../src/worker/routes/call-event';
import type { ParsedRequest } from '../../src/worker/router';
import { OTHER_TEST_NUMBER, TEST_NUMBER, stateAt } from '../core/helpers/machine-fixtures';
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
  throw new Error('call-event.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const HAUNT_CAP_MS = 600_000;

// Invented token and id. Not real credentials. The tokens pass the 16 to 64 character check.
const TOKEN = 'invented-call-token-event-0001';
const OTHER_TOKEN = 'invented-call-token-event-9999';
const ID = 'call-event-aaaaaaaaaa1';

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).fill(1),
  deviceSalt: new Uint8Array(32).fill(2),
  phoneSalt: new Uint8Array(32).fill(3),
  setupToken: '',
};

const SNAPSHOT: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: { defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null } },
};
const META: CallMeta = { haveName: false, haveReason: false, lastHauntMove: null };

const GREETING: StoredLine = {
  r: 'm',
  say: { kind: 'template', key: 'greeting', lang: 'en' },
  at: T0 - 30_000,
  p: 'screen',
};
const SPOKEN: readonly StoredLine[] = [
  GREETING,
  { r: 'c', t: 'Hello, this is Aziz about the bicycle.', at: T0 - 25_000, p: 'screen' },
  {
    r: 'm',
    say: { kind: 'generated', text: 'What would you like to know?', lang: 'en' },
    at: T0 - 20_000,
    p: 'screen',
  },
];

const KEYS = ['actions', 'endKind', 'ended', 'retryAfterSec', 'seq', 'serverNowMs'];
const TYPED = '+992 90 000 0000';

// States the tests start from. Counters match what the state would hold in a real call.
const SCREENED = { questionsAsked: 2, callerTurns: 2 } as const;
const GREETING_STATE: CallState = stateAt('greeting');
const LISTENING: CallState = stateAt('listening');
const ASKING_ONE: CallState = stateAt('asking', { questionsAsked: 1, callerTurns: 1 });
const ASK_NUMBER: CallState = stateAt('ask_number', SCREENED);
const READBACK: CallState = stateAt('readback', SCREENED);
const CLOSING: CallState = stateAt('closing', {
  ...SCREENED,
  confirmedNumber: TEST_NUMBER,
  classifyEmitted: true,
});

// A Haunt that started `agoMs` before the request.
function hauntedFor(agoMs: number): CallState {
  return stateAt('haunt', SCREENED, { startedAtMs: T0 - agoMs, phase: 'listening' });
}

interface Harness {
  readonly deps: Deps;
  readonly ai: FakeAi;
  readonly pending: Promise<unknown>[];
}

// A counter-based `random`, so seeds differ from one call to the next.
function makeRandom(): (n: number) => Uint8Array {
  let calls = 0;
  return (n) => {
    calls += 1;
    return new Uint8Array(n).map((_, i) => (calls * 37 + i * 11 + 1) % 256);
  };
}

function harness(): Harness {
  const ai = createFakeAi();
  // Finishing a call classifies it in the background. An unavailable classifier gives an
  // UNCLASSIFIED brief, so no test needs a model script for that part.
  ai.script.whenAsked('classifier', 'unavailable');
  const pending: Promise<unknown>[] = [];
  const clock = createFakeClock(T0);
  const deps: Deps = {
    db,
    ai,
    // An event never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('call-event.test: an event must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: makeRandom(),
    secrets: SECRETS,
    log: makeLog(() => undefined),
    waitUntil: (p) => {
      pending.push(p);
    },
    origin: ORIGIN,
  };
  return { deps, ai, pending };
}

const OMIT = Symbol('omit');

interface EventOpts {
  // The token in the body. `null` leaves it out.
  readonly token?: string | null;
  // The token in the X-Call-Token header. `null` or absent sets no header.
  readonly headerToken?: string | null;
  readonly seq?: unknown;
  readonly event?: unknown;
  // Replaces the whole body.
  readonly body?: unknown;
}

function parsed(opts: EventOpts): ParsedRequest {
  const url = new URL(`${ORIGIN}/api/call/event`);
  const headers = new Headers({ 'Content-Type': 'application/json' });
  if (typeof opts.headerToken === 'string') headers.set('X-Call-Token', opts.headerToken);

  let body: unknown;
  if ('body' in opts) {
    body = opts.body;
  } else {
    const fields: Record<string, unknown> = {};
    const token = opts.token === undefined ? TOKEN : opts.token;
    if (token !== null) fields['token'] = token;
    const seq = 'seq' in opts ? opts.seq : 1;
    if (seq !== OMIT) fields['seq'] = seq;
    const event = 'event' in opts ? opts.event : { tag: 'speech_done' };
    if (event !== OMIT) fields['event'] = event;
    body = fields;
  }
  return { request: new Request(url, { method: 'POST', headers }), url, params: {}, body };
}

async function send(h: Harness, opts: EventOpts = {}): Promise<Response> {
  return handleCallEvent(parsed(opts), h.deps);
}

async function sendOk(h: Harness, opts: EventOpts = {}): Promise<CallResponse> {
  const res = await send(h, opts);
  expect(res.status).toBe(200);
  return res.json<CallResponse>();
}

async function errorCode(res: Response): Promise<string> {
  const body = await res.json<{ error: { code: string } }>();
  return body.error.code;
}

async function settle(h: Harness): Promise<void> {
  await Promise.all(h.pending);
}

// The classifier starts after the response. Wait until the fake has seen it.
async function waitForChat(h: Harness, n: number): Promise<void> {
  for (let i = 0; i < 400 && h.ai.calls.chat.length < n; i += 1) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

interface BeginOpts {
  readonly lines?: readonly StoredLine[];
  readonly pendingCmd?: 'haunt' | 'stop';
}

async function begin(state: CallState, opts: BeginOpts = {}): Promise<void> {
  await insertCall(
    db,
    {
      id: ID,
      tokenHash: await sha256(TOKEN),
      page: 'default',
      callerLang: state.data.lang,
      stateJson: JSON.stringify(state),
      ctxJson: JSON.stringify(SNAPSHOT),
      metaJson: JSON.stringify(META),
      dialogueJson: JSON.stringify(opts.lines ?? [GREETING]),
      deviceHash: null,
    },
    T0 - 60_000,
  );
  if (opts.pendingCmd !== undefined) {
    await db.prepare('UPDATE calls SET pending_cmd = ? WHERE id = ?').bind(opts.pendingCmd, ID).run();
  }
}

async function loadRow(): Promise<CallRow> {
  const row = await db.prepare('SELECT * FROM calls WHERE id = ?').bind(ID).first<CallRow>();
  if (row === null) throw new Error('call-event.test: no call row');
  return row;
}

async function rowCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return r?.n ?? 0;
}

function stateOf(row: CallRow): CallState {
  const result = parseState(row.state_json);
  if (!result.ok) throw new Error('call-event.test: the stored state is not valid');
  return result.value;
}

function linesOf(row: CallRow): readonly StoredLine[] {
  const result = parseDialogue(row.dialogue_json);
  if (!result.ok) throw new Error('call-event.test: the stored dialogue is not valid');
  return result.value;
}

// A readable key per client action.
function keysOf(res: CallResponse): string[] {
  return res.actions.map((a): string => {
    if (a.tag !== 'speak') return a.tag;
    switch (a.say.kind) {
      case 'template':
        return `speak:${a.say.key}`;
      case 'stall':
        return 'speak:stall';
      case 'generated':
        return 'speak:generated';
      case 'personal':
        return 'speak:personal';
    }
  });
}

function withoutTemplateKeys(text: string): string {
  return text.replace(/"key":"[a-z_0-9]+"/g, '"key":""');
}

// Nothing was changed by a refused request.
async function expectUntouched(version = 1): Promise<void> {
  const row = await loadRow();
  expect(row.version).toBe(version);
  expect(row.busy_until).toBe(0);
  expect(row.status).toBe('live');
}

function expectNoAi(h: Harness): void {
  expect(h.ai.calls.transcribe).toBe(0);
  expect(h.ai.calls.chat).toHaveLength(0);
}

async function markFinished(): Promise<void> {
  await db
    .prepare("UPDATE calls SET status = 'done', token_hash = NULL WHERE id = ?")
    .bind(ID)
    .run();
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, T0 - 86_400_000);
});

// ---------------------------------------------------------------------------

interface TagCase {
  readonly tag: string;
  readonly from: CallState;
  readonly event: unknown;
  readonly keys: readonly string[];
  readonly after: CallState['tag'];
}

const NINE: readonly TagCase[] = [
  { tag: 'speech_done', from: GREETING_STATE, event: { tag: 'speech_done' }, keys: ['listen'], after: 'listening' },
  { tag: 'silence', from: LISTENING, event: { tag: 'silence' }, keys: ['speak:didnt_catch', 'listen'], after: 'listening' },
  { tag: 'digits_typed', from: ASK_NUMBER, event: { tag: 'digits_typed', digits: TYPED }, keys: ['readback'], after: 'readback' },
  { tag: 'confirm_yes', from: READBACK, event: { tag: 'confirm_yes' }, keys: ['speak:closing'], after: 'closing' },
  {
    tag: 'confirm_no',
    from: READBACK,
    event: { tag: 'confirm_no' },
    keys: ['speak:readback_retry', 'listen', 'show_keypad'],
    after: 'ask_number',
  },
  { tag: 'keypad_opened', from: ASK_NUMBER, event: { tag: 'keypad_opened' }, keys: [], after: 'ask_number' },
  { tag: 'refused_number', from: ASK_NUMBER, event: { tag: 'refused_number' }, keys: ['speak:closing'], after: 'closing' },
  { tag: 'haunt_tick', from: hauntedFor(60_000), event: { tag: 'haunt_tick' }, keys: [], after: 'haunt' },
  { tag: 'hangup', from: ASKING_ONE, event: { tag: 'hangup' }, keys: [], after: 'ended' },
];

describe('the nine caller events reach the core (US-12.1, US-12.3)', () => {
  it.each(NINE)('feeds $tag to the core and answers with its effects', async (c) => {
    await begin(c.from, { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { event: c.event });

    expect(Object.keys(res).sort()).toEqual(KEYS);
    expect(keysOf(res)).toEqual(c.keys);
    expect(res.seq).toBe(2);
    expect(res.serverNowMs).toBe(T0);
    expect(res.ended).toBe(c.tag === 'hangup');
    expect(res.endKind).toBe(c.tag === 'hangup' ? 'done' : null);
    expect(res.retryAfterSec).toBeNull();

    const row = await loadRow();
    expect(row.version).toBe(2);
    expect(row.busy_until).toBe(0);
    expect(stateOf(row).tag).toBe(c.after);
    // None of the nine uses Whisper or the question model.
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.ai.calls.chat.filter((x) => x.kind !== 'classifier')).toHaveLength(0);
    await settle(h);
  });

  it('answers as JSON', async () => {
    await begin(GREETING_STATE);
    const res = await send(harness());
    expect(res.headers.get('Content-Type')?.toLowerCase()).toContain('application/json');
  });

  it('keeps the token alive, so the next event works with the new seq', async () => {
    await begin(GREETING_STATE);
    const h = harness();
    const first = await sendOk(h, { seq: 1, event: { tag: 'speech_done' } });
    const second = await sendOk(h, { seq: first.seq, event: { tag: 'silence' } });
    expect(first.seq).toBe(2);
    expect(second.seq).toBe(3);
    expect(keysOf(second)).toEqual(['speak:didnt_catch', 'listen']);
  });

  it('never sends a verdict, rule, flag or counter to the caller', async () => {
    await begin(ASK_NUMBER, { lines: SPOKEN });
    const h = harness();
    const res = await send(h, { event: { tag: 'refused_number' } });
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(/SCAM|SALES|REAL|UNCLASSIFIED|haunt|flag|snooze|blocked|number_refused/);
    expect(res.status).toBe(200);
    await settle(h);
  });

  it('saves a confirmed number and does not finish the call yet', async () => {
    await begin(READBACK, { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'confirm_yes' } });
    expect(res.ended).toBe(false);

    const row = await loadRow();
    expect(row.status).toBe('live');
    expect(row.phone_e164).toBe(TEST_NUMBER);
    expect(row.phone_status).toBe('confirmed');
    expect(row.phone_hash).not.toBeNull();
    // Classification waits for the end of the call.
    expect(h.pending).toHaveLength(0);
    expectNoAi(h);
  });

  it('stores a refused number as refused, with the flag, and no number', async () => {
    await begin(ASK_NUMBER, { lines: SPOKEN });
    const h = harness();
    await sendOk(h, { event: { tag: 'refused_number' } });
    const row = await loadRow();
    expect(row.phone_status).toBe('refused');
    expect(row.phone_e164).toBeNull();
    expect(row.phone_hash).toBeNull();
    expect(row.flags_json).toContain('number_refused');
  });
});

describe('only the nine caller tags are accepted (US-12.1)', () => {
  const WORKER_ONLY: readonly unknown[] = [
    { tag: 'caller_turn', transcript: 'Hello there', detectedLang: 'en', audioMs: 1_000 },
    { tag: 'model_turn', turn: null },
    { tag: 'model_invalid_twice' },
    { tag: 'owner_haunt' },
    { tag: 'owner_stop' },
    { tag: 'rate_limited' },
    { tag: 'budget_spent' },
  ];

  it.each(WORKER_ONLY)('answers 400 for the Worker-only event %j', async (event) => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    const res = await send(h, { event });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    expectNoAi(h);
    await expectUntouched();
    expect(h.pending).toHaveLength(0);
  });

  it.each([
    ['start', { tag: 'start' }],
    ['an unknown tag', { tag: 'dance' }],
    ['an empty tag', { tag: '' }],
    ['a numeric tag', { tag: 7 }],
    ['an upper-case tag', { tag: 'HANGUP' }],
    ['no tag', {}],
    ['a text event', 'hangup'],
    ['a null event', null],
    ['an array event', [{ tag: 'hangup' }]],
    ['no event at all', OMIT],
  ] as const)('answers 400 for %s', async (_name, event) => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    const res = await send(h, { event });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    expectNoAi(h);
    await expectUntouched();
  });

  it('reads only own properties, so a tag from the prototype is not a tag', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    // Own properties only: a second `tag` cannot be smuggled in through the prototype.
    const res = await send(h, { event: Object.create({ tag: 'hangup' }) });
    expect(res.status).toBe(400);
    await expectUntouched();
  });
});

describe('digits_typed (US-12.2)', () => {
  it.each([
    ['plus and spaces', '+992 90 000 0000'],
    ['plain digits', '992900000000'],
    ['brackets, dashes and dots', '+992 (90) 000-00.00'],
    ['one digit', '7'],
    ['exactly 32 characters', '1'.repeat(32)],
  ])('accepts %s', async (_name, digits) => {
    await begin(ASK_NUMBER, { lines: SPOKEN });
    const h = harness();
    const res = await send(h, { event: { tag: 'digits_typed', digits } });
    expect(res.status).toBe(200);
    expectNoAi(h);
  });

  it.each([
    ['letters', 'abc'],
    ['an empty string', ''],
    ['33 characters', '1'.repeat(33)],
    ['a trailing letter', '+992 90 000 0000x'],
    ['SQL text', "1'; DROP TABLE calls;--"],
    ['a newline', '+992 90 000\n0000'],
    ['a tab', '+992\t90'],
    ['markup', '<b>12345678</b>'],
    ['a number, not a string', 992900000000],
    ['null', null],
    ['an object', { digits: '1' }],
  ] as const)('answers 400 for %s', async (_name, digits) => {
    await begin(ASK_NUMBER, { lines: SPOKEN });
    const h = harness();
    const res = await send(h, { event: { tag: 'digits_typed', digits } });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    expectNoAi(h);
    await expectUntouched();
  });

  it('answers 400 when digits are missing', async () => {
    await begin(ASK_NUMBER, { lines: SPOKEN });
    const res = await send(harness(), { event: { tag: 'digits_typed' } });
    expect(res.status).toBe(400);
    await expectUntouched();
  });

  it('reads back a typed number and shows the keypad for one that is not a number', async () => {
    await begin(ASK_NUMBER, { lines: SPOKEN });
    const h = harness();
    const bad = await sendOk(h, { seq: 1, event: { tag: 'digits_typed', digits: '12345' } });
    expect(keysOf(bad)).toEqual(['show_keypad']);
    expect(stateOf(await loadRow()).tag).toBe('keypad');

    const good = await sendOk(h, { seq: bad.seq, event: { tag: 'digits_typed', digits: TYPED } });
    expect(keysOf(good)).toEqual(['readback']);
    const action = good.actions[0];
    expect(action?.tag === 'readback' ? action.number : null).toBe(TEST_NUMBER);
  });

  it('lets typed digits beat the number the machine heard', async () => {
    await begin(
      stateAt('readback', { ...SCREENED, heardNumber: OTHER_TEST_NUMBER }, { candidate: OTHER_TEST_NUMBER }),
      { lines: SPOKEN },
    );
    const h = harness();
    const typed = await sendOk(h, { seq: 1, event: { tag: 'digits_typed', digits: TYPED } });
    const action = typed.actions[0];
    expect(action?.tag === 'readback' ? action.number : null).toBe(TEST_NUMBER);
    expect(action?.tag === 'readback' ? action.number : null).not.toBe(OTHER_TEST_NUMBER);

    const yes = await sendOk(h, { seq: typed.seq, event: { tag: 'confirm_yes' } });
    expect(keysOf(yes)).toEqual(['speak:closing']);
    const row = await loadRow();
    expect(row.phone_e164).toBe(TEST_NUMBER);
    expect(row.phone_e164).not.toBe(OTHER_TEST_NUMBER);
  });

  it('keeps a number typed early, so the number question is skipped', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    const typed = await sendOk(h, { seq: 1, event: { tag: 'digits_typed', digits: TYPED } });
    expect(typed.actions).toEqual([]);
    const state = stateOf(await loadRow());
    expect(state.tag).toBe('asking');
    expect(state.data.typedNumber).toBe(TEST_NUMBER);
  });

  it('does not write typed digits into the stored dialogue', async () => {
    await begin(ASK_NUMBER, { lines: SPOKEN });
    const h = harness();
    await sendOk(h, { event: { tag: 'digits_typed', digits: TYPED } });
    const row = await loadRow();
    expect(row.dialogue_json).not.toContain('90 000');
    expect(row.dialogue_json).not.toContain('900000000');
    expect(linesOf(row).filter((l) => l.r === 'c')).toHaveLength(1);
  });
});

describe('seq, token and lock (US-12.3, US-15)', () => {
  it('answers 409 stale for a wrong seq, and changes nothing', async () => {
    await begin(GREETING_STATE);
    const h = harness();
    const res = await send(h, { seq: 5 });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('stale');
    expectNoAi(h);
    await expectUntouched();
  });

  it('refuses a replay of the same seq with 409 stale', async () => {
    await begin(GREETING_STATE);
    const h = harness();
    await sendOk(h, { seq: 1, event: { tag: 'speech_done' } });
    const again = await send(h, { seq: 1, event: { tag: 'speech_done' } });
    expect(again.status).toBe(409);
    expect(await errorCode(again)).toBe('stale');
    expect((await loadRow()).version).toBe(2);
  });

  it('answers 401 unauthorized for a token that matches no call', async () => {
    await begin(GREETING_STATE);
    const h = harness();
    const res = await send(h, { token: OTHER_TOKEN });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('unauthorized');
    expectNoAi(h);
    await expectUntouched();
  });

  it('answers 409 busy while another request holds the lock', async () => {
    await begin(GREETING_STATE);
    await db.prepare('UPDATE calls SET busy_until = ? WHERE id = ?').bind(T0 + 10_000, ID).run();
    const h = harness();
    const res = await send(h);
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('busy');
    const row = await loadRow();
    expect(row.version).toBe(1);
    expect(row.busy_until).toBe(T0 + 10_000);
  });

  it.each([
    ['no seq', { seq: OMIT }],
    ['a text seq', { seq: '1' }],
    ['a negative seq', { seq: -1 }],
    ['a decimal seq', { seq: 1.5 }],
    ['a null seq', { seq: null }],
    ['a boolean seq', { seq: true }],
    ['no token anywhere', { token: null }],
    ['a short token', { token: 'short' }],
    ['a token with bad characters', { token: 'invented token with spaces 01' }],
    ['a body that is null', { body: null }],
    ['a body that is a string', { body: 'hangup' }],
    ['a body that is an array', { body: [] }],
  ] as const)('answers 400 for %s', async (_name, opts) => {
    await begin(GREETING_STATE);
    const h = harness();
    const res = await send(h, opts);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('bad_request');
    expectNoAi(h);
    await expectUntouched();
  });
});

describe('the token in the body or in the header (US-12, beacon)', () => {
  it('takes the token from X-Call-Token when the body has none', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { token: null, headerToken: TOKEN, event: { tag: 'hangup' } });
    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('done');
    await settle(h);
    expect((await loadRow()).end_reason).toBe('hangup');
  });

  it('takes the token from the body when there is no header', async () => {
    await begin(GREETING_STATE);
    const h = harness();
    const res = await sendOk(h, { token: TOKEN, event: { tag: 'speech_done' } });
    expect(keysOf(res)).toEqual(['listen']);
  });

  it('answers 400 when the header token is malformed and the body has none', async () => {
    await begin(GREETING_STATE);
    const h = harness();
    const res = await send(h, { token: null, headerToken: 'bad token!' });
    expect(res.status).toBe(400);
    await expectUntouched();
  });

  it('answers 401 for a header token that matches no call', async () => {
    await begin(GREETING_STATE);
    const h = harness();
    const res = await send(h, { token: null, headerToken: OTHER_TOKEN });
    expect(res.status).toBe(401);
  });
});

describe('hangup (US-12.4, US-17.3, US-18)', () => {
  it('returns before the classifier finishes, and classifies in waitUntil', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    // The classifier is held. A handler that waited for it would never return.
    h.ai.script.whenAsked('classifier', 'delay');
    const res = await sendOk(h, { event: { tag: 'hangup' } });

    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('done');
    expect(res.actions).toEqual([]);
    expect(res.retryAfterSec).toBeNull();
    expect(res.seq).toBe(2);
    expect(h.pending).toHaveLength(1);

    const row = await loadRow();
    expect(row.status).toBe('classifying');
    expect(row.token_hash).toBeNull();
    expect(row.end_reason).toBe('hangup');
    expect(row.kind).toBeNull();
    expect(row.brief_json).toBeNull();

    await waitForChat(h, 1);
    expect(h.ai.calls.chat.map((c) => c.kind)).toEqual(['classifier']);
    h.ai.script.releaseDelays();
    await settle(h);
    const done = await loadRow();
    expect(done.status).toBe('done');
    // The held classifier answered `unavailable`: never REAL or SCAM by default.
    expect(done.kind).toBe('UNCLASSIFIED');
  });

  it('classifies once when the model is available', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    await sendOk(h, { event: { tag: 'hangup' } });
    await settle(h);
    expect(h.ai.calls.chat.map((c) => c.kind)).toEqual(['classifier']);
    expect((await loadRow()).status).toBe('done');
  });

  it('deletes the row when nobody spoke, with no classifier call', async () => {
    await begin(LISTENING);
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'hangup' } });
    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('done');
    expect(res.actions).toEqual([]);
    await settle(h);
    expect(await rowCount()).toBe(0);
    expectNoAi(h);
  });

  it('ends a Haunt and stores the time from the Worker clock', async () => {
    await begin(hauntedFor(60_000), { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'hangup' } });
    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('done');
    await settle(h);

    const row = await loadRow();
    expect(row.end_reason).toBe('hangup');
    expect(row.haunted).toBe(1);
    expect(row.haunt_ms).toBe(60_000);
    expect(row.status).toBe('done');
  });

  it('is 200 with ended and no actions on a call that is already finished', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    await markFinished();
    const h = harness();
    const res = await send(h, { event: { tag: 'hangup' } });
    expect(res.status).toBe(200);
    const body = await res.json<CallResponse>();
    expect(Object.keys(body).sort()).toEqual(KEYS);
    expect(body.ended).toBe(true);
    expect(body.endKind).toBe('done');
    expect(body.actions).toEqual([]);
    expect(body.retryAfterSec).toBeNull();
    expect(body.serverNowMs).toBe(T0);
    expectNoAi(h);
    expect(h.pending).toHaveLength(0);
    expect((await loadRow()).status).toBe('done');
  });

  it('is idempotent: a second hangup after a real one classifies nothing more', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    const first = await sendOk(h, { event: { tag: 'hangup' } });
    await settle(h);
    const chatAfterFirst = h.ai.calls.chat.length;
    const rowAfterFirst = await loadRow();

    const second = await sendOk(h, { seq: first.seq, event: { tag: 'hangup' } });
    expect(second.ended).toBe(true);
    expect(second.endKind).toBe('done');
    expect(second.actions).toEqual([]);
    await settle(h);
    expect(h.ai.calls.chat).toHaveLength(chatAfterFirst);
    expect(await loadRow()).toEqual(rowAfterFirst);
  });

  it('is 200 for a finished call even with a wrong seq', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    await markFinished();
    const res = await send(harness(), { seq: 99, event: { tag: 'hangup' } });
    expect(res.status).toBe(200);
  });

  it('still answers 409 stale for a hangup with the wrong seq on a live call', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    const res = await send(h, { seq: 4, event: { tag: 'hangup' } });
    expect(res.status).toBe(409);
    expect(await errorCode(res)).toBe('stale');
    await expectUntouched();
    expect(h.pending).toHaveLength(0);
  });

  it('classifies in waitUntil when a normal close ends on speech_done', async () => {
    await begin(CLOSING, { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'speech_done' } });
    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('done');
    expect(res.actions).toEqual([]);
    expect(h.pending).toHaveLength(1);

    await settle(h);
    const row = await loadRow();
    expect(row.end_reason).toBe('completed');
    expect(row.status).toBe('done');
    expect(row.token_hash).toBeNull();
  });
});

describe('other events on a finished call (US-12.6)', () => {
  const OTHERS: readonly unknown[] = [
    { tag: 'speech_done' },
    { tag: 'silence' },
    { tag: 'digits_typed', digits: TYPED },
    { tag: 'confirm_yes' },
    { tag: 'confirm_no' },
    { tag: 'keypad_opened' },
    { tag: 'refused_number' },
    { tag: 'haunt_tick' },
  ];

  it.each(OTHERS)('answers 401 for %j', async (event) => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    await markFinished();
    const h = harness();
    const res = await send(h, { event });
    expect(res.status).toBe(401);
    expect(await errorCode(res)).toBe('unauthorized');
    expectNoAi(h);
    expect(h.pending).toHaveLength(0);
    const row = await loadRow();
    expect(row.status).toBe('done');
    expect(row.version).toBe(1);
  });

  it('answers 401 for the same token after a hangup ended the call', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    const first = await sendOk(h, { event: { tag: 'hangup' } });
    await settle(h);
    const res = await send(h, { seq: first.seq, event: { tag: 'silence' } });
    expect(res.status).toBe(401);
  });

  it('gives the same 401 for a finished call and an unknown token', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    await markFinished();
    const h = harness();
    const finished = await send(h, { event: { tag: 'silence' } });
    const unknown = await send(h, { token: OTHER_TOKEN, event: { tag: 'silence' } });
    expect(finished.status).toBe(unknown.status);
    expect(await finished.text()).toBe(await unknown.text());
  });
});

describe('haunt_tick is the clock check (US-12.5, US-16.2, US-16.3)', () => {
  const HAUNT_END = {
    tag: 'speak',
    say: { kind: 'template', key: 'haunt_end', lang: 'en' },
    style: 'possessed',
  };

  it('does nothing before the cap: no actions, the Haunt goes on', async () => {
    await begin(hauntedFor(HAUNT_CAP_MS - 1), { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'haunt_tick' } });
    expect(res.ended).toBe(false);
    expect(res.endKind).toBeNull();
    expect(res.actions).toEqual([]);
    expect(res.seq).toBe(2);
    expectNoAi(h);

    const row = await loadRow();
    expect(row.status).toBe('live');
    expect(stateOf(row).tag).toBe('haunt');
    expect(row.haunt_ms).toBeNull();
  });

  it('ends the Haunt at exactly 10 minutes, with its closing line', async () => {
    await begin(hauntedFor(HAUNT_CAP_MS), { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'haunt_tick' } });
    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('done');
    expect(res.actions).toEqual([HAUNT_END]);
    expect(res.retryAfterSec).toBeNull();
    expect(h.pending).toHaveLength(1);

    await settle(h);
    const row = await loadRow();
    expect(row.end_reason).toBe('haunt_cap');
    expect(row.haunt_ms).toBe(HAUNT_CAP_MS);
    expect(row.haunted).toBe(1);
    expect(row.token_hash).toBeNull();
    expect(row.status).toBe('done');
  });

  it('caps the stored time at 10 minutes when the tick comes late', async () => {
    await begin(hauntedFor(HAUNT_CAP_MS * 6), { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'haunt_tick' } });
    expect(res.ended).toBe(true);
    await settle(h);
    const row = await loadRow();
    expect(row.haunt_ms).toBe(HAUNT_CAP_MS);
    expect(row.haunt_ms).toBeLessThanOrEqual(HAUNT_CAP_MS);
  });

  it('measures the time from the Worker clock, not from the request', async () => {
    // The same stored state, one request 1 ms before the cap and one at it.
    await begin(hauntedFor(HAUNT_CAP_MS - 1), { lines: SPOKEN });
    const early = await sendOk(harness(), { event: { tag: 'haunt_tick' } });
    expect(early.ended).toBe(false);

    await db.prepare('DELETE FROM calls').run();
    await begin(hauntedFor(HAUNT_CAP_MS), { lines: SPOKEN });
    const atCap = await sendOk(harness(), { event: { tag: 'haunt_tick' } });
    expect(atCap.ended).toBe(true);
  });

  it('does nothing in screening, and still counts the request', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'haunt_tick' } });
    expect(res.ended).toBe(false);
    expect(res.actions).toEqual([]);
    expect(res.seq).toBe(2);
    expect(stateOf(await loadRow()).tag).toBe('asking');
    expectNoAi(h);
  });

  it('does not tell the caller about the cap, the timer or the Haunt', async () => {
    await begin(hauntedFor(HAUNT_CAP_MS), { lines: SPOKEN });
    const h = harness();
    const res = await send(h, { event: { tag: 'haunt_tick' } });
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(/haunt|cap|timer|SCAM|SALES|REAL|UNCLASSIFIED|flag|hauntMs/);
    await settle(h);
  });
});

describe('pending owner command (US-16.4, design 6.9, D10)', () => {
  it('feeds owner_stop before the caller event, so a Haunt ends with its closing line', async () => {
    await begin(hauntedFor(60_000), { lines: SPOKEN, pendingCmd: 'stop' });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'speech_done' } });

    expect(res.ended).toBe(true);
    expect(res.endKind).toBe('done');
    expect(res.actions[0]).toEqual({
      tag: 'speak',
      say: { kind: 'template', key: 'haunt_end', lang: 'en' },
      style: 'possessed',
    });
    await settle(h);
    const row = await loadRow();
    expect(row.end_reason).toBe('owner_stop');
    expect(row.haunt_ms).toBe(60_000);
    expect(row.pending_cmd).toBeNull();
    expect(row.token_hash).toBeNull();
  });

  it('feeds owner_haunt before the caller event, so Haunt starts and the event follows', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN, pendingCmd: 'haunt' });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'speech_done' } });

    // A fixed stall line first, then the Haunt listens. The stall is in the possessed voice.
    expect(keysOf(res)).toEqual(['speak:stall', 'listen']);
    const first = res.actions[0];
    expect(first?.tag === 'speak' ? first.style : null).toBe('possessed');
    expect(res.ended).toBe(false);
    expectNoAi(h);

    const row = await loadRow();
    expect(stateOf(row).tag).toBe('haunt');
    expect(row.haunted).toBe(1);
    expect(row.haunt_started_at).toBe(T0);
    expect(row.pending_cmd).toBeNull();
  });

  it('clears a stop that the core ignores outside Haunt, and carries on with the event', async () => {
    await begin(GREETING_STATE, { pendingCmd: 'stop' });
    const h = harness();
    const res = await sendOk(h, { event: { tag: 'speech_done' } });
    expect(res.ended).toBe(false);
    expect(keysOf(res)).toEqual(['listen']);
    expect((await loadRow()).pending_cmd).toBeNull();
  });

  it('does not tell the caller that the owner acted, beyond the spoken lines', async () => {
    await begin(ASKING_ONE, { lines: SPOKEN, pendingCmd: 'haunt' });
    const h = harness();
    const res = await send(h, { event: { tag: 'speech_done' } });
    const text = withoutTemplateKeys(await res.text());
    expect(text).not.toMatch(/owner|pending|haunt|command|stop/i);
  });
});
