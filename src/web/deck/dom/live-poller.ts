// Requirements 9.1, 9.2, 9.3, 9.4, 9.5, 9.13: the live poller.
//
// It owns only timing: when to ask the server for live Tracks. It keeps no Track data. The shell
// answers `hasLive()` and merges what `onLive` receives (9.5), so the poller decides nothing
// about Tracks except which live ids it has already beeped for (13.5).

import type { Result } from '../../../core';
import type { TrackSummary } from '../../../shared/api';
import type { ApiError } from '../api/client';

const BASE_INTERVAL_MS = 4_000;
const MAX_INTERVAL_MS = 30_000;

export interface LiveBody {
  readonly serverNowMs: number;
  readonly calls: readonly TrackSummary[];
}

export interface LivePollerDeps {
  readonly doc: Document;
  readonly hasLive: () => boolean;
  readonly fetchLive: () => Promise<Result<LiveBody, ApiError>>;
  readonly onLive: (calls: readonly TrackSummary[]) => void;
  readonly onError: (error: ApiError) => void;
  readonly beep: () => void;
}

export interface LivePoller {
  readonly sync: () => void;
  readonly stop: () => void;
}

export function createLivePoller(deps: LivePollerDeps): LivePoller {
  const { doc, hasLive, fetchLive, onLive, onError, beep } = deps;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let paused = false;
  let inFlight = false;
  let stopped = false;
  let intervalMs = BASE_INTERVAL_MS;
  const beeped = new Set<string>();

  const isHidden = (): boolean => doc.visibilityState === 'hidden';

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const schedule = (): void => {
    clearTimer();
    if (stopped || !running) return;
    if (isHidden()) {
      paused = true;
      return;
    }
    timer = setTimeout(() => {
      timer = null;
      void request();
    }, intervalMs);
  };

  const handleLive = (calls: readonly TrackSummary[]): void => {
    onLive(calls);
    // A new live Track gets one beep for its whole life, even if it leaves the response and returns.
    for (const call of calls) {
      if (call.status === 'live' && !beeped.has(call.id)) {
        beeped.add(call.id);
        beep();
      }
    }
  };

  async function request(): Promise<void> {
    if (stopped || !running || inFlight) return;
    if (!hasLive()) {
      running = false;
      return;
    }
    if (isHidden()) {
      paused = true;
      return;
    }
    inFlight = true;
    let result: Result<LiveBody, ApiError>;
    try {
      result = await fetchLive();
    } finally {
      inFlight = false;
    }
    if (stopped) return;
    if (result.ok) {
      intervalMs = BASE_INTERVAL_MS;
      handleLive(result.value.calls);
    } else {
      intervalMs = Math.min(intervalMs * 2, MAX_INTERVAL_MS);
      onError(result.error);
    }
    schedule();
  }

  const onVisibility = (): void => {
    if (stopped || !running) return;
    if (isHidden()) {
      clearTimer();
      paused = true;
      return;
    }
    if (!paused) return;
    paused = false;
    clearTimer();
    if (inFlight) return; // the reply in flight schedules the next request
    void request();
  };

  doc.addEventListener('visibilitychange', onVisibility);

  return {
    sync: (): void => {
      if (stopped || running) return;
      if (!hasLive()) return;
      running = true;
      paused = false;
      intervalMs = BASE_INTERVAL_MS;
      schedule();
    },
    stop: (): void => {
      stopped = true;
      running = false;
      clearTimer();
      doc.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
