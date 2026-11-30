import { MIC_STRATEGY, RELEASE_TAIL_MS } from '../constants';

// Microphone capture: one MediaRecorder per hold, audio kept in memory only (US-13.4).
// The browser is reached through CaptureEnv, so tests run without a microphone.

export interface TrackLike {
  enabled: boolean;
  stop(): void;
}

export interface StreamLike {
  getAudioTracks(): TrackLike[];
  getTracks(): TrackLike[];
}

export interface RecorderEvent {
  readonly data?: Blob;
}

export interface RecorderLike {
  readonly state: string;
  readonly mimeType: string;
  start(): void;
  stop(): void;
  addEventListener(type: 'dataavailable' | 'stop' | 'error', fn: (e: RecorderEvent) => void): void;
}

export interface CaptureEnv {
  getUserMedia(): Promise<StreamLike>;
  createRecorder(stream: StreamLike): RecorderLike;
  /** The MIME type chosen by pickMime. Used when the recorder reports none. */
  readonly mime: string;
  /** Resolves after `ms`. Used for the release tail. */
  delay(ms: number): Promise<void>;
  /** Defaults to MIC_STRATEGY. */
  readonly strategy?: 'hold' | 'per_turn';
}

export interface Capture {
  /** Asks for the microphone. Every track is left disabled. */
  acquire(): Promise<'granted' | 'denied' | 'unavailable'>;
  /** Enables the tracks and starts a new recorder. False when it cannot start. */
  begin(): boolean;
  /** Waits the release tail, stops the recorder and returns the audio. */
  end(): Promise<{ ok: true; blob: Blob } | { ok: false }>;
  /** Stops the recorder and drops the audio without a result. */
  discard(): void;
  /** Stops every track once and drops the stream. Idempotent. */
  release(): void;
}

interface Rec {
  recorder: RecorderLike | null;
  stream: StreamLike | null;
  readonly chunks: Blob[];
  readonly owned: boolean; // true when this recording opened its own stream (per_turn)
  closed: boolean;
  ending: boolean;
  ready: Promise<boolean>;
}

function setEnabled(stream: StreamLike | null, value: boolean): void {
  if (stream === null) return;
  try {
    for (const t of stream.getAudioTracks()) t.enabled = value;
  } catch {
    // a dead stream has nothing left to mute
  }
}

function stopTracks(stream: StreamLike | null): void {
  if (stream === null) return;
  try {
    for (const t of stream.getTracks()) t.stop();
  } catch {
    // ignored on purpose
  }
}

function isDenied(error: unknown): boolean {
  return error instanceof Error && (error.name === 'NotAllowedError' || error.name === 'SecurityError');
}

export function createCapture(env: CaptureEnv): Capture {
  const strategy = env.strategy ?? MIC_STRATEGY;
  let stream: StreamLike | null = null; // hold strategy only
  let granted = false; // per_turn: permission was given by the probe
  let current: Rec | null = null;
  let generation = 0; // bumped by release, so a late getUserMedia result is not kept

  function open(rec: Rec, s: StreamLike): boolean {
    rec.stream = s;
    setEnabled(s, true);
    try {
      const recorder = env.createRecorder(s);
      recorder.addEventListener('dataavailable', (e) => {
        const data = e.data;
        if (!rec.closed && data !== undefined && data.size > 0) rec.chunks.push(data);
      });
      rec.recorder = recorder;
      recorder.start();
      return true;
    } catch {
      setEnabled(s, false);
      rec.recorder = null;
      return false;
    }
  }

  function abort(rec: Rec): void {
    rec.closed = true;
    rec.chunks.length = 0;
    const recorder = rec.recorder;
    if (recorder !== null && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        // ignored on purpose
      }
    }
    setEnabled(rec.stream, false);
    if (rec.owned) stopTracks(rec.stream);
    if (current === rec) current = null;
  }

  async function acquire(): Promise<'granted' | 'denied' | 'unavailable'> {
    if (stream !== null || granted) return 'granted';
    const mine = generation;
    let s: StreamLike;
    try {
      s = await env.getUserMedia();
    } catch (error) {
      return isDenied(error) ? 'denied' : 'unavailable';
    }
    setEnabled(s, false);
    if (mine !== generation) {
      // The call ended while the prompt was open. Do not keep the microphone.
      stopTracks(s);
      return 'unavailable';
    }
    if (strategy === 'per_turn') {
      stopTracks(s);
      granted = true;
    } else {
      stream = s;
    }
    return 'granted';
  }

  function begin(): boolean {
    if (current !== null) return false;
    if (strategy === 'per_turn') {
      if (!granted) return false;
      const mine = generation;
      const rec: Rec = {
        recorder: null,
        stream: null,
        chunks: [],
        owned: true,
        closed: false,
        ending: false,
        ready: Promise.resolve(false),
      };
      rec.ready = env.getUserMedia().then(
        (s) => {
          if (rec.closed || mine !== generation) {
            stopTracks(s);
            return false;
          }
          if (open(rec, s)) return true;
          stopTracks(s);
          return false;
        },
        () => false,
      );
      current = rec;
      return true;
    }
    if (stream === null) return false;
    const rec: Rec = {
      recorder: null,
      stream,
      chunks: [],
      owned: false,
      closed: false,
      ending: false,
      ready: Promise.resolve(true),
    };
    if (!open(rec, stream)) return false;
    current = rec;
    return true;
  }

  async function end(): Promise<{ ok: true; blob: Blob } | { ok: false }> {
    const rec = current;
    if (rec === null || rec.ending) return { ok: false };
    rec.ending = true;
    await env.delay(RELEASE_TAIL_MS);
    const started = await rec.ready;
    if (rec.closed) return { ok: false };
    const recorder = rec.recorder;
    if (!started || recorder === null) {
      abort(rec);
      return { ok: false };
    }
    try {
      await new Promise<void>((resolve) => {
        recorder.addEventListener('stop', () => resolve());
        recorder.addEventListener('error', () => resolve());
        if (recorder.state === 'inactive') resolve();
        else recorder.stop();
      });
    } catch {
      abort(rec);
      return { ok: false };
    }
    if (rec.closed) return { ok: false };
    const type = recorder.mimeType !== '' ? recorder.mimeType : env.mime;
    const blob = new Blob(rec.chunks, { type });
    abort(rec); // mutes, drops the chunks, and closes a per_turn stream
    return blob.size > 0 ? { ok: true, blob } : { ok: false };
  }

  function discard(): void {
    if (current !== null) abort(current);
    setEnabled(stream, false);
  }

  function release(): void {
    generation += 1;
    if (current !== null) abort(current);
    setEnabled(stream, false);
    stopTracks(stream);
    stream = null;
    granted = false;
  }

  return { acquire, begin, end, discard, release };
}
