import type { Lang } from '../../../core';
import { pickVoice, type VoiceInfo } from '../../../call/speech/voices';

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
  /** Replays a whole conversation, one line after another. Cancels whatever was speaking, once. */
  playScript(lines: readonly ScriptLine[], opts: PlayScriptOpts): void;
  /** Cancels the script. `onDone` is not called: the caller asked for the stop. */
  stopScript(): void;
}

export interface ScriptLine {
  readonly text: string;
  /** BCP 47 tag such as `en-US` or `ru-RU`. */
  readonly lang: string;
  readonly role: 'machine' | 'caller';
}

export interface PlayScriptOpts {
  readonly possessed?: boolean | undefined;
  readonly onDone: () => void;
}

/** The narrow slice of `window` this module reads, so a test can pass a fake. */
export interface TapeSoundWindow {
  readonly AudioContext?: (new () => AudioContext) | undefined;
  readonly webkitAudioContext?: (new () => AudioContext) | undefined;
  readonly speechSynthesis?: SpeechSynthesis | undefined;
  readonly SpeechSynthesisUtterance?: (new (text: string) => SpeechSynthesisUtterance) | undefined;
}

// Engines expose no gender field, so the caller voice is picked by name. Only voices that are
// not macOS novelty voices belong here.
const MALE_NAMES: ReadonlySet<string> = new Set([
  'daniel', 'alex', 'tom', 'aaron', 'arthur', 'gordon', 'rishi', 'oliver', 'yuri', 'maxim',
  'pavel', 'dmitry', 'guy', 'ryan', 'christopher', 'eric', 'davis', 'microsoft pavel',
]);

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

// Per-line watchdog. Some engines drop 'end' events, and the deck must not wait for ever.
function estimateMs(text: string, rate: number): number {
  return Math.max(4000, Math.ceil((text.length * 130) / Math.max(rate, 0.3)) + 3000);
}

function appLang(tag: string): Lang {
  return tag.toLowerCase().startsWith('en') ? 'en' : 'ru';
}

function sameVoice(a: VoiceInfo, b: VoiceInfo): boolean {
  return a.name === b.name && a.lang === b.lang;
}

function isMale(v: VoiceInfo): boolean {
  const full = v.name.trim().toLowerCase();
  const base = (v.name.split(' (')[0] ?? v.name).trim().toLowerCase();
  if (full.includes('female')) return false;
  return full.includes('male') || MALE_NAMES.has(base);
}

function toInfo(v: SpeechSynthesisVoice): VoiceInfo {
  return { name: v.name, lang: v.lang, localService: v.localService, isDefault: v.default };
}

function findRaw(raw: readonly SpeechSynthesisVoice[], info: VoiceInfo): SpeechSynthesisVoice | null {
  return raw.find((v) => sameVoice(toInfo(v), info)) ?? null;
}

// The machine keeps the voice pickVoice chooses. The caller gets the best other local voice for
// the language, male first for contrast. Null means no other local voice exists.
function chooseVoices(
  raw: readonly SpeechSynthesisVoice[],
  lang: Lang,
): { machine: SpeechSynthesisVoice | null; caller: SpeechSynthesisVoice | null } {
  const infos = raw.map(toInfo);
  const choice = pickVoice(infos, lang);
  const machineInfo = choice.tag === 'voice' ? choice.voice : null;
  const machine = machineInfo === null ? null : findRaw(raw, machineInfo);
  const sub = lang === 'en' ? 'en' : 'ru';
  const pool = infos.filter(
    (v) =>
      v.localService &&
      v.lang.replace(/_/g, '-').toLowerCase().split('-')[0] === sub &&
      (machineInfo === null || !sameVoice(v, machineInfo)),
  );
  const male = pool.find(isMale);
  let callerInfo: VoiceInfo | null = male ?? null;
  if (callerInfo === null) {
    const other = pickVoice(pool, lang);
    callerInfo = other.tag === 'voice' ? other.voice : null;
  }
  return { machine, caller: callerInfo === null ? null : findRaw(raw, callerInfo) };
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

  // Script playback. `session` changes on every play and stop, so late events and timers from an
  // earlier script do nothing.
  let session = 0;
  let watchdog: ReturnType<typeof setTimeout> | null = null;
  // Held so the engine cannot garbage-collect an utterance before its events fire.
  let live: SpeechSynthesisUtterance | null = null;

  function clearWatchdog(): void {
    if (watchdog !== null) clearTimeout(watchdog);
    watchdog = null;
  }

  function stopScript(): void {
    session += 1;
    clearWatchdog();
    live = null;
    try {
      win.speechSynthesis?.cancel();
    } catch {
      // nothing to cancel
    }
  }

  function playScript(lines: readonly ScriptLine[], opts: PlayScriptOpts): void {
    const synth = win.speechSynthesis;
    const Utterance = win.SpeechSynthesisUtterance;
    session += 1;
    const mine = session;
    clearWatchdog();
    const queue = lines.filter((l) => l.text.trim() !== '');
    let finished = false;
    const finish = (): void => {
      if (finished || mine !== session) return;
      finished = true;
      clearWatchdog();
      live = null;
      try {
        opts.onDone();
      } catch {
        // a failing callback must not break the deck
      }
    };
    if (synth === undefined || Utterance === undefined || queue.length === 0) {
      finish();
      return;
    }
    const possessed = opts.possessed === true;

    // One cancel for the whole script, never one per line.
    try {
      synth.cancel();
    } catch {
      // carry on
    }

    // Chained rather than queued all at once: a retry must keep its place in the order.
    const speakAt = (index: number, withVoice: boolean): void => {
      if (mine !== session) return;
      const line = queue[index];
      if (line === undefined) {
        finish();
        return;
      }
      let settled = false;
      let started = false;
      try {
        const u = new Utterance(line.text);
        u.lang = line.lang;
        const machine = line.role === 'machine';
        u.rate = machine ? (possessed ? 0.78 : 0.95) : 1;
        u.pitch = machine ? (possessed ? 0.35 : 1) : 1;
        if (withVoice) {
          const voices = chooseVoices(synth.getVoices(), appLang(line.lang));
          const voice = machine ? voices.machine : voices.caller;
          if (voice !== null) {
            u.voice = voice;
            u.lang = voice.lang;
          } else if (!machine && voices.machine !== null) {
            // Only one local voice exists: lower the pitch so the caller still sounds different.
            u.voice = voices.machine;
            u.lang = voices.machine.lang;
            u.pitch = 0.75;
          }
        }
        const next = (): void => {
          if (settled || mine !== session) return;
          settled = true;
          clearWatchdog();
          if (!started && withVoice) {
            // 'end' or 'error' with no 'start': the chosen voice failed silently. Try the engine default.
            speakAt(index, false);
          } else {
            speakAt(index + 1, true);
          }
        };
        u.onstart = (): void => {
          started = true;
        };
        u.onend = next;
        u.onerror = next;
        live = u;
        watchdog = setTimeout(() => {
          // The engine dropped its events. Move on without a retry, because it may still be speaking.
          if (settled || mine !== session) return;
          settled = true;
          try {
            synth.cancel();
          } catch {
            // carry on
          }
          speakAt(index + 1, true);
        }, estimateMs(line.text, u.rate));
        synth.speak(u);
      } catch {
        // A line that cannot be spoken is skipped.
        if (!settled) {
          settled = true;
          speakAt(index + 1, true);
        }
      }
    };
    speakAt(0, true);
  }

  return { clunk, beep, startHiss, stopHiss, playScript, stopScript };
}
