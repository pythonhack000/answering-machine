// Owner settings: read and write the singleton settings row (US-26, worker-api design 4.2).
// Handlers take a `ParsedRequest` and `Deps`. The router has already checked the session and
// parsed the JSON body. No model, no salts and no ASSETS are used here.
//
// `retentionDays` and `hasGreetingClip` are read-only. They are added to every response
// and a body that carries either one is rejected, so a client can never believe it changed them.

import { RETENTION_DAYS } from '../../shared/retention';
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

export async function handlePutSettings(req: ParsedRequest, deps: Deps): Promise<Response> {
  if (sendsReadOnlyClipFlag(req.body)) return apiError('bad_request');
  const body = validatePutSettings(req.body);
  if (!body.ok) return apiError(body.error);

  if ((await loadSettings(deps.db)) === null) return apiError('internal');
  await saveSettings(deps.db, body.value, deps.now());

  const settings = await readSettings(deps);
  if (settings === null) return apiError('internal');
  return json(settings);
}
