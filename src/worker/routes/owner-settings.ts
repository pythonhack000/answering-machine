// Owner settings: read and write the singleton settings row (US-26, worker-api design 4.2).
// Handlers take a `ParsedRequest` and `Deps`. The router has already checked the session and
// parsed the JSON body. No model, no salts and no ASSETS are used here.
//
// `retentionDays` and `hasGreetingClip` are read-only. They are added to every response
// and a body that carries either one is rejected, so a client can never believe it changed them.

import type { Lang } from '../../core';
import { RETENTION_DAYS } from '../../shared/retention';
import { utcDay } from '../budget';
import { translateBrief } from '../call/rebrief';
import { readBudget } from '../db/usage';
import { parseBrief } from '../db/rows';
import type { PutSettingsRequest, Settings } from '../../shared/api';
import { hasClip } from '../db/clip';
import { loadSettings, saveSettings } from '../db/settings';
import type { Deps } from '../env';
import { apiError, json } from '../http';
import type { ParsedRequest } from '../router';
import { validatePutSettings } from '../validate';

async function readSettings(deps: Deps): Promise<Settings | null> {
  const row: PutSettingsRequest | null = await loadSettings(deps.db);
  if (row === null) return null;
  return {
    ownerLang: row.ownerLang,
    defaultRule: row.defaultRule,
    hauntEnabled: row.hauntEnabled,
    quietHours: row.quietHours,
    defaultCountry: row.defaultCountry,
    retentionDays: RETENTION_DAYS,
    hasGreetingClip: await hasClip(deps.db),
  };
}

export async function handleGetSettings(_req: ParsedRequest, deps: Deps): Promise<Response> {
  const settings = await readSettings(deps);
  // No row means setup has not run. That is a server state, not a client mistake.
  if (settings === null) return apiError('internal');
  return json(settings);
}

// Own property only, so a prototype key never counts and `null` or `false` still does.
function sendsReadOnlyClipFlag(body: unknown): boolean {
  return typeof body === 'object' && body !== null && Object.prototype.hasOwnProperty.call(body, 'hasGreetingClip');
}

// Most recent done calls shown on the deck first. Older slips are still translated on open
// (`handleGetTrack`), so the pass only covers what the owner sees right away.
const REBRIEF_PASS_LIMIT = 20;

// One at a time, newest first. `translateBrief` returns its input on any failure, including
// a spent budget, so the budget is read before each call and again after an unchanged result.
// The first refusal ends the pass. Other failures skip that call and go on.
async function rebriefRecent(deps: Deps, toLang: Lang): Promise<void> {
  const rows = await deps.db
    .prepare(
      `SELECT id, brief_json FROM calls
        WHERE status = 'done' AND brief_json IS NOT NULL
          AND json_extract(brief_json, '$.ownerLang') != ?
        ORDER BY created_at DESC, id DESC LIMIT ?`,
    )
    .bind(toLang, REBRIEF_PASS_LIMIT)
    .all<{ id: string; brief_json: string }>();

  const spent = async (): Promise<boolean> =>
    (await readBudget(deps.db, utcDay(deps.now()))).state === 'spent';

  for (const row of rows.results) {
    if (await spent()) return;
    const stored = parseBrief(row.brief_json);
    if (!stored.ok) continue;
    const translated = await translateBrief(deps, stored.value, toLang);
    if (translated.ownerLang === stored.value.ownerLang) {
      if (await spent()) return;
      continue;
    }
    // The old brief_json in the WHERE clause keeps a concurrent write from being overwritten.
    await deps.db
      .prepare('UPDATE calls SET brief_json = ? WHERE id = ? AND brief_json = ?')
      .bind(JSON.stringify(translated), row.id, row.brief_json)
      .run();
  }
}

export async function handlePutSettings(req: ParsedRequest, deps: Deps): Promise<Response> {
  if (sendsReadOnlyClipFlag(req.body)) return apiError('bad_request');
  const body = validatePutSettings(req.body);
  if (!body.ok) return apiError(body.error);

  const before = await loadSettings(deps.db);
  if (before === null) return apiError('internal');
  await saveSettings(deps.db, body.value, deps.now());

  // The response must not wait for the model, so the pass runs after it is sent.
  if (before.ownerLang !== body.value.ownerLang) {
    deps.waitUntil(rebriefRecent(deps, body.value.ownerLang).catch(() => undefined));
  }

  const settings = await readSettings(deps);
  if (settings === null) return apiError('internal');
  return json(settings);
}
