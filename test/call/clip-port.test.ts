// P79 (US-10.3, US-10.5, R-12, D9). Red until P80 adds src/call/io/clip-port.ts.
//
// Contract assumed for P80. The browser is reached only through `ClipEnv`, so nothing here
// touches a real `fetch`, `Audio`, `URL` or timer:
//   createClipPort(env: ClipEnv): ClipPort            (ClipPort, ClipFetch, ClipHandlers are in ports.ts)
//   env.fetch(url, init)       `fetch`. The port calls it once per `fetch()` with
//                              GET `/api/call/greeting-clip`, `credentials: 'omit'`,
//                              `cache: 'no-store'`, `referrerPolicy: 'no-referrer'`.
//                              The response has `status`, `ok`, `headers.get(name)` and `blob()`.
//   env.audio                  the one `HTMLAudioElement`, shared by `unlock` and `play`:
//                              `src`, `muted`, `canPlayType(type)`, `play(): Promise<void>`,
//                              `pause()`, `onended`, `onerror`.
//   env.createObjectURL(blob) / env.revokeObjectURL(url)     `URL.createObjectURL` and `revokeObjectURL`
//   env.setTimeout(fn, ms) / env.clearTimeout(id)            the 3 s start timeout
// `fetch()` maps: 200 and body at most CLIP_MAX_BYTES to `ok`, 404 to `missing`, any other
// status, a rejected fetch, a rejected `blob()` and an oversized body to `failed`.
// `canPlay` is `audio.canPlayType(content-type) !== ''`.
// `play(handlers)`: object URL on `audio.src`, then `audio.play()`. A resolved promise calls
// `onStarted`. A rejected promise, or no start within 3 s, calls `onFailed`. `onended` calls
// `onEnded`. `onerror` calls `onErrorWhilePlaying` once sound has started and `onFailed`
// before that. The object URL is revoked exactly once on every one of those paths and on `stop`.
// `unlock()`: `silentWav()` as a Blob, played from a `blob:` URL on the same audio element,
// muted, and the URL is revoked once the play call settles.
// Nothing is stored or logged: the env has no storage and the port never calls `console`.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLIP_MAX_BYTES } from '../../src/call/constants';
import { createClipPort } from '../../src/call/io/clip-port';
import type { ClipEnv } from '../../src/call/io/clip-port';
import type { ClipHandlers, ClipPort } from '../../src/call/io/ports';
import { silentWav } from '../../src/call/speech/clip';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeAudio {
  src: string;
  muted: boolean;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  paused: number;
  /** Every `src` value seen at the moment `play` was called. */
  readonly playedSrc: string[];
  canPlayType(type: string): string;
  play(): Promise<void>;
  pause(): void;
}

interface Timer {
  readonly id: number;
  readonly ms: number;
  readonly fn: () => void;
  cleared: boolean;
  fired: boolean;
}

interface Rig {
  readonly port: ClipPort;
  readonly audio: FakeAudio;
  readonly fetchCalls: { url: string; init: Readonly<Record<string, unknown>> }[];
  readonly created: { url: string; blob: Blob }[];
  readonly revoked: string[];
  readonly timers: Timer[];
  /** Resolves the pending `audio.play()` promise. */
  resolvePlay(): void;
  /** Rejects the pending `audio.play()` promise. */
  rejectPlay(): void;
  fireTimer(index: number): void;
}

interface FakeResponse {
  readonly status: number;
  readonly contentType?: string | null;
  readonly body?: Uint8Array<ArrayBuffer>;
  readonly blobRejects?: boolean;
}

interface RigOptions {
  /** A response, or `'network'` for a rejected fetch. */
  readonly response?: FakeResponse | 'network';
  /** Types `canPlayType` answers with a non-empty string. Default: everything. */
  readonly canPlay?: (type: string) => boolean;
  /** Makes `audio.play()` reject at once. */
  readonly playRejects?: boolean;
}

function bytes(n: number): Uint8Array<ArrayBuffer> {
  return new Uint8Array(n).fill(1);
}

function makeRig(opts: RigOptions = {}): Rig {
  const fetchCalls: { url: string; init: Readonly<Record<string, unknown>> }[] = [];
  const created: { url: string; blob: Blob }[] = [];
  const revoked: string[] = [];
  const timers: Timer[] = [];
  let nextTimer = 1;
  let nextUrl = 1;
  let settle: { resolve: () => void; reject: () => void } | null = null;
  const canPlay = opts.canPlay ?? ((): boolean => true);

  const audio: FakeAudio = {
    src: '',
    muted: false,
    onended: null,
    onerror: null,
    paused: 0,
    playedSrc: [],
    canPlayType: (type: string): string => (canPlay(type) ? 'maybe' : ''),
    play: (): Promise<void> => {
      audio.playedSrc.push(audio.src);
      if (opts.playRejects === true) return Promise.reject(new Error('play failed'));
      return new Promise<void>((resolve, reject) => {
        settle = { resolve, reject: () => reject(new Error('play failed')) };
      });
    },
    pause: (): void => {
      audio.paused += 1;
    },
  };

  const env: ClipEnv = {
    fetch: (url: string, init: Readonly<Record<string, unknown>>) => {
      fetchCalls.push({ url, init });
      const r = opts.response ?? { status: 404 };
      if (r === 'network') return Promise.reject(new Error('network'));
      const body = r.body ?? new Uint8Array(0);
      return Promise.resolve({
        status: r.status,
        ok: r.status >= 200 && r.status < 300,
        headers: {
          get: (name: string): string | null =>
            name.toLowerCase() === 'content-type' ? (r.contentType ?? null) : null,
        },
        blob: (): Promise<Blob> =>
          r.blobRejects === true
            ? Promise.reject(new Error('body'))
            : Promise.resolve(new Blob([body], { type: r.contentType ?? '' })),
      });
    },
    audio,
    createObjectURL: (blob: Blob): string => {
      const url = `blob:fake/${nextUrl++}`;
      created.push({ url, blob });
      return url;
    },
    revokeObjectURL: (url: string): void => {
      revoked.push(url);
    },
    setTimeout: (fn: () => void, ms: number): number => {
      const t: Timer = { id: nextTimer++, ms, fn, cleared: false, fired: false };
      timers.push(t);
      return t.id;
    },
    clearTimeout: (id: number): void => {
      const t = timers.find((x) => x.id === id);
      if (t !== undefined) t.cleared = true;
    },
  };

  return {
    port: createClipPort(env),
    audio,
    fetchCalls,
    created,
    revoked,
    timers,
    resolvePlay: () => settle?.resolve(),
    rejectPlay: () => settle?.reject(),
    fireTimer: (index: number) => {
      const t = timers[index];
      if (t !== undefined && !t.cleared) {
        t.fired = true;
        t.fn();
      }
    },
  };
}

interface Calls {
  started: number;
  failed: number;
  ended: number;
  errorWhilePlaying: number;
}

function handlers(): { h: ClipHandlers; calls: Calls } {
  const calls: Calls = { started: 0, failed: 0, ended: 0, errorWhilePlaying: 0 };
  return {
    calls,
    h: {
      onStarted: () => {
        calls.started += 1;
      },
      onFailed: () => {
        calls.failed += 1;
      },
      onEnded: () => {
        calls.ended += 1;
      },
      onErrorWhilePlaying: () => {
        calls.errorWhilePlaying += 1;
      },
    },
  };
}

/** Lets pending promise callbacks run. */
async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

const OK_RESPONSE: FakeResponse = { status: 200, contentType: 'audio/mp4', body: bytes(1000) };

/** A rig whose clip is fetched and ready to play. */
async function fetched(opts: RigOptions = {}): Promise<Rig> {
  const rig = makeRig({ response: OK_RESPONSE, ...opts });
  await rig.port.fetch();
  return rig;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// fetch
// ---------------------------------------------------------------------------

describe('fetch', () => {
  it('requests the clip route with no credentials, no cache and no referrer', async () => {
    const rig = makeRig({ response: OK_RESPONSE });
    await rig.port.fetch();
    expect(rig.fetchCalls).toHaveLength(1);
    expect(rig.fetchCalls[0]?.url).toBe('/api/call/greeting-clip');
    expect(rig.fetchCalls[0]?.init).toMatchObject({
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
  });

  it('200 gives ok with canPlay true when the browser can play the type', async () => {
    const rig = makeRig({ response: OK_RESPONSE });
    expect(await rig.port.fetch()).toEqual({ status: 'ok', canPlay: true });
  });

  it('asks canPlayType with the response Content-Type', async () => {
    const asked: string[] = [];
    const rig = makeRig({
      response: { status: 200, contentType: 'audio/webm;codecs=opus', body: bytes(10) },
      canPlay: (t) => {
        asked.push(t);
        return true;
      },
    });
    await rig.port.fetch();
    expect(asked).toEqual(['audio/webm;codecs=opus']);
  });

  it('an empty canPlayType answer gives ok with canPlay false', async () => {
    const rig = makeRig({ response: OK_RESPONSE, canPlay: () => false });
    expect(await rig.port.fetch()).toEqual({ status: 'ok', canPlay: false });
  });

  it('a missing Content-Type asks canPlayType with an empty string', async () => {
    const asked: string[] = [];
    const rig = makeRig({
      response: { status: 200, contentType: null, body: bytes(10) },
      canPlay: (t) => {
        asked.push(t);
        return false;
      },
    });
    expect(await rig.port.fetch()).toEqual({ status: 'ok', canPlay: false });
    expect(asked).toEqual(['']);
  });

  it('404 gives missing', async () => {
    const rig = makeRig({ response: { status: 404 } });
    expect(await rig.port.fetch()).toEqual({ status: 'missing' });
  });

  it.each([400, 401, 429, 500, 503])('status %i gives failed', async (status) => {
    const rig = makeRig({ response: { status } });
    expect(await rig.port.fetch()).toEqual({ status: 'failed' });
  });

  it('a network failure gives failed and does not throw', async () => {
    const rig = makeRig({ response: 'network' });
    expect(await rig.port.fetch()).toEqual({ status: 'failed' });
  });

  it('a body that cannot be read gives failed', async () => {
    const rig = makeRig({ response: { status: 200, contentType: 'audio/mp4', blobRejects: true } });
    expect(await rig.port.fetch()).toEqual({ status: 'failed' });
  });

  it('a body of exactly CLIP_MAX_BYTES is accepted', async () => {
    const rig = makeRig({
      response: { status: 200, contentType: 'audio/mp4', body: bytes(CLIP_MAX_BYTES) },
    });
    expect(await rig.port.fetch()).toEqual({ status: 'ok', canPlay: true });
  });

  it('a body above CLIP_MAX_BYTES gives failed', async () => {
    const rig = makeRig({
      response: { status: 200, contentType: 'audio/mp4', body: bytes(CLIP_MAX_BYTES + 1) },
    });
    expect(await rig.port.fetch()).toEqual({ status: 'failed' });
  });

  it('creates no object URL while fetching', async () => {
    const rig = makeRig({ response: OK_RESPONSE });
    await rig.port.fetch();
    expect(rig.created).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// play
// ---------------------------------------------------------------------------

describe('play', () => {
  it('plays the clip from an object URL on the shared audio element', async () => {
    const rig = await fetched();
    const { h } = handlers();
    rig.port.play(h);
    expect(rig.created).toHaveLength(1);
    expect(rig.created[0]?.url.startsWith('blob:')).toBe(true);
    expect(rig.created[0]?.blob.size).toBe(1000);
    expect(rig.audio.playedSrc).toEqual([rig.created[0]?.url]);
  });

  it('calls onStarted when play() resolves, and not before', async () => {
    const rig = await fetched();
    const { h, calls } = handlers();
    rig.port.play(h);
    await flush();
    expect(calls.started).toBe(0);
    rig.resolvePlay();
    await flush();
    expect(calls).toEqual({ started: 1, failed: 0, ended: 0, errorWhilePlaying: 0 });
  });

  it('revokes the object URL on end and calls onEnded once', async () => {
    const rig = await fetched();
    const { h, calls } = handlers();
    rig.port.play(h);
    rig.resolvePlay();
    await flush();
    rig.audio.onended?.();
    rig.audio.onended?.();
    expect(calls.ended).toBe(1);
    expect(rig.revoked).toEqual([rig.created[0]?.url]);
  });

  it('an error after sound started calls onErrorWhilePlaying and revokes once', async () => {
    const rig = await fetched();
    const { h, calls } = handlers();
    rig.port.play(h);
    rig.resolvePlay();
    await flush();
    rig.audio.onerror?.();
    expect(calls).toEqual({ started: 1, failed: 0, ended: 0, errorWhilePlaying: 1 });
    expect(rig.revoked).toEqual([rig.created[0]?.url]);
  });

  it('an error before sound started calls onFailed and revokes once', async () => {
    const rig = await fetched();
    const { h, calls } = handlers();
    rig.port.play(h);
    rig.audio.onerror?.();
    expect(calls).toEqual({ started: 0, failed: 1, ended: 0, errorWhilePlaying: 0 });
    expect(rig.revoked).toEqual([rig.created[0]?.url]);
  });

  it('a rejected play() calls onFailed and revokes once', async () => {
    const rig = await fetched({ playRejects: true });
    const { h, calls } = handlers();
    rig.port.play(h);
    await flush();
    expect(calls).toEqual({ started: 0, failed: 1, ended: 0, errorWhilePlaying: 0 });
    expect(rig.revoked).toEqual([rig.created[0]?.url]);
  });

  it('a play() that rejects after the timeout already fired does not call onFailed twice', async () => {
    const rig = await fetched();
    const { h, calls } = handlers();
    rig.port.play(h);
    rig.fireTimer(0);
    rig.rejectPlay();
    await flush();
    expect(calls.failed).toBe(1);
    expect(rig.revoked).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The 3 s start timeout
// ---------------------------------------------------------------------------

describe('start timeout', () => {
  it('arms a 3000 ms timer when play starts', async () => {
    const rig = await fetched();
    rig.port.play(handlers().h);
    expect(rig.timers).toHaveLength(1);
    expect(rig.timers[0]?.ms).toBe(3000);
  });

  it('calls onFailed, pauses and revokes once when sound has not started in time', async () => {
    const rig = await fetched();
    const { h, calls } = handlers();
    rig.port.play(h);
    rig.fireTimer(0);
    expect(calls).toEqual({ started: 0, failed: 1, ended: 0, errorWhilePlaying: 0 });
    expect(rig.audio.paused).toBeGreaterThan(0);
    expect(rig.revoked).toEqual([rig.created[0]?.url]);
  });

  it('is cleared when sound starts, so a late timer does nothing', async () => {
    const rig = await fetched();
    const { h, calls } = handlers();
    rig.port.play(h);
    rig.resolvePlay();
    await flush();
    expect(rig.timers[0]?.cleared).toBe(true);
    rig.fireTimer(0);
    expect(calls.failed).toBe(0);
    expect(rig.revoked).toHaveLength(0);
  });

  it('is cleared when play() is rejected', async () => {
    const rig = await fetched({ playRejects: true });
    rig.port.play(handlers().h);
    await flush();
    expect(rig.timers[0]?.cleared).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// stop
// ---------------------------------------------------------------------------

describe('stop', () => {
  it('pauses, revokes the object URL and silences later callbacks', async () => {
    const rig = await fetched();
    const { h, calls } = handlers();
    rig.port.play(h);
    rig.resolvePlay();
    await flush();
    rig.port.stop();
    expect(rig.audio.paused).toBeGreaterThan(0);
    expect(rig.revoked).toEqual([rig.created[0]?.url]);
    rig.audio.onended?.();
    rig.audio.onerror?.();
    expect(calls.ended).toBe(0);
    expect(calls.errorWhilePlaying).toBe(0);
  });

  it('is idempotent: a second stop revokes nothing more', async () => {
    const rig = await fetched();
    rig.port.play(handlers().h);
    rig.port.stop();
    rig.port.stop();
    expect(rig.revoked).toHaveLength(1);
  });

  it('does nothing when nothing was played', () => {
    const rig = makeRig();
    expect(() => rig.port.stop()).not.toThrow();
    expect(rig.revoked).toHaveLength(0);
  });

  it('clears the start timer', async () => {
    const rig = await fetched();
    rig.port.play(handlers().h);
    rig.port.stop();
    expect(rig.timers[0]?.cleared).toBe(true);
  });

  it('after the clip ended, stop revokes nothing more', async () => {
    const rig = await fetched();
    rig.port.play(handlers().h);
    rig.resolvePlay();
    await flush();
    rig.audio.onended?.();
    rig.port.stop();
    expect(rig.revoked).toHaveLength(1);
  });

  it('drops the fetched clip, so a second play() without a new fetch does not start', async () => {
    const rig = await fetched();
    rig.port.play(handlers().h);
    rig.port.stop();
    const second = handlers();
    rig.port.play(second.h);
    expect(rig.created).toHaveLength(1);
    expect(second.calls.started).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// unlock
// ---------------------------------------------------------------------------

describe('unlock', () => {
  it('plays silentWav() from a blob: URL on the same audio element', async () => {
    const rig = makeRig();
    rig.port.unlock();
    expect(rig.created).toHaveLength(1);
    const made = rig.created[0];
    expect(made?.url.startsWith('blob:')).toBe(true);
    expect(rig.audio.playedSrc).toEqual([made?.url]);
    const wav = silentWav();
    expect(made?.blob.size).toBe(wav.byteLength);
    expect(made?.blob.type).toBe('audio/wav');
    const read = new Uint8Array(await made!.blob.arrayBuffer());
    expect(Array.from(read)).toEqual(Array.from(wav));
  });

  it('plays muted', () => {
    const rig = makeRig();
    rig.port.unlock();
    expect(rig.audio.muted).toBe(true);
  });

  it('revokes the URL once the play call settles', async () => {
    const rig = makeRig();
    rig.port.unlock();
    expect(rig.revoked).toHaveLength(0);
    rig.resolvePlay();
    await flush();
    expect(rig.revoked).toEqual([rig.created[0]?.url]);
  });

  it('a rejected silent play still revokes the URL and does not throw', async () => {
    const rig = makeRig({ playRejects: true });
    expect(() => rig.port.unlock()).not.toThrow();
    await flush();
    expect(rig.revoked).toEqual([rig.created[0]?.url]);
  });

  it('makes no request', () => {
    const rig = makeRig();
    rig.port.unlock();
    expect(rig.fetchCalls).toHaveLength(0);
  });

  it('leaves the element unmuted for the clip that follows', async () => {
    const rig = await fetched();
    rig.port.unlock();
    rig.resolvePlay();
    await flush();
    rig.port.play(handlers().h);
    expect(rig.audio.muted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Nothing stored or logged (US-10.5)
// ---------------------------------------------------------------------------

describe('privacy', () => {
  it('never calls console, whatever happens', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const rig = makeRig({ response: OK_RESPONSE, playRejects: true });
    rig.port.unlock();
    await rig.port.fetch();
    rig.port.play(handlers().h);
    await flush();
    rig.port.stop();
    const failing = makeRig({ response: 'network' });
    await failing.port.fetch();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('keeps no object URL alive after a full play, end and stop', async () => {
    const rig = await fetched();
    rig.port.play(handlers().h);
    rig.resolvePlay();
    await flush();
    rig.audio.onended?.();
    rig.port.stop();
    expect(new Set(rig.revoked)).toEqual(new Set(rig.created.map((c) => c.url)));
    expect(rig.revoked).toHaveLength(rig.created.length);
  });
});
