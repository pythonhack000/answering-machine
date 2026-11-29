// Types of the pure call-page model (design 4.3, 5.1, 5.2). Plain data only, no runtime code.
// Everything here survives JSON.parse(JSON.stringify(x)), so tests can compare models by value.

import type { Lang } from '../../core';
import type { EndKind } from '../../shared/api';
import type { PageId } from '../../shared/pages';
import type { PadKey } from '../input/keypad';
import type { DecodedResponse, WireAction } from '../protocol/wire';

/**
 * Why this browser can or cannot run a call. Checked once at load (US-05.2).
 * `model/support.ts` keeps a structurally identical local copy.
 */
export type Support =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'insecure' | 'no_mic_api' | 'no_recorder' | 'no_mime' };

/**
 * The events the page ever sends, a subset of the Worker's `CallerEvent` in `shared/api.ts`.
 * `silence` and `keypad_opened` are accepted by the Worker and never sent by the page (D6).
 */
export type CallerEvent =
  | { readonly tag: 'speech_done' }
  | { readonly tag: 'confirm_yes' }
  | { readonly tag: 'confirm_no' }
  | { readonly tag: 'digits_typed'; readonly digits: string }
  | { readonly tag: 'refused_number' }
  | { readonly tag: 'haunt_tick' }
  | { readonly tag: 'hangup' };

export interface ShownLine {
  /** Increases by 1 per line, per page load. */
  readonly id: number;
  /** Final text, already rendered by the reducer (D4). */
  readonly text: string;
  /** `say.lang`. Drives the `lang` attribute and the voice. */
  readonly lang: Lang;
  /** A voice hint only. It never reaches the view-model (US-18.3). */
  readonly style: 'normal' | 'possessed';
  /** The Tajik greeting clip path (US-10.3). */
  readonly clip: boolean;
}

export type EndScreen =
  | { readonly kind: 'done' }
  | { readonly kind: 'hung_up' }
  | { readonly kind: 'not_taking_calls' }
  | { readonly kind: 'out_of_tape' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'line_dropped' }
  | { readonly kind: 'rate_limited'; readonly waitMin: number | null };

/** What `net-plan` decided after its retries (design 6.2). */
export type Failure =
  | { readonly tag: 'end'; readonly screen: EndScreen }
  | { readonly tag: 'recoverable'; readonly hint: 'hold_hint' | 'send_failed' };

export type RequestKind = 'start' | 'turn' | 'event' | 'tick';

export interface InFlight {
  readonly kind: RequestKind;
  /** The event being sent, or null for `start` and `turn`. */
  readonly event: CallerEvent | null;
}

export interface Live {
  readonly wire: { readonly token: string; readonly seq: number };
  readonly inFlight: InFlight | null;
  /** Actions not yet executed. Unknown actions stay in the list and are skipped by the pump. */
  readonly queue: readonly WireAction[];
  /** The server ended the call. Finish when the queue drains. */
  readonly respEnded: EndKind | null;
  /** Send `speech_done` when the queue drains. */
  readonly speechDoneDue: boolean;
  readonly responseHadListen: boolean;
  /** The response being executed answers `digits_typed`. */
  readonly digitsResponse: boolean;
  /** The seconds the Worker asked the caller to wait, kept for the `rate_limited` screen. */
  readonly retryAfterSec: number | null;
  /** The current or last machine line. */
  readonly line: ShownLine | null;
  readonly lineActive: boolean;
  readonly talk: 'off' | 'arming' | 'ready' | 'held' | 'stopping';
  /** `audioMs` of a finished recording waiting for the in-flight request to end (D5). */
  readonly turnQueued: number | null;
  readonly readback: { readonly display: string; readonly spoken: string } | null;
  /** Display of the last number read back. Memory only. */
  readonly lastReadback: string | null;
  /** Set when the closing line follows a read-back with no retry between (R-7). */
  readonly confirmedDisplay: string | null;
  readonly typeNumberVisible: boolean;
  readonly keypad: { readonly open: boolean; readonly value: string; readonly invalid: boolean };
  readonly hint: 'hold_hint' | 'send_failed' | 'number_noted' | null;
  /** The last executed `speak` had `style: 'possessed'`. Drives ticks only. */
  readonly hauntWait: boolean;
  /** Bumps on interaction and re-arms the idle timer. */
  readonly activity: number;
}

export interface HangupTail {
  readonly token: string;
  readonly seq: number;
  readonly state: 'queued' | 'sent';
}

export type Stage =
  | { readonly tag: 'intro'; readonly support: Support; readonly micBlocked: boolean }
  | { readonly tag: 'connecting'; readonly step: 'mic' | 'start' }
  | { readonly tag: 'live'; readonly live: Live }
  | {
      readonly tag: 'ended';
      readonly end: EndScreen;
      readonly line: ShownLine | null;
      readonly number: string | null;
      readonly tail: HangupTail | null;
    };

export interface Model {
  readonly pickedLang: Lang;
  /** `pickedLang`, then the `lang` of the latest machine line (US-03.4). */
  readonly chromeLang: Lang;
  readonly page: PageId;
  readonly reducedMotion: boolean;
  readonly stage: Stage;
  readonly nextLineId: number;
}

export type Input =
  | { readonly tag: 'lang_picked'; readonly lang: Lang }
  | { readonly tag: 'call_tapped' }
  | { readonly tag: 'mic_result'; readonly result: 'granted' | 'denied' | 'unavailable' }
  // A start response also carries `callToken`. `reduce` reads it only when `req` is 'start'.
  | {
      readonly tag: 'response';
      readonly req: RequestKind;
      readonly event: CallerEvent | null;
      readonly response: DecodedResponse;
    }
  | { readonly tag: 'request_failed'; readonly req: RequestKind; readonly failure: Failure }
  // Typing and speech done, plus LINE_PAUSE_MS.
  | { readonly tag: 'line_finished'; readonly id: number }
  | { readonly tag: 'beep_done' }
  | { readonly tag: 'press' }
  | { readonly tag: 'release'; readonly heldMs: number }
  | { readonly tag: 'recording_ready'; readonly audioMs: number }
  | { readonly tag: 'recording_failed' }
  | { readonly tag: 'recording_cancelled' }
  | { readonly tag: 'confirm'; readonly answer: 'yes' | 'no' }
  | { readonly tag: 'keypad_open' }
  | { readonly tag: 'keypad_key'; readonly key: PadKey }
  | { readonly tag: 'keypad_back' }
  | { readonly tag: 'keypad_submit' }
  | { readonly tag: 'no_number' }
  | { readonly tag: 'hangup_tapped' }
  | { readonly tag: 'tick' }
  | { readonly tag: 'idle_timeout' }
  | { readonly tag: 'interaction' }
  | { readonly tag: 'hint_timeout' }
  | { readonly tag: 'pagehide' }
  | { readonly tag: 'reduced_motion'; readonly value: boolean };

/**
 * Plain-data commands for the shell. The `api_*` commands carry the token and `seq`
 * they must use, so "the seq sent is the seq of the last applied response" is checked
 * on the reducer's output (design 5.2).
 */
export type Cmd =
  | { readonly tag: 'sound'; readonly name: 'clunk' | 'beep' }
  | { readonly tag: 'unlock_speech' }
  | { readonly tag: 'unlock_clip_audio' }
  | { readonly tag: 'request_mic' }
  | { readonly tag: 'release_mic' }
  | { readonly tag: 'api_start'; readonly lang: Lang; readonly page: PageId }
  | {
      readonly tag: 'api_event';
      readonly kind: 'event' | 'tick';
      readonly token: string;
      readonly seq: number;
      readonly event: CallerEvent;
    }
  | { readonly tag: 'api_turn'; readonly token: string; readonly seq: number; readonly audioMs: number }
  | { readonly tag: 'beacon_hangup'; readonly token: string; readonly seq: number }
  | { readonly tag: 'show_line'; readonly line: ShownLine }
  // Stop typing, speech, clip and hiss.
  | { readonly tag: 'cancel_line' }
  | { readonly tag: 'start_recording' }
  | { readonly tag: 'stop_recording'; readonly audioMs: number }
  | { readonly tag: 'discard_recording' }
  | { readonly tag: 'focus_screen' };
