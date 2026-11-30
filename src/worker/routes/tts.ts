// `POST /api/call/tts` and `POST /api/owner/tts`: the neural voice for machine lines (Aura for en, ElevenLabs for ru and tg).
// The router has already applied the rate limit, the content type gate and the byte cap, and has
// parsed the JSON body into `req.body`. Auth differs by route: the call route checks the call
// token here (`auth: 'call-token'`), the owner route is behind the session check in the router.
//
// Answers:
// - 400 `bad_request`: the body is not `{ text, lang }` (validateTtsBody).
// - 204, no body: `lang` is ru or tg and synthesize returned null (no ElevenLabs key, a digit in
//   the line, ElevenLabs failed). The client uses the browser voice. This is a normal answer,
//   not an error.
// - 503 `ai_unavailable`: `lang` is en and synthesize returned null (budget spent, model error,
//   bad output) or the AI binding is missing. The client falls back to the browser voice, so the
//   call stays audible.
// - 200 `audio/mpeg`: the line.
//
// Neurons: a cache hit costs 0. A miss costs about 190 for a 60 character line (see tts.ts).
// The call route checks only that the token belongs to a live call. It takes no lock and does
// not touch `version`, so it cannot race the turn and event routes.

import { renderSay } from '../../shared/i18n';
import { resolvePage, type PageId } from '../../shared/pages';
import { sha256 } from '../crypto';
import { parseDialogue, type StoredLine } from '../db/rows';
import type { Deps } from '../env';
import { apiError } from '../http';
import type { ParsedRequest } from '../router';
import { validateTtsBody, synthesize, type TtsBinding, type TtsLang } from '../tts';

// The raw `env.AI` binding is not part of `Deps` (only the adapter is). `makeDeps` must set
// `ttsAi: env.AI`. Without it every English line answers 503 and the browser voice is used.
export type TtsRouteDeps = Deps & { readonly ttsAi?: TtsBinding };

// Stand-in for the binding on the ru and tg path, which never calls it. If it were called by
// mistake, synthesize catches the rejection and returns null.
const NO_AI: TtsBinding = {
  run: () => Promise.reject(new Error('no_ai_binding')),
};

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;

function tokenFrom(body: unknown, header: string | null): string | null {
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const fromBody: unknown = (body as Record<string, unknown>)['token'];
    if (typeof fromBody === 'string' && TOKEN_RE.test(fromBody)) return fromBody;
  }
  return header !== null && TOKEN_RE.test(header) ? header : null;
}

// The stored machine side of a live call. Unknown and finished tokens give null, the same
// answer as in lockAndLoad. Read only: no lock, no `version` change.
async function liveCallLines(
  db: D1Database,
  token: string,
): Promise<{ readonly lines: readonly StoredLine[]; readonly page: PageId } | null> {
  const hash = await sha256(token);
  const row = await db
    .prepare(
      "SELECT dialogue_json, page FROM calls WHERE token_hash = ? AND status = 'live'",
    )
    .bind(hash.slice().buffer)
    .first<{ dialogue_json: string; page: string }>();
  if (row === null) return null;
  // A damaged column gives the readable lines (salvageLines), as for the deck.
  const parsed = parseDialogue(row.dialogue_json);
  const lines = parsed.ok ? parsed.value : [];
  return { lines, page: resolvePage(row.page) };
}

// The text may only be one of the machine's own lines of this call, rendered exactly as the
// call page renders it. Otherwise a caller could voice any text through the paid TTS quota.
function isOwnLine(
  text: string,
  lang: TtsLang,
  call: { readonly lines: readonly StoredLine[]; readonly page: PageId },
): boolean {
  const wanted = text.trim();
  if (wanted === '') return false;
  return call.lines.some(
    (line) => line.r === 'm' && renderSay(line.say, lang, call.page).trim() === wanted,
  );
}

// Shared by both handlers once the caller is authorised. `call` is set on the call route only.
async function speak(
  req: ParsedRequest,
  deps: TtsRouteDeps,
  call: { readonly lines: readonly StoredLine[]; readonly page: PageId } | null,
): Promise<Response> {
  const body = validateTtsBody(req.body);
  if (body === null) return apiError('bad_request');
  if (call !== null && !isOwnLine(body.text, body.lang, call)) {
    deps.log('tts_foreign_text');
    return apiError('forbidden');
  }
  const isEnglish = body.lang === 'en';

  if (isEnglish && deps.ttsAi === undefined) {
    deps.log('tts_no_binding');
    return apiError('ai_unavailable');
  }

  const audio = await synthesize(
    {
      db: deps.db,
      // ru and tg go to ElevenLabs and never touch Workers AI, so a missing binding is fine there.
      ai: deps.ttsAi ?? NO_AI,
      now: deps.now,
      log: deps.log,
      waitUntil: deps.waitUntil,
      cacheOrigin: req.url.origin,
      // Spread, because exactOptionalPropertyTypes forbids passing `undefined`.
      ...(deps.elevenKey !== undefined ? { elevenKey: deps.elevenKey } : {}),
      ...(deps.elevenFetch !== undefined ? { elevenFetch: deps.elevenFetch } : {}),
    },
    body.text,
    body.lang,
  );
  if (audio !== null) return audio;
  // No ElevenLabs line for ru or tg: the browser voice speaks. English keeps the 503.
  return isEnglish ? apiError('ai_unavailable') : new Response(null, { status: 204 });
}

export async function handleCallTts(req: ParsedRequest, deps: TtsRouteDeps): Promise<Response> {
  const token = tokenFrom(req.body, req.request.headers.get('X-Call-Token'));
  if (token === null) return apiError('bad_request');
  const call = await liveCallLines(deps.db, token);
  if (call === null) return apiError('unauthorized');
  return speak(req, deps, call);
}

export async function handleOwnerTts(req: ParsedRequest, deps: TtsRouteDeps): Promise<Response> {
  return speak(req, deps, null);
}
