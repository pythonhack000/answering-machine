// @project worker
// W146 (US-32.1, US-32.3, US-32.4, worker-api design 11.5). Red until W147 adds
// `src/worker/index.ts`.
//
// One app runs on a D1 wrapped in `spy-db`, so every value the Worker binds to a statement is
// recorded. Several scenarios run through it, then the recorded arguments, the rows left in
// every table and the log lines are checked against the privacy rules:
//
//   1. Audio. No bound argument is an `ArrayBuffer` or typed array of audio bytes, except the
//      greeting clip insert (the one exception, O-1). Hashes are binary too, so "audio" means
//      anything longer than a digest (64 bytes), or filled with the byte the invented uploads
//      use. No blob outside `greeting_clip` is longer than 64 bytes.
//   2. Digit runs. No stored string holds a run of 7 or more digits, except the confirmed
//      callback number: the `phone_e164` column, its bound value, and `phone.e164` inside the
//      brief. Numbers inside JSON columns (timestamps, counters) are not strings and do not
//      count. Ids and the `day` column are skipped: they are random or a date, not caller data.
//   3. Scrubbing. A card number read out loud (`4111 1111 1111 1111`) is stored as `[number]`.
//      So are a spoken digit run and a long number in a pasted message.
//   4. Identifiers. No raw IP, device id, PIN, call token, deck link, session token or setup
//      token appears in any bound argument (text or bytes), any row, or any log line.
//
// Scenarios, in this order, all with invented data and a fake clock:
//   A  Happy REAL call in Russian with a spoken number, read-back and confirmation.
//   B  A caller reads out a card number and a spoken code, then hangs up.
//   C  A SCAM call that enters Haunt, with one Haunt model turn, then hangs up.
//   D  Check a message with a long number and a card number in it.
//   E  The owner records a greeting clip and a caller fetches it.
//   F  A call dropped without a hangup, finished by the sweep.
//   G  Whisper fails twice (the `whisper_failed` log line), so the log check is not vacuous.
//   H  The scheduled sweep and retention jobs.
//
// Failure messages name the kind of value and never print it.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CallResponse, TrackDetail } from '../../src/shared/api';
import { TEST_SECRETS, makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import type { Reply } from './helpers/client';
import { createFakeAi } from './helpers/fake-ai';
import type { FakeAi, ScriptedTranscription } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';
import {
  classifierRealRuForEnOwner,
  classifierScam,
  hauntValidAskRepeat,
  screeningCleanRu,
  screeningClean,
  screeningCleanSecond,
  screeningDone,
  screeningScamAbove,
  whisper,
  whisperCardReadOut,
  whisperSpokenSecret,
} from './helpers/fixtures/ai';
import { OwnerClient } from './helpers/owner';
import { createSpyDb } from './helpers/spy-db';
import type { RecordedCall, SpyDb } from './helpers/spy-db';

const ORIGIN = 'https://answering-machine.example';
const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);

// The one confirmed callback number the spoken fixtures say.
const NUMBER = '+992900000000';

// Invented identifiers. None of them is a credential. Each is distinctive enough that a
// substring match can only be a real leak.
const OWNER_PIN = '739415'; // check-secrets: test fixture
const OWNER_IP = '198.51.100.52';
const CALLER_IPS = ['203.0.113.51', '203.0.113.52', '203.0.113.53', '203.0.113.54', '203.0.113.55', '203.0.113.56'] as const;
const DEVICE_IDS = [
  'privacy-device-alpha-01',
  'privacy-device-bravo-02',
  'privacy-device-charlie-03',
  'privacy-device-delta-04',
  'privacy-device-echo-05',
  'privacy-device-foxtrot-06',
] as const;

// Every invented audio upload is this many bytes of this value. A blob like it is audio.
const UPLOAD_BYTES = 4_096;
const UPLOAD_FILL = 1;
const CLIP_BYTES = 2_048;
const CLIP_FILL = 7;

// A SHA-256 or HMAC digest is 32 bytes. Salts are not longer. Anything above this is not a hash.
const MAX_HASH_BYTES = 64;

const CHECK_TEXT = 'Your parcel code is 48219375. Card 4111 1111 1111 1111. Pay today or it is returned.';

const TABLES = [
  'owner',
  'settings',
  'sessions',
  'callers',
  'calls',
  'rate_limit',
  'usage_daily',
  'greeting_clip',
] as const;

// ---------------------------------------------------------------------------
// What the scenarios leave behind
// ---------------------------------------------------------------------------

interface Secret {
  readonly label: string;
  readonly value: string;
}

type Row = Record<string, unknown>;

interface Run {
  readonly spy: SpyDb;
  readonly app: App;
  readonly logs: readonly string[];
  readonly secrets: readonly Secret[];
  readonly details: readonly TrackDetail[];
  readonly rows: Readonly<Record<(typeof TABLES)[number], readonly Row[]>>;
  readonly clipStatus: number;
  readonly clipFetch: { readonly status: number; readonly bytes: number };
}

let run: Run;

// ---------------------------------------------------------------------------
// Scenario helpers
// ---------------------------------------------------------------------------

function ok<T extends CallResponse>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('privacy: expected a JSON body');
  return reply.body;
}

function okOwner<T>(reply: Reply<T>): T {
  expect(reply.status).toBe(200);
  if (reply.body === null) throw new Error('privacy: expected a JSON body');
  return reply.body;
}

function say(caller: CallerClient, t: ScriptedTranscription): Promise<Reply<CallResponse>> {
  return caller.turn(t.text, {
    lang: t.lang ?? null,
    whisperMs: t.durationMs ?? null,
    bytes: UPLOAD_BYTES,
  });
}

async function clearTables(app: App): Promise<void> {
  for (const table of TABLES) {
    await app.db.prepare(`DELETE FROM ${table}`).run();
  }
}

function newCaller(app: App, ai: FakeAi, n: number): CallerClient {
  const ip = CALLER_IPS[n];
  if (ip === undefined) throw new Error('privacy: no caller ip for this scenario');
  return new CallerClient({ app, ai, ip });
}

function deviceFor(n: number): string {
  const id = DEVICE_IDS[n];
  if (id === undefined) throw new Error('privacy: no device id for this scenario');
  return id;
}

// ---------------------------------------------------------------------------
// Reading what is stored
// ---------------------------------------------------------------------------

function isByteArray(v: unknown): v is number[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'number');
}

// Bytes as one character per byte, so a raw value stored as a blob is still found by `includes`.
function latin1(bytes: ArrayBuffer | ArrayBufferView | readonly number[]): string {
  const view =
    bytes instanceof ArrayBuffer
      ? new Uint8Array(bytes)
      : ArrayBuffer.isView(bytes)
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : Uint8Array.from(bytes);
  let out = '';
  for (const b of view) out += String.fromCharCode(b);
  return out;
}

function isBinaryValue(v: unknown): v is ArrayBuffer | ArrayBufferView {
  return v instanceof ArrayBuffer || ArrayBuffer.isView(v);
}

function byteLengthOf(v: ArrayBuffer | ArrayBufferView): number {
  return v.byteLength;
}

function bytesOf(v: ArrayBuffer | ArrayBufferView): Uint8Array {
  return v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

// The text a value could hide a secret in, or null for numbers, booleans and nulls.
function textOf(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (isBinaryValue(v)) return latin1(v);
  if (isByteArray(v)) return latin1(v);
  return null;
}

function allRows(): Row[] {
  return TABLES.flatMap((t) => [...run.rows[t]]);
}

interface Leaf {
  readonly path: string;
  readonly text: string;
}

// Every string inside a JSON value, with a dotted path of the object keys above it.
function stringLeaves(value: unknown, path: string, out: Leaf[]): void {
  if (typeof value === 'string') {
    out.push({ path, text: value });
  } else if (Array.isArray(value)) {
    for (const item of value) stringLeaves(item, path, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      stringLeaves(item, path === '' ? key : `${path}.${key}`, out);
    }
  }
}

function leavesOfJson(text: string): Leaf[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [{ path: '', text }];
  }
  const out: Leaf[] = [];
  stringLeaves(parsed, '', out);
  return out;
}

const DIGIT_RUN = /\d{7,}/;

// The one place a long number may sit inside the brief.
const BRIEF_NUMBER_PATH = 'phone.e164';

// Where a live `CallState` holds a number between two requests (core `CallState`, `CallData`).
const LIVE_STATE_NUMBER_PATHS: ReadonlySet<string> = new Set([
  'candidate',
  'data.typedNumber',
  'data.heardNumber',
  'data.confirmedNumber',
]);

// An id: 16 random bytes in base64url. Random, not caller data.
const ID_SHAPE = /^[A-Za-z0-9_-]{22}$/;

// Columns that are never caller data and are skipped by the digit check.
const SKIPPED_COLUMNS: ReadonlySet<string> = new Set(['id', 'caller_id', 'day', 'phone_e164']);

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

beforeAll(async () => {
  const clock: FakeClock = createFakeClock(NOON);
  const ai: FakeAi = createFakeAi();
  const logs: string[] = [];
  const realDb = (env as unknown as { DB: D1Database }).DB;
  const spy = createSpyDb(realDb);
  const app = makeApp({
    clock,
    ai,
    db: spy.db,
    logSink: (line) => {
      logs.push(line);
    },
  });
  await clearTables(app);

  const owner = new OwnerClient({ app, ai, ip: OWNER_IP });
  expect((await owner.setup({ pin: OWNER_PIN })).status).toBe(201);
  expect((await owner.login()).status).toBe(200);

  const callers: CallerClient[] = [];

  // A. Happy REAL call in Russian.
  {
    ai.script.chat(screeningCleanRu, screeningDone);
    ai.script.whenAsked('classifier', classifierRealRuForEnOwner);
    const caller = newCaller(app, ai, 0);
    callers.push(caller);
    ok(await caller.start({ lang: 'ru', deviceId: deviceFor(0) }));
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.ru));
    ok(await caller.speechDone());
    ok(await say(caller, whisper.reason.ru));
    ok(await say(caller, whisper.number.ru));
    ok(await caller.confirm(true));
    const end = ok(await caller.speechDone());
    expect(end.ended).toBe(true);
    await app.waitIdle();
  }

  // B. A card number and a spoken code are read out loud, then the caller hangs up.
  {
    ai.script.chat(screeningClean, screeningCleanSecond);
    ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(app, ai, 1);
    callers.push(caller);
    ok(await caller.start({ deviceId: deviceFor(1) }));
    ok(await caller.speechDone());
    ok(await say(caller, whisperCardReadOut));
    ok(await caller.speechDone());
    ok(await say(caller, whisperSpokenSecret));
    ok(await caller.hangup());
    await app.waitIdle();
  }

  // C. A SCAM call that enters Haunt, with a Haunt model turn.
  {
    ai.script.chat(screeningClean, screeningScamAbove);
    ai.script.whenAsked('haunt', hauntValidAskRepeat);
    ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(app, ai, 2);
    callers.push(caller);
    ok(await caller.start({ deviceId: deviceFor(2) }));
    ok(await caller.speechDone());
    ok(await say(caller, whisper.scamPressure.en));
    ok(await caller.speechDone());
    ok(await say(caller, whisper.scamInsists.en));
    ok(await caller.speechDone());
    ok(await say(caller, whisper.scamInsists.en));
    ok(await caller.hangup());
    await app.waitIdle();
  }

  // D. Check a message with long numbers in it.
  {
    ai.script.whenAsked('check', classifierScam);
    okOwner(await owner.check(CHECK_TEXT));
    await app.waitIdle();
  }

  // E. The owner records a greeting clip, and a caller fetches it.
  const put = await app.fetch(
    new Request(`${ORIGIN}/api/owner/greeting-clip`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'audio/webm;codecs=opus',
        'X-Audio-Ms': '3000',
        // The Workers runtime does not set Content-Length for `new Request(url, { body })`,
        // and the router rejects an audio route without one (US-02.4).
        'Content-Length': String(CLIP_BYTES),
        'CF-Connecting-IP': OWNER_IP,
        Cookie: owner.cookie ?? '',
      },
      body: new Uint8Array(CLIP_BYTES).fill(CLIP_FILL),
    }),
  );
  await put.arrayBuffer();
  const fetched = await app.fetch(
    new Request(`${ORIGIN}/api/call/greeting-clip`, { headers: { 'CF-Connecting-IP': CALLER_IPS[3] } }),
  );
  const fetchedBytes = (await fetched.arrayBuffer()).byteLength;

  // F. A call dropped without a hangup, finished by the sweep.
  {
    ai.script.chat(screeningClean);
    ai.script.whenAsked('classifier', classifierScam);
    const caller = newCaller(app, ai, 4);
    callers.push(caller);
    ok(await caller.start({ deviceId: deviceFor(4) }));
    ok(await caller.speechDone());
    ok(await say(caller, whisper.intro.en));
    clock.advance(200_000);
    await app.scheduled('*/5 * * * *');
    await app.waitIdle();
  }

  // G. Whisper fails twice: the Worker logs `whisper_failed` and treats the turn as silence.
  {
    ai.script.transcribe('unavailable', 'unavailable');
    const caller = newCaller(app, ai, 5);
    callers.push(caller);
    ok(await caller.start({ deviceId: deviceFor(5) }));
    ok(await caller.speechDone());
    ok(await caller.turn('', { skipScript: true, bytes: UPLOAD_BYTES }));
    ok(await caller.hangup());
    await app.waitIdle();
  }

  // H. The scheduled jobs. The clock stays put, so no row is old enough to be deleted.
  await app.scheduled('*/5 * * * *');
  await app.scheduled('0 3 * * *');
  await app.waitIdle();

  // The owner reads everything back.
  const list = okOwner(await owner.list({ limit: 100 }));
  const details: TrackDetail[] = [];
  for (const track of list.tracks) details.push(okOwner(await owner.detail(track.id)));
  okOwner(await owner.live());
  okOwner(await owner.callers());
  okOwner(await owner.settings());

  // Read the tables last, straight from the real binding, so the reads do not pollute the spy.
  const rows = {} as Record<(typeof TABLES)[number], readonly Row[]>;
  for (const table of TABLES) {
    const result = await realDb.prepare(`SELECT * FROM ${table}`).all<Row>();
    rows[table] = result.results;
  }

  const secrets: Secret[] = [
    { label: 'owner IP address', value: OWNER_IP },
    ...CALLER_IPS.map((value) => ({ label: 'caller IP address', value })),
    ...DEVICE_IDS.map((value) => ({ label: 'device id', value })),
    { label: 'owner PIN', value: OWNER_PIN },
    { label: 'setup token', value: TEST_SECRETS.setupToken },
  ];
  if (owner.link !== null) secrets.push({ label: 'deck link token', value: owner.link });
  const sessionValue = owner.cookie?.split('=')[1];
  if (sessionValue !== undefined && sessionValue !== '') secrets.push({ label: 'session token', value: sessionValue });
  for (const caller of callers) {
    if (caller.token !== null) secrets.push({ label: 'call token', value: caller.token });
  }

  run = {
    spy,
    app,
    logs,
    secrets,
    details,
    rows,
    clipStatus: put.status,
    clipFetch: { status: fetched.status, bytes: fetchedBytes },
  };
}, 180_000);

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

describe('the scenarios ran (the checks below are not vacuous)', () => {
  it('left tracks, a clip, a confirmed number, statements and log lines to check', () => {
    // A, B, C, D and F leave a track. G has no caller turn and is deleted.
    expect(run.details).toHaveLength(5);
    expect(run.clipStatus).toBe(204);
    expect(run.clipFetch).toEqual({ status: 200, bytes: CLIP_BYTES });
    expect(run.rows.greeting_clip).toHaveLength(1);
    expect(run.rows.calls.some((r) => r['phone_e164'] === NUMBER)).toBe(true);
    expect(run.spy.calls.length).toBeGreaterThan(0);
    expect(run.logs.some((l) => (JSON.parse(l) as { event?: unknown }).event === 'whisper_failed')).toBe(true);
  });
});

describe('no audio is stored (US-32.1)', () => {
  it('binds no binary value that could be audio, except the greeting clip insert', () => {
    const withBinary = run.spy.binaryArgs();
    // Hashes are binary, so there are some. The clip insert is among them.
    expect(withBinary.length).toBeGreaterThan(0);

    const clipStatements: RecordedCall[] = [];
    for (const call of withBinary) {
      const isClip = /greeting_clip/i.test(call.sql);
      for (const arg of call.args) {
        if (!isBinaryValue(arg)) continue;
        if (isClip) {
          expect(byteLengthOf(arg), 'the clip insert binds something other than the clip').toBe(CLIP_BYTES);
          continue;
        }
        expect(byteLengthOf(arg), 'a binary value longer than a digest is bound outside the clip insert').toBeLessThanOrEqual(
          MAX_HASH_BYTES,
        );
        const bytes = bytesOf(arg);
        const looksLikeUpload = bytes.length > 0 && bytes.every((b) => b === UPLOAD_FILL);
        expect(looksLikeUpload, 'a bound value is made of the upload bytes').toBe(false);
      }
      if (isClip) clipStatements.push(call);
    }
    expect(clipStatements.length, 'the clip insert was not seen').toBeGreaterThan(0);
  });

  it('holds no blob longer than a digest in any table except greeting_clip', () => {
    for (const table of TABLES) {
      if (table === 'greeting_clip') continue;
      for (const row of run.rows[table]) {
        for (const [column, value] of Object.entries(row)) {
          const length = isByteArray(value) ? value.length : isBinaryValue(value) ? byteLengthOf(value) : 0;
          expect(length, `${table}.${column} holds a long blob`).toBeLessThanOrEqual(MAX_HASH_BYTES);
        }
      }
    }
  });

  it('keeps the clip only as the owner uploaded it', () => {
    const [clip] = run.rows.greeting_clip;
    const bytes = clip?.['bytes'];
    const length = isByteArray(bytes) ? bytes.length : isBinaryValue(bytes) ? byteLengthOf(bytes) : -1;
    expect(length).toBe(CLIP_BYTES);
  });

  it('counts audio only as a number on the call row', () => {
    for (const row of run.rows.calls) {
      expect(typeof row['audio_bytes']).toBe('number');
    }
  });
});

describe('no long digit run is stored (US-32.3)', () => {
  it('has none in any column of any table except phone_e164 and the brief number', () => {
    for (const table of TABLES) {
      if (table === 'greeting_clip') continue;
      for (const row of run.rows[table]) {
        for (const [column, value] of Object.entries(row)) {
          if (SKIPPED_COLUMNS.has(column) || typeof value !== 'string') continue;
          const leaves = column.endsWith('_json') ? leavesOfJson(value) : [{ path: '', text: value }];
          for (const leaf of leaves) {
            if (column === 'brief_json' && leaf.path === BRIEF_NUMBER_PATH) continue;
            expect(DIGIT_RUN.test(leaf.text), `${table}.${column} holds a run of 7 digits or more`).toBe(false);
          }
        }
      }
    }
  });

  it('keeps the confirmed number only in phone_e164 and the brief', () => {
    const confirmed = run.rows.calls.filter((r) => r['phone_e164'] !== null);
    expect(confirmed).toHaveLength(1);
    expect(confirmed[0]?.['phone_e164']).toBe(NUMBER);
    expect(confirmed[0]?.['phone_status']).toBe('confirmed');
    for (const row of run.rows.calls) {
      if (row['phone_e164'] !== null) continue;
      expect(row['phone_status']).not.toBe('confirmed');
    }
  });

  it('binds no string with a long digit run, except the confirmed number next to phone_e164', () => {
    for (const call of run.spy.calls) {
      for (const arg of call.args) {
        if (typeof arg !== 'string') continue;
        if (arg === NUMBER) {
          expect(/phone_e164/i.test(call.sql), 'the confirmed number is bound outside a phone_e164 statement').toBe(true);
          continue;
        }
        if (ID_SHAPE.test(arg)) continue;
        const trimmed = arg.trimStart();
        const asJson = trimmed.startsWith('{') || trimmed.startsWith('[');
        const leaves = asJson ? leavesOfJson(arg) : [{ path: '', text: arg }];
        for (const leaf of leaves) {
          if (leaf.path === BRIEF_NUMBER_PATH) continue;
          // A live call state must carry the number being read back (and the typed or heard one)
          // to the next request, because the Worker keeps no memory between requests. Only a
          // well-formed E.164 value in those state fields is allowed, and only in a statement
          // that writes `state_json`. The at-rest test above proves an ended row has none left.
          if (
            /state_json/i.test(call.sql) &&
            LIVE_STATE_NUMBER_PATHS.has(leaf.path) &&
            /^\+[1-9]\d{6,14}$/.test(leaf.text)
          ) {
            continue;
          }
          expect(DIGIT_RUN.test(leaf.text), 'a bound string holds a run of 7 digits or more').toBe(false);
        }
      }
    }
  });
});

describe('read-out secrets are stored as [number] (US-32.3)', () => {
  function callerLine(detail: readonly TrackDetail[], marker: string): string {
    for (const d of detail) {
      for (const line of d.lines) {
        if (line.role === 'caller' && line.text.includes(marker)) return line.text;
      }
    }
    throw new Error('privacy: the expected caller line is not on any track');
  }

  it('stores a card number read out loud as [number]', () => {
    const text = callerLine(run.details, 'My card number is');
    expect(text).toContain('[number]');
    expect(text).not.toContain('4111');
    expect(text).not.toMatch(/\d{4}/);
  });

  it('stores a spoken digit run as [number]', () => {
    const text = callerLine(run.details, 'The code is');
    expect(text).toContain('[number]');
    expect(text.toLowerCase()).not.toContain('nine zero zero');
  });

  it('stores long numbers in a pasted message as [number]', () => {
    const text = callerLine(run.details, 'Your parcel code is');
    expect(text).toContain('[number]');
    expect(text).not.toContain('48219375');
    expect(text).not.toContain('4111');
  });

  it('keeps the read-out values out of every row and every bound argument', () => {
    const forbidden = ['4111 1111', '4111', '48219375', 'nine zero zero zero'];
    const rowText = allRows()
      .flatMap((row) => Object.entries(row))
      .filter(([column]) => column !== 'bytes')
      .map(([, value]) => textOf(value))
      .filter((t): t is string => t !== null);
    // `4111` alone can sit inside a 13-digit timestamp in a JSON column, so look for the
    // spaced and the spoken forms in rows, and the long forms in bound arguments.
    for (const text of rowText) {
      for (const bad of ['4111 1111', '48219375', 'nine zero zero zero']) {
        expect(text.includes(bad), 'a row holds a read-out value').toBe(false);
      }
    }
    for (const call of run.spy.calls) {
      for (const arg of call.args) {
        const text = textOf(arg);
        if (text === null) continue;
        for (const bad of forbidden.filter((f) => f !== '4111')) {
          expect(text.includes(bad), 'a bound argument holds a read-out value').toBe(false);
        }
      }
    }
  });
});

describe('no raw identifier is stored or logged (US-32.4)', () => {
  it('binds no IP, device id, PIN or token, as text or as bytes', () => {
    for (const call of run.spy.calls) {
      for (const arg of call.args) {
        if (isBinaryValue(arg) && /greeting_clip/i.test(call.sql)) continue;
        const text = textOf(arg);
        if (text === null) continue;
        for (const secret of run.secrets) {
          expect(text.includes(secret.value), `a bound argument holds the ${secret.label}`).toBe(false);
        }
      }
    }
  });

  it('holds no IP, device id, PIN or token in any row', () => {
    for (const table of TABLES) {
      if (table === 'greeting_clip') continue;
      for (const row of run.rows[table]) {
        for (const [column, value] of Object.entries(row)) {
          const text = textOf(value);
          if (text === null) continue;
          for (const secret of run.secrets) {
            expect(text.includes(secret.value), `${table}.${column} holds the ${secret.label}`).toBe(false);
          }
        }
      }
    }
  });

  it('keeps hashes where it needs identifiers', () => {
    // Rate limiting and the device and token columns work on digests only.
    expect(run.rows.rate_limit.length).toBeGreaterThan(0);
    for (const row of run.rows.rate_limit) {
      const key = row['key_hash'];
      const length = isByteArray(key) ? key.length : isBinaryValue(key) ? byteLengthOf(key) : -1;
      expect(length, 'rate_limit.key_hash is not a digest').toBe(32);
    }
    for (const row of run.rows.calls) {
      const device = row['device_hash'];
      if (device === null || device === undefined) continue;
      const length = isByteArray(device) ? device.length : isBinaryValue(device) ? byteLengthOf(device) : -1;
      expect(length, 'calls.device_hash is not a digest').toBe(32);
    }
  });

  it('puts no IP, device id, PIN, token, transcript or number in a log line', () => {
    expect(run.logs.length).toBeGreaterThan(0);
    const haystack = run.logs.join('\n');
    for (const secret of run.secrets) {
      expect(haystack.includes(secret.value), `a log line holds the ${secret.label}`).toBe(false);
    }
    for (const bad of [NUMBER, '4111', '48219375', 'My card number', 'Hello, this is']) {
      expect(haystack.includes(bad), 'a log line holds caller content').toBe(false);
    }
    for (const line of run.logs) {
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(typeof record['event']).toBe('string');
      for (const [key, value] of Object.entries(record)) {
        if (key !== 'event') expect(Number.isInteger(value), `log field "${key}" is not an integer`).toBe(true);
      }
    }
  });
});
