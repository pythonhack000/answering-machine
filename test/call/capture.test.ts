import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createCapture } from '../../src/call/audio/capture';
import type { Capture, CaptureEnv } from '../../src/call/audio/capture';
import { RELEASE_TAIL_MS } from '../../src/call/constants';
import { RUNS } from '../core/helpers/fc-runs';

// US-05.4, US-12.3, US-13.2, US-13.4, US-16.6, open point C-13 (MIC_STRATEGY 'hold').
//
// Contract assumed for P73 (design 8.2). The browser is reached only through
// `CaptureEnv`, so nothing here touches a real microphone:
//   getUserMedia()        resolves a stream with getAudioTracks() / getTracks(), or rejects
//   createRecorder(stream) returns a recorder: state, mimeType, start(), stop(),
//                          addEventListener('dataavailable' | 'stop' | 'error', fn)
//   mime                  the MIME type chosen by pickMime, used when recorder.mimeType is empty
//   delay(ms)             resolves after ms (the release tail)

class FakeTrack {
  enabled = true;
  stopCount = 0;
  readonly enabledHistory: boolean[] = [];

  stop(): void {
    this.stopCount += 1;
  }
}

class FakeStream {
  constructor(readonly tracks: readonly FakeTrack[]) {}

  getAudioTracks(): FakeTrack[] {
    return [...this.tracks];
  }

  getTracks(): FakeTrack[] {
    return [...this.tracks];
  }
}

type Listener = (e: { data: Blob }) => void;

class FakeRecorder {
  state: 'inactive' | 'recording' = 'inactive';
  startCount = 0;
  stopCount = 0;
  private readonly listeners = new Map<string, Listener[]>();

  constructor(
    readonly mimeType: string,
    private readonly dataOnStop: readonly Blob[],
    private readonly throwOnStart: boolean,
  ) {}

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    this.listeners.set(
      type,
      list.filter((f) => f !== fn),
    );
  }

  start(): void {
    if (this.throwOnStart) throw new Error('start failed');
    this.startCount += 1;
    this.state = 'recording';
  }

  stop(): void {
    if (this.state === 'inactive') return;
    this.stopCount += 1;
    this.state = 'inactive';
    // Real recorders emit dataavailable and then stop, asynchronously.
    queueMicrotask(() => {
      for (const data of this.dataOnStop) {
        for (const fn of this.listeners.get('dataavailable') ?? []) fn({ data });
      }
      for (const fn of this.listeners.get('stop') ?? []) fn({ data: new Blob([]) });
    });
  }
}

interface Rig {
  readonly env: CaptureEnv;
  readonly capture: Capture;
  readonly tracks: readonly FakeTrack[];
  readonly recorders: FakeRecorder[];
  readonly delays: number[];
  /** Data the next recorder will emit when it stops. */
  setData(blobs: readonly Blob[]): void;
  setRecorderMime(mime: string): void;
  failNextStart(): void;
  releaseDelays(): void;
}

interface RigOptions {
  readonly trackCount?: number;
  readonly rejectWith?: unknown;
  readonly holdDelay?: boolean;
}

const FALLBACK_MIME = 'audio/webm;codecs=opus';

function makeRig(opts: RigOptions = {}): Rig {
  const tracks = Array.from({ length: opts.trackCount ?? 2 }, () => new FakeTrack());
  const stream = new FakeStream(tracks);
  const recorders: FakeRecorder[] = [];
  const delays: number[] = [];
  const pending: Array<() => void> = [];
  let data: readonly Blob[] = [new Blob([new Uint8Array([1, 2, 3, 4])])];
  let recorderMime = 'audio/webm;codecs=opus';
  let failStart = false;

  const env = {
    getUserMedia: (): Promise<FakeStream> =>
      opts.rejectWith === undefined ? Promise.resolve(stream) : Promise.reject(opts.rejectWith),
    createRecorder: (_s: FakeStream): FakeRecorder => {
      const r = new FakeRecorder(recorderMime, data, failStart);
      failStart = false;
      recorders.push(r);
      return r;
    },
    mime: FALLBACK_MIME,
    delay: (ms: number): Promise<void> => {
      delays.push(ms);
      if (opts.holdDelay !== true) return Promise.resolve();
      return new Promise<void>((resolve) => {
        pending.push(resolve);
      });
    },
  } as unknown as CaptureEnv;

  return {
    env,
    capture: createCapture(env),
    tracks,
    recorders,
    delays,
    setData: (blobs) => {
      data = blobs;
    },
    setRecorderMime: (m) => {
      recorderMime = m;
    },
    failNextStart: () => {
      failStart = true;
    },
    releaseDelays: () => {
      for (const f of pending.splice(0)) f();
    },
  };
}

function namedError(name: string): Error {
  const e = new Error(name);
  e.name = name;
  return e;
}

const bytes = (n: number): Blob => new Blob([new Uint8Array(n)]);

describe('acquire', () => {
  it('returns granted and leaves every track disabled', async () => {
    const rig = makeRig({ trackCount: 3 });
    expect(await rig.capture.acquire()).toBe('granted');
    expect(rig.tracks.map((t) => t.enabled)).toEqual([false, false, false]);
  });

  it('maps NotAllowedError to denied', async () => {
    const rig = makeRig({ rejectWith: namedError('NotAllowedError') });
    expect(await rig.capture.acquire()).toBe('denied');
  });

  it('maps SecurityError to denied', async () => {
    const rig = makeRig({ rejectWith: namedError('SecurityError') });
    expect(await rig.capture.acquire()).toBe('denied');
  });

  it.each(['NotFoundError', 'NotReadableError', 'OverconstrainedError', 'AbortError', 'TypeError'])(
    'maps %s to unavailable',
    async (name) => {
      const rig = makeRig({ rejectWith: namedError(name) });
      expect(await rig.capture.acquire()).toBe('unavailable');
    },
  );

  it('maps a rejection that is not an Error to unavailable', async () => {
    for (const value of ['boom', 42, null, { name: 'NotAllowedErrorish' }]) {
      const rig = makeRig({ rejectWith: value });
      expect(await rig.capture.acquire()).toBe('unavailable');
    }
  });

  it('disables a track that arrives enabled, for every track', async () => {
    const rig = makeRig({ trackCount: 2 });
    for (const t of rig.tracks) t.enabled = true;
    await rig.capture.acquire();
    expect(rig.tracks.every((t) => !t.enabled)).toBe(true);
  });

  it('stops no track while acquiring', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([0, 0]);
  });
});

describe('begin', () => {
  it('returns false before acquire and starts no recorder', () => {
    const rig = makeRig();
    expect(rig.capture.begin()).toBe(false);
    expect(rig.recorders).toHaveLength(0);
  });

  it('enables every track and starts a recorder', async () => {
    const rig = makeRig({ trackCount: 2 });
    await rig.capture.acquire();
    expect(rig.capture.begin()).toBe(true);
    expect(rig.tracks.map((t) => t.enabled)).toEqual([true, true]);
    expect(rig.recorders).toHaveLength(1);
    expect(rig.recorders[0]?.state).toBe('recording');
  });

  it('starts a new recorder on every begin and never reuses one', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    for (let i = 0; i < 3; i += 1) {
      expect(rig.capture.begin()).toBe(true);
      await rig.capture.end();
    }
    expect(rig.recorders).toHaveLength(3);
    expect(new Set(rig.recorders).size).toBe(3);
    expect(rig.recorders.every((r) => r.startCount === 1)).toBe(true);
  });

  it('keeps the same tracks between holds (the stream is acquired once)', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.begin();
    await rig.capture.end();
    rig.capture.begin();
    await rig.capture.end();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([0, 0]);
  });

  it('returns false and leaves tracks disabled when the recorder cannot start', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.failNextStart();
    expect(rig.capture.begin()).toBe(false);
    expect(rig.tracks.every((t) => !t.enabled)).toBe(true);
  });

  it('returns false when createRecorder throws', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    const throwing = createCapture({
      ...rig.env,
      createRecorder: () => {
        throw new Error('no recorder');
      },
    });
    await throwing.acquire();
    expect(throwing.begin()).toBe(false);
  });
});

describe('end', () => {
  it('waits RELEASE_TAIL_MS before it stops the recorder', async () => {
    const rig = makeRig({ holdDelay: true });
    await rig.capture.acquire();
    rig.capture.begin();
    const pending = rig.capture.end();
    await Promise.resolve();
    expect(rig.delays).toEqual([RELEASE_TAIL_MS]);
    expect(rig.recorders[0]?.stopCount).toBe(0);
    expect(rig.recorders[0]?.state).toBe('recording');
    rig.releaseDelays();
    const result = await pending;
    expect(rig.recorders[0]?.stopCount).toBe(1);
    expect(result.ok).toBe(true);
  });

  it('builds one Blob with the recorder type from all chunks', async () => {
    const rig = makeRig();
    rig.setRecorderMime('audio/mp4');
    rig.setData([bytes(3), bytes(5)]);
    await rig.capture.acquire();
    rig.capture.begin();
    const result = await rig.capture.end();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.blob.type).toBe('audio/mp4');
      expect(result.blob.size).toBe(8);
    }
  });

  it('falls back to the picked MIME type when the recorder reports none', async () => {
    const rig = makeRig();
    rig.setRecorderMime('');
    await rig.capture.acquire();
    rig.capture.begin();
    const result = await rig.capture.end();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.blob.type).toBe(FALLBACK_MIME);
  });

  it('disables every track after the recording', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.begin();
    expect(rig.tracks.every((t) => t.enabled)).toBe(true);
    await rig.capture.end();
    expect(rig.tracks.every((t) => !t.enabled)).toBe(true);
  });

  it('does not stop any track', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.begin();
    await rig.capture.end();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([0, 0]);
  });

  it('gives { ok: false } for an empty recording', async () => {
    const rig = makeRig();
    rig.setData([]);
    await rig.capture.acquire();
    rig.capture.begin();
    expect(await rig.capture.end()).toEqual({ ok: false });
  });

  it('gives { ok: false } when every chunk is zero bytes', async () => {
    const rig = makeRig();
    rig.setData([bytes(0), bytes(0)]);
    await rig.capture.acquire();
    rig.capture.begin();
    expect(await rig.capture.end()).toEqual({ ok: false });
  });

  it('gives { ok: false } when there is no recording', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    expect(await rig.capture.end()).toEqual({ ok: false });
  });

  it('drops the chunks, so the next recording holds only its own audio', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.setData([bytes(7)]);
    rig.capture.begin();
    await rig.capture.end();
    rig.setData([bytes(2)]);
    rig.capture.begin();
    const second = await rig.capture.end();
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.blob.size).toBe(2);
  });

  it('gives { ok: false } the second time it is called for one recording', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.begin();
    expect((await rig.capture.end()).ok).toBe(true);
    expect(await rig.capture.end()).toEqual({ ok: false });
  });
});

describe('discard', () => {
  it('stops the recorder and disables the tracks', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.begin();
    rig.capture.discard();
    expect(rig.recorders[0]?.state).toBe('inactive');
    expect(rig.tracks.every((t) => !t.enabled)).toBe(true);
  });

  it('does not stop any track', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.begin();
    rig.capture.discard();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([0, 0]);
  });

  it('drops the chunks without a result, so they never reach the next recording', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.setData([bytes(9)]);
    rig.capture.begin();
    rig.capture.discard();
    await Promise.resolve();
    await Promise.resolve();
    rig.setData([bytes(2)]);
    rig.capture.begin();
    const result = await rig.capture.end();
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.blob.size).toBe(2);
  });

  it('is harmless with no recording', async () => {
    const rig = makeRig();
    expect(() => rig.capture.discard()).not.toThrow();
    await rig.capture.acquire();
    expect(() => rig.capture.discard()).not.toThrow();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([0, 0]);
  });
});

describe('release', () => {
  it('stops each track exactly once', async () => {
    const rig = makeRig({ trackCount: 3 });
    await rig.capture.acquire();
    rig.capture.release();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([1, 1, 1]);
  });

  it('does nothing the second time', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.release();
    rig.capture.release();
    rig.capture.release();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([1, 1]);
  });

  it('stops a recorder that is still running', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.begin();
    rig.capture.release();
    expect(rig.recorders[0]?.state).toBe('inactive');
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([1, 1]);
  });

  it('does nothing and does not throw before acquire', () => {
    const rig = makeRig();
    expect(() => rig.capture.release()).not.toThrow();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([0, 0]);
  });

  it('makes begin return false afterwards', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.release();
    expect(rig.capture.begin()).toBe(false);
    expect(rig.recorders).toHaveLength(0);
  });

  it('gives { ok: false } from end afterwards', async () => {
    const rig = makeRig();
    await rig.capture.acquire();
    rig.capture.begin();
    rig.capture.release();
    expect(await rig.capture.end()).toEqual({ ok: false });
  });

  it('does not stop tracks after a denied acquire (there are none)', async () => {
    const rig = makeRig({ rejectWith: namedError('NotAllowedError') });
    await rig.capture.acquire();
    rig.capture.release();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([0, 0]);
  });
});

describe('every end path stops each track once (PW-14)', () => {
  type Step = 'begin' | 'end' | 'discard';

  const arbSteps = fc.array(fc.constantFrom<Step>('begin', 'end', 'discard'), { maxLength: 12 });
  const arbReleases = fc.integer({ min: 1, max: 3 });
  const arbTrackCount = fc.integer({ min: 1, max: 3 });

  async function run(capture: Capture, steps: readonly Step[]): Promise<void> {
    for (const s of steps) {
      if (s === 'begin') capture.begin();
      else if (s === 'end') await capture.end();
      else capture.discard();
    }
  }

  it('acquire then release', async () => {
    const rig = makeRig({ trackCount: 2 });
    await rig.capture.acquire();
    rig.capture.release();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([1, 1]);
  });

  it('begin then release', async () => {
    const rig = makeRig({ trackCount: 2 });
    await rig.capture.acquire();
    rig.capture.begin();
    rig.capture.release();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([1, 1]);
  });

  it('discard then release', async () => {
    const rig = makeRig({ trackCount: 2 });
    await rig.capture.acquire();
    rig.capture.begin();
    rig.capture.discard();
    rig.capture.release();
    expect(rig.tracks.map((t) => t.stopCount)).toEqual([1, 1]);
  });

  it('for arbitrary begin, end and discard sequences, release stops each track once however often it is called', async () => {
    await fc.assert(
      fc.asyncProperty(arbTrackCount, arbSteps, arbReleases, async (trackCount, steps, releases) => {
        const rig = makeRig({ trackCount });
        expect(await rig.capture.acquire()).toBe('granted');
        await run(rig.capture, steps);
        for (let i = 0; i < releases; i += 1) rig.capture.release();
        expect(rig.tracks.map((t) => t.stopCount)).toEqual(rig.tracks.map(() => 1));
        expect(rig.tracks.every((t) => !t.enabled)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('for arbitrary sequences, no track is stopped before release', async () => {
    await fc.assert(
      fc.asyncProperty(arbTrackCount, arbSteps, async (trackCount, steps) => {
        const rig = makeRig({ trackCount });
        await rig.capture.acquire();
        await run(rig.capture, steps);
        expect(rig.tracks.every((t) => t.stopCount === 0)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('for arbitrary sequences, tracks are muted whenever no recording is active', async () => {
    await fc.assert(
      fc.asyncProperty(arbTrackCount, arbSteps, async (trackCount, steps) => {
        const rig = makeRig({ trackCount });
        await rig.capture.acquire();
        await run(rig.capture, steps);
        // end and discard both mute. The last step decides whether a hold is open.
        const last = steps[steps.length - 1];
        if (last === 'end' || last === 'discard' || last === undefined) {
          expect(rig.tracks.every((t) => !t.enabled)).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('release without acquire, or after a denied acquire, never throws and stops nothing', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), arbReleases, async (denied, releases) => {
        const rig = makeRig(denied ? { rejectWith: namedError('NotAllowedError') } : {});
        if (denied) await rig.capture.acquire();
        for (let i = 0; i < releases; i += 1) rig.capture.release();
        expect(rig.tracks.every((t) => t.stopCount === 0)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });
});
