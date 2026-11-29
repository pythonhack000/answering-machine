// @project worker
// W80 (US-10.2 to 10.7, US-09.4, worker-api design 6.1 and D4). Red until W81 adds
// `src/worker/call/context.ts`.
//
// Pins the shape of `call/context.ts` (W81). The module resolves, once at call start,
// everything the core's `StepContext` needs that is not time or seed, and builds the
// per-request context from that snapshot:
//
//   interface StartInput {
//     readonly nowMs: number;
//     readonly page: unknown;                    // the raw `?from=` value, run through resolvePage
//     readonly deviceHash: Uint8Array | null;    // already HMACed by the route, null when no deviceId
//   }
//   snapshotAtStart(db: D1Database, input: StartInput): Promise<CtxSnapshot | null>
//   buildStepContext(snapshot: CtxSnapshot, nowMs: number, seed: number): StepContext
//   seedFromRandom(random: (n: number) => Uint8Array): number
//
// `snapshotAtStart` returns `null` when no settings row exists (no owner yet, US-08.6). It
// reads only: it never writes a caller, a call or a settings row. The caller row matches by
// device hash only (US-10.2). The number is unknown at call start.
//
// Greeting (US-09.4, design O-4): the core key is always `greeting`. `standard` for the
// default page, `page` for `page100` (the client resolves the text from PAGES), and
// `personal` with the owner's own words when the matched caller row has a personal greeting.
// A personal line wins over the page greeting, because it is for that caller only.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../../src/core';
import type { CtxSnapshot } from '../../src/worker/db/rows';
import { parseCtx } from '../../src/worker/db/rows';
import { createCaller } from '../../src/worker/db/callers';
import type { NewCaller } from '../../src/worker/db/callers';
import { deleteCall, insertCall } from '../../src/worker/db/calls';
import { insertDefaults, loadSettings, saveSettings } from '../../src/worker/db/settings';
import {
  buildStepContext,
  seedFromRandom,
  snapshotAtStart,
} from '../../src/worker/call/context';
import type { PutSettingsRequest } from '../../src/shared/api';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('context.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants. 2026-11-15 12:00 UTC is 17:00 in Asia/Dushanbe (UTC+5, no DST).
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const HOUR = 3_600_000;

// Invented byte values. They are not real hashes.
function bytes(fill: number, length = 32): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

const DEVICE_A = bytes(0xa1);
const DEVICE_B = bytes(0xb2);
const PHONE_A = bytes(0xc3);

let nextId = 0;
function id22(prefix: string): string {
  nextId += 1;
  return `${prefix}${String(nextId).padStart(22 - prefix.length, '0')}`;
}

async function setSettings(patch: Partial<PutSettingsRequest>): Promise<void> {
  const current = await loadSettings(db);
  if (current === null) throw new Error('context.test: settings row is missing');
  await saveSettings(db, { ...current, ...patch }, T0);
}

async function addCaller(overrides: Partial<NewCaller> = {}): Promise<string> {
  const id = id22('caller');
  await createCaller(
    db,
    {
      id,
      name: 'Aziz',
      deviceHash: DEVICE_A,
      phoneHash: null,
      rule: 'answer',
      snoozeUntilMs: null,
      personalGreeting: null,
      hauntEnabled: null,
      ...overrides,
    },
    T0 - 1_000,
  );
  return id;
}

// A finished call from a device, so `deviceFlaggedScam` has rows to look at.
async function addCallRow(
  deviceHash: Uint8Array | null,
  kind: 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED' | null,
): Promise<string> {
  const id = id22('call');
  await insertCall(
    db,
    {
      id,
      tokenHash: bytes(0x40 + (nextId % 100)),
      page: 'default',
      callerLang: 'en',
      stateJson: '{}',
      ctxJson: '{}',
      metaJson: '{}',
      dialogueJson: '[]',
      deviceHash,
    },
    T0 - 5_000,
  );
  if (kind !== null) {
    await db.prepare('UPDATE calls SET kind = ? WHERE id = ?').bind(kind, id).run();
  }
  return id;
}

async function count(table: 'calls' | 'callers' | 'settings'): Promise<number> {
  const r = await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return r?.n ?? -1;
}

async function mustSnapshot(
  overrides: Partial<{ nowMs: number; page: unknown; deviceHash: Uint8Array | null }> = {},
): Promise<CtxSnapshot> {
  const snap = await snapshotAtStart(db, {
    nowMs: T0,
    page: undefined,
    deviceHash: DEVICE_A,
    ...overrides,
  });
  if (snap === null) throw new Error('context.test: expected a snapshot');
  return snap;
}

beforeEach(async () => {
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
  await db.prepare('DELETE FROM settings').run();
  await insertDefaults(db, T0 - 10_000);
});

describe('snapshotAtStart: no owner', () => {
  it('returns null when there is no settings row', async () => {
    await db.prepare('DELETE FROM settings').run();
    const snap = await snapshotAtStart(db, { nowMs: T0, page: undefined, deviceHash: DEVICE_A });
    expect(snap).toBeNull();
  });
});

describe('snapshotAtStart: defaults for an unknown caller', () => {
  it('uses the setup defaults', async () => {
    const snap = await mustSnapshot();
    expect(snap).toEqual({
      rule: 'answer',
      quietHours: false,
      hauntEnabled: true,
      deviceFlaggedScam: false,
      greeting: { kind: 'standard', key: 'greeting' },
      numberConfig: {
        defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
      },
    });
  });

  it('takes the rule from the owner default rule', async () => {
    await setSettings({ defaultRule: 'ignore' });
    expect((await mustSnapshot()).rule).toBe('ignore');
    await setSettings({ defaultRule: 'haunt' });
    expect((await mustSnapshot()).rule).toBe('haunt');
  });

  it('treats a caller with no device hash as unknown', async () => {
    await addCaller({ rule: 'never' });
    const snap = await mustSnapshot({ deviceHash: null });
    expect(snap.rule).toBe('answer');
    expect(snap.greeting).toEqual({ kind: 'standard', key: 'greeting' });
  });

  it('does not match a caller row that has only a number hash', async () => {
    await addCaller({ deviceHash: null, phoneHash: PHONE_A, rule: 'never' });
    const snap = await mustSnapshot();
    expect(snap.rule).toBe('answer');
  });

  it('does not match a caller with another device hash', async () => {
    await addCaller({ deviceHash: DEVICE_B, rule: 'never' });
    expect((await mustSnapshot()).rule).toBe('answer');
  });
});

describe('snapshotAtStart: caller rule (US-10.1, US-10.2)', () => {
  it.each(['answer', 'ignore', 'haunt', 'never'] as const)(
    'a matched caller with rule %s gives that rule',
    async (rule) => {
      await setSettings({ defaultRule: 'answer' });
      await addCaller({ rule });
      expect((await mustSnapshot()).rule).toBe(rule);
    },
  );

  it('a snooze in the future stays not_now', async () => {
    await addCaller({ rule: 'not_now', snoozeUntilMs: T0 + HOUR });
    expect((await mustSnapshot()).rule).toBe('not_now');
  });

  it('a snooze that ends one millisecond ahead still applies', async () => {
    await addCaller({ rule: 'not_now', snoozeUntilMs: T0 + 1 });
    expect((await mustSnapshot()).rule).toBe('not_now');
  });

  it('a snooze that ends exactly now falls back to the owner default', async () => {
    await setSettings({ defaultRule: 'haunt' });
    await addCaller({ rule: 'not_now', snoozeUntilMs: T0 });
    expect((await mustSnapshot()).rule).toBe('haunt');
  });

  it('a snooze in the past falls back to the owner default and leaves the row alone', async () => {
    await setSettings({ defaultRule: 'ignore' });
    const id = await addCaller({ rule: 'not_now', snoozeUntilMs: T0 - HOUR });
    expect((await mustSnapshot()).rule).toBe('ignore');
    const row = await db
      .prepare('SELECT rule, snooze_until FROM callers WHERE id = ?')
      .bind(id)
      .first<{ rule: string; snooze_until: number | null }>();
    expect(row).toEqual({ rule: 'not_now', snooze_until: T0 - HOUR });
  });

  it('not_now with no end time means until cleared', async () => {
    await addCaller({ rule: 'not_now', snoozeUntilMs: null });
    expect((await mustSnapshot({ nowMs: T0 + 400 * 24 * HOUR })).rule).toBe('not_now');
  });

  it('uses the nowMs it was given, not the clock', async () => {
    await setSettings({ defaultRule: 'answer' });
    await addCaller({ rule: 'not_now', snoozeUntilMs: T0 + HOUR });
    expect((await mustSnapshot({ nowMs: T0 })).rule).toBe('not_now');
    expect((await mustSnapshot({ nowMs: T0 + 2 * HOUR })).rule).toBe('answer');
  });

  it('never and ignore are not turned into answer by the default rule', async () => {
    await setSettings({ defaultRule: 'answer' });
    await addCaller({ rule: 'never' });
    expect((await mustSnapshot()).rule).toBe('never');
  });
});

describe('snapshotAtStart: quiet hours (US-10.3)', () => {
  const quiet = { enabled: true, start: '22:00', end: '07:00', tz: 'Asia/Dushanbe' };

  it('is true inside a range that crosses midnight, in the owner zone', async () => {
    await setSettings({ quietHours: quiet });
    // 20:00 UTC is 01:00 in Dushanbe.
    const snap = await mustSnapshot({ nowMs: Date.UTC(2026, 10, 15, 20, 0, 0) });
    expect(snap.quietHours).toBe(true);
  });

  it('is false outside the range', async () => {
    await setSettings({ quietHours: quiet });
    // 10:00 UTC is 15:00 in Dushanbe.
    const snap = await mustSnapshot({ nowMs: Date.UTC(2026, 10, 15, 10, 0, 0) });
    expect(snap.quietHours).toBe(false);
  });

  it('is false when quiet hours are disabled, even inside the range', async () => {
    await setSettings({ quietHours: { ...quiet, enabled: false } });
    const snap = await mustSnapshot({ nowMs: Date.UTC(2026, 10, 15, 20, 0, 0) });
    expect(snap.quietHours).toBe(false);
  });

  it('follows the zone, not UTC', async () => {
    await setSettings({ quietHours: { enabled: true, start: '01:00', end: '02:00', tz: 'Asia/Dushanbe' } });
    // 20:30 UTC is 01:30 in Dushanbe, 20:30 in UTC.
    const snap = await mustSnapshot({ nowMs: Date.UTC(2026, 10, 15, 20, 30, 0) });
    expect(snap.quietHours).toBe(true);
  });
});

describe('snapshotAtStart: Haunt policy (US-10.4)', () => {
  it('follows the settings when there is no caller', async () => {
    await setSettings({ hauntEnabled: false });
    expect((await mustSnapshot()).hauntEnabled).toBe(false);
    await setSettings({ hauntEnabled: true });
    expect((await mustSnapshot()).hauntEnabled).toBe(true);
  });

  it('follows the settings when the caller row has no preference', async () => {
    await addCaller({ hauntEnabled: null });
    await setSettings({ hauntEnabled: false });
    expect((await mustSnapshot()).hauntEnabled).toBe(false);
  });

  it('the caller row wins when it says yes and the settings say no', async () => {
    await addCaller({ hauntEnabled: true });
    await setSettings({ hauntEnabled: false });
    expect((await mustSnapshot()).hauntEnabled).toBe(true);
  });

  it('the caller row wins when it says no and the settings say yes', async () => {
    await addCaller({ hauntEnabled: false });
    await setSettings({ hauntEnabled: true });
    expect((await mustSnapshot()).hauntEnabled).toBe(false);
  });
});

describe('snapshotAtStart: device flag (US-10.5)', () => {
  it('is false when the device has no calls', async () => {
    expect((await mustSnapshot()).deviceFlaggedScam).toBe(false);
  });

  it('is true while a SCAM row from the same device exists', async () => {
    await addCallRow(DEVICE_A, 'SCAM');
    expect((await mustSnapshot()).deviceFlaggedScam).toBe(true);
  });

  it('is false for a REAL, SALES, UNCLASSIFIED or unclassified row', async () => {
    await addCallRow(DEVICE_A, 'REAL');
    await addCallRow(DEVICE_A, 'SALES');
    await addCallRow(DEVICE_A, 'UNCLASSIFIED');
    await addCallRow(DEVICE_A, null);
    expect((await mustSnapshot()).deviceFlaggedScam).toBe(false);
  });

  it('is false when the SCAM row belongs to another device', async () => {
    await addCallRow(DEVICE_B, 'SCAM');
    expect((await mustSnapshot()).deviceFlaggedScam).toBe(false);
  });

  it('ends with the last SCAM row', async () => {
    const first = await addCallRow(DEVICE_A, 'SCAM');
    const second = await addCallRow(DEVICE_A, 'SCAM');
    await deleteCall(db, first);
    expect((await mustSnapshot()).deviceFlaggedScam).toBe(true);
    await deleteCall(db, second);
    expect((await mustSnapshot()).deviceFlaggedScam).toBe(false);
  });

  it('is false when no device hash was sent', async () => {
    await addCallRow(null, 'SCAM');
    expect((await mustSnapshot({ deviceHash: null })).deviceFlaggedScam).toBe(false);
  });
});

describe('snapshotAtStart: greeting (US-09.4, US-10.7)', () => {
  it('is the standard greeting for the default page', async () => {
    expect((await mustSnapshot({ page: 'default' })).greeting).toEqual({
      kind: 'standard',
      key: 'greeting',
    });
  });

  it('is the page greeting for page100, with the core key', async () => {
    expect((await mustSnapshot({ page: 'page100' })).greeting).toEqual({
      kind: 'page',
      key: 'greeting',
    });
  });

  it.each([undefined, null, '', 'PAGE100', 'page 100', '__proto__', 'constructor', 42])(
    'an unknown page %j becomes the standard greeting without an error',
    async (page) => {
      expect((await mustSnapshot({ page })).greeting).toEqual({ kind: 'standard', key: 'greeting' });
    },
  );

  it('is the owner personal line for a matched caller, as written', async () => {
    await addCaller({ personalGreeting: "Mom, I'm in class, I'll call after four." });
    expect((await mustSnapshot()).greeting).toEqual({
      kind: 'personal',
      text: "Mom, I'm in class, I'll call after four.",
    });
  });

  it('a personal line wins over the page100 greeting', async () => {
    await addCaller({ personalGreeting: 'Hello Aziz.' });
    expect((await mustSnapshot({ page: 'page100' })).greeting).toEqual({
      kind: 'personal',
      text: 'Hello Aziz.',
    });
  });

  it('strips control characters from the personal line', async () => {
    await addCaller({ personalGreeting: 'Hello\u0000 Aziz\u0007.' });
    const greeting = (await mustSnapshot()).greeting;
    expect(greeting.kind).toBe('personal');
    if (greeting.kind === 'personal') {
      expect(greeting.text).toBe('Hello Aziz.');
      // eslint-disable-next-line no-control-regex
      expect(/[\u0000-\u001f\u007f]/.test(greeting.text)).toBe(false);
    }
  });

  it('bounds the personal line to 200 characters', async () => {
    await addCaller({ personalGreeting: 'a'.repeat(500) });
    const greeting = (await mustSnapshot()).greeting;
    expect(greeting.kind).toBe('personal');
    if (greeting.kind === 'personal') {
      expect(greeting.text.length).toBeLessThanOrEqual(200);
      expect(greeting.text.startsWith('aaaa')).toBe(true);
    }
  });

  it('keeps a personal line of exactly 200 characters whole', async () => {
    const text = 'b'.repeat(200);
    await addCaller({ personalGreeting: text });
    expect((await mustSnapshot()).greeting).toEqual({ kind: 'personal', text });
  });

  it('falls back to the page greeting when the personal line is empty after stripping', async () => {
    await addCaller({ personalGreeting: '\u0000\u0007' });
    expect((await mustSnapshot({ page: 'page100' })).greeting).toEqual({
      kind: 'page',
      key: 'greeting',
    });
  });

  it('falls back to the standard greeting when the personal line is null', async () => {
    await addCaller({ personalGreeting: null });
    expect((await mustSnapshot()).greeting).toEqual({ kind: 'standard', key: 'greeting' });
  });

  it('does not use the personal line of a caller that does not match', async () => {
    await addCaller({ deviceHash: DEVICE_B, personalGreeting: 'Not for you.' });
    expect((await mustSnapshot()).greeting).toEqual({ kind: 'standard', key: 'greeting' });
  });
});

describe('snapshotAtStart: number config (US-10.6)', () => {
  it('comes from the settings', async () => {
    await setSettings({
      defaultCountry: { callingCode: '7', nationalLength: [10], trunkPrefix: '8' },
    });
    expect((await mustSnapshot()).numberConfig).toEqual({
      defaultCountry: { callingCode: '7', nationalLength: [10], trunkPrefix: '8' },
    });
  });
});

describe('snapshotAtStart: storage', () => {
  it('reads only: it writes no caller, call or settings row and does not touch last_seen_at', async () => {
    const id = await addCaller({ rule: 'answer' });
    await addCallRow(DEVICE_A, 'SCAM');
    const before = [await count('calls'), await count('callers'), await count('settings')];
    const settingsBefore = await db
      .prepare('SELECT updated_at FROM settings WHERE id = 1')
      .first<{ updated_at: number }>();

    await mustSnapshot();

    expect([await count('calls'), await count('callers'), await count('settings')]).toEqual(before);
    const seen = await db
      .prepare('SELECT last_seen_at FROM callers WHERE id = ?')
      .bind(id)
      .first<{ last_seen_at: number | null }>();
    expect(seen?.last_seen_at).toBeNull();
    const settingsAfter = await db
      .prepare('SELECT updated_at FROM settings WHERE id = 1')
      .first<{ updated_at: number }>();
    expect(settingsAfter).toEqual(settingsBefore);
  });

  it('survives a JSON round trip through the ctx_json validator', async () => {
    await addCaller({ rule: 'not_now', snoozeUntilMs: T0 + HOUR, personalGreeting: 'Hi.' });
    await addCallRow(DEVICE_A, 'SCAM');
    const snap = await mustSnapshot({ page: 'page100' });
    const parsed = parseCtx(JSON.stringify(snap));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual(snap);
  });

  it('carries no owner-given name, hash or id', async () => {
    const id = await addCaller({ name: 'Zebulon Quux', personalGreeting: null });
    // `deviceFlaggedScam` is a spec-fixed boolean key (design 6.1), so drop that key name
    // before looking for device values leaking into the snapshot.
    const text = JSON.stringify(await mustSnapshot()).replace('"deviceFlaggedScam"', '"flag"');
    expect(text).not.toContain('Zebulon');
    expect(text).not.toContain(id);
    expect(text).not.toContain('device');
    expect(text).not.toContain('phone');
  });
});

describe('buildStepContext (US-10.6, D4)', () => {
  const snapshot: CtxSnapshot = {
    rule: 'not_now',
    quietHours: true,
    hauntEnabled: false,
    deviceFlaggedScam: true,
    greeting: { kind: 'personal', text: 'Hello Aziz.' },
    numberConfig: {
      defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
    },
  };

  it('copies the snapshot fields and wraps hauntEnabled as the haunt policy', () => {
    const ctx = buildStepContext(snapshot, T0, 12345);
    expect(ctx.rule).toBe('not_now');
    expect(ctx.quietHours).toBe(true);
    expect(ctx.haunt).toEqual({ enabled: false });
    expect(ctx.deviceFlaggedScam).toBe(true);
    expect(ctx.greeting).toEqual({ kind: 'personal', text: 'Hello Aziz.' });
    expect(ctx.numberConfig).toEqual(snapshot.numberConfig);
  });

  it('passes nowMs and the seed through unchanged', () => {
    const ctx = buildStepContext(snapshot, T0 + 777, 4_000_000_000);
    expect(ctx.nowMs).toBe(T0 + 777);
    expect(ctx.seed).toBe(4_000_000_000);
  });

  it('uses DEFAULT_LIMITS', () => {
    expect(buildStepContext(snapshot, T0, 1).limits).toBe(DEFAULT_LIMITS);
  });

  it('gives a different nowMs per request from the same snapshot', () => {
    const a = buildStepContext(snapshot, T0, 1);
    const b = buildStepContext(snapshot, T0 + 5_000, 2);
    expect(a.nowMs).toBe(T0);
    expect(b.nowMs).toBe(T0 + 5_000);
    expect(b.rule).toBe(a.rule);
    expect(b.greeting).toEqual(a.greeting);
  });

  it('does not change the snapshot', () => {
    const copy = JSON.stringify(snapshot);
    buildStepContext(snapshot, T0, 1);
    expect(JSON.stringify(snapshot)).toBe(copy);
  });

  it('maps hauntEnabled true to an enabled policy', () => {
    expect(buildStepContext({ ...snapshot, hauntEnabled: true }, T0, 1).haunt).toEqual({
      enabled: true,
    });
  });
});

describe('seedFromRandom (US-10.6)', () => {
  it('asks for four bytes and returns a 32-bit unsigned integer', () => {
    const asked: number[] = [];
    const seed = seedFromRandom((n) => {
      asked.push(n);
      return new Uint8Array(n).fill(0xff);
    });
    expect(asked).toEqual([4]);
    expect(Number.isInteger(seed)).toBe(true);
    expect(seed).toBe(0xffffffff);
  });

  it('gives 0 for all-zero bytes', () => {
    expect(seedFromRandom((n) => new Uint8Array(n))).toBe(0);
  });

  it('is deterministic for the same bytes and differs for different bytes', () => {
    const a = seedFromRandom(() => new Uint8Array([1, 2, 3, 4]));
    const b = seedFromRandom(() => new Uint8Array([1, 2, 3, 4]));
    const c = seedFromRandom(() => new Uint8Array([4, 3, 2, 1]));
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('stays inside [0, 2^32) for any byte values', () => {
    for (const fill of [0, 1, 127, 128, 200, 255]) {
      const seed = seedFromRandom((n) => new Uint8Array(n).fill(fill));
      expect(Number.isInteger(seed)).toBe(true);
      expect(seed).toBeGreaterThanOrEqual(0);
      expect(seed).toBeLessThan(2 ** 32);
    }
  });
});
