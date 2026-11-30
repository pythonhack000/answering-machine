// Composition root of the call page (design 11.4). It reads the few browser facts the page needs,
// builds the ports, creates the controller, and attaches the DOM listeners. It holds no rule.
//
// Nothing here activates the microphone, the AudioContext, speech or the network. Every adapter
// is created idle, and each is reached only through a command the reducer emits after the caller
// taps Call (US-02.6). The device id is not read here: DEVICE_ID_ENABLED is false (US-06).

import { pickMime } from './audio/mime';
import { createCapture } from './audio/capture';
import type { RecorderLike, StreamLike } from './audio/capture';
import { createTapeSound } from './audio/tape-sound';
import { createApi } from './io/api';
import { createClipPort } from './io/clip-port';
import type { ClipAudio } from './io/clip-port';
import { createClock } from './io/clock';
import { createProbe } from './io/probe';
import type { Ports } from './io/ports';
import { createSpeechPort } from './io/speech-port';
import type { AudioLike, NativeVoice, SynthLike, TtsLang, TtsReply, UtteranceLike } from './io/speech-port';
import type { Controller } from './ui/controller';
import type { Lang } from '../core/types';
import { checkSupport } from './model/support';
import { pageFromSearch } from '../shared/pages';
import { createAnimator } from './ui/animator';
import { createController } from './ui/controller';
import { createDom } from './ui/dom';
import { attachEvents } from './ui/events';

// Bound once here so the network adapters receive a function, and the URLs stay in io/.
const doFetch = window.fetch.bind(window);

// Safari 15 and older WebKit builds only have the prefixed constructor.
function audioContextCtor(): (new () => AudioContext) | null {
  const w = window as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

// A browser with no speechSynthesis still gets a working call: lines stay on screen and the
// watchdog paces them (US-09.5).
function createSynth(): SynthLike {
  const synth: SpeechSynthesis | undefined = (window as { speechSynthesis?: SpeechSynthesis }).speechSynthesis;
  if (synth === undefined) {
    return {
      speaking: false,
      pending: false,
      getVoices: (): readonly NativeVoice[] => [],
      speak: (): void => undefined,
      cancel: (): void => undefined,
      addEventListener: (): void => undefined,
      removeEventListener: (): void => undefined,
    };
  }
  return {
    get speaking(): boolean {
      return synth.speaking;
    },
    get pending(): boolean {
      return synth.pending;
    },
    getVoices: (): readonly NativeVoice[] => synth.getVoices(),
    speak: (u: UtteranceLike): void => synth.speak(u as unknown as SpeechSynthesisUtterance),
    cancel: (): void => synth.cancel(),
    addEventListener: (type, fn): void => synth.addEventListener(type, fn),
    removeEventListener: (type, fn): void => synth.removeEventListener(type, fn),
  };
}

// The audio element's handler properties have event parameters. The port wants plain callbacks,
// so this wrapper adapts them. One element serves the unlock and the clip (D9).
function createClipAudio(): ClipAudio {
  const el = new Audio();
  let onended: (() => void) | null = null;
  let onerror: (() => void) | null = null;
  return {
    get src(): string {
      return el.src;
    },
    set src(v: string) {
      el.src = v;
    },
    get muted(): boolean {
      return el.muted;
    },
    set muted(v: boolean) {
      el.muted = v;
    },
    get onended(): (() => void) | null {
      return onended;
    },
    set onended(fn: (() => void) | null) {
      onended = fn;
      el.onended = fn === null ? null : (): void => fn();
    },
    get onerror(): (() => void) | null {
      return onerror;
    },
    set onerror(fn: (() => void) | null) {
      onerror = fn;
      el.onerror = fn === null ? null : (): void => fn();
    },
    canPlayType: (type: string): string => el.canPlayType(type),
    play: (): Promise<void> => el.play(),
    pause: (): void => el.pause(),
  };
}

// The neural voice element (speech-port AudioLike). One element, created inside the Call tap so
// iOS ties it to the gesture. Each line's blob gets an object URL, revoked when the line ends,
// is stopped, or is replaced.
function createNeuralAudio(): AudioLike {
  const el = new Audio();
  let url: string | null = null;
  const revoke = (): void => {
    if (url !== null) URL.revokeObjectURL(url);
    url = null;
  };
  return {
    get playbackRate(): number {
      return el.playbackRate;
    },
    set playbackRate(v: number) {
      el.playbackRate = v;
    },
    get onplaying(): (() => void) | null {
      return el.onplaying === null ? null : (): void => undefined;
    },
    set onplaying(fn: (() => void) | null) {
      el.onplaying = fn === null ? null : (): void => fn();
    },
    get onended(): (() => void) | null {
      return el.onended === null ? null : (): void => undefined;
    },
    set onended(fn: (() => void) | null) {
      el.onended = fn === null ? null : (): void => fn();
    },
    get onerror(): (() => void) | null {
      return el.onerror === null ? null : (): void => undefined;
    },
    set onerror(fn: (() => void) | null) {
      el.onerror = fn === null ? null : (): void => fn();
    },
    setBlob(blob: Blob): void {
      revoke();
      url = URL.createObjectURL(blob);
      el.src = url;
    },
    play: (): Promise<void> => el.play(),
    stop(): void {
      el.pause();
      el.removeAttribute('src');
      revoke();
    },
  };
}

function createRecorder(stream: StreamLike, mime: string): RecorderLike {
  const rec = new MediaRecorder(stream as unknown as MediaStream, mime === '' ? undefined : { mimeType: mime });
  return {
    get state(): string {
      return rec.state;
    },
    get mimeType(): string {
      return rec.mimeType;
    },
    start: (): void => rec.start(),
    stop: (): void => rec.stop(),
    addEventListener(type, fn): void {
      if (type === 'dataavailable') {
        rec.addEventListener('dataavailable', (e) => fn({ data: e.data }));
      } else {
        rec.addEventListener(type, () => fn({}));
      }
    },
  };
}

// The page opens in English for everyone (owner decision: the hackathon is in English). The
// browser language is ignored. Russian and Tajik come from the chips, or from ?lang=ru|tg.
function initialLang(search: string): Lang {
  const value = new URLSearchParams(search).get('lang');
  return value === 'ru' || value === 'tg' ? value : 'en';
}

function boot(): void {
  const probe = createProbe();
  const support = checkSupport(probe);
  const reducedQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const mime = pickMime(probe.isTypeSupported) ?? '';

  const clock = createClock();
  const dom = createDom(document);

  const sound = createTapeSound({ AudioContextCtor: audioContextCtor(), random: Math.random });

  const capture = createCapture({
    getUserMedia: (): Promise<StreamLike> => navigator.mediaDevices.getUserMedia({ audio: true }),
    createRecorder: (stream: StreamLike): RecorderLike => createRecorder(stream, mime),
    mime,
    delay: (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms)),
  });

  const api = createApi({
    fetch: (url: string, init: RequestInit): Promise<Response> => doFetch(url, init),
    sendBeacon:
      typeof navigator.sendBeacon === 'function'
        ? (url: string, blob: Blob): boolean => navigator.sendBeacon(url, blob)
        : null,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    sleep: (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms)),
  });

  // The speech port needs the call token for /api/call/tts, and the controller (which owns the
  // model) is built after the port. The reference is filled in below.
  let controllerRef: Controller | null = null;

  const speech = createSpeechPort({
    synth: createSynth(),
    createUtterance: (text: string): UtteranceLike => new SpeechSynthesisUtterance(text),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    fetchTts: (text: string, lang: TtsLang, signal: AbortSignal): Promise<TtsReply> => {
      const stage = controllerRef?.model().stage;
      // No live call, no token: the port falls back to the browser voice for this line.
      if (stage === undefined || stage.tag !== 'live') return Promise.reject(new Error('no live call'));
      return doFetch('/api/call/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Call-Token': stage.live.wire.token },
        body: JSON.stringify({ text, lang }),
        credentials: 'omit',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
      });
    },
    createAudio: createNeuralAudio,
  });

  const clip = createClipPort({
    fetch: (url, init) => doFetch(url, init as RequestInit),
    audio: createClipAudio(),
    createObjectURL: (blob: Blob): string => URL.createObjectURL(blob),
    revokeObjectURL: (url: string): void => URL.revokeObjectURL(url),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  const animator = createAnimator({
    element: dom.lineElement,
    now: clock.now,
    isFull: dom.isFull,
    requestFrame:
      typeof window.requestAnimationFrame === 'function'
        ? (cb: () => void): number => window.requestAnimationFrame(() => cb())
        : null,
    cancelFrame: (id: number): void => window.cancelAnimationFrame(id),
    setInterval: (cb: () => void, ms: number): number => window.setInterval(cb, ms),
    clearInterval: (id: number): void => window.clearInterval(id),
  });

  const ports: Ports = { api, speech, sound, capture, clip, clock, dom, animator };

  const controller = createController(ports, {
    pickedLang: initialLang(window.location.search),
    page: pageFromSearch(window.location.search),
    support,
    reducedMotion: reducedQuery.matches,
  });
  controllerRef = controller;

  attachEvents({
    doc: document,
    win: window,
    dispatch: controller.dispatch,
    model: controller.model,
    now: clock.now,
    // A visible page may only resume a context the Call tap created. Before the tap nothing
    // audio-related is created (US-02.6).
    unlockSound: (): void => {
      if (controller.model().stage.tag !== 'intro') sound.unlock();
    },
    reload: (): void => window.location.reload(),
  });
}

boot();
