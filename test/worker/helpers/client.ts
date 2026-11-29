// A caller's side of the HTTP API for the Phase 13 scenario tests (W132, design 11.1).
//
// `CallerClient` drives `POST /api/call/start`, `/turn` and `/event` through `App.fetch`, so
// every request goes through the real router and handlers. It keeps the two things a real call
// page keeps: the call token and `seq`, the state version the server returned last. Each method
// returns the parsed response together with the HTTP status, so a test can assert on 409, 413,
// 429 and so on without catching exceptions.
//
// `turn(whisperText, ...)` needs the fake model, because the Worker transcribes the upload
// through the adapter and the fake answers only what was scripted. The client queues
// `whisperText` on the fake right before it sends the audio, then sends a small invented body.
// The body is never real audio and is never compared with anything.
//
// All data is invented. The token and device id are not credentials.

import type {
  CallResponse,
  CallerEvent,
  StartRequest,
  StartResponse,
} from '../../../src/shared/api';
import type { Lang } from '../../../src/core';
import type { App } from './app';
import type { FakeAi } from './fake-ai';

const ORIGIN = 'https://answering-machine.example';

// The Workers runtime does not set Content-Length for `new Request(url, { body })`, and the
// router answers 413 to a body route without it, so every body gets an exact length here.
function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

// Fixed so repeat-caller scenarios can reuse one device. 16 to 64 characters of [A-Za-z0-9_-].
export const DEFAULT_DEVICE_ID = 'invented-device-0001';

export interface Reply<T> {
  readonly status: number;
  /** Parsed JSON body, or `null` when the body is empty or not JSON. */
  readonly body: T | null;
  readonly headers: Headers;
}

export interface StartOptions {
  readonly lang?: Lang;
  /** The value of `?from=`. Sent as `page`. */
  readonly page?: string;
  /** Pass `null` to send no device id. Default is `DEFAULT_DEVICE_ID`. */
  readonly deviceId?: string | null;
}

export interface TurnOptions {
  /** Declared length of the audio. Sent as `X-Audio-Ms`. Default 5 000. */
  readonly audioMs?: number;
  /** Raw Whisper language code the fake reports, for example `ru`. Default none. */
  readonly lang?: string | null;
  /** Duration the fake reports for Whisper. Default none. */
  readonly whisperMs?: number | null;
  /** Size of the invented upload body. Default 2 048 bytes. */
  readonly bytes?: number;
  /** Send this `seq` instead of the tracked one, to test stale and replayed requests. */
  readonly seq?: number;
  /** Send this token instead of the tracked one. */
  readonly token?: string;
  /** Override the audio `Content-Type`. Default `audio/webm;codecs=opus`. */
  readonly contentType?: string;
  /** Do not queue a Whisper answer. Use when the request must not reach Whisper, or the test scripted it. */
  readonly skipScript?: boolean;
  /** Send `X-Audio-Ms` as this raw string, to test bad headers. */
  readonly rawAudioMs?: string;
}

export interface EventOptions {
  readonly seq?: number;
  readonly token?: string;
  /** Send the token in `X-Call-Token` instead of the body, as `sendBeacon` does. */
  readonly tokenInHeader?: boolean;
}

export interface ClientOptions {
  readonly app: App;
  /** Needed by `turn`. Leave out for clients that only send events. */
  readonly ai?: FakeAi;
  /** Sent as `CF-Connecting-IP`. Default `203.0.113.7`, a documentation address. */
  readonly ip?: string;
}

export class CallerClient {
  private readonly app: App;
  private readonly ai: FakeAi | undefined;
  private readonly ip: string;
  private tokenValue: string | null = null;
  private seqValue = 0;
  private endedValue = false;

  constructor(options: ClientOptions) {
    this.app = options.app;
    this.ai = options.ai;
    this.ip = options.ip ?? '203.0.113.7';
  }

  /** The call token from the last `start`, or `null` before it. */
  get token(): string | null {
    return this.tokenValue;
  }

  /** The `seq` the next request will send: the last one the server returned. */
  get seq(): number {
    return this.seqValue;
  }

  /** True after any response that said `ended: true`. */
  get ended(): boolean {
    return this.endedValue;
  }

  /** Reset the tracked `seq`, for tests that replay an old value on purpose. */
  setSeq(seq: number): void {
    this.seqValue = seq;
  }

  async start(options: StartOptions = {}): Promise<Reply<StartResponse>> {
    const deviceId = options.deviceId === undefined ? DEFAULT_DEVICE_ID : options.deviceId;
    const payload: { -readonly [K in keyof StartRequest]: StartRequest[K] } = {
      lang: options.lang ?? 'en',
    };
    if (options.page !== undefined) payload.page = options.page;
    if (deviceId !== null) payload.deviceId = deviceId;

    const json = JSON.stringify(payload);
    const reply = await this.send<StartResponse>(
      new Request(`${ORIGIN}/api/call/start`, {
        method: 'POST',
        headers: this.headers({
          'Content-Type': 'application/json',
          'Content-Length': String(utf8Length(json)),
        }),
        body: json,
      }),
    );
    if (reply.status === 200 && reply.body !== null) {
      this.tokenValue = reply.body.callToken;
      this.track(reply.body);
    }
    return reply;
  }

  /** The caller's browser finished playing the machine's line. */
  speechDone(options: EventOptions = {}): Promise<Reply<CallResponse>> {
    return this.event({ tag: 'speech_done' }, options);
  }

  /** The caller said nothing, or the browser heard nothing. */
  silence(options: EventOptions = {}): Promise<Reply<CallResponse>> {
    return this.event({ tag: 'silence' }, options);
  }

  /** One spoken turn. Queues `whisperText` on the fake model, then uploads an invented audio body. */
  async turn(whisperText: string, options: TurnOptions = {}): Promise<Reply<CallResponse>> {
    const token = options.token ?? this.tokenValue;
    if (token === null) throw new Error('CallerClient.turn: call start() first, or pass options.token.');

    if (options.skipScript !== true) {
      if (this.ai === undefined) {
        throw new Error('CallerClient.turn: pass `ai` to the constructor so the Whisper answer can be scripted.');
      }
      this.ai.script.transcribe({
        text: whisperText,
        lang: options.lang ?? null,
        durationMs: options.whisperMs ?? null,
      });
    }

    const audioMs = options.rawAudioMs ?? String(options.audioMs ?? 5_000);
    const body = new Uint8Array(options.bytes ?? 2_048).fill(1);
    const reply = await this.send<CallResponse>(
      new Request(`${ORIGIN}/api/call/turn`, {
        method: 'POST',
        headers: this.headers({
          'Content-Type': options.contentType ?? 'audio/webm;codecs=opus',
          'X-Call-Token': token,
          'X-Call-Seq': String(options.seq ?? this.seqValue),
          'X-Audio-Ms': audioMs,
          'Content-Length': String(body.byteLength),
        }),
        body,
      }),
    );
    if (reply.status === 200 && reply.body !== null) this.track(reply.body);
    return reply;
  }

  /** Keypad digits. Typed digits beat transcribed ones (US-12). */
  typeDigits(digits: string, options: EventOptions = {}): Promise<Reply<CallResponse>> {
    return this.event({ tag: 'digits_typed', digits }, options);
  }

  /** The caller answers the read-back. */
  confirm(yes: boolean, options: EventOptions = {}): Promise<Reply<CallResponse>> {
    return this.event({ tag: yes ? 'confirm_yes' : 'confirm_no' }, options);
  }

  keypadOpened(options: EventOptions = {}): Promise<Reply<CallResponse>> {
    return this.event({ tag: 'keypad_opened' }, options);
  }

  refuseNumber(options: EventOptions = {}): Promise<Reply<CallResponse>> {
    return this.event({ tag: 'refused_number' }, options);
  }

  hangup(options: EventOptions = {}): Promise<Reply<CallResponse>> {
    return this.event({ tag: 'hangup' }, options);
  }

  /** The call page's clock beat while Haunt runs. The Worker checks the 10 minute cap on it. */
  haunt_tick(options: EventOptions = {}): Promise<Reply<CallResponse>> {
    return this.event({ tag: 'haunt_tick' }, options);
  }

  /** Any caller event, with the tracked token and `seq` unless overridden. */
  async event(event: CallerEvent, options: EventOptions = {}): Promise<Reply<CallResponse>> {
    const token = options.token ?? this.tokenValue;
    if (token === null) throw new Error('CallerClient.event: call start() first, or pass options.token.');
    const seq = options.seq ?? this.seqValue;

    const headers = this.headers({ 'Content-Type': 'application/json' });
    const payload: { token?: string; seq: number; event: CallerEvent } = { seq, event };
    if (options.tokenInHeader === true) headers.set('X-Call-Token', token);
    else payload.token = token;

    const json = JSON.stringify(payload);
    headers.set('Content-Length', String(utf8Length(json)));
    const reply = await this.send<CallResponse>(
      new Request(`${ORIGIN}/api/call/event`, {
        method: 'POST',
        headers,
        body: json,
      }),
    );
    if (reply.status === 200 && reply.body !== null) this.track(reply.body);
    return reply;
  }

  private headers(extra: Record<string, string>): Headers {
    const h = new Headers(extra);
    h.set('CF-Connecting-IP', this.ip);
    return h;
  }

  // Follows only a response the server accepted. A 4xx leaves `seq` where it was, as the
  // real call page does, so the next request can retry with the right value.
  private track(body: CallResponse): void {
    this.seqValue = body.seq;
    if (body.ended) this.endedValue = true;
  }

  private async send<T>(request: Request): Promise<Reply<T>> {
    const response = await this.app.fetch(request);
    const text = await response.text();
    let body: T | null = null;
    if (text !== '') {
      try {
        body = JSON.parse(text) as T;
      } catch {
        body = null;
      }
    }
    return { status: response.status, body, headers: response.headers };
  }
}
