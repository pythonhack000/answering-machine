// The owner's side of the HTTP API for the Phase 13 scenario tests (W133, design 11.1).
//
// `OwnerClient` drives `/api/owner/*` through `App.fetch`, so every request goes through the
// real router, session check and handlers. It keeps what a real deck keeps: the deck link
// token that setup returned and the session cookie that login set. Each method returns the
// parsed JSON body together with the HTTP status, so a test can assert on 401, 404, 409 and
// so on without catching exceptions.
//
// Methods that need the session send the cookie the client holds. A test that wants an
// unauthenticated request calls `clearSession()` first, or builds a second client.
//
// `check(...)` with audio needs the fake model, because the Worker transcribes the upload
// through the adapter and the fake answers only what was scripted. The client queues the
// transcript on the fake right before it sends the audio. The body is invented bytes.
//
// All data is invented. The PIN, setup token and link are not credentials.

import type {
  CallerRecord,
  CheckMessageResponse,
  DeckLinkResponse,
  DeleteAllResponse,
  HauntRequest,
  HauntResponse,
  ListCallersResponse,
  ListTracksQuery,
  ListTracksResponse,
  LiveResponse,
  LoginResponse,
  PatchTrackRequest,
  PutCallerRequest,
  PutSettingsRequest,
  PutTrackCallerRequest,
  Settings,
  TrackDetail,
  TrackSummary,
} from '../../../src/shared/api';
import { TEST_SECRETS } from './app';
import type { App } from './app';
import type { Reply } from './client';
import type { FakeAi } from './fake-ai';

const ORIGIN = 'https://answering-machine.example';

// The name of the session cookie (US-21.8). Only its `name=value` part goes back to the server.
const SESSION_COOKIE = '__Host-session';

export const DEFAULT_PIN = '123456';

export interface OwnerClientOptions {
  readonly app: App;
  /** Needed by `check` with audio. Leave out for clients that never send a voice message. */
  readonly ai?: FakeAi;
  /** Sent as `CF-Connecting-IP`. Default `198.51.100.9`, a documentation address. */
  readonly ip?: string;
  /** Sent as `X-Setup-Token` by `setup`. Default is the invented token of `TEST_SECRETS`. */
  readonly setupToken?: string;
}

export interface SetupOptions {
  readonly pin?: string;
  /** Send this setup token instead of the default. Use `null` to send none. */
  readonly token?: string | null;
}

export interface LoginOptions {
  /** Default is the link token that `setup` returned. */
  readonly link?: string;
  readonly pin?: string;
}

export interface CheckOptions {
  /** Invented audio size. Only used with `voice`. Default 2 048 bytes. */
  readonly bytes?: number;
}

export interface CheckVoiceOptions extends CheckOptions {
  /** What the fake Whisper returns for the upload. */
  readonly transcript: string;
  /** Raw Whisper language code the fake reports, for example `ru`. Default none. */
  readonly lang?: string | null;
  /** Declared length of the audio. Sent as `X-Audio-Ms`. Default 5 000. */
  readonly audioMs?: number;
  /** Send `X-Audio-Ms` as this raw string, to test bad headers. */
  readonly rawAudioMs?: string;
  /** Do not queue a Whisper answer. Use when the test scripted it or the request must not reach Whisper. */
  readonly skipScript?: boolean;
}

export class OwnerClient {
  private readonly app: App;
  private readonly ai: FakeAi | undefined;
  private readonly ip: string;
  private readonly setupToken: string;
  private linkValue: string | null = null;
  private pinValue: string = DEFAULT_PIN;
  private cookieValue: string | null = null;

  constructor(options: OwnerClientOptions) {
    this.app = options.app;
    this.ai = options.ai;
    this.ip = options.ip ?? '198.51.100.9';
    this.setupToken = options.setupToken ?? TEST_SECRETS.setupToken;
  }

  /** The deck link token from the last successful `setup`, or `null`. */
  get link(): string | null {
    return this.linkValue;
  }

  /** The PIN this client set up with, used by `login` unless overridden. */
  get pin(): string {
    return this.pinValue;
  }

  /** The `name=value` session cookie from the last successful login, or `null`. */
  get cookie(): string | null {
    return this.cookieValue;
  }

  /** Forget the session, so the next request is sent without a cookie. */
  clearSession(): void {
    this.cookieValue = null;
  }

  /** Use a cookie from another client, or a made-up one, to test invalid sessions. */
  setCookie(cookie: string | null): void {
    this.cookieValue = cookie;
  }

  // ---- auth ----

  /** `POST /api/owner/setup`. Remembers the link token and PIN on success. */
  async setup(options: SetupOptions = {}): Promise<Reply<DeckLinkResponse>> {
    const pin = options.pin ?? DEFAULT_PIN;
    const token = options.token === undefined ? this.setupToken : options.token;
    const headers = this.headers({ 'Content-Type': 'application/json' });
    if (token !== null) headers.set('X-Setup-Token', token);
    const payload = JSON.stringify({ pin });
    headers.set('Content-Length', String(utf8Length(payload)));

    const reply = await this.send<DeckLinkResponse>(
      new Request(`${ORIGIN}/api/owner/setup`, {
        method: 'POST',
        headers,
        body: payload,
      }),
    );
    if (reply.status === 201 && reply.body !== null) {
      this.linkValue = linkTokenOf(reply.body.deckPath);
      this.pinValue = pin;
    }
    return reply;
  }

  /** `POST /api/owner/login`. Keeps the session cookie on success. */
  async login(options: LoginOptions = {}): Promise<Reply<LoginResponse>> {
    const link = options.link ?? this.linkValue;
    if (link === null) throw new Error('OwnerClient.login: call setup() first, or pass options.link.');
    const pin = options.pin ?? this.pinValue;

    const payload = JSON.stringify({ link, pin });
    const reply = await this.send<LoginResponse>(
      new Request(`${ORIGIN}/api/owner/login`, {
        method: 'POST',
        headers: this.headers(
          { 'Content-Type': 'application/json', 'Content-Length': String(utf8Length(payload)) },
          false,
        ),
        body: payload,
      }),
    );
    if (reply.status === 200) {
      const cookie = cookiePair(reply.headers.get('Set-Cookie'));
      if (cookie !== null) this.cookieValue = cookie;
    }
    return reply;
  }

  /** `POST /api/owner/logout`. Forgets the cookie when the server accepted it. */
  async logout(): Promise<Reply<null>> {
    const reply = await this.send<null>(this.request('POST', '/api/owner/logout'));
    if (reply.status === 204) this.cookieValue = null;
    return reply;
  }

  /** `PUT /api/owner/pin`. Remembers the new PIN on success. */
  async changePin(oldPin: string, newPin: string): Promise<Reply<null>> {
    const reply = await this.send<null>(this.request('PUT', '/api/owner/pin', { oldPin, newPin }));
    if (reply.status === 204) this.pinValue = newPin;
    return reply;
  }

  /** `PUT /api/owner/link`. All sessions die, so the cookie is dropped. Remembers the new link. */
  async changeLink(pin: string = this.pinValue): Promise<Reply<DeckLinkResponse>> {
    const reply = await this.send<DeckLinkResponse>(this.request('PUT', '/api/owner/link', { pin }));
    if (reply.status === 200 && reply.body !== null) {
      this.linkValue = linkTokenOf(reply.body.deckPath);
      this.cookieValue = null;
    }
    return reply;
  }

  // ---- tracks ----

  /** `GET /api/owner/tracks` with the query of `ListTracksQuery`. Values are sent as given. */
  list(query: ListTracksQuery = {}): Promise<Reply<ListTracksResponse>> {
    const params = new URLSearchParams();
    if (query.kind !== undefined) params.set('kind', query.kind);
    if (query.read !== undefined) params.set('read', query.read ? '1' : '0');
    if (query.status !== undefined) params.set('status', query.status);
    if (query.held !== undefined) params.set('held', query.held ? '1' : '0');
    if (query.cursor !== undefined) params.set('cursor', query.cursor);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    const qs = params.toString();
    return this.send(this.request('GET', `/api/owner/tracks${qs === '' ? '' : `?${qs}`}`));
  }

  /** `GET /api/owner/tracks?...` with a raw query string, for tests of bad filter values. */
  listRaw(rawQuery: string): Promise<Reply<ListTracksResponse>> {
    const qs = rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery;
    return this.send(this.request('GET', `/api/owner/tracks${qs === '' ? '' : `?${qs}`}`));
  }

  /** `GET /api/owner/tracks/:id`. */
  detail(id: string): Promise<Reply<TrackDetail>> {
    return this.send(this.request('GET', `/api/owner/tracks/${id}`));
  }

  /** `PATCH /api/owner/tracks/:id`. */
  markRead(id: string, read = true): Promise<Reply<TrackSummary>> {
    const body: PatchTrackRequest = { read };
    return this.send(this.request('PATCH', `/api/owner/tracks/${id}`, body));
  }

  /** `DELETE /api/owner/tracks/:id`. */
  delete(id: string): Promise<Reply<null>> {
    return this.send(this.request('DELETE', `/api/owner/tracks/${id}`));
  }

  /** `DELETE /api/owner/tracks` with the confirmation. Pass another `confirm` to test the refusal. */
  deleteAll(confirm: string = 'delete-all'): Promise<Reply<DeleteAllResponse>> {
    return this.send(this.request('DELETE', '/api/owner/tracks', { confirm }));
  }

  /** `GET /api/owner/live`. */
  live(): Promise<Reply<LiveResponse>> {
    return this.send(this.request('GET', '/api/owner/live'));
  }

  // ---- settings ----

  /**
   * With no argument, `GET /api/owner/settings`. With a body, `PUT /api/owner/settings`.
   * The body is sent as given, so a test can include read-only fields to see them rejected.
   */
  settings(): Promise<Reply<Settings>>;
  settings(body: PutSettingsRequest | Readonly<Record<string, unknown>>): Promise<Reply<Settings>>;
  settings(body?: PutSettingsRequest | Readonly<Record<string, unknown>>): Promise<Reply<Settings>> {
    if (body === undefined) return this.send(this.request('GET', '/api/owner/settings'));
    return this.send(this.request('PUT', '/api/owner/settings', body));
  }

  // ---- Haunt ----

  /** `POST /api/owner/tracks/:id/haunt`. `action` is `start` or `stop`. */
  haunt(id: string, action: HauntRequest['action'], remember?: boolean): Promise<Reply<HauntResponse>> {
    const body: { -readonly [K in keyof HauntRequest]: HauntRequest[K] } = { action };
    if (remember !== undefined) body.remember = remember;
    return this.send(this.request('POST', `/api/owner/tracks/${id}/haunt`, body));
  }

  // ---- check a message ----

  /** `POST /api/owner/check` with pasted text. */
  check(text: string): Promise<Reply<CheckMessageResponse>> {
    return this.send(this.request('POST', '/api/owner/check', { text }));
  }

  /** `POST /api/owner/check-voice`. Queues `transcript` on the fake model, then uploads invented audio. */
  async checkVoice(options: CheckVoiceOptions): Promise<Reply<CheckMessageResponse>> {
    if (options.skipScript !== true) {
      if (this.ai === undefined) {
        throw new Error('OwnerClient.checkVoice: pass `ai` to the constructor so the Whisper answer can be scripted.');
      }
      this.ai.script.transcribe({
        text: options.transcript,
        lang: options.lang ?? null,
        durationMs: null,
      });
    }
    const audio = new Uint8Array(options.bytes ?? 2_048).fill(1);
    const headers = this.headers({
      'Content-Type': 'audio/webm;codecs=opus',
      'Content-Length': String(audio.byteLength),
      'X-Audio-Ms': options.rawAudioMs ?? String(options.audioMs ?? 5_000),
    });
    return this.send(
      new Request(`${ORIGIN}/api/owner/check-voice`, {
        method: 'POST',
        headers,
        body: audio,
      }),
    );
  }

  // ---- callers ----

  /** `GET /api/owner/callers`. */
  callers(): Promise<Reply<ListCallersResponse>> {
    return this.send(this.request('GET', '/api/owner/callers'));
  }

  /** `PUT /api/owner/tracks/:id/caller`: name the caller of a track and set the rule. */
  nameCaller(trackId: string, body: PutTrackCallerRequest): Promise<Reply<CallerRecord>> {
    return this.send(this.request('PUT', `/api/owner/tracks/${trackId}/caller`, body));
  }

  /** `PUT /api/owner/callers/:id`. */
  updateCaller(callerId: string, body: PutCallerRequest): Promise<Reply<CallerRecord>> {
    return this.send(this.request('PUT', `/api/owner/callers/${callerId}`, body));
  }

  /** `DELETE /api/owner/callers/:id`. */
  deleteCaller(callerId: string): Promise<Reply<null>> {
    return this.send(this.request('DELETE', `/api/owner/callers/${callerId}`));
  }

  // ---- plumbing ----

  private headers(extra: Record<string, string>, withCookie = true): Headers {
    const h = new Headers(extra);
    h.set('CF-Connecting-IP', this.ip);
    if (withCookie && this.cookieValue !== null) h.set('Cookie', this.cookieValue);
    return h;
  }

  private request(method: string, path: string, body?: unknown): Request {
    if (body === undefined) {
      return new Request(`${ORIGIN}${path}`, { method, headers: this.headers({}) });
    }
    // The Workers runtime does not set Content-Length for a string body, and the router
    // answers 413 without it, so the helper sets the exact UTF-8 byte length.
    const payload = JSON.stringify(body);
    return new Request(`${ORIGIN}${path}`, {
      method,
      headers: this.headers({
        'Content-Type': 'application/json',
        'Content-Length': String(utf8Length(payload)),
      }),
      body: payload,
    });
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

// Byte length of a string as UTF-8, which is what goes on the wire.
function utf8Length(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

// `/d/<token>` -> `<token>`.
function linkTokenOf(deckPath: string): string {
  const prefix = '/d/';
  return deckPath.startsWith(prefix) ? deckPath.slice(prefix.length) : deckPath;
}

// `__Host-session=abc; HttpOnly; ...` -> `__Host-session=abc`. Null when the header is missing
// or does not carry the session cookie. A cleared cookie (empty value) is also null.
function cookiePair(setCookie: string | null): string | null {
  if (setCookie === null) return null;
  const first = setCookie.split(';')[0]?.trim() ?? '';
  const prefix = `${SESSION_COOKIE}=`;
  if (!first.startsWith(prefix) || first.length === prefix.length) return null;
  return first;
}
