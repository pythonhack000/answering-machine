// Requirements 9.1, 9.2, 9.3, 9.4, 13.5: the live poller.
//
// The module under test is `src/web/deck/dom/live-poller.ts` (task D61). This file fixes its
// contract. The module exports one factory:
//
//   createLivePoller({ doc, hasLive, fetchLive, onLive, onError, beep }) -> { sync(), stop() }
//
// - `hasLive()` is the shell's answer to "is any Track live, or is a live Track selected?"
//   (9.1). The poller asks it before every request and decides nothing else about Tracks.
// - `fetchLive()` calls `GET /api/owner/live` through the Api_Client and returns a
//   `Result<{ serverNowMs, calls }, ApiError>`. It never throws.
// - `onLive(calls)` receives the Tracks of a successful response. The shell merges them (9.5).
// - `onError(error)` receives the `ApiError` of a failed response. The shell keeps the last
//   data on screen and shows its line (9.4); the poller keeps no data of its own.
// - `beep()` is called once for each Track with `status` `live` whose id the poller has not
//   seen in an earlier response, and never again for the same id (13.5).
// - `sync()` is called by the shell after any state change. It starts the loop when
//   `hasLive()` is true and no loop runs, and does nothing when a loop already runs, so a
//   repeated `sync()` never makes a second timer. The first request comes one interval (4 s)
//   after the loop starts, because the shell has just loaded the Tracks.
// - When `hasLive()` is false at the time a request is due, the poller sends nothing and the
//   loop ends, until the next `sync()` (9.2).
// - While `doc.visibilityState` is `hidden` the loop makes no request (9.3). On
//   `visibilitychange` to `visible`, it requests at once, if `hasLive()`, and then resumes
//   the current interval.
// - A failed request doubles the interval: 4, 8, 16, 30, 30 seconds. The next success returns
//   it to 4 seconds (9.4).
// - Only one request is in flight at a time.
// - `stop()` cancels the timer, removes the `visibilitychange` listener and makes later
//   `sync()` calls do nothing until the poller is replaced.
//
// Fake timers drive the clock. jsdom provides the document. All data is invented.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../../../../src/core';
import type { TrackStatus, TrackSummary } from '../../../../src/shared/api';
import type { ApiError } from '../../../../src/web/deck/api/client';
import { createLivePoller } from '../../../../src/web/deck/dom/live-poller';

type LiveBody = { readonly serverNowMs: number; readonly calls: readonly TrackSummary[] };
type LiveResult = Result<LiveBody, ApiError>;

const OK_EMPTY: LiveResult = { ok: true, value: { serverNowMs: 0, calls: [] } };
const NETWORK_FAIL: LiveResult = { ok: false, error: { code: 'network', retryAfterSec: null } };

function track(id: string, status: TrackStatus = 'live'): TrackSummary {
  return {
    id,
    createdAt: 1_000,
    status,
    source: 'call',
    page: 'default',
    read: false,
    held: false,
    brief: null,
    flags: [],
    caller: null,
    repeatCount: 1,
    ghostIds: [],
    live: null,
  };
}

function okWith(...calls: TrackSummary[]): LiveResult {
  return { ok: true, value: { serverNowMs: 0, calls } };
}

function setVisibility(state: 'visible' | 'hidden'): void {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

interface Setup {
  readonly poller: ReturnType<typeof createLivePoller>;
  readonly fetchLive: ReturnType<typeof vi.fn<() => Promise<LiveResult>>>;
  readonly onLive: ReturnType<typeof vi.fn<(calls: readonly TrackSummary[]) => void>>;
  readonly onError: ReturnType<typeof vi.fn<(error: ApiError) => void>>;
  readonly beep: ReturnType<typeof vi.fn<() => void>>;
  live: boolean;
  replies: LiveResult[];
}

function setup(initialLive = true): Setup {
  const state = { live: initialLive, replies: [] as LiveResult[] };
  const fetchLive = vi.fn<() => Promise<LiveResult>>(() =>
    Promise.resolve(state.replies.shift() ?? OK_EMPTY),
  );
  const onLive = vi.fn<(calls: readonly TrackSummary[]) => void>();
  const onError = vi.fn<(error: ApiError) => void>();
  const beep = vi.fn<() => void>();
  const poller = createLivePoller({
    doc: document,
    hasLive: () => state.live,
    fetchLive,
    onLive,
    onError,
    beep,
  });
  return {
    poller,
    fetchLive,
    onLive,
    onError,
    beep,
    get live() {
      return state.live;
    },
    set live(value: boolean) {
      state.live = value;
    },
    get replies() {
      return state.replies;
    },
    set replies(value: LiveResult[]) {
      state.replies = value;
    },
  };
}

async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  setVisibility('visible');
});

afterEach(() => {
  vi.useRealTimers();
});

describe('live poller: the 4 second interval (9.1)', () => {
  it('sends the first request 4 seconds after sync, not before', async () => {
    const s = setup();
    s.poller.sync();
    await advance(3_999);
    expect(s.fetchLive).not.toHaveBeenCalled();
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    s.poller.stop();
  });

  it('repeats every 4 seconds while a Track is live and hands each result to onLive', async () => {
    const s = setup();
    const one = track('a');
    s.replies = [okWith(one), okWith(one), okWith(one)];
    s.poller.sync();
    await advance(12_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(3);
    expect(s.onLive).toHaveBeenCalledTimes(3);
    expect(s.onLive).toHaveBeenLastCalledWith([one]);
    s.poller.stop();
  });

  it('does not make a second timer when sync is called again', async () => {
    const s = setup();
    s.poller.sync();
    s.poller.sync();
    await advance(1_000);
    s.poller.sync();
    await advance(3_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    s.poller.stop();
  });

  it('sends one request at a time, even when a reply is slow', async () => {
    const s = setup();
    let release: (value: LiveResult) => void = () => undefined;
    s.fetchLive.mockImplementationOnce(
      () =>
        new Promise<LiveResult>((resolve) => {
          release = resolve;
        }),
    );
    s.poller.sync();
    await advance(4_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    await advance(20_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    release(OK_EMPTY);
    await advance(4_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(2);
    s.poller.stop();
  });
});

describe('live poller: only while a Track is live (9.2)', () => {
  it('makes no request when no Track is live', async () => {
    const s = setup(false);
    s.poller.sync();
    await advance(120_000);
    expect(s.fetchLive).not.toHaveBeenCalled();
  });

  it('ends the loop when the last live Track is gone, without sending the due request', async () => {
    const s = setup();
    s.poller.sync();
    await advance(4_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    s.live = false;
    await advance(60_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
  });

  it('starts again on the next sync after a Track becomes live', async () => {
    const s = setup(false);
    s.poller.sync();
    await advance(10_000);
    s.live = true;
    s.poller.sync();
    await advance(4_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    s.poller.stop();
  });

  it('stop cancels the timer and later syncs do nothing', async () => {
    const s = setup();
    s.poller.sync();
    await advance(2_000);
    s.poller.stop();
    await advance(60_000);
    expect(s.fetchLive).not.toHaveBeenCalled();
    s.poller.sync();
    await advance(60_000);
    expect(s.fetchLive).not.toHaveBeenCalled();
  });
});

describe('live poller: pause while the document is hidden (9.3)', () => {
  it('makes no request while hidden', async () => {
    const s = setup();
    s.poller.sync();
    setVisibility('hidden');
    await advance(60_000);
    expect(s.fetchLive).not.toHaveBeenCalled();
    s.poller.stop();
  });

  it('requests at once when the document becomes visible, then resumes every 4 seconds', async () => {
    const s = setup();
    s.poller.sync();
    setVisibility('hidden');
    await advance(60_000);
    setVisibility('visible');
    await advance(0);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    await advance(3_999);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(2);
    s.poller.stop();
  });

  it('does not request on return when no Track is live', async () => {
    const s = setup();
    s.poller.sync();
    setVisibility('hidden');
    s.live = false;
    setVisibility('visible');
    await advance(30_000);
    expect(s.fetchLive).not.toHaveBeenCalled();
  });

  it('makes no extra request when the document becomes visible while it was already visible', async () => {
    const s = setup();
    s.poller.sync();
    await advance(1_000);
    setVisibility('visible');
    await advance(0);
    // No immediate request: the document never hid, and the first one is not due until 4 s.
    expect(s.fetchLive).not.toHaveBeenCalled();
    await advance(2_999);
    expect(s.fetchLive).not.toHaveBeenCalled();
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    s.poller.stop();
  });

  it('removes its listener on stop', async () => {
    const s = setup();
    s.poller.sync();
    s.poller.stop();
    setVisibility('hidden');
    setVisibility('visible');
    await advance(60_000);
    expect(s.fetchLive).not.toHaveBeenCalled();
  });
});

describe('live poller: back-off on failure (9.4)', () => {
  it('doubles the interval 4, 8, 16, 30, 30 seconds and passes each error to onError', async () => {
    const s = setup();
    s.replies = [NETWORK_FAIL, NETWORK_FAIL, NETWORK_FAIL, NETWORK_FAIL, NETWORK_FAIL];
    s.poller.sync();

    await advance(4_000);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    await advance(7_999);
    expect(s.fetchLive).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(2);

    await advance(15_999);
    expect(s.fetchLive).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(3);

    await advance(29_999);
    expect(s.fetchLive).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(4);

    await advance(29_999);
    expect(s.fetchLive).toHaveBeenCalledTimes(4);
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(5);

    expect(s.onError).toHaveBeenCalledTimes(5);
    expect(s.onError).toHaveBeenCalledWith({ code: 'network', retryAfterSec: null });
    expect(s.onLive).not.toHaveBeenCalled();
    s.poller.stop();
  });

  it('returns to 4 seconds after the next success', async () => {
    const s = setup();
    s.replies = [NETWORK_FAIL, NETWORK_FAIL, OK_EMPTY, OK_EMPTY];
    s.poller.sync();
    await advance(4_000); // fail, next in 8 s
    await advance(8_000); // fail, next in 16 s
    await advance(16_000); // success, next in 4 s
    expect(s.fetchLive).toHaveBeenCalledTimes(3);
    await advance(3_999);
    expect(s.fetchLive).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(4);
    expect(s.onLive).toHaveBeenCalledTimes(2);
    s.poller.stop();
  });

  it('keeps the doubled interval when a hidden document becomes visible again', async () => {
    const s = setup();
    s.replies = [NETWORK_FAIL, NETWORK_FAIL, NETWORK_FAIL];
    s.poller.sync();
    await advance(4_000); // fail, next in 8 s
    setVisibility('hidden');
    setVisibility('visible');
    await advance(0); // immediate request on return, fails, next in 16 s
    expect(s.fetchLive).toHaveBeenCalledTimes(2);
    await advance(15_999);
    expect(s.fetchLive).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(s.fetchLive).toHaveBeenCalledTimes(3);
    s.poller.stop();
  });
});

describe('live poller: the beep (13.5)', () => {
  it('beeps once for a new live Track and not again for the same one', async () => {
    const s = setup();
    const a = track('a');
    s.replies = [okWith(a), okWith(a), okWith(a)];
    s.poller.sync();
    await advance(12_000);
    expect(s.onLive).toHaveBeenCalledTimes(3);
    expect(s.beep).toHaveBeenCalledTimes(1);
    s.poller.stop();
  });

  it('beeps again for a different new live Track', async () => {
    const s = setup();
    s.replies = [okWith(track('a')), okWith(track('a'), track('b')), okWith(track('b'))];
    s.poller.sync();
    await advance(4_000);
    expect(s.beep).toHaveBeenCalledTimes(1);
    await advance(4_000);
    expect(s.beep).toHaveBeenCalledTimes(2);
    await advance(4_000);
    expect(s.beep).toHaveBeenCalledTimes(2);
    s.poller.stop();
  });

  it('does not beep again when a Track drops out of the response and returns', async () => {
    const s = setup();
    s.replies = [okWith(track('a')), okWith(), okWith(track('a'))];
    s.poller.sync();
    await advance(12_000);
    expect(s.beep).toHaveBeenCalledTimes(1);
    s.poller.stop();
  });

  it('does not beep for a Track that is not live', async () => {
    const s = setup();
    s.replies = [okWith(track('a', 'classifying'), track('b', 'done'))];
    s.poller.sync();
    await advance(4_000);
    expect(s.onLive).toHaveBeenCalledTimes(1);
    expect(s.beep).not.toHaveBeenCalled();
    s.poller.stop();
  });

  it('does not beep on a failed request', async () => {
    const s = setup();
    s.replies = [NETWORK_FAIL];
    s.poller.sync();
    await advance(4_000);
    expect(s.beep).not.toHaveBeenCalled();
    s.poller.stop();
  });
});
