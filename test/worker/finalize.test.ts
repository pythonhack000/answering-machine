// @project worker
// W88 (US-17.1 to 17.10, US-07.8, US-13.6, US-16.7, D2, worker-api design 6.7). Red until W89
// adds `src/worker/call/finalize.ts`.
//
// Pins the shape of `call/finalize.ts` (W89). The module turns a finished `Drive` into the
// save of the call row, and classifies the call after the response. The task names
// `finishCall` and `classifyCall`. The delete-or-classify step that has to follow the save
// is a third small export, `settleCall`, because a row cannot be deleted inside its own
// compare-and-set save.
//
//   export interface FinishOpts { readonly audioBytes?: number }   // bytes of this request, default 0
//
//   export type FinishOutcome =
//     | { readonly kind: 'live' }                                  // the call goes on, nothing to settle
//     | { readonly kind: 'empty'; readonly callId: string }        // no caller turn: delete the row (D2)
//     | { readonly kind: 'classify'; readonly callId: string; readonly useModel: boolean };
//
//   finishCall(deps: Deps, call: LoadedCall, d: Drive, opts?: FinishOpts): Promise<CallWork<FinishOutcome>>
//
//   settleCall(deps: Deps, outcome: FinishOutcome): Promise<void>
//
//   classifyCall(deps: Deps, callId: string, opts?: { readonly useModel?: boolean }): Promise<'done' | 'skipped'>
//
// `finishCall` runs inside `withCall` (W83). It never writes to D1 itself: it returns the
// `CallSave` that `withCall` stores with the compare-and-set, plus the outcome. The save:
//   - state_json, dialogue_json (`d.lines`), flags_json (`d.flags`), meta_json (`d.meta`) from
//     the Drive; model_calls, haunt_model_calls and audio_bytes as this request's deltas;
//     `pending_cmd` is always cleared (the route feeds the pending command first, design 6.9).
//   - The number: `d.phone.value` when it is set, otherwise what the row already holds.
//     A confirmed number gives phone_e164, `phone_status = 'confirmed'` and phone_hash
//     `HMAC-SHA-256(PHONE_SALT, e164)` (US-31.2). A refused number gives 'refused' and no hash.
//     Without secrets there is no hash, and nothing else changes.
//   - `haunted` is `d.state.data.hauntEntered`. `haunt_started_at` is the Haunt state's
//     `startedAtMs`, taken from the state the request ended in, or from the state it started in,
//     or from the row. `haunt_ms` is null until the call ends, then `d.finish.hauntMs`.
//   - While `d.finish` is null the status stays 'live', the token hash is kept, and the
//     outcome is `{ kind: 'live' }`. A `classify` effect without a finish changes nothing: the
//     caller still has the closing line to hear, and the finish arrives on the next request.
//   - When `d.finish` is set: token hash cleared, `ended_at = deps.now()`, `end_reason` is
//     `d.endOverride ?? d.finish.reason` (the Worker's real cause wins, US-16.7), `urgent` is
//     `d.finish.urgent`, and `haunt_ms` is stored.
//       * No caller turn (`d.state.data.callerTurns === 0`): the outcome is 'empty'. The row is
//         saved as 'done' and `settleCall` deletes it. Nobody spoke, so there is no track (D2).
//       * Otherwise the row is saved as 'classifying' and the outcome is 'classify'.
//         `useModel` is `d.state.data.classifyEmitted`: the core asks for classification when
//         the number is confirmed or the caller hangs up after speaking, not for
//         `budget_spent` or `rate_limited`, which end with an UNCLASSIFIED brief (US-13.6).
//
// `settleCall`: 'live' does nothing. 'empty' deletes the row. 'classify' hands
// `classifyCall(deps, callId, { useModel })` to `deps.waitUntil`, so the caller does not wait
// for the model (US-17.3).
//
// `classifyCall` (US-17.1 to 17.10, design 6.7):
//   - Works only on a row with status 'classifying'. Any other row, or no row, returns
//     'skipped' with no model call, so a second run does nothing.
//   - `ownerLang` is read from the settings row now, not at call start.
//   - Skips the model, and stores UNCLASSIFIED with the transcript, when `opts.useModel` is
//     false, when the day's budget is `spent` or `quota_hit`, or after two failed attempts.
//     Budget `low` does not skip: a call in progress may finish (US-07.6).
//   - Builds `ClassifierInput` (`classifierTurns` of the stored lines, `numberStatus` from the
//     row, never the number) and calls the model once with `CLASSIFIER_OPTIONS`. A parse error
//     gets one repair call with a `RepairHint` (code and field only). A second failure, or any
//     unavailable answer, gives 'failed_twice'. A `quota` answer marks the day and gives
//     'failed_twice' with no repair call. Neurons are added after every call, failed ones too.
//   - `CallFacts` come from the row: the confirmed number only when `phone_status` is
//     'confirmed', `numberRefused`, `callerLang`, `haunted`, `haunt_ms`, the flag
//     `caller_said_real_while_haunted`, `quietHours` from `ctx_json`, the sanitised transcript
//     and `source`. The brief is exactly `buildBrief(parsed, facts, ownerLang)`, with no
//     extra field.
//   - Stores `brief_json`, `kind`, `confidence`, sets status 'done'.
//   - Caller match: by the stored `phone_hash`, then by `device_hash`. A match sets
//     `caller_id` and the caller's `last_seen_at`. If that caller is `not_now` and snoozed,
//     `notify_after` is the snooze end (`Number.MAX_SAFE_INTEGER` for "until cleared"). An
//     ended snooze or another rule leaves `notify_after` null.
//   - Never changes a caller's rule, name, hashes or the settings (US-17.8).
//   - Returns 'done' once the brief is stored.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildBrief, parseClassifierOutput } from '../../src/core';
import type { Brief, CallEvent, CallFacts, CallState, StepContext } from '../../src/core';
import { BRIEF_KEYS } from '../../src/core/classifier/brief';
import { utcDay } from '../../src/worker/budget';
import { hmac, sha256 } from '../../src/worker/crypto';
import { createCaller } from '../../src/worker/db/callers';
import { insertCall } from '../../src/worker/db/calls';
import type { CallRow, CtxSnapshot, CallMeta, StoredLine } from '../../src/worker/db/rows';
import { insertDefaults, loadSettings, saveSettings } from '../../src/worker/db/settings';
import { addNeurons, markQuotaHit, readBudget } from '../../src/worker/db/usage';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { drive } from '../../src/worker/call/drive';
import type { DriveOptions } from '../../src/worker/call/drive';
import { classifyCall, finishCall, settleCall } from '../../src/worker/call/finalize';
import type { FinishOutcome } from '../../src/worker/call/finalize';
import { withCall } from '../../src/worker/call/load';
import { CLASSIFIER_OPTIONS } from '../../src/worker/prompts';
import { TEST_NUMBER, defaultCtx, ev, stateAt } from '../core/helpers/machine-fixtures';
import { createFakeAi } from './helpers/fake-ai';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('finalize.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants, ids and token. Not real credentials.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const DAY = utcDay(T0);
const TOKEN = 'invented-call-token-final-0001';
const ID = 'call-final-aaaaaaaaaa1';
const CTX: StepContext = defaultCtx({ nowMs: T0 });

// Invented salts, distinct and 32 bytes each.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).fill(1),
  deviceSalt: new Uint8Array(32).fill(2),
  phoneSalt: new Uint8Array(32).fill(3),
  setupToken: '',
};
const DEVICE_HASH = new Uint8Array(32).fill(9);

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
  { r: 'c', t: 'Hello, this is Aziz. I saw the blue bicycle listing.', at: T0 - 25_000, p: 'screen' },
  {
    r: 'm',
    say: { kind: 'generated', text: 'What would you like to know?', lang: 'en' },
    at: T0 - 20_000,
    p: 'screen',
  },
  { r: 'c', t: 'Is the price final? Can I see it on Saturday?', at: T0 - 15_000, p: 'screen' },
];

// Model answers. The classifier JSON is the wire format of the core parser.
function classifierJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    kind: 'REAL',
    confidence: 0.9,
    reason: 'Asked about the blue bicycle in the listing.',
    summary: 'Saw the listing. Asked whether the price is final.',
    caller_name: 'Aziz',
    callback_number: null,
    number_refused: false,
    ticks: ['please_call'],
    claims_real: false,
    caller_lang: 'en',
    ...over,
  });
}
const VALID_REAL = classifierJson();
const VALID_SCAM = classifierJson({
  kind: 'SCAM',
  confidence: 0.95,
  reason: 'Asked for an SMS code and said they were your bank.',
  summary: 'Claimed to be the bank. Asked for a one-time code.',
  caller_name: null,
  ticks: ['urgent'],
});
const VALID_RU = classifierJson({
  reason: 'Спросил про синий велосипед из объявления.',
  summary: 'Увидел объявление. Спросил, окончательна ли цена.',
  caller_lang: 'en',
});
// Rejected by the core parser (bad `kind`). The sentinel must never reach the repair prompt.
const SENTINEL = 'zzq-sentinel-previous-answer';
const INVALID = JSON.stringify({ kind: 'MAYBE', note: SENTINEL });

const VALID_SCREENING = JSON.stringify({
  text: 'Which bicycle do you mean?',
  done: false,
  have_name: true,
  have_reason: true,
  intent: 'ask',
  claims_real: false,
  assessment: null,
});
const VALID_HAUNT = JSON.stringify({
  text: 'Your cart is blocked? I do not have a cart.',
  move: 'mishear',
  claims_real: false,
  distress: false,
});

interface Harness {
  readonly deps: Deps;
  readonly ai: ReturnType<typeof createFakeAi>;
  readonly pending: Promise<unknown>[];
  readonly logs: string[];
}

function harness(options: { secrets?: boolean } = {}): Harness {
  const ai = createFakeAi();
  const pending: Promise<unknown>[] = [];
  const logs: string[] = [];
  const deps: Deps = {
    db,
    ai,
    // finalize never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('finalize.test: finalize must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: () => T0,
    random: (n) => new Uint8Array(n),
    secrets: options.secrets === false ? null : SECRETS,
    log: makeLog((line) => {
      logs.push(line);
    }),
    waitUntil: (p) => {
      pending.push(p);
    },
    origin: 'https://answering-machine.example',
  };
  return { deps, ai, pending, logs };
}

function blob(bytes: Uint8Array): ArrayBuffer {
  return bytes.slice().buffer;
}

async function loadRow(id: string = ID): Promise<CallRow> {
  const row = await db.prepare('SELECT * FROM calls WHERE id = ?').bind(id).first<CallRow>();
  if (row === null) throw new Error(`finalize.test: no call row ${id}`);
  return row;
}

async function rowCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return r?.n ?? 0;
}

function briefOf(row: CallRow): Brief {
  if (row.brief_json === null) throw new Error('finalize.test: the row has no brief');
  return JSON.parse(row.brief_json) as Brief;
}

async function numberHash(number: string): Promise<Uint8Array> {
  return hmac(SECRETS.phoneSalt, number);
}

// ---------------------------------------------------------------------------
// Live calls, run through the real lock, load, drive and save
// ---------------------------------------------------------------------------

interface BeginOptions {
  readonly lines?: readonly StoredLine[];
  readonly ctx?: CtxSnapshot;
  readonly deviceHash?: Uint8Array | null;
}

async function begin(state: CallState, options: BeginOptions = {}): Promise<void> {
  await insertCall(
    db,
    {
      id: ID,
      tokenHash: await sha256(TOKEN),
      page: 'default',
      callerLang: state.data.lang,
      stateJson: JSON.stringify(state),
      ctxJson: JSON.stringify(options.ctx ?? SNAPSHOT),
      metaJson: JSON.stringify(META),
      dialogueJson: JSON.stringify(options.lines ?? [GREETING]),
      deviceHash: options.deviceHash ?? null,
    },
    T0 - 60_000,
  );
}

interface TurnOptions {
  readonly drive?: DriveOptions;
  readonly audioBytes?: number;
}

// One request: lock at the stored version, drive, finishCall, save. Returns the outcome.
async function turn(
  h: Harness,
  events: readonly CallEvent[],
  options: TurnOptions = {},
): Promise<FinishOutcome> {
  const row = await loadRow();
  const result = await withCall(h.deps, TOKEN, row.version, async (call) => {
    const d = await drive(h.deps, call, CTX, events, options.drive ?? {});
    return finishCall(
      h.deps,
      call,
      d,
      options.audioBytes === undefined ? {} : { audioBytes: options.audioBytes },
    );
  });
  if (!result.ok) throw new Error(`finalize.test: withCall failed with ${result.error}`);
  return result.value;
}

// The follow-up the route runs after the save, and the background work it schedules.
async function settle(h: Harness, outcome: FinishOutcome): Promise<void> {
  await settleCall(h.deps, outcome);
  await Promise.all(h.pending);
}

// ---------------------------------------------------------------------------
// Rows that are already over and waiting for the classifier
// ---------------------------------------------------------------------------

interface SeedClassifying {
  readonly lines?: readonly StoredLine[];
  readonly ctx?: CtxSnapshot;
  readonly lang?: 'en' | 'ru' | 'tg';
  readonly phone?: string | null; // a confirmed E.164 number
  readonly phoneStatus?: 'confirmed' | 'refused' | 'withheld';
  readonly deviceHash?: Uint8Array | null;
  readonly haunted?: boolean;
  readonly hauntMs?: number | null;
  readonly flags?: readonly string[];
  readonly source?: 'call' | 'check_message';
}

async function seedClassifying(o: SeedClassifying = {}, id: string = ID): Promise<string> {
  const lang = o.lang ?? 'en';
  const state = stateAt('ended', { lang, callerTurns: 2, classifyEmitted: true, questionsAsked: 2 });
  await insertCall(
    db,
    {
      id,
      tokenHash: await sha256(`${TOKEN}-${id}`),
      page: 'default',
      callerLang: lang,
      stateJson: JSON.stringify(state),
      ctxJson: JSON.stringify(o.ctx ?? SNAPSHOT),
      metaJson: JSON.stringify(META),
      dialogueJson: JSON.stringify(o.lines ?? SPOKEN),
      deviceHash: o.deviceHash ?? null,
    },
    T0 - 60_000,
  );
  const phone = o.phone ?? null;
  await db
    .prepare(
      `UPDATE calls SET status = 'classifying', token_hash = NULL, ended_at = ?1,
         end_reason = 'completed', phone_e164 = ?2, phone_status = ?3, phone_hash = ?4,
         haunted = ?5, haunt_ms = ?6, flags_json = ?7, source = ?8
       WHERE id = ?9`,
    )
    .bind(
      T0 - 5_000,
      phone,
      o.phoneStatus ?? (phone === null ? 'withheld' : 'confirmed'),
      phone === null ? null : blob(await numberHash(phone)),
      o.haunted === true ? 1 : 0,
      o.hauntMs ?? null,
      JSON.stringify(o.flags ?? []),
      o.source ?? 'call',
      id,
    )
    .run();
  return id;
}

function factsFor(over: Partial<CallFacts> = {}): CallFacts {
  return {
    confirmedNumber: null,
    numberRefused: false,
    callerLang: 'en',
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
    quietHours: false,
    transcript: '',
    source: 'call',
    ...over,
  };
}

// The brief the core builds for a raw model answer, without the transcript.
function expectedBrief(raw: string, facts: CallFacts, ownerLang: 'en' | 'ru' | 'tg' = 'en'): Brief {
  return { ...buildBrief(parseClassifierOutput(raw, ownerLang), facts, ownerLang), transcript: '' };
}

function withoutTranscript(brief: Brief): Brief {
  return { ...brief, transcript: '' };
}

function classifierCalls(h: Harness): Array<{ system: string; user: string }> {
  return h.ai.calls.chat
    .filter((c) => c.kind === 'classifier')
    .map((c) => ({ system: c.messages[0]?.content ?? '', user: c.messages.at(-1)?.content ?? '' }));
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, T0 - 86_400_000);
});

// ---------------------------------------------------------------------------
// finishCall: a call that goes on
// ---------------------------------------------------------------------------

describe('finishCall: a call that goes on (US-15.1, worker-api design 6.2)', () => {
  it('saves state, dialogue, meta and the counters, keeps the token, and stays live', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCREENING);
    await begin(stateAt('listening', { questionsAsked: 1, callerTurns: 1 }), { lines: SPOKEN });

    const outcome = await turn(h, [ev.callerTurn('I am calling about the blue bicycle.')], {
      audioBytes: 1_234,
    });

    expect(outcome).toEqual({ kind: 'live' });
    const row = await loadRow();
    expect(row.status).toBe('live');
    expect(row.version).toBe(2);
    expect(row.busy_until).toBe(0);
    expect(row.ended_at).toBeNull();
    expect(row.end_reason).toBeNull();
    expect(row.token_hash).not.toBeNull();
    expect(new Uint8Array(row.token_hash ?? new ArrayBuffer(0))).toEqual(await sha256(TOKEN));
    expect(row.model_calls).toBe(1);
    expect(row.haunt_model_calls).toBe(0);
    expect(row.audio_bytes).toBe(1_234);
    expect(JSON.parse(row.meta_json)).toEqual({ haveName: true, haveReason: true, lastHauntMove: null });
    expect(JSON.parse(row.state_json)).toMatchObject({ tag: 'asking' });
    const lines = JSON.parse(row.dialogue_json) as StoredLine[];
    expect(lines.slice(0, SPOKEN.length)).toEqual(SPOKEN);
    expect(lines.slice(SPOKEN.length).map((l) => `${l.r}:${l.p}`)).toEqual(['c:screen', 'm:screen']);
  });

  it('counts the Haunt share of the model calls separately', async () => {
    const h = harness();
    h.ai.script.chat(VALID_HAUNT);
    const state = stateAt(
      'haunt',
      { questionsAsked: 2, callerTurns: 3 },
      { phase: 'listening', startedAtMs: T0 - 60_000 },
    );
    await begin(state, { lines: SPOKEN });

    const outcome = await turn(h, [ev.callerTurn('Your card is blocked.')]);

    expect(outcome).toEqual({ kind: 'live' });
    const row = await loadRow();
    expect(row.model_calls).toBe(1);
    expect(row.haunt_model_calls).toBe(1);
    expect(JSON.parse(row.meta_json)).toMatchObject({ lastHauntMove: 'mishear' });
  });

  it('stores the flags the machine raised', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCREENING);
    await begin(stateAt('listening', { questionsAsked: 1, callerTurns: 1 }), { lines: SPOKEN });

    await turn(h, [ev.callerTurn('This is an emergency')]);

    const row = await loadRow();
    expect(JSON.parse(row.flags_json)).toEqual(['urgent']);
    expect(row.status).toBe('live');
  });

  it('clears the pending owner command once the request has applied it', async () => {
    const h = harness();
    await begin(stateAt('asking', { questionsAsked: 1, callerTurns: 1 }), { lines: SPOKEN });
    await db.prepare("UPDATE calls SET pending_cmd = 'haunt' WHERE id = ?").bind(ID).run();

    const outcome = await turn(h, [ev.ownerHaunt()]);

    expect(outcome).toEqual({ kind: 'live' });
    expect((await loadRow()).pending_cmd).toBeNull();
  });

  it('records a Haunt that started in this request, and leaves haunt_ms empty while it runs', async () => {
    const h = harness();
    await begin(stateAt('asking', { questionsAsked: 1, callerTurns: 1 }), { lines: SPOKEN });

    const outcome = await turn(h, [ev.ownerHaunt()]);

    expect(outcome).toEqual({ kind: 'live' });
    const row = await loadRow();
    expect(row.haunted).toBe(1);
    expect(row.haunt_started_at).toBe(T0);
    expect(row.haunt_ms).toBeNull();
    expect(row.status).toBe('live');
    expect(JSON.parse(row.state_json)).toMatchObject({ tag: 'haunt' });
  });
});

describe('finishCall: the callback number (US-31.2, US-31.3)', () => {
  it('stores a confirmed number with its HMAC and keeps the call live for the closing line', async () => {
    const h = harness();
    await begin(stateAt('readback', { callerTurns: 2, questionsAsked: 2 }, { candidate: TEST_NUMBER }), {
      lines: SPOKEN,
    });

    const outcome = await turn(h, [ev.confirmYes()]);

    // The core asked for classification, but the closing line is still to be heard.
    expect(outcome).toEqual({ kind: 'live' });
    const row = await loadRow();
    expect(row.status).toBe('live');
    expect(row.token_hash).not.toBeNull();
    expect(row.phone_e164).toBe(TEST_NUMBER);
    expect(row.phone_status).toBe('confirmed');
    expect(new Uint8Array(row.phone_hash ?? new ArrayBuffer(0))).toEqual(await numberHash(TEST_NUMBER));
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(h.pending).toHaveLength(0);
  });

  it('never stores the raw number in the hash column or the dialogue', async () => {
    const h = harness();
    await begin(stateAt('readback', { callerTurns: 2, questionsAsked: 2 }, { candidate: TEST_NUMBER }), {
      lines: SPOKEN,
    });

    await turn(h, [ev.confirmYes()]);

    const row = await loadRow();
    expect(row.dialogue_json).not.toContain('992900000000');
    const hash = new Uint8Array(row.phone_hash ?? new ArrayBuffer(0));
    expect(hash).not.toEqual(new TextEncoder().encode(TEST_NUMBER));
  });

  it('stores a refused number as refused, with no number and no hash', async () => {
    const h = harness();
    await begin(stateAt('ask_number', { callerTurns: 2, questionsAsked: 2 }), { lines: SPOKEN });

    await turn(h, [ev.refusedNumber()]);

    const row = await loadRow();
    expect(row.phone_status).toBe('refused');
    expect(row.phone_e164).toBeNull();
    expect(row.phone_hash).toBeNull();
    expect(JSON.parse(row.flags_json)).toContain('number_refused');
  });

  it('stores the number without a hash when no salt is set, and changes nothing else', async () => {
    const h = harness({ secrets: false });
    await begin(stateAt('readback', { callerTurns: 2, questionsAsked: 2 }, { candidate: TEST_NUMBER }), {
      lines: SPOKEN,
    });

    await turn(h, [ev.confirmYes()]);

    const row = await loadRow();
    expect(row.phone_e164).toBe(TEST_NUMBER);
    expect(row.phone_status).toBe('confirmed');
    expect(row.phone_hash).toBeNull();
    expect(row.status).toBe('live');
  });
});

// ---------------------------------------------------------------------------
// finishCall: a call that ends
// ---------------------------------------------------------------------------

describe('finishCall: the end of a call (US-17.2, US-16.7, D2)', () => {
  it('clears the token hash, stamps the end and moves to classifying', async () => {
    const h = harness();
    await begin(
      stateAt('closing', { callerTurns: 2, questionsAsked: 2, classifyEmitted: true, flags: ['urgent'] }),
      { lines: SPOKEN },
    );

    const outcome = await turn(h, [ev.speechDone()]);

    expect(outcome).toEqual({ kind: 'classify', callId: ID, useModel: true });
    const row = await loadRow();
    expect(row.status).toBe('classifying');
    expect(row.token_hash).toBeNull();
    expect(row.ended_at).toBe(T0);
    expect(row.end_reason).toBe('completed');
    expect(row.urgent).toBe(1);
    expect(row.haunted).toBe(0);
    expect(row.haunt_ms).toBeNull();
    expect(row.kind).toBeNull();
    expect(row.brief_json).toBeNull();
    expect(row.busy_until).toBe(0);
    expect(JSON.parse(row.state_json)).toMatchObject({ tag: 'ended', reason: 'completed' });
  });

  it('kills the token: the next request with it is unauthorized', async () => {
    const h = harness();
    await begin(stateAt('closing', { callerTurns: 2, classifyEmitted: true }), { lines: SPOKEN });
    await turn(h, [ev.speechDone()]);

    const again = await withCall(h.deps, TOKEN, 2, async () => {
      throw new Error('finalize.test: fn must not run for a finished call');
    });

    expect(again).toEqual({ ok: false, error: 'unauthorized' });
  });

  it('a hangup after the caller spoke asks for classification', async () => {
    const h = harness();
    await begin(stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), { lines: SPOKEN });

    const outcome = await turn(h, [ev.hangup()]);

    expect(outcome).toEqual({ kind: 'classify', callId: ID, useModel: true });
    const row = await loadRow();
    expect(row.end_reason).toBe('hangup');
    expect(row.status).toBe('classifying');
  });

  it('lets the Worker override win in end_reason when the budget ends a Haunt, and keeps the core reason in the state', async () => {
    const h = harness();
    await addNeurons(db, DAY, 9_500);
    const state = stateAt(
      'haunt',
      { questionsAsked: 2, callerTurns: 3 },
      { phase: 'listening', startedAtMs: T0 - 60_000 },
    );
    await begin(state, { lines: SPOKEN });

    const outcome = await turn(h, [ev.hauntTick()]);

    expect(outcome.kind).toBe('classify');
    const row = await loadRow();
    expect(row.end_reason).toBe('budget_spent');
    expect(JSON.parse(row.state_json)).toMatchObject({ tag: 'ended', reason: 'owner_stop' });
    expect(row.haunted).toBe(1);
    expect(row.haunt_started_at).toBe(T0 - 60_000);
    expect(row.haunt_ms).toBe(60_000);
    expect(row.token_hash).toBeNull();
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('records transcribe_failed when Whisper failed twice in a Haunt', async () => {
    const h = harness();
    const state = stateAt(
      'haunt',
      { questionsAsked: 2, callerTurns: 3 },
      { phase: 'listening', startedAtMs: T0 - 90_000 },
    );
    await begin(state, { lines: SPOKEN });

    await turn(h, [ev.silence()], { drive: { transcribeFailures: 2 } });

    const row = await loadRow();
    expect(row.end_reason).toBe('transcribe_failed');
    expect(row.haunt_ms).toBe(90_000);
    expect(row.status).toBe('classifying');
  });

  it('stores the core reason and the capped time for an owner stop and for the 10 minute cap', async () => {
    const h = harness();
    const state = (startedAtMs: number): CallState =>
      stateAt('haunt', { questionsAsked: 2, callerTurns: 3 }, { phase: 'listening', startedAtMs });
    await begin(state(T0 - 120_000), { lines: SPOKEN });

    await turn(h, [ev.ownerStop()]);

    const stopped = await loadRow();
    expect(stopped.end_reason).toBe('owner_stop');
    expect(stopped.haunt_ms).toBe(120_000);

    await db.prepare('DELETE FROM calls').run();
    await begin(state(T0 - 700_000), { lines: SPOKEN });

    await turn(h, [ev.hauntTick()]);

    const capped = await loadRow();
    expect(capped.end_reason).toBe('haunt_cap');
    expect(capped.haunt_ms).toBe(600_000);
    expect(capped.haunted).toBe(1);
  });

  it('deletes the row of a call with no caller turn (D2)', async () => {
    const h = harness();
    await begin(stateAt('greeting'));

    const outcome = await turn(h, [ev.hangup()]);

    expect(outcome).toEqual({ kind: 'empty', callId: ID });
    expect((await loadRow()).status).toBe('done');
    expect((await loadRow()).token_hash).toBeNull();
    await settle(h, outcome);
    expect(await rowCount()).toBe(0);
    expect(h.pending).toHaveLength(0);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('deletes the row when the budget ends a call before anyone spoke', async () => {
    const h = harness();
    await begin(stateAt('greeting'));

    const outcome = await turn(h, [ev.budgetSpent()]);

    expect(outcome.kind).toBe('empty');
    await settle(h, outcome);
    expect(await rowCount()).toBe(0);
  });

  it('keeps a call that ended on the budget after the caller spoke, with no model call', async () => {
    const h = harness();
    await begin(stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), { lines: SPOKEN });

    const outcome = await turn(h, [ev.budgetSpent()]);

    expect(outcome).toEqual({ kind: 'classify', callId: ID, useModel: false });
    const row = await loadRow();
    expect(row.end_reason).toBe('budget_spent');
    expect(row.status).toBe('classifying');
    await settle(h, outcome);
    const done = await loadRow();
    expect(done.status).toBe('done');
    expect(done.kind).toBe('UNCLASSIFIED');
    expect(done.confidence).toBeNull();
    expect(briefOf(done).callbackAllowed).toBe(false);
    expect(briefOf(done).transcript).toContain('CALLER: Hello, this is Aziz');
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('keeps a rate limited call the same way: reason stored, UNCLASSIFIED brief, no model call', async () => {
    const h = harness();
    await begin(stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), { lines: SPOKEN });

    const outcome = await turn(h, [ev.rateLimited()]);

    expect(outcome).toEqual({ kind: 'classify', callId: ID, useModel: false });
    expect((await loadRow()).end_reason).toBe('rate_limited');
    await settle(h, outcome);
    expect((await loadRow()).kind).toBe('UNCLASSIFIED');
    expect(h.ai.calls.chat).toHaveLength(0);
  });
});

describe('settleCall (US-17.3)', () => {
  it('does nothing for a live outcome', async () => {
    const h = harness();
    await begin(stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), { lines: SPOKEN });

    await settleCall(h.deps, { kind: 'live' });

    expect(h.pending).toHaveLength(0);
    expect(await rowCount()).toBe(1);
    expect((await loadRow()).status).toBe('live');
  });

  it('hands classification to waitUntil, so the caller does not wait for the model', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    await begin(stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), { lines: SPOKEN });
    const outcome = await turn(h, [ev.hangup()]);

    await settleCall(h.deps, outcome);

    expect(h.pending).toHaveLength(1);
    await Promise.all(h.pending);
    const row = await loadRow();
    expect(row.status).toBe('done');
    expect(row.kind).toBe('REAL');
  });
});

// ---------------------------------------------------------------------------
// classifyCall
// ---------------------------------------------------------------------------

describe('classifyCall: the model call (US-17.1, US-17.4, US-17.9)', () => {
  it('calls the classifier once, stores the core brief exactly, and sets done', async () => {
    const h = harness();
    h.ai.script.whenAsked('classifier', VALID_REAL);
    const id = await seedClassifying({ phone: TEST_NUMBER });

    const result = await classifyCall(h.deps, id);

    expect(result).toBe('done');
    expect(classifierCalls(h)).toHaveLength(1);
    expect(h.ai.calls.chat[0]?.options).toEqual(CLASSIFIER_OPTIONS);
    const row = await loadRow(id);
    expect(row.status).toBe('done');
    expect(row.kind).toBe('REAL');
    expect(row.confidence).toBe(0.9);
    expect(row.token_hash).toBeNull();
    const brief = briefOf(row);
    expect(withoutTranscript(brief)).toEqual(
      expectedBrief(VALID_REAL, factsFor({ confirmedNumber: TEST_NUMBER })),
    );
    expect(Object.keys(brief).sort()).toEqual([...BRIEF_KEYS].sort());
    expect(brief.callbackAllowed).toBe(true);
    expect(brief.phone).toEqual({ status: 'confirmed', e164: TEST_NUMBER });
  });

  it('puts the stored dialogue in the prompt as data, and the number status but never the number', async () => {
    const h = harness();
    h.ai.script.whenAsked('classifier', VALID_REAL);
    const id = await seedClassifying({ phone: TEST_NUMBER });

    await classifyCall(h.deps, id);

    const [call] = classifierCalls(h);
    expect(call?.user).toContain('Callback number status: confirmed.');
    expect(call?.user).toContain('Hello, this is Aziz');
    expect(call?.user).toContain('Is the price final?');
    expect(call?.user).toContain('MACHINE: What would you like to know?');
    expect(`${call?.system}\n${call?.user}`).not.toContain('992900000000');
    expect(`${call?.system}\n${call?.user}`).not.toContain('+992');
  });

  it('keeps the transcript of the brief to the stored, scrubbed text', async () => {
    const h = harness();
    h.ai.script.whenAsked('classifier', VALID_REAL);
    const lines: readonly StoredLine[] = [
      ...SPOKEN,
      { r: 'c', t: 'My card is [number] and the code is [number].', at: T0 - 10_000, p: 'screen' },
    ];
    const id = await seedClassifying({ lines });

    await classifyCall(h.deps, id);

    const brief = briefOf(await loadRow(id));
    expect(brief.transcript).toContain('CALLER: Hello, this is Aziz');
    expect(brief.transcript).toContain('MACHINE: What would you like to know?');
    expect(brief.transcript).toContain('[number]');
    expect(brief.transcript).not.toMatch(/\d{6}/);
  });

  it('repairs once after a parse error, with the code and field only and never the old text', async () => {
    const h = harness();
    h.ai.script.chat(INVALID, VALID_REAL);
    const id = await seedClassifying();

    await classifyCall(h.deps, id);

    const calls = classifierCalls(h);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.user).not.toContain('code:');
    expect(calls[1]?.user).toContain('code: bad_shape, field: kind');
    expect(calls[1]?.user).not.toContain(SENTINEL);
    expect(calls[1]?.system).not.toContain(SENTINEL);
    const row = await loadRow(id);
    expect(row.kind).toBe('REAL');
    expect(row.status).toBe('done');
  });

  it('gives UNCLASSIFIED after two parse errors, with no third call, no call-back and the transcript', async () => {
    const h = harness();
    h.ai.script.chat(INVALID, INVALID);
    const id = await seedClassifying({ phone: TEST_NUMBER });

    await classifyCall(h.deps, id);

    expect(classifierCalls(h)).toHaveLength(2);
    const row = await loadRow(id);
    expect(row.status).toBe('done');
    expect(row.kind).toBe('UNCLASSIFIED');
    expect(row.confidence).toBeNull();
    const brief = briefOf(row);
    expect(brief.kind).toBe('UNCLASSIFIED');
    expect(brief.reasonKey).toBe('could_not_classify');
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phoneTappable).toBe(false);
    expect(brief.doNotCallBack).toBe(false);
    expect(brief.transcript).toContain('CALLER: Is the price final?');
  });

  it('gives UNCLASSIFIED when the model is unavailable, with at most one repair attempt', async () => {
    const h = harness();
    h.ai.script.chat('unavailable', 'unavailable');
    const id = await seedClassifying();

    await classifyCall(h.deps, id);

    expect(classifierCalls(h).length).toBeLessThanOrEqual(2);
    expect((await loadRow(id)).kind).toBe('UNCLASSIFIED');
    expect((await loadRow(id)).status).toBe('done');
  });

  it('adds the Neurons of every classifier call, the repair included', async () => {
    const h = harness();
    h.ai.script.chat(INVALID, VALID_REAL);
    const id = await seedClassifying();

    await classifyCall(h.deps, id);

    const budget = await readBudget(db, DAY);
    expect(budget.neurons).toBeGreaterThan(0);
    expect(budget.neurons).toBeCloseTo(h.ai.neurons, 6);
  });
});

describe('classifyCall: budget and quota (US-07.6, US-07.8, US-17.5)', () => {
  it('skips the model when the day is spent, and gives UNCLASSIFIED with the transcript', async () => {
    const h = harness();
    await addNeurons(db, DAY, 9_500);
    const id = await seedClassifying({ phone: TEST_NUMBER });

    const result = await classifyCall(h.deps, id);

    expect(result).toBe('done');
    expect(h.ai.calls.chat).toHaveLength(0);
    const row = await loadRow(id);
    expect(row.status).toBe('done');
    expect(row.kind).toBe('UNCLASSIFIED');
    const brief = briefOf(row);
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phoneTappable).toBe(false);
    expect(brief.transcript).toContain('CALLER: Hello, this is Aziz');
  });

  it('skips the model when the day is marked out of quota', async () => {
    const h = harness();
    await markQuotaHit(db, DAY);
    const id = await seedClassifying();

    await classifyCall(h.deps, id);

    expect(h.ai.calls.chat).toHaveLength(0);
    expect((await loadRow(id)).kind).toBe('UNCLASSIFIED');
  });

  it('still classifies when the budget is only low, so a call in progress can finish', async () => {
    const h = harness();
    await addNeurons(db, DAY, 8_000);
    h.ai.script.chat(VALID_REAL);
    const id = await seedClassifying();

    await classifyCall(h.deps, id);

    expect(classifierCalls(h)).toHaveLength(1);
    expect((await loadRow(id)).kind).toBe('REAL');
  });

  it('marks the day on a quota answer, makes no repair call, and gives UNCLASSIFIED', async () => {
    const h = harness();
    h.ai.script.chat('quota');
    const id = await seedClassifying();

    await classifyCall(h.deps, id);

    expect(classifierCalls(h)).toHaveLength(1);
    const budget = await readBudget(db, DAY);
    expect(budget.quotaHit).toBe(true);
    expect(budget.state).toBe('spent');
    expect(budget.neurons).toBeGreaterThan(0);
    const row = await loadRow(id);
    expect(row.kind).toBe('UNCLASSIFIED');
    expect(row.status).toBe('done');
  });

  it('skips the model when the caller says so, even with a healthy budget', async () => {
    const h = harness();
    const id = await seedClassifying();

    const result = await classifyCall(h.deps, id, { useModel: false });

    expect(result).toBe('done');
    expect(h.ai.calls.chat).toHaveLength(0);
    expect((await loadRow(id)).kind).toBe('UNCLASSIFIED');
  });
});

describe('classifyCall: only a classifying row (idempotence)', () => {
  it('returns skipped for a missing row, with no model call', async () => {
    const h = harness();

    expect(await classifyCall(h.deps, 'call-final-missing0000001')).toBe('skipped');
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('returns skipped for a live row and leaves it alone', async () => {
    const h = harness();
    await begin(stateAt('asking', { callerTurns: 1, questionsAsked: 1 }), { lines: SPOKEN });

    expect(await classifyCall(h.deps, ID)).toBe('skipped');

    const row = await loadRow();
    expect(row.status).toBe('live');
    expect(row.kind).toBeNull();
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('a second run does nothing: one classifier call in all, the first brief kept', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    const id = await seedClassifying();

    expect(await classifyCall(h.deps, id)).toBe('done');
    const first = await loadRow(id);
    expect(await classifyCall(h.deps, id)).toBe('skipped');

    expect(classifierCalls(h)).toHaveLength(1);
    expect((await loadRow(id)).brief_json).toBe(first.brief_json);
  });
});

describe('classifyCall: facts come from stored data (US-17.1, US-17.6)', () => {
  it('reads the owner language at classification time, not at call start', async () => {
    const h = harness();
    h.ai.script.chat(VALID_RU);
    const id = await seedClassifying({ phone: TEST_NUMBER });
    const settings = await loadSettings(db);
    if (settings === null) throw new Error('finalize.test: settings were not seeded');
    await saveSettings(db, { ...settings, ownerLang: 'ru' }, T0);

    await classifyCall(h.deps, id);

    const brief = briefOf(await loadRow(id));
    expect(brief.ownerLang).toBe('ru');
    expect(brief.summary).toBe('Увидел объявление. Спросил, окончательна ли цена.');
    expect(classifierCalls(h)[0]?.system).toContain('Russian');
    expect(withoutTranscript(brief)).toEqual(
      expectedBrief(VALID_RU, factsFor({ confirmedNumber: TEST_NUMBER }), 'ru'),
    );
  });

  it('takes quiet hours from the stored snapshot: the urgent tick is dropped', async () => {
    const h = harness();
    h.ai.script.chat(classifierJson({ ticks: ['urgent', 'please_call'] }));
    const id = await seedClassifying({ ctx: { ...SNAPSHOT, quietHours: true } });

    await classifyCall(h.deps, id);

    const brief = briefOf(await loadRow(id));
    expect(brief.ticks).toEqual(['please_call']);
    expect(brief.urgent).toBe(false);
  });

  it('takes the Haunt facts from the row: haunted, the stored time and the real-caller flag', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCAM);
    const id = await seedClassifying({
      haunted: true,
      hauntMs: 372_000,
      flags: ['caller_said_real_while_haunted'],
    });

    await classifyCall(h.deps, id);

    const brief = briefOf(await loadRow(id));
    expect(brief.haunted).toBe(true);
    expect(brief.hauntMs).toBe(372_000);
    expect(brief.claimedRealWhileHaunted).toBe(true);
    expect(withoutTranscript(brief)).toEqual(
      expectedBrief(
        VALID_SCAM,
        factsFor({ haunted: true, hauntMs: 372_000, claimedRealWhileHaunted: true }),
      ),
    );
  });

  it('a refused number stays refused, whatever number the model returns', async () => {
    const h = harness();
    h.ai.script.chat(classifierJson({ callback_number: '+992900000001', number_refused: false }));
    const id = await seedClassifying({ phoneStatus: 'refused' });

    await classifyCall(h.deps, id);

    expect(classifierCalls(h)[0]?.user).toContain('Callback number status: refused.');
    const brief = briefOf(await loadRow(id));
    expect(brief.phone).toEqual({ status: 'refused' });
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phoneTappable).toBe(false);
  });

  it('a withheld number stays withheld: no call-back, whatever the model returns', async () => {
    const h = harness();
    h.ai.script.chat(classifierJson({ callback_number: '+992900000001' }));
    const id = await seedClassifying();

    await classifyCall(h.deps, id);

    const brief = briefOf(await loadRow(id));
    expect(brief.phone).toEqual({ status: 'withheld' });
    expect(brief.callbackAllowed).toBe(false);
  });

  it('a SCAM brief offers no call-back and no tappable number, even with a confirmed number', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCAM);
    const id = await seedClassifying({ phone: TEST_NUMBER });

    await classifyCall(h.deps, id);

    const row = await loadRow(id);
    expect(row.kind).toBe('SCAM');
    const brief = briefOf(row);
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.phoneTappable).toBe(false);
    expect(brief.doNotCallBack).toBe(true);
    expect(brief.reasonFirst).toBe(true);
  });

  it('adds the Tajik marker by code and tells the model the transcript may be wrong', async () => {
    const h = harness();
    h.ai.script.chat(classifierJson({ caller_lang: 'tg' }));
    const id = await seedClassifying({ lang: 'tg' });

    await classifyCall(h.deps, id);

    const brief = briefOf(await loadRow(id));
    expect(brief.callerLang).toBe('tg');
    expect(brief.transcriptMarker).toBe('auto_transcribed_check_wording');
    expect(classifierCalls(h)[0]?.system).toContain('auto-transcribed');
  });

  it('builds a check_message brief with a withheld number', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCAM);
    const id = await seedClassifying({ source: 'check_message', phone: TEST_NUMBER });

    await classifyCall(h.deps, id);

    expect(briefOf(await loadRow(id)).phone).toEqual({ status: 'withheld' });
  });

  it('keeps the screening lines and only the last Haunt lines in the prompt (D7)', async () => {
    const h = harness();
    h.ai.script.chat(VALID_SCAM);
    const hauntLines: StoredLine[] = Array.from({ length: 10 }, (_, i) => ({
      r: 'c',
      t: `stalling talk number ${String.fromCharCode(97 + i)}`,
      at: T0 - 9_000 + i * 100,
      p: 'haunt',
    }));
    const id = await seedClassifying({ lines: [...SPOKEN, ...hauntLines], haunted: true, hauntMs: 5_000 });

    await classifyCall(h.deps, id);

    const user = classifierCalls(h)[0]?.user ?? '';
    expect(user).toContain('Hello, this is Aziz');
    expect(user).toContain('Is the price final?');
    expect(user).toContain('stalling talk number j');
    expect(user).toContain('stalling talk number e');
    expect(user).not.toContain('stalling talk number d');
    expect(user).not.toContain('stalling talk number a');
  });
});

describe('classifyCall: the caller row (US-17.7, US-17.8)', () => {
  async function addCaller(
    over: Partial<Parameters<typeof createCaller>[1]> = {},
    id = 'caller-final-aaaaaaa1',
  ): Promise<string> {
    await createCaller(
      db,
      {
        id,
        name: 'Aziz',
        deviceHash: null,
        phoneHash: null,
        rule: 'answer',
        snoozeUntilMs: null,
        personalGreeting: null,
        hauntEnabled: null,
        ...over,
      },
      T0 - 86_400_000,
    );
    return id;
  }

  async function callerOf(id: string): Promise<CallRow> {
    return loadRow(id);
  }

  it('links the track to a caller by the number hash and stamps last_seen_at', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    const callerId = await addCaller({ phoneHash: await numberHash(TEST_NUMBER) });
    const id = await seedClassifying({ phone: TEST_NUMBER });

    await classifyCall(h.deps, id);

    const row = await callerOf(id);
    expect(row.caller_id).toBe(callerId);
    expect(row.notify_after).toBeNull();
    const seen = await db
      .prepare('SELECT last_seen_at FROM callers WHERE id = ?')
      .bind(callerId)
      .first<{ last_seen_at: number | null }>();
    expect(seen?.last_seen_at).toBe(T0);
  });

  it('links the track to a caller by the device hash when there is no number', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    const callerId = await addCaller({ deviceHash: DEVICE_HASH });
    const id = await seedClassifying({ deviceHash: DEVICE_HASH });

    await classifyCall(h.deps, id);

    expect((await callerOf(id)).caller_id).toBe(callerId);
  });

  it('holds the track until the end of a snooze for a snoozed caller', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    const callerId = await addCaller({
      phoneHash: await numberHash(TEST_NUMBER),
      rule: 'not_now',
      snoozeUntilMs: T0 + 3_600_000,
    });
    const id = await seedClassifying({ phone: TEST_NUMBER });

    await classifyCall(h.deps, id);

    const row = await callerOf(id);
    expect(row.caller_id).toBe(callerId);
    expect(row.notify_after).toBe(T0 + 3_600_000);
  });

  it('holds the track for good while a not_now caller has no end time (until cleared)', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    await addCaller({ deviceHash: DEVICE_HASH, rule: 'not_now', snoozeUntilMs: null });
    const id = await seedClassifying({ deviceHash: DEVICE_HASH });

    await classifyCall(h.deps, id);

    expect((await callerOf(id)).notify_after).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('does not hold the track when the snooze has ended', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    const callerId = await addCaller({
      deviceHash: DEVICE_HASH,
      rule: 'not_now',
      snoozeUntilMs: T0 - 1,
    });
    const id = await seedClassifying({ deviceHash: DEVICE_HASH });

    await classifyCall(h.deps, id);

    const row = await callerOf(id);
    expect(row.caller_id).toBe(callerId);
    expect(row.notify_after).toBeNull();
  });

  it('leaves caller_id empty when nothing matches', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    await addCaller({ deviceHash: new Uint8Array(32).fill(7), phoneHash: new Uint8Array(32).fill(8) });
    const id = await seedClassifying({ phone: TEST_NUMBER, deviceHash: DEVICE_HASH });

    await classifyCall(h.deps, id);

    const row = await callerOf(id);
    expect(row.caller_id).toBeNull();
    expect(row.notify_after).toBeNull();
  });

  it('never changes a caller, a rule or the settings, whatever the model says', async () => {
    const h = harness();
    h.ai.script.chat(
      classifierJson({
        kind: 'SCAM',
        rule: 'never',
        set_rule: 'ignore',
        name: 'Mallory',
        caller_name: 'Mallory',
        default_rule: 'ignore',
        haunt_enabled: false,
        owner_lang: 'tg',
      }),
    );
    await addCaller({ deviceHash: new Uint8Array(32).fill(7), phoneHash: new Uint8Array(32).fill(8) });
    // Compare rows only: the result's meta carries a timing field that varies per run.
    const callersBefore = (await db.prepare('SELECT * FROM callers ORDER BY id').all()).results;
    const settingsBefore = (await db.prepare('SELECT * FROM settings').all()).results;
    const id = await seedClassifying({ phone: TEST_NUMBER, deviceHash: DEVICE_HASH });

    await classifyCall(h.deps, id);

    expect((await loadRow(id)).kind).toBe('SCAM');
    expect((await db.prepare('SELECT * FROM callers ORDER BY id').all()).results).toEqual(callersBefore);
    expect((await db.prepare('SELECT * FROM settings').all()).results).toEqual(settingsBefore);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM callers').first()).toEqual({ n: 1 });
  });
});

// ---------------------------------------------------------------------------
// The whole path through the module
// ---------------------------------------------------------------------------

describe('finishCall and classifyCall together', () => {
  it('a confirmed number, the closing line, then the brief: a REAL track with a call-back', async () => {
    const h = harness();
    h.ai.script.chat(VALID_REAL);
    await begin(stateAt('readback', { callerTurns: 2, questionsAsked: 2 }, { candidate: TEST_NUMBER }), {
      lines: SPOKEN,
      deviceHash: DEVICE_HASH,
    });

    const confirmed = await turn(h, [ev.confirmYes()]);
    expect(confirmed).toEqual({ kind: 'live' });
    expect(h.ai.calls.chat).toHaveLength(0);

    const finished = await turn(h, [ev.speechDone()]);
    expect(finished).toEqual({ kind: 'classify', callId: ID, useModel: true });
    await settle(h, finished);

    const row = await loadRow();
    expect(row.status).toBe('done');
    expect(row.token_hash).toBeNull();
    expect(row.end_reason).toBe('completed');
    expect(row.kind).toBe('REAL');
    expect(row.version).toBe(3);
    const brief = briefOf(row);
    expect(brief.callbackAllowed).toBe(true);
    expect(brief.phone).toEqual({ status: 'confirmed', e164: TEST_NUMBER });
    expect(brief.transcript).toContain('MACHINE: Message recorded. Goodbye.');
    expect(classifierCalls(h)).toHaveLength(1);
  });

  it('a hangup before anyone spoke leaves no track and makes no AI call', async () => {
    const h = harness();
    await begin(stateAt('greeting'));

    await settle(h, await turn(h, [ev.hangup()]));

    expect(await rowCount()).toBe(0);
    expect(h.ai.calls.chat).toHaveLength(0);
    expect(h.ai.calls.transcribe).toBe(0);
    expect(h.logs.join('\n')).not.toContain(TEST_NUMBER);
  });
});
