// Typed port of docs/design/tape-sound.js for the deck (Requirements 13.1, 13.2, 13.7, 13.8, 12.4).
// No audio file ships: every sound is synthesised with Web Audio.
// The AudioContext is created on the first sound call, which the shell makes only inside an
// owner gesture, so nothing exists before that gesture (13.2).
// Without AudioContext every function does nothing and never throws (13.7).

export interface TapeSound {
  clunk(): void;
  beep(): void;
  startHiss(possessed?: boolean): void;
  stopHiss(): void;
  say(text: string, opts: { readonly possessed?: boolean | undefined; readonly lang?: string | undefined }): void;
}

/** The narrow slice of `window` this module reads, so a test can pass a fake. */
export interface TapeSoundWindow {
  readonly AudioContext?: (new () => AudioContext) | undefined;
  readonly webkitAudioContext?: (new () => AudioContext) | undefined;
  readonly speechSynthesis?: SpeechSynthesis | undefined;
  readonly SpeechSynthesisUtterance?: (new (text: string) => SpeechSynthesisUtterance) | undefined;
}

const FLOOR = 0.0001;
const MASTER_GAIN = 0.7;
const NOISE_SECONDS = 2;
const BEEP_HZ = 1000;
const BEEP_GAIN = 0.18;
const HISS_GAIN = 0.035;
const HISS_GAIN_POSSESSED = 0.08;
const DRONE_HZ = 55;
const WOBBLE_HZ = 0.7;
const WOBBLE_DEPTH = 9;
const DRONE_GAIN = 0.05;
interface Hiss {
  readonly parts: ReadonlyArray<{ stop(when?: number): void }>;
  readonly gain: GainNode;
}

interface Graph {
  readonly ctx: AudioContext;
  readonly out: GainNode;
}

function envelope(param: AudioParam, at: number, peak: number, attack: number, release: number): void {
  param.setValueAtTime(FLOOR, at);
  param.exponentialRampToValueAtTime(peak, at + attack);
  param.exponentialRampToValueAtTime(FLOOR, at + attack + release);
}

export function createTapeSound(win: TapeSoundWindow): TapeSound {
  let graph: Graph | null = null;
  let hiss: Hiss | null = null;

  function ready(): Graph | null {
    if (graph !== null) return graph;
    const Ctor = win.AudioContext ?? win.webkitAudioContext;
    if (Ctor === undefined) return null;
    try {
      const ctx = new Ctor();
      const out = ctx.createGain();
      out.gain.value = MASTER_GAIN;
      out.connect(ctx.destination);
      graph = { ctx, out };
      return graph;
    } catch {
      return null;
    }
  }

  function noise(ctx: AudioContext, seconds: number): AudioBuffer {
    const buffer = ctx.createBuffer(1, Math.ceil(ctx.sampleRate * seconds), ctx.sampleRate);
    const data = buffer.getChannelData(0);
    // Math.random is fine here: this is the shell, not src/core.
    for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;    return buffer;
  }

  // A mechanical key: two short ticks, the press and the latch.
  function clunk(): void {
    try {
      const g = ready();
      if (g === null) return;
      [0, 0.06].forEach((offset, i) => {
        const t = g.ctx.currentTime + offset;
        const src = g.ctx.createBufferSource();
        src.buffer = noise(g.ctx, 0.05);
        const filter = g.ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.value = i === 0 ? 900 : 2400;
        const gain = g.ctx.createGain();
        envelope(gain.gain, t, 0.5, 0.001, 0.04);
        src.connect(filter).connect(gain).connect(g.out);
        src.start(t);
      });
    } catch {
      // a sound that fails must not break the deck
    }
  }

  // The beep before you speak: 1 kHz, about half a second.
  function beep(): void {
    try {
      const g = ready();
      if (g === null) return;
      const t = g.ctx.currentTime;
      const osc = g.ctx.createOscillator();
      osc.frequency.value = BEEP_HZ;
      const gain = g.ctx.createGain();
      gain.gain.setValueAtTime(FLOOR, t);
      gain.gain.exponentialRampToValueAtTime(BEEP_GAIN, t + 0.01);
      gain.gain.setValueAtTime(BEEP_GAIN, t + 0.5);
      gain.gain.exponentialRampToValueAtTime(FLOOR, t + 0.55);
      osc.connect(gain).connect(g.out);
      osc.start(t);
      osc.stop(t + 0.6);
    } catch {
      // ignored on purpose
    }
  }

  function stopHiss(): void {
    const current = hiss;
    hiss = null;
    if (current === null) return;
    try {
      const t = graph?.ctx.currentTime ?? 0;
      current.gain.gain.cancelScheduledValues(t);
      current.gain.gain.setValueAtTime(current.gain.gain.value, t);
      current.gain.gain.exponentialRampToValueAtTime(FLOOR, t + 0.2);
      for (const part of current.parts) part.stop(t + 0.25);
    } catch {
      // ignored on purpose
    }
  }

  // Tape hiss while the reels turn. `possessed` adds a drone that wobbles like stretched tape.
  function startHiss(possessed = false): void {
    try {
      const g = ready();
      if (g === null) return;
      stopHiss();
      const src = g.ctx.createBufferSource();
      src.buffer = noise(g.ctx, NOISE_SECONDS);
      src.loop = true;
      const filter = g.ctx.createBiquadFilter();
      filter.type = 'highpass';
      filter.frequency.value = 4000;
      const gain = g.ctx.createGain();
      gain.gain.value = FLOOR;
      gain.gain.exponentialRampToValueAtTime(possessed ? HISS_GAIN_POSSESSED : HISS_GAIN, g.ctx.currentTime + 0.3);
      src.connect(filter).connect(gain).connect(g.out);
      src.start();
      const parts: Array<{ stop(when?: number): void }> = [src];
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

  // The machine's own voice, through the browser's speech synthesis.
  function say(text: string, opts: { readonly possessed?: boolean | undefined; readonly lang?: string | undefined }): void {
    try {
      const synth = win.speechSynthesis;
      const Utterance = win.SpeechSynthesisUtterance;
      if (synth === undefined || Utterance === undefined) return;
      const possessed = opts.possessed === true;
      synth.cancel();
      const u = new Utterance(text);
      u.lang = opts.lang ?? 'en-US';
      u.rate = possessed ? 0.78 : 0.95;
      u.pitch = possessed ? 0.35 : 1;
      synth.speak(u);
    } catch {
      // no voice, no speech
    }
  }

  return { clunk, beep, startHiss, stopHiss, say };
}
