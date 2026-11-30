import type { Lang } from '../../../core';
import { pickVoice, type VoiceInfo } from '../../../call/speech/voices';
import { voiceHash, type VoiceFamily } from '../../../shared/voice-hash';
import { PRERENDERED } from '../../../shared/voice-manifest';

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
  /** Neural playback only. Without `Audio` and `URL` every line uses the browser voice. */
  readonly Audio?: (new () => HTMLAudioElement) | undefined;
  readonly URL?: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'> | undefined;
}

/** What `fetchTts` resolves. A `Response` fits this shape. */
export interface TtsReply {
  readonly ok: boolean;
  readonly status: number;
  blob(): Promise<Blob>;
}

export interface TapeSoundDeps {
  /**
   * Fetches the neural voice for one machine line (POST /api/owner/tts): Aura for `en`,
   * ElevenLabs for `ru` and `tg`. Absent: every line uses the browser voice. A rejection, a
   * non-2xx, a 204 or an empty body all mean "use the browser voice for this line".
   */
  readonly fetchTts?: ((text: string, lang: TtsLang, signal: AbortSignal) => Promise<TtsReply>) | undefined;
}

export type TtsLang = 'en' | 'ru' | 'tg';

// A slow synthesis must not leave the deck waiting: past this the line uses the browser voice.
const TTS_TIMEOUT_MS = 10_000;
// Possessed machine lines are slowed and pitched down, like the browser path.
const POSSESSED_PLAYBACK_RATE = 0.8;
// Chrome drops an utterance spoken right after cancel(). Wait this long before speaking.
const CANCEL_GAP_MS = 80;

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

// Tajik lines are tagged tg by the deck. They are still spoken by a Russian voice in the browser.
function ttsLang(tag: string): TtsLang {
  const base = tag.toLowerCase().split(/[-_]/)[0];
  return base === 'en' ? 'en' : base === 'tg' ? 'tg' : 'ru';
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

export function createTapeSound(win: TapeSoundWindow, deps: TapeSoundDeps = {}): TapeSound {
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

  // Neural state of the running script: in-flight requests and the one audio element.
  let teardownRun: () => void = () => {};

  function stopScript(): void {
    session += 1;
    clearWatchdog();
    live = null;
    teardownRun();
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
    teardownRun();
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

    // Neural voice: machine lines in every language, only when the deck passed fetchTts and the
    // browser has Audio and object URLs. Caller text is never sent: caller lines always use the
    // browser voice. A ru or tg line with a digit (a read-back) stays in the browser too, since
    // ElevenLabs never receives digits. The Worker enforces the same rule.
    const fetchTts = deps.fetchTts;
    const AudioCtor = win.Audio;
    const urls = win.URL;
    const neuralReady = fetchTts !== undefined && AudioCtor !== undefined && urls !== undefined;
    const isNeural = (line: ScriptLine): boolean =>
      neuralReady &&
      line.role === 'machine' &&
      (ttsLang(line.lang) === 'en' || !/\d/u.test(line.text));

    const blobs = new Map<number, Promise<Blob | null>>();
    const controllers = new Set<AbortController>();
    let audio: HTMLAudioElement | null = null;
    let currentUrl: string | null = null;

    // Stops the element and drops its handlers first, so clearing the source cannot raise 'error'.
    const detach = (): void => {
      if (audio !== null) {
        audio.onended = null;
        audio.onerror = null;
        audio.onplaying = null;
        try {
          audio.pause();
          audio.removeAttribute('src');
        } catch {
          // nothing to stop
        }
      }
      if (currentUrl !== null) {
        try {
          urls?.revokeObjectURL(currentUrl);
        } catch {
          // nothing to revoke
        }
        currentUrl = null;
      }
    };
    teardownRun = (): void => {
      for (const c of controllers) c.abort();
      controllers.clear();
      blobs.clear();
      detach();
      audio = null;
      teardownRun = () => {};
    };

    const fetchBlob = async (text: string, lang: TtsLang): Promise<Blob | null> => {
      if (fetchTts === undefined) return null;
      const controller = new AbortController();
      controllers.add(controller);
      const timer = setTimeout(() => controller.abort(), TTS_TIMEOUT_MS);
      try {
        const res = await fetchTts(text, lang, controller.signal);
        if (!res.ok || res.status === 204) return null;
        const blob = await res.blob();
        return blob.size > 0 ? blob : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        controllers.delete(controller);
      }
    };

    // One request per line, started early: the next neural machine line is fetched while the
    // current line plays, so the gap between lines stays short.
    const blobFor = (index: number): Promise<Blob | null> => {
      const hit = blobs.get(index);
      if (hit !== undefined) return hit;
      const line = queue[index];
      const p = line !== undefined && isNeural(line) ? fetchBlob(line.text, ttsLang(line.lang)) : Promise.resolve(null);
      blobs.set(index, p);
      return p;
    };
    const prefetchAfter = (index: number): void => {
      for (let j = index + 1; j < queue.length; j += 1) {
        const next = queue[j];
        if (next !== undefined && isNeural(next)) {
          void blobFor(j);
          return;
        }
      }
    };

    // Pre-rendered files: only fixed machine lines without a digit or a '{' placeholder, and only
    // when the shipped manifest names the hash. The hash is computed lazily, and only when the
    // manifest is not empty, so an empty manifest changes nothing.
    const preHashes = new Map<number, Promise<string | null>>();
    const canPrerender = (line: ScriptLine): boolean =>
      AudioCtor !== undefined &&
      PRERENDERED.size > 0 &&
      line.role === 'machine' &&
      !/[\d{]/u.test(line.text);
    const preHashFor = (index: number, line: ScriptLine): Promise<string | null> => {
      const hit = preHashes.get(index);
      if (hit !== undefined) return hit;
      const family: VoiceFamily = ttsLang(line.lang) === 'en' ? 'en' : 'ru';
      const p = voiceHash(family, line.text).then(
        (h) => (PRERENDERED.has(h) ? h : null),
        () => null,
      );
      preHashes.set(index, p);
      return p;
    };

    // Order per machine line: shipped MP3, then fetchTts, then the browser voice.
    const speakNeural = (index: number, line: ScriptLine, usePre: boolean): void => {
      let settled = false;
      let started = false;
      const advance = (): void => {
        if (settled || mine !== session) return;
        settled = true;
        clearWatchdog();
        detach();
        speakAt(index + 1, true);
      };
      // Any failure before the line started: the next source says the same line, in place.
      const fallback = (): void => {
        if (settled || mine !== session) return;
        settled = true;
        clearWatchdog();
        detach();
        if (usePre && isNeural(line)) speakNeural(index, line, false);
        else speakBrowser(index, true);
      };
      prefetchAfter(index);
      const source: Promise<{ readonly src: string; readonly objectUrl: boolean } | null> = usePre
        ? preHashFor(index, line).then((h) => (h === null ? null : { src: `/voice/${h}.mp3`, objectUrl: false }))
        : blobFor(index).then((blob) => {
            if (blob === null || urls === undefined) return null;
            return { src: urls.createObjectURL(blob), objectUrl: true };
          });
      void source.then((found) => {
        if (settled || mine !== session) {
          if (found !== null && found.objectUrl) {
            try {
              urls?.revokeObjectURL(found.src);
            } catch {
              // nothing to revoke
            }
          }
          return;
        }
        if (found === null || AudioCtor === undefined) {
          fallback();
          return;
        }
        try {
          // Created on first use inside the script and reused, so one element plays every line.
          audio ??= new AudioCtor();
          detach();
          currentUrl = found.objectUrl ? found.src : null;
          const el = audio;
          el.onplaying = (): void => {
            started = true;
          };
          el.onended = advance;
          el.onerror = (): void => (started ? advance() : fallback());
          el.src = found.src;
          if (opts.possessed === true) {
            el.playbackRate = POSSESSED_PLAYBACK_RATE;
            el.preservesPitch = false;
          }
          // The engine may drop 'ended'. Move on without a retry.
          watchdog = setTimeout(advance, estimateMs(line.text, opts.possessed === true ? POSSESSED_PLAYBACK_RATE : 1));
          // play() rejects when the browser blocks audio outside a gesture. That is a failure.
          void Promise.resolve(el.play()).catch(() => (started ? advance() : fallback()));
        } catch {
          fallback();
        }
      });
    };

    // Dispatcher. Chained rather than queued all at once: a retry must keep its place in the order.
    // `withVoice` false is the browser retry, which never goes neural.
    const speakAt = (index: number, withVoice: boolean): void => {
      if (mine !== session) return;
      const line = queue[index];
      if (line === undefined) {
        finish();
        return;
      }
      if (withVoice && (canPrerender(line) || isNeural(line))) speakNeural(index, line, canPrerender(line));
      else speakBrowser(index, withVoice);
    };

    const speakBrowser = (index: number, withVoice: boolean, canceledRetried = false): void => {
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
        u.onerror = (ev?: { readonly error?: string }): void => {
          // 'canceled' we did not cause (our own cancels bump the session or settle the line
          // first): the engine dropped a pending line. Retry it once after a gap.
          if (ev?.error === 'canceled' && !started && !canceledRetried) {
            if (settled || mine !== session) return;
            settled = true;
            clearWatchdog();
            setTimeout(() => speakBrowser(index, withVoice, true), CANCEL_GAP_MS);
            return;
          }
          next();
        };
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
    // Chrome kills an utterance spoken right after cancel(): it fires error 'canceled' before
    // 'start'. The first line waits for the engine to settle.
    setTimeout(() => speakAt(0, true), CANCEL_GAP_MS);
  }

  return { clunk, beep, startHiss, stopHiss, playScript, stopScript };
}
