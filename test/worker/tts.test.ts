// @project worker
// Neural voice for English machine lines: `validateTtsBody` (src/worker/tts.ts) and the call
// route `POST /api/call/tts` (src/worker/routes/tts.ts).
//
// The handler is called with a `ParsedRequest` and fake `Deps`, as in greeting-clip.test.ts.
// The raw AI binding is `ttsAi` on the deps, and here it is a counting mock. The real model is
// never called. The route caches in `caches.default`, which survives between tests, so every
// test uses a line of its own and the cache test is the only one that repeats a line.
//
// All data is invented. The salts are not real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApiError, StartResponse } from '../../src/shared/api';
import { insertDefaults } from '../../src/worker/db/settings';
import type { Deps, Secrets } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { sha256 } from '../../src/worker/crypto';
import { renderSay } from '../../src/shared/i18n';
import { handleCallStart } from '../../src/worker/routes/call-start';
import { handleCallTts, type TtsRouteDeps } from '../../src/worker/routes/tts';
import type { ParsedRequest } from '../../src/worker/router';
import { TTS_MAX_CHARS, validateTtsBody, type TtsBinding } from '../../src/worker/tts';
import { createFakeAi } from './helpers/fake-ai';
import { createFakeClock } from './helpers/fake-clock';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('tts.test: the worker project must bind DB (W04).');
}

const db = getDb();

const ORIGIN = 'https://answering-machine.example';
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);

// Invented salts, not real secrets.
const SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};

// Invented audio. Not a real MP3, the route never decodes it.
const AUDIO = new Uint8Array(64).map((_, i) => (i * 5 + 7) % 256);

interface MockAi {
  readonly binding: TtsBinding;
  readonly calls: Array<{ model: string; input: unknown }>;
}

function mockAi(behaviour: 'audio' | 'throw' = 'audio'): MockAi {
  const calls: Array<{ model: string; input: unknown }> = [];
  const binding: TtsBinding = {
    run: (model, input) => {
      calls.push({ model, input });
      if (behaviour === 'throw') return Promise.reject(new Error('invented model failure'));
      return Promise.resolve(AUDIO.slice());
    },
  };
  return { binding, calls };
}

interface Harness {
  readonly deps: TtsRouteDeps;
  readonly pending: Promise<unknown>[];
}

let nextId = 0;
function makeRandom(): (n: number) => Uint8Array {
  let calls = 0;
  return (n) => {
    calls += 1;
    return new Uint8Array(n).map((_, i) => (calls * 37 + i * 11 + 1) % 256);
  };
}

interface ElevenOptions {
  readonly elevenKey?: string;
  readonly elevenFetch?: typeof fetch;
}

interface ElevenCall {
  readonly url: string;
  readonly headers: Headers;
  readonly body: string;
}

interface FakeEleven {
  readonly fetch: typeof fetch;
  readonly calls: ElevenCall[];
}

// Fake ElevenLabs. Answers with the given status; 200 carries invented audio.
function fakeEleven(status = 200): FakeEleven {
  const calls: ElevenCall[] = [];
  const fakeFetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    calls.push({
      url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    if (status !== 200) return Promise.resolve(new Response('{}', { status }));
    return Promise.resolve(
      new Response(AUDIO.slice(), { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    );
  };
  return { fetch: fakeFetch as typeof fetch, calls };
}

const ELEVEN_TEST_KEY = 'invented-eleven-key';
const SARAH_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL';

// A Russian line no other test uses (the cache is shared). No digits.
function uniqueRussian(): string {
  const letters = 'абвгдежзиклмнопрстуфхцчшщэюя';
  let tail = '';
  for (let i = 0; i < 12; i += 1) {
    tail += letters[Math.floor(Math.random() * letters.length)] ?? 'а';
  }
  return `Здравствуйте, ${tail}.`;
}

function harness(ai: TtsBinding | undefined, eleven: ElevenOptions = {}): Harness {
  const clock = createFakeClock(T0);
  const pending: Promise<unknown>[] = [];
  const base: Deps = {
    db,
    ai: createFakeAi(),
    assets: {
      fetch: () => {
        throw new Error('tts.test: the tts route must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: clock.now,
    random: makeRandom(),
    secrets: SECRETS,
    log: makeLog(() => undefined),
    // Recorded so a test can wait for the cache write before the next request.
    waitUntil: (p) => {
      pending.push(p);
    },
    origin: ORIGIN,
  };
  // Spread, because exactOptionalPropertyTypes forbids `undefined` values.
  const deps: TtsRouteDeps = {
    ...base,
    ...(ai !== undefined ? { ttsAi: ai } : {}),
    ...(eleven.elevenKey !== undefined ? { elevenKey: eleven.elevenKey } : {}),
    ...(eleven.elevenFetch !== undefined ? { elevenFetch: eleven.elevenFetch } : {}),
  };
  return { deps, pending };
}

async function startCall(h: Harness): Promise<string> {
  const url = new URL(`${ORIGIN}/api/call/start`);
  const req: ParsedRequest = {
    request: new Request(url, { method: 'POST' }),
    url,
    params: {},
    body: { lang: 'en' },
  };
  const res = await handleCallStart(req, h.deps);
  expect(res.status).toBe(200);
  const body = await res.json<StartResponse>();
  return body.callToken;
}

// The route voices only lines the machine said in this call. Tests that need a particular text
// store it as a machine line of the call, the way the dialogue column holds the real ones.
async function seedLine(token: string, text: string, lang: 'en' | 'ru' | 'tg' = 'en'): Promise<void> {
  const hash = await sha256(token);
  const row = await db
    .prepare('SELECT dialogue_json FROM calls WHERE token_hash = ?')
    .bind(hash.slice().buffer)
    .first<{ dialogue_json: string }>();
  if (row === null) throw new Error('tts.test: no call row for the token');
  const lines: unknown = JSON.parse(row.dialogue_json);
  if (!Array.isArray(lines)) throw new Error('tts.test: dialogue_json is not an array');
  lines.push({ r: 'm', say: { kind: 'generated', lang, text }, at: T0, p: 'screen' });
  await db
    .prepare('UPDATE calls SET dialogue_json = ? WHERE token_hash = ?')
    .bind(JSON.stringify(lines), hash.slice().buffer)
    .run();
}

async function startWithLine(h: Harness, text: string, lang: 'en' | 'ru' | 'tg' = 'en'): Promise<string> {
  const token = await startCall(h);
  await seedLine(token, text, lang);
  return token;
}

function ttsRequest(body: unknown, headers: Record<string, string> = {}): ParsedRequest {
  const url = new URL(`${ORIGIN}/api/call/tts`);
  return {
    request: new Request(url, { method: 'POST', headers }),
    url,
    params: {},
    body,
  };
}

async function bytesOf(res: Response): Promise<number[]> {
  return Array.from(new Uint8Array(await res.arrayBuffer()));
}

async function settle(h: Harness): Promise<void> {
  await Promise.all(h.pending.splice(0));
}

beforeEach(async () => {
  nextId = 0;
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, T0 - 10_000);
});

// A line no other test uses, so the shared cache cannot answer it.
function uniqueLine(label: string): string {
  nextId += 1;
  return `Test line ${label} ${'abcdefghij'[nextId % 10] ?? 'a'} ${Math.random().toString(36).slice(2, 10)}`.replace(/\d/g, 'x');
}

describe('validateTtsBody', () => {
  it('accepts short text and returns it with the language', () => {
    expect(validateTtsBody({ text: 'Hello.', lang: 'en' })).toEqual({ text: 'Hello.', lang: 'en' });
  });

  it('trims surrounding spaces', () => {
    expect(validateTtsBody({ text: '  Hello.  ', lang: 'en' })).toEqual({ text: 'Hello.', lang: 'en' });
  });

  it('accepts text of exactly the maximum length', () => {
    const text = 'a'.repeat(TTS_MAX_CHARS);
    expect(validateTtsBody({ text, lang: 'en' })).not.toBeNull();
  });

  it('rejects empty text and text that is only spaces', () => {
    expect(validateTtsBody({ text: '', lang: 'en' })).toBeNull();
    expect(validateTtsBody({ text: '   ', lang: 'en' })).toBeNull();
  });

  it('rejects text one character over the maximum', () => {
    expect(validateTtsBody({ text: 'a'.repeat(TTS_MAX_CHARS + 1), lang: 'en' })).toBeNull();
  });

  it('rejects control characters inside the text', () => {
    expect(validateTtsBody({ text: 'Hello\u0000there', lang: 'en' })).toBeNull();
    expect(validateTtsBody({ text: 'Hello\nthere', lang: 'en' })).toBeNull();
    expect(validateTtsBody({ text: 'Hello\u007fthere', lang: 'en' })).toBeNull();
    expect(validateTtsBody({ text: 'Hello\u0085there', lang: 'en' })).toBeNull();
  });

  it('rejects a bad shape or an unknown language', () => {
    expect(validateTtsBody(null)).toBeNull();
    expect(validateTtsBody([])).toBeNull();
    expect(validateTtsBody({ text: 'Hello.' })).toBeNull();
    expect(validateTtsBody({ text: 5, lang: 'en' })).toBeNull();
    expect(validateTtsBody({ text: 'Hello.', lang: 'de' })).toBeNull();
  });
});

describe('POST /api/call/tts', () => {
  it('refuses a request without a call token', async () => {
    const ai = mockAi();
    const h = harness(ai.binding);
    const res = await handleCallTts(ttsRequest({ text: uniqueLine('no-token'), lang: 'en' }), h.deps);
    expect(res.status).toBe(400);
    const body = await res.json<ApiError>();
    expect(body.error.code).toBe('bad_request');
    expect(ai.calls).toHaveLength(0);
  });

  it('refuses a token that belongs to no live call', async () => {
    const ai = mockAi();
    const h = harness(ai.binding);
    const res = await handleCallTts(
      ttsRequest({ text: uniqueLine('bad-token'), lang: 'en', token: 'invented-token-0000000000' }),
      h.deps,
    );
    expect(res.status).toBe(401);
    expect(ai.calls).toHaveLength(0);
  });

  it('returns audio/mpeg from the mocked AI for English text with a live call token', async () => {
    const ai = mockAi();
    const h = harness(ai.binding);
    const text = uniqueLine('english');
    const token = await startWithLine(h, text);

    const res = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(await bytesOf(res)).toEqual(Array.from(AUDIO));
    expect(ai.calls).toHaveLength(1);
    expect(JSON.stringify(ai.calls[0]?.input)).toContain(text);
  });

  it('accepts the token in the X-Call-Token header', async () => {
    const ai = mockAi();
    const h = harness(ai.binding);
    const text = uniqueLine('header');
    const token = await startWithLine(h, text);

    const res = await handleCallTts(
      ttsRequest({ text, lang: 'en' }, { 'X-Call-Token': token }),
      h.deps,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
  });

  it('does not call the AI again for the second identical request (cache)', async () => {
    const ai = mockAi();
    const h = harness(ai.binding);
    const text = uniqueLine('cache');
    const token = await startWithLine(h, text);

    const first = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    // The cache write runs after the reply, so wait for it before asking again.
    await settle(h);
    expect(ai.calls).toHaveLength(1);

    const second = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
    expect(second.status).toBe(200);
    expect(second.headers.get('Content-Type')).toBe('audio/mpeg');
    expect(await bytesOf(second)).toEqual(Array.from(AUDIO));
    expect(ai.calls).toHaveLength(1);
  });

  it('returns 204 for Russian text and calls nothing', async () => {
    const ai = mockAi();
    const h = harness(ai.binding);
    const token = await startWithLine(h, 'Здравствуйте.', 'ru');

    const res = await handleCallTts(ttsRequest({ text: 'Здравствуйте.', lang: 'ru', token }), h.deps);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(ai.calls).toHaveLength(0);
  });

  it('returns 204 for a Russian line when no ElevenLabs key is set', async () => {
    const ai = mockAi();
    const eleven = fakeEleven();
    const h = harness(ai.binding, { elevenFetch: eleven.fetch });
    const text = uniqueRussian();
    const token = await startWithLine(h, text, 'ru');

    const res = await handleCallTts(ttsRequest({ text, lang: 'ru', token }), h.deps);
    expect(res.status).toBe(204);
    expect(eleven.calls).toHaveLength(0);
    expect(ai.calls).toHaveLength(0);
  });

  describe('Russian through ElevenLabs', () => {
    it('returns audio/mpeg, sends the key header and the Sarah voice id', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const text = uniqueRussian();
      const token = await startWithLine(h, text, 'ru');

      const res = await handleCallTts(ttsRequest({ text, lang: 'ru', token }), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
      expect(await bytesOf(res)).toEqual(Array.from(AUDIO));
      expect(eleven.calls).toHaveLength(1);
      const call = eleven.calls[0];
      expect(call?.headers.get('xi-api-key')).toBe(ELEVEN_TEST_KEY);
      expect(call?.url).toContain(`/v1/text-to-speech/${SARAH_VOICE_ID}`);
      expect(call?.body).toContain(text);
      expect(ai.calls).toHaveLength(0);
    });

    it('never calls ElevenLabs for a line with a digit and answers 204', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const text = `${uniqueRussian()} Я услышал: 5 5 5.`;
      const token = await startWithLine(h, text, 'ru');

      const res = await handleCallTts(
        ttsRequest({ text, lang: 'ru', token }),
        h.deps,
      );
      expect(res.status).toBe(204);
      expect(eleven.calls).toHaveLength(0);
    });

    it.each([401, 429])('answers 204 when ElevenLabs answers %i', async (status) => {
      const ai = mockAi();
      const eleven = fakeEleven(status);
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const text = uniqueRussian();
      const token = await startWithLine(h, text, 'ru');

      const res = await handleCallTts(ttsRequest({ text, lang: 'ru', token }), h.deps);
      expect(res.status).toBe(204);
      expect(eleven.calls).toHaveLength(1);
    });

    it('serves a second identical line from the cache', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const text = uniqueRussian();
      const token = await startWithLine(h, text, 'ru');

      const first = await handleCallTts(ttsRequest({ text, lang: 'ru', token }), h.deps);
      expect(first.status).toBe(200);
      await first.arrayBuffer();
      await settle(h);
      expect(eleven.calls).toHaveLength(1);

      const second = await handleCallTts(ttsRequest({ text, lang: 'ru', token }), h.deps);
      expect(second.status).toBe(200);
      expect(second.headers.get('Content-Type')).toBe('audio/mpeg');
      expect(await bytesOf(second)).toEqual(Array.from(AUDIO));
      expect(eleven.calls).toHaveLength(1);
    });
  });

  describe('English through ElevenLabs first', () => {
    it('uses ElevenLabs when a key is set and never calls the AI binding', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const text = uniqueLine('english-eleven');
      const token = await startWithLine(h, text);

      const res = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
      expect(await bytesOf(res)).toEqual(Array.from(AUDIO));
      expect(eleven.calls).toHaveLength(1);
      expect(eleven.calls[0]?.headers.get('xi-api-key')).toBe(ELEVEN_TEST_KEY);
      expect(eleven.calls[0]?.body).toContain(text);
      expect(ai.calls).toHaveLength(0);
    });

    it('falls back to the AI binding when ElevenLabs answers 429', async () => {
      const ai = mockAi();
      const eleven = fakeEleven(429);
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const text = uniqueLine('english-429');
      const token = await startWithLine(h, text);

      const res = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
      expect(await bytesOf(res)).toEqual(Array.from(AUDIO));
      expect(eleven.calls).toHaveLength(1);
      expect(ai.calls).toHaveLength(1);
      expect(JSON.stringify(ai.calls[0]?.input)).toContain(text);
    });

    it('skips ElevenLabs for a line with a digit and uses the AI binding', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      // The digit is in the text on purpose. Letters keep the line unique in the shared cache.
      const text = `${uniqueLine('english-digit')} I heard: 5 5 5.`;
      const token = await startWithLine(h, text);

      const res = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
      expect(eleven.calls).toHaveLength(0);
      expect(ai.calls).toHaveLength(1);
    });

    it('uses the AI binding when no ElevenLabs key is set', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenFetch: eleven.fetch });
      const text = uniqueLine('english-nokey');
      const token = await startWithLine(h, text);

      const res = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
      expect(res.status).toBe(200);
      expect(eleven.calls).toHaveLength(0);
      expect(ai.calls).toHaveLength(1);
    });
  });

  it('returns 503 ai_unavailable when the AI throws', async () => {
    const ai = mockAi('throw');
    const h = harness(ai.binding);
    const text = uniqueLine('error');
    const token = await startWithLine(h, text);

    const res = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
    expect(res.status).toBe(503);
    const body = await res.json<ApiError>();
    expect(body.error.code).toBe('ai_unavailable');
    expect(ai.calls).toHaveLength(1);
  });

  describe('only the call\'s own machine lines are voiced', () => {
    it('voices the greeting the start response told the page to speak', async () => {
      const ai = mockAi();
      const h = harness(ai.binding);
      const url = new URL(`${ORIGIN}/api/call/start`);
      const startRes = await handleCallStart(
        { request: new Request(url, { method: 'POST' }), url, params: {}, body: { lang: 'en' } },
        h.deps,
      );
      const start = await startRes.json<StartResponse>();
      const speak = start.actions.find((a) => a.tag === 'speak');
      if (speak === undefined || speak.tag !== 'speak') throw new Error('tts.test: no speak action');
      const text = renderSay(speak.say, 'en', start.page);
      expect(text).not.toBe('');

      const res = await handleCallTts(ttsRequest({ text, lang: 'en', token: start.callToken }), h.deps);
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
      expect(ai.calls).toHaveLength(1);
    });

    it('voices a stored machine line even with extra spaces around it', async () => {
      const ai = mockAi();
      const h = harness(ai.binding);
      const text = uniqueLine('spaces');
      const token = await startWithLine(h, text);

      const res = await handleCallTts(ttsRequest({ text: `  ${text}  `, lang: 'en', token }), h.deps);
      expect(res.status).toBe(200);
      expect(ai.calls).toHaveLength(1);
    });

    it('answers 403 for English text that is not a line of the call, and calls no AI', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const token = await startCall(h);

      const res = await handleCallTts(
        ttsRequest({ text: uniqueLine('foreign-en'), lang: 'en', token }),
        h.deps,
      );
      expect(res.status).toBe(403);
      const body = await res.json<ApiError>();
      expect(body.error.code).toBe('forbidden');
      expect(ai.calls).toHaveLength(0);
      expect(eleven.calls).toHaveLength(0);
    });

    it('answers 403 for Russian text that is not a line of the call, and calls no ElevenLabs', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const token = await startCall(h);

      const res = await handleCallTts(ttsRequest({ text: uniqueRussian(), lang: 'ru', token }), h.deps);
      expect(res.status).toBe(403);
      expect(ai.calls).toHaveLength(0);
      expect(eleven.calls).toHaveLength(0);
    });

    it('answers 403 for a caller line of the same call', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const token = await startCall(h);
      const text = uniqueLine('caller-line');
      const hash = await sha256(token);
      await db
        .prepare('UPDATE calls SET dialogue_json = ? WHERE token_hash = ?')
        .bind(JSON.stringify([{ r: 'c', t: text, at: T0, p: 'screen' }]), hash.slice().buffer)
        .run();

      const res = await handleCallTts(ttsRequest({ text, lang: 'en', token }), h.deps);
      expect(res.status).toBe(403);
      expect(ai.calls).toHaveLength(0);
      expect(eleven.calls).toHaveLength(0);
    });

    it('answers 403 for a line that belongs to another call', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const other = await startWithLine(h, uniqueLine('other-call'));
      const mine = await startCall(h);
      const text = uniqueLine('mine-unrelated');
      await seedLine(other, text);

      const res = await handleCallTts(ttsRequest({ text, lang: 'en', token: mine }), h.deps);
      expect(res.status).toBe(403);
      expect(ai.calls).toHaveLength(0);
      expect(eleven.calls).toHaveLength(0);
    });

    it('answers 403 for text that only extends a stored line, and calls nothing', async () => {
      const ai = mockAi();
      const eleven = fakeEleven();
      const h = harness(ai.binding, { elevenKey: ELEVEN_TEST_KEY, elevenFetch: eleven.fetch });
      const text = uniqueRussian();
      const token = await startWithLine(h, text, 'ru');

      // The stored line plus extra words is not the stored line.
      const res = await handleCallTts(ttsRequest({ text: `${text} Ещё слова.`, lang: 'ru', token }), h.deps);
      expect(res.status).toBe(403);
      expect(ai.calls).toHaveLength(0);
      expect(eleven.calls).toHaveLength(0);
    });
  });
});
