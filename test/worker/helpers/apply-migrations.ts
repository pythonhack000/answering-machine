// Setup file for the `worker` Vitest project (W04 lists it in `setupFiles`).
//
// It runs inside the Workers runtime before every test file and applies the
// files in `migrations/` to the D1 binding `DB`, so each file starts on the
// real schema (US-29.4).
//
// `readD1Migrations` reads the disk, so it can only run in Node. W04 calls it
// in `vitest.config.ts` on `migrations/` and passes the result in as the
// binding `TEST_MIGRATIONS`. This file reads that binding and applies it with
// `applyD1Migrations`. Together they read every file in `migrations/` and apply
// each one.
//
// Each test file gets its own isolated storage, so every file begins with an
// empty database. `applyD1Migrations` records what it applied in
// `d1_migrations`, so a second call in the same file does nothing.

// The tsconfig `types` list names only workers-types, so `cloudflare:test` has
// no declaration unless this file pulls in the pool's ambient types itself.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { applyD1Migrations } from 'cloudflare:test';
import type { D1Migration } from 'cloudflare:test';
import { env } from 'cloudflare:workers';

interface MigrationEnv {
  readonly DB: D1Database;
  readonly TEST_MIGRATIONS: D1Migration[];
}

function isMigrationEnv(value: unknown): value is MigrationEnv {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { DB?: unknown; TEST_MIGRATIONS?: unknown };
  return (
    typeof v.DB === 'object' &&
    v.DB !== null &&
    Array.isArray(v.TEST_MIGRATIONS)
  );
}

const testEnv: unknown = env;
if (!isMigrationEnv(testEnv)) {
  // Programmer error: the project config is missing the `DB` or `TEST_MIGRATIONS` binding.
  throw new Error(
    'apply-migrations: the worker project must bind DB and TEST_MIGRATIONS (see vitest.config.ts, W04).',
  );
}

await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
