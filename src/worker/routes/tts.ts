// `POST /api/call/tts` and `POST /api/owner/tts`: the neural voice for English machine lines.
// The router has already applied the rate limit, the content type gate and the byte cap, and has
// parsed the JSON body into `req.body`. Auth differs by route: the call route checks the call
// token here (`auth: 'call-token'`), the owner route is behind the session check in the router.
//
// Answers:
// - 400 `bad_request`: the body is not `{ text, lang }` (validateTtsBody).
// - 204, no body: `lang` is ru or tg. There is no neural voice for them, so the client uses the
//   browser voice. This is a normal answer, not an error.
// - 503 `ai_unavailable`: synthesize returned null (budget spent, model error, bad output) or
//   the AI binding is missing. The client falls back to the browser voice, so the call stays
//   audible.
// - 200 `audio/mpeg`: the line.
//
// Neurons: a cache hit costs 0. A miss costs about 190 for a 60 character line (see tts.ts).
// The call route checks only that the token belongs to a live call. It takes no lock and does
// not touch `version`, so it cannot race the turn and event routes.

import { sha256 } from '../crypto';
import type { Deps } from '../env';
import { apiError } from '../http';
import type { ParsedRequest } from '../router';
import { validateTtsBody, synthesize, type TtsBinding } from '../tts';

// The raw `env.AI` binding is not part of `Deps` (only the adapter is). `makeDeps` must set
// `ttsAi: env.AI`. Without it every English line answers 503 and the browser voice is used.
export type TtsRouteDeps = Deps & { readonly ttsAi?: TtsBinding };

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

function tokenFrom(body: unknown, header: string | null): string | null {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const fromBody: unknown = (body as Record<string, unknown>)['token'];
    if (typeof fromBody === 'string' && TOKEN_RE.test(fromBody)) return fromBody;
  }
  return header !== null && TOKEN_RE.test(header) ? header : null;
}

// Unknown and finished tokens give the same answer, as in lockAndLoad.
async function isLiveCall(db: D1Database, token: string): Promise<boolean> {
  const hash = await sha256(token);
  const row = await db
    .prepare("SELECT 1 AS ok FROM calls WHERE token_hash = ? AND status = 'live'")
    .bind(hash.slice().buffer)
    .first<{ ok: number }>();
  return row !== null;
}

// Shared by both handlers once the caller is authorised.
async function speak(req: ParsedRequest, deps: TtsRouteDeps): Promise<Response> {
  const body = validateTtsBody(req.body);
  if (body === null) return apiError('bad_request');
  if (body.lang !== 'en') return new Response(null, { status: 204 });

  if (deps.ttsAi === undefined) {
    deps.log('tts_no_binding');
    return apiError('ai_unavailable');
  }

  const audio = await synthesize(
    {
      db: deps.db,
      ai: deps.ttsAi,
      now: deps.now,
      log: deps.log,
      waitUntil: deps.waitUntil,
      cacheOrigin: req.url.origin,
    },
    body.text,
  );
  return audio ?? apiError('ai_unavailable');
}

export async function handleCallTts(req: ParsedRequest, deps: TtsRouteDeps): Promise<Response> {
  const token = tokenFrom(req.body, req.request.headers.get('X-Call-Token'));
  if (token === null) return apiError('bad_request');
  if (!(await isLiveCall(deps.db, token))) return apiError('unauthorized');
  return speak(req, deps);
}

export async function handleOwnerTts(req: ParsedRequest, deps: TtsRouteDeps): Promise<Response> {
  return speak(req, deps);
}
