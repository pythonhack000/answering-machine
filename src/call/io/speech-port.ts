// speechSynthesis adapter (design 7.2). Shell only: no rule lives here.
// The browser is reached through `SpeechEnv`, so tests pass a fake and nothing here
// touches `window`. Nothing in this file throws to the caller (US-09.7).

import type { SpeakHandlers, SpeechPort } from './ports';
import { pickVoice } from '../speech/voices';
import type { UtterancePlan, VoiceInfo } from '../speech/voices';
import { voiceHash } from '../../shared/voice-hash';
import type { VoiceFamily } from '../../shared/voice-hash';
import { PRERENDERED } from '../../shared/voice-manifest';

/** The fields of a native `SpeechSynthesisVoice` this adapter reads. */
export interface NativeVoice {
  readonly name: string;
  readonly lang: string;
  readonly localService: boolean;
  readonly default: boolean;
}

/** The fields of a native `SpeechSynthesisUtterance` this adapter sets. */
export interface UtteranceLike {
  lang: string;
  rate: number;
  pitch: number;
  volume: number;
  voice: NativeVoice | null;
  onstart: ((ev: never) => unknown) | null;
  onend: ((ev: never) => unknown) | null;
  onerror: ((ev: never) => unknown) | null;
}

export interface SynthLike {
  readonly speaking: boolean;
  readonly pending: boolean;
  getVoices(): readonly NativeVoice[];
  speak(u: UtteranceLike): void;
  cancel(): void;
  addEventListener(type: 'voiceschanged', fn: () => void): void;
  removeEventListener(type: 'voiceschanged', fn: () => void): void;
}

/** What `fetchTts` resolves. A `Response` fits this shape. */
export interface TtsReply {
  readonly status: number;
  blob(): Promise<Blob>;
}

/**
 * The audio element behind neural playback. The adapter in main.ts owns the object URL:
 * `setBlob` replaces the source (and revokes the previous URL), `stop` pauses and revokes.
 */
export interface AudioLike {
  playbackRate: number;
  onplaying: (() => void) | null;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  setBlob(blob: Blob): void;
  play(): Promise<void>;
  stop(): void;
}

export interface SpeechEnv {
  readonly synth: SynthLike;
  /** `new SpeechSynthesisUtterance(text)` */
  createUtterance(text: string): UtteranceLike;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  /**
   * Neural voice for the machine's own lines in any language. POSTs `{ text, lang }` to
   * /api/call/tts with the call token. The server answers 200 with audio, or 204 or an error
   * when it will not voice the line (a line with a digit, quota, timeout). Either way the
   * browser voice takes over. Tajik lines are sent as 'ru' because a Russian voice reads them.
   * Both neural fields are optional: without them every line uses speechSynthesis.
   */
  readonly fetchTts?: (text: string, lang: TtsLang, signal: AbortSignal) => Promise<TtsReply>;
  /** One element, created on first use (inside the Call tap when `unlock` runs). */
  readonly createAudio?: () => AudioLike;
  /** Hashes of the lines that ship as MP3 files. Defaults to the generated manifest. */
  readonly prerendered?: ReadonlySet<string>;
  /** URL prefix of the shipped files, without a trailing slash. Defaults to '/voice'. */
  readonly voiceUrlPrefix?: string;
  /** Fetches a shipped file. Defaults to the global fetch. */
  readonly fetchVoiceFile?: (url: string, signal: AbortSignal) => Promise<TtsReply>;
}

/** Language sent to /api/call/tts. */
export type TtsLang = 'en' | 'ru';

/** Fetch plus 'playing' must finish within this, else the line falls back to the browser voice. */
export const NEURAL_START_MS = 4000;

/**
 * Russian lines go through ElevenLabs, which the Worker gives up on after 6 s. The page waits
 * longer than that, so the Worker's 204 arrives first and a slow line is not cut off twice.
 */
export const NEURAL_START_RU_MS = 8000;

function toInfo(v: NativeVoice): VoiceInfo {
  return { name: v.name, lang: v.lang, localService: v.localService, isDefault: v.default };
}

export function createSpeechPort(env: SpeechEnv): SpeechPort {
  // Chrome and Safari can garbage-collect an utterance before `onend` fires, and the line
  // then never ends. Holding it here until it ends or errors prevents that.
  const live = new Set<UtteranceLike>();

  function readVoices(): readonly VoiceInfo[] {
    try {
      return env.synth.getVoices().map(toInfo);
    } catch {
      return [];
    }
  }

  // Bumped on every cancel. A line that was cancelled after it began is never retried.
  let cancelEpoch = 0;

  // Chrome kills a line spoken in the same tick as cancel(). Lines wait this long after a cancel.
  const CANCEL_GAP_MS = 80;

  // The unlock utterance is empty and silent. It must never make a real line cancel.
  let unlockUtterance: UtteranceLike | null = null;

  // One line may wait for the gap after a cancel, or for a retry. A newer line or cancel()
  // replaces it, and its handlers then get one onError, like any cancelled line.
  let deferred: { readonly timer: number; readonly handlers: SpeakHandlers } | null = null;

  function clearDeferred(notify: boolean): void {
    const d = deferred;
    deferred = null;
    if (d === null) return;
    env.clearTimeout(d.timer);
    if (notify) d.handlers.onError();
  }

  function defer(fn: () => void, handlers: SpeakHandlers): void {
    const slot: { readonly timer: number; readonly handlers: SpeakHandlers } = {
      timer: env.setTimeout(() => {
        if (deferred !== slot) return;
        deferred = null;
        fn();
      }, CANCEL_GAP_MS),
      handlers,
    };
    deferred = slot;
  }

  /** Only the unlock utterance is live, so a busy synth is not a reason to cancel. */
  function onlyUnlockIsLive(): boolean {
    return unlockUtterance !== null && live.size === 1 && live.has(unlockUtterance);
  }

  function errorReason(ev: unknown): string | null {
    if (typeof ev === 'object' && ev !== null && 'error' in ev) {
      const e = (ev as { error?: unknown }).error;
      return typeof e === 'string' ? e : null;
    }
    return null;
  }

  // Local voices only: Chrome's network voices on desktop can end without ever starting.
  function bestLocalVoice(plan: UtterancePlan): VoiceInfo | null {
    const local = readVoices().filter((v) => v.localService);
    const choice = pickVoice(local, plan.bcp47 === 'en-US' ? 'en' : 'ru');
    return choice.tag === 'voice' ? choice.voice : null;
  }

  function buildUtterance(plan: UtterancePlan): UtteranceLike {
    const u = env.createUtterance(plan.text);
    u.lang = plan.bcp47;
    u.rate = plan.rate;
    u.pitch = plan.pitch;
    if (plan.voice !== null) {
      const wanted = plan.voice;
      const native = env.synth
        .getVoices()
        .find((v) => v.name === wanted.name && v.lang === wanted.lang);
      if (native !== undefined) u.voice = native;
    }
    return u;
  }

  // One try at a line. If it ends or errors without 'start' and nothing cancelled it, speak
  // the same text once more with a local voice (or the engine default). Handlers fire only
  // after that retry. An error 'canceled' that we did not cause is retried after a short gap:
  // first with the same voice, then with none.
  function attempt(
    plan: UtterancePlan,
    epoch: number,
    canRetry: boolean,
    handlers: SpeakHandlers,
    canceledRetries = 0,
  ): void {
    let started = false;
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      if (ok) handlers.onEnd();
      else handlers.onError();
    };
    const ended = (ok: boolean, reason: string | null): void => {
      if (done) return;
      // Our own cancel() bumped the epoch: the line is over, the voice is not broken.
      if (started || epoch !== cancelEpoch) {
        finish(ok);
        return;
      }
      if (reason === 'canceled') {
        if (canceledRetries >= 2) {
          finish(false);
          return;
        }
        done = true;
        const next = canceledRetries + 1;
        const nextPlan: UtterancePlan = next === 1 ? plan : { ...plan, voice: null };
        defer(() => attempt(nextPlan, cancelEpoch, canRetry, handlers, next), handlers);
        return;
      }
      if (!canRetry) {
        finish(ok);
        return;
      }
      done = true;
      let retryPlan: UtterancePlan;
      try {
        retryPlan = { ...plan, voice: bestLocalVoice(plan) };
      } catch {
        retryPlan = { ...plan, voice: null };
      }
      attempt(retryPlan, epoch, false, handlers, canceledRetries);
    };
    try {
      const u = buildUtterance(plan);
      speakUtterance(
        u,
        () => ended(true, null),
        (reason) => ended(false, reason),
        () => {
          started = true;
        },
      );
    } catch {
      ended(false, null);
    }
  }

  function speakSynth(plan: UtterancePlan, handlers: SpeakHandlers): void {
    try {
      // A newer line replaces one that is still waiting.
      clearDeferred(true);
      // Cancel only when something real is in the way. The unlock utterance does not count.
      // Chrome drops a line spoken in the same tick as cancel(), so it starts after a gap.
      if ((env.synth.speaking || env.synth.pending) && !onlyUnlockIsLive()) {
        cancelEpoch += 1;
        unlockUtterance = null;
        env.synth.cancel();
        defer(() => attempt(plan, cancelEpoch, true, handlers), handlers);
        return;
      }
      attempt(plan, cancelEpoch, true, handlers);
    } catch {
      handlers.onError();
    }
  }

  // ---- neural path ----
  let audio: AudioLike | null = null;
  let stopCurrent: (() => void) | null = null;

  function getAudio(): AudioLike | null {
    if (audio !== null || env.createAudio === undefined) return audio;
    try {
      audio = env.createAudio();
    } catch {
      audio = null;
    }
    return audio;
  }

  // Stops the neural line in flight, if any. Its handlers get one onError, like a cancelled utterance.
  function stopNeural(): void {
    const stop = stopCurrent;
    stopCurrent = null;
    if (stop !== null) stop();
  }

  function speakNeural(
    plan: UtterancePlan,
    handlers: SpeakHandlers,
    fetchTts: NonNullable<SpeechEnv['fetchTts']>,
  ): void {
    const el = getAudio();
    if (el === null) {
      speakSynth(plan, handlers);
      return;
    }
    const controller = new AbortController();
    let timer = -1;
    let playing = false;
    let done = false;

    const release = (): void => {
      env.clearTimeout(timer);
      el.onplaying = null;
      el.onended = null;
      el.onerror = null;
      if (stopCurrent === stop) stopCurrent = null;
    };
    const halt = (): void => {
      controller.abort();
      try {
        el.stop();
      } catch {
        // nothing to stop
      }
    };
    // Cancelled from outside: no fallback, the line is simply over.
    const stop = (): void => {
      if (done) return;
      done = true;
      release();
      halt();
      handlers.onError();
    };
    // Before 'playing' a failure falls back to the browser voice. After it, the line is over.
    let fileFailed: () => boolean = () => false;
    const fail = (): void => {
      if (done) return;
      if (fileFailed()) return;
      done = true;
      release();
      halt();
      if (playing) handlers.onError();
      else speakSynth(plan, handlers);
    };
    const finish = (): void => {
      if (done) return;
      done = true;
      release();
      try {
        el.stop();
      } catch {
        // already stopped
      }
      handlers.onEnd();
    };

    // Tajik is read by a Russian voice (ru-RU), so it asks for 'ru' too.
    const lang: TtsLang = plan.bcp47 === 'en-US' ? 'en' : 'ru';
    const family: VoiceFamily = lang;
    const startMs = lang === 'en' ? NEURAL_START_MS : NEURAL_START_RU_MS;
    // 'file' is a shipped MP3, 'tts' is the server voice. A file that fails moves on to 'tts'.
    let stage: 'file' | 'tts' = 'tts';
    let attemptId = 0;

    const armTimer = (): void => {
      env.clearTimeout(timer);
      timer = env.setTimeout(fail, startMs);
    };

    // Same audio path for both sources: same handlers, same rate.
    const playBlob = async (blob: Blob): Promise<void> => {
      el.onplaying = (): void => {
        playing = true;
        env.clearTimeout(timer);
      };
      el.onended = finish;
      el.onerror = fail;
      // The neural voice has no pitch control. Only the rate of the style carries over.
      el.playbackRate = plan.rate > 0 ? plan.rate : 1;
      el.setBlob(blob);
      await el.play();
    };

    const runReply = async (id: number, get: () => Promise<TtsReply>): Promise<void> => {
      try {
        const reply = await get();
        if (done || id !== attemptId) return;
        if (reply.status !== 200) {
          fail();
          return;
        }
        const blob = await reply.blob();
        if (done || id !== attemptId) return;
        if (blob.size === 0) {
          fail();
          return;
        }
        await playBlob(blob);
      } catch {
        // network error, abort, bad body or play() rejection
        if (id === attemptId) fail();
      }
    };

    const runTts = (id: number): Promise<void> =>
      runReply(id, () => fetchTts(plan.text, lang, controller.signal));

    const runFile = (id: number, url: string): Promise<void> =>
      runReply(id, () =>
        env.fetchVoiceFile !== undefined
          ? env.fetchVoiceFile(url, controller.signal)
          : globalThis.fetch(url, { signal: controller.signal }),
      );

    // A shipped file that failed before 'playing' hands over to the server voice.
    fileFailed = (): boolean => {
      if (stage !== 'file' || playing) return false;
      stage = 'tts';
      attemptId += 1;
      el.onplaying = null;
      el.onended = null;
      el.onerror = null;
      try {
        el.stop();
      } catch {
        // nothing to stop
      }
      armTimer();
      void runTts(attemptId);
      return true;
    };

    const run = async (id: number): Promise<void> => {
      const manifest = env.prerendered ?? PRERENDERED;
      // Lines with a digit or a placeholder are never pre-rendered.
      if (manifest.size > 0 && !/[\d{]/.test(plan.text)) {
        try {
          const hash = await voiceHash(family, plan.text);
          if (done || id !== attemptId) return;
          if (manifest.has(hash)) {
            stage = 'file';
            void runFile(id, `${env.voiceUrlPrefix ?? '/voice'}/${hash}.mp3`);
            return;
          }
        } catch {
          if (done || id !== attemptId) return;
        }
      }
      void runTts(id);
    };

    stopCurrent = stop;
    armTimer();
    void run(attemptId);
  }

  function speakUtterance(
    u: UtteranceLike,
    onEnd: () => void,
    onError: (reason: string | null) => void,
    onStart?: () => void,
  ): void {
    live.add(u);
    if (onStart !== undefined) u.onstart = onStart;
    u.onend = () => {
      live.delete(u);
      if (unlockUtterance === u) unlockUtterance = null;
      onEnd();
    };
    u.onerror = (ev: unknown) => {
      live.delete(u);
      if (unlockUtterance === u) unlockUtterance = null;
      onError(errorReason(ev));
    };
    try {
      env.synth.speak(u);
    } catch {
      live.delete(u);
      if (unlockUtterance === u) unlockUtterance = null;
      onError(null);
    }
  }

  return {
    getVoices: readVoices,

    whenVoices(timeoutMs: number): Promise<readonly VoiceInfo[]> {
      return new Promise((resolve) => {
        const first = readVoices();
        if (first.length > 0) {
          resolve(first);
          return;
        }
        let done = false;
        let timer = -1;
        const finish = (): void => {
          if (done) return;
          done = true;
          env.clearTimeout(timer);
          try {
            env.synth.removeEventListener('voiceschanged', finish);
          } catch {
            // nothing to undo
          }
          resolve(readVoices());
        };
        try {
          env.synth.addEventListener('voiceschanged', finish);
        } catch {
          // the timeout still resolves
        }
        timer = env.setTimeout(finish, timeoutMs);
      });
    },

    speak(plan: UtterancePlan, handlers: SpeakHandlers): void {
      try {
        // A new line replaces any neural line still playing, as it does for synthesis.
        stopNeural();
        clearDeferred(true);
        // Every line asks for neural audio. A 204 or any failure falls back to speechSynthesis.
        if (env.fetchTts !== undefined && env.createAudio !== undefined) {
          speakNeural(plan, handlers, env.fetchTts);
          return;
        }
        speakSynth(plan, handlers);
      } catch {
        handlers.onError();
      }
    },

    cancel(): void {
      // Lines cancelled here end or error without 'start'. That is not a broken voice.
      cancelEpoch += 1;
      unlockUtterance = null;
      clearDeferred(true);
      stopNeural();
      try {
        env.synth.cancel();
      } catch {
        // nothing to cancel
      }
    },

    unlock(): void {
      // Create the neural element inside the tap so iOS ties it to the gesture.
      getAudio();
      // One empty, silent utterance inside the tap lets iOS accept later lines. It cancels nothing.
      try {
        const u = env.createUtterance('');
        u.volume = 0;
        unlockUtterance = u;
        speakUtterance(
          u,
          () => undefined,
          () => undefined,
        );
      } catch {
        // later lines are the fallback
      }
    },
  };
}
