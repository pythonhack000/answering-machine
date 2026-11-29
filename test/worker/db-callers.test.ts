// @project worker
// W60 (US-25.3 to 25.6, design 5.1, 7). Red until W61 adds `src/worker/db/callers.ts`.
//
// Pins the shape of `db/callers.ts` (W61). The functions take the clock value as an
// argument, so the module never reads `Date.now()`. Hashes are `Uint8Array` values, as
// `crypto.ts` (W26) produces them. The module never computes a hash: the route hashes the
// device id and the number, then passes the bytes in.
//
//   interface NewCaller {
//     readonly id: string;
//     readonly name: string;
//     readonly deviceHash: Uint8Array | null;
//     readonly phoneHash: Uint8Array | null;
//     readonly rule: CallerRule;
//     readonly snoozeUntilMs: number | null;
//     readonly personalGreeting: string | null;
//     readonly hauntEnabled: boolean | null;
//   }
//   interface CallerPatch {            // a missing key means "leave as is", null means "clear"
//     name?: string;
//     rule?: CallerRule;
//     snoozeUntilMs?: number | null;
//     personalGreeting?: string | null;
//     hauntEnabled?: boolean | null;
//     deviceHash?: Uint8Array | null;
//     phoneHash?: Uint8Array | null;
//     lastSeenAt?: number | null;
//   }
//
//   createCaller(db, input: NewCaller, nowMs): Promise<CallerRecord>
//   getCaller(db, id): Promise<CallerRecord | null>
//   listCallers(db): Promise<CallerRecord[]>             // oldest first, id as tiebreak
//   updateCaller(db, id, patch: CallerPatch): Promise<CallerRecord | null>   // null: no such id
//   deleteCaller(db, id): Promise<boolean>               // false: no such id
//   findByDevice(db, hash: Uint8Array): Promise<CallerRow | null>
//   findByPhone(db, hash: Uint8Array): Promise<CallerRow | null>
//
// `CallerRecord` is the public type from `src/shared/api.ts`. It carries
// `matchesDevice` and `matchesNumber`, which are true exactly when the matching hash
// column is not NULL, and no hash. `findByDevice` and `findByPhone` are for the Worker
// itself (rule resolution, naming) and return the internal `CallerRow` of `db/rows.ts`
// (newest match first when several rows share a hash). Neither function ever creates a row.
//
// `callers.id` is referenced by `calls.caller_id` with ON DELETE SET NULL, so deleting a
// caller clears the link on its tracks and leaves the tracks alone.
//
// The tsconfig `types` list names only workers-types, so `cloudflare:workers`
// has no declaration unless this file pulls in the pool's ambient types.
/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  createCaller,
  deleteCaller,
  findByDevice,
  findByPhone,
  getCaller,
  listCallers,
  updateCaller,
} from '../../src/worker/db/callers';
import type { NewCaller } from '../../src/worker/db/callers';

function getDb(): D1Database {
  const candidate: unknown = env;
  if (typeof candidate === 'object' && candidate !== null) {
    const db = (candidate as { DB?: unknown }).DB;
    if (typeof db === 'object' && db !== null) return db as D1Database;
  }
  // Programmer error: the worker project is missing the `DB` binding.
  throw new Error('db-callers.test: the worker project must bind DB (W04).');
}

const db = getDb();

// Invented instants.
const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const T1 = T0 + 60_000;
const T2 = T0 + 120_000;

// Invented byte values. They are not real hashes.
function bytes(fill: number, length = 32): Uint8Array {
  return new Uint8Array(length).fill(fill);
}

const DEVICE_A = bytes(0xa1);
const DEVICE_B = bytes(0xb2);
const PHONE_A = bytes(0xc3);
const PHONE_B = bytes(0xd4);

// Ids are 22-character base64url strings in production. Invented fixed ones here.
const ID_1 = 'caller-aaaaaaaaaaaaaa1';
const ID_2 = 'caller-aaaaaaaaaaaaaa2';
const ID_3 = 'caller-aaaaaaaaaaaaaa3';

function make(overrides: Partial<NewCaller> = {}): NewCaller {
  return {
    id: ID_1,
    name: 'Aziz',
    deviceHash: DEVICE_A,
    phoneHash: PHONE_A,
    rule: 'answer',
    snoozeUntilMs: null,
    personalGreeting: null,
    hauntEnabled: null,
    ...overrides,
  };
}

// D1 hands a BLOB back as a number array or as an ArrayBuffer, depending on the
// runtime, so the raw reads normalise both.
function toArray(value: unknown): number[] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) return value.map((n) => Number(n));
  if (value instanceof ArrayBuffer) return Array.from(new Uint8Array(value));
  if (ArrayBuffer.isView(value)) {
    return Array.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  return [];
}

interface RawCaller {
  id: string;
  name: string;
  device_hash: unknown;
  phone_hash: unknown;
  rule: string;
  snooze_until: number | null;
  personal_greeting: string | null;
  haunt_enabled: number | null;
  created_at: number;
  last_seen_at: number | null;
}

async function rawCaller(id: string): Promise<RawCaller | null> {
  return db.prepare('SELECT * FROM callers WHERE id = ?').bind(id).first<RawCaller>();
}

async function callerCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM callers').first<{ n: number }>();
  return r?.n ?? -1;
}

// A minimal message row, written with SQL so this file tests only the callers module.
async function insertTrack(id: string, callerId: string | null): Promise<void> {
  await db
    .prepare(
      `INSERT INTO calls (id, created_at, last_activity_at, status, source, page, caller_lang,
                          state_json, ctx_json, meta_json, version, dialogue_json, caller_id)
       VALUES (?, ?, ?, 'done', 'call', 'default', 'en', '{}', '{}', '{}', 1, '[]', ?)`,
    )
    .bind(id, T0, T0, callerId)
    .run();
}

async function trackCallerId(id: string): Promise<string | null | undefined> {
  const r = await db
    .prepare('SELECT caller_id FROM calls WHERE id = ?')
    .bind(id)
    .first<{ caller_id: string | null }>();
  return r === null ? undefined : r.caller_id;
}

async function trackCount(): Promise<number> {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM calls').first<{ n: number }>();
  return r?.n ?? -1;
}

const PUBLIC_KEYS = [
  'createdAt',
  'hauntEnabled',
  'id',
  'lastSeenAt',
  'matchesDevice',
  'matchesNumber',
  'name',
  'personalGreeting',
  'rule',
  'snoozeUntilMs',
];

beforeEach(async () => {
  // Tracks first: they reference callers.
  await db.prepare('DELETE FROM calls').run();
  await db.prepare('DELETE FROM callers').run();
});

describe('createCaller', () => {
  it('stores the row and returns the public record', async () => {
    const record = await createCaller(db, make(), T0);

    expect(record).toEqual({
      id: ID_1,
      name: 'Aziz',
      rule: 'answer',
      snoozeUntilMs: null,
      personalGreeting: null,
      hauntEnabled: null,
      createdAt: T0,
      lastSeenAt: null,
      matchesDevice: true,
      matchesNumber: true,
    });
    expect(await callerCount()).toBe(1);
  });

  it('stamps created_at with the clock it was given and leaves last_seen_at empty', async () => {
    await createCaller(db, make(), T1);

    const raw = await rawCaller(ID_1);
    expect(raw?.created_at).toBe(T1);
    expect(raw?.last_seen_at).toBeNull();
  });

  it('stores the hash bytes as given', async () => {
    await createCaller(db, make(), T0);

    const raw = await rawCaller(ID_1);
    expect(toArray(raw?.device_hash)).toEqual(Array.from(DEVICE_A));
    expect(toArray(raw?.phone_hash)).toEqual(Array.from(PHONE_A));
  });

  it('stores NULL for a hash that is null', async () => {
    await createCaller(db, make({ deviceHash: null, phoneHash: null }), T0);

    const raw = await rawCaller(ID_1);
    expect(raw?.device_hash).toBeNull();
    expect(raw?.phone_hash).toBeNull();
  });

  it('stores the rule, snooze end, greeting and haunt flag', async () => {
    const record = await createCaller(
      db,
      make({
        rule: 'not_now',
        snoozeUntilMs: T2,
        personalGreeting: 'Mom, I am in class, I will call after four.',
        hauntEnabled: false,
      }),
      T0,
    );

    expect(record.rule).toBe('not_now');
    expect(record.snoozeUntilMs).toBe(T2);
    expect(record.personalGreeting).toBe('Mom, I am in class, I will call after four.');
    expect(record.hauntEnabled).toBe(false);

    const raw = await rawCaller(ID_1);
    expect(raw?.snooze_until).toBe(T2);
    expect(raw?.haunt_enabled).toBe(0);
  });

  it('keeps a snoozed rule with a null end as "until cleared"', async () => {
    const record = await createCaller(db, make({ rule: 'not_now', snoozeUntilMs: null }), T0);

    expect(record.rule).toBe('not_now');
    expect(record.snoozeUntilMs).toBeNull();
  });

  it('round-trips the haunt flag as true, false and null', async () => {
    const a = await createCaller(db, make({ id: ID_1, hauntEnabled: true }), T0);
    const b = await createCaller(db, make({ id: ID_2, hauntEnabled: false }), T0);
    const c = await createCaller(db, make({ id: ID_3, hauntEnabled: null }), T0);

    expect(a.hauntEnabled).toBe(true);
    expect(b.hauntEnabled).toBe(false);
    expect(c.hauntEnabled).toBeNull();
    expect((await rawCaller(ID_3))?.haunt_enabled).toBeNull();
  });

  it('accepts every caller rule', async () => {
    const rules = ['answer', 'ignore', 'haunt', 'not_now', 'never'] as const;
    for (const [i, rule] of rules.entries()) {
      const record = await createCaller(db, make({ id: `caller-rule-${i}`, rule }), T0);
      expect(record.rule).toBe(rule);
    }
    expect(await callerCount()).toBe(rules.length);
  });

  it('keeps a name with quotes and SQL text as plain data', async () => {
    const name = "Aziz'); DROP TABLE callers; --";

    await createCaller(db, make({ name }), T0);

    expect(await callerCount()).toBe(1);
    expect((await getCaller(db, ID_1))?.name).toBe(name);
  });

  it('keeps a Cyrillic name unchanged', async () => {
    await createCaller(db, make({ name: 'Азиз' }), T0);

    expect((await getCaller(db, ID_1))?.name).toBe('Азиз');
  });

  it('rejects a second caller with the same id and keeps the first', async () => {
    await createCaller(db, make({ name: 'Aziz' }), T0);

    await expect(createCaller(db, make({ name: 'Other' }), T1)).rejects.toThrow();

    expect((await getCaller(db, ID_1))?.name).toBe('Aziz');
    expect(await callerCount()).toBe(1);
  });
});

describe('getCaller', () => {
  it('returns null for an unknown id', async () => {
    expect(await getCaller(db, 'no-such-caller-id-000000')).toBeNull();
  });

  it('does not create a row when it reads a missing one', async () => {
    await getCaller(db, ID_1);

    expect(await callerCount()).toBe(0);
  });

  it('returns what createCaller returned', async () => {
    const created = await createCaller(db, make(), T0);

    expect(await getCaller(db, ID_1)).toEqual(created);
  });

  it('returns null again after the caller was deleted', async () => {
    await createCaller(db, make(), T0);
    await deleteCaller(db, ID_1);

    expect(await getCaller(db, ID_1)).toBeNull();
  });
});

describe('listCallers', () => {
  it('returns an empty list when there are no callers', async () => {
    expect(await listCallers(db)).toEqual([]);
  });

  it('returns every caller, oldest first', async () => {
    await createCaller(db, make({ id: ID_2, name: 'Second', deviceHash: DEVICE_B, phoneHash: null }), T1);
    await createCaller(db, make({ id: ID_1, name: 'First', deviceHash: DEVICE_A }), T0);
    await createCaller(db, make({ id: ID_3, name: 'Third', deviceHash: null, phoneHash: PHONE_B }), T2);

    const list = await listCallers(db);

    expect(list.map((c) => c.name)).toEqual(['First', 'Second', 'Third']);
  });

  it('breaks a tie on created_at by id', async () => {
    await createCaller(db, make({ id: ID_3, name: 'C', deviceHash: null, phoneHash: null }), T0);
    await createCaller(db, make({ id: ID_1, name: 'A', deviceHash: null, phoneHash: null }), T0);
    await createCaller(db, make({ id: ID_2, name: 'B', deviceHash: null, phoneHash: null }), T0);

    expect((await listCallers(db)).map((c) => c.id)).toEqual([ID_1, ID_2, ID_3]);
  });

  it('returns the same records as getCaller', async () => {
    await createCaller(db, make({ id: ID_1 }), T0);
    await createCaller(db, make({ id: ID_2, deviceHash: null, phoneHash: PHONE_B }), T1);

    const list = await listCallers(db);

    expect(list[0]).toEqual(await getCaller(db, ID_1));
    expect(list[1]).toEqual(await getCaller(db, ID_2));
  });

  it('does not list a deleted caller', async () => {
    await createCaller(db, make({ id: ID_1 }), T0);
    await createCaller(db, make({ id: ID_2, deviceHash: DEVICE_B, phoneHash: null }), T1);

    await deleteCaller(db, ID_1);

    expect((await listCallers(db)).map((c) => c.id)).toEqual([ID_2]);
  });
});

describe('updateCaller', () => {
  it('changes the fields it is given', async () => {
    await createCaller(db, make(), T0);

    const record = await updateCaller(db, ID_1, {
      name: 'Aziz K.',
      rule: 'not_now',
      snoozeUntilMs: T2,
      personalGreeting: 'I will call after four.',
      hauntEnabled: true,
    });

    expect(record).toMatchObject({
      id: ID_1,
      name: 'Aziz K.',
      rule: 'not_now',
      snoozeUntilMs: T2,
      personalGreeting: 'I will call after four.',
      hauntEnabled: true,
    });
    expect(await getCaller(db, ID_1)).toEqual(record);
  });

  it('leaves a field alone when its key is missing', async () => {
    await createCaller(
      db,
      make({
        rule: 'haunt',
        snoozeUntilMs: T2,
        personalGreeting: 'Hello.',
        hauntEnabled: true,
      }),
      T0,
    );

    const record = await updateCaller(db, ID_1, { name: 'Renamed' });

    expect(record).toMatchObject({
      name: 'Renamed',
      rule: 'haunt',
      snoozeUntilMs: T2,
      personalGreeting: 'Hello.',
      hauntEnabled: true,
      createdAt: T0,
      matchesDevice: true,
      matchesNumber: true,
    });
  });

  it('clears a nullable field when it is given null', async () => {
    await createCaller(
      db,
      make({ rule: 'not_now', snoozeUntilMs: T2, personalGreeting: 'Hello.', hauntEnabled: true }),
      T0,
    );

    const record = await updateCaller(db, ID_1, {
      snoozeUntilMs: null,
      personalGreeting: null,
      hauntEnabled: null,
    });

    expect(record?.snoozeUntilMs).toBeNull();
    expect(record?.personalGreeting).toBeNull();
    expect(record?.hauntEnabled).toBeNull();
    expect(record?.rule).toBe('not_now');
  });

  it('does not change the id or created_at', async () => {
    await createCaller(db, make(), T0);

    await updateCaller(db, ID_1, { name: 'Renamed', lastSeenAt: T2 });

    const raw = await rawCaller(ID_1);
    expect(raw?.id).toBe(ID_1);
    expect(raw?.created_at).toBe(T0);
    expect(raw?.last_seen_at).toBe(T2);
  });

  it('returns null for an unknown id and creates no row', async () => {
    const record = await updateCaller(db, ID_1, { name: 'Ghost' });

    expect(record).toBeNull();
    expect(await callerCount()).toBe(0);
  });

  it('attaches a hash to a caller that had none', async () => {
    await createCaller(db, make({ deviceHash: null, phoneHash: null }), T0);
    expect(await getCaller(db, ID_1)).toMatchObject({ matchesDevice: false, matchesNumber: false });

    const record = await updateCaller(db, ID_1, { phoneHash: PHONE_B });

    expect(record).toMatchObject({ matchesDevice: false, matchesNumber: true });
    expect((await findByPhone(db, PHONE_B))?.id).toBe(ID_1);
  });

  it('removes a hash when it is given null', async () => {
    await createCaller(db, make(), T0);

    const record = await updateCaller(db, ID_1, { deviceHash: null });

    expect(record).toMatchObject({ matchesDevice: false, matchesNumber: true });
    expect(await findByDevice(db, DEVICE_A)).toBeNull();
    expect((await findByPhone(db, PHONE_A))?.id).toBe(ID_1);
  });

  it('keeps the old hashes when the patch has no hash keys', async () => {
    await createCaller(db, make(), T0);

    await updateCaller(db, ID_1, { name: 'Renamed' });

    const raw = await rawCaller(ID_1);
    expect(toArray(raw?.device_hash)).toEqual(Array.from(DEVICE_A));
    expect(toArray(raw?.phone_hash)).toEqual(Array.from(PHONE_A));
  });

  it('applies an empty patch as a no-op', async () => {
    const created = await createCaller(db, make(), T0);

    const record = await updateCaller(db, ID_1, {});

    expect(record).toEqual(created);
  });

  it('touches only the caller it names', async () => {
    await createCaller(db, make({ id: ID_1, name: 'One' }), T0);
    await createCaller(db, make({ id: ID_2, name: 'Two', deviceHash: DEVICE_B, phoneHash: PHONE_B }), T0);

    await updateCaller(db, ID_1, { name: 'Changed', rule: 'ignore' });

    expect(await getCaller(db, ID_2)).toMatchObject({ name: 'Two', rule: 'answer' });
  });

  it('keeps a name with SQL text as plain data', async () => {
    await createCaller(db, make(), T0);
    const name = "x'; DELETE FROM callers; --";

    await updateCaller(db, ID_1, { name });

    expect(await callerCount()).toBe(1);
    expect((await getCaller(db, ID_1))?.name).toBe(name);
  });
});

describe('deleteCaller', () => {
  it('removes the row and reports true', async () => {
    await createCaller(db, make(), T0);

    expect(await deleteCaller(db, ID_1)).toBe(true);

    expect(await rawCaller(ID_1)).toBeNull();
    expect(await callerCount()).toBe(0);
  });

  it('reports false for an unknown id and changes nothing', async () => {
    await createCaller(db, make(), T0);

    expect(await deleteCaller(db, 'no-such-caller-id-000000')).toBe(false);

    expect(await callerCount()).toBe(1);
  });

  it('reports false the second time', async () => {
    await createCaller(db, make(), T0);
    await deleteCaller(db, ID_1);

    expect(await deleteCaller(db, ID_1)).toBe(false);
  });

  it('sets caller_id to NULL on the tracks that referenced it', async () => {
    await createCaller(db, make(), T0);
    await insertTrack('track-1', ID_1);
    await insertTrack('track-2', ID_1);
    expect(await trackCallerId('track-1')).toBe(ID_1);

    await deleteCaller(db, ID_1);

    expect(await trackCallerId('track-1')).toBeNull();
    expect(await trackCallerId('track-2')).toBeNull();
  });

  it('keeps the tracks themselves', async () => {
    await createCaller(db, make(), T0);
    await insertTrack('track-1', ID_1);
    await insertTrack('track-2', ID_1);

    await deleteCaller(db, ID_1);

    expect(await trackCount()).toBe(2);
  });

  it('leaves the tracks of other callers and of nobody alone', async () => {
    await createCaller(db, make({ id: ID_1 }), T0);
    await createCaller(db, make({ id: ID_2, deviceHash: DEVICE_B, phoneHash: PHONE_B }), T0);
    await insertTrack('track-1', ID_1);
    await insertTrack('track-2', ID_2);
    await insertTrack('track-3', null);

    await deleteCaller(db, ID_1);

    expect(await trackCallerId('track-1')).toBeNull();
    expect(await trackCallerId('track-2')).toBe(ID_2);
    expect(await trackCallerId('track-3')).toBeNull();
    expect(await getCaller(db, ID_2)).not.toBeNull();
  });

  it('undoes ignore and never: the device no longer matches a rule', async () => {
    await createCaller(db, make({ rule: 'never', phoneHash: null }), T0);
    expect((await findByDevice(db, DEVICE_A))?.rule).toBe('never');

    await deleteCaller(db, ID_1);

    expect(await findByDevice(db, DEVICE_A)).toBeNull();
  });
});

describe('findByDevice', () => {
  it('returns the caller whose device hash matches', async () => {
    await createCaller(db, make({ id: ID_1, deviceHash: DEVICE_A, phoneHash: null }), T0);
    await createCaller(db, make({ id: ID_2, deviceHash: DEVICE_B, phoneHash: null }), T0);

    const row = await findByDevice(db, DEVICE_B);

    expect(row?.id).toBe(ID_2);
  });

  it('returns the internal row with the rule, name and snooze columns', async () => {
    await createCaller(
      db,
      make({ rule: 'not_now', snoozeUntilMs: T2, personalGreeting: 'Hello.', hauntEnabled: false }),
      T0,
    );

    const row = await findByDevice(db, DEVICE_A);

    expect(row).toMatchObject({
      id: ID_1,
      name: 'Aziz',
      rule: 'not_now',
      snooze_until: T2,
      personal_greeting: 'Hello.',
      haunt_enabled: 0,
      created_at: T0,
    });
  });

  it('returns null for a hash nobody has', async () => {
    await createCaller(db, make(), T0);

    expect(await findByDevice(db, bytes(0xee))).toBeNull();
  });

  it('returns null on an empty table', async () => {
    expect(await findByDevice(db, DEVICE_A)).toBeNull();
  });

  it('does not match on the phone hash column', async () => {
    await createCaller(db, make({ deviceHash: DEVICE_A, phoneHash: PHONE_A }), T0);

    expect(await findByDevice(db, PHONE_A)).toBeNull();
  });

  it('does not match a caller that has no device hash', async () => {
    await createCaller(db, make({ deviceHash: null, phoneHash: PHONE_A }), T0);

    expect(await findByDevice(db, DEVICE_A)).toBeNull();
  });

  it('returns the newest caller when two share a device hash', async () => {
    await createCaller(db, make({ id: ID_1, name: 'Old', phoneHash: null }), T0);
    await createCaller(db, make({ id: ID_2, name: 'New', phoneHash: null }), T1);

    expect((await findByDevice(db, DEVICE_A))?.name).toBe('New');
  });

  it('does not create a row', async () => {
    await findByDevice(db, DEVICE_A);

    expect(await callerCount()).toBe(0);
  });
});

describe('findByPhone', () => {
  it('returns the caller whose number hash matches', async () => {
    await createCaller(db, make({ id: ID_1, deviceHash: null, phoneHash: PHONE_A }), T0);
    await createCaller(db, make({ id: ID_2, deviceHash: null, phoneHash: PHONE_B }), T0);

    const row = await findByPhone(db, PHONE_B);

    expect(row?.id).toBe(ID_2);
    expect(row?.name).toBe('Aziz');
  });

  it('returns null for a hash nobody has', async () => {
    await createCaller(db, make(), T0);

    expect(await findByPhone(db, bytes(0xee))).toBeNull();
  });

  it('returns null on an empty table', async () => {
    expect(await findByPhone(db, PHONE_A)).toBeNull();
  });

  it('does not match on the device hash column', async () => {
    await createCaller(db, make({ deviceHash: DEVICE_A, phoneHash: PHONE_A }), T0);

    expect(await findByPhone(db, DEVICE_A)).toBeNull();
  });

  it('does not match a caller that has no number hash', async () => {
    await createCaller(db, make({ deviceHash: DEVICE_A, phoneHash: null }), T0);

    expect(await findByPhone(db, PHONE_A)).toBeNull();
  });

  it('returns the newest caller when two share a number hash', async () => {
    await createCaller(db, make({ id: ID_1, name: 'Old', deviceHash: null }), T0);
    await createCaller(db, make({ id: ID_2, name: 'New', deviceHash: null }), T1);

    expect((await findByPhone(db, PHONE_A))?.name).toBe('New');
  });

  it('finds the same caller as findByDevice when both hashes are stored', async () => {
    await createCaller(db, make(), T0);

    expect((await findByPhone(db, PHONE_A))?.id).toBe((await findByDevice(db, DEVICE_A))?.id);
  });

  it('does not create a row', async () => {
    await findByPhone(db, PHONE_A);

    expect(await callerCount()).toBe(0);
  });
});

describe('matchesDevice and matchesNumber', () => {
  it('are true when both hash columns are set', async () => {
    const record = await createCaller(db, make(), T0);

    expect(record.matchesDevice).toBe(true);
    expect(record.matchesNumber).toBe(true);
  });

  it('are true only for the device when only the device hash is set', async () => {
    const record = await createCaller(db, make({ phoneHash: null }), T0);

    expect(record.matchesDevice).toBe(true);
    expect(record.matchesNumber).toBe(false);
  });

  it('are true only for the number when only the number hash is set', async () => {
    const record = await createCaller(db, make({ deviceHash: null }), T0);

    expect(record.matchesDevice).toBe(false);
    expect(record.matchesNumber).toBe(true);
  });

  it('are both false when neither hash is set', async () => {
    const record = await createCaller(db, make({ deviceHash: null, phoneHash: null }), T0);

    expect(record.matchesDevice).toBe(false);
    expect(record.matchesNumber).toBe(false);
  });

  it('follow the hash columns after a row was changed directly in SQL', async () => {
    await createCaller(db, make({ deviceHash: null, phoneHash: null }), T0);
    await db
      .prepare('UPDATE callers SET device_hash = ? WHERE id = ?')
      .bind(DEVICE_A.slice().buffer, ID_1)
      .run();

    // Nothing is cached: the flags come from the columns on every read.
    expect(await getCaller(db, ID_1)).toMatchObject({ matchesDevice: true, matchesNumber: false });

    await db.prepare('UPDATE callers SET device_hash = NULL WHERE id = ?').bind(ID_1).run();

    expect(await getCaller(db, ID_1)).toMatchObject({ matchesDevice: false, matchesNumber: false });
  });

  it('do not depend on the hash value, only on whether it is present', async () => {
    const a = await createCaller(db, make({ id: ID_1, deviceHash: bytes(0x00), phoneHash: null }), T0);
    const b = await createCaller(db, make({ id: ID_2, deviceHash: bytes(0xff), phoneHash: null }), T0);

    expect(a.matchesDevice).toBe(true);
    expect(b.matchesDevice).toBe(true);
  });

  it('agree between list and get for every combination', async () => {
    await createCaller(db, make({ id: ID_1, deviceHash: DEVICE_A, phoneHash: PHONE_A }), T0);
    await createCaller(db, make({ id: ID_2, deviceHash: DEVICE_B, phoneHash: null }), T1);
    await createCaller(db, make({ id: ID_3, deviceHash: null, phoneHash: PHONE_B }), T2);

    const list = await listCallers(db);

    expect(list.map((c) => [c.matchesDevice, c.matchesNumber])).toEqual([
      [true, true],
      [true, false],
      [false, true],
    ]);
  });
});

describe('no hash in a public record', () => {
  it('has exactly the CallerRecord keys, from createCaller', async () => {
    const record = await createCaller(db, make(), T0);

    expect(Object.keys(record).sort()).toEqual(PUBLIC_KEYS);
  });

  it('has exactly the CallerRecord keys, from getCaller, listCallers and updateCaller', async () => {
    await createCaller(db, make(), T0);

    const got = await getCaller(db, ID_1);
    const listed = await listCallers(db);
    const updated = await updateCaller(db, ID_1, { name: 'Renamed' });

    expect(Object.keys(got ?? {}).sort()).toEqual(PUBLIC_KEYS);
    expect(Object.keys(listed[0] ?? {}).sort()).toEqual(PUBLIC_KEYS);
    expect(Object.keys(updated ?? {}).sort()).toEqual(PUBLIC_KEYS);
  });

  it('has no hash-like key and no byte value anywhere in the serialised record', async () => {
    await createCaller(db, make(), T0);

    const json = JSON.stringify([
      await getCaller(db, ID_1),
      await listCallers(db),
      await updateCaller(db, ID_1, { name: 'Renamed' }),
    ]);

    expect(json).not.toMatch(/hash/i);
    expect(json).not.toMatch(/phone_|device_|deviceHash|phoneHash/);
  });

  it('holds no ArrayBuffer or typed array in any public field', async () => {
    await createCaller(db, make(), T0);

    const records = [(await getCaller(db, ID_1)) ?? {}, ...(await listCallers(db))];

    for (const record of records) {
      for (const value of Object.values(record)) {
        expect(value instanceof ArrayBuffer).toBe(false);
        expect(ArrayBuffer.isView(value)).toBe(false);
      }
    }
  });

  it('keeps every record free of hashes after attaching and removing them', async () => {
    await createCaller(db, make({ deviceHash: null, phoneHash: null }), T0);

    const attached = await updateCaller(db, ID_1, { deviceHash: DEVICE_B, phoneHash: PHONE_B });
    const removed = await updateCaller(db, ID_1, { deviceHash: null, phoneHash: null });

    expect(Object.keys(attached ?? {}).sort()).toEqual(PUBLIC_KEYS);
    expect(Object.keys(removed ?? {}).sort()).toEqual(PUBLIC_KEYS);
  });
});
