import { describe, expect, it } from 'vitest';
import { createTapeSound } from '../../../../src/web/deck/sound/tape-sound';

// Requirements 13.2, 13.7, 13.8. A recording fake of the Web Audio graph.
// It records what the module builds and never makes a sound.

class FakeParam {
  value: number;
  readonly seen: number[] = [];

  constructor(initial: number) {
    this.value = initial;
  }

  setValueAtTime(v: number, _t: number): FakeParam {
    this.value = v;
    this.seen.push(v);
    return this;
  }

  exponentialRampToValueAtTime(v: number, _t: number): FakeParam {
    this.seen.push(v);
    return this;
  }

  cancelScheduledValues(_t: number): FakeParam {
    return this;
  }
}

class FakeNode {
  type = 'sine';
  loop = false;
  buffer: unknown = null;
  started = 0;
  stopped = 0;
  readonly frequency = new FakeParam(440);
  readonly gain = new FakeParam(1);

  constructor(readonly kind: 'gain' | 'osc' | 'bufsrc' | 'filter') {}

  connect<T>(target: T): T {
    return target;
  }

  start(_t?: number): void {
    this.started += 1;
  }

  stop(_t?: number): void {
    this.stopped += 1;
  }
}

class FakeContext {
  state = 'running';
  readonly currentTime = 1;
  readonly sampleRate = 8000;
  readonly destination = {};
  readonly nodes: FakeNode[] = [];

  createGain(): FakeNode {
    return this.add('gain');
  }

  createOscillator(): FakeNode {
    return this.add('osc');
  }

  createBufferSource(): FakeNode {
    return this.add('bufsrc');
  }

  createBiquadFilter(): FakeNode {
    return this.add('filter');
  }

  createBuffer(_channels: number, length: number, _rate: number): { getChannelData: () => Float32Array } {
    const data = new Float32Array(length);
    return { getChannelData: () => data };
  }

  resume(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  private add(kind: FakeNode['kind']): FakeNode {
    const node = new FakeNode(kind);
    this.nodes.push(node);
    return node;
  }
}

function makeRig(): { win: Parameters<typeof createTapeSound>[0]; contexts: FakeContext[] } {
  const contexts: FakeContext[] = [];
  class Ctor {
    constructor() {
      const ctx = new FakeContext();
      contexts.push(ctx);
      return ctx as unknown as Ctor;
    }
  }
  const win = { AudioContext: Ctor } as unknown as Parameters<typeof createTapeSound>[0];
  return { win, contexts };
}

describe('gesture gating (13.2)', () => {
  it('creates no AudioContext when the module is created', () => {
    const { win, contexts } = makeRig();
    createTapeSound(win);
    expect(contexts).toHaveLength(0);
  });

  it('creates no AudioContext for stopHiss before any gesture', () => {
    const { win, contexts } = makeRig();
    const sound = createTapeSound(win);
    sound.stopHiss();
    expect(contexts).toHaveLength(0);
  });

  it('creates one AudioContext on the first sound call and reuses it', () => {
    const { win, contexts } = makeRig();
    const sound = createTapeSound(win);
    sound.clunk();
    sound.beep();
    sound.startHiss(false);
    expect(contexts).toHaveLength(1);
  });
});

describe('AudioContext unavailable (13.7)', () => {
  const windows: ReadonlyArray<readonly [string, unknown]> = [
    ['empty window', {}],
    ['AudioContext undefined', { AudioContext: undefined }],
    ['AudioContext and webkitAudioContext undefined', { AudioContext: undefined, webkitAudioContext: undefined }],
  ];

  it.each(windows)('every function is a no-op that does not throw: %s', (_name, win) => {
    const sound = createTapeSound(win as Parameters<typeof createTapeSound>[0]);
    expect(() => {
      sound.clunk();
      sound.beep();
      sound.startHiss(false);
      sound.startHiss(true);
      sound.stopHiss();
      sound.say('hello', { possessed: true, lang: 'en-US' });
      sound.say('hello', {});
    }).not.toThrow();
  });
});

describe('hiss (13.2, 13.8)', () => {
  it('startHiss(false) plays a looping noise source and no drone', () => {
    const { win, contexts } = makeRig();
    const sound = createTapeSound(win);
    sound.startHiss(false);
    const ctx = contexts[0];
    if (ctx === undefined) throw new Error('context expected');
    expect(ctx.nodes.filter((n) => n.kind === 'osc')).toHaveLength(0);
    const sources = ctx.nodes.filter((n) => n.kind === 'bufsrc');
    expect(sources).toHaveLength(1);
    expect(sources[0]?.loop).toBe(true);
    expect(sources[0]?.started).toBe(1);
  });

  it('startHiss(true) starts the possessed drone: a 55 Hz sawtooth and a 0.7 Hz wobble', () => {
    const { win, contexts } = makeRig();
    const sound = createTapeSound(win);
    sound.startHiss(true);
    const ctx = contexts[0];
    if (ctx === undefined) throw new Error('context expected');
    const oscs = ctx.nodes.filter((n) => n.kind === 'osc');
    expect(oscs).toHaveLength(2);
    const drone = oscs.find((o) => o.type === 'sawtooth');
    const lfo = oscs.find((o) => o.type !== 'sawtooth');
    expect(drone?.frequency.value).toBe(55);
    expect(drone?.started).toBe(1);
    expect(lfo?.frequency.value).toBe(0.7);
    expect(lfo?.started).toBe(1);
  });

  it('stopHiss stops every started part, and a second stopHiss does nothing more', () => {
    const { win, contexts } = makeRig();
    const sound = createTapeSound(win);
    sound.startHiss(true);
    sound.stopHiss();
    const ctx = contexts[0];
    if (ctx === undefined) throw new Error('context expected');
    const parts = ctx.nodes.filter((n) => n.kind === 'bufsrc' || n.kind === 'osc');
    expect(parts.length).toBeGreaterThan(0);
    for (const p of parts) expect(p.stopped).toBe(1);
    sound.stopHiss();
    for (const p of parts) expect(p.stopped).toBe(1);
  });
});

describe('no audio file (13.8)', () => {
  it('beep and clunk are built from oscillators and generated noise only', () => {
    const { win, contexts } = makeRig();
    const sound = createTapeSound(win);
    expect(() => {
      sound.beep();
      sound.clunk();
    }).not.toThrow();
    const ctx = contexts[0];
    if (ctx === undefined) throw new Error('context expected');
    expect(ctx.nodes.some((n) => n.kind === 'osc')).toBe(true);
    expect(ctx.nodes.some((n) => n.kind === 'bufsrc')).toBe(true);
  });
});
