// `GET /api/call/greeting-clip` (US-20.3, worker-api design 4.1, open point O-1).
// Serves the owner's own Tajik greeting clip to the call page. It is the only audio the
// Worker ever returns, and never a recording of a caller. No session is needed because a
// stranger's browser plays it. The handler reads D1 only: no salts, no AI, no ASSETS, no
// cookie. The router applies the rate limit, using the bucket named below.

import { apiError } from '../http';
import type { Deps } from '../env';
import { getClip } from '../db/clip';
import type { BucketName } from '../rate-limit';
import type { ParsedRequest } from '../router';

// US-20.3: limited as `call_start`. `routes/index.ts` imports this value, so the route
// table and the test share one source.
export const GREETING_CLIP_BUCKET: BucketName = 'call_start';

export async function handleGreetingClip(_req: ParsedRequest, deps: Deps): Promise<Response> {
  const clip = await getClip(deps.db);
  if (clip === null) {
    const res = apiError('not_found');
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }
  // Copy into a fresh ArrayBuffer-backed array: `BodyInit` rejects `ArrayBufferLike` views.
  return new Response(new Uint8Array(clip.bytes), {
    status: 200,
    headers: {
      // The stored mime type is kept as written, parameters included.
      'Content-Type': clip.mime,
      'Cache-Control': 'no-store',
    },
  });
}
