// Ports the controller talks to (design 11.1). Types only, no runtime code.
// Each port is an interface so tests can pass scripted fakes (test/call/helpers/fake-ports.ts)
// and the controller never reaches a browser API directly.

import type { Lang } from '../../core';
import type { StartRequest } from '../../shared/api';
import type { Capture } from '../audio/capture';
import type { TapeSound } from '../audio/tape-sound';
import type { ViewModel } from '../model/view-model';
import type { Failure } from '../model/types';
import type { CallerEvent } from '../model/types';
import type { DecodedResponse } from '../protocol/wire';
import type { VoiceInfo, UtterancePlan } from '../speech/voices';

/**
 * What `api.ts` returns after its retry loop (`decide` runs inside the adapter).
 * `response` also carries `callToken` and `page` when it answers `start`.
 */
export type Outcome =
  | { readonly tag: 'response'; readonly response: DecodedResponse }
  | { readonly tag: 'failed'; readonly failure: Failure };

export interface TurnArgs {
  readonly token: string;
  readonly seq: number;
  /** Measured hold length in ms, sent as `X-Audio-Ms`. */
  readonly audioMs: number;
  /** The recorded audio. It lives in memory for this request only (US-13.4). */
  readonly blob: Blob;
}

export interface EventArgs {
  readonly kind: 'event' | 'tick';
  readonly token: string;
  readonly seq: number;
  readonly event: CallerEvent;
}

export interface ApiPort {
  start(req: StartRequest): Promise<Outcome>;
  turn(args: TurnArgs): Promise<Outcome>;
  event(args: EventArgs): Promise<Outcome>;
  /** `navigator.sendBeacon` hangup for `pagehide`. Fire and forget. */
  beacon(token: string, seq: number): void;
}

export interface SpeakHandlers {
  readonly onEnd: () => void;
  readonly onError: () => void;
}

export interface SpeechPort {
  /** The voices known right now. May be empty before the engine has loaded them. */
  getVoices(): readonly VoiceInfo[];
  /** Resolves on a non-empty list, on `voiceschanged`, or at the timeout with the list as it is. */
  whenVoices(timeoutMs: number): Promise<readonly VoiceInfo[]>;
  /** Never throws. Failures go to `onError`. */
  speak(plan: UtterancePlan, handlers: SpeakHandlers): void;
  cancel(): void;
  /** Speaks one silent utterance. Call inside the tap handler. */
  unlock(): void;
}

/** Result of fetching the owner's Tajik greeting clip. */
export type ClipFetch =
  | { readonly status: 'ok'; readonly canPlay: boolean }
  | { readonly status: 'missing' | 'failed' };

export interface ClipHandlers {
  readonly onStarted: () => void;
  readonly onFailed: () => void;
  readonly onEnded: () => void;
  readonly onErrorWhilePlaying: () => void;
}

export interface ClipPort {
  /** Plays a silent WAV from a `blob:` URL on the audio element. Call inside the tap handler. */
  unlock(): void;
  /** Fetches the clip into memory. Bodies above `CLIP_MAX_BYTES` give `failed`. */
  fetch(): Promise<ClipFetch>;
  /** Plays the fetched clip. The object URL is revoked on end, error and stop. */
  play(handlers: ClipHandlers): void;
  /** Stops playback and drops the clip and its object URL. Idempotent. */
  stop(): void;
}

export interface ClockPort {
  now(): number;
  setTimeout(f: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export interface DomPort {
  /** Writes the view-model with `textContent` and attributes only. */
  apply(vm: ViewModel): void;
  /** Shows the small "no voice" text for a language, or hides it with `null`. */
  setNoVoice(lang: Lang | null): void;
}

export interface AnimatorPort {
  /** Types `text` into the line element, then calls `onTyped` once. */
  start(id: number, text: string, onTyped: () => void): void;
  stop(): void;
}

export interface Ports {
  readonly api: ApiPort;
  readonly speech: SpeechPort;
  readonly sound: TapeSound;
  readonly capture: Capture;
  readonly clip: ClipPort;
  readonly clock: ClockPort;
  readonly dom: DomPort;
  readonly animator: AnimatorPort;
}
