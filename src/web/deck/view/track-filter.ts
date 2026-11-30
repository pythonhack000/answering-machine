// Tape filters (Requirements 2.4, 2.5, 2.6, 2.13).
//
// Pure: builds the query the Owner_API accepts and filters a loaded list by kind.
// Live and classifying tracks have no brief and so no kind (2.8, 2.9): they show
// under "all" only.

import type { TrackSummary } from '../api/types';

export type FilterKey = 'all' | 'real' | 'sales' | 'scam' | 'unsorted';

export type TrackKind = 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED';

export interface TracksQuery {
  readonly kind: TrackKind | null;
  readonly limit: number;
  readonly cursor: string | null;
}

const KIND_OF: Readonly<Record<FilterKey, TrackKind | null>> = {
  all: null,
  real: 'REAL',
  sales: 'SALES',
  scam: 'SCAM',
  unsorted: 'UNCLASSIFIED',
};

// Same page size as the Worker's own default.
const DEFAULT_LIMIT = 30;
const MIN_LIMIT = 1;
const MAX_LIMIT = 100;

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(MIN_LIMIT, Math.trunc(limit)));
}

export function buildTracksQuery(
  filter: FilterKey,
  cursor: string | null,
  limit: number = DEFAULT_LIMIT,
): TracksQuery {
  return { kind: KIND_OF[filter], limit: clampLimit(limit), cursor };
}

export function filterByKind(
  tracks: readonly TrackSummary[],
  filter: FilterKey,
): readonly TrackSummary[] {
  const kind = KIND_OF[filter];
  if (kind === null) return tracks;
  return tracks.filter((t) => t.brief !== null && t.brief.kind === kind);
}
