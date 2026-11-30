// @project worker
// W90 (US-18.1 to 18.5, US-16.3, D2, worker-api design 6.8). Red until W92 adds
// `src/worker/call/sweep.ts`.
//
// Pins the shape of `call/sweep.ts` (W92):
//
//   export const ABANDON_AFTER_MS: number            // 120_000, a live call idle this long is abandoned
//   export const SWEEP_BATCH: number                 // 20, rows per query, per run
//   export function sweep(deps: Deps): Promise<unknown>
//
// `sweep` reads the clock once from `deps.now()` and runs two passes. The return value is
// not pinned: every check below reads the rows.
//
// Pass 1, live calls (`selectStaleLive`, strict `last_activity_at < now - ABANDON_AFTER_MS`,
// oldest first, at most SWEEP_BATCH):
//   - Takes the row's lock by id, loads it, drives `hangup` and finishes it exactly as a
//     caller's hangup would (`drive`, `finishCall`, `settleCall`), saved with the
//     compare-and-set on `version`.
//   - `ctx.nowMs` is the row's `last_activity_at`, not the sweep's clock, so an abandoned
//     Haunt reports at most the time up to its last request, and never more than the cap.
//   - A call with a caller turn is classified (the model runs through `classifyCall`). A
//     call with none is deleted (D2).
//   - A row that cannot be locked or saved (busy, version moved on) is skipped. A late
//     caller request racing the sweep loses with `stale` when the sweep saved first.
// Pass 2, stale classifying rows (`selectStaleClassifying`, strict
// `ended_at < now - 300_000`, at most SWEEP_BATCH): store the UNCLASSIFIED brief of
// `buildBrief('failed_twice', ...)` with the transcript and mark the row `done`. No model call.
//
// Running the sweep again with the same clock changes nothing, because finished rows no
// longer match either query.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildBrief } from '../../src/core';
import type { Brief, CallFacts, CallState, StepContext } from '../../src/core';
import { sha256 } from '../../src/worker/crypto';
import { insertCall } from '../../src/worker/db/calls';
import type { CallRow, CallMeta, CtxSnapshot, StoredLine } from '../../src/worker/db/rows';
import { insertDefaults } from '../../src/worker/db/settings';
import type { Deps } from '../../src/worker/env';
import { makeLog } from '../../src/worker/log';
import { drive } from '../../src/worker/call/drive';
import { finishCall } from '../../src/worker/call/finalize';
import { withCall } from '../../src/worker/call/load';
import { ABANDON_AFTER_MS, SWEEP_BATCH, sweep } from '../../src/worker/call/sweep';
import { defaultCtx, ev, stateAt } from '../core/helpers/machine-fixtures';
import { createFakeAi } from './helpers/fake-ai';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('sweep.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants, ids and tokens. Not real credentials.
const NOW = Date.UTC(2026, 10, 15, 12, 0, 0);
const TOKEN = 'invented-call-token-sweep-0001';
const HAUNT_CAP_MS = 600_000;
// US-18.1: a classifying row is stale after 5 minutes.
const CLASSIFYING_STALE_MS = 300_000;

const SNAPSHOT: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: { defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null } },
};
const META: CallMeta = { haveName: false, haveReason: false, lastHauntMove: null };

const GREETING: StoredLine = {
  r: 'm',
  say: { kind: 'template', key: 'greeting', lang: 'en' },
  at: NOW - 600_000,
  p: 'screen',
};
const SPOKEN: readonly StoredLine[] = [
  GREETING,
  { r: 'c', t: 'Hello, this is Aziz. I saw the blue bicycle listing.', at: NOW - 590_000, p: 'screen' },
  {
    r: 'm',
    say: { kind: 'generated', text: 'What would you like to know?', lang: 'en' },
    at: NOW - 580_000,
    p: 'screen',
  },
  { r: 'c', t: 'Is the price final? Can I see it on Saturday?', at: NOW - 570_000, p: 'screen' },
];

const VALID_REAL = JSON.stringify({
  kind: 'REAL',
  confidence: 0.9,
  reason: 'Asked about the blue bicycle in the listing.',
  summary: 'Saw the listing. Asked whether the price is final.',
  caller_name: 'Aziz',
  callback_number: null,
  number_refused: false,
  ticks: ['please_call'],
  claims_real: false,
  caller_lang: 'en',
});

interface Harness {
  readonly deps: Deps;
  readonly ai: ReturnType<typeof createFakeAi>;
  readonly pending: Promise<unknown>[];
}

function harness(nowMs: number = NOW): Harness {
  const ai = createFakeAi();
  const pending: Promise<unknown>[] = [];
  const deps: Deps = {
    db,
    ai,
    // The sweep never touches assets. A call here is a bug in the module under test.
    assets: {
      fetch: () => {
        throw new Error('sweep.test: the sweep must not use ASSETS');
      },
    } as unknown as Fetcher,
    now: () => nowMs,
    random: (n) => new Uint8Array(n),
    secrets: null,
    log: makeLog(() => undefined),
    waitUntil: (p) => {
      pending.push(p);
    },
    origin: 'https://answering-machine.example',
  };
  return { deps, ai, pending };
}

// The sweep may classify inline or hand the work to waitUntil. Both end here.
async function runSweep(h: Harness): Promise<void> {
  await sweep(h.deps);
  await Promise.all(h.pending);
}

async function loadRow(id: string): Promise<CallRow> {
  const row = await db.prepare('SELECT * FROM calls WHERE id = ?').bind(id).first<CallRow>();
  if (row === null) throw new Error(`sweep.test: no call row ${id}`);
  return row;
}

async function findRow(id: string): Promise<CallRow | null> {
  return db.prepare('SELECT * FROM calls WHERE id = ?').bind(id).first<CallRow>();
}

async function rowCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return r?.n ?? 0;
}

function briefOf(row: CallRow): Brief {
  if (row.brief_json === null) throw new Error('sweep.test: the row has no brief');
  return JSON.parse(row.brief_json) as Brief;
}

function withoutTranscript(brief: Brief): Brief {
  return { ...brief, transcript: '' };
}

function classifierCalls(h: Harness): number {
  return h.ai.calls.chat.filter((c) => c.kind === 'classifier').length;
}

interface SeedLive {
  readonly state?: CallState;
  readonly lines?: readonly StoredLine[];
  readonly lastActivityAt: number;
}

// A live call whose last request was at `lastActivityAt`.
async function seedLive(id: string, o: SeedLive): Promise<string> {
  const state = o.state ?? stateAt('asking', { questionsAsked: 2, callerTurns: 2 });
  await insertCall(
    db,
    {
      id,
      tokenHash: await sha256(`${TOKEN}-${id}`),
      page: 'default',
      callerLang: state.data.lang,
      stateJson: JSON.stringify(state),
      ctxJson: JSON.stringify(SNAPSHOT),
      metaJson: JSON.stringify(META),
      dialogueJson: JSON.stringify(o.lines ?? SPOKEN),
      deviceHash: null,
    },
    o.lastActivityAt - 60_000,
  );
  await db
    .prepare('UPDATE calls SET last_activity_at = ? WHERE id = ?')
    .bind(o.lastActivityAt, id)
    .run();
  return id;
}

// A call that is over and waits for the classifier since `endedAt`.
async function seedClassifying(id: string, endedAt: number): Promise<string> {
  const state = stateAt('ended', { callerTurns: 2, classifyEmitted: true, questionsAsked: 2 });
  await insertCall(
    db,
    {
      id,
      tokenHash: await sha256(`${TOKEN}-${id}`),
      page: 'default',
      callerLang: 'en',
      stateJson: JSON.stringify(state),
      ctxJson: JSON.stringify(SNAPSHOT),
      metaJson: JSON.stringify(META),
      dialogueJson: JSON.stringify(SPOKEN),
      deviceHash: null,
    },
    endedAt - 60_000,
  );
  await db
    .prepare(
      `UPDATE calls SET status = 'classifying', token_hash = NULL, ended_at = ?1,
         end_reason = 'completed', last_activity_at = ?1
       WHERE id = ?2`,
    )
    .bind(endedAt, id)
    .run();
  return id;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await db.prepare('DELETE FROM usage_daily').run();
  await insertDefaults(db, NOW - 86_400_000);
});

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

describe('sweep constants (US-18.1, US-18.5)', () => {
  it('abandons a live call after 120 s and works through 20 rows per run', () => {
    expect(ABANDON_AFTER_MS).toBe(120_000);
    expect(SWEEP_BATCH).toBe(20);
  });
});

// ---------------------------------------------------------------------------
// Live calls
// ---------------------------------------------------------------------------

describe('sweep: abandoned live calls (US-18.1, US-18.2, D2)', () => {
  it('ends a call idle for 120 s with a hangup and classifies it when the caller spoke', async () => {
    const h = harness();
    h.ai.script.whenAsked('classifier', VALID_REAL);
    const id = await seedLive('call-sweep-live-0001', { lastActivityAt: NOW - ABANDON_AFTER_MS - 1_000 });

    await runSweep(h);

    const row = await loadRow(id);
    expect(row.status).toBe('done');
    expect(row.end_reason).toBe('hangup');
    expect(row.token_hash).toBeNull();
    expect(row.ended_at).not.toBeNull();
    expect(JSON.parse(row.state_json)).toMatchObject({ tag: 'ended', reason: 'hangup' });
    expect(row.kind).toBe('REAL');
    expect(briefOf(row).kind).toBe('REAL');
    expect(classifierCalls(h)).toBe(1);
    // The sweep is not a caller: nothing is transcribed.
    expect(h.ai.calls.transcribe).toBe(0);
  });

  it('deletes a call idle for 120 s when nobody spoke (D2)', async () => {
    const h = harness();
    const id = await seedLive('call-sweep-live-0002', {
      state: stateAt('greeting', { callerTurns: 0, questionsAsked: 0 }),
      lines: [GREETING],
      lastActivityAt: NOW - ABANDON_AFTER_MS - 1_000,
    });

    await runSweep(h);

    expect(await findRow(id)).toBeNull();
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('leaves a call idle for less than 120 s alone', async () => {
    const h = harness();
    const lastActivityAt = NOW - ABANDON_AFTER_MS + 1_000;
    const id = await seedLive('call-sweep-live-0003', { lastActivityAt });
    const before = await loadRow(id);

    await runSweep(h);

    const after = await loadRow(id);
    expect(after).toEqual(before);
    expect(after.status).toBe('live');
    expect(after.version).toBe(1);
    expect(after.last_activity_at).toBe(lastActivityAt);
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('ends only the idle calls when idle and fresh calls are mixed', async () => {
    const h = harness();
    h.ai.script.whenAsked('classifier', VALID_REAL);
    const idle = await seedLive('call-sweep-live-0004', { lastActivityAt: NOW - 300_000 });
    const fresh = await seedLive('call-sweep-live-0005', { lastActivityAt: NOW - 5_000 });

    await runSweep(h);

    expect((await loadRow(idle)).status).toBe('done');
    expect((await loadRow(fresh)).status).toBe('live');
    expect(classifierCalls(h)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Haunt
// ---------------------------------------------------------------------------

describe('sweep: abandoned Haunt calls (US-18.4, US-16.3)', () => {
  it('uses the last activity as the clock, so haunt_ms stops at the last request', async () => {
    const h = harness();
    h.ai.script.whenAsked('classifier', VALID_REAL);
    // The call went quiet 10 minutes before the sweep. Its Haunt had run 100 s by then.
    const lastActivityAt = NOW - 600_000;
    const startedAtMs = lastActivityAt - 100_000;
    const id = await seedLive('call-sweep-haunt-0001', {
      state: stateAt(
        'haunt',
        { questionsAsked: 2, callerTurns: 3 },
        { phase: 'listening', startedAtMs },
      ),
      lastActivityAt,
    });
    await db
      .prepare('UPDATE calls SET haunted = 1, haunt_started_at = ? WHERE id = ?')
      .bind(startedAtMs, id)
      .run();

    await runSweep(h);

    const row = await loadRow(id);
    // The sweep's own clock would give 700 000 ms, which the cap would cut to 600 000.
    expect(row.haunt_ms).toBe(100_000);
    expect(row.haunted).toBe(1);
    expect(row.end_reason).toBe('hangup');
    expect(row.status).toBe('done');
    expect(briefOf(row)).toMatchObject({ haunted: true, hauntMs: 100_000 });
  });

  it('never reports more than the 10 minute cap', async () => {
    const h = harness();
    h.ai.script.whenAsked('classifier', VALID_REAL);
    // The caller kept talking for 15 minutes of stored time before the line went dead.
    const lastActivityAt = NOW - 300_000;
    const startedAtMs = lastActivityAt - 900_000;
    const id = await seedLive('call-sweep-haunt-0002', {
      state: stateAt(
        'haunt',
        { questionsAsked: 2, callerTurns: 3 },
        { phase: 'listening', startedAtMs },
      ),
      lastActivityAt,
    });
    await db
      .prepare('UPDATE calls SET haunted = 1, haunt_started_at = ? WHERE id = ?')
      .bind(startedAtMs, id)
      .run();

    await runSweep(h);

    const row = await loadRow(id);
    expect(row.haunt_ms).toBe(HAUNT_CAP_MS);
    expect(briefOf(row).hauntMs).toBe(HAUNT_CAP_MS);
  });

  it('stores haunt_ms equal to ended_at minus haunt_started_at when a haunted call ends by hangup', async () => {
    // The caller hangs up on a live request, so the clock of the request is the end of the call.
    const h = harness(NOW);
    h.ai.script.whenAsked('classifier', VALID_REAL);
    const startedAtMs = NOW - 100_000;
    const id = 'call-sweep-haunt-0003';
    await seedLive(id, {
      state: stateAt(
        'haunt',
        { questionsAsked: 2, callerTurns: 3 },
        { phase: 'listening', startedAtMs },
      ),
      lastActivityAt: NOW - 10_000,
    });
    await db
      .prepare('UPDATE calls SET haunted = 1, haunt_started_at = ? WHERE id = ?')
      .bind(startedAtMs, id)
      .run();

    const result = await withCall(h.deps, `${TOKEN}-${id}`, 1, async (call) => {
      const d = await drive(h.deps, call, defaultCtx({ nowMs: NOW }), [ev.hangup()]);
      return finishCall(h.deps, call, d);
    });
    expect(result.ok).toBe(true);

    const row = await loadRow(id);
    expect(row.end_reason).toBe('hangup');
    expect(row.haunted).toBe(1);
    expect(row.haunt_started_at).toBe(startedAtMs);
    expect(row.ended_at).not.toBeNull();
    expect(row.haunt_ms).toBe((row.ended_at ?? 0) - (row.haunt_started_at ?? 0));
    expect(row.haunt_ms).toBe(100_000);
  });
});

// ---------------------------------------------------------------------------
// Stale classifying rows
// ---------------------------------------------------------------------------

describe('sweep: stale classifying rows (US-18.3)', () => {
  it('gives a row stuck in classifying an UNCLASSIFIED brief with the transcript, without the model', async () => {
    const h = harness();
    const id = await seedClassifying('call-sweep-cls-0001', NOW - CLASSIFYING_STALE_MS - 1_000);

    await runSweep(h);

    const row = await loadRow(id);
    expect(row.status).toBe('done');
    expect(row.kind).toBe('UNCLASSIFIED');
    const brief = briefOf(row);
    expect(brief.kind).toBe('UNCLASSIFIED');
    expect(brief.callbackAllowed).toBe(false);
    expect(brief.transcript).toContain('blue bicycle');
    expect(brief.transcript).toContain('Saturday');
    const facts: CallFacts = {
      confirmedNumber: null,
      numberRefused: false,
      callerLang: 'en',
      haunted: false,
      hauntMs: null,
      claimedRealWhileHaunted: false,
      quietHours: false,
      transcript: '',
      source: 'call',
    };
    expect(withoutTranscript(brief)).toEqual(withoutTranscript(buildBrief('failed_twice', facts, 'en')));
    expect(h.ai.calls.chat).toHaveLength(0);
  });

  it('leaves a classifying row younger than 5 minutes to the classifier that is still running', async () => {
    const h = harness();
    const id = await seedClassifying('call-sweep-cls-0002', NOW - CLASSIFYING_STALE_MS + 1_000);

    await runSweep(h);

    const row = await loadRow(id);
    expect(row.status).toBe('classifying');
    expect(row.brief_json).toBeNull();
    expect(h.ai.calls.chat).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Batch limit
// ---------------------------------------------------------------------------

describe('sweep: at most SWEEP_BATCH rows per run (US-18.5)', () => {
  it('ends the oldest SWEEP_BATCH idle live calls, and the next run takes the rest', async () => {
    const h = harness();
    const extra = 5;
    const ids: string[] = [];
    for (let i = 0; i < SWEEP_BATCH + extra; i += 1) {
      // Nobody spoke, so each row is deleted: no model call, and the count is the proof.
      // A larger index is more recent, so the last `extra` rows are the newest.
      ids.push(
        await seedLive(`call-sweep-batch-${String(i).padStart(4, '0')}`, {
          state: stateAt('greeting', { callerTurns: 0, questionsAsked: 0 }),
          lines: [GREETING],
          lastActivityAt: NOW - 3_600_000 + i * 1_000,
        }),
      );
    }

    await runSweep(h);

    expect(await rowCount()).toBe(extra);
    for (const id of ids.slice(0, SWEEP_BATCH)) expect(await findRow(id)).toBeNull();
    for (const id of ids.slice(SWEEP_BATCH)) expect((await loadRow(id)).status).toBe('live');

    await runSweep(h);

    expect(await rowCount()).toBe(0);
  });

  it('gives the oldest SWEEP_BATCH stale classifying rows a brief per run', async () => {
    const h = harness();
    const extra = 5;
    const ids: string[] = [];
    for (let i = 0; i < SWEEP_BATCH + extra; i += 1) {
      ids.push(
        await seedClassifying(
          `call-sweep-clsb-${String(i).padStart(4, '0')}`,
          NOW - 3_600_000 + i * 1_000,
        ),
      );
    }

    await runSweep(h);

    for (const id of ids.slice(0, SWEEP_BATCH)) expect((await loadRow(id)).status).toBe('done');
    for (const id of ids.slice(SWEEP_BATCH)) expect((await loadRow(id)).status).toBe('classifying');

    await runSweep(h);

    for (const id of ids) expect((await loadRow(id)).status).toBe('done');
  });
});

// ---------------------------------------------------------------------------
// Idempotence
// ---------------------------------------------------------------------------

describe('sweep: a second run changes nothing (US-18.6)', () => {
  it('makes no new model call and leaves every row as the first run left it', async () => {
    const h = harness();
    h.ai.script.whenAsked('classifier', VALID_REAL);
    await seedLive('call-sweep-idem-0001', { lastActivityAt: NOW - 300_000 });
    await seedLive('call-sweep-idem-0002', {
      state: stateAt('greeting', { callerTurns: 0, questionsAsked: 0 }),
      lines: [GREETING],
      lastActivityAt: NOW - 300_000,
    });
    await seedClassifying('call-sweep-idem-0003', NOW - 900_000);

    await runSweep(h);
    const first = (await db.prepare('SELECT * FROM calls ORDER BY id').all<CallRow>()).results;
    const callsAfterFirst = h.ai.calls.chat.length;

    await runSweep(h);
    const second = (await db.prepare('SELECT * FROM calls ORDER BY id').all<CallRow>()).results;

    expect(second).toEqual(first);
    expect(h.ai.calls.chat).toHaveLength(callsAfterFirst);
    expect(classifierCalls(h)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Racing a late caller request
// ---------------------------------------------------------------------------

describe('sweep: a late caller request racing the sweep (US-18.5)', () => {
  it('loses with stale when the sweep saved first, and the call stays ended', async () => {
    const callerSide = harness(NOW);
    // The sweep runs after the caller's lock (30 s) and the idle limit (120 s) have both passed.
    const sweepSide = harness(NOW + ABANDON_AFTER_MS + 31_000);
    sweepSide.ai.script.whenAsked('classifier', VALID_REAL);
    const id = 'call-sweep-race-0001';
    await seedLive(id, {
      state: stateAt('listening', { questionsAsked: 1, callerTurns: 2 }),
      lastActivityAt: NOW - 1_000,
    });
    const token = `${TOKEN}-${id}`;

    const result = await withCall(callerSide.deps, token, 1, async (call) => {
      // The caller's request is slow. Meanwhile the sweep finds the row idle and ends it.
      await sweep(sweepSide.deps);
      await Promise.all(sweepSide.pending);
      const ctx: StepContext = defaultCtx({ nowMs: NOW });
      const d = await drive(callerSide.deps, call, ctx, [ev.silence()]);
      return finishCall(callerSide.deps, call, d);
    });

    expect(result).toEqual({ ok: false, error: 'stale' });
    const row = await loadRow(id);
    expect(row.status).toBe('done');
    expect(row.end_reason).toBe('hangup');
    expect(row.token_hash).toBeNull();
    // The sweep's save won: one version bump, and the caller's dialogue was not written.
    expect(row.version).toBe(2);
    expect(JSON.parse(row.state_json)).toMatchObject({ tag: 'ended' });
    expect(row.dialogue_json).not.toContain('didnt_catch');

    // The caller's next request finds a dead token.
    const next = await withCall(callerSide.deps, token, 2, async (call) => {
      const d = await drive(callerSide.deps, call, defaultCtx({ nowMs: NOW }), [ev.silence()]);
      return finishCall(callerSide.deps, call, d);
    });
    expect(next).toEqual({ ok: false, error: 'unauthorized' });
  });
});
