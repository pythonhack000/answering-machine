// P75, PW-12 (US-13.3, US-13.6, US-13.7, US-13.13, US-16.5, US-16.7, design 6.1 and 6.2).
// Red until P76 adds src/call/io/api.ts.
//
// Contract assumed for P76. The browser is reached only through `ApiEnv`, so nothing here
// touches the network or a real timer:
//   createApi(env: ApiEnv): ApiPort           (ApiPort is in src/call/io/ports.ts)
//   env.fetch(url, init)                      same-origin fetch, resolves a Response, may reject
//   env.sendBeacon(url, blob)                 navigator.sendBeacon, or null when the browser lacks it
//   env.setTimeout(fn, ms) / clearTimeout(id) the request timeout is a plain AbortController timer
//   env.sleep(ms)                             the wait before a retry (NET_RETRY_DELAY_MS)
// The adapter runs `decide` in a loop and decodes bodies with `decodeResponse`. A hangup event
// is the one exception to `decide`: it is sent at most twice (US-16.5, design 5.5).

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { BUSY_RETRIES, NET_RETRY_DELAY_MS, REQUEST_TIMEOUT_MS } from '../../src/call/constants';
import { createApi } from '../../src/call/io/api';
import type { ApiEnv } from '../../src/call/io/api';
import type { ApiPort, Outcome } from '../../src/call/io/ports';
import type { CallerEvent } from '../../src/call/model/types';
import { RUNS } from '../core/helpers/fc-runs';

const MAX_REQUESTS = 1 + 1 + BUSY_RETRIES;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

interface Timer {
  readonly id: number;
  readonly ms: number;
  readonly fn: () => void;
  cleared: boolean;
  fired: boolean;
}

type Responder = (call: Call, n: number) => Promise<Response>;

interface Rig {
  readonly api: ApiPort;
  readonly calls: Call[];
  readonly sleeps: number[];
  readonly timers: Timer[];
  readonly beacons: { url: string; blob: Blob }[];
}

function makeRig(responder: Responder, beacon: ApiEnv['sendBeacon'] | 'record' = 'record'): Rig {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const timers: Timer[] = [];
  const beacons: { url: string; blob: Blob }[] = [];
  let nextTimer = 1;

  const env: ApiEnv = {
    fetch: (url, init) => {
      calls.push({ url, init });
      const signal = init.signal;
      const answer = responder({ url, init }, calls.length - 1);
      if (!signal) return answer;
      // A real fetch rejects when the controller aborts. The fake does the same.
      return new Promise<Response>((resolve, reject) => {
        const onAbort = (): void => reject(new DOMException('aborted', 'AbortError'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        answer.then(resolve, reject);
      });
    },
    sendBeacon:
      beacon === 'record'
        ? (url, blob) => {
            beacons.push({ url, blob });
            return true;
          }
        : beacon,
    setTimeout: (fn, ms) => {
      const t: Timer = { id: nextTimer, ms, fn, cleared: false, fired: false };
      nextTimer += 1;
      timers.push(t);
      return t.id;
    },
    clearTimeout: (id) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  };
  return { api: createApi(env), calls, sleeps, timers, beacons };
}

function fireTimer(rig: Rig, ms: number): void {
  const t = rig.timers.find((x) => x.ms === ms && !x.cleared && !x.fired);
  if (!t) throw new Error(`no pending timer of ${ms} ms`);
  t.fired = true;
  t.fn();
}

const OK_BODY = {
  seq: 5,
  serverNowMs: 1000,
  ended: false,
  endKind: null,
  retryAfterSec: null,
  actions: [{ tag: 'listen' }],
};

const START_BODY = { ...OK_BODY, seq: 1, callToken: 'tok_invented_0001', page: 'default' };

function json(status: number, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    }),
  );
}

function ok(body: unknown = OK_BODY): Promise<Response> {
  return json(200, body);
}

function err(status: number, code: string, headers: Record<string, string> = {}): Promise<Response> {
  return json(status, { error: { code, message: 'secret server text' } }, headers);
}

function netFail(): Promise<Response> {
  return Promise.reject(new TypeError('Failed to fetch'));
}

function header(call: Call, name: string): string | null {
  return new Headers(call.init.headers).get(name);
}

function bodyJson(call: Call): unknown {
  const body = call.init.body;
  if (typeof body !== 'string') throw new Error('body is not a string');
  return JSON.parse(body) as unknown;
}

function asResponse(out: Outcome): Extract<Outcome, { tag: 'response' }> {
  if (out.tag !== 'response') throw new Error(`expected a response, got ${JSON.stringify(out)}`);
  return out;
}

const SPEECH_DONE: CallerEvent = { tag: 'speech_done' };
const HANGUP: CallerEvent = { tag: 'hangup' };
const TOKEN = 'tok_invented_0001';

function eventArgs(event: CallerEvent, kind: 'event' | 'tick' = 'event', seq = 7) {
  return { kind, token: TOKEN, seq, event } as const;
}

function turnArgs(audioMs = 3200, blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm;codecs=opus' })) {
  return { token: TOKEN, seq: 7, audioMs, blob } as const;
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------

describe('start', () => {
  it('posts JSON to /api/call/start with the privacy-minimal fetch options', async () => {
    const rig = makeRig(() => ok(START_BODY));
    await rig.api.start({ lang: 'ru', page: 'page100' });

    expect(rig.calls).toHaveLength(1);
    const call = rig.calls[0]!;
    expect(call.url).toBe('/api/call/start');
    expect(call.init.method).toBe('POST');
    expect(call.init.credentials).toBe('omit');
    expect(call.init.cache).toBe('no-store');
    expect(call.init.referrerPolicy).toBe('no-referrer');
    expect(header(call, 'content-type')).toBe('application/json');
    expect(bodyJson(call)).toEqual({ lang: 'ru', page: 'page100' });
  });

  it('sends no deviceId while DEVICE_ID_ENABLED is false, even if one is passed (US-06.4)', async () => {
    const rig = makeRig(() => ok(START_BODY));
    await rig.api.start({ lang: 'en', page: 'default', deviceId: 'AAAAAAAAAAAAAAAAAAAAAA' });

    const body = bodyJson(rig.calls[0]!) as Record<string, unknown>;
    expect(Object.keys(body)).not.toContain('deviceId');
  });

  it('returns the decoded start response with callToken and page', async () => {
    const rig = makeRig(() => ok(START_BODY));
    const out = asResponse(await rig.api.start({ lang: 'en' }));

    expect(out.response.callToken).toBe('tok_invented_0001');
    expect(out.response.page).toBe('default');
    expect(out.response.seq).toBe(1);
    expect(out.response.ended).toBe(false);
    expect(out.response.actions).toEqual([{ tag: 'listen' }]);
  });

  it('passes an ended start response through (an ignored caller, US-05.8)', async () => {
    const body = { ...START_BODY, ended: true, endKind: 'not_taking_calls', actions: [] };
    const rig = makeRig(() => ok(body));
    const out = asResponse(await rig.api.start({ lang: 'en' }));

    expect(out.response.ended).toBe(true);
    expect(out.response.endKind).toBe('not_taking_calls');
  });

  it('never retries a start after a network failure (US-05.11)', async () => {
    const rig = makeRig(() => netFail());
    const out = await rig.api.start({ lang: 'en' });

    expect(rig.calls).toHaveLength(1);
    expect(rig.sleeps).toEqual([]);
    expect(out).toEqual({ tag: 'failed', failure: { tag: 'end', screen: { kind: 'unavailable' } } });
  });

  it('fails unavailable on 503 and on an undecodable 200 body', async () => {
    const r503 = makeRig(() => err(503, 'ai_unavailable'));
    expect(await r503.api.start({ lang: 'en' })).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'unavailable' } },
    });

    const bad = makeRig(() => json(200, { nonsense: true }));
    expect(await bad.api.start({ lang: 'en' })).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'unavailable' } },
    });
    expect(bad.calls).toHaveLength(1);
  });

  it('fails unavailable when the 200 body is not JSON', async () => {
    const rig = makeRig(() => Promise.resolve(new Response('<html>oops</html>', { status: 200 })));
    expect(await rig.api.start({ lang: 'en' })).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'unavailable' } },
    });
  });

  it('maps 429 to rate_limited with the wait in minutes from Retry-After', async () => {
    const rig = makeRig(() => err(429, 'rate_limited', { 'Retry-After': '600' }));
    expect(await rig.api.start({ lang: 'en' })).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'rate_limited', waitMin: 10 } },
    });
    expect(rig.calls).toHaveLength(1);
  });

  it('gives waitMin null for a Retry-After over one hour or missing', async () => {
    const long = makeRig(() => err(429, 'rate_limited', { 'Retry-After': '7200' }));
    expect(await long.api.start({ lang: 'en' })).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'rate_limited', waitMin: null } },
    });

    const none = makeRig(() => err(429, 'rate_limited'));
    expect(await none.api.start({ lang: 'en' })).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'rate_limited', waitMin: null } },
    });
  });

  it('never surfaces the server message in the outcome (US-17.6)', async () => {
    const rig = makeRig(() => err(500, 'internal'));
    const out = await rig.api.start({ lang: 'en' });
    expect(JSON.stringify(out)).not.toContain('secret server text');
  });
});

// ---------------------------------------------------------------------------
// turn
// ---------------------------------------------------------------------------

describe('turn', () => {
  it('posts the Blob with the call headers (US-13.3)', async () => {
    const rig = makeRig(() => ok());
    const args = turnArgs(3200);
    await rig.api.turn(args);

    expect(rig.calls).toHaveLength(1);
    const call = rig.calls[0]!;
    expect(call.url).toBe('/api/call/turn');
    expect(call.init.method).toBe('POST');
    expect(call.init.credentials).toBe('omit');
    expect(call.init.cache).toBe('no-store');
    expect(call.init.referrerPolicy).toBe('no-referrer');
    expect(header(call, 'X-Call-Token')).toBe(TOKEN);
    expect(header(call, 'X-Call-Seq')).toBe('7');
    expect(header(call, 'X-Audio-Ms')).toBe('3200');
    expect(header(call, 'Content-Type')).toBe(args.blob.type);
    expect(call.init.body).toBe(args.blob);
  });

  it('uses the blob type as Content-Type for the mp4 case too', async () => {
    const rig = makeRig(() => ok());
    const blob = new Blob([new Uint8Array([9])], { type: 'audio/mp4' });
    await rig.api.turn(turnArgs(1000, blob));
    expect(header(rig.calls[0]!, 'Content-Type')).toBe('audio/mp4');
  });

  it('keeps X-Audio-Ms a whole number from 0 to 60 000 (US-13.13)', async () => {
    const values = [-5, 0, 399.6, 59_999, 60_000, 60_001, 1_000_000, Number.NaN, Number.POSITIVE_INFINITY];
    for (const audioMs of values) {
      const rig = makeRig(() => ok());
      await rig.api.turn(turnArgs(audioMs));
      const raw = header(rig.calls[0]!, 'X-Audio-Ms');
      expect(raw).toMatch(/^[0-9]+$/);
      const n = Number(raw);
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThanOrEqual(60_000);
    }
  });

  it('returns the decoded actions on 200', async () => {
    const body = { ...OK_BODY, seq: 8, actions: [{ tag: 'speak', say: { kind: 'template', key: 'ask_who', lang: 'en' }, style: 'normal' }, { tag: 'listen' }] };
    const rig = makeRig(() => ok(body));
    const out = asResponse(await rig.api.turn(turnArgs()));
    expect(out.response.seq).toBe(8);
    expect(out.response.actions).toHaveLength(2);
  });

  it('retries 409 busy after NET_RETRY_DELAY_MS with the same request, at most BUSY_RETRIES times', async () => {
    const rig = makeRig((_c, n) => (n < 2 ? err(409, 'busy') : ok()));
    const args = turnArgs();
    const out = await rig.api.turn(args);

    expect(out.tag).toBe('response');
    expect(rig.calls).toHaveLength(3);
    expect(rig.sleeps).toEqual([NET_RETRY_DELAY_MS, NET_RETRY_DELAY_MS]);
    for (const call of rig.calls) {
      expect(call.init.body).toBe(args.blob);
      expect(header(call, 'X-Call-Seq')).toBe('7');
    }
  });

  it('gives send_failed after the busy retries run out', async () => {
    const rig = makeRig(() => err(409, 'busy'));
    const out = await rig.api.turn(turnArgs());
    expect(rig.calls).toHaveLength(1 + BUSY_RETRIES);
    expect(out).toEqual({ tag: 'failed', failure: { tag: 'recoverable', hint: 'send_failed' } });
  });

  it('retries one network failure, then succeeds with the same seq (US-13.7)', async () => {
    const rig = makeRig((_c, n) => (n === 0 ? netFail() : ok()));
    const out = await rig.api.turn(turnArgs());

    expect(out.tag).toBe('response');
    expect(rig.calls).toHaveLength(2);
    expect(rig.sleeps).toEqual([NET_RETRY_DELAY_MS]);
    expect(header(rig.calls[1]!, 'X-Call-Seq')).toBe('7');
  });

  it('gives send_failed after two network failures', async () => {
    const rig = makeRig(() => netFail());
    const out = await rig.api.turn(turnArgs());
    expect(rig.calls).toHaveLength(2);
    expect(out).toEqual({ tag: 'failed', failure: { tag: 'recoverable', hint: 'send_failed' } });
  });

  it('maps 413 audio_too_long to hold_hint and other 413 and 415 to send_failed (US-13.9)', async () => {
    const long = makeRig(() => err(413, 'audio_too_long'));
    expect(await long.api.turn(turnArgs())).toEqual({
      tag: 'failed',
      failure: { tag: 'recoverable', hint: 'hold_hint' },
    });
    for (const [status, code] of [[413, 'payload_too_large'], [415, 'unsupported_media_type']] as const) {
      const rig = makeRig(() => err(status, code));
      expect(await rig.api.turn(turnArgs())).toEqual({
        tag: 'failed',
        failure: { tag: 'recoverable', hint: 'send_failed' },
      });
      expect(rig.calls).toHaveLength(1);
    }
  });

  it('ends the call on 401 and 409 stale (US-13.8)', async () => {
    for (const [status, code] of [[401, 'unauthorized'], [409, 'stale']] as const) {
      const rig = makeRig(() => err(status, code));
      expect(await rig.api.turn(turnArgs())).toEqual({
        tag: 'failed',
        failure: { tag: 'end', screen: { kind: 'line_dropped' } },
      });
      expect(rig.calls).toHaveLength(1);
    }
  });

  it('does not retry 429 or 503 (US-13.10, US-13.11)', async () => {
    const r429 = makeRig(() => err(429, 'rate_limited', { 'Retry-After': '60' }));
    expect(await r429.api.turn(turnArgs())).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'rate_limited', waitMin: 1 } },
    });
    expect(r429.calls).toHaveLength(1);

    const r503 = makeRig(() => err(503, 'ai_unavailable'));
    expect(await r503.api.turn(turnArgs())).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'unavailable' } },
    });
    expect(r503.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// event
// ---------------------------------------------------------------------------

describe('event', () => {
  it('posts { token, seq, event } as JSON to /api/call/event', async () => {
    const rig = makeRig(() => ok());
    await rig.api.event(eventArgs({ tag: 'digits_typed', digits: '+992900000000' }));

    expect(rig.calls).toHaveLength(1);
    const call = rig.calls[0]!;
    expect(call.url).toBe('/api/call/event');
    expect(call.init.method).toBe('POST');
    expect(call.init.credentials).toBe('omit');
    expect(call.init.cache).toBe('no-store');
    expect(call.init.referrerPolicy).toBe('no-referrer');
    expect(header(call, 'content-type')).toBe('application/json');
    expect(bodyJson(call)).toEqual({
      token: TOKEN,
      seq: 7,
      event: { tag: 'digits_typed', digits: '+992900000000' },
    });
  });

  it('sets keepalive only for hangup', async () => {
    const plain = makeRig(() => ok());
    await plain.api.event(eventArgs(SPEECH_DONE));
    expect(plain.calls[0]!.init.keepalive).not.toBe(true);

    const hang = makeRig(() => ok());
    await hang.api.event(eventArgs(HANGUP));
    expect(hang.calls[0]!.init.keepalive).toBe(true);
  });

  it('retries one network failure, then fails line_dropped (US-17.5)', async () => {
    const rig = makeRig(() => netFail());
    const out = await rig.api.event(eventArgs(SPEECH_DONE));
    expect(rig.calls).toHaveLength(2);
    expect(rig.sleeps).toEqual([NET_RETRY_DELAY_MS]);
    expect(out).toEqual({ tag: 'failed', failure: { tag: 'end', screen: { kind: 'line_dropped' } } });
  });

  it('retries 409 busy and then succeeds', async () => {
    const rig = makeRig((_c, n) => (n === 0 ? err(409, 'busy') : ok()));
    const out = await rig.api.event(eventArgs(SPEECH_DONE));
    expect(out.tag).toBe('response');
    expect(rig.calls).toHaveLength(2);
    expect(bodyJson(rig.calls[1]!)).toEqual(bodyJson(rig.calls[0]!));
  });

  it('ends the call on 401 and stale, without a retry', async () => {
    for (const [status, code] of [[401, 'unauthorized'], [409, 'stale']] as const) {
      const rig = makeRig(() => err(status, code));
      expect(await rig.api.event(eventArgs(SPEECH_DONE))).toEqual({
        tag: 'failed',
        failure: { tag: 'end', screen: { kind: 'line_dropped' } },
      });
      expect(rig.calls).toHaveLength(1);
    }
  });

  it('fails line_dropped on an undecodable 200 body', async () => {
    const rig = makeRig(() => json(200, [1, 2, 3]));
    expect(await rig.api.event(eventArgs(SPEECH_DONE))).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'line_dropped' } },
    });
  });
});

// ---------------------------------------------------------------------------
// tick
// ---------------------------------------------------------------------------

describe('tick', () => {
  const tick = (seq = 12) => eventArgs({ tag: 'haunt_tick' }, 'tick', seq);

  it('posts the tick like an event and returns the response', async () => {
    const rig = makeRig(() => ok({ ...OK_BODY, seq: 13 }));
    const out = asResponse(await rig.api.event(tick()));
    expect(rig.calls[0]!.url).toBe('/api/call/event');
    expect(bodyJson(rig.calls[0]!)).toEqual({ token: TOKEN, seq: 12, event: { tag: 'haunt_tick' } });
    expect(out.response.seq).toBe(13);
  });

  const cases: readonly [string, Responder][] = [
    ['500', () => err(500, 'internal')],
    ['400', () => err(400, 'bad_request')],
    ['413', () => err(413, 'payload_too_large')],
    ['busy that does not clear', () => err(409, 'busy')],
    ['an undecodable 200', () => json(200, { nope: 1 })],
    ['two network failures', () => netFail()],
  ];

  it.each(cases)('turns a tick failure (%s) into a no-op response with the unchanged seq', async (_name, responder) => {
    const rig = makeRig(responder);
    const out = asResponse(await rig.api.event(tick(12)));

    expect(out.response.seq).toBe(12);
    expect(out.response.ended).toBe(false);
    expect(out.response.endKind).toBeNull();
    expect(out.response.actions).toEqual([]);
    expect(rig.calls.length).toBeLessThanOrEqual(MAX_REQUESTS);
  });

  it('still ends the call on 401 and stale (the call is gone)', async () => {
    for (const [status, code] of [[401, 'unauthorized'], [409, 'stale']] as const) {
      const rig = makeRig(() => err(status, code));
      expect(await rig.api.event(tick())).toEqual({
        tag: 'failed',
        failure: { tag: 'end', screen: { kind: 'line_dropped' } },
      });
    }
  });

  it('still fails on 429 and 503', async () => {
    const r429 = makeRig(() => err(429, 'rate_limited', { 'Retry-After': '120' }));
    expect(await r429.api.event(tick())).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'rate_limited', waitMin: 2 } },
    });
    const r503 = makeRig(() => err(503, 'ai_unavailable'));
    expect(await r503.api.event(tick())).toEqual({
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'unavailable' } },
    });
  });
});

// ---------------------------------------------------------------------------
// hangup
// ---------------------------------------------------------------------------

describe('hangup request', () => {
  it('is sent once when it works', async () => {
    const rig = makeRig(() => ok({ ...OK_BODY, ended: true, endKind: 'done', actions: [] }));
    await rig.api.event(eventArgs(HANGUP));
    expect(rig.calls).toHaveLength(1);
    expect(rig.sleeps).toEqual([]);
  });

  it('retries once after a network failure, then gives up without throwing', async () => {
    const rig = makeRig(() => netFail());
    await expect(rig.api.event(eventArgs(HANGUP))).resolves.toBeDefined();
    expect(rig.calls).toHaveLength(2);
    expect(rig.sleeps).toEqual([NET_RETRY_DELAY_MS]);
    expect(rig.calls[1]!.init.keepalive).toBe(true);
  });

  it('retries once after 409 busy, and no more even though busy allows more elsewhere', async () => {
    const rig = makeRig(() => err(409, 'busy'));
    await expect(rig.api.event(eventArgs(HANGUP))).resolves.toBeDefined();
    expect(rig.calls).toHaveLength(2);
  });

  it('succeeds on the retry', async () => {
    const rig = makeRig((_c, n) => (n === 0 ? netFail() : ok({ ...OK_BODY, ended: true, endKind: 'done', actions: [] })));
    const out = await rig.api.event(eventArgs(HANGUP));
    expect(out.tag).toBe('response');
    expect(rig.calls).toHaveLength(2);
  });

  it('does not retry a stale or 401 hangup', async () => {
    const rig = makeRig(() => err(409, 'stale'));
    await expect(rig.api.event(eventArgs(HANGUP))).resolves.toBeDefined();
    expect(rig.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// timeout
// ---------------------------------------------------------------------------

describe('request timeout (US-13.7, design 6.1)', () => {
  it('arms one REQUEST_TIMEOUT_MS timer per request and clears it when the request ends', async () => {
    const rig = makeRig(() => ok());
    await rig.api.event(eventArgs(SPEECH_DONE));

    expect(rig.timers).toHaveLength(1);
    expect(rig.timers[0]!.ms).toBe(REQUEST_TIMEOUT_MS);
    expect(rig.timers[0]!.cleared).toBe(true);
  });

  it('clears the timer on a failed request too', async () => {
    const rig = makeRig(() => err(500, 'internal'));
    await rig.api.start({ lang: 'en' });
    expect(rig.timers.every((t) => t.cleared)).toBe(true);
  });

  it('aborts the fetch when the timer fires and treats it as a network failure', async () => {
    // The first request hangs until the controller aborts it. The retry answers.
    const rig = makeRig((_c, n) => (n === 0 ? new Promise<Response>(() => undefined) : ok()));
    const pending = rig.api.turn(turnArgs());

    await Promise.resolve();
    fireTimer(rig, REQUEST_TIMEOUT_MS);
    const out = await pending;

    expect(rig.calls).toHaveLength(2);
    expect(rig.calls[0]!.init.signal?.aborted).toBe(true);
    expect(rig.sleeps).toEqual([NET_RETRY_DELAY_MS]);
    expect(out.tag).toBe('response');
  });

  it('gives each attempt its own AbortController signal', async () => {
    const rig = makeRig((_c, n) => (n === 0 ? netFail() : ok()));
    await rig.api.event(eventArgs(SPEECH_DONE));
    const [a, b] = rig.calls.map((c) => c.init.signal);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a).not.toBe(b);
  });
});

// ---------------------------------------------------------------------------
// beacon
// ---------------------------------------------------------------------------

describe('beacon (US-16.7)', () => {
  it('sends a hangup Blob of type application/json to /api/call/event', async () => {
    const rig = makeRig(() => ok());
    rig.api.beacon(TOKEN, 9);

    expect(rig.beacons).toHaveLength(1);
    const sent = rig.beacons[0]!;
    expect(sent.url).toBe('/api/call/event');
    expect(sent.blob).toBeInstanceOf(Blob);
    expect(sent.blob.type).toBe('application/json');
    expect(JSON.parse(await sent.blob.text())).toEqual({ token: TOKEN, seq: 9, event: { tag: 'hangup' } });
    expect(rig.calls).toHaveLength(0);
  });

  it('does not throw when sendBeacon is missing, returns false or throws', () => {
    const missing = makeRig(() => ok(), null);
    expect(() => missing.api.beacon(TOKEN, 1)).not.toThrow();

    const refused = makeRig(() => ok(), () => false);
    expect(() => refused.api.beacon(TOKEN, 1)).not.toThrow();

    const throwing = makeRig(() => ok(), () => {
      throw new Error('blocked');
    });
    expect(() => throwing.api.beacon(TOKEN, 1)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// PW-12
// ---------------------------------------------------------------------------

type Step =
  | { readonly kind: 'ok' }
  | { readonly kind: 'network' }
  | { readonly kind: 'bad_body' }
  | { readonly kind: 'http'; readonly status: number; readonly code: string; readonly retryAfter: string | null };

const arbStep: fc.Arbitrary<Step> = fc.oneof(
  { weight: 2, arbitrary: fc.constant<Step>({ kind: 'ok' }) },
  { weight: 3, arbitrary: fc.constant<Step>({ kind: 'network' }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: 'bad_body' }) },
  {
    weight: 6,
    arbitrary: fc.constantFrom<Step>(
      { kind: 'http', status: 409, code: 'busy', retryAfter: null },
      { kind: 'http', status: 409, code: 'stale', retryAfter: null },
      { kind: 'http', status: 401, code: 'unauthorized', retryAfter: null },
      { kind: 'http', status: 400, code: 'bad_request', retryAfter: null },
      { kind: 'http', status: 413, code: 'audio_too_long', retryAfter: null },
      { kind: 'http', status: 413, code: 'payload_too_large', retryAfter: null },
      { kind: 'http', status: 415, code: 'unsupported_media_type', retryAfter: null },
      { kind: 'http', status: 429, code: 'rate_limited', retryAfter: '30' },
      { kind: 'http', status: 429, code: 'rate_limited', retryAfter: null },
      { kind: 'http', status: 500, code: 'internal', retryAfter: null },
      { kind: 'http', status: 503, code: 'ai_unavailable', retryAfter: null },
    ),
  },
);

function scripted(steps: readonly Step[]): Responder {
  return (_call, n) => {
    // A script that runs out behaves like a dead network, so the loop still has to stop.
    const step = steps[n] ?? ({ kind: 'network' } as const);
    switch (step.kind) {
      case 'ok':
        return ok();
      case 'network':
        return netFail();
      case 'bad_body':
        return json(200, { nonsense: true });
      case 'http':
        return err(step.status, step.code, step.retryAfter === null ? {} : { 'Retry-After': step.retryAfter });
    }
  };
}

describe('PW-12: request count per send (US-13.13)', () => {
  it('never exceeds 1 + 1 + BUSY_RETRIES requests, for every request kind', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(arbStep, { maxLength: 10 }), async (steps) => {
        const runs: readonly (readonly [string, (rig: Rig) => Promise<unknown>, number])[] = [
          ['start', (r) => r.api.start({ lang: 'en', page: 'default' }), MAX_REQUESTS],
          ['turn', (r) => r.api.turn(turnArgs()), MAX_REQUESTS],
          ['event', (r) => r.api.event(eventArgs(SPEECH_DONE)), MAX_REQUESTS],
          ['tick', (r) => r.api.event(eventArgs({ tag: 'haunt_tick' }, 'tick')), MAX_REQUESTS],
          ['hangup', (r) => r.api.event(eventArgs(HANGUP)), 2],
        ];
        for (const [name, run, cap] of runs) {
          const rig = makeRig(scripted(steps));
          const out = (await run(rig)) as Outcome;
          expect(rig.calls.length, name).toBeGreaterThanOrEqual(1);
          expect(rig.calls.length, name).toBeLessThanOrEqual(cap);
          expect(rig.sleeps.length, name).toBeLessThan(cap);
          expect(out.tag === 'response' || out.tag === 'failed', name).toBe(true);
          // Every timer the adapter armed is cleared, so nothing fires after the call ends.
          expect(rig.timers.every((t) => t.cleared || t.fired), name).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('keeps the audio-ms header inside 0 to 60 000 for arbitrary input', async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.integer({ min: -10_000, max: 200_000 }), fc.double({ noDefaultInfinity: false })), async (audioMs) => {
        const rig = makeRig(() => ok());
        await rig.api.turn(turnArgs(audioMs));
        const raw = header(rig.calls[0]!, 'X-Audio-Ms');
        expect(raw).toMatch(/^[0-9]+$/);
        expect(Number(raw)).toBeLessThanOrEqual(60_000);
      }),
      { numRuns: RUNS },
    );
  });
});
