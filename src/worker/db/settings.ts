// The `settings` singleton row (`id = 1`): US-26, worker-api design 5.1 and 7.
// All SQL is `prepare().bind()`. The clock comes in as an argument, so this module
// never reads `Date.now()`.
//
// `loadSettings` returns the writable part of `Settings` (`PutSettingsRequest`). The
// read-only `retentionDays` and `hasGreetingClip` are added by the route.

import type { CountryConfig } from '../../core';
import type { PutSettingsRequest, QuietHours } from '../../shared/api';
import type { SettingsRow } from './rows';

// Setup defaults (design 7): quiet hours off, UTC until the owner sets a zone,
// +992 with nine digits and no trunk prefix.
const DEFAULT_QUIET: QuietHours = { enabled: false, start: '22:00', end: '07:00', tz: 'UTC' };
const DEFAULT_COUNTRY: CountryConfig = {
  callingCode: '992',
  nationalLength: [9],
  trunkPrefix: null,
};

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

// A column that was edited by hand or by an older build falls back to the
// default instead of breaking every settings read.
function readQuiet(json: string): QuietHours {
  const x = parseJson(json);
  if (
    isRecord(x) &&
    typeof x['enabled'] === 'boolean' &&
    typeof x['start'] === 'string' &&
    typeof x['end'] === 'string' &&
    typeof x['tz'] === 'string'
  ) {
    return { enabled: x['enabled'], start: x['start'], end: x['end'], tz: x['tz'] };
  }
  return DEFAULT_QUIET;
}

function readCountry(json: string): CountryConfig {
  const x = parseJson(json);
  if (isRecord(x)) {
    const lengths = x['nationalLength'];
    const trunk = x['trunkPrefix'];
    if (
      typeof x['callingCode'] === 'string' &&
      Array.isArray(lengths) &&
      lengths.every((n): n is number => typeof n === 'number' && Number.isSafeInteger(n)) &&
      (trunk === null || typeof trunk === 'string')
    ) {
      return { callingCode: x['callingCode'], nationalLength: lengths, trunkPrefix: trunk };
    }
  }
  return DEFAULT_COUNTRY;
}

function quietJson(q: QuietHours): string {
  return JSON.stringify({ enabled: q.enabled, start: q.start, end: q.end, tz: q.tz });
}

function countryJson(c: CountryConfig): string {
  return JSON.stringify({
    callingCode: c.callingCode,
    nationalLength: [...c.nationalLength],
    trunkPrefix: c.trunkPrefix,
  });
}

/** Creates the settings row with the setup defaults. A no-op when the row exists. */
export async function insertDefaults(db: D1Database, nowMs: number): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO settings
         (id, owner_lang, default_rule, haunt_enabled, quiet_json, country_json, updated_at)
       VALUES (1, 'en', 'answer', 1, ?, ?, ?)`,
    )
    .bind(quietJson(DEFAULT_QUIET), countryJson(DEFAULT_COUNTRY), nowMs)
    .run();
}

/** Reads the settings row, or `null` when setup has not run. Creates nothing. */
export async function loadSettings(db: D1Database): Promise<PutSettingsRequest | null> {
  const row = await db
    .prepare(
      `SELECT id, owner_lang, default_rule, haunt_enabled, quiet_json, country_json, updated_at
         FROM settings WHERE id = 1`,
    )
    .first<SettingsRow>();
  if (row === null) return null;
  return {
    ownerLang: row.owner_lang,
    defaultRule: row.default_rule,
    hauntEnabled: row.haunt_enabled !== 0,
    quietHours: readQuiet(row.quiet_json),
    defaultCountry: readCountry(row.country_json),
  };
}

/** Overwrites every writable field of the existing row and stamps `updated_at`. */
export async function saveSettings(
  db: D1Database,
  settings: PutSettingsRequest,
  nowMs: number,
): Promise<void> {
  await db
    .prepare(
      `UPDATE settings
          SET owner_lang = ?, default_rule = ?, haunt_enabled = ?,
              quiet_json = ?, country_json = ?, updated_at = ?
        WHERE id = 1`,
    )
    .bind(
      settings.ownerLang,
      settings.defaultRule,
      settings.hauntEnabled ? 1 : 0,
      quietJson(settings.quietHours),
      countryJson(settings.defaultCountry),
      nowMs,
    )
    .run();
}
