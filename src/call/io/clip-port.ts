// Greeting clip adapter (design 7.4, D9, R-12). It fetches the owner's Tajik clip into memory,
// plays it on the one shared audio element, and unlocks that element inside the tap handler.
// The browser is reached only through `ClipEnv`. The clip is never stored and nothing is logged.

import { CLIP_MAX_BYTES } from '../constants';
import { silentWav } from '../speech/clip';
import type { ClipFetch, ClipHandlers, ClipPort } from './ports';

const CLIP_URL = '/api/call/greeting-clip';
/** Sound must start within this time, or the page falls back to text. */
const START_TIMEOUT_MS = 3000;

export interface ClipResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly headers: { get(name: string): string | null };
  blob(): Promise<Blob>;
}

export interface ClipAudio {
  src: string;
  muted: boolean;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  canPlayType(type: string): string;
  play(): Promise<void>;
  pause(): void;
}

export interface ClipEnv {
  fetch(url: string, init: Readonly<Record<string, unknown>>): Promise<ClipResponse>;
  readonly audio: ClipAudio;
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

interface Session {
  readonly url: string;
  readonly handlers: ClipHandlers;
  timer: number | null;
  started: boolean;
  /** True once the session has reported or been stopped. Later events are ignored. */
  over: boolean;
}

export function createClipPort(env: ClipEnv): ClipPort {
  let clip: Blob | null = null;
  let session: Session | null = null;

  // Each session revokes its URL exactly once, here.
  const close = (s: Session): void => {
    if (s.over) return;
    s.over = true;
    if (s.timer !== null) {
      env.clearTimeout(s.timer);
      s.timer = null;
    }
    env.audio.onended = null;
    env.audio.onerror = null;
    env.revokeObjectURL(s.url);
    if (session === s) session = null;
  };

  const fail = (s: Session): void => {
    if (s.over) return;
    try {
      env.audio.pause();
    } catch {
      // Nothing to do: the element is being abandoned anyway.
    }
    close(s);
    s.handlers.onFailed();
  };

  return {
    unlock(): void {
      try {
        const url = env.createObjectURL(new Blob([silentWav() as BlobPart], { type: 'audio/wav' }));
        const revoke = (): void => env.revokeObjectURL(url);
        env.audio.muted = true;
        env.audio.src = url;
        env.audio.play().then(revoke, revoke);
      } catch {
        // Unlock is best effort. A failure here shows up later as the text fallback.
      }
    },

    async fetch(): Promise<ClipFetch> {
      try {
        const res = await env.fetch(CLIP_URL, {
          method: 'GET',
          credentials: 'omit',
          cache: 'no-store',
          referrerPolicy: 'no-referrer',
        });
        if (res.status === 404) return { status: 'missing' };
        if (res.status !== 200) return { status: 'failed' };
        const blob = await res.blob();
        if (blob.size > CLIP_MAX_BYTES) return { status: 'failed' };
        clip = blob;
        const canPlay = env.audio.canPlayType(res.headers.get('content-type') ?? '') !== '';
        return { status: 'ok', canPlay };
      } catch {
        return { status: 'failed' };
      }
    },

    play(handlers: ClipHandlers): void {
      if (session !== null) close(session);
      const blob = clip;
      if (blob === null) {
        handlers.onFailed();
        return;
      }
      const s: Session = {
        url: env.createObjectURL(blob),
        handlers,
        timer: null,
        started: false,
        over: false,
      };
      session = s;
      const audio = env.audio;
      audio.muted = false;
      audio.onended = (): void => {
        if (s.over) return;
        close(s);
        handlers.onEnded();
      };
      audio.onerror = (): void => {
        if (s.over) return;
        if (s.started) {
          close(s);
          handlers.onErrorWhilePlaying();
        } else {
          fail(s);
        }
      };
      s.timer = env.setTimeout(() => {
        s.timer = null;
        fail(s);
      }, START_TIMEOUT_MS);
      audio.src = s.url;
      let playing: Promise<void>;
      try {
        playing = audio.play();
      } catch {
        fail(s);
        return;
      }
      playing.then(
        () => {
          if (s.over) return;
          s.started = true;
          if (s.timer !== null) {
            env.clearTimeout(s.timer);
            s.timer = null;
          }
          handlers.onStarted();
        },
        () => fail(s),
      );
    },

    stop(): void {
      clip = null;
      const s = session;
      if (s === null) return;
      try {
        env.audio.pause();
      } catch {
        // Stopping must never throw.
      }
      close(s);
    },
  };
}
