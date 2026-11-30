// Danger state (Requirements 6.1, 6.13).
//
// Pure: maps the selected track to the value the shell sets as `data-state` on the body.
// `scam` only for a SCAM brief. A live or classifying track has no brief yet, and
// UNCLASSIFIED or no selection stays calm, so none of them is ever shown as a scam.

import type { Brief } from '../../../core';
import type { TrackStatus } from '../../../shared/api';

export type DangerState = 'real' | 'sales' | 'scam';

// `trackStatus` is accepted so the caller passes the whole selection, but only the kind
// decides: the status never turns a track into a scam or hides one.
export function dangerStateOf(
  kind: Brief['kind'] | null,
  _trackStatus: TrackStatus | null,
): DangerState {
  if (kind === 'SCAM') return 'scam';
  if (kind === 'SALES') return 'sales';
  return 'real';
}
