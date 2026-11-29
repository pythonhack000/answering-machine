// `POST /api/owner/check`: Check a message, text or voice (US-19, worker-api design 4.2 and 8.4).
// A thin handler over `check/check-message.ts`. The router has already done the session check,
// the `check_message` rate limit (before any AI call) and the content-type and size gates.
// One handler serves both route entries (JSON and audio) and tells them apart by the parsed
// body: a `Uint8Array` is a voice check, anything else is validated as `{ text }`.

import type { Lang } from '../../core';
import type { TrackDetail } from '../../shared/api';
import { checkMessage } from '../check/check-message';
import type { CheckInput } from '../check/check-message';
import { getTrack } from '../db/calls-query';
import { loadSettings } from '../db/settings';
import { toDetail } from '../db/tracks';
import type { Deps } from '../env';
import { apiError, json } from '../http';
import type { BucketName } from '../rate-limit';
import type { ParsedRequest } from '../router';
import { parseAudioMs, validateCheckRequest } from '../validate';

// US-06.3: 10 an hour per IP. `routes/index.ts` imports this value, so the route table and
// the test share one source.
export const CHECK_BUCKET: BucketName = 'check_message';

// US-14.2: the same 60 s cap as a call.
const CHECK_AUDIO_MAX_MS = 60_000;

// Turns the parsed body into a service input, or the error response to send.
function inputOf(req: ParsedRequest): { readonly input: CheckInput } | { readonly error: Response } {
  const body = req.body;
  if (body instanceof Uint8Array) {
    const ms = parseAudioMs(req.request.headers, CHECK_AUDIO_MAX_MS);
    if (!ms.ok) return { error: apiError(ms.error) };
    if (body.byteLength === 0) return { error: apiError('bad_request') };
    // A fresh ArrayBuffer holding only this view's bytes. The service drops it after Whisper.
    const audio = new Uint8Array(body).buffer;
    return { input: { kind: 'voice', audio, audioMs: ms.value } };
  }
  const text = validateCheckRequest(body);
  if (!text.ok) return { error: apiError(text.error) };
  return { input: { kind: 'text', text: text.value.text } };
}

export async function handleCheck(req: ParsedRequest, deps: Deps): Promise<Response> {
  const parsed = inputOf(req);
  if ('error' in parsed) return parsed.error;

  const checked = await checkMessage(deps, parsed.input);
  if (!checked.ok) {
    if (checked.error.code === 'audio_too_long') return apiError('audio_too_long');
    const res = apiError('ai_unavailable');
    res.headers.set('Retry-After', String(checked.error.retryAfterSec));
    return res;
  }

  const nowMs = deps.now();
  const row = await getTrack(deps.db, checked.value.id);
  // The service just inserted it. A missing row is a platform fault, not a client error.
  if (row === null) return apiError('internal');
  const settings = await loadSettings(deps.db);
  const ownerLang: Lang = settings?.ownerLang ?? 'en';
  const detail: TrackDetail = toDetail(row, nowMs, ownerLang);
  return json(detail);
}
