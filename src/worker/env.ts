// Worker environment and per-request dependencies (design 1.2, US-31.1).
// Handlers and services take `Deps`, so tests can swap in fakes. This file and
// index.ts are the only places under src/worker/ allowed to read the clock.

import { createWorkersAi, type AiAdapter } from './ai';
import { b64urlDecode } from './crypto';
import { consoleSink, makeLog, type Log } from './log';

export interface Env {
  readonly AI: Ai;
  readonly DB: D1Database;
  readonly ASSETS: Fetcher;
  readonly IP_SALT: string;
  readonly DEVICE_SALT: string;
  readonly PHONE_SALT: string;
  readonly SETUP_TOKEN: string;
  // Optional. Without it, Russian and Tajik lines use the browser voice.
  readonly ELEVENLABS_API_KEY?: string;
}

export interface Secrets {
  readonly ipSalt: Uint8Array;
  readonly deviceSalt: Uint8Array;
  readonly phoneSalt: Uint8Array;
  // Empty string when SETUP_TOKEN is not set. The setup route must reject an
  // empty token, so an unset secret can never match an empty header.
  readonly setupToken: string;
}

// Everything a handler may touch. Tests build this with fakes.
export interface Deps {
  readonly db: D1Database;
  readonly ai: AiAdapter;
  readonly assets: Fetcher;
  readonly now: () => number; // read once per request, then passed down
  readonly random: (n: number) => Uint8Array; // crypto.getRandomValues
  // null when any salt is missing, too short or not distinct (US-31.1).
  // There is no fallback salt.
  readonly secrets: Secrets | null;
  readonly log: Log;
  readonly waitUntil: (p: Promise<unknown>) => void;
  readonly origin: string; // from the request URL, used for the Origin check
  // The raw binding for neural speech (tts.ts). Optional so tests that never speak need no fake.
  readonly ttsAi?: { run(model: string, input: unknown): Promise<unknown> };
  // For tts-eleven.ts. elevenKey is absent when the secret is unset or empty.
  readonly elevenKey?: string;
  // Injected so tests never reach the network.
  readonly elevenFetch?: typeof fetch;
}

export const MIN_SALT_BYTES = 32;

// Salts are set as base64 (or base64url) text of random bytes
// (`wrangler secret put`, design 1.1). Returns null when missing or not
// decodable, so a bad value never turns into a weak salt.
function decodeSalt(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || value === '') return null;
  try {
    const bytes = b64urlDecode(value.trim());
    return bytes.length >= MIN_SALT_BYTES ? bytes : null;
  } catch {
    return null;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Pure: validates the three salts and builds the secrets object, or null.
export function readSecrets(env: Partial<Record<keyof Env, unknown>>): Secrets | null {
  const ipSalt = decodeSalt(env.IP_SALT);
  const deviceSalt = decodeSalt(env.DEVICE_SALT);
  const phoneSalt = decodeSalt(env.PHONE_SALT);
  if (ipSalt === null || deviceSalt === null || phoneSalt === null) return null;
  if (
    sameBytes(ipSalt, deviceSalt) ||
    sameBytes(ipSalt, phoneSalt) ||
    sameBytes(deviceSalt, phoneSalt)
  ) {
    return null;
  }
  const setupToken = typeof env.SETUP_TOKEN === 'string' ? env.SETUP_TOKEN : '';
  return { ipSalt, deviceSalt, phoneSalt, setupToken };
}

export function makeDeps(env: Env, ctx: ExecutionContext, request: Request): Deps {
  // One clock read per request. Everything downstream gets this value.
  const nowMs = Date.now();
  return {
    db: env.DB,
    ai: createWorkersAi(env.AI),
    assets: env.ASSETS,
    now: () => nowMs,
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    secrets: readSecrets(env),
    log: makeLog(consoleSink),
    waitUntil: (p) => ctx.waitUntil(p),
    origin: new URL(request.url).origin,
    ttsAi: env.AI as unknown as { run(model: string, input: unknown): Promise<unknown> },
    // Spread, because exactOptionalPropertyTypes forbids `elevenKey: undefined`.
    ...(typeof env.ELEVENLABS_API_KEY === 'string' && env.ELEVENLABS_API_KEY !== ''
      ? { elevenKey: env.ELEVENLABS_API_KEY }
      : {}),
    // Bound, because calling a detached global fetch throws "Illegal invocation" in Workers.
    elevenFetch: fetch.bind(globalThis),
  };
}
