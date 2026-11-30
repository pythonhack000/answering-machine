// speechSynthesis adapter (design 7.2). Shell only: no rule lives here.
// The browser is reached through `SpeechEnv`, so tests pass a fake and nothing here
// touches `window`. Nothing in this file throws to the caller (US-09.7).

import type { SpeakHandlers, SpeechPort } from './ports';
import type { UtterancePlan, VoiceInfo } from '../speech/voices';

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

export interface SpeechEnv {
  readonly synth: SynthLike;
  /** `new SpeechSynthesisUtterance(text)` */
  createUtterance(text: string): UtteranceLike;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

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

  function speakUtterance(u: UtteranceLike, onEnd: () => void, onError: () => void): void {
    live.add(u);
    u.onend = () => {
      live.delete(u);
      onEnd();
    };
    u.onerror = () => {
      live.delete(u);
      onError();
    };
    try {
      env.synth.speak(u);
    } catch {
      live.delete(u);
      onError();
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
        // Cancel only when needed: a blind cancel() right before speak() drops the line on some engines.
        if (env.synth.speaking || env.synth.pending) env.synth.cancel();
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
        speakUtterance(u, handlers.onEnd, handlers.onError);
      } catch {
        handlers.onError();
      }
    },

    cancel(): void {
      try {
        env.synth.cancel();
      } catch {
        // nothing to cancel
      }
    },

    unlock(): void {
      // One empty, silent utterance inside the tap lets iOS accept later lines. It cancels nothing.
      try {
        const u = env.createUtterance('');
        u.volume = 0;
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
