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

  const env: SpeechEnv = {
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

    it('cancels first while speaking', () => {
      const rig = makeRig({ speaking: true });
      rig.port.speak(plan(), handlers());
      expect(rig.log).toEqual(['cancel', 'speak']);
    });

    it('cancels first while an utterance is pending', () => {
      const rig = makeRig({ pending: true });
      rig.port.speak(plan(), handlers());
      expect(rig.log).toEqual(['cancel', 'speak']);
    });

    it('reads the state at each call', () => {
      const rig = makeRig();
      rig.port.speak(plan(), handlers());
      rig.setBusy({ speaking: true });
      rig.port.speak(plan(), handlers());
      rig.setBusy({ speaking: false });
      rig.port.speak(plan(), handlers());
      expect(rig.log).toEqual(['speak', 'cancel', 'speak', 'speak']);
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
    expect(rig.spoken).toHaveLength(2);
    expect(first.ends).toBe(1);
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
