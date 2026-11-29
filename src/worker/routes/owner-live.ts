// Live view for the deck: calls in progress and the Haunt counter (US-28, worker-api design
// 4.2 and 6.9).
//
// Read only. The route makes no model call, writes no row and ignores query parameters. The
// clock is read once, so `serverNowMs` is the same on the envelope and on every `live` object.
// `hauntMs` is computed by `toSummary` from `haunt_started_at` and that one clock value, and
// the core caps it. Nothing here reaches a caller (US-28.3).

import type { Lang } from '../../core';
import type { LiveResponse } from '../../shared/api';
import { liveCalls } from '../db/calls-query';
import { loadSettings } from '../db/settings';
import { toSummary } from '../db/tracks';
import type { Deps } from '../env';
import { json } from '../http';
import type { ParsedRequest } from '../router';

async function ownerLang(deps: Deps): Promise<Lang> {
  const settings = await loadSettings(deps.db);
  return settings === null ? 'en' : settings.ownerLang;
}

export async function handleLive(_req: ParsedRequest, deps: Deps): Promise<Response> {
  const serverNowMs = deps.now();
  const rows = await liveCalls(deps.db);
  const lang = await ownerLang(deps);
  const body: LiveResponse = {
    serverNowMs,
    calls: rows.map((row) => toSummary(row, serverNowMs, lang)),
  };
  return json(body);
}
