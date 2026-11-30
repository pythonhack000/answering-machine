import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTapeSound } from '../../../../src/web/deck/sound/tape-sound';
import { voiceHash } from '../../../../src/shared/voice-hash';

// A fake manifest, empty by default so every other test sees the shipped (empty) behaviour.
// Only the pre-rendered test adds a hash to it.
const { fakeManifest } = vi.hoisted(() => ({ fakeManifest: new Set<string>() }));
vi.mock('../../../../src/shared/voice-manifest', () => ({ PRERENDERED: fakeManifest }));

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
      sound.playScript([{ text: 'hello', lang: 'en-US', role: 'machine' }], { possessed: true, onDone: () => {} });
      sound.stopScript();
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

// playScript. A fake speechSynthesis that records calls and lets the test fire events by hand.

class FakeUtterance {
  lang = '';
  rate = 1;
  pitch = 1;
  voice: FakeVoice | null = null;
  onstart: (() => void) | null = null;
  onend: (() => void) | null = null;
  onerror: ((ev?: { readonly error?: string }) => void) | null = null;

  constructor(readonly text: string) {}
}

interface FakeVoice {
  readonly name: string;
  readonly lang: string;
  readonly localService: boolean;
  readonly default: boolean;
}

function voice(name: string, lang = 'en-US'): FakeVoice {
  return { name, lang, localService: true, default: false };
}

class FakeSynth {
  cancels = 0;
  readonly spoken: FakeUtterance[] = [];

  constructor(private readonly voices: readonly FakeVoice[]) {}

  getVoices(): FakeVoice[] {
    return [...this.voices];
  }

  cancel(): void {
    this.cancels += 1;
  }

  speak(u: FakeUtterance): void {
    this.spoken.push(u);
  }

  last(): FakeUtterance {
    const u = this.spoken[this.spoken.length - 1];
    if (u === undefined) throw new Error('nothing spoken yet');
    return u;
  }

  /** Engine speaks the latest utterance normally. */
  finish(): void {
    const u = this.last();
    u.onstart?.();
    u.onend?.();
  }

  /** Engine ends the latest utterance without ever starting it. */
  endSilently(): void {
    this.last().onend?.();
  }
}

const SAMANTHA = voice('Samantha');
const DANIEL = voice('Daniel');

// playScript waits a short delay after its one cancel before the first line (the module's
// cancel-to-speak gap, 80 ms, not exported). This is comfortably above it and far below the
// per-line watchdog (4 s minimum), so advancing by it never fires a watchdog.
const PAST_CANCEL_GAP_MS = 500;

function scriptRig(voices: readonly FakeVoice[] = [DANIEL, SAMANTHA]): {
  synth: FakeSynth;
  sound: ReturnType<typeof createTapeSound>;
  raw: ReturnType<typeof createTapeSound>;
} {
  const synth = new FakeSynth(voices);
  const win = {
    speechSynthesis: synth,
    SpeechSynthesisUtterance: FakeUtterance,
  } as unknown as Parameters<typeof createTapeSound>[0];
  const raw = createTapeSound(win);
  // Starts the script, then lets the cancel-to-speak delay pass so the first line is spoken.
  const sound: ReturnType<typeof createTapeSound> = {
    ...raw,
    playScript: (lines, opts) => {
      raw.playScript(lines, opts);
      vi.advanceTimersByTime(PAST_CANCEL_GAP_MS);
    },
  };
  return { synth, sound, raw };
}

const SCRIPT = [
  { text: 'Hello. Who is calling?', lang: 'en-US', role: 'machine' },
  { text: 'My name is Aziz.', lang: 'en-US', role: 'caller' },
  { text: 'What is it about?', lang: 'en-US', role: 'machine' },
  { text: 'The car listing.', lang: 'en-US', role: 'caller' },
] as const;

describe('playScript', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('cancels at once but speaks the first line only after the cancel-to-speak delay', () => {
    const { synth, raw } = scriptRig();
    raw.playScript(SCRIPT, { onDone: () => {} });
    expect(synth.cancels).toBe(1);
    expect(synth.spoken).toHaveLength(0);
    vi.advanceTimersByTime(PAST_CANCEL_GAP_MS);
    expect(synth.spoken.map((u) => u.text)).toEqual([SCRIPT[0].text]);
    expect(synth.cancels).toBe(1);
  });

  it('retries a line that errors canceled before start, after a gap, without cancelling again', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT.slice(0, 1), { onDone: () => {} });
    synth.last().onerror?.({ error: 'canceled' });
    expect(synth.spoken).toHaveLength(1);
    vi.advanceTimersByTime(PAST_CANCEL_GAP_MS);
    expect(synth.spoken.map((u) => u.text)).toEqual([SCRIPT[0].text, SCRIPT[0].text]);
    expect(synth.cancels).toBe(1);
  });

  it('cancels once per script, not once per line', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT, { onDone: () => {} });
    expect(synth.cancels).toBe(1);
    for (let i = 0; i < SCRIPT.length; i += 1) synth.finish();
    expect(synth.cancels).toBe(1);
  });

  it('cancels again for a second script, once', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT, { onDone: () => {} });
    sound.playScript(SCRIPT, { onDone: () => {} });
    expect(synth.cancels).toBe(2);
  });

  it('does not cancel when a retry happens', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT.slice(0, 1), { onDone: () => {} });
    synth.endSilently();
    expect(synth.spoken).toHaveLength(2);
    expect(synth.cancels).toBe(1);
  });

  it('speaks every line in order, each after the previous one ends', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT, { onDone: () => {} });
    expect(synth.spoken.map((u) => u.text)).toEqual([SCRIPT[0].text]);
    for (let i = 0; i < SCRIPT.length; i += 1) synth.finish();
    expect(synth.spoken.map((u) => u.text)).toEqual(SCRIPT.map((l) => l.text));
  });

  it('skips blank lines and keeps the order of the rest', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(
      [
        { text: 'One.', lang: 'en-US', role: 'machine' },
        { text: '   ', lang: 'en-US', role: 'caller' },
        { text: 'Two.', lang: 'en-US', role: 'machine' },
      ],
      { onDone: () => {} },
    );
    synth.finish();
    synth.finish();
    expect(synth.spoken.map((u) => u.text)).toEqual(['One.', 'Two.']);
  });

  it('gives machine lines the female local voice and caller lines a different, male one', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT, { onDone: () => {} });
    for (let i = 0; i < SCRIPT.length; i += 1) synth.finish();
    SCRIPT.forEach((line, i) => {
      const used = synth.spoken[i]?.voice;
      expect(used).toBe(line.role === 'machine' ? SAMANTHA : DANIEL);
    });
  });

  it('uses the same voice for the caller as the machine only when no other local voice exists, and lowers the pitch', () => {
    const { synth, sound } = scriptRig([SAMANTHA]);
    sound.playScript(SCRIPT.slice(0, 2), { onDone: () => {} });
    synth.finish();
    synth.finish();
    const [machine, caller] = synth.spoken;
    expect(machine?.voice).toBe(SAMANTHA);
    expect(caller?.voice).toBe(SAMANTHA);
    expect(caller?.pitch).toBeLessThan(machine?.pitch ?? 0);
  });

  it('retries a line that ends without start once, with the engine default voice', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT.slice(0, 2), { onDone: () => {} });
    synth.endSilently();
    expect(synth.spoken).toHaveLength(2);
    expect(synth.spoken[1]?.text).toBe(SCRIPT[0].text);
    expect(synth.spoken[0]?.voice).toBe(SAMANTHA);
    expect(synth.spoken[1]?.voice).toBeNull();
  });

  it('moves on after the retry also fails, so a line is retried only once', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT.slice(0, 2), { onDone: () => {} });
    synth.endSilently();
    synth.endSilently();
    expect(synth.spoken.map((u) => u.text)).toEqual([SCRIPT[0].text, SCRIPT[0].text, SCRIPT[1].text]);
  });

  it('retries on error without start too', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT.slice(0, 1), { onDone: () => {} });
    synth.last().onerror?.();
    expect(synth.spoken).toHaveLength(2);
  });

  it('does not retry a line that started', () => {
    const { synth, sound } = scriptRig();
    sound.playScript(SCRIPT.slice(0, 2), { onDone: () => {} });
    synth.finish();
    expect(synth.spoken.map((u) => u.text)).toEqual([SCRIPT[0].text, SCRIPT[1].text]);
  });

  it('calls onDone once, only after the last line ends', () => {
    const { synth, sound } = scriptRig();
    let done = 0;
    sound.playScript(SCRIPT, { onDone: () => { done += 1; } });
    for (let i = 0; i < SCRIPT.length - 1; i += 1) {
      synth.finish();
      expect(done).toBe(0);
    }
    synth.finish();
    expect(done).toBe(1);
  });

  it('calls onDone after the last line even when that line needed a retry', () => {
    const { synth, sound } = scriptRig();
    let done = 0;
    sound.playScript(SCRIPT.slice(0, 1), { onDone: () => { done += 1; } });
    synth.endSilently();
    expect(done).toBe(0);
    synth.finish();
    expect(done).toBe(1);
  });

  it('calls onDone at once for an empty script, and does not speak', () => {
    const { synth, sound } = scriptRig();
    let done = 0;
    sound.playScript([], { onDone: () => { done += 1; } });
    expect(done).toBe(1);
    expect(synth.spoken).toHaveLength(0);
  });

  it('does not call onDone after stopScript', () => {
    const { synth, sound } = scriptRig();
    let done = 0;
    sound.playScript(SCRIPT.slice(0, 1), { onDone: () => { done += 1; } });
    sound.stopScript();
    synth.finish();
    expect(done).toBe(0);
  });

  it('ignores late events from an earlier script', () => {
    const { synth, sound } = scriptRig();
    let first = 0;
    sound.playScript(SCRIPT.slice(0, 1), { onDone: () => { first += 1; } });
    const stale = synth.last();
    sound.playScript(SCRIPT.slice(0, 1), { onDone: () => {} });
    stale.onstart?.();
    stale.onend?.();
    expect(first).toBe(0);
    expect(synth.spoken).toHaveLength(2);
  });
});

// Neural voice for machine lines. A Russian machine line asks fetchTts first: 200 with a body
// plays the audio element, 204 (or any failure) falls back to the browser voice for that line.

class FakeAudio {
  static readonly instances: FakeAudio[] = [];
  onplaying: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  src = '';
  playbackRate = 1;
  preservesPitch = true;
  plays = 0;

  constructor() {
    FakeAudio.instances.push(this);
  }

  play(): Promise<void> {
    this.plays += 1;
    return Promise.resolve();
  }

  pause(): void {}

  removeAttribute(_name: string): void {
    this.src = '';
  }
}

type TtsReplyFake = { ok: boolean; status: number; blob: () => Promise<Blob> };

function audioReply(): TtsReplyFake {
  return { ok: true, status: 200, blob: () => Promise.resolve(new Blob(['mp3'])) };
}

function noContentReply(): TtsReplyFake {
  return { ok: true, status: 204, blob: () => Promise.resolve(new Blob([])) };
}

function neuralRig(reply: (text: string) => Promise<TtsReplyFake>): {
  synth: FakeSynth;
  sound: ReturnType<typeof createTapeSound>;
  fetchTts: ReturnType<typeof vi.fn>;
} {
  FakeAudio.instances.length = 0;
  const synth = new FakeSynth([DANIEL, SAMANTHA]);
  const fetchTts = vi.fn((text: string, _lang: string, _signal: AbortSignal) => reply(text));
  const win = {
    speechSynthesis: synth,
    SpeechSynthesisUtterance: FakeUtterance,
    Audio: FakeAudio,
    URL: { createObjectURL: () => 'blob:fake', revokeObjectURL: () => {} },
  } as unknown as Parameters<typeof createTapeSound>[0];
  const sound = createTapeSound(win, { fetchTts: fetchTts as unknown as NonNullable<Parameters<typeof createTapeSound>[1]>['fetchTts'] });
  return { synth, sound, fetchTts };
}

const RU_MACHINE = { text: 'Кто звонит?', lang: 'ru-RU', role: 'machine' } as const;

describe('playScript with a neural voice for Russian machine lines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('asks fetchTts first for a Russian machine line, with the ru language and a signal', async () => {
    const { synth, sound, fetchTts } = neuralRig(() => Promise.resolve(audioReply()));
    sound.playScript([RU_MACHINE], { onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(fetchTts).toHaveBeenCalledTimes(1);
    const [text, lang, signal] = fetchTts.mock.calls[0] ?? [];
    expect(text).toBe(RU_MACHINE.text);
    expect(lang).toBe('ru');
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(synth.spoken).toHaveLength(0);
  });

  it('plays the audio on a 200 and does not use the browser voice', async () => {
    const { synth, sound } = neuralRig(() => Promise.resolve(audioReply()));
    sound.playScript([RU_MACHINE], { onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(FakeAudio.instances).toHaveLength(1);
    expect(FakeAudio.instances[0]?.plays).toBe(1);
    expect(FakeAudio.instances[0]?.src).toBe('blob:fake');
    expect(synth.spoken).toHaveLength(0);
  });

  it('calls onDone once when the audio ends', async () => {
    const { sound } = neuralRig(() => Promise.resolve(audioReply()));
    let done = 0;
    sound.playScript([RU_MACHINE], { onDone: () => { done += 1; } });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(done).toBe(0);
    FakeAudio.instances[0]?.onplaying?.();
    FakeAudio.instances[0]?.onended?.();
    expect(done).toBe(1);
  });

  it('slows a possessed neural line', async () => {
    const { sound } = neuralRig(() => Promise.resolve(audioReply()));
    sound.playScript([RU_MACHINE], { possessed: true, onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(FakeAudio.instances[0]?.playbackRate).toBeLessThan(1);
    expect(FakeAudio.instances[0]?.preservesPitch).toBe(false);
  });

  it('falls back to the browser voice for the same line on a 204, and plays no audio', async () => {
    const { synth, sound, fetchTts } = neuralRig(() => Promise.resolve(noContentReply()));
    sound.playScript([RU_MACHINE], { onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(fetchTts).toHaveBeenCalledTimes(1);
    expect(synth.spoken.map((u) => u.text)).toEqual([RU_MACHINE.text]);
    expect(synth.last().lang.toLowerCase().startsWith('ru')).toBe(true);
    expect(FakeAudio.instances.every((a) => a.plays === 0)).toBe(true);
  });

  it('after a 204 fallback, the line ends normally and onDone is called once', async () => {
    const { synth, sound } = neuralRig(() => Promise.resolve(noContentReply()));
    let done = 0;
    sound.playScript([RU_MACHINE], { onDone: () => { done += 1; } });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    synth.finish();
    expect(done).toBe(1);
  });

  it('falls back to the browser voice when fetchTts rejects', async () => {
    const { synth, sound } = neuralRig(() => Promise.reject(new Error('network')));
    sound.playScript([RU_MACHINE], { onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(synth.spoken.map((u) => u.text)).toEqual([RU_MACHINE.text]);
  });

  it('falls back when the reply is a 200 with an empty body', async () => {
    const { synth, sound } = neuralRig(() => Promise.resolve({ ...noContentReply(), status: 200 }));
    sound.playScript([RU_MACHINE], { onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(synth.spoken.map((u) => u.text)).toEqual([RU_MACHINE.text]);
  });

  it('never sends caller lines to fetchTts', async () => {
    const { synth, sound, fetchTts } = neuralRig(() => Promise.resolve(audioReply()));
    sound.playScript([{ text: 'Меня зовут Азиз.', lang: 'ru-RU', role: 'caller' }], { onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(fetchTts).not.toHaveBeenCalled();
    expect(synth.spoken).toHaveLength(1);
  });

  it('keeps a Russian machine line with a digit in the browser voice', async () => {
    const { synth, sound, fetchTts } = neuralRig(() => Promise.resolve(audioReply()));
    sound.playScript([{ text: 'Я услышал: 5 5 5. Верно?', lang: 'ru-RU', role: 'machine' }], { onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(fetchTts).not.toHaveBeenCalled();
    expect(synth.spoken).toHaveLength(1);
  });

  it('mixes sources in order: audio for a 200 line, browser voice after a 204 line', async () => {
    const second = { text: 'О чём речь?', lang: 'ru-RU', role: 'machine' } as const;
    // Lines may be fetched ahead of time, so the answer follows the text, not the call order.
    const { synth, sound, fetchTts } = neuralRig((text: string) =>
      Promise.resolve(text === second.text ? noContentReply() : audioReply()),
    );
    sound.playScript([RU_MACHINE, second], { onDone: () => {} });
    await vi.advanceTimersByTimeAsync(PAST_CANCEL_GAP_MS);
    expect(synth.spoken).toHaveLength(0);
    FakeAudio.instances[0]?.onplaying?.();
    FakeAudio.instances[0]?.onended?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchTts).toHaveBeenCalledTimes(2);
    expect(synth.spoken.map((u) => u.text)).toEqual([second.text]);
  });
});

describe('playScript with a pre-rendered machine line', () => {
  const EN_MACHINE = { text: 'Who is calling, please?', lang: 'en-US', role: 'machine' } as const;

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    fakeManifest.clear();
    vi.useRealTimers();
  });

  it('plays the /voice/ file for a line in the manifest and never calls fetchTts', async () => {
    const hash = await voiceHash('en', EN_MACHINE.text);
    fakeManifest.add(hash);
    const { synth, sound, fetchTts } = neuralRig(() => Promise.resolve(audioReply()));
    sound.playScript([EN_MACHINE], { onDone: () => {} });
    vi.advanceTimersByTime(PAST_CANCEL_GAP_MS);
    // The digest finishes outside the fake clock, so wait on the real event loop.
    await vi.waitFor(() => {
      expect(FakeAudio.instances[0]?.plays).toBe(1);
    });
    expect(FakeAudio.instances[0]?.src).toBe(`/voice/${hash}.mp3`);
    expect(fetchTts).not.toHaveBeenCalled();
    expect(synth.spoken).toHaveLength(0);
  });
});
