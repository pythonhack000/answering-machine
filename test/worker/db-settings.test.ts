// @project worker
// W56 (US-26, design 7 setup defaults, design 5.1). Red until W57 adds
// `src/worker/db/settings.ts`.
//
// Pins the shape of `db/settings.ts` (W57). `settings` is a singleton table
// (`id = 1`). The functions take the clock value as an argument, so the module
// never reads `Date.now()`:
//
//   insertDefaults(db: D1Database, nowMs: number): Promise<void>
//   loadSettings(db: D1Database): Promise<PutSettingsRequest | null>
//   saveSettings(db: D1Database, settings: PutSettingsRequest, nowMs: number): Promise<void>
//
// `PutSettingsRequest` is `Settings` without the read-only `retentionDays` and
// `hasGreetingClip` (`src/shared/api.ts`). The first two come from the row, the
// clip flag from `greeting_clip` in the route (W117), not from this module.
// `loadSettings` returns `null` when no row exists (setup has not run).
//
// Setup defaults (design 7): `ownerLang` en, `defaultRule` answer,
// `hauntEnabled` true, quiet hours off with `tz` UTC, country `992`, nine
// digits, no trunk prefix.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  insertDefaults,
  loadSettings,
  saveSettings,
} from '../../src/worker/db/settings';
import type { PutSettingsRequest } from '../../src/shared/api';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('db-settings.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const T1 = T0 + 60_000;

interface RawRow {
  id: number;
  owner_lang: string;
  default_rule: string;
  haunt_enabled: number;
  quiet_json: string;
  country_json: string;
  updated_at: number;
}

async function rawRow(): Promise<RawRow | null> {
  return db
    .prepare(
      'SELECT id, owner_lang, default_rule, haunt_enabled, quiet_json, country_json, updated_at FROM settings WHERE id = 1',
    )
    .first<RawRow>();
}

async function rowCount(): Promise<number> {
  const r = await db
    .prepare('SELECT COUNT(*) AS n FROM settings')
    .first<{ n: number }>();
  return r?.n ?? -1;
}

const CUSTOM: PutSettingsRequest = {
  ownerLang: 'ru',
  defaultRule: 'haunt',
  hauntEnabled: false,
  quietHours: { enabled: true, start: '22:30', end: '07:15', tz: 'Asia/Dushanbe' },
  defaultCountry: { callingCode: '44', nationalLength: [10, 9], trunkPrefix: '0' },
};

beforeEach(async () => {
  await db.prepare('DELETE FROM settings').run();
});

describe('loadSettings', () => {
  it('returns null when no row exists', async () => {
    expect(await rowCount()).toBe(0);

    expect(await loadSettings(db)).toBeNull();
  });

  it('does not create a row when it reads a missing one', async () => {
    await loadSettings(db);

    expect(await rowCount()).toBe(0);
  });

  it('returns null again after the row is removed', async () => {
    await insertDefaults(db, T0);
    expect(await loadSettings(db)).not.toBeNull();

    await db.prepare('DELETE FROM settings').run();

    expect(await loadSettings(db)).toBeNull();
  });
});

describe('insertDefaults', () => {
  it('makes the single settings row', async () => {
    await insertDefaults(db, T0);

    expect(await rowCount()).toBe(1);
    expect((await rawRow())?.id).toBe(1);
  });

  it('stores the setup defaults of design 7', async () => {
    await insertDefaults(db, T0);

    const s = await loadSettings(db);
    expect(s).not.toBeNull();
    expect(s?.ownerLang).toBe('en');
    expect(s?.defaultRule).toBe('answer');
    expect(s?.hauntEnabled).toBe(true);
    expect(s?.quietHours.enabled).toBe(false);
    expect(s?.quietHours.tz).toBe('UTC');
    expect(s?.defaultCountry).toEqual({
      callingCode: '992',
      nationalLength: [9],
      trunkPrefix: null,
    });
  });

  it('keeps the quiet-hours times as HH:MM strings', async () => {
    await insertDefaults(db, T0);

    const q = (await loadSettings(db))?.quietHours;
    expect(q?.start).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
    expect(q?.end).toMatch(/^([01]\d|2[0-3]):[0-5]\d$/);
  });

  it('stamps updated_at with the clock it was given', async () => {
    await insertDefaults(db, T0);

    expect((await rawRow())?.updated_at).toBe(T0);
  });

  it('returns only the writable settings fields', async () => {
    await insertDefaults(db, T0);

    const s = await loadSettings(db);
    expect(Object.keys(s ?? {}).sort()).toEqual([
      'defaultCountry',
      'defaultRule',
      'hauntEnabled',
      'ownerLang',
      'quietHours',
    ]);
  });
});

describe('saveSettings', () => {
  it('round-trips every writable field', async () => {
    await insertDefaults(db, T0);

    await saveSettings(db, CUSTOM, T1);

    expect(await loadSettings(db)).toEqual(CUSTOM);
  });

  it('round-trips quiet hours that cross midnight, with the zone', async () => {
    await insertDefaults(db, T0);
    const quietHours = {
      enabled: true,
      start: '23:00',
      end: '06:45',
      tz: 'Europe/London',
    };

    await saveSettings(db, { ...CUSTOM, quietHours }, T1);

    expect((await loadSettings(db))?.quietHours).toEqual(quietHours);
  });

  it('round-trips the country, including several national lengths and a trunk prefix', async () => {
    await insertDefaults(db, T0);
    const defaultCountry = {
      callingCode: '7',
      nationalLength: [10],
      trunkPrefix: '8',
    };

    await saveSettings(db, { ...CUSTOM, defaultCountry }, T1);

    expect((await loadSettings(db))?.defaultCountry).toEqual(defaultCountry);
  });

  it('round-trips a country with no trunk prefix as null', async () => {
    await insertDefaults(db, T0);
    await saveSettings(db, CUSTOM, T1);

    const defaultCountry = {
      callingCode: '992',
      nationalLength: [9],
      trunkPrefix: null,
    };
    await saveSettings(db, { ...CUSTOM, defaultCountry }, T1 + 1);

    expect((await loadSettings(db))?.defaultCountry).toEqual(defaultCountry);
  });

  it('round-trips the haunt flag both ways', async () => {
    await insertDefaults(db, T0);

    await saveSettings(db, { ...CUSTOM, hauntEnabled: false }, T1);
    expect((await loadSettings(db))?.hauntEnabled).toBe(false);

    await saveSettings(db, { ...CUSTOM, hauntEnabled: true }, T1 + 1);
    expect((await loadSettings(db))?.hauntEnabled).toBe(true);
  });

  it('round-trips each owner language and each default rule', async () => {
    await insertDefaults(db, T0);

    for (const ownerLang of ['en', 'ru', 'tg'] as const) {
      await saveSettings(db, { ...CUSTOM, ownerLang }, T1);
      expect((await loadSettings(db))?.ownerLang).toBe(ownerLang);
    }
    for (const defaultRule of ['answer', 'ignore', 'haunt'] as const) {
      await saveSettings(db, { ...CUSTOM, defaultRule }, T1);
      expect((await loadSettings(db))?.defaultRule).toBe(defaultRule);
    }
  });

  it('changes updated_at to the new clock value', async () => {
    await insertDefaults(db, T0);
    expect((await rawRow())?.updated_at).toBe(T0);

    await saveSettings(db, CUSTOM, T1);

    expect((await rawRow())?.updated_at).toBe(T1);
  });

  it('keeps one row after several saves', async () => {
    await insertDefaults(db, T0);

    await saveSettings(db, CUSTOM, T1);
    await saveSettings(db, { ...CUSTOM, ownerLang: 'tg' }, T1 + 1);

    expect(await rowCount()).toBe(1);
    expect((await rawRow())?.id).toBe(1);
  });

  it('keeps the last save when two follow each other', async () => {
    await insertDefaults(db, T0);

    await saveSettings(db, CUSTOM, T1);
    const later: PutSettingsRequest = { ...CUSTOM, ownerLang: 'en', defaultRule: 'ignore' };
    await saveSettings(db, later, T1 + 1);

    expect(await loadSettings(db)).toEqual(later);
  });

  it('does not store a value that was bound as SQL text', async () => {
    await insertDefaults(db, T0);
    const tz = "Asia/Dushanbe'); DROP TABLE settings; --";

    await saveSettings(db, { ...CUSTOM, quietHours: { ...CUSTOM.quietHours, tz } }, T1);

    // The table is still there and the odd string is kept as plain data.
    expect(await rowCount()).toBe(1);
    expect((await loadSettings(db))?.quietHours.tz).toBe(tz);
  });
});
