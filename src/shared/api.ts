// Wire types for the caller API and the owner API. Types only, no runtime code.
// The Worker and the deck both import this file, so a change here is a contract change.
// All timestamps are integer milliseconds since the Unix epoch (UTC), taken from the Worker clock.
// The classification is called `kind` on the wire (the steering text says `type`).

import type {
  Brief,
  CallerRule,
  CountryConfig,
  FlagReason,
  Lang,
  PromptPage,
  SpeakSpec,
} from '../core';

// Derived from core so this file does not depend on `./pages` (W16). The values match the keys of `PAGES`.
type PageId = PromptPage['from'];

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type ErrorCode =
  | 'bad_request'
  | 'unsupported_media_type'
  | 'payload_too_large'
  | 'audio_too_long'
  | 'rate_limited'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'busy'
  | 'stale'
  | 'setup_closed'
  | 'not_live'
  | 'ai_unavailable'
  | 'internal';

/** Every error response body. The message is a fixed string per code and never echoes input. */
export interface ApiError {
  readonly error: { readonly code: ErrorCode; readonly message: string };
}

// ---------------------------------------------------------------------------
// Caller side: what the call page sends and receives
// ---------------------------------------------------------------------------

/**
 * Effects the call page executes, in order. They carry no verdict, flag, rule,
 * counter, saved number or finish detail. `style: 'possessed'` is a voice hint only.
 */
export type ClientAction =
  | { readonly tag: 'speak'; readonly say: SpeakSpec; readonly style: 'normal' | 'possessed' }
  | { readonly tag: 'listen' }
  | { readonly tag: 'show_keypad' }
  | {
      readonly tag: 'readback';
      readonly number: string;
      readonly spoken: string;
      readonly display: string;
      readonly chunks: readonly string[];
      readonly lang: Lang;
    };

/** Why a call is over, as the caller may learn it. Other end reasons collapse into `done`. */
export type EndKind = 'done' | 'not_taking_calls' | 'out_of_tape' | 'rate_limited';

export interface CallResponse {
  /** State version. The client echoes it in the next request. */
  readonly seq: number;
  readonly serverNowMs: number;
  readonly ended: boolean;
  readonly endKind: EndKind | null;
  /** Set for `out_of_tape` and `rate_limited`. */
  readonly retryAfterSec: number | null;
  readonly actions: readonly ClientAction[];
}

/** `POST /api/call/start` body. An invalid `deviceId` is ignored, not rejected. */
export interface StartRequest {
  readonly lang: Lang;
  /** The value of `?from=`. Anything that is not a key of `PAGES` becomes `default`. */
  readonly page?: string;
  /** 16 to 64 characters from `[A-Za-z0-9_-]`. */
  readonly deviceId?: string;
}

export interface StartResponse extends CallResponse {
  /** Returned once. Only its SHA-256 is stored. */
  readonly callToken: string;
  readonly page: PageId;
}

/** The only events a caller may send. Every other core event is produced by the Worker. */
export type CallerEvent =
  | { readonly tag: 'speech_done' }
  | { readonly tag: 'silence' }
  | { readonly tag: 'digits_typed'; readonly digits: string }
  | { readonly tag: 'confirm_yes' }
  | { readonly tag: 'confirm_no' }
  | { readonly tag: 'keypad_opened' }
  | { readonly tag: 'refused_number' }
  | { readonly tag: 'haunt_tick' }
  | { readonly tag: 'hangup' };

/** `POST /api/call/event` body. The token may instead come in `X-Call-Token` (for `sendBeacon`). */
export interface CallEventRequest {
  readonly token?: string;
  readonly seq: number;
  readonly event: CallerEvent;
}

/** Headers of `POST /api/call/turn`. The body is the audio bytes. */
export interface CallTurnHeaders {
  readonly 'X-Call-Token': string;
  readonly 'X-Call-Seq': string;
  readonly 'X-Audio-Ms': string;
  readonly 'Content-Type': string;
}

// ---------------------------------------------------------------------------
// Owner side: tracks
// ---------------------------------------------------------------------------

export type TrackStatus = 'live' | 'classifying' | 'done';

export interface LiveInfo {
  readonly phase: 'screening' | 'haunt';
  readonly hauntStartedAtMs: number | null;
  /** `hauntElapsedMs`, computed by the Worker at response time and capped at 600 000. */
  readonly hauntMs: number;
  readonly serverNowMs: number;
  readonly pendingOwnerCommand: 'haunt' | 'stop' | null;
}

export interface TrackSummary {
  /** Random and opaque. */
  readonly id: string;
  readonly createdAt: number;
  readonly status: TrackStatus;
  readonly source: 'call' | 'check_message';
  /** For the tape label ("Page 100: station line"). */
  readonly page: PageId;
  readonly read: boolean;
  /** A snoozed caller whose `notify_after` is still in the future. */
  readonly held: boolean;
  /** Null while the call is live or classifying. */
  readonly brief: Omit<Brief, 'transcript'> | null;
  readonly flags: readonly FlagReason[];
  /** The name the owner gave. Never the name the model heard (`brief.callerName`). */
  readonly caller: { readonly id: string; readonly name: string } | null;
  /** Calls from the same caller or device, this one included. */
  readonly repeatCount: number;
  /** Earlier tracks from the same device, newest first, at most 5. */
  readonly ghostIds: readonly string[];
  readonly live: LiveInfo | null;
}

export type TranscriptLine =
  | { readonly role: 'caller'; readonly text: string; readonly atMs: number }
  /** The deck renders and speaks the machine's side from the i18n table. */
  | { readonly role: 'machine'; readonly say: SpeakSpec; readonly atMs: number };

export interface TrackDetail extends TrackSummary {
  readonly brief: Brief | null;
  readonly lines: readonly TranscriptLine[];
}

/** Query string of `GET /api/owner/tracks`. `limit` defaults to 30, at most 100. */
export interface ListTracksQuery {
  readonly kind?: 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED';
  readonly read?: boolean;
  readonly status?: TrackStatus;
  /** `1` includes held (snoozed) tracks. */
  readonly held?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ListTracksResponse {
  readonly tracks: readonly TrackSummary[];
  readonly nextCursor: string | null;
}

/** `PATCH /api/owner/tracks/:id`. Other fields are rejected. */
export interface PatchTrackRequest {
  readonly read: boolean;
}

/** `DELETE /api/owner/tracks` body. */
export interface DeleteAllRequest {
  readonly confirm: 'delete-all';
}

export interface DeleteAllResponse {
  readonly deleted: {
    readonly tracks: number;
    readonly callers: number;
    readonly clip: 0 | 1;
    readonly sessions: number;
  };
}

// ---------------------------------------------------------------------------
// Owner side: auth
// ---------------------------------------------------------------------------

/** `POST /api/owner/setup` body. The setup secret travels in `X-Setup-Token`. */
export interface SetupRequest {
  /** 6 to 12 digits. */
  readonly pin: string;
}

/** Returned once by setup and by a link change. */
export interface DeckLinkResponse {
  readonly deckPath: string;
  readonly deckUrl: string;
}

export interface LoginRequest {
  readonly link: string;
  readonly pin: string;
}

export interface LoginResponse {
  readonly ok: true;
}

export interface ChangePinRequest {
  readonly oldPin: string;
  readonly newPin: string;
}

export interface ChangeLinkRequest {
  readonly pin: string;
}

// ---------------------------------------------------------------------------
// Owner side: callers and settings
// ---------------------------------------------------------------------------

export type SnoozeFor = '1h' | 'tonight' | 'until_cleared';

export interface CallerRecord {
  readonly id: string;
  readonly name: string;
  readonly rule: CallerRule;
  readonly snoozeUntilMs: number | null;
  readonly personalGreeting: string | null;
  /** Null means follow the settings. */
  readonly hauntEnabled: boolean | null;
  readonly createdAt: number;
  readonly lastSeenAt: number | null;
  /** Whether a hash is stored. The hash itself never leaves the Worker. */
  readonly matchesDevice: boolean;
  readonly matchesNumber: boolean;
}

/** `PUT /api/owner/tracks/:id/caller` body. `name` is 1 to 60 characters. */
export interface PutTrackCallerRequest {
  readonly name: string;
  readonly rule?: CallerRule;
  readonly snoozeFor?: SnoozeFor;
  /** At most 200 characters, owner text spoken as written. */
  readonly personalGreeting?: string;
  readonly hauntEnabled?: boolean;
}

/** `PUT /api/owner/callers/:id` body. Every field is optional. */
export interface PutCallerRequest {
  readonly name?: string;
  readonly rule?: CallerRule;
  readonly snoozeFor?: SnoozeFor;
  readonly personalGreeting?: string;
  readonly hauntEnabled?: boolean;
}

export interface ListCallersResponse {
  readonly callers: readonly CallerRecord[];
}

export interface QuietHours {
  readonly enabled: boolean;
  /** `HH:MM`, 24-hour. */
  readonly start: string;
  /** `HH:MM`, 24-hour. */
  readonly end: string;
  /** IANA time zone name. */
  readonly tz: string;
}

export interface Settings {
  readonly ownerLang: Lang;
  readonly defaultRule: 'answer' | 'ignore' | 'haunt';
  readonly hauntEnabled: boolean;
  readonly quietHours: QuietHours;
  readonly defaultCountry: CountryConfig;
  /** Read-only. */
  readonly retentionDays: 30;
  /** Read-only. */
  readonly hasGreetingClip: boolean;
}

/** `PUT /api/owner/settings` body. */
export type PutSettingsRequest = Omit<Settings, 'retentionDays' | 'hasGreetingClip'>;

// ---------------------------------------------------------------------------
// Owner side: Haunt, live view, check a message, greeting clip
// ---------------------------------------------------------------------------

/** `POST /api/owner/tracks/:id/haunt` body. */
export interface HauntRequest {
  readonly action: 'start' | 'stop';
  /** With `start` on a track that is not live: set the caller rule to `haunt` for that device. */
  readonly remember?: boolean;
}

/** 202 with `LiveInfo` for a live track, 200 `{ ok: true }` for `remember` only. */
export type HauntResponse = LiveInfo | { readonly ok: true };

export interface LiveResponse {
  readonly serverNowMs: number;
  readonly calls: readonly TrackSummary[];
}

/** `POST /api/owner/check` JSON body, at most 4 000 characters. The audio form carries `X-Audio-Ms` instead. */
export interface CheckMessageRequest {
  readonly text: string;
}

/** Response of `POST /api/owner/check`: a track with `status: 'done'`. */
export type CheckMessageResponse = TrackDetail;
