// The real route table (worker-api design 2 and 4, requirements "Route overview").
// One entry per route: method, pattern, auth, body type, byte cap, rate-limit bucket and
// handler. `createRouter` (router.ts) runs the pipeline over it, and `src/worker/index.ts`
// passes it in. This file holds no logic.
//
// Choices that are not obvious from the overview:
// - `POST /api/owner/login` has `bucket: null`. The handler counts failures only, on
//   `owner_login` and `pin_global` (US-06.3, US-21.7, D9). A bucket here would count every
//   attempt, successful ones too.
// - `PUT /api/owner/pin` and `PUT /api/owner/link` use `owner_api`. Their handlers also count
//   wrong-PIN failures on the login buckets.
// - `POST /api/call/turn` and `/event` take the call token in a header or the body, and the
//   handler checks it (`auth: 'call-token'`). `POST /api/owner/setup` checks `X-Setup-Token`
//   in the handler (`auth: 'setup'`).
// - Check a message is two entries on two paths. The router picks the first entry that matches
//   a method and path, so one path cannot take both a JSON and an audio body. The deck sends
//   text to `/api/owner/check` (owner-deck requirements). Voice goes to
//   `/api/owner/check-voice`. Both use `handleCheck` and the `check_message` bucket.
// - `GET /d/:token` has no bucket and no auth. The token is checked at login, not here (US-01.3).

import { MAX_CLIP_BYTES, handleDeleteClip, handlePutClip } from './owner-clip';
import { handleCallEvent } from './call-event';
import { handleCallStart } from './call-start';
import { MAX_UPLOAD_BYTES, handleCallTurn } from './call-turn';
import { handleDeckPage } from './deck-page';
import {
  handleDeleteCaller,
  handleListCallers,
  handlePutCaller,
  handlePutTrackCaller,
} from './owner-callers';
import { CHECK_BUCKET, handleCheck } from './owner-check';
import { GREETING_CLIP_BUCKET, handleGreetingClip } from './greeting-clip';
import { handleTrackHaunt } from './owner-haunt';
import { handleLive } from './owner-live';
import {
  handleChangeLink,
  handleChangePin,
  handleLogin,
  handleLogout,
  handleSetup,
} from './owner-auth';
import { handleGetSettings, handlePutSettings } from './owner-settings';
import {
  handleDeleteAllTracks,
  handleDeleteTrack,
  handleGetTrack,
  handleListTracks,
  handlePatchTrack,
} from './owner-tracks';
import { handleCallTts, handleOwnerTts } from './tts';
import type { Route } from '../router';

// Byte caps for JSON bodies (design 2). The router checks them against Content-Length and
// enforces them again while reading.
const JSON_BYTES = 4_096;
// 4 000 Cyrillic characters are about 8 KiB, so 16 KiB leaves room for JSON escaping.
const CHECK_JSON_BYTES = 16_384;

const OWNER = '/api/owner';
const CALL = '/api/call';

export const ROUTES: readonly Route[] = [
  // Caller API
  { method: 'POST', pattern: `${CALL}/start`, auth: 'none', body: 'json', maxBytes: JSON_BYTES, bucket: 'call_start', handler: handleCallStart },
  { method: 'POST', pattern: `${CALL}/turn`, auth: 'call-token', body: 'audio', maxBytes: MAX_UPLOAD_BYTES, bucket: 'call_turn', handler: handleCallTurn },
  { method: 'POST', pattern: `${CALL}/event`, auth: 'call-token', body: 'json', maxBytes: JSON_BYTES, bucket: 'call_event', handler: handleCallEvent },
  { method: 'GET', pattern: `${CALL}/greeting-clip`, auth: 'none', body: 'none', maxBytes: 0, bucket: GREETING_CLIP_BUCKET, handler: handleGreetingClip },
  { method: 'POST', pattern: `${CALL}/tts`, auth: 'call-token', body: 'json', maxBytes: JSON_BYTES, bucket: 'call_tts', handler: handleCallTts },

  // Owner: setup, session and credentials
  { method: 'POST', pattern: `${OWNER}/setup`, auth: 'setup', body: 'json', maxBytes: JSON_BYTES, bucket: 'setup', handler: handleSetup },
  { method: 'POST', pattern: `${OWNER}/login`, auth: 'none', body: 'json', maxBytes: JSON_BYTES, bucket: null, handler: handleLogin },
  { method: 'POST', pattern: `${OWNER}/logout`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleLogout },
  { method: 'PUT', pattern: `${OWNER}/pin`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handleChangePin },
  { method: 'PUT', pattern: `${OWNER}/link`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handleChangeLink },

  // Owner: tracks
  { method: 'GET', pattern: `${OWNER}/tracks`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleListTracks },
  { method: 'DELETE', pattern: `${OWNER}/tracks`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handleDeleteAllTracks },
  { method: 'GET', pattern: `${OWNER}/tracks/:id`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleGetTrack },
  { method: 'PATCH', pattern: `${OWNER}/tracks/:id`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handlePatchTrack },
  { method: 'DELETE', pattern: `${OWNER}/tracks/:id`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleDeleteTrack },
  { method: 'PUT', pattern: `${OWNER}/tracks/:id/caller`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handlePutTrackCaller },
  { method: 'POST', pattern: `${OWNER}/tracks/:id/haunt`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handleTrackHaunt },

  // Owner: callers
  { method: 'GET', pattern: `${OWNER}/callers`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleListCallers },
  { method: 'PUT', pattern: `${OWNER}/callers/:id`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handlePutCaller },
  { method: 'DELETE', pattern: `${OWNER}/callers/:id`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleDeleteCaller },

  // Owner: settings, live view, check a message, greeting clip
  { method: 'GET', pattern: `${OWNER}/settings`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleGetSettings },
  { method: 'PUT', pattern: `${OWNER}/settings`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handlePutSettings },
  { method: 'GET', pattern: `${OWNER}/live`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleLive },
  { method: 'POST', pattern: `${OWNER}/check`, auth: 'session', body: 'json', maxBytes: CHECK_JSON_BYTES, bucket: CHECK_BUCKET, handler: handleCheck },
  { method: 'POST', pattern: `${OWNER}/check-voice`, auth: 'session', body: 'audio', maxBytes: MAX_UPLOAD_BYTES, bucket: CHECK_BUCKET, handler: handleCheck },
  { method: 'POST', pattern: `${OWNER}/tts`, auth: 'session', body: 'json', maxBytes: JSON_BYTES, bucket: 'owner_api', handler: handleOwnerTts },
  { method: 'PUT', pattern: `${OWNER}/greeting-clip`, auth: 'session', body: 'audio', maxBytes: MAX_CLIP_BYTES, bucket: 'owner_api', handler: handlePutClip },
  { method: 'DELETE', pattern: `${OWNER}/greeting-clip`, auth: 'session', body: 'none', maxBytes: 0, bucket: 'owner_api', handler: handleDeleteClip },

  // Deck page. The token in the path is checked at login, not here.
  { method: 'GET', pattern: '/d/:token', auth: 'none', body: 'none', maxBytes: 0, bucket: null, handler: handleDeckPage },

  // Public demo deck for judges. Same page as /d/:token. The deck app decides it is the demo
  // from the path and runs on recorded sample calls, so no owner API call is made.
  { method: 'GET', pattern: '/demo', auth: 'none', body: 'none', maxBytes: 0, bucket: null, handler: handleDeckPage },
];
