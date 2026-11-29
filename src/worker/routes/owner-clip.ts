// `PUT` and `DELETE /api/owner/greeting-clip` (US-20.1, US-20.4, US-20.5, worker-api design 4.2,
// open point O-1). The owner records one short Tajik greeting in the deck. It is the owner's own
// voice and the only audio the Worker ever stores, never a recording of a caller. The router has
// already checked the session, the content type and the byte cap, and has read the body as bytes.
// The handlers read and write D1 only: no salts, no AI, no ASSETS. The clip is never counted as
// caller audio, so no Neurons are spent here.

import { deleteClip, putClip } from '../db/clip';
import type { Deps } from '../env';
import { apiError, audioContentType } from '../http';
import type { ParsedRequest } from '../router';
import { parseAudioMs } from '../validate';

// 256 KiB. The route table and the router tests share this one value.
export const MAX_CLIP_BYTES = 262_144;

// 20 s, as US-20.1. The call cap of 60 s does not apply to the clip.
const MAX_CLIP_MS = 20_000;

export async function handlePutClip(req: ParsedRequest, deps: Deps): Promise<Response> {
  // The stored mime is the header as sent, parameters kept, so the caller route plays it back with it.
  const rawType = req.request.headers.get('Content-Type');
  if (audioContentType(rawType) === null || rawType === null) return apiError('unsupported_media_type');

  const audioMs = parseAudioMs(req.request.headers, MAX_CLIP_MS);
  if (!audioMs.ok) return apiError(audioMs.error);

  const body = req.body;
  if (!(body instanceof Uint8Array) || body.byteLength === 0) return apiError('bad_request');
  if (body.byteLength > MAX_CLIP_BYTES) return apiError('payload_too_large');

  await putClip(deps.db, { mime: rawType.trim(), bytes: body }, deps.now());
  return new Response(null, { status: 204 });
}

export async function handleDeleteClip(_req: ParsedRequest, deps: Deps): Promise<Response> {
  await deleteClip(deps.db);
  return new Response(null, { status: 204 });
}
