import { BEEP_HZ, BEEP_MS } from '../constants';

// Typed port of docs/design/tape-sound.js without `say` (speech lives in speech/).
// No audio file ships: every sound is synthesised after a user gesture.
// Every public method swallows errors. A sound that fails must never break a call (US-11.7).

export interface TapeSound {
  /** Create and resume the AudioContext. Call only inside a user gesture. Idempotent. */
  unlock(): void;
  clunk(): void;
  /** Plays the beep and returns BEEP_MS, or 0 when silent, so the caller can time `beep_done`. */
  beep(): number;
  startHiss(possessed: boolean): void;
  stopHiss(): void;
  dispose(): void;
}

export interface SoundEnv {
  readonly AudioContextCtor: (new () => AudioContext) | null;
  /** Injected so a test can pass a counter. Never Math.random. */
  readonly random: () => number;
}

const FLOOR = 0.0001;
const MASTER_GAIN = 0.7;
const NOISE_SECONDS = 2;
const BEEP_GAIN = 0.18;
const HISS_GAIN = 0.035;
const HISS_GAIN_POSSESSED = 0.08;
const DRONE_HZ = 55;
const WOBBLE_HZ = 0.7;
const WOBBLE_DEPTH = 9;
const DRONE_GAIN = 0.05;

interface Stoppable {
  stop(when?: number): void;
}

interface Hiss {
  readonly parts: readonly Stoppable[];
  readonly gain: GainNode;
}

function envelope(param: AudioParam, at: number, peak: number, attack: number, release: number): void {
  param.setValueAtTime(FLOOR, at);
  param.exponentialRampToValueAtTime(peak, at + attack);
  param.exponentialRampToValueAtTime(FLOOR, at + attack + release);
}

export function createTapeSound(env: SoundEnv): TapeSound {
  let ctx: AudioContext | null = null;
  let out: GainNode | null = null;
  let noise: AudioBuffer | null = null;
  let hiss: Hiss | null = null;
  let disposed = false;

  function swallow(p: unknown): void {
    if (typeof p === 'object' && p !== null && 'catch' in p && typeof p.catch === 'function') {
      (p as Promise<unknown>).catch(() => undefined);
    }
  }

  // The graph is usable only when unlocked, not disposed, and not closed by the browser.
  function graph(): { ctx: AudioContext; out: GainNode; noise: AudioBuffer } | null {
    if (disposed || ctx === null || out === null || noise === null) return null;
    if (ctx.state === 'closed') return null;
    return { ctx, out, noise };
  }

  function discardContext(): void {
    const old = ctx;
    ctx = null;
    out = null;
    noise = null;
    try {
      swallow(old?.close());
    } catch {
      // ignored on purpose
    }
  }

  function unlock(): void {
    try {
      if (disposed) return;
      if (ctx !== null) {
        if (ctx.state !== 'closed') {
          try {
            swallow(ctx.resume());
          } catch {
            // a context that cannot resume stays silent
          }
        }
        return;
      }
      const Ctor = env.AudioContextCtor;
      if (Ctor === null) return;
      const made = new Ctor();
      ctx = made;
      const master = made.createGain();
      master.gain.value = MASTER_GAIN;
      master.connect(made.destination);
      out = master;
      // One buffer for every clunk and hiss. The reference rebuilt one per call.
      const buffer = made.createBuffer(1, Math.ceil(made.sampleRate * NOISE_SECONDS), made.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < data.length; i += 1) data[i] = env.random() * 2 - 1;
      noise = buffer;
      try {
        swallow(made.resume());
      } catch {
        // ignored on purpose
      }
    } catch {
      discardContext();
    }
  }

  // A mechanical key: two short ticks, the press and the latch.
  function clunk(): void {
    try {
      const g = graph();
      if (g === null) return;
      [0, 0.06].forEach((offset, i) => {
        const t = g.ctx.currentTime + offset;
        const src = g.ctx.createBufferSource();
        src.buffer = g.noise;
        const filter = g.ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.value = i === 0 ? 900 : 2400;
        const gain = g.ctx.createGain();
        envelope(gain.gain, t, 0.5, 0.001, 0.04);
        src.connect(filter).connect(gain).connect(g.out);
        src.start(t);
        src.stop(t + 0.06);
      });
    } catch {
      // ignored on purpose
    }
  }

  // The beep before the caller speaks: 1 kHz for BEEP_MS.
  function beep(): number {
    try {
      const g = graph();
      if (g === null) return 0;
      const t = g.ctx.currentTime;
      const seconds = BEEP_MS / 1000;
      const osc = g.ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.value = BEEP_HZ;
      const gain = g.ctx.createGain();
      gain.gain.setValueAtTime(FLOOR, t);
      gain.gain.exponentialRampToValueAtTime(BEEP_GAIN, t + 0.01);
      gain.gain.setValueAtTime(BEEP_GAIN, t + seconds);
      gain.gain.exponentialRampToValueAtTime(FLOOR, t + seconds + 0.05);
      osc.connect(gain).connect(g.out);
      osc.start(t);
      osc.stop(t + seconds + 0.1);
      return BEEP_MS;
    } catch {
      return 0;
    }
  }

  function stopHiss(): void {
    const current = hiss;
    hiss = null;
    if (current === null) return;
    try {
      const t = ctx?.currentTime ?? 0;
      try {
        current.gain.gain.cancelScheduledValues(t);
        current.gain.gain.setValueAtTime(current.gain.gain.value, t);
        current.gain.gain.exponentialRampToValueAtTime(FLOOR, t + 0.2);
      } catch {
        // the parts are still stopped below
      }
      for (const part of current.parts) {
        try {
          part.stop(t + 0.25);
        } catch {
          // ignored on purpose
        }
      }
    } catch {
      // ignored on purpose
    }
  }

  // Tape hiss while the reels turn. `possessed` adds a drone that wobbles like stretched tape.
  function startHiss(possessed: boolean): void {
    try {
      stopHiss();
      const g = graph();
      if (g === null) return;
      const src = g.ctx.createBufferSource();
      src.buffer = g.noise;
      src.loop = true;
      const filter = g.ctx.createBiquadFilter();
      filter.type = 'highpass';
      filter.frequency.value = 4000;
      const gain = g.ctx.createGain();
      gain.gain.value = FLOOR;
      gain.gain.exponentialRampToValueAtTime(possessed ? HISS_GAIN_POSSESSED : HISS_GAIN, g.ctx.currentTime + 0.3);
      src.connect(filter).connect(gain).connect(g.out);
      src.start();
      const parts: Stoppable[] = [src];
      hiss = { parts, gain };
      if (possessed) {
        const drone = g.ctx.createOscillator();
        drone.type = 'sawtooth';
        drone.frequency.value = DRONE_HZ;
        const lfo = g.ctx.createOscillator();
        lfo.frequency.value = WOBBLE_HZ;
        const depth = g.ctx.createGain();
        depth.gain.value = WOBBLE_DEPTH;
        lfo.connect(depth).connect(drone.frequency);
        const lowpass = g.ctx.createBiquadFilter();
        lowpass.type = 'lowpass';
        lowpass.frequency.value = 400;
        const droneGain = g.ctx.createGain();
        droneGain.gain.value = DRONE_GAIN;
        drone.connect(lowpass).connect(droneGain).connect(g.out);
        parts.push(drone, lfo);
        drone.start();
        lfo.start();
      }
    } catch {
      // A half-built hiss is stopped so nothing keeps sounding.
      stopHiss();
    }
  }

  function dispose(): void {
    try {
      stopHiss();
      disposed = true;
      discardContext();
    } catch {
      disposed = true;
    }
  }

  return {
    unlock,
    clunk,
    beep,
    startHiss,
    stopHiss: () => {
      try {
        stopHiss();
      } catch {
        // ignored on purpose
      }
    },
    dispose,
  };
}
