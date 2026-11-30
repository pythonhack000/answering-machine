// A stand-in for `fetch` that makes the real deck run at /demo with no owner behind it.
//
// It answers the owner routes the way the Worker does (same JSON bodies, same status codes,
// same error envelope), but from the recorded fixtures and from memory. Nothing is saved:
// a reload starts again from the fixtures. The only request that leaves this module is the
// pre-rendered voice file under /demo/voice/, fetched through `staticFetch`. The owner API
// is never called, so the demo can never see an owner's real calls.

import type { CallerRecord, Lang, Settings, TrackDetail, TrackSummary } from '../api/types';
import { voiceFamily, voiceHash } from '../../../shared/voice-hash';
import { demoCallers, demoLive, demoSettings, demoTracks } from './fixtures';

export interface DemoFetchDeps {
  readonly now: () => number;
  readonly staticFetch: typeof fetch;
}

const PREFIX = '/api/owner/';
const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// Same statuses as src/worker/http.ts for the codes used here. 'demo' is this module's own
// code: a route the demo deliberately does not serve.
const STATUS = { bad_request: 400, forbidden: 403, not_found: 404, demo: 403 } as const;
const MESSAGE = {
  bad_request: 'The request is not valid.',
  forbidden: 'Not allowed.',
  not_found: 'Not found.',
  demo: 'Not available in the demo.',
} as const;
type Code = keyof typeof STATUS;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function errorResponse(code: Code): Response {
  return jsonResponse({ error: { code, message: MESSAGE[code] } }, STATUS[code]);
}

function empty(status: number): Response {
  return new Response(null, { status });
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

function summaryOf(detail: TrackDetail): TrackSummary {
  const { lines: _lines, brief, ...rest } = detail;
  if (brief === null) return { ...rest, brief: null };
  const { transcript: _transcript, ...briefRest } = brief;
  return { ...rest, brief: briefRest };
}

function isKind(v: unknown): v is 'REAL' | 'SALES' | 'SCAM' {
  return v === 'REAL' || v === 'SALES' || v === 'SCAM';
}

function isRule(v: unknown): v is CallerRecord['rule'] {
  return v === 'answer' || v === 'ignore' || v === 'haunt' || v === 'not_now' || v === 'never';
}

function isLang(v: unknown): v is Lang {
  return v === 'en' || v === 'ru' || v === 'tg';
}

function nextUtcMidnight(nowMs: number): number {
  return (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS;
}

async function readJson(init: RequestInit | undefined, input: RequestInfo | URL): Promise<unknown> {
  try {
    if (typeof init?.body === 'string') return JSON.parse(init.body) as unknown;
    if (init?.body === undefined && input instanceof Request) return (await input.clone().json()) as unknown;
  } catch {
    // Falls through to "no body".
  }
  return undefined;
}

export function createDemoFetch(deps: DemoFetchDeps): typeof fetch {
  // Fresh copies per page load. Changes below never reach the fixtures.
  const fixture = demoTracks(deps.now());
  let order: string[] = fixture.list.tracks.map((t) => t.id);
  const details = new Map<string, TrackDetail>(fixture.details);
  let settings: Settings = { ...demoSettings };
  const callers = new Map<string, CallerRecord>(demoCallers.callers.map((c) => [c.id, c]));
  let nextCallerNo = 1;

  function snoozeEnd(snoozeFor: unknown): number | null | undefined {
    const now = deps.now();
    if (snoozeFor === '1h') return now + HOUR_MS;
    if (snoozeFor === 'tonight') return nextUtcMidnight(now);
    if (snoozeFor === 'until_cleared') return null;
    return undefined;
  }

  // Applies the fields of PUT /callers/:id (all optional). Returns null on a bad field.
  function applyCaller(base: CallerRecord, body: Record<string, unknown>): CallerRecord | null {
    let next = base;
    if (body['name'] !== undefined) {
      const name = body['name'];
      if (typeof name !== 'string' || name.trim() === '' || name.length > 60) return null;
      next = { ...next, name };
    }
    if (body['rule'] !== undefined) {
      if (!isRule(body['rule'])) return null;
      next = { ...next, rule: body['rule'], snoozeUntilMs: body['rule'] === 'not_now' ? next.snoozeUntilMs : null };
    }
    if (body['snoozeFor'] !== undefined) {
      const end = snoozeEnd(body['snoozeFor']);
      if (end === undefined) return null;
      next = { ...next, snoozeUntilMs: end };
    }
    if (body['personalGreeting'] !== undefined) {
      const g = body['personalGreeting'];
      if (typeof g !== 'string' || g.length > 200) return null;
      next = { ...next, personalGreeting: g === '' ? null : g };
    }
    if (body['hauntEnabled'] !== undefined) {
      if (typeof body['hauntEnabled'] !== 'boolean') return null;
      next = { ...next, hauntEnabled: body['hauntEnabled'] };
    }
    return next;
  }

  // Keeps the name shown on every track in step with the caller record.
  function syncCallerOnTracks(record: CallerRecord): void {
    for (const [id, d] of details) {
      if (d.caller?.id === record.id) details.set(id, { ...d, caller: { id: record.id, name: record.name } });
    }
  }

  function listTracks(params: URLSearchParams): Response {
    const kind = params.get('kind');
    const rawLimit = params.get('limit');
    let limit = DEFAULT_LIMIT;
    if (rawLimit !== null) {
      if (!/^\d+$/.test(rawLimit)) return errorResponse('bad_request');
      limit = Math.min(Math.max(Number(rawLimit), 1), MAX_LIMIT);
    }
    const out: TrackSummary[] = [];
    for (const id of order) {
      const d = details.get(id);
      if (d === undefined) continue;
      const k: string = d.brief?.kind ?? 'UNCLASSIFIED';
      if (kind !== null && k !== kind) continue;
      out.push(summaryOf(d));
      if (out.length >= limit) break;
    }
    return jsonResponse({ tracks: out, nextCursor: null });
  }

  function patchTrack(id: string, body: unknown): Response {
    const d = details.get(id);
    if (d === undefined) return errorResponse('not_found');
    if (!isRecord(body)) return errorResponse('bad_request');
    const { read, kind } = body;
    if (read === undefined && kind === undefined) return errorResponse('bad_request');
    if (read !== undefined && typeof read !== 'boolean') return errorResponse('bad_request');
    if (kind !== undefined && !isKind(kind)) return errorResponse('bad_request');

    let next: TrackDetail = d;
    if (typeof read === 'boolean') next = { ...next, read };
    if (isKind(kind) && next.brief !== null) next = { ...next, brief: { ...next.brief, kind } };
    details.set(id, next);
    return jsonResponse(summaryOf(next));
  }

  function putTrackCaller(id: string, body: unknown): Response {
    const d = details.get(id);
    if (d === undefined) return errorResponse('not_found');
    if (!isRecord(body) || typeof body['name'] !== 'string') return errorResponse('bad_request');

    const existing = d.caller === null ? undefined : callers.get(d.caller.id);
    const base: CallerRecord = existing ?? {
      id: `demo-caller-${nextCallerNo++}`,
      name: body['name'],
      rule: 'answer',
      snoozeUntilMs: null,
      personalGreeting: null,
      hauntEnabled: null,
      createdAt: deps.now(),
      lastSeenAt: d.createdAt,
      matchesDevice: false,
      matchesNumber: d.brief?.phone.status === 'confirmed',
    };
    const record = applyCaller(base, body);
    if (record === null) return errorResponse('bad_request');
    callers.set(record.id, record);
    details.set(id, { ...d, caller: { id: record.id, name: record.name } });
    syncCallerOnTracks(record);
    return jsonResponse(record);
  }

  function putCaller(id: string, body: unknown): Response {
    const base = callers.get(id);
    if (base === undefined) return errorResponse('not_found');
    if (!isRecord(body)) return errorResponse('bad_request');
    const record = applyCaller(base, body);
    if (record === null) return errorResponse('bad_request');
    callers.set(id, record);
    syncCallerOnTracks(record);
    return jsonResponse(record);
  }

  function deleteCaller(id: string): Response {
    if (!callers.delete(id)) return errorResponse('not_found');
    for (const [tid, d] of details) {
      if (d.caller?.id === id) details.set(tid, { ...d, caller: null });
    }
    return empty(204);
  }

  function putSettings(body: unknown): Response {
    if (!isRecord(body)) return errorResponse('bad_request');
    // retentionDays and hasGreetingClip are read-only, as in the real API.
    const { retentionDays: _r, hasGreetingClip: _g, ...fields } = body;
    if (fields['ownerLang'] !== undefined && !isLang(fields['ownerLang'])) return errorResponse('bad_request');
    settings = { ...settings, ...(fields as Partial<Settings>) };
    return jsonResponse(settings);
  }

  async function tts(body: unknown): Promise<Response> {
    if (!isRecord(body) || typeof body['text'] !== 'string' || !isLang(body['lang'])) {
      return errorResponse('bad_request');
    }
    try {
      const hash = await voiceHash(voiceFamily(body['lang']), body['text']);
      const res = await deps.staticFetch(`/demo/voice/${hash}.mp3`);
      if (res.status === 200) return res;
    } catch {
      // No file: the deck uses the browser voice, as when the real API answers 204.
    }
    return empty(204);
  }

  async function route(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, 'http://demo.invalid');
    if (!url.pathname.startsWith(PREFIX)) return errorResponse('demo');

    const parts = url.pathname.slice(PREFIX.length).split('/');
    const [head, second, third] = parts;
    const rest = parts.length;

    if (rest === 1 && head === 'login' && method === 'POST') return jsonResponse({ ok: true });
    if (rest === 1 && head === 'logout' && method === 'POST') return empty(204);
    if (rest === 1 && head === 'settings') {
      if (method === 'GET') return jsonResponse(settings);
      if (method === 'PUT') return putSettings(await readJson(init, input));
    }
    if (rest === 1 && head === 'live' && method === 'GET') {
      return jsonResponse({ serverNowMs: deps.now(), calls: demoLive.calls });
    }
    if (rest === 1 && head === 'callers' && method === 'GET') {
      return jsonResponse({ callers: [...callers.values()] });
    }
    if (rest === 1 && head === 'tts' && method === 'POST') return tts(await readJson(init, input));

    if (head === 'tracks') {
      if (rest === 1) {
        if (method === 'GET') return listTracks(url.searchParams);
        if (method === 'DELETE') {
          const body = await readJson(init, input);
          if (!isRecord(body) || body['confirm'] !== 'delete-all') return errorResponse('bad_request');
          const deleted = { tracks: details.size, callers: callers.size, clip: 0, sessions: 0 } as const;
          details.clear();
          callers.clear();
          order = [];
          return jsonResponse({ deleted });
        }
      } else if (rest === 2 && second !== undefined) {
        const id = safeDecode(second);
        if (id === null) return errorResponse('not_found');
        if (method === 'GET') {
          const d = details.get(id);
          return d === undefined ? errorResponse('not_found') : jsonResponse(d);
        }
        if (method === 'PATCH') return patchTrack(id, await readJson(init, input));
        if (method === 'DELETE') {
          if (!details.delete(id)) return errorResponse('not_found');
          order = order.filter((x) => x !== id);
          return empty(204);
        }
      } else if (rest === 3 && third === 'caller' && second !== undefined && method === 'PUT') {
        const id = safeDecode(second);
        if (id === null) return errorResponse('not_found');
        return putTrackCaller(id, await readJson(init, input));
      }
    }

    if (head === 'callers' && rest === 2 && second !== undefined) {
      const id = safeDecode(second);
      if (id === null) return errorResponse('not_found');
      if (method === 'PUT') return putCaller(id, await readJson(init, input));
      if (method === 'DELETE') return deleteCaller(id);
    }

    // check, haunt, greeting clip, PIN and link changes, and anything unknown.
    return errorResponse('demo');
  }

  return ((input: RequestInfo | URL, init?: RequestInit) => route(input, init)) as typeof fetch;
}
