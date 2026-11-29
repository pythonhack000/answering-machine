// @project worker
// W141 (US-05.2, US-05.3, worker-api design 11.4). Red until W147 adds `src/worker/index.ts`.
//
// Property: with a fake console (the `logSink` of `makeApp`, which receives every line the
// Worker's logger writes), no log line holds a piece of 4 characters or more of the request
// body, the request headers, the IP address, a token, a transcript or a model answer.
//
// How the property avoids false alarms. A log line is `{"event":"name","count":1}`, so a random
// string could share 4 characters with it by chance ("unha" in "unhandled"). Every generated
// secret therefore uses an alphabet that cannot occur in a log line (`Q X Z J K W V` and a few
// Cyrillic capitals). A hit is then always a real leak. The punctuation around a secret (for
// example the broken JSON of a bad model answer) is not counted, only the secret itself.
//
// Two further checks sit beside the substring check:
//   - Structure: every line is one JSON object whose `event` matches `^[a-z_]+$` and whose
//     other values are all integers. This catches a leak of content the generators did not
//     think of, because a string field cannot be present at all.
//   - Not vacuous: the property must have seen log lines, and a forced failing Whisper call
//     must produce `whisper_failed`, so an empty log cannot pass.
//
// The secrets also include values the Worker made itself: the call token, the deck link and
// the session cookie. Messages in the checks name the kind of secret and never its value, so
// a failing run does not print caller data. All data is invented.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Result } from '../../src/core/index';
import type { AiAdapter, AiError, ChatMessage, Transcription } from '../../src/worker/ai';
import { RUNS } from '../core/helpers/fc-runs';
import { TEST_SECRETS, makeApp } from './helpers/app';
import type { App } from './helpers/app';
import { CallerClient } from './helpers/client';
import { detectPromptKind } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';
import type { FakeClock } from './helpers/fake-clock';
import { OwnerClient } from './helpers/owner';

const ORIGIN = 'https://answering-machine.example';
const NOON = Date.UTC(2026, 10, 15, 12, 0, 0);
const PIECE = 4;

// ---------------------------------------------------------------------------
// The fake console
// ---------------------------------------------------------------------------

const lines: string[] = [];
const eventsSeen = new Set<string>();

const EVENT_NAME = /^[a-z_]+$/;

// Every line must be one JSON object: a lower-case event name and integer counts, nothing else.
function expectStructure(batch: readonly string[]): void {
  for (const line of batch) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error('a log line is not JSON');
    }
    expect(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed), 'a log line is not an object').toBe(true);
    const record = parsed as Record<string, unknown>;
    const event = record['event'];
    expect(typeof event === 'string' && EVENT_NAME.test(event), 'a log line has a bad event name').toBe(true);
    eventsSeen.add(String(event));
    for (const [key, value] of Object.entries(record)) {
      if (key === 'event') continue;
      expect(Number.isInteger(value), `log field "${key}" is not an integer`).toBe(true);
    }
  }
}

interface Secret {
  readonly label: string;
  readonly value: string;
}

// True when any run of `PIECE` characters of `secret` appears in `haystack`.
function sharesPiece(haystack: string, secret: string, piece: number): boolean {
  if (secret.length < piece) return false;
  for (let i = 0; i + piece <= secret.length; i += 1) {
    if (haystack.includes(secret.slice(i, i + piece))) return true;
  }
  return false;
}

// `piece` is 4 for the generated secrets, whose alphabet cannot occur in a log line. The fixed
// setup token is ordinary English ("invented-setup-token"), so a 4-character piece such as
// "vent" matches the `"event"` key of every line by chance. That token is checked with a
// longer piece so only a real leak can match.
function expectNoLeak(batch: readonly string[], secrets: readonly Secret[], piece: number = PIECE): void {
  const haystack = batch.join('\n');
  for (const secret of secrets) {
    expect(sharesPiece(haystack, secret.value, piece), `a log line holds a piece of the ${secret.label}`).toBe(false);
  }
}

// ---------------------------------------------------------------------------
// A model that answers what the current case says
// ---------------------------------------------------------------------------

type WhisperMode = 'ok' | 'unavailable' | 'quota';
type ChatMode = 'valid' | 'scam' | 'junk' | 'unavailable' | 'quota';
type ClassKind = 'REAL' | 'SALES' | 'SCAM' | 'junk';

interface Mode {
  whisper: WhisperMode;
  chat: ChatMode;
  transcript: string;
  modelWord: string;
  classWord: string;
  classKind: ClassKind;
}

const mode: Mode = {
  whisper: 'ok',
  chat: 'valid',
  transcript: 'QXQX',
  modelWord: 'QXQX',
  classWord: 'QXQX',
  classKind: 'REAL',
};

function screeningAnswer(): string {
  switch (mode.chat) {
    case 'junk':
      return `{"text": "${mode.modelWord}`;
    default:
      return JSON.stringify({
        text: `${mode.modelWord}?`,
        done: false,
        have_name: false,
        have_reason: false,
        intent: 'ask',
        claims_real: false,
        assessment: mode.chat === 'scam' ? { kind: 'SCAM', confidence: 0.95 } : null,
      });
  }
}

function hauntAnswer(): string {
  if (mode.chat === 'junk') return `{"text": "${mode.modelWord}`;
  return JSON.stringify({ text: `${mode.modelWord} again`, move: 'mishear', claims_real: false, distress: false });
}

function classifierAnswer(): string {
  if (mode.chat === 'junk' || mode.classKind === 'junk') return `not json ${mode.classWord}`;
  return JSON.stringify({
    kind: mode.classKind,
    confidence: 0.9,
    reason: mode.classWord,
    summary: mode.classWord,
    caller_name: mode.classWord,
    callback_number: null,
    number_refused: false,
    ticks: [],
    claims_real: false,
    caller_lang: 'en',
  });
}

function createCaseAi(): AiAdapter {
  return {
    transcribe(): Promise<Result<Transcription, AiError>> {
      if (mode.whisper !== 'ok') return Promise.resolve({ ok: false, error: mode.whisper });
      return Promise.resolve({ ok: true, value: { text: mode.transcript, lang: 'en', durationMs: null } });
    },
    chat(messages: readonly ChatMessage[]): Promise<Result<string, AiError>> {
      if (mode.chat === 'unavailable' || mode.chat === 'quota') {
        return Promise.resolve({ ok: false, error: mode.chat });
      }
      const kind = detectPromptKind(messages);
      const text =
        kind === 'classifier' || kind === 'check'
          ? classifierAnswer()
          : kind === 'haunt'
            ? hauntAnswer()
            : screeningAnswer();
      return Promise.resolve({ ok: true, value: text });
    },
  };
}

// ---------------------------------------------------------------------------
// World: one app with a fake console, one owner with a session
// ---------------------------------------------------------------------------

interface World {
  readonly app: App;
  readonly clock: FakeClock;
  readonly owner: OwnerClient;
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
  const clock = createFakeClock(NOON);
  const app = makeApp({
    clock,
    ai: createCaseAi(),
    logSink: (line) => {
      lines.push(line);
    },
  });
  await clearTables(app);
  const owner = new OwnerClient({ app });
  expect((await owner.setup()).status).toBe(201);
  expect((await owner.login()).status).toBe(200);
  return { app, clock, owner };
}

// Per-case reset. Counters and the Neuron total would otherwise turn the run into 429 and 503.
// The case clock moves on, so a session can expire between cases and is restored by a login.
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
  lines.length = 0;
  eventsSeen.clear();
});

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const ASCII_ALPHABET = Array.from('QXZJKWV');
const WIDE_ALPHABET = Array.from('QXZJKWVЩЪЭ');

// Header values must be Latin-1, so header secrets use the ASCII alphabet only.
const asciiWord = fc
  .array(fc.constantFrom(...ASCII_ALPHABET), { minLength: PIECE, maxLength: 24 })
  .map((a) => a.join(''));
const wideWord = fc
  .array(fc.constantFrom(...WIDE_ALPHABET), { minLength: PIECE, maxLength: 24 })
  .map((a) => a.join(''));
// The call page's device id: 16 to 64 characters of [A-Za-z0-9_-].
const deviceWord = fc
  .array(fc.constantFrom(...ASCII_ALPHABET), { minLength: 16, maxLength: 40 })
  .map((a) => a.join(''));
// An IP: a documentation-style address or a made-up string. Neither is stored or logged.
const ipValue = fc.oneof(
  fc.ipV4(),
  asciiWord,
);

interface Scenario {
  readonly ip: string;
  readonly device: string;
  readonly page: string;
  readonly lang: 'en' | 'ru' | 'tg';
  readonly transcripts: readonly string[];
  readonly whisper: WhisperMode;
  readonly chat: ChatMode;
  readonly modelWord: string;
  readonly classWord: string;
  readonly classKind: ClassKind;
  readonly typeNumber: boolean;
  readonly ownerTap: boolean;
  readonly end: 'hangup' | 'abandon' | 'none';
  readonly cookie: string;
  readonly callTokenHeader: string;
  readonly authorization: string;
  readonly userAgent: string;
  readonly referer: string;
  readonly junkBody: string;
  readonly ownerLink: string;
  readonly ownerPin: string;
  readonly checkText: string;
}

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  ip: ipValue,
  device: deviceWord,
  page: asciiWord,
  lang: fc.constantFrom('en', 'ru', 'tg') as fc.Arbitrary<Scenario['lang']>,
  transcripts: fc.array(wideWord, { minLength: 1, maxLength: 3 }),
  whisper: fc.constantFrom('ok', 'ok', 'ok', 'unavailable', 'quota') as fc.Arbitrary<WhisperMode>,
  chat: fc.constantFrom('valid', 'valid', 'scam', 'junk', 'unavailable', 'quota') as fc.Arbitrary<ChatMode>,
  modelWord: wideWord,
  classWord: wideWord,
  classKind: fc.constantFrom('REAL', 'SALES', 'SCAM', 'junk') as fc.Arbitrary<ClassKind>,
  typeNumber: fc.boolean(),
  ownerTap: fc.boolean(),
  end: fc.constantFrom('hangup', 'abandon', 'none') as fc.Arbitrary<Scenario['end']>,
  cookie: asciiWord,
  callTokenHeader: asciiWord,
  authorization: asciiWord,
  userAgent: asciiWord,
  referer: asciiWord,
  junkBody: wideWord,
  ownerLink: asciiWord,
  ownerPin: asciiWord,
  checkText: wideWord,
});

// ---------------------------------------------------------------------------
// One case: a call, an owner visit and some junk requests, then the log check
// ---------------------------------------------------------------------------

async function sendJunk(w: World, s: Scenario): Promise<void> {
  const headers = {
    'Content-Type': 'application/json',
    'CF-Connecting-IP': s.ip,
    Cookie: `__Host-session=${s.cookie}`,
    'X-Call-Token': s.callTokenHeader,
    Authorization: `Bearer ${s.authorization}`,
    'User-Agent': s.userAgent,
    Referer: `https://example.invalid/${s.referer}`,
    'X-Setup-Token': s.authorization,
  };
  // Broken JSON, a foreign origin, a wrong token on an owner route, a wrong setup token.
  const requests: Request[] = [
    new Request(`${ORIGIN}/api/call/start`, { method: 'POST', headers, body: `{"lang":"en","deviceId":"${s.junkBody}` }),
    new Request(`${ORIGIN}/api/call/start`, { method: 'POST', headers: { ...headers, Origin: `https://${s.referer}.example` }, body: '{}' }),
    new Request(`${ORIGIN}/api/call/event`, { method: 'POST', headers, body: JSON.stringify({ token: s.callTokenHeader, seq: 1, event: { tag: 'hangup' } }) }),
    new Request(`${ORIGIN}/api/owner/tracks`, { headers }),
    new Request(`${ORIGIN}/api/owner/setup`, { method: 'POST', headers, body: JSON.stringify({ pin: s.ownerPin }) }),
    new Request(`${ORIGIN}/api/${s.referer}/${s.junkBody}`, { headers }),
  ];
  for (const request of requests) {
    const response = await w.app.fetch(request);
    await response.text();
  }
}

async function runCase(w: World, s: Scenario): Promise<void> {
  await resetCase(w);
  const first = lines.length;
  const secrets: Secret[] = [];
  const note = (label: string, value: string | null | undefined): void => {
    if (typeof value === 'string' && value.length >= PIECE) secrets.push({ label, value });
  };

  mode.whisper = s.whisper;
  mode.chat = s.chat;
  mode.modelWord = s.modelWord;
  mode.classWord = s.classWord;
  mode.classKind = s.classKind;

  note('IP address', s.ip);
  note('device id', s.device);
  note('page value', s.page);
  note('model answer', s.modelWord);
  note('classifier answer', s.classWord);
  note('cookie header', s.cookie);
  note('call token header', s.callTokenHeader);
  note('authorization header', s.authorization);
  note('user agent header', s.userAgent);
  note('referer header', s.referer);
  note('request body', s.junkBody);
  note('login link', s.ownerLink);
  note('login PIN', s.ownerPin);
  note('checked message', s.checkText);

  // The call.
  const client = new CallerClient({ app: w.app, ip: s.ip });
  const started = await client.start({ lang: s.lang, page: s.page, deviceId: s.device });
  note('call token', client.token);
  if (started.status === 200) {
    for (const [i, transcript] of s.transcripts.entries()) {
      mode.transcript = transcript;
      note('transcript', transcript);
      await client.turn(transcript, { skipScript: true, audioMs: 3_000 });
      if (i === 0 && s.ownerTap) {
        const live = await w.owner.live();
        const id = live.body?.calls[0]?.id;
        if (id !== undefined) await w.owner.haunt(id, 'start');
      }
    }
    if (s.typeNumber) {
      await client.typeDigits('+992 90 000 0000');
      await client.confirm(true);
    }
    if (s.end === 'hangup') {
      await client.hangup();
    } else if (s.end === 'abandon') {
      // The sweep ends calls idle for 120 s.
      w.clock.advance(200_000);
      await w.app.scheduled('*/5 * * * *');
    }
  }
  await w.app.waitIdle();

  // The owner: a failed login with made-up values, a check, a list and a detail.
  await w.owner.login({ link: s.ownerLink, pin: s.ownerPin });
  await resetCase(w);
  await w.owner.check(s.checkText);
  await w.app.waitIdle();
  const listed = await w.owner.list();
  const firstTrack = listed.body?.tracks[0];
  if (firstTrack !== undefined) await w.owner.detail(firstTrack.id);
  note('session cookie', w.owner.cookie?.split('=')[1]);
  note('deck link', w.owner.link);

  await sendJunk(w, s);
  await w.app.waitIdle();

  const batch = lines.slice(first);
  expectStructure(batch);
  expectNoLeak(batch, secrets);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('log lines never hold request content (US-05.3)', () => {
  it(
    'for arbitrary bodies, headers, IPs, tokens, transcripts and model answers, no log line shares 4 characters with them',
    async () => {
      await fc.assert(
        fc.asyncProperty(scenarioArb, async (scenario) => {
          await runCase(world, scenario);
        }),
        { numRuns: RUNS },
      );
    },
    900_000,
  );

  it('logs only event names and integer counts, and does log (the check is not vacuous)', async () => {
    expect(lines.length, 'the property produced no log line at all').toBeGreaterThan(0);
    expectStructure(lines);
  });

  it('logs `whisper_failed` for a failing Whisper call and nothing from the request', async () => {
    const scenario: Scenario = {
      ip: '203.0.113.70',
      device: 'QXZJKWVQXZJKWVQXZJKWV',
      page: 'QXZJKW',
      lang: 'en',
      transcripts: ['QXZJ KWVQ', 'ЩЪЭQ XZJK'],
      whisper: 'unavailable',
      chat: 'valid',
      modelWord: 'KWVQXZ',
      classWord: 'ЩЪЭЩЪЭ',
      classKind: 'REAL',
      typeNumber: false,
      ownerTap: false,
      end: 'hangup',
      cookie: 'ZJKWVQ',
      callTokenHeader: 'WVQXZJ',
      authorization: 'JKWVQX',
      userAgent: 'XZJKWV',
      referer: 'VQXZJK',
      junkBody: 'ЭЩЪЭЩ',
      ownerLink: 'QZXJWK',
      ownerPin: 'KJZXQW',
      checkText: 'ЪЭЩЪЭЩ',
    };
    const before = lines.length;
    await runCase(world, scenario);
    const batch = lines.slice(before);
    expect(
      batch.some((l) => (JSON.parse(l) as { event?: unknown }).event === 'whisper_failed'),
      'no `whisper_failed` line was logged',
    ).toBe(true);
  });

  it('logs the event name `unhandled` and no error text when the database throws', async () => {
    const marker = 'QXZJKWVQXZJKWV';
    const failing = new Proxy(
      {},
      {
        get: () => (): never => {
          throw new Error(`database unavailable ${marker}`);
        },
      },
    ) as unknown as D1Database;
    const sink: string[] = [];
    const broken = makeApp({
      clock: createFakeClock(NOON),
      ai: createCaseAi(),
      db: failing,
      logSink: (line) => {
        sink.push(line);
      },
    });
    const paths: ReadonlyArray<readonly [string, string]> = [
      ['POST', '/api/call/start'],
      ['GET', '/api/owner/tracks'],
      ['POST', '/api/owner/login'],
      ['GET', '/api/call/greeting-clip'],
    ];
    for (const [method, path] of paths) {
      const init: RequestInit = { method, headers: { 'CF-Connecting-IP': '203.0.113.71', Cookie: `__Host-session=${marker}` } };
      if (method === 'POST') {
        init.headers = { 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.71' };
        init.body = JSON.stringify({ lang: 'en', link: marker, pin: marker });
      }
      const response = await broken.fetch(new Request(`${ORIGIN}${path}`, init));
      await response.text();
    }
    await broken.waitIdle();

    expectStructure(sink);
    expectNoLeak(sink, [
      { label: 'database error text', value: marker },
      { label: 'database error message', value: 'database unavailable' },
    ]);
  });

  it('logs only counts on the scheduled sweep and retention runs', async () => {
    await resetCase(world);
    const before = lines.length;
    world.clock.advance(31 * 86_400_000);
    await world.app.scheduled('*/5 * * * *');
    await world.app.scheduled('0 3 * * *');
    await world.app.waitIdle();
    const batch = lines.slice(before);
    expectStructure(batch);
    // The setup token is the one secret the Worker holds for the whole run.
    expectNoLeak(batch, [{ label: 'setup token', value: TEST_SECRETS.setupToken }], 8);
  });
});
