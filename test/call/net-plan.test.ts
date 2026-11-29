// P34 (US-13.6 to 13.11, US-17, design 6.2). Red until P35 adds src/call/protocol/net-plan.ts.
// Every cell of the outcome table, for the four request kinds, plus the Attempts counting.

import { describe, expect, it } from 'vitest';
import { BUSY_RETRIES, NET_RETRY_DELAY_MS } from '../../src/call/constants';
import { decide } from '../../src/call/protocol/net-plan';
import type { Attempts, Raw } from '../../src/call/protocol/net-plan';
import type { ErrorCode } from '../../src/shared/api';

type Kind = 'start' | 'turn' | 'event' | 'tick';

const FRESH: Attempts = { network: 0, busy: 0 };

function http(status: number, code: ErrorCode | null, retryAfterSec: number | null = null): Raw {
  return { tag: 'http', status, code, retryAfterSec };
}

const NETWORK: Raw = { tag: 'network' };

function endFail(screen: unknown): unknown {
  return { tag: 'fail', failure: { tag: 'end', screen } };
}

function recoverable(hint: 'hold_hint' | 'send_failed'): unknown {
  return { tag: 'fail', failure: { tag: 'recoverable', hint } };
}

const UNAVAILABLE = endFail({ kind: 'unavailable' });
const LINE_DROPPED = endFail({ kind: 'line_dropped' });
const SEND_FAILED = recoverable('send_failed');

const ALL: readonly Kind[] = ['start', 'turn', 'event', 'tick'];
const MID_CALL: readonly Kind[] = ['turn', 'event', 'tick'];

describe('decide: 200 with a valid body', () => {
  it.each(ALL)('%s is ok', (kind) => {
    expect(decide(kind, FRESH, { tag: 'ok' })).toEqual({ tag: 'ok' });
  });

  it.each(ALL)('%s is ok even after retries were used', (kind) => {
    expect(decide(kind, { network: 1, busy: 2 }, { tag: 'ok' })).toEqual({ tag: 'ok' });
  });
});

describe('decide: 200 with an undecodable body', () => {
  // Reaches decide as an http raw with status 200 and no error code.
  const raw = http(200, null);

  it('start fails unavailable', () => {
    expect(decide('start', FRESH, raw)).toEqual(UNAVAILABLE);
  });
  it('turn fails recoverable send_failed, without a retry', () => {
    expect(decide('turn', FRESH, raw)).toEqual(SEND_FAILED);
  });
  it.each(['event', 'tick'] as const)('%s fails line_dropped, without a retry', (kind) => {
    expect(decide(kind, FRESH, raw)).toEqual(LINE_DROPPED);
  });
});

describe('decide: network failure', () => {
  it('start never retries, even on the first attempt', () => {
    expect(decide('start', FRESH, NETWORK)).toEqual(UNAVAILABLE);
  });

  it.each(['turn', 'event', 'tick'] as const)('%s retries once after NET_RETRY_DELAY_MS', (kind) => {
    expect(decide(kind, FRESH, NETWORK)).toEqual({
      tag: 'retry',
      afterMs: NET_RETRY_DELAY_MS,
      attempts: { network: 1, busy: 0 },
    });
  });

  it('the retry keeps the busy count', () => {
    expect(decide('turn', { network: 0, busy: 2 }, NETWORK)).toEqual({
      tag: 'retry',
      afterMs: NET_RETRY_DELAY_MS,
      attempts: { network: 1, busy: 2 },
    });
  });

  it('turn gives up after the one retry with send_failed', () => {
    expect(decide('turn', { network: 1, busy: 0 }, NETWORK)).toEqual(SEND_FAILED);
  });

  it.each(['event', 'tick'] as const)('%s gives up after the one retry with line_dropped', (kind) => {
    expect(decide(kind, { network: 1, busy: 0 }, NETWORK)).toEqual(LINE_DROPPED);
  });

  it('NET_RETRY_DELAY_MS is 1 000 ms', () => {
    expect(NET_RETRY_DELAY_MS).toBe(1000);
  });
});

describe('decide: 409 busy', () => {
  const busy = http(409, 'busy');

  it('start does not expect it and fails unavailable', () => {
    expect(decide('start', FRESH, busy)).toEqual(UNAVAILABLE);
  });

  it.each(MID_CALL)('%s retries after NET_RETRY_DELAY_MS on the first busy', (kind) => {
    expect(decide(kind, FRESH, busy)).toEqual({
      tag: 'retry',
      afterMs: NET_RETRY_DELAY_MS,
      attempts: { network: 0, busy: 1 },
    });
  });

  it.each(MID_CALL)('%s retries a second time', (kind) => {
    expect(decide(kind, { network: 0, busy: 1 }, busy)).toEqual({
      tag: 'retry',
      afterMs: NET_RETRY_DELAY_MS,
      attempts: { network: 0, busy: 2 },
    });
  });

  it('the busy retry keeps the network count', () => {
    expect(decide('event', { network: 1, busy: 0 }, busy)).toEqual({
      tag: 'retry',
      afterMs: NET_RETRY_DELAY_MS,
      attempts: { network: 1, busy: 1 },
    });
  });

  it('BUSY_RETRIES is 2', () => {
    expect(BUSY_RETRIES).toBe(2);
  });

  it('turn gives up once BUSY_RETRIES are spent, with send_failed', () => {
    expect(decide('turn', { network: 0, busy: BUSY_RETRIES as 2 }, busy)).toEqual(SEND_FAILED);
  });

  it('event gives up once BUSY_RETRIES are spent, with line_dropped', () => {
    expect(decide('event', { network: 0, busy: BUSY_RETRIES as 2 }, busy)).toEqual(LINE_DROPPED);
  });

  it('tick gives up once BUSY_RETRIES are spent, with the same failure as event', () => {
    // api.ts turns a tick failure into a silent no-op, so decide still reports it.
    expect(decide('tick', { network: 0, busy: BUSY_RETRIES as 2 }, busy)).toEqual(LINE_DROPPED);
  });

  it('a whole busy sequence sends 1 + BUSY_RETRIES requests', () => {
    let attempts: Attempts = FRESH;
    let sent = 0;
    for (let i = 0; i < 10; i += 1) {
      sent += 1;
      const d = decide('turn', attempts, busy);
      if (d.tag !== 'retry') break;
      attempts = d.attempts;
    }
    expect(sent).toBe(1 + BUSY_RETRIES);
  });

  it('the worst case, network then busy, sends at most 1 + 1 + BUSY_RETRIES requests', () => {
    let attempts: Attempts = FRESH;
    let raw: Raw = NETWORK;
    let sent = 0;
    for (let i = 0; i < 10; i += 1) {
      sent += 1;
      const d = decide('event', attempts, raw);
      if (d.tag !== 'retry') break;
      attempts = d.attempts;
      raw = http(409, 'busy');
    }
    expect(sent).toBe(1 + 1 + BUSY_RETRIES);
  });
});

describe('decide: 409 stale and 401', () => {
  it('start fails unavailable for both', () => {
    expect(decide('start', FRESH, http(409, 'stale'))).toEqual(UNAVAILABLE);
    expect(decide('start', FRESH, http(401, 'unauthorized'))).toEqual(UNAVAILABLE);
  });

  it.each(MID_CALL)('%s fails line_dropped on stale, with no retry', (kind) => {
    expect(decide(kind, FRESH, http(409, 'stale'))).toEqual(LINE_DROPPED);
  });

  it.each(MID_CALL)('%s fails line_dropped on 401, with no retry', (kind) => {
    expect(decide(kind, FRESH, http(401, 'unauthorized'))).toEqual(LINE_DROPPED);
  });
});

describe('decide: 413 and 415', () => {
  it('turn with audio_too_long gives the recoverable hold_hint', () => {
    expect(decide('turn', FRESH, http(413, 'audio_too_long'))).toEqual(recoverable('hold_hint'));
  });

  it('turn with audio_too_long does not retry even on a fresh Attempts', () => {
    expect(decide('turn', FRESH, http(413, 'audio_too_long')).tag).toBe('fail');
  });

  it('start fails unavailable for payload_too_large and 415', () => {
    expect(decide('start', FRESH, http(413, 'payload_too_large'))).toEqual(UNAVAILABLE);
    expect(decide('start', FRESH, http(415, 'unsupported_media_type'))).toEqual(UNAVAILABLE);
  });

  it('turn gives send_failed for payload_too_large and 415', () => {
    expect(decide('turn', FRESH, http(413, 'payload_too_large'))).toEqual(SEND_FAILED);
    expect(decide('turn', FRESH, http(415, 'unsupported_media_type'))).toEqual(SEND_FAILED);
  });

  it.each(['event', 'tick'] as const)('%s gives line_dropped for payload_too_large and 415', (kind) => {
    expect(decide(kind, FRESH, http(413, 'payload_too_large'))).toEqual(LINE_DROPPED);
    expect(decide(kind, FRESH, http(415, 'unsupported_media_type'))).toEqual(LINE_DROPPED);
  });
});

describe('decide: 400', () => {
  const raw = http(400, 'bad_request');

  it('start fails unavailable', () => {
    expect(decide('start', FRESH, raw)).toEqual(UNAVAILABLE);
  });
  it('turn gives send_failed', () => {
    expect(decide('turn', FRESH, raw)).toEqual(SEND_FAILED);
  });
  it.each(['event', 'tick'] as const)('%s fails line_dropped', (kind) => {
    expect(decide(kind, FRESH, raw)).toEqual(LINE_DROPPED);
  });
});

describe('decide: 429', () => {
  it.each(ALL)('%s gives rate_limited with waitMin from Retry-After', (kind) => {
    expect(decide(kind, FRESH, http(429, 'rate_limited', 120))).toEqual(
      endFail({ kind: 'rate_limited', waitMin: 2 }),
    );
  });

  it('accepts Retry-After of exactly 3 600 s, which is 60 minutes', () => {
    expect(decide('start', FRESH, http(429, 'rate_limited', 3600))).toEqual(
      endFail({ kind: 'rate_limited', waitMin: 60 }),
    );
  });

  it('waitMin is 1 for a Retry-After of 60 s', () => {
    expect(decide('turn', FRESH, http(429, 'rate_limited', 60))).toEqual(
      endFail({ kind: 'rate_limited', waitMin: 1 }),
    );
  });

  it.each(ALL)('%s gives waitMin null when Retry-After is above 3 600 s', (kind) => {
    expect(decide(kind, FRESH, http(429, 'rate_limited', 3601))).toEqual(
      endFail({ kind: 'rate_limited', waitMin: null }),
    );
    expect(decide(kind, FRESH, http(429, 'rate_limited', 86_400))).toEqual(
      endFail({ kind: 'rate_limited', waitMin: null }),
    );
  });

  it.each(ALL)('%s gives waitMin null when Retry-After is missing', (kind) => {
    expect(decide(kind, FRESH, http(429, 'rate_limited', null))).toEqual(
      endFail({ kind: 'rate_limited', waitMin: null }),
    );
  });

  it.each(ALL)('%s never retries a 429, even with Attempts unused', (kind) => {
    expect(decide(kind, FRESH, http(429, 'rate_limited', 5)).tag).toBe('fail');
  });
});

describe('decide: 503', () => {
  const raw = http(503, 'ai_unavailable');

  it.each(ALL)('%s fails unavailable', (kind) => {
    expect(decide(kind, FRESH, raw)).toEqual(UNAVAILABLE);
  });

  it.each(ALL)('%s never retries a 503', (kind) => {
    expect(decide(kind, FRESH, raw).tag).toBe('fail');
  });
});

describe('decide: 500 and other statuses', () => {
  const cases: readonly Raw[] = [http(500, 'internal'), http(502, null), http(404, 'not_found'), http(418, null)];

  it.each(cases)('start fails unavailable for %j', (raw) => {
    expect(decide('start', FRESH, raw)).toEqual(UNAVAILABLE);
  });

  it.each(cases)('turn gives send_failed for %j', (raw) => {
    expect(decide('turn', FRESH, raw)).toEqual(SEND_FAILED);
  });

  it.each(cases)('event fails line_dropped for %j', (raw) => {
    expect(decide('event', FRESH, raw)).toEqual(LINE_DROPPED);
  });

  it.each(cases)('tick fails line_dropped for %j', (raw) => {
    expect(decide('tick', FRESH, raw)).toEqual(LINE_DROPPED);
  });
});
