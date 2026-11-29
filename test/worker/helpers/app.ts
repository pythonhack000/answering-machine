// The integration entry point for Phase 13 (W131, design 11.1).
//
// `makeApp({ clock, ai, secrets })` builds `Deps` from the fakes and drives the
// real Worker entry, `src/worker/index.ts`, so every scenario and property test
// goes through the same router, handlers and cron switch that production uses.
// The tests stay red until W147 lands that file.
//
// Contract this helper needs from `src/worker/index.ts` (W147). The default
// export `{ fetch, scheduled }` builds its `Deps` from `Env` and the real
// clock, so it cannot take fakes. W147 therefore also exports the two functions
// the default export is made of, taking `Deps`:
//
//   export function handleFetch(request: Request, deps: Deps): Promise<Response>;
//   export function handleScheduled(cron: string, deps: Deps): Promise<void>;
//
// The default export is a thin wrapper that calls `makeDeps` and these two.
// `handleFetch` catches everything into 500 `internal`. `handleScheduled`
// switches on the cron string: `*/5 * * * *` runs `sweep`, `0 3 * * *` runs
// `runRetention`.
//
// Deps differ from production in four ways: the clock is `clock.now`, the model
// is the fake adapter, randomness is a seeded generator (so ids are repeatable
// and still distinct), and `waitUntil` records its promises so `waitIdle()` can
// wait for background work such as classification. `origin` is read from each
// request URL, as `makeDeps` does.
//
// All data is invented. The salts are not real secrets.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import type { Deps, Secrets } from '../../../src/worker/env';
import { handleFetch, handleScheduled } from '../../../src/worker/index';
import { makeLog } from '../../../src/worker/log';
import type { AiAdapter } from '../../../src/worker/ai';
import type { FakeClock } from './fake-clock';

export interface MakeAppOptions {
  readonly clock: FakeClock;
  readonly ai: AiAdapter;
  /** `null` is allowed: it models a Worker with a missing or weak salt (US-31.1). */
  readonly secrets?: Secrets | null;
  /** Pass `createSpyDb(...).db` here for the privacy test (W146). Defaults to the `DB` binding. */
  readonly db?: D1Database;
  /** Replaces the `ASSETS` binding. The default serves a small deck page at `/deck`. */
  readonly assets?: Fetcher;
  /** Receives every log line the Worker writes, for the log property test (W141). */
  readonly logSink?: (line: string) => void;
}

export interface App {
  fetch(request: Request): Promise<Response>;
  scheduled(cron: string): Promise<void>;
  readonly db: D1Database;
  /** Resolves when every promise given to `waitUntil` so far, and any it started, has settled. */
  waitIdle(): Promise<void>;
}

// Invented salts: three distinct 32-byte values, as `readSecrets` requires.
export const TEST_SECRETS: Secrets = {
  ipSalt: new Uint8Array(32).map((_, i) => (i * 7 + 3) % 256),
  deviceSalt: new Uint8Array(32).map((_, i) => (i * 11 + 5) % 256),
  phoneSalt: new Uint8Array(32).map((_, i) => (i * 13 + 9) % 256),
  setupToken: 'invented-setup-token',
};

function getBinding<T>(name: string): T {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const value = (candidate as Record<string, unknown>)[name];
    if (typeof value === 'object' && value !== null) return value as T;
  }
  // Programmer error: the worker project is missing the binding.
  throw new Error(`app helper: the worker project must bind ${name} (W04).`);
}

const DECK_HTML = '<!doctype html><title>deck</title>';

function defaultAssets(): Fetcher {
  return {
    fetch: (input: RequestInfo | URL): Promise<Response> => {
      const raw = input instanceof Request ? input.url : String(input);
      const path = new URL(raw, 'https://assets.invalid').pathname;
      return Promise.resolve(
        path === '/deck'
          ? new Response(DECK_HTML, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
          : new Response('not found', { status: 404 }),
      );
    },
  } as unknown as Fetcher;
}

// A small seeded generator (xorshift32). Each call continues the sequence, so
// call tokens and ids differ from each other and repeat across runs.
function makeRandom(): (n: number) => Uint8Array {
  let s = 0x9e3779b9;
  const next = (): number => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return s;
  };
  return (n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i += 1) out[i] = next() & 0xff;
    return out;
  };
}

export function makeApp(options: MakeAppOptions): App {
  const { clock, ai } = options;
  const db = options.db ?? getBinding<D1Database>('DB');
  const assets = options.assets ?? defaultAssets();
  const secrets = options.secrets === undefined ? TEST_SECRETS : options.secrets;
  const sink = options.logSink ?? ((): void => undefined);
  const random = makeRandom();
  const pending = new Set<Promise<unknown>>();

  const waitUntil = (p: Promise<unknown>): void => {
    // The runtime's `ctx.waitUntil` does not surface a rejection to the request.
    const tracked: Promise<unknown> = p.then(
      () => undefined,
      () => undefined,
    );
    pending.add(tracked);
    void tracked.then(() => {
      pending.delete(tracked);
    });
  };

  const depsFor = (origin: string): Deps => ({
    db,
    ai,
    assets,
    now: clock.now,
    random,
    secrets,
    log: makeLog(sink),
    waitUntil,
    origin,
  });

  return {
    db,
    fetch: (request) => handleFetch(request, depsFor(new URL(request.url).origin)),
    scheduled: (cron) => handleScheduled(cron, depsFor('https://answering-machine.example')),
    async waitIdle(): Promise<void> {
      // Background work can start more background work, so loop until empty.
      while (pending.size > 0) {
        await Promise.all([...pending]);
      }
    },
  };
}
