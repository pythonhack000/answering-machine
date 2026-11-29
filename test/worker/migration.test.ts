// @project worker
// The setup file (W03) applies `migrations/` to an empty D1 before this file
// runs, so these tests read the schema that migration 0001 produced.
// Red until W21 adds `migrations/0001_init.sql`.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

// US-29.2, 29.3, 29.4 and design 5.1, 5.2.

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('migration.test: the worker project must bind DB (W04).');
}

const db = getDb();

// The design lists eight tables. The task text says "ten tables ... plus the
// two singleton checks"; the schema has three singleton `id = 1` CHECKs
// (owner, settings, greeting_clip), which are tested below.
const TABLES = [
  'callers',
  'calls',
  'greeting_clip',
  'owner',
  'rate_limit',
  'sessions',
  'settings',
  'usage_daily',
] as const;

async function userTables(): Promise<string[]> {
  const res = await db
    .prepare(
      `SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'
          AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'
          AND name <> 'd1_migrations'
        ORDER BY name`,
    )
    .all<{ name: string }>();
  return res.results.map((r) => r.name);
}

async function columns(table: string): Promise<string[]> {
  const res = await db
    .prepare('SELECT name FROM pragma_table_info(?) ORDER BY cid')
    .bind(table)
    .all<{ name: string }>();
  return res.results.map((r) => r.name);
}

// Primary key columns in key order (`pk` is the 1-based position, 0 = not in key).
async function primaryKey(table: string): Promise<string[]> {
  const res = await db
    .prepare('SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk')
    .bind(table)
    .all<{ name: string }>();
  return res.results.map((r) => r.name);
}

async function indexColumns(index: string): Promise<string[]> {
  const res = await db
    .prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
    .bind(index)
    .all<{ name: string }>();
  return res.results.map((r) => r.name);
}

async function indexSql(index: string): Promise<string | null> {
  const row = await db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?`)
    .bind(index)
    .first<{ sql: string | null }>();
  return row === null ? null : row.sql;
}

describe('migration 0001: tables', () => {
  it('records 0001_init.sql as applied', async () => {
    const res = await db
      .prepare('SELECT name FROM d1_migrations')
      .all<{ name: string }>();
    expect(res.results.map((r) => r.name)).toContain('0001_init.sql');
  });

  it('creates exactly the tables of design 5.1', async () => {
    expect(await userTables()).toEqual([...TABLES]);
  });
});

describe('migration 0001: primary keys', () => {
  const KEYS: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['owner', ['id']],
    ['settings', ['id']],
    ['sessions', ['token_hash']],
    ['callers', ['id']],
    ['calls', ['id']],
    ['rate_limit', ['bucket', 'key_hash', 'window_start']],
    ['usage_daily', ['day']],
    ['greeting_clip', ['id']],
  ];

  it.each(KEYS)('%s has the expected primary key', async (table, expected) => {
    expect(await primaryKey(table)).toEqual([...expected]);
  });
});

describe('migration 0001: indexes', () => {
  const INDEXES: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['sessions_expiry', ['expires_at']],
    ['callers_device', ['device_hash']],
    ['callers_phone', ['phone_hash']],
    ['calls_created', ['created_at', 'id']],
    ['calls_status', ['status', 'last_activity_at']],
    ['calls_device', ['device_hash', 'kind']],
    ['calls_phone', ['phone_hash']],
    ['calls_caller', ['caller_id']],
  ];

  it.each(INDEXES)('%s covers the expected columns', async (name, expected) => {
    expect(await indexColumns(name)).toEqual([...expected]);
  });

  it('orders calls_created newest first', async () => {
    const sql = await indexSql('calls_created');
    expect(sql).not.toBeNull();
    expect(sql).toMatch(/created_at\s+DESC/i);
  });

  it('keeps calls.token_hash unique', async () => {
    const res = await db
      .prepare(`SELECT name FROM pragma_index_list('calls') WHERE "unique" = 1`)
      .all<{ name: string }>();
    const uniques: string[][] = [];
    for (const row of res.results) uniques.push(await indexColumns(row.name));
    expect(uniques).toContainEqual(['token_hash']);
  });
});

describe('migration 0001: CHECK constraints', () => {
  // A baseline row that satisfies every constraint, so a failing insert below
  // can only be failing because of the one value that was changed.
  async function insertCall(
    id: string,
    over: { kind?: string | null; status?: string } = {},
  ): Promise<void> {
    await db
      .prepare(
        `INSERT INTO calls
           (id, created_at, last_activity_at, status, source, page, caller_lang,
            state_json, ctx_json, meta_json, version, dialogue_json, kind)
         VALUES (?, 1, 1, ?, 'call', 'default', 'en', '{}', '{}', '{}', 1, '[]', ?)`,
      )
      .bind(id, over.status ?? 'live', over.kind ?? null)
      .run();
  }

  it('accepts a valid call row', async () => {
    await insertCall('baseline-valid');
    await insertCall('baseline-kind', { kind: 'REAL', status: 'done' });
    const row = await db
      .prepare('SELECT COUNT(*) AS n FROM calls WHERE id LIKE ?')
      .bind('baseline-%')
      .first<{ n: number }>();
    expect(row?.n).toBe(2);
  });

  it("rejects kind = 'MAYBE'", async () => {
    await expect(insertCall('bad-kind', { kind: 'MAYBE' })).rejects.toThrow();
  });

  it("rejects status = 'x'", async () => {
    await expect(insertCall('bad-status', { status: 'x' })).rejects.toThrow();
  });

  it('rejects owner.id = 2', async () => {
    await expect(
      db
        .prepare(
          `INSERT INTO owner (id, pin_hash, pin_salt, pin_iter, link_hash, created_at)
           VALUES (?, x'00', x'00', 1, x'00', 1)`,
        )
        .bind(2)
        .run(),
    ).rejects.toThrow();
  });

  it('accepts owner.id = 1 (so the id = 2 failure is the CHECK)', async () => {
    await db
      .prepare(
        `INSERT INTO owner (id, pin_hash, pin_salt, pin_iter, link_hash, created_at)
         VALUES (?, x'00', x'00', 1, x'00', 1)`,
      )
      .bind(1)
      .run();
    const row = await db
      .prepare('SELECT COUNT(*) AS n FROM owner')
      .first<{ n: number }>();
    expect(row?.n).toBe(1);
  });

  it('rejects settings.id = 2 and greeting_clip.id = 2', async () => {
    await expect(
      db
        .prepare(
          `INSERT INTO settings (id, quiet_json, country_json, updated_at)
           VALUES (?, '{}', '{}', 1)`,
        )
        .bind(2)
        .run(),
    ).rejects.toThrow();
    await expect(
      db
        .prepare(
          `INSERT INTO greeting_clip (id, mime, bytes, created_at)
           VALUES (?, 'audio/webm', x'00', 1)`,
        )
        .bind(2)
        .run(),
    ).rejects.toThrow();
  });

  it('rejects an unknown settings language and caller rule', async () => {
    await expect(
      db
        .prepare(
          `INSERT INTO settings (id, owner_lang, quiet_json, country_json, updated_at)
           VALUES (1, ?, '{}', '{}', 1)`,
        )
        .bind('xx')
        .run(),
    ).rejects.toThrow();
    await expect(
      db
        .prepare(
          `INSERT INTO callers (id, name, rule, created_at) VALUES ('c1', 'Test', ?, 1)`,
        )
        .bind('allow')
        .run(),
    ).rejects.toThrow();
  });
});

describe('migration 0001: column names', () => {
  // US-29.3, `privacy.md`: no audio, raw IP or raw device data. Matching is
  // done on `_`-separated words, so `pin_hash` does not trip on "ip".
  const AUDIO_ALLOW_LIST = new Set(['audio_bytes']);

  it('has no column named after audio, ip or raw data', async () => {
    const offenders: string[] = [];
    for (const table of TABLES) {
      for (const column of await columns(table)) {
        const words = column.toLowerCase().split('_');
        const audio = column.toLowerCase().includes('audio');
        if (audio && !AUDIO_ALLOW_LIST.has(column)) {
          offenders.push(`${table}.${column}`);
        }
        if (words.includes('ip') || words.includes('raw')) {
          offenders.push(`${table}.${column}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it('keeps audio_bytes only as the counter on calls', async () => {
    const holders: string[] = [];
    for (const table of TABLES) {
      if ((await columns(table)).includes('audio_bytes')) holders.push(table);
    }
    expect(holders).toEqual(['calls']);
  });
});
