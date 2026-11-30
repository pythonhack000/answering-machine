// Maps an API error code to the i18n key of the line the owner sees (Requirements 15.5, 15.8).
// The server `message` text is never shown, only a line from the translated table.

import type { ErrorCode } from '../../../shared/api';
import type { I18nKey } from '../../../shared/i18n/index';

type DeckErrorCode = ErrorCode | 'network' | 'invalid_response';

// A Record keyed by the full code union fails to compile when the server adds a code
// and this table is not updated, so the mapping stays total.
const KEYS: Readonly<Record<DeckErrorCode, I18nKey>> = {
  bad_request: 'deck_error_invalid_input',
  unsupported_media_type: 'deck_error_invalid_input',
  payload_too_large: 'deck_error_invalid_input',
  audio_too_long: 'deck_error_invalid_input',
  rate_limited: 'deck_error_rate_limited',
  unauthorized: 'deck_error_unauthorized',
  forbidden: 'deck_error_forbidden',
  not_found: 'deck_error_not_found',
  busy: 'deck_error_busy',
  stale: 'deck_error_stale',
  setup_closed: 'deck_error_setup_closed',
  not_live: 'deck_error_not_live',
  ai_unavailable: 'deck_error_ai_unavailable',
  internal: 'deck_error_internal',
  network: 'deck_error_network',
  // No dedicated key exists for an unreadable reply. The "not accepted, check and try
  // again" line is the closest fit and differs from `internal` and `network`.
  invalid_response: 'deck_error_invalid_input',
};

export function errorKeyFor(code: DeckErrorCode): I18nKey {
  return KEYS[code];
}
