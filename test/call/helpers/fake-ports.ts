// Fake ports for the controller tests (P85, design 11.1 and 13.1). Used by P86 and P87.
// Every port is a plain object that records what the controller did and lets a test decide
// when and how the outside world answers. Nothing here touches a browser API, the network,
// real timers or Workers AI (US-24.6). No fake logs anything.
//
// Conventions:
//  - A scripted answer is consumed once, in order. With no script left, a port uses its default.
//  - Callbacks that a real browser fires later (`onEnd`, `onError`, `onTyped`, clip events) are
//    stored and fired by the test, so a test can also fire them twice or out of order.
//  - Nothing is async unless a real port would be. Promises resolve in the microtask queue, so a
//    test that awaits them sees the same ordering the controller sees.

import type { Lang } from '../../../src/core';
import type { StartRequest } from '../../../src/shared/api';
import type { Capture } from '../../../src/call/audio/capture';
import type { TapeSound } from '../../../src/call/audio/tape-sound';
import type {
  AnimatorPort,
  ApiPort,
  ClipFetch,
  ClipHandlers,
  ClipPort,
  ClockPort,
  DomPort,
  EventArgs,
  Outcome,
  Ports,
  SpeakHandlers,
  SpeechPort,
  TurnArgs,
} from '../../../src/call/io/ports';
import type { ViewModel } from '../../../src/call/model/view-model';
import type { DecodedResponse } from '../../../src/call/protocol/wire';
import type { UtterancePlan, VoiceInfo } from '../../../src/call/speech/voices';

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

export interface FakeClock extends ClockPort {
  /** Moves time forward and runs every timer that falls due, in time order (ties by creation). */
  advance(ms: number): void;
  /** Number of timers that are armed and not yet run or cleared. */
  pending(): number;
  /** Delays of the armed timers, in creation order. */
  pendingDelays(): readonly number[];
}

export function createFakeClock(startMs = 0): FakeClock {
  interface Timer {
    readonly id: number;
    readonly at: number;
    readonly delay: number;
    readonly fn: () => void;
  }
  let nowMs = startMs;
  let nextId = 1;
  let timers: Timer[] = [];

  return {
    now: () => nowMs,
    setTimeout(fn, ms) {
      const id = nextId;
      nextId += 1;
      const delay = Math.max(0, ms);
      timers.push({ id, at: nowMs + delay, delay, fn });
      return id;
    },
    clearTimeout(id) {
      timers = timers.filter((t) => t.id !== id);
    },
    advance(ms) {
      const target = nowMs + Math.max(0, ms);
      for (;;) {
        let next: Timer | null = null;
        for (const t of timers) {
          if (t.at <= target && (next === null || t.at < next.at)) next = t;
        }
        if (next === null) break;
        timers = timers.filter((t) => t.id !== next?.id);
        nowMs = Math.max(nowMs, next.at);
        next.fn();
      }
      nowMs = target;
    },
    pending: () => timers.length,
    pendingDelays: () => timers.map((t) => t.delay),
  };
}

// ---------------------------------------------------------------------------
// Api
// ---------------------------------------------------------------------------

export type ApiCall =
  | { readonly kind: 'start'; readonly req: StartRequest }
  | { readonly kind: 'turn'; readonly args: TurnArgs }
  | { readonly kind: 'event'; readonly args: EventArgs }
  | { readonly kind: 'beacon'; readonly token: string; readonly seq: number };

export type ApiRoute = 'start' | 'turn' | 'event';

/** A request that is waiting for the test to answer it (`defer` mode). */
export interface PendingRequest {
  readonly call: ApiCall;
  resolve(outcome: Outcome): void;
}

export interface FakeApi extends ApiPort {
  /** Every call, in order, including beacons. */
  readonly calls: readonly ApiCall[];
  /** Calls to one route, in order. */
  callsOf(route: ApiRoute): readonly ApiCall[];
  /** Queue answers for a route. They are used first-in first-out. */
  script(route: ApiRoute, ...outcomes: readonly Outcome[]): void;
  /** Replace the default answer (used when a route has no scripted answer left). */
  setDefault(fn: (call: ApiCall) => Outcome): void;
  /** When true, requests stay pending until the test resolves them. Default false. */
  defer: boolean;
  readonly pendingRequests: readonly PendingRequest[];
  /** Requests started and not yet answered, now. */
  inFlight(): number;
  /** The highest value `inFlight()` reached. A test of "one request at a time" reads this. */
  maxInFlight(): number;
}

/** A calm no-op response: nothing to show, call goes on. `seq` is the one the page sent, or 1. */
export function emptyResponse(seq = 1, overrides: Partial<DecodedResponse> = {}): DecodedResponse {
  return {
    seq,
    serverNowMs: 0,
    ended: false,
    endKind: null,
    retryAfterSec: null,
    actions: [],
    ...overrides,
  };
}

export function responseOutcome(response: DecodedResponse): Outcome {
  return { tag: 'response', response };
}

function defaultAnswer(call: ApiCall): Outcome {
  switch (call.kind) {
    case 'start':
      return responseOutcome(emptyResponse(1, { callToken: 'tok-fake-0001', page: 'default' }));
    case 'turn':
      return responseOutcome(emptyResponse(call.args.seq + 1));
    case 'event':
      return responseOutcome(emptyResponse(call.args.seq + 1));
    case 'beacon':
      return responseOutcome(emptyResponse(call.seq));
  }
}

export function createFakeApi(): FakeApi {
  const calls: ApiCall[] = [];
  const scripts: Record<ApiRoute, Outcome[]> = { start: [], turn: [], event: [] };
  const pendingRequests: PendingRequest[] = [];
  let fallback: (call: ApiCall) => Outcome = defaultAnswer;
  let active = 0;
  let peak = 0;

  function run(route: ApiRoute, call: ApiCall): Promise<Outcome> {
    calls.push(call);
    active += 1;
    peak = Math.max(peak, active);
    const answer = scripts[route].shift() ?? fallback(call);
    if (!api.defer) {
      active -= 1;
      return Promise.resolve(answer);
    }
    return new Promise<Outcome>((resolve) => {
      let done = false;
      pendingRequests.push({
        call,
        resolve(outcome) {
          if (done) return;
          done = true;
          active -= 1;
          const at = pendingRequests.findIndex((p) => p.call === call);
          if (at >= 0) pendingRequests.splice(at, 1);
          resolve(outcome);
        },
      });
    });
  }

  const api: FakeApi = {
    defer: false,
    calls,
    callsOf: (route) => calls.filter((c) => c.kind === route),
    script(route, ...outcomes) {
      scripts[route].push(...outcomes);
    },
    setDefault(fn) {
      fallback = fn;
    },
    pendingRequests,
    inFlight: () => active,
    maxInFlight: () => peak,
    start: (req) => run('start', { kind: 'start', req }),
    turn: (args) => run('turn', { kind: 'turn', args }),
    event: (args) => run('event', { kind: 'event', args }),
    beacon(token, seq) {
      calls.push({ kind: 'beacon', token, seq });
    },
  };
  return api;
}

// ---------------------------------------------------------------------------
// Speech
// ---------------------------------------------------------------------------

export interface SpokenLine {
  readonly plan: UtterancePlan;
  readonly handlers: SpeakHandlers;
}

export interface FakeSpeech extends SpeechPort {
  voices: readonly VoiceInfo[];
  /** Everything passed to `speak`, in order. */
  readonly spoken: readonly SpokenLine[];
  unlockCount: number;
  cancelCount: number;
  whenVoicesCalls: readonly number[];
  /** Fires `onEnd` of the latest line (or of the line at `index`). */
  endLast(): void;
  endAt(index: number): void;
  /** Fires `onError` of the latest line (or of the line at `index`). */
  errorLast(): void;
  errorAt(index: number): void;
  /** When true, `speak` ends the line at once, synchronously. Tests use it for re-entrancy. */
  autoEnd: boolean;
  /** When true, `speak` reports an error at once, synchronously. */
  autoError: boolean;
}

export const FAKE_VOICES: readonly VoiceInfo[] = Object.freeze([
  { name: 'Fake English', lang: 'en-US', localService: true, isDefault: true },
  { name: 'Fake Russian', lang: 'ru-RU', localService: true, isDefault: true },
]);

export function createFakeSpeech(voices: readonly VoiceInfo[] = FAKE_VOICES): FakeSpeech {
  const spoken: SpokenLine[] = [];
  const whenVoicesCalls: number[] = [];
  const self: FakeSpeech = {
    voices,
    spoken,
    unlockCount: 0,
    cancelCount: 0,
    whenVoicesCalls,
    autoEnd: false,
    autoError: false,
    getVoices: () => self.voices,
    whenVoices(timeoutMs) {
      whenVoicesCalls.push(timeoutMs);
      return Promise.resolve(self.voices);
    },
    speak(plan, handlers) {
      spoken.push({ plan, handlers });
      if (self.autoError) handlers.onError();
      else if (self.autoEnd) handlers.onEnd();
    },
    cancel() {
      self.cancelCount += 1;
    },
    unlock() {
      self.unlockCount += 1;
    },
    endLast() {
      spoken[spoken.length - 1]?.handlers.onEnd();
    },
    endAt(index) {
      spoken[index]?.handlers.onEnd();
    },
    errorLast() {
      spoken[spoken.length - 1]?.handlers.onError();
    },
    errorAt(index) {
      spoken[index]?.handlers.onError();
    },
  };
  return self;
}

// ---------------------------------------------------------------------------
// Sound
// ---------------------------------------------------------------------------

export type SoundCall =
  | 'unlock'
  | 'clunk'
  | 'beep'
  | 'startHiss'
  | 'startHissPossessed'
  | 'stopHiss'
  | 'dispose';

export interface FakeSound extends TapeSound {
  readonly log: readonly SoundCall[];
  count(call: SoundCall): number;
  /** What `beep()` returns. Default 500. Use 0 to model a silent environment. */
  beepMs: number;
}

export function createFakeSound(beepMs = 500): FakeSound {
  const log: SoundCall[] = [];
  const self: FakeSound = {
    log,
    beepMs,
    count: (call) => log.filter((c) => c === call).length,
    unlock: () => void log.push('unlock'),
    clunk: () => void log.push('clunk'),
    beep() {
      log.push('beep');
      return self.beepMs;
    },
    startHiss: (possessed) => void log.push(possessed ? 'startHissPossessed' : 'startHiss'),
    stopHiss: () => void log.push('stopHiss'),
    dispose: () => void log.push('dispose'),
  };
  return self;
}

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

export interface FakeTrack {
  readonly id: number;
  enabled: boolean;
  /** How many times `stop` was called on this track. A correct end path leaves exactly 1. */
  stopCalls: number;
}

export interface FakeCapture extends Capture {
  /** What `acquire` answers. Default `granted`. */
  acquireResult: 'granted' | 'denied' | 'unavailable';
  /** What `begin` returns. Default true (when a stream is held). */
  beginResult: boolean;
  /** What `end` answers. Default: a 3-byte audio blob. */
  endResult: { ok: true; blob: Blob } | { ok: false };
  /** Tracks created by `acquire`, across the whole run. */
  readonly tracks: readonly FakeTrack[];
  /** True when the microphone is open and not muted (the recording state). */
  isHot(): boolean;
  /** True when a stream is held and every track is disabled. */
  isMuted(): boolean;
  /** History of the hot state after each call that can change it, oldest first. */
  readonly hotLog: readonly boolean[];
  readonly acquireCount: number;
  readonly beginCount: number;
  readonly endCount: number;
  readonly discardCount: number;
  readonly releaseCount: number;
  /** True while a recorder is running (between `begin` and `end` or `discard`). */
  isRecording(): boolean;
  /** Max number of recorders running at once. Must stay at most 1 and 0 while a line is active. */
  readonly maxRecorders: number;
  /** Tracks that are still live (stream held and `stop` not yet called). */
  liveTrackCount(): number;
}

export function createFakeCapture(trackCount = 1): FakeCapture {
  const tracks: FakeTrack[] = [];
  const hotLog: boolean[] = [];
  let held: FakeTrack[] | null = null;
  let recording = false;
  let counts = { acquire: 0, begin: 0, end: 0, discard: 0, release: 0 };
  let maxRecorders = 0;

  const hot = (): boolean => held !== null && held.some((t) => t.enabled);
  const note = (): void => void hotLog.push(hot());
  const mute = (): void => {
    for (const t of held ?? []) t.enabled = false;
  };

  const self: FakeCapture = {
    acquireResult: 'granted',
    beginResult: true,
    endResult: { ok: true, blob: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }) },
    tracks,
    hotLog,
    get acquireCount() {
      return counts.acquire;
    },
    get beginCount() {
      return counts.begin;
    },
    get endCount() {
      return counts.end;
    },
    get discardCount() {
      return counts.discard;
    },
    get releaseCount() {
      return counts.release;
    },
    get maxRecorders() {
      return maxRecorders;
    },
    isHot: hot,
    isMuted: () => held !== null && !hot(),
    isRecording: () => recording,
    liveTrackCount: () => (held ?? []).filter((t) => t.stopCalls === 0).length,

    acquire() {
      counts.acquire += 1;
      if (self.acquireResult !== 'granted') return Promise.resolve(self.acquireResult);
      if (held === null) {
        const made: FakeTrack[] = [];
        for (let i = 0; i < trackCount; i += 1) {
          const track: FakeTrack = { id: tracks.length, enabled: false, stopCalls: 0 };
          tracks.push(track);
          made.push(track);
        }
        held = made;
      }
      note();
      return Promise.resolve('granted');
    },
    begin() {
      counts.begin += 1;
      if (held === null || !self.beginResult || recording) return false;
      for (const t of held) t.enabled = true;
      recording = true;
      maxRecorders = Math.max(maxRecorders, 1);
      note();
      return true;
    },
    end() {
      counts.end += 1;
      if (!recording) return Promise.resolve({ ok: false });
      recording = false;
      mute();
      note();
      return Promise.resolve(self.endResult);
    },
    discard() {
      counts.discard += 1;
      recording = false;
      mute();
      note();
    },
    release() {
      counts.release += 1;
      recording = false;
      if (held !== null) {
        // Like the real adapter: a second release finds no stream and stops nothing.
        for (const t of held) {
          t.enabled = false;
          t.stopCalls += 1;
        }
        held = null;
      }
      note();
    },
  };
  return self;
}

// ---------------------------------------------------------------------------
// Clip
// ---------------------------------------------------------------------------

export interface FakeClip extends ClipPort {
  /** What `fetch` answers. Default: ok and playable. */
  fetchResult: ClipFetch;
  unlockCount: number;
  fetchCount: number;
  playCount: number;
  stopCount: number;
  /** Handlers of the latest `play`, or null. */
  readonly handlers: ClipHandlers | null;
  /** Fire the matching handler of the latest `play`. */
  started(): void;
  failed(): void;
  ended(): void;
  errorWhilePlaying(): void;
}

export function createFakeClip(): FakeClip {
  let current: ClipHandlers | null = null;
  const self: FakeClip = {
    fetchResult: { status: 'ok', canPlay: true },
    unlockCount: 0,
    fetchCount: 0,
    playCount: 0,
    stopCount: 0,
    get handlers() {
      return current;
    },
    unlock() {
      self.unlockCount += 1;
    },
    fetch() {
      self.fetchCount += 1;
      return Promise.resolve(self.fetchResult);
    },
    play(handlers) {
      self.playCount += 1;
      current = handlers;
    },
    stop() {
      self.stopCount += 1;
      current = null;
    },
    started: () => current?.onStarted(),
    failed: () => current?.onFailed(),
    ended: () => current?.onEnded(),
    errorWhilePlaying: () => current?.onErrorWhilePlaying(),
  };
  return self;
}

// ---------------------------------------------------------------------------
// Dom and animator
// ---------------------------------------------------------------------------

export interface FakeDom extends DomPort {
  /** Every view-model applied, in order. */
  readonly applied: readonly ViewModel[];
  /** The latest view-model, or null before the first `apply`. */
  last(): ViewModel | null;
  /** Every `setNoVoice` argument, in order. */
  readonly noVoice: readonly (Lang | null)[];
}

export function createFakeDom(): FakeDom {
  const applied: ViewModel[] = [];
  const noVoice: (Lang | null)[] = [];
  return {
    applied,
    noVoice,
    last: () => applied[applied.length - 1] ?? null,
    apply: (vm) => void applied.push(vm),
    setNoVoice: (lang) => void noVoice.push(lang),
  };
}

export interface AnimatorStart {
  readonly id: number;
  readonly text: string;
  readonly onTyped: () => void;
}

export interface FakeAnimator extends AnimatorPort {
  readonly starts: readonly AnimatorStart[];
  stopCount: number;
  /** Fires `onTyped` of the latest start (or of the start at `index`). Fires only once per start. */
  finishTyping(index?: number): void;
}

export function createFakeAnimator(): FakeAnimator {
  const starts: AnimatorStart[] = [];
  const fired = new Set<AnimatorStart>();
  const self: FakeAnimator = {
    starts,
    stopCount: 0,
    start(id, text, onTyped) {
      starts.push({ id, text, onTyped });
    },
    stop() {
      self.stopCount += 1;
    },
    finishTyping(index) {
      const s = starts[index ?? starts.length - 1];
      if (s === undefined || fired.has(s)) return;
      fired.add(s);
      s.onTyped();
    },
  };
  return self;
}

// ---------------------------------------------------------------------------
// The set
// ---------------------------------------------------------------------------

export interface FakePorts extends Ports {
  readonly api: FakeApi;
  readonly speech: FakeSpeech;
  readonly sound: FakeSound;
  readonly capture: FakeCapture;
  readonly clip: FakeClip;
  readonly clock: FakeClock;
  readonly dom: FakeDom;
  readonly animator: FakeAnimator;
}

export interface FakePortsOptions {
  readonly voices?: readonly VoiceInfo[];
  readonly beepMs?: number;
  readonly trackCount?: number;
  readonly startMs?: number;
}

export function createFakePorts(options: FakePortsOptions = {}): FakePorts {
  return {
    api: createFakeApi(),
    speech: createFakeSpeech(options.voices),
    sound: createFakeSound(options.beepMs),
    capture: createFakeCapture(options.trackCount),
    clip: createFakeClip(),
    clock: createFakeClock(options.startMs),
    dom: createFakeDom(),
    animator: createFakeAnimator(),
  };
}

/**
 * True when no activating call was made on the ports: the boot rule of US-02.6.
 * `dom` and `clock` are excluded because the first render and timer planning are allowed.
 */
export function noActivatingCalls(p: FakePorts): boolean {
  return (
    p.capture.acquireCount === 0 &&
    p.capture.beginCount === 0 &&
    p.sound.log.length === 0 &&
    p.speech.spoken.length === 0 &&
    p.speech.unlockCount === 0 &&
    p.clip.unlockCount === 0 &&
    p.clip.fetchCount === 0 &&
    p.api.calls.length === 0
  );
}
