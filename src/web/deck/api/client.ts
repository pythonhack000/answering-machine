// The deck's Api_Client (Requirements 1.3, 1.9, 15.1, 15.2, 15.4, 15.5, 16.2).
//
// One function per owner route. This is the only module in the deck that calls
// `fetch`. Rules:
// - Same-origin relative paths under `/api/owner/` only. Ids are percent-encoded, with
//   dots encoded too, so an id can never become a `..` segment or leave the prefix.
// - A request that takes more than 15 s is aborted and reported as `network`.
// - Every 2xx body goes through `validate.ts`. A body that fails is `invalid_response`.
// - A function never throws. It returns `Result<T, ApiError>`.
// - The error carries a code and `retryAfterSec` only. The server's `message` text is
//   dropped, so it can never reach the screen (15.5).

import type { Result } from '../../../core';
import type {
  CallerRecord,
  DeleteAllResponse,
  ErrorCode as WireErrorCode,
  HauntResponse,
  ListCallersResponse,
  ListTracksResponse,
  LiveResponse,
  PatchTrackRequest,
  PutCallerRequest,
  PutSettingsRequest,
  PutTrackCallerRequest,
  Settings,
  TrackDetail,
  TrackSummary,
} from '../../../shared/api';
import type { TracksQuery } from '../view/track-filter';
import {
  validateCallerRecord,
  validateDeleteAll,
  validateHaunt,
  validateListCallers,
  validateListTracks,
  validateLive,
  validateOk,
  validateSettings,
  validateTrackDetail,
  validateTrackSummary,
} from './validate';

export interface ApiError {
  readonly code: WireErrorCode | 'network' | 'invalid_response';
  readonly retryAfterSec: number | null;
}

type Reply<T> = Promise<Result<T, ApiError>>;
type Ok = { readonly ok: true };

export interface ApiClient {
  getSettings(): Reply<Settings>;
  login(link: string, pin: string): Reply<Ok>;
  logout(): Reply<Ok>;
  listTracks(query: TracksQuery): Reply<ListTracksResponse>;
  getTrack(id: string): Reply<TrackDetail>;
  patchTrack(id: string, body: PatchTrackRequest): Reply<TrackSummary>;
  deleteTrack(id: string): Reply<Ok>;
  deleteAllTracks(): Reply<DeleteAllResponse>;
  putCaller(trackId: string, body: PutTrackCallerRequest): Reply<CallerRecord>;
  listCallers(): Reply<ListCallersResponse>;
  putCallerRecord(id: string, body: PutCallerRequest): Reply<CallerRecord>;
  deleteCaller(id: string): Reply<Ok>;
  putSettings(body: Partial<PutSettingsRequest>): Reply<Settings>;
  haunt(trackId: string, action: 'start' | 'stop', remember?: boolean): Reply<HauntResponse>;
  getLive(): Reply<LiveResponse>;
  checkMessage(text: string): Reply<TrackDetail>;
}

export interface ApiClientDeps {
  readonly fetch: typeof fetch;
}

// The one place the deck reaches the browser network API. The grep rule allows the word
// `fetch` only under api/ and demo/, so main.ts calls this instead of naming it. It is bound
// to `window` because the browser throws "Illegal invocation" when it is called detached.
export function browserTransport(): typeof fetch {
  return window.fetch.bind(window);
}

const TIMEOUT_MS = 15_000;
const BASE = '/api/owner';

const KNOWN_CODES: readonly WireErrorCode[] = [
  'bad_request',
  'unsupported_media_type',
  'payload_too_large',
  'audio_too_long',
  'rate_limited',
  'unauthorized',
  'forbidden',
  'not_found',
  'busy',
  'stale',
  'setup_closed',
  'not_live',
  'ai_unavailable',
  'internal',
];

type Validator<T> = (raw: unknown) => Result<T, 'invalid_response'>;

interface Spec<T> {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly body?: unknown;
  readonly validate: Validator<T>;
  // For routes that return nothing: a 204 is a success with this value.
  readonly emptyOk?: T;
}

function fail(code: ApiError['code'], retryAfterSec: number | null = null): Result<never, ApiError> {
  return { ok: false, error: { code, retryAfterSec } };
}

// Encodes dots as well, because `encodeURIComponent('..')` is `..` and a URL parser
// would resolve it out of the prefix.
function seg(id: string): string {
  return encodeURIComponent(id).replace(/\./g, '%2E');
}

function retryAfterOf(res: Response): number | null {
  const raw = res.headers.get('retry-after');
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function isKnownCode(v: unknown): v is WireErrorCode {
  return typeof v === 'string' && (KNOWN_CODES as readonly string[]).includes(v);
}

function errorCodeOf(text: string): WireErrorCode {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const err = (parsed as Record<string, unknown>)['error'];
      if (typeof err === 'object' && err !== null && !Array.isArray(err)) {
        const code = (err as Record<string, unknown>)['code'];
        if (isKnownCode(code)) return code;
      }
    }
  } catch {
    // Not JSON: fall through to `internal`.
  }
  return 'internal';
}

export function createApiClient(deps: ApiClientDeps): ApiClient {
  async function send<T>(spec: Spec<T>): Reply<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const init: RequestInit = {
        method: spec.method,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: controller.signal,
        ...(spec.body !== undefined
          ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec.body) }
          : {}),
      };
      const res = await deps.fetch(spec.path, init);
      const text = await res.text();

      if (!res.ok) return fail(errorCodeOf(text), retryAfterOf(res));
      if (res.status === 204 && spec.emptyOk !== undefined) {
        return { ok: true, value: spec.emptyOk };
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return fail('invalid_response');
      }
      const checked = spec.validate(json);
      return checked.ok ? { ok: true, value: checked.value } : fail('invalid_response');
    } catch {
      // Network failure, abort on timeout, or a fetch that threw: all one line for the owner.
      return fail('network');
    } finally {
      clearTimeout(timer);
    }
  }

  const OK: Ok = { ok: true };

  // An empty id has no route. Refuse it without a request.
  function withId<T>(id: string, make: (safe: string) => Spec<T>): Reply<T> {
    if (id.length === 0) return Promise.resolve(fail('not_found'));
    return send(make(seg(id)));
  }

  return {
    getSettings: () => send({ method: 'GET', path: `${BASE}/settings`, validate: validateSettings }),

    login: (link, pin) =>
      send({ method: 'POST', path: `${BASE}/login`, body: { link, pin }, validate: validateOk, emptyOk: OK }),

    logout: () => send({ method: 'POST', path: `${BASE}/logout`, validate: validateOk, emptyOk: OK }),

    listTracks: (query) => {
      const params = new URLSearchParams();
      if (query.kind !== null) params.set('kind', query.kind);
      params.set('limit', String(query.limit));
      if (query.cursor !== null) params.set('cursor', query.cursor);
      return send({
        method: 'GET',
        path: `${BASE}/tracks?${params.toString()}`,
        validate: validateListTracks,
      });
    },

    getTrack: (id) =>
      withId(id, (s) => ({ method: 'GET', path: `${BASE}/tracks/${s}`, validate: validateTrackDetail })),

    patchTrack: (id, body) =>
      withId(id, (s) => ({
        method: 'PATCH',
        path: `${BASE}/tracks/${s}`,
        body,
        validate: validateTrackSummary,
      })),

    deleteTrack: (id) =>
      withId(id, (s) => ({
        method: 'DELETE',
        path: `${BASE}/tracks/${s}`,
        validate: validateOk,
        emptyOk: OK,
      })),

    deleteAllTracks: () =>
      send({
        method: 'DELETE',
        path: `${BASE}/tracks`,
        body: { confirm: 'delete-all' },
        validate: validateDeleteAll,
      }),

    putCaller: (trackId, body) =>
      withId(trackId, (s) => ({
        method: 'PUT',
        path: `${BASE}/tracks/${s}/caller`,
        body,
        validate: validateCallerRecord,
      })),

    listCallers: () => send({ method: 'GET', path: `${BASE}/callers`, validate: validateListCallers }),

    putCallerRecord: (id, body) =>
      withId(id, (s) => ({
        method: 'PUT',
        path: `${BASE}/callers/${s}`,
        body,
        validate: validateCallerRecord,
      })),

    deleteCaller: (id) =>
      withId(id, (s) => ({
        method: 'DELETE',
        path: `${BASE}/callers/${s}`,
        validate: validateOk,
        emptyOk: OK,
      })),

    putSettings: (body) =>
      send({ method: 'PUT', path: `${BASE}/settings`, body, validate: validateSettings }),

    haunt: (trackId, action, remember) =>
      withId(trackId, (s) => ({
        method: 'POST',
        path: `${BASE}/tracks/${s}/haunt`,
        body: remember === undefined ? { action } : { action, remember },
        validate: validateHaunt,
      })),

    getLive: () => send({ method: 'GET', path: `${BASE}/live`, validate: validateLive }),

    checkMessage: (text) =>
      send({ method: 'POST', path: `${BASE}/check`, body: { text }, validate: validateTrackDetail }),
  };
}
