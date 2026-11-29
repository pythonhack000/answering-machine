// Call context (US-10.2 to 10.7, US-09.4, worker-api design 6.1 and D4).
//
// At call start the Worker resolves everything the core's `StepContext` needs that is not
// time or seed, and stores it as `ctx_json`. Later requests build the context from that
// snapshot, so an owner who edits settings mid-call does not change a call in progress.
// `snapshotAtStart` only reads. It never writes a caller, a call or a settings row.

import { DEFAULT_LIMITS, bound, stripControl } from '../../core';
import type { GreetingSpec, StepContext } from '../../core';
import { resolvePage } from '../../shared/pages';
import { findByDevice } from '../db/callers';
import { deviceFlaggedScam } from '../db/calls';
import type { CtxSnapshot, SettingsRow } from '../db/rows';
import { loadSettings } from '../db/settings';
import { inQuietHours, resolveRule } from '../rules';

export interface StartInput {
  readonly nowMs: number;
  // The raw `?from=` value. It goes through `resolvePage`, so any junk becomes `default`.
  readonly page: unknown;
  // Already HMACed by the route. Null when the caller sent no usable device id.
  readonly deviceHash: Uint8Array | null;
}

// Same bound as the owner's personal greeting in the settings API (US-25.2).
const PERSONAL_GREETING_MAX = 200;

// The owner's own words, spoken as written. Control characters are removed and the text is
// bounded. A line that is empty after cleaning counts as no line at all.
function cleanPersonal(text: string | null): string | null {
  if (text === null) return null;
  const cleaned = bound(stripControl(text), PERSONAL_GREETING_MAX).trim();
  return cleaned === '' ? null : cleaned;
}

/**
 * Resolves the call context at start. Returns `null` when no settings row exists, which
 * means setup has not run (US-08.6). The caller row matches by device hash only, because
 * the number is unknown at call start (US-10.2).
 */
export async function snapshotAtStart(
  db: D1Database,
  input: StartInput,
): Promise<CtxSnapshot | null> {
  const settings = await loadSettings(db);
  if (settings === null) return null;

  const caller = input.deviceHash === null ? null : await findByDevice(db, input.deviceHash);

  // `resolveRule` reads only `default_rule`. The other columns are filled so the value
  // has the full row type without a cast.
  const settingsRow: SettingsRow = {
    id: 1,
    owner_lang: settings.ownerLang,
    default_rule: settings.defaultRule,
    haunt_enabled: settings.hauntEnabled ? 1 : 0,
    quiet_json: '',
    country_json: '',
    updated_at: 0,
  };

  const page = resolvePage(input.page);
  const personal = caller === null ? null : cleanPersonal(caller.personal_greeting);
  // A personal line is for that caller only, so it wins over the page greeting.
  // The core key is always `greeting`. The client resolves the page text from PAGES.
  const greeting: GreetingSpec =
    personal !== null
      ? { kind: 'personal', text: personal }
      : { kind: page === 'default' ? 'standard' : 'page', key: 'greeting' };

  const flagged =
    input.deviceHash === null ? false : await deviceFlaggedScam(db, input.deviceHash);

  return {
    rule: resolveRule(caller, settingsRow, input.nowMs),
    quietHours: inQuietHours(input.nowMs, settings.quietHours),
    hauntEnabled:
      caller !== null && caller.haunt_enabled !== null
        ? caller.haunt_enabled !== 0
        : settings.hauntEnabled,
    deviceFlaggedScam: flagged,
    greeting,
    numberConfig: { defaultCountry: settings.defaultCountry },
  };
}

/** The per-request context. `nowMs` and `seed` are passed through unchanged. */
export function buildStepContext(snapshot: CtxSnapshot, nowMs: number, seed: number): StepContext {
  return {
    nowMs,
    seed,
    rule: snapshot.rule,
    quietHours: snapshot.quietHours,
    haunt: { enabled: snapshot.hauntEnabled },
    deviceFlaggedScam: snapshot.deviceFlaggedScam,
    greeting: snapshot.greeting,
    numberConfig: snapshot.numberConfig,
    limits: DEFAULT_LIMITS,
  };
}

/** Four random bytes as an unsigned 32-bit integer (big-endian). */
export function seedFromRandom(random: (n: number) => Uint8Array): number {
  const b = random(4);
  const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = b;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}
