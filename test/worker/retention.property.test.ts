// @project worker
// W96 (US-30.6, worker-api design 10 and 11.4). Red until W97 adds `src/worker/retention.ts`.
//
// Properties of `runRetention(db, nowMs, opts)`, with the clock injected through `nowMs`:
//
//   1. For any rows and any `nowMs`, exactly the rows with `created_at < cutoff` are removed,
//      where `cutoff = nowMs - RETENTION_DAYS * 86_400_000`. A row exactly at the cutoff stays.
//   2. Running the job twice gives the same rows as running it once, and the second run
//      removes nothing.
//
// The batch size is arbitrary too, so the batching loop is covered: it must not change
// which rows go. No clock option is passed, so each run goes on until no old row is left
// (the time budget has its own example tests in W95).
//
// Each case starts from an empty `calls` table. All data is invented.

/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { RETENTION_DAYS } from '../../src/shared/retention';
import { insertCall } from '../../src/worker/db/calls';
import { runRetention } from '../../src/worker/retention';
import { RUNS } from '../core/helpers/fc-runs';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('retention.property: the worker project must bind DB (W04).');
}

const db = getDb();

const DAY = 86_400_000;
const RETENTION_MS = RETENTION_DAYS * DAY;

// Far enough from zero that `cutoff + offset` is never negative.
const nowArb = fc.integer({ min: 100 * DAY, max: Date.UTC(2100, 0, 1) });

// Offsets from the cutoff. Boundaries come first, then a spread of 60 days older to 10 days
// newer, which covers every case on both sides of the line.
const offsetArb = fc.oneof(
  fc.constantFrom(-1, 0, 1, -DAY, DAY, -RETENTION_MS, RETENTION_MS),
  fc.integer({ min: -60 * DAY, max: 10 * DAY }),
);

const statusArb = fc.constantFrom('live', 'classifying', 'done');
const kindArb = fc.constantFrom<string | null>(null, 'REAL', 'SALES', 'SCAM', 'UNCLASSIFIED');

interface RowSpec {
  readonly offset: number;
  readonly status: string;
  readonly kind: string | null;
}

const rowsArb = fc.array(
  fc.record({ offset: offsetArb, status: statusArb, kind: kindArb }),
  { maxLength: 14 },
);

const batchArb = fc.integer({ min: 1, max: 6 });

const idOf = (i: number): string => `call-retention-prop-${String(i).padStart(4, '0')}`;

// Inserts the rows through the real writer and returns the id of each, with its created_at.
async function seed(
  specs: readonly RowSpec[],
  cutoff: number,
): Promise<ReadonlyArray<{ id: string; createdAt: number }>> {
  const made: Array<{ id: string; createdAt: number }> = [];
  for (const [i, spec] of specs.entries()) {
    const id = idOf(i);
    const createdAt = cutoff + spec.offset;
    const token = new Uint8Array(32);
    token.set(new TextEncoder().encode(id).slice(0, 32));
    await insertCall(
      db,
      {
        id,
        tokenHash: token,
        page: 'default',
        callerLang: 'en',
        stateJson: '{"tag":"x"}',
        ctxJson: '{}',
        metaJson: '{}',
        dialogueJson: '[]',
        deviceHash: null,
      },
      createdAt,
    );
    await db
      .prepare('UPDATE calls SET status = ?1, kind = ?2 WHERE id = ?3')
      .bind(spec.status, spec.kind, id)
      .run();
    made.push({ id, createdAt });
  }
  return made;
}

async function reset(): Promise<void> {
  await db.prepare('DELETE FROM calls').run();
}

async function allRows(): Promise<Record<string, unknown>[]> {
  const r = await db.prepare('SELECT * FROM calls ORDER BY id').all<Record<string, unknown>>();
  return r.results;
}

describe('retention properties (US-30.6)', () => {
  it('removes exactly the rows with created_at < cutoff, and nothing else', async () => {
    await fc.assert(
      fc.asyncProperty(nowArb, rowsArb, batchArb, async (nowMs, specs, batch) => {
        await reset();
        const cutoff = nowMs - RETENTION_MS;
        const made = await seed(specs, cutoff);
        const expectedLeft = made
          .filter((row) => row.createdAt >= cutoff)
          .map((row) => row.id)
          .sort();
        const expectedRemoved = made.length - expectedLeft.length;

        const counts = await runRetention(db, nowMs, { batch });

        const left = (await allRows()).map((row) => String(row['id']));
        expect(left).toEqual(expectedLeft);
        expect(counts.calls).toBe(expectedRemoved);
        expect(counts.done).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('leaves the surviving rows unchanged, column by column', async () => {
    await fc.assert(
      fc.asyncProperty(nowArb, rowsArb, batchArb, async (nowMs, specs, batch) => {
        await reset();
        const cutoff = nowMs - RETENTION_MS;
        await seed(specs, cutoff);
        const before = (await allRows()).filter((row) => Number(row['created_at']) >= cutoff);

        await runRetention(db, nowMs, { batch });

        expect(await allRows()).toEqual(before);
      }),
      { numRuns: RUNS },
    );
  });

  it('running the job twice gives the same rows as running it once', async () => {
    await fc.assert(
      fc.asyncProperty(nowArb, rowsArb, batchArb, async (nowMs, specs, batch) => {
        await reset();
        await seed(specs, nowMs - RETENTION_MS);
        await runRetention(db, nowMs, { batch });
        const once = await allRows();

        const second = await runRetention(db, nowMs, { batch });
        const twice = await allRows();

        expect(twice).toEqual(once);
        expect(second.calls).toBe(0);
        expect(second.done).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });
});
