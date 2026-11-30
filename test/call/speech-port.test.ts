// P77 (US-09.2, US-09.4, US-09.7, US-09.8, US-05.3). Red until P78 adds src/call/io/speech-port.ts.
//
// Contract assumed for P78. The browser is reached only through `SpeechEnv`, so nothing here
// touches a real `speechSynthesis` or a real timer:
//   createSpeechPort(env: SpeechEnv): SpeechPort      (SpeechPort is in src/call/io/ports.ts)
//   env.synth                 the `speechSynthesis` object: `speaking`, `pending`, `getVoices()`,
//                             `speak(u)`, `cancel()`, `addEventListener('voiceschanged', fn)`,
//                             `removeEventListener('voiceschanged', fn)`
//   env.createUtterance(text) `new SpeechSynthesisUtterance(text)`
//   env.setTimeout(fn, ms) / env.clearTimeout(id)     the VOICES_WAIT_MS wait
// A native voice is `{ name, lang, localService, default }`. The port maps it to `VoiceInfo`
// (`default` becomes `isDefault`) and, on `speak`, sets `utterance.voice` to the native voice
// that matches `plan.voice` by name and lang.

import { describe, expect, it } from 'vitest';
import { VOICES_WAIT_MS } from '../../src/call/constants';
import { createSpeechPort } from '../../src/call/io/speech-port';
import type { SpeechEnv } from '../../src/call/io/speech-port';
import type { SpeechPort } from '../../src/call/io/ports';
import type { UtterancePlan } from '../../src/call/speech/voices';
import { voiceHash } from '../../src/shared/voice-hash';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface NativeVoice {
  readonly name: string;
  readonly lang: string;
  readonly localService: boolean;
  readonly default: boolean;
}

interface FakeUtterance {
  readonly text: string;
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  voice: NativeVoice | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
}

interface Timer {
  readonly id: number;
  readonly ms: number;
  readonly fn: () => void;
  cleared: boolean;
  fired: boolean;
}

interface Rig {
  readonly port: SpeechPort;
  readonly spoken: FakeUtterance[];
  /** Order of `speak` and `cancel` calls on the synth. */
  readonly log: string[];
  readonly timers: Timer[];
  readonly listeners: Set<() => void>;
  readonly audio: FakeAudio;
  setVoices(v: readonly NativeVoice[]): void;
  setBusy(state: { speaking?: boolean; pending?: boolean }): void;
  fireVoicesChanged(): void;
  fireTimer(index: number): void;
}

interface RigOptions {
  readonly voices?: readonly NativeVoice[];
  readonly speaking?: boolean;
  readonly pending?: boolean;
  /** Makes `synth.speak` throw. */
  readonly speakThrows?: boolean;
  /** Turns the neural path on. Without it the env has no `fetchTts` or `createAudio`. */
  readonly neural?: (
    text: string,
    lang: 'en' | 'ru',
    signal: AbortSignal,
  ) => Promise<TtsReplyFake>;
  /** Hashes of the lines that ship as MP3 files. Defaults to an empty manifest. */
  readonly prerendered?: ReadonlySet<string>;
  /** Fetches a shipped file. Receives the URL. */
  readonly voiceFile?: (url: string, signal: AbortSignal) => Promise<TtsReplyFake>;
}

interface TtsReplyFake {
  readonly status: number;
  blob(): Promise<Blob>;
}

interface FakeAudio {
  playbackRate: number;
  onplaying: (() => void) | null;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  readonly blobs: Blob[];
  plays: number;
  stops: number;
  setBlob(blob: Blob): void;
  play(): Promise<void>;
  stop(): void;
}

function makeAudio(): FakeAudio {
  const a: FakeAudio = {
    playbackRate: 1,
    onplaying: null,
    onended: null,
    onerror: null,
    blobs: [],
    plays: 0,
    stops: 0,
    setBlob: (b) => {
      a.blobs.push(b);
    },
    play: () => {
      a.plays += 1;
      return Promise.resolve();
    },
    stop: () => {
      a.stops += 1;
    },
  };
  return a;
}

function makeRig(opts: RigOptions = {}): Rig {
  let voices: readonly NativeVoice[] = opts.voices ?? [];
  let speaking = opts.speaking ?? false;
  let pending = opts.pending ?? false;
  const spoken: FakeUtterance[] = [];
  const log: string[] = [];
  const timers: Timer[] = [];
  const listeners = new Set<() => void>();
  let nextTimer = 1;
  const audio = makeAudio();
  const neuralEnv =
    opts.neural === undefined ? {} : { fetchTts: opts.neural, createAudio: () => audio };
  const fileEnv =
    opts.voiceFile === undefined ? {} : { fetchVoiceFile: opts.voiceFile };

  const env: SpeechEnv = {
    ...neuralEnv,
    ...fileEnv,
    // Empty by default so the generated manifest never changes the older tests.
    prerendered: opts.prerendered ?? new Set<string>(),
    synth: {
      get speaking() {
        return speaking;
      },
      get pending() {
        return pending;
      },
      getVoices: () => voices,
      speak: (u: FakeUtterance) => {
        log.push('speak');
        if (opts.speakThrows === true) throw new Error('speak failed');
        spoken.push(u);
      },
      cancel: () => {
        log.push('cancel');
      },
      addEventListener: (_type: 'voiceschanged', fn: () => void) => {
        listeners.add(fn);
      },
      removeEventListener: (_type: 'voiceschanged', fn: () => void) => {
        listeners.delete(fn);
      },
    },
    createUtterance: (text: string): FakeUtterance => ({
      text,
      lang: '',
      rate: 1,
      pitch: 1,
      volume: 1,
      voice: null,
      onstart: null,
      onend: null,
      onerror: null,
    }),
    setTimeout: (fn: () => void, ms: number) => {
      const t: Timer = { id: nextTimer++, ms, fn, cleared: false, fired: false };
      timers.push(t);
      return t.id;
    },
    clearTimeout: (id: number) => {
      const t = timers.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
  } as unknown as SpeechEnv;

  return {
    port: createSpeechPort(env),
    spoken,
    log,
    timers,
    listeners,
    audio,
    setVoices: (v) => {
      voices = v;
    },
    setBusy: (s) => {
      if (s.speaking !== undefined) speaking = s.speaking;
      if (s.pending !== undefined) pending = s.pending;
    },
    fireVoicesChanged: () => {
      for (const fn of [...listeners]) fn();
    },
    fireTimer: (index) => {
      const t = timers[index];
      if (!t || t.cleared || t.fired) return;
      t.fired = true;
      t.fn();
    },
  };
}

const EN: NativeVoice = { name: 'Alex', lang: 'en-US', localService: true, default: true };
const RU: NativeVoice = { name: 'Milena', lang: 'ru-RU', localService: true, default: false };

function plan(over: Partial<UtterancePlan> = {}): UtterancePlan {
  return {
    text: 'Who is calling, please?',
    bcp47: 'en-US',
    rate: 0.95,
    pitch: 1,
    voice: null,
    ...over,
  };
}

function handlers(): { onEnd: () => void; onError: () => void; ends: number; errors: number } {
  const h = {
    ends: 0,
    errors: 0,
    onEnd: () => {
      h.ends += 1;
    },
    onError: () => {
      h.errors += 1;
    },
  };
  return h;
}

// Lets a pending promise settle without advancing any fake timer.
async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

// ---------------------------------------------------------------------------
// getVoices
// ---------------------------------------------------------------------------

describe('getVoices', () => {
  it('maps native voices to VoiceInfo, with default becoming isDefault', () => {
    const rig = makeRig({ voices: [EN, RU] });
    expect(rig.port.getVoices()).toEqual([
      { name: 'Alex', lang: 'en-US', localService: true, isDefault: true },
      { name: 'Milena', lang: 'ru-RU', localService: true, isDefault: false },
    ]);
  });

  it('is empty before the engine has loaded voices', () => {
    expect(makeRig().port.getVoices()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// whenVoices (US-09.2)
// ---------------------------------------------------------------------------

describe('whenVoices', () => {
  it('resolves at once with a non-empty list', async () => {
    const rig = makeRig({ voices: [EN] });
    const list = await rig.port.whenVoices(VOICES_WAIT_MS);
    expect(list.map((v) => v.name)).toEqual(['Alex']);
  });

  it('resolves on voiceschanged with the list as it is then', async () => {
    const rig = makeRig();
    let result: readonly { name: string }[] | null = null;
    void rig.port.whenVoices(VOICES_WAIT_MS).then((l) => {
      result = l;
    });
    await settle();
    expect(result).toBeNull();

    rig.setVoices([RU]);
    rig.fireVoicesChanged();
    await settle();
    expect(result).not.toBeNull();
    expect((result as unknown as readonly { name: string }[]).map((v) => v.name)).toEqual(['Milena']);
  });

  it('resolves at VOICES_WAIT_MS with the empty list when nothing arrives', async () => {
    const rig = makeRig();
    let result: readonly unknown[] | null = null;
    void rig.port.whenVoices(VOICES_WAIT_MS).then((l) => {
      result = l;
    });
    expect(rig.timers).toHaveLength(1);
    expect(rig.timers[0]?.ms).toBe(VOICES_WAIT_MS);
    await settle();
    expect(result).toBeNull();

    rig.fireTimer(0);
    await settle();
    expect(result).toEqual([]);
  });

  it('uses the timeout value it is given', () => {
    const rig = makeRig();
    void rig.port.whenVoices(250);
    expect(rig.timers[0]?.ms).toBe(250);
  });

  it('clears the timer and the listener once it has resolved', async () => {
    const rig = makeRig();
    const p = rig.port.whenVoices(VOICES_WAIT_MS);
    rig.setVoices([EN]);
    rig.fireVoicesChanged();
    await p;
    expect(rig.timers[0]?.cleared).toBe(true);
    expect(rig.listeners.size).toBe(0);
  });

  it('removes the listener after the timeout too', async () => {
    const rig = makeRig();
    const p = rig.port.whenVoices(VOICES_WAIT_MS);
    rig.fireTimer(0);
    await p;
    expect(rig.listeners.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// speak (US-09.4, US-09.7)
// ---------------------------------------------------------------------------

describe('speak', () => {
  it('builds the utterance from the plan', () => {
    const rig = makeRig({ voices: [EN, RU] });
    rig.port.speak(
      plan({
        text: 'Кто звонит?',
        bcp47: 'ru-RU',
        rate: 0.78,
        pitch: 0.35,
        voice: { name: 'Milena', lang: 'ru-RU', localService: true, isDefault: false },
      }),
      handlers(),
    );
    const u = rig.spoken[0];
    expect(rig.spoken).toHaveLength(1);
    expect(u?.text).toBe('Кто звонит?');
    expect(u?.lang).toBe('ru-RU');
    expect(u?.rate).toBe(0.78);
    expect(u?.pitch).toBe(0.35);
    expect(u?.voice).toBe(RU);
  });

  it('leaves the voice unset when the plan has none (engine default)', () => {
    const rig = makeRig();
    rig.port.speak(plan({ voice: null }), handlers());
    expect(rig.spoken[0]?.voice).toBeNull();
    expect(rig.spoken[0]?.lang).toBe('en-US');
  });

  it('calls onEnd when the utterance ends', () => {
    const rig = makeRig();
    const h = handlers();
    rig.port.speak(plan(), h);
    rig.spoken[0]?.onstart?.();
    rig.spoken[0]?.onend?.();
    expect(h.ends).toBe(1);
    expect(h.errors).toBe(0);
  });

  it('calls onError when the utterance errors, and does not throw', () => {
    const rig = makeRig();
    const h = handlers();
    rig.port.speak(plan(), h);
    rig.spoken[0]?.onstart?.();
    expect(() => rig.spoken[0]?.onerror?.()).not.toThrow();
    expect(h.errors).toBe(1);
    expect(h.ends).toBe(0);
  });

  it('calls onError and does not throw when speechSynthesis.speak throws', () => {
    const rig = makeRig({ speakThrows: true });
    const h = handlers();
    expect(() => rig.port.speak(plan(), h)).not.toThrow();
    expect(h.errors).toBe(1);
    expect(h.ends).toBe(0);
  });

  describe('cancel first only when something is speaking or pending', () => {
    it('does not cancel when the synth is idle', () => {
      const rig = makeRig();
      rig.port.speak(plan(), handlers());
      expect(rig.log).toEqual(['speak']);
    });

    // Replaced on purpose: the line used to be spoken in the same tick as cancel().
    // Chrome kills such a line, so it now starts only after the 80 ms gap timer fires.
    it('cancels first while speaking, and speaks only after the gap', () => {
      const rig = makeRig({ speaking: true });
      rig.port.speak(plan(), handlers());
      expect(rig.log).toEqual(['cancel']);
      fireGap(rig);
      expect(rig.log).toEqual(['cancel', 'speak']);
    });

    it('cancels first while an utterance is pending, and speaks only after the gap', () => {
      const rig = makeRig({ pending: true });
      rig.port.speak(plan(), handlers());
      expect(rig.log).toEqual(['cancel']);
      fireGap(rig);
      expect(rig.log).toEqual(['cancel', 'speak']);
    });

    it('reads the state at each call', () => {
      const rig = makeRig();
      rig.port.speak(plan(), handlers());
      rig.setBusy({ speaking: true });
      rig.port.speak(plan(), handlers());
      rig.setBusy({ speaking: false });
      rig.port.speak(plan(), handlers());
      // The third line replaces the one waiting for the gap, so only it is spoken.
      expect(rig.log).toEqual(['speak', 'cancel', 'speak']);
    });
  });

  // Chrome and Safari can collect an utterance before `onend` fires, so the line never ends.
  // The adapter keeps a module reference until the utterance ends or errors. Nothing in plain
  // Node can observe a reference, so this check needs `node --expose-gc` and is skipped without it.
  it.skipIf(typeof (globalThis as { gc?: unknown }).gc !== 'function')(
    'keeps a reference to the utterance until it ends',
    async () => {
      const gc = (globalThis as unknown as { gc: () => void }).gc;
      const rig = makeRig();
      const h = handlers();
      rig.port.speak(plan(), h);
      const weak = new WeakRef(rig.spoken[0] as FakeUtterance);
      rig.spoken.length = 0; // drop the test's own reference
      await new Promise((r) => setTimeout(r, 0));
      gc();
      expect(weak.deref()).toBeDefined();

      weak.deref()?.onstart?.();
      weak.deref()?.onend?.();
      expect(h.ends).toBe(1);
    },
  );
});

// ---------------------------------------------------------------------------
// retry with a local voice (Chrome network voices end without 'start')
// ---------------------------------------------------------------------------

describe('speak retry when the utterance never starts', () => {
  const NETWORK: NativeVoice = {
    name: 'Google US English',
    lang: 'en-US',
    localService: false,
    default: false,
  };
  const networkInfo = { name: 'Google US English', lang: 'en-US', localService: false, isDefault: false };

  it('retries exactly once with a local voice when it ends without start', () => {
    const rig = makeRig({ voices: [NETWORK, EN] });
    const h = handlers();
    rig.port.speak(plan({ voice: networkInfo }), h);
    expect(rig.spoken[0]?.voice).toBe(NETWORK);

    rig.spoken[0]?.onend?.();
    expect(h.ends).toBe(0);
    expect(h.errors).toBe(0);
    expect(rig.spoken).toHaveLength(2);
    expect(rig.spoken[1]?.text).toBe('Who is calling, please?');
    expect(rig.spoken[1]?.voice).toBe(EN);

    // The retry also ends without start: no third attempt, the line is reported.
    rig.spoken[1]?.onend?.();
    expect(rig.spoken).toHaveLength(2);
    expect(h.ends).toBe(1);
    expect(h.errors).toBe(0);
  });

  it('retries once on an error without start, and reports the retry result', () => {
    const rig = makeRig({ voices: [NETWORK, EN] });
    const h = handlers();
    rig.port.speak(plan({ voice: networkInfo }), h);
    rig.spoken[0]?.onerror?.();
    expect(rig.spoken).toHaveLength(2);
    expect(h.errors).toBe(0);

    rig.spoken[1]?.onerror?.();
    expect(rig.spoken).toHaveLength(2);
    expect(h.errors).toBe(1);
    expect(h.ends).toBe(0);
  });

  it('uses the engine default when no local voice exists', () => {
    const rig = makeRig({ voices: [NETWORK] });
    rig.port.speak(plan({ voice: networkInfo }), handlers());
    rig.spoken[0]?.onend?.();
    expect(rig.spoken).toHaveLength(2);
    expect(rig.spoken[1]?.voice).toBeNull();
  });

  it('reports the retry as spoken when it starts and ends', () => {
    const rig = makeRig({ voices: [NETWORK, EN] });
    const h = handlers();
    rig.port.speak(plan({ voice: networkInfo }), h);
    rig.spoken[0]?.onend?.();
    rig.spoken[1]?.onstart?.();
    rig.spoken[1]?.onend?.();
    expect(h.ends).toBe(1);
    expect(rig.spoken).toHaveLength(2);
  });

  it('does not retry after a normal start then end', () => {
    const rig = makeRig({ voices: [NETWORK, EN] });
    const h = handlers();
    rig.port.speak(plan({ voice: networkInfo }), h);
    rig.spoken[0]?.onstart?.();
    rig.spoken[0]?.onend?.();
    expect(rig.spoken).toHaveLength(1);
    expect(h.ends).toBe(1);
  });

  it('does not retry after cancel()', () => {
    const rig = makeRig({ voices: [NETWORK, EN] });
    const h = handlers();
    rig.port.speak(plan({ voice: networkInfo }), h);
    rig.port.cancel();
    rig.spoken[0]?.onerror?.();
    expect(rig.spoken).toHaveLength(1);
    expect(h.errors).toBe(1);
  });

  it('does not retry a line cut off by the next speak()', () => {
    const rig = makeRig({ voices: [NETWORK, EN] });
    const first = handlers();
    rig.port.speak(plan({ voice: networkInfo }), first);
    rig.setBusy({ speaking: true });
    rig.port.speak(plan({ text: 'Next line.' }), handlers());
    rig.spoken[0]?.onend?.();
    // The first line is over without a retry. Only the next line is spoken, after the gap.
    expect(rig.spoken).toHaveLength(1);
    fireGap(rig);
    expect(rig.spoken).toHaveLength(2);
    expect(rig.spoken[1]?.text).toBe('Next line.');
    expect(first.ends).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// cancel gap, unlock queueing and 'canceled' retries
// ---------------------------------------------------------------------------

const CANCEL_GAP_MS = 80;

/** Index of the newest gap timer that has not fired or been cleared, or -1. */
function gapIndex(rig: Rig): number {
  for (let i = rig.timers.length - 1; i >= 0; i -= 1) {
    const t = rig.timers[i];
    if (t !== undefined && t.ms === CANCEL_GAP_MS && !t.cleared && !t.fired) return i;
  }
  return -1;
}

function fireGap(rig: Rig): void {
  const i = gapIndex(rig);
  expect(i).toBeGreaterThanOrEqual(0);
  rig.fireTimer(i);
}

function failWith(u: FakeUtterance | undefined, error: string): void {
  (u?.onerror as ((ev: { error: string }) => void) | null | undefined)?.({ error });
}

describe('unlock then speak', () => {
  it('queues the line behind the unlock utterance without calling cancel', () => {
    const rig = makeRig();
    rig.port.unlock();
    // The synth now reports the silent unlock utterance as speaking.
    rig.setBusy({ speaking: true });
    rig.port.speak(plan(), handlers());

    expect(rig.log).toEqual(['speak', 'speak']);
    expect(rig.log).not.toContain('cancel');
    expect(rig.spoken).toHaveLength(2);
    expect(rig.spoken[0]?.text).toBe('');
    expect(rig.spoken[1]?.text).toBe('Who is calling, please?');
    expect(gapIndex(rig)).toBe(-1);
  });

  it('queues the line when the unlock utterance is only pending', () => {
    const rig = makeRig();
    rig.port.unlock();
    rig.setBusy({ pending: true });
    rig.port.speak(plan(), handlers());
    expect(rig.log).toEqual(['speak', 'speak']);
  });

  it('cancels again once a real line is in the way', () => {
    const rig = makeRig();
    rig.port.unlock();
    rig.setBusy({ speaking: true });
    rig.port.speak(plan({ text: 'First.' }), handlers());
    rig.port.speak(plan({ text: 'Second.' }), handlers());
    expect(rig.log).toEqual(['speak', 'speak', 'cancel']);
  });
});

describe('speak while a real line is speaking', () => {
  it('cancels, then starts the new line only after the delay', () => {
    const rig = makeRig();
    const first = handlers();
    rig.port.speak(plan({ text: 'First.' }), first);
    rig.spoken[0]?.onstart?.();
    rig.setBusy({ speaking: true });

    const second = handlers();
    rig.port.speak(plan({ text: 'Second.' }), second);

    expect(rig.log).toEqual(['speak', 'cancel']);
    expect(rig.spoken).toHaveLength(1);
    const i = gapIndex(rig);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(rig.timers[i]?.ms).toBe(CANCEL_GAP_MS);

    rig.fireTimer(i);
    expect(rig.log).toEqual(['speak', 'cancel', 'speak']);
    expect(rig.spoken).toHaveLength(2);
    expect(rig.spoken[1]?.text).toBe('Second.');
  });

  it('reports the cancelled first line once and does not retry it', () => {
    const rig = makeRig();
    const first = handlers();
    rig.port.speak(plan({ text: 'First.' }), first);
    rig.spoken[0]?.onstart?.();
    rig.setBusy({ speaking: true });
    rig.port.speak(plan({ text: 'Second.' }), handlers());

    failWith(rig.spoken[0], 'interrupted');
    expect(first.errors).toBe(1);
    expect(first.ends).toBe(0);

    fireGap(rig);
    expect(rig.spoken).toHaveLength(2);
  });

  it('drops a line still waiting for the gap when a newer line arrives, with one onError', () => {
    const rig = makeRig({ speaking: true });
    const waiting = handlers();
    rig.port.speak(plan({ text: 'Waiting.' }), waiting);
    const waitingTimer = gapIndex(rig);

    rig.port.speak(plan({ text: 'Newer.' }), handlers());
    expect(waiting.errors).toBe(1);
    expect(rig.timers[waitingTimer]?.cleared).toBe(true);
  });

  it('cancel() during the gap stops the waiting line from ever being spoken', () => {
    const rig = makeRig({ speaking: true });
    const h = handlers();
    rig.port.speak(plan(), h);
    const i = gapIndex(rig);
    rig.port.cancel();
    expect(h.errors).toBe(1);
    expect(rig.timers[i]?.cleared).toBe(true);
    rig.fireTimer(i);
    expect(rig.spoken).toHaveLength(0);
  });
});

describe("error 'canceled' that we did not cause", () => {
  it('retries the line after the gap and then speaks it', () => {
    const rig = makeRig();
    const h = handlers();
    rig.port.speak(plan(), h);
    failWith(rig.spoken[0], 'canceled');

    // Nothing is reported yet, and the retry waits for the gap.
    expect(h.errors).toBe(0);
    expect(h.ends).toBe(0);
    expect(rig.spoken).toHaveLength(1);
    expect(rig.log).not.toContain('cancel');

    fireGap(rig);
    expect(rig.spoken).toHaveLength(2);
    expect(rig.spoken[1]?.text).toBe('Who is calling, please?');
    expect(rig.log).not.toContain('cancel');

    rig.spoken[1]?.onstart?.();
    rig.spoken[1]?.onend?.();
    expect(h.ends).toBe(1);
    expect(h.errors).toBe(0);
  });

  it('retries first with the same voice, then with the engine default', () => {
    const rig = makeRig({ voices: [EN] });
    const info = { name: 'Alex', lang: 'en-US', localService: true, isDefault: true };
    const h = handlers();
    rig.port.speak(plan({ voice: info }), h);
    expect(rig.spoken[0]?.voice).toBe(EN);

    failWith(rig.spoken[0], 'canceled');
    fireGap(rig);
    expect(rig.spoken[1]?.voice).toBe(EN);

    failWith(rig.spoken[1], 'canceled');
    fireGap(rig);
    expect(rig.spoken).toHaveLength(3);
    expect(rig.spoken[2]?.voice).toBeNull();
    expect(h.errors).toBe(0);
  });

  it('gives up with one onError after two retries', () => {
    const rig = makeRig();
    const h = handlers();
    rig.port.speak(plan(), h);
    failWith(rig.spoken[0], 'canceled');
    fireGap(rig);
    failWith(rig.spoken[1], 'canceled');
    fireGap(rig);
    failWith(rig.spoken[2], 'canceled');

    expect(rig.spoken).toHaveLength(3);
    expect(gapIndex(rig)).toBe(-1);
    expect(h.errors).toBe(1);
    expect(h.ends).toBe(0);
  });

  it('is not retried when our own cancel() caused it', () => {
    const rig = makeRig();
    const h = handlers();
    rig.port.speak(plan(), h);
    rig.port.cancel();
    failWith(rig.spoken[0], 'canceled');
    expect(gapIndex(rig)).toBe(-1);
    expect(rig.spoken).toHaveLength(1);
    expect(h.errors).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// neural English path
// ---------------------------------------------------------------------------

// The neural path awaits fetch, then blob(), then play(). Each await needs a few microtasks.
async function settleNeural(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function okReply(): Promise<TtsReplyFake> {
  return Promise.resolve({ status: 200, blob: () => Promise.resolve(new Blob(['audio'])) });
}

describe('neural English line', () => {
  it('plays audio on a 200 answer and never calls speechSynthesis.speak', async () => {
    const calls: string[] = [];
    const rig = makeRig({
      neural: (text) => {
        calls.push(text);
        return okReply();
      },
    });
    const h = handlers();
    rig.port.speak(plan(), h);
    await settleNeural();

    expect(calls).toEqual(['Who is calling, please?']);
    expect(rig.audio.blobs).toHaveLength(1);
    expect(rig.audio.plays).toBe(1);
    expect(rig.log).not.toContain('speak');
    expect(rig.spoken).toHaveLength(0);

    rig.audio.onplaying?.();
    rig.audio.onended?.();
    expect(h.ends).toBe(1);
    expect(h.errors).toBe(0);
    expect(rig.log).not.toContain('speak');
  });

  it('falls back to speechSynthesis on a 503 answer', async () => {
    const rig = makeRig({
      neural: () => Promise.resolve({ status: 503, blob: () => Promise.resolve(new Blob([])) }),
    });
    const h = handlers();
    rig.port.speak(plan(), h);
    await settleNeural();

    expect(rig.audio.plays).toBe(0);
    expect(rig.log).toContain('speak');
    expect(rig.spoken).toHaveLength(1);
    expect(rig.spoken[0]?.text).toBe('Who is calling, please?');
    expect(rig.spoken[0]?.lang).toBe('en-US');
    // The fallback is silent to the caller of the port: no error yet, the line ends normally.
    expect(h.errors).toBe(0);

    rig.spoken[0]?.onstart?.();
    rig.spoken[0]?.onend?.();
    expect(h.ends).toBe(1);
    expect(h.errors).toBe(0);
  });

  // Replaced on purpose: this test used to assert that a Russian line never calls fetchTts.
  // Every language now asks /api/call/tts first, so the two tests below replace it.
  it('asks fetchTts with lang ru and plays the audio on a 200 answer for a Russian line', async () => {
    const calls: { text: string; lang: string }[] = [];
    const rig = makeRig({
      neural: (text, lang) => {
        calls.push({ text, lang });
        return okReply();
      },
    });
    const h = handlers();
    rig.port.speak(plan({ text: 'Кто звонит?', bcp47: 'ru-RU' }), h);
    await settleNeural();

    expect(calls).toEqual([{ text: 'Кто звонит?', lang: 'ru' }]);
    expect(rig.audio.blobs).toHaveLength(1);
    expect(rig.audio.plays).toBe(1);
    expect(rig.log).not.toContain('speak');
    expect(rig.spoken).toHaveLength(0);

    rig.audio.onplaying?.();
    rig.audio.onended?.();
    expect(h.ends).toBe(1);
    expect(h.errors).toBe(0);
    expect(rig.spoken).toHaveLength(0);
  });

  it('falls back to speechSynthesis on a 204 answer for a Russian line', async () => {
    const calls: string[] = [];
    const rig = makeRig({
      voices: [EN, RU],
      neural: (_text, lang) => {
        calls.push(lang);
        return Promise.resolve({ status: 204, blob: () => Promise.resolve(new Blob([])) });
      },
    });
    const h = handlers();
    rig.port.speak(
      plan({
        text: 'Кто звонит?',
        bcp47: 'ru-RU',
        voice: { name: 'Milena', lang: 'ru-RU', localService: true, isDefault: false },
      }),
      h,
    );
    await settleNeural();

    expect(calls).toEqual(['ru']);
    expect(rig.audio.plays).toBe(0);
    expect(rig.audio.blobs).toHaveLength(0);
    expect(rig.spoken).toHaveLength(1);
    expect(rig.spoken[0]?.text).toBe('Кто звонит?');
    expect(rig.spoken[0]?.lang).toBe('ru-RU');
    expect(rig.spoken[0]?.voice).toBe(RU);
    expect(h.errors).toBe(0);

    rig.spoken[0]?.onstart?.();
    rig.spoken[0]?.onend?.();
    expect(h.ends).toBe(1);
    expect(h.errors).toBe(0);
  });

  it('falls back to speechSynthesis when the Russian request rejects', async () => {
    const rig = makeRig({ neural: () => Promise.reject(new Error('network')) });
    const h = handlers();
    rig.port.speak(plan({ text: 'Кто звонит?', bcp47: 'ru-RU' }), h);
    await settleNeural();

    expect(rig.audio.plays).toBe(0);
    expect(rig.spoken).toHaveLength(1);
    expect(rig.spoken[0]?.lang).toBe('ru-RU');
    expect(h.errors).toBe(0);
  });

  it('waits 4000 ms for an English line and 8000 ms for a Russian line before falling back', () => {
    const pending = (): Promise<TtsReplyFake> => new Promise<TtsReplyFake>(() => undefined);
    const en = makeRig({ neural: pending });
    en.port.speak(plan(), handlers());
    expect(en.timers[0]?.ms).toBe(4000);

    const ru = makeRig({ neural: pending });
    ru.port.speak(plan({ text: 'Кто звонит?', bcp47: 'ru-RU' }), handlers());
    expect(ru.timers[0]?.ms).toBe(8000);

    ru.fireTimer(0);
    expect(ru.spoken).toHaveLength(1);
    expect(ru.spoken[0]?.lang).toBe('ru-RU');
  });

  it('cancel during audio stops it, reports one error and does not fall back', async () => {
    const rig = makeRig({ neural: okReply });
    const h = handlers();
    rig.port.speak(plan(), h);
    await settleNeural();
    rig.audio.onplaying?.();
    expect(rig.audio.plays).toBe(1);

    rig.port.cancel();
    expect(rig.audio.stops).toBeGreaterThanOrEqual(1);
    expect(h.errors).toBe(1);
    expect(h.ends).toBe(0);
    expect(rig.log).toEqual(['cancel']);
    expect(rig.spoken).toHaveLength(0);

    // A late audio callback changes nothing.
    rig.audio.onended?.();
    await settleNeural();
    expect(h.errors).toBe(1);
    expect(h.ends).toBe(0);
    expect(rig.spoken).toHaveLength(0);
  });

  it('cancel while the fetch is still pending does not fall back either', async () => {
    let resolveReply: (r: TtsReplyFake) => void = () => undefined;
    const rig = makeRig({
      neural: () =>
        new Promise<TtsReplyFake>((resolve) => {
          resolveReply = resolve;
        }),
    });
    const h = handlers();
    rig.port.speak(plan(), h);
    rig.port.cancel();
    expect(h.errors).toBe(1);

    resolveReply({ status: 200, blob: () => Promise.resolve(new Blob(['audio'])) });
    await settleNeural();
    expect(rig.audio.plays).toBe(0);
    expect(rig.spoken).toHaveLength(0);
    expect(rig.log).toEqual(['cancel']);
    expect(h.errors).toBe(1);
    expect(h.ends).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// pre-rendered files
// ---------------------------------------------------------------------------

// Hashing is async (Web Crypto), so wait on real macrotasks until the condition holds.
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i += 1) {
    await new Promise((r) => setTimeout(r, 1));
  }
  await settleNeural();
}

describe('pre-rendered line', () => {
  const TEXT = 'Who is calling, please?';

  it('plays /voice/<hash>.mp3 and never calls fetchTts', async () => {
    const hash = await voiceHash('en', TEXT);
    const urls: string[] = [];
    let ttsCalls = 0;
    const rig = makeRig({
      prerendered: new Set([hash]),
      voiceFile: (url) => {
        urls.push(url);
        return okReply();
      },
      neural: () => {
        ttsCalls += 1;
        return okReply();
      },
    });
    const h = handlers();
    rig.port.speak(plan({ text: TEXT }), h);
    await until(() => rig.audio.plays > 0);

    expect(urls).toEqual([`/voice/${hash}.mp3`]);
    expect(ttsCalls).toBe(0);
    expect(rig.audio.blobs).toHaveLength(1);
    expect(rig.audio.plays).toBe(1);
    expect(rig.spoken).toHaveLength(0);

    rig.audio.onplaying?.();
    rig.audio.onended?.();
    expect(h.ends).toBe(1);
    expect(h.errors).toBe(0);
    expect(ttsCalls).toBe(0);
  });

  it('falls back to fetchTts when the shipped file fails', async () => {
    const hash = await voiceHash('en', TEXT);
    const urls: string[] = [];
    const ttsTexts: string[] = [];
    const rig = makeRig({
      prerendered: new Set([hash]),
      voiceFile: (url) => {
        urls.push(url);
        return Promise.resolve({ status: 404, blob: () => Promise.resolve(new Blob([])) });
      },
      neural: (text) => {
        ttsTexts.push(text);
        return okReply();
      },
    });
    const h = handlers();
    rig.port.speak(plan({ text: TEXT }), h);
    await until(() => rig.audio.plays > 0);

    expect(urls).toEqual([`/voice/${hash}.mp3`]);
    expect(ttsTexts).toEqual([TEXT]);
    expect(rig.audio.plays).toBe(1);
    // The server voice took over, not the browser voice.
    expect(rig.spoken).toHaveLength(0);
    expect(h.errors).toBe(0);

    rig.audio.onplaying?.();
    rig.audio.onended?.();
    expect(h.ends).toBe(1);
  });

  it('calls fetchTts as before for a line that is not in the manifest', async () => {
    const other = await voiceHash('en', 'Some other line.');
    const urls: string[] = [];
    const ttsTexts: string[] = [];
    const rig = makeRig({
      prerendered: new Set([other]),
      voiceFile: (url) => {
        urls.push(url);
        return okReply();
      },
      neural: (text) => {
        ttsTexts.push(text);
        return okReply();
      },
    });
    const h = handlers();
    rig.port.speak(plan({ text: TEXT }), h);
    await until(() => rig.audio.plays > 0);

    expect(urls).toEqual([]);
    expect(ttsTexts).toEqual([TEXT]);
    expect(rig.audio.plays).toBe(1);
    expect(rig.spoken).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// unlock (US-05.3)
// ---------------------------------------------------------------------------

describe('unlock', () => {
  it('speaks exactly one empty utterance at zero volume', () => {
    const rig = makeRig();
    rig.port.unlock();
    expect(rig.spoken).toHaveLength(1);
    expect(rig.spoken[0]?.text).toBe('');
    expect(rig.spoken[0]?.volume).toBe(0);
  });

  it('cancels nothing, even while the synth is busy', () => {
    const rig = makeRig({ speaking: true, pending: true });
    rig.port.unlock();
    expect(rig.log).toEqual(['speak']);
  });

  it('does not throw when speechSynthesis.speak throws', () => {
    const rig = makeRig({ speakThrows: true });
    expect(() => rig.port.unlock()).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// cancel (US-09.8)
// ---------------------------------------------------------------------------

describe('cancel', () => {
  it('cancels the synth', () => {
    const rig = makeRig();
    rig.port.cancel();
    expect(rig.log).toEqual(['cancel']);
  });

  it('cancels even when nothing is speaking, so a late callback cannot overlap', () => {
    const rig = makeRig({ speaking: false, pending: false });
    rig.port.cancel();
    rig.port.cancel();
    expect(rig.log).toEqual(['cancel', 'cancel']);
  });
});
