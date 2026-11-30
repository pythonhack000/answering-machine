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

function harness(ai: TtsBinding | undefined): Harness {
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
  const deps: TtsRouteDeps = ai === undefined ? base : { ...base, ttsAi: ai };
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
    const token = await startCall(h);
    const text = uniqueLine('english');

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
    const token = await startCall(h);

    const res = await handleCallTts(
      ttsRequest({ text: uniqueLine('header'), lang: 'en' }, { 'X-Call-Token': token }),
      h.deps,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('audio/mpeg');
  });

  it('does not call the AI again for the second identical request (cache)', async () => {
    const ai = mockAi();
    const h = harness(ai.binding);
    const token = await startCall(h);
    const text = uniqueLine('cache');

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
    const token = await startCall(h);

    const res = await handleCallTts(ttsRequest({ text: 'Здравствуйте.', lang: 'ru', token }), h.deps);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
    expect(ai.calls).toHaveLength(0);
  });

  it('returns 503 ai_unavailable when the AI throws', async () => {
    const ai = mockAi('throw');
    const h = harness(ai.binding);
    const token = await startCall(h);

    const res = await handleCallTts(ttsRequest({ text: uniqueLine('error'), lang: 'en', token }), h.deps);
    expect(res.status).toBe(503);
    const body = await res.json<ApiError>();
    expect(body.error.code).toBe('ai_unavailable');
    expect(ai.calls).toHaveLength(1);
  });
});
