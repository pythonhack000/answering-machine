// Fetch adapter for the three caller routes (design 6.1 and 6.2). No rule lives here:
// `decide` (protocol/net-plan.ts) chooses retry or fail, `decodeResponse` checks bodies.
// The browser is reached only through `ApiEnv`, so tests pass a fake and nothing real is called.

import { BUSY_RETRIES, DEVICE_ID_ENABLED, REQUEST_TIMEOUT_MS } from '../constants';
import type { Failure } from '../model/types';
import { decide } from '../protocol/net-plan';
import type { Attempts, Raw } from '../protocol/net-plan';
import { decodeResponse, parseRetryAfter } from '../protocol/wire';
import type { DecodedResponse } from '../protocol/wire';
import type { ErrorCode } from '../../shared/api';
import type { ApiPort, EventArgs, Outcome, TurnArgs } from './ports';

export interface ApiEnv {
  /** Same-origin fetch. Resolves a Response and may reject. */
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** `navigator.sendBeacon`, or null when the browser lacks it. */
  readonly sendBeacon: ((url: string, blob: Blob) => boolean) | null;
  readonly setTimeout: (fn: () => void, ms: number) => number;
  readonly clearTimeout: (id: number) => void;
  /** The wait before a retry. */
  readonly sleep: (ms: number) => Promise<void>;
}

type Route = 'start' | 'turn' | 'event';

/** Most audio the Worker accepts per call, in ms. The header is clamped to it (US-13.13). */
const MAX_AUDIO_MS_HEADER = 60_000;

/** A hangup is sent at most twice (US-16.5, design 5.5). */
const HANGUP_MAX_SENDS = 2;

const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
  'bad_request',
  'unsupported_media_type',
  'payload_too_large',
  'audio_too_long',
  'rate_limited',
  'unauthorized',
  'forbidden',
  'not_found',
  'busy',
  'stale',
  'setup_closed',
  'not_live',
  'ai_unavailable',
  'internal',
]);

const LINE_DROPPED: Failure = { tag: 'end', screen: { kind: 'line_dropped' } };

interface Attempt {
  readonly raw: Raw;
  /** Set only when `raw` is `ok`. */
  readonly response: DecodedResponse | null;
}

// A 200 whose body cannot be used. It is a plain failure, not a network error, so it is not retried.
const BAD_BODY: Attempt = { raw: { tag: 'http', status: 200, code: null, retryAfterSec: null }, response: null };
const NETWORK: Attempt = { raw: { tag: 'network' }, response: null };

async function readJson(res: Response): Promise<unknown> {
  try {
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

function errorCode(body: unknown): ErrorCode | null {
  if (typeof body !== 'object' || body === null) return null;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && ERROR_CODES.has(code) ? (code as ErrorCode) : null;
}

/** One request with its own AbortController and timer. Never throws. */
async function attempt(env: ApiEnv, route: Route, init: RequestInit): Promise<Attempt> {
  const url = '/api/call/' + route;
  const controller = new AbortController();
  const timer = env.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await env.fetch(url, {
      ...init,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    if (res.status === 200) {
      const decoded = decodeResponse(await readJson(res));
      return decoded.ok ? { raw: { tag: 'ok' }, response: decoded.value } : BAD_BODY;
    }
    const code = errorCode(await readJson(res));
    return {
      raw: {
        tag: 'http',
        status: res.status,
        code,
        retryAfterSec: parseRetryAfter(res.headers.get('Retry-After')),
      },
      response: null,
    };
  } catch {
    // fetch rejected, the timer aborted it, or the connection broke
    return NETWORK;
  } finally {
    env.clearTimeout(timer);
  }
}

/** Whether a failed tick must still end the call: the call is gone, or the service says stop. */
function tickFailureIsFatal(raw: Raw): boolean {
  if (raw.tag !== 'http') return false;
  return raw.status === 401 || raw.status === 429 || raw.status === 503 || (raw.status === 409 && raw.code === 'stale');
}

async function send(
  env: ApiEnv,
  kind: 'start' | 'turn' | 'event' | 'tick',
  route: Route,
  init: RequestInit,
  extra: { readonly hangup: boolean; readonly seq: number },
): Promise<Outcome> {
  let attempts: Attempts = { network: 0, busy: 0 };
  let sends = 0;
  // Bounded by decide: at most 1 network retry and BUSY_RETRIES busy retries.
  for (let guard = 0; guard <= 1 + BUSY_RETRIES + 1; guard += 1) {
    sends += 1;
    const result = await attempt(env, route, init);
    const decision = decide(kind, attempts, result.raw);

    if (decision.tag === 'ok' && result.response !== null) {
      return { tag: 'response', response: result.response };
    }
    if (decision.tag === 'retry') {
      if (extra.hangup && sends >= HANGUP_MAX_SENDS) return { tag: 'failed', failure: LINE_DROPPED };
      await env.sleep(decision.afterMs);
      attempts = decision.attempts;
      continue;
    }
    if (decision.tag === 'fail') {
      if (kind === 'tick' && !tickFailureIsFatal(result.raw)) {
        // A missed tick is not worth ending the call. The next tick tries again.
        return {
          tag: 'response',
          response: { seq: extra.seq, serverNowMs: 0, ended: false, endKind: null, retryAfterSec: null, actions: [] },
        };
      }
      return { tag: 'failed', failure: decision.failure };
    }
    break;
  }
  return { tag: 'failed', failure: LINE_DROPPED };
}

function jsonInit(body: unknown, keepalive: boolean): RequestInit {
  const init: RequestInit = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
  return keepalive ? { ...init, keepalive: true } : init;
}

function audioMsHeader(audioMs: number): string {
  if (Number.isNaN(audioMs)) return '0';
  const clamped = Math.min(MAX_AUDIO_MS_HEADER, Math.max(0, Math.round(audioMs)));
  return String(clamped);
}

export function createApi(env: ApiEnv): ApiPort {
  return {
    start(req) {
      const body: Record<string, unknown> = { lang: req.lang };
      if (req.page !== undefined) body['page'] = req.page;
      if (DEVICE_ID_ENABLED && req.deviceId !== undefined) body['deviceId'] = req.deviceId;
      return send(env, 'start', 'start', jsonInit(body, false), { hangup: false, seq: 0 });
    },

    turn(args: TurnArgs) {
      const headers: Record<string, string> = {
        'X-Call-Token': args.token,
        'X-Call-Seq': String(args.seq),
        'X-Audio-Ms': audioMsHeader(args.audioMs),
      };
      if (args.blob.type !== '') headers['Content-Type'] = args.blob.type;
      return send(env, 'turn', 'turn', { method: 'POST', headers, body: args.blob }, { hangup: false, seq: args.seq });
    },

    event(args: EventArgs) {
      const hangup = args.event.tag === 'hangup';
      const body = { token: args.token, seq: args.seq, event: args.event };
      return send(env, args.kind, 'event', jsonInit(body, hangup), { hangup, seq: args.seq });
    },

    beacon(token, seq) {
      try {
        if (env.sendBeacon === null) return;
        const payload = JSON.stringify({ token, seq, event: { tag: 'hangup' } });
        env.sendBeacon('/api/call/event', new Blob([payload], { type: 'application/json' }));
      } catch {
        // Fire and forget. The Worker's abandon sweep covers a lost beacon.
      }
    },
  };
}
