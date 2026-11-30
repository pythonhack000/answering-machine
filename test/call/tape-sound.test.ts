import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { createTapeSound } from '../../src/call/audio/tape-sound';
import type { SoundEnv, TapeSound } from '../../src/call/audio/tape-sound';
import { BEEP_HZ, BEEP_MS } from '../../src/call/constants';
import { RUNS } from '../core/helpers/fc-runs';

// US-11.1 to 11.10. A recording fake of the Web Audio graph. It records what the
// module builds and never makes a sound.

class FakeParam {
  readonly seen: number[] = [];
  cancels = 0;
  private current: number;

  constructor(initial: number) {
    this.current = initial;
  }

  get value(): number {
    return this.current;
  }

  set value(v: number) {
    this.current = v;
    this.seen.push(v);
  }

  setValueAtTime(v: number, _t: number): FakeParam {
    this.current = v;
    this.seen.push(v);
    return this;
  }

  exponentialRampToValueAtTime(v: number, _t: number): FakeParam {
    this.seen.push(v);
    return this;
  }

  cancelScheduledValues(_t: number): FakeParam {
    this.cancels += 1;
    return this;
  }

  peak(): number {
    return this.seen.length === 0 ? 0 : Math.max(...this.seen);
  }
}

type NodeKind = 'gain' | 'osc' | 'bufsrc' | 'filter';

class FakeBuffer {
  readonly data: Float32Array;

  constructor(length: number) {
    this.data = new Float32Array(length);
  }

  getChannelData(_channel: number): Float32Array {
    return this.data;
  }
}

class FakeNode {
  readonly outputs: unknown[] = [];
  readonly started: number[] = [];
  readonly stopped: number[] = [];
  type = 'sine';
  loop = false;
  buffer: FakeBuffer | null = null;
  readonly frequency = new FakeParam(440);
  readonly gain = new FakeParam(1);

  constructor(
    readonly kind: NodeKind,
    private readonly ctx: FakeContext,
  ) {}

  connect<T>(target: T): T {
    this.ctx.guard('connect');
    this.outputs.push(target);
    return target;
  }

  disconnect(): void {
    this.ctx.guard('disconnect');
  }

  start(t?: number): void {
    this.ctx.guard('start');
    this.started.push(t ?? this.ctx.currentTime);
  }

  stop(t?: number): void {
    this.ctx.guard('stop');
    this.stopped.push(t ?? this.ctx.currentTime);
  }
}

class FakeContext {
  state: 'suspended' | 'running' | 'closed' = 'suspended';
  readonly currentTime = 10;
  readonly sampleRate = 8000;
  readonly destination = { kind: 'destination' };
  readonly nodes: FakeNode[] = [];
  readonly buffers: FakeBuffer[] = [];
  resumes = 0;
  closes = 0;

  constructor(private readonly failOn: ReadonlySet<string>) {}

  guard(method: string): void {
    if (this.failOn.has(method)) throw new Error(`fake failure in ${method}`);
  }

  private make(kind: NodeKind, method: string): FakeNode {
    this.guard(method);
    const node = new FakeNode(kind, this);
    this.nodes.push(node);
    return node;
  }

  createGain(): FakeNode {
    return this.make('gain', 'createGain');
  }

  createOscillator(): FakeNode {
    return this.make('osc', 'createOscillator');
  }

  createBufferSource(): FakeNode {
    return this.make('bufsrc', 'createBufferSource');
  }

  createBiquadFilter(): FakeNode {
    return this.make('filter', 'createBiquadFilter');
  }

  createBuffer(_channels: number, length: number, _rate: number): FakeBuffer {
    this.guard('createBuffer');
    const buffer = new FakeBuffer(length);
    this.buffers.push(buffer);
    return buffer;
  }

  resume(): Promise<void> {
    this.guard('resume');
    this.state = 'running';
    this.resumes += 1;
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.guard('close');
    this.state = 'closed';
    this.closes += 1;
    return Promise.resolve();
  }
}

interface Rig {
  readonly env: SoundEnv;
  readonly contexts: FakeContext[];
  readonly randomCalls: () => number;
}

function makeRig(opts: { failOn?: readonly string[]; ctorThrows?: boolean } = {}): Rig {
  const contexts: FakeContext[] = [];
  const failOn = new Set(opts.failOn ?? []);
  class Ctor {
    constructor() {
      if (opts.ctorThrows === true) throw new Error('no audio');
      const ctx = new FakeContext(failOn);
      contexts.push(ctx);
      return ctx as unknown as Ctor;
    }
  }
  let calls = 0;
  const random = (): number => {
    const v = (calls % 100) / 100;
    calls += 1;
    return v;
  };
  return {
    env: { AudioContextCtor: Ctor as unknown as new () => AudioContext, random },
    contexts,
    randomCalls: () => calls,
  };
}

function only<T>(items: readonly T[]): T {
  const first = items[0];
  if (items.length !== 1 || first === undefined) throw new Error(`expected exactly one item, got ${items.length}`);
  return first;
}

function ready(opts: Parameters<typeof makeRig>[0] = {}): { rig: Rig; sound: TapeSound; ctx: FakeContext } {
  const rig = makeRig(opts);
  const sound = createTapeSound(rig.env);
  sound.unlock();
  return { rig, sound, ctx: only(rig.contexts) };
}

function newNodes(ctx: FakeContext, before: number): FakeNode[] {
  return ctx.nodes.slice(before);
}

describe('before unlock and without Web Audio', () => {
  it('makes no context and no sound before unlock, and beep returns 0', () => {
    const rig = makeRig();
    const sound = createTapeSound(rig.env);
    expect(() => {
      sound.clunk();
      sound.startHiss(false);
      sound.startHiss(true);
      sound.stopHiss();
      sound.dispose();
    }).not.toThrow();
    expect(sound.beep()).toBe(0);
    expect(rig.contexts).toHaveLength(0);
  });

  it('stays silent when the constructor is null', () => {
    const sound = createTapeSound({ AudioContextCtor: null, random: () => 0.5 });
    expect(() => {
      sound.unlock();
      sound.clunk();
      sound.startHiss(true);
      sound.stopHiss();
      sound.dispose();
    }).not.toThrow();
    expect(sound.beep()).toBe(0);
  });

  it('stays silent when the constructor throws', () => {
    const rig = makeRig({ ctorThrows: true });
    const sound = createTapeSound(rig.env);
    expect(() => sound.unlock()).not.toThrow();
    expect(() => {
      sound.clunk();
      sound.startHiss(false);
      sound.stopHiss();
    }).not.toThrow();
    expect(sound.beep()).toBe(0);
  });
});

describe('unlock', () => {
  it('creates one context, resumes it, and creates one master gain at 0.7 on the destination', () => {
    const { ctx } = ready();
    expect(ctx.resumes).toBeGreaterThanOrEqual(1);
    const masters = ctx.nodes.filter((n) => n.kind === 'gain' && n.outputs.includes(ctx.destination));
    expect(only(masters).gain.peak()).toBeCloseTo(0.7, 10);
  });

  it('creates one two-second noise buffer', () => {
    const { ctx } = ready();
    const buffer = only(ctx.buffers);
    expect(buffer.data.length).toBe(ctx.sampleRate * 2);
  });

  it('is idempotent: a second unlock keeps one context, one master gain and one buffer', () => {
    const { rig, sound, ctx } = ready();
    sound.unlock();
    sound.unlock();
    expect(rig.contexts).toHaveLength(1);
    expect(ctx.buffers).toHaveLength(1);
    const masters = ctx.nodes.filter((n) => n.kind === 'gain' && n.outputs.includes(ctx.destination));
    expect(masters).toHaveLength(1);
  });

  it('fills the noise from the injected random and never uses Math.random', () => {
    const spy = vi.spyOn(Math, 'random');
    try {
      const { rig, sound, ctx } = ready();
      sound.clunk();
      sound.startHiss(false);
      expect(rig.randomCalls()).toBeGreaterThan(0);
      const buffer = only(ctx.buffers);
      expect(buffer.data[0]).toBeCloseTo(-1, 6);
      expect(buffer.data[1]).toBeCloseTo(-0.98, 6);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('clunk', () => {
  it('plays two filtered noise ticks from the shared buffer without creating more buffers', () => {
    const { sound, ctx } = ready();
    const shared = only(ctx.buffers);
    const before = ctx.nodes.length;
    sound.clunk();
    sound.clunk();
    const made = newNodes(ctx, before);
    const sources = made.filter((n) => n.kind === 'bufsrc');
    expect(sources).toHaveLength(4);
    for (const s of sources) {
      expect(s.buffer).toBe(shared);
      expect(s.started).toHaveLength(1);
    }
    expect(made.filter((n) => n.kind === 'filter' && n.type === 'bandpass')).toHaveLength(4);
    expect(ctx.buffers).toHaveLength(1);
  });
});

describe('beep', () => {
  it('is a 1 kHz sine of BEEP_MS at gain 0.18 and returns BEEP_MS', () => {
    const { sound, ctx } = ready();
    const before = ctx.nodes.length;
    expect(sound.beep()).toBe(BEEP_MS);
    const made = newNodes(ctx, before);
    const osc = only(made.filter((n) => n.kind === 'osc'));
    expect(osc.type).toBe('sine');
    expect(osc.frequency.value).toBe(BEEP_HZ);
    expect(osc.started).toHaveLength(1);
    const stop = osc.stopped[0];
    const start = osc.started[0];
    if (stop === undefined || start === undefined) throw new Error('beep oscillator was not started and stopped');
    expect((stop - start) * 1000).toBeGreaterThanOrEqual(BEEP_MS);
    const gain = only(made.filter((n) => n.kind === 'gain'));
    expect(gain.gain.peak()).toBeCloseTo(0.18, 10);
    expect(ctx.buffers).toHaveLength(1);
  });
});

describe('hiss', () => {
  it('startHiss(false) loops the shared noise through a high-pass filter at gain 0.035 with no drone', () => {
    const { sound, ctx } = ready();
    const shared = only(ctx.buffers);
    const before = ctx.nodes.length;
    sound.startHiss(false);
    const made = newNodes(ctx, before);
    const src = only(made.filter((n) => n.kind === 'bufsrc'));
    expect(src.loop).toBe(true);
    expect(src.buffer).toBe(shared);
    expect(src.started).toHaveLength(1);
    expect(only(made.filter((n) => n.kind === 'filter')).type).toBe('highpass');
    expect(only(made.filter((n) => n.kind === 'gain')).gain.peak()).toBeCloseTo(0.035, 10);
    expect(made.filter((n) => n.kind === 'osc')).toHaveLength(0);
    expect(ctx.buffers).toHaveLength(1);
  });

  it('startHiss(true) adds the louder hiss, a 55 Hz sawtooth drone and a 0.7 Hz wobble of depth 9', () => {
    const { sound, ctx } = ready();
    const before = ctx.nodes.length;
    sound.startHiss(true);
    const made = newNodes(ctx, before);
    const gains = made.filter((n) => n.kind === 'gain');
    const peaks = gains.map((g) => g.gain.peak());
    expect(peaks).toContain(0.08);
    expect(peaks).toContain(9);
    expect(peaks).toContain(0.05);

    const oscs = made.filter((n) => n.kind === 'osc');
    expect(oscs).toHaveLength(2);
    const drone = oscs.find((o) => o.type === 'sawtooth');
    const lfo = oscs.find((o) => o.type !== 'sawtooth');
    if (drone === undefined || lfo === undefined) throw new Error('drone and lfo are both expected');
    expect(drone.frequency.value).toBe(55);
    expect(lfo.frequency.value).toBe(0.7);
    expect(drone.started).toHaveLength(1);
    expect(lfo.started).toHaveLength(1);

    const depth = gains.find((g) => g.gain.peak() === 9);
    if (depth === undefined) throw new Error('wobble depth gain expected');
    expect(lfo.outputs).toContain(depth);
    expect(depth.outputs).toContain(drone.frequency);
  });

  it('a second startHiss stops the first one', () => {
    const { sound, ctx } = ready();
    const before = ctx.nodes.length;
    sound.startHiss(true);
    const first = newNodes(ctx, before).filter((n) => n.kind === 'bufsrc' || n.kind === 'osc');
    const mid = ctx.nodes.length;
    sound.startHiss(false);
    for (const n of first) expect(n.stopped.length).toBeGreaterThanOrEqual(1);
    const second = newNodes(ctx, mid).filter((n) => n.kind === 'bufsrc' || n.kind === 'osc');
    expect(second.length).toBeGreaterThan(0);
    for (const n of second) expect(n.stopped).toHaveLength(0);
  });

  it('stopHiss stops every part once, and a second stopHiss does nothing more', () => {
    const { sound, ctx } = ready();
    const before = ctx.nodes.length;
    sound.startHiss(true);
    const parts = newNodes(ctx, before).filter((n) => n.kind === 'bufsrc' || n.kind === 'osc');
    sound.stopHiss();
    for (const n of parts) expect(n.stopped).toHaveLength(1);
    sound.stopHiss();
    for (const n of parts) expect(n.stopped).toHaveLength(1);
  });

  it('stopHiss without startHiss does nothing', () => {
    const { sound, ctx } = ready();
    const before = ctx.nodes.length;
    expect(() => sound.stopHiss()).not.toThrow();
    expect(ctx.nodes).toHaveLength(before);
  });
});

describe('dispose and closed contexts', () => {
  it('dispose stops a running hiss and closes the context once', () => {
    const { sound, ctx } = ready();
    const before = ctx.nodes.length;
    sound.startHiss(true);
    const parts = newNodes(ctx, before).filter((n) => n.kind === 'bufsrc' || n.kind === 'osc');
    sound.dispose();
    for (const n of parts) expect(n.stopped.length).toBeGreaterThanOrEqual(1);
    expect(ctx.closes).toBe(1);
    sound.dispose();
    expect(ctx.closes).toBe(1);
  });

  it('every sound method is a harmless no-op after dispose', () => {
    const { sound, ctx } = ready();
    sound.dispose();
    const before = ctx.nodes.length;
    expect(() => {
      sound.clunk();
      sound.startHiss(false);
      sound.startHiss(true);
      sound.stopHiss();
    }).not.toThrow();
    expect(sound.beep()).toBe(0);
    expect(ctx.nodes).toHaveLength(before);
  });

  it('does nothing when the context was closed by the browser', () => {
    const { sound, ctx } = ready();
    ctx.state = 'closed';
    const before = ctx.nodes.length;
    expect(() => {
      sound.clunk();
      sound.startHiss(true);
      sound.stopHiss();
    }).not.toThrow();
    expect(sound.beep()).toBe(0);
    expect(ctx.nodes).toHaveLength(before);
  });
});

describe('a context that throws', () => {
  const methods = [
    'createGain',
    'createOscillator',
    'createBufferSource',
    'createBiquadFilter',
    'createBuffer',
    'resume',
    'close',
    'connect',
    'start',
    'stop',
  ] as const;

  it.each(methods)('survives a failing %s', (method) => {
    const rig = makeRig({ failOn: [method] });
    const sound = createTapeSound(rig.env);
    expect(() => {
      sound.unlock();
      sound.clunk();
      sound.beep();
      sound.startHiss(false);
      sound.startHiss(true);
      sound.stopHiss();
      sound.dispose();
    }).not.toThrow();
  });
});

describe('property: arbitrary call sequences', () => {
  type Op = 'unlock' | 'clunk' | 'beep' | 'hiss' | 'possessed' | 'stop' | 'dispose';
  const arbOps = fc.array(
    fc.constantFrom<Op>('unlock', 'clunk', 'beep', 'hiss', 'possessed', 'stop', 'dispose'),
    { maxLength: 40 },
  );
  const arbFail = fc.subarray([...methodsForProperty()]);

  function methodsForProperty(): readonly string[] {
    return [
      'createGain',
      'createOscillator',
      'createBufferSource',
      'createBiquadFilter',
      'createBuffer',
      'resume',
      'close',
      'connect',
      'start',
      'stop',
    ];
  }

  it('never throws, and beep returns 0 or BEEP_MS, even with a failing context', () => {
    fc.assert(
      fc.property(arbOps, arbFail, fc.boolean(), (ops, failOn, ctorThrows) => {
        const rig = makeRig({ failOn, ctorThrows });
        const sound = createTapeSound(rig.env);
        for (const op of ops) {
          switch (op) {
            case 'unlock':
              sound.unlock();
              break;
            case 'clunk':
              sound.clunk();
              break;
            case 'beep': {
              const ms = sound.beep();
              if (ms !== 0 && ms !== BEEP_MS) throw new Error(`beep returned ${ms}`);
              break;
            }
            case 'hiss':
              sound.startHiss(false);
              break;
            case 'possessed':
              sound.startHiss(true);
              break;
            case 'stop':
              sound.stopHiss();
              break;
            case 'dispose':
              sound.dispose();
              break;
          }
        }
        return true;
      }),
      { numRuns: RUNS },
    );
  });

  it('stopHiss first, and calls after dispose, never throw on a working context', () => {
    fc.assert(
      fc.property(arbOps, (ops) => {
        const rig = makeRig();
        const sound = createTapeSound(rig.env);
        sound.stopHiss();
        for (const op of ops) {
          if (op === 'unlock') sound.unlock();
          else if (op === 'clunk') sound.clunk();
          else if (op === 'beep') sound.beep();
          else if (op === 'hiss') sound.startHiss(false);
          else if (op === 'possessed') sound.startHiss(true);
          else if (op === 'stop') sound.stopHiss();
          else sound.dispose();
        }
        sound.dispose();
        sound.clunk();
        sound.stopHiss();
        return sound.beep() === 0;
      }),
      { numRuns: RUNS },
    );
  });
});
