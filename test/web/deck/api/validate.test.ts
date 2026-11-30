// Requirement 15.4: the Api_Client parses every response body against the expected
// shape before it uses it. Valid and invalid JSON for each response type, including
// missing fields and wrong types. All data is invented.
//
// Contract assumed from the design (Components and Interfaces, Api_Client) and
// tasks.md D34. `src/web/deck/api/validate.ts` exports one hand-written validator per
// response type, each with the same shape:
//
//   validateX(raw: unknown): Result<X, 'invalid_response'>
//
// where `Result` is the core type (`{ ok: true, value } | { ok: false, error }`).
//   validateSettings         Settings                         GET and PUT /settings
//   validateOk               { ok: true }                     login, logout, delete routes
//   validateTrackSummary     TrackSummary                     PATCH /tracks/:id
//   validateTrackDetail      TrackDetail                      GET /tracks/:id, POST /check
//   validateListTracks       ListTracksResponse               GET /tracks
//   validateDeleteAll        DeleteAllResponse                DELETE /tracks
//   validateCallerRecord     CallerRecord                     PUT caller routes
//   validateListCallers      ListCallersResponse              GET /callers
//   validateHaunt            LiveInfo | { ok: true }          POST /tracks/:id/haunt
//   validateLive             LiveResponse                     GET /live
//
// Rules fixed here: a validator never throws, on any input. A missing required key, a
// value of the wrong type, or a value outside a fixed set (kind, rule, lang, role, phase
// and so on) is rejected, also inside nested items. A key that may be null on the wire
// is still required to be present. Extra keys are tolerated, so a newer Worker does not
// break an older deck. On success the value is returned as given, unchanged.
//
// The tests do not fix how a validator rejects a number out of range, only the types
// and the fixed sets above.

import { describe, expect, it } from 'vitest';
import type {
  CallerRecord,
  DeleteAllResponse,
  ListCallersResponse,
  ListTracksResponse,
  LiveInfo,
  LiveResponse,
  Settings,
  TrackDetail,
  TrackSummary,
} from '../../../../src/shared/api';
import {
  validateCallerRecord,
  validateDeleteAll,
  validateHaunt,
  validateListCallers,
  validateListTracks,
  validateLive,
  validateOk,
  validateSettings,
  validateTrackDetail,
  validateTrackSummary,
} from '../../../../src/web/deck/api/validate';

// ---------------------------------------------------------------------------
// Valid fixtures
// ---------------------------------------------------------------------------

const SETTINGS: Settings = {
  ownerLang: 'en',
  defaultRule: 'answer',
  hauntEnabled: true,
  quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'Asia/Dushanbe' },
  defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
  retentionDays: 30,
  hasGreetingClip: false,
};

const LIVE_INFO: LiveInfo = {
  phase: 'haunt',
  hauntStartedAtMs: 1_700_000_000_000,
  hauntMs: 372_000,
  serverNowMs: 1_700_000_372_000,
  pendingOwnerCommand: null,
};

const BRIEF_NO_TRANSCRIPT = {
  kind: 'SCAM',
  confidence: 0.93,
  reason: 'Asked for an SMS code and claimed to be a bank.',
  reasonKey: null,
  summary: 'Said the card was blocked.',
  callerName: 'Bank',
  phone: { status: 'confirmed', e164: '+992900000000' },
  callerLang: 'ru',
  ownerLang: 'en',
  ticks: ['urgent'],
  urgent: true,
  callbackAllowed: false,
  doNotCallBack: true,
  phoneTappable: false,
  reasonFirst: true,
  transcriptMarker: null,
  haunted: true,
  hauntMs: 372_000,
  claimedRealWhileHaunted: false,
} as const;

const SUMMARY: TrackSummary = {
  id: 'trk_a1b2c3',
  createdAt: 1_700_000_000_000,
  status: 'done',
  source: 'call',
  page: 'default',
  read: false,
  held: false,
  brief: BRIEF_NO_TRANSCRIPT as unknown as TrackSummary['brief'],
  flags: ['urgent'],
  caller: { id: 'cal_1', name: 'Aziz' },
  repeatCount: 2,
  ghostIds: ['trk_old1', 'trk_old2'],
  live: null,
};

const DETAIL: TrackDetail = {
  ...SUMMARY,
  brief: { ...BRIEF_NO_TRANSCRIPT, transcript: 'Your card is blocked.' } as unknown as TrackDetail['brief'],
  lines: [
    { role: 'machine', say: { kind: 'template', key: 'greeting', lang: 'en' }, atMs: 1000 },
    { role: 'caller', text: 'Your card is blocked.', atMs: 4000 },
    { role: 'machine', say: { kind: 'generated', text: 'Which company is this?', lang: 'en' }, atMs: 6000 },
  ],
};

const CALLER: CallerRecord = {
  id: 'cal_1',
  name: 'Aziz',
  rule: 'not_now',
  snoozeUntilMs: 1_700_003_600_000,
  personalGreeting: 'Mom, I will call after four.',
  hauntEnabled: null,
  createdAt: 1_700_000_000_000,
  lastSeenAt: 1_700_000_100_000,
  matchesDevice: true,
  matchesNumber: false,
};

const LIST: ListTracksResponse = { tracks: [SUMMARY], nextCursor: 'abc' };
const CALLERS: ListCallersResponse = { callers: [CALLER] };
const DELETED: DeleteAllResponse = { deleted: { tracks: 3, callers: 1, clip: 0, sessions: 1 } };
const LIVE: LiveResponse = { serverNowMs: 1_700_000_372_000, calls: [{ ...SUMMARY, status: 'live', brief: null, live: LIVE_INFO }] };

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

// A fresh deep copy through JSON, which is also what the client sees on the wire.
function wire<T>(value: T): Json {
  return JSON.parse(JSON.stringify(value)) as Json;
}

function without(obj: Json, key: string): Json {
  const copy = { ...obj };
  delete copy[key];
  return copy;
}

function tag(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

const JUNK: readonly unknown[] = [null, 42, 'zzz', true, [], {}, [1, 2]];

// Values that are not even objects, for every validator.
const NOT_OBJECTS: readonly unknown[] = [undefined, null, 0, 1, 'text', '', true, false, [], [{}], () => 1];

interface Case {
  readonly name: string;
  readonly validate: (raw: unknown) => { readonly ok: boolean };
  readonly valid: Json;
  // Top-level keys that may be null on the wire. They must still be present.
  readonly nullable?: readonly string[];
}

const CASES: readonly Case[] = [
  { name: 'validateSettings', validate: validateSettings, valid: wire(SETTINGS) },
  { name: 'validateOk', validate: validateOk, valid: { ok: true } },
  { name: 'validateTrackSummary', validate: validateTrackSummary, valid: wire(SUMMARY), nullable: ['brief', 'caller', 'live'] },
  { name: 'validateTrackDetail', validate: validateTrackDetail, valid: wire(DETAIL), nullable: ['caller', 'live'] },
  { name: 'validateListTracks', validate: validateListTracks, valid: wire(LIST), nullable: ['nextCursor'] },
  { name: 'validateDeleteAll', validate: validateDeleteAll, valid: wire(DELETED) },
  {
    name: 'validateCallerRecord',
    validate: validateCallerRecord,
    valid: wire(CALLER),
    nullable: ['snoozeUntilMs', 'personalGreeting', 'hauntEnabled', 'lastSeenAt'],
  },
  { name: 'validateListCallers', validate: validateListCallers, valid: wire(CALLERS) },
  { name: 'validateHaunt (LiveInfo)', validate: validateHaunt, valid: wire(LIVE_INFO), nullable: ['hauntStartedAtMs', 'pendingOwnerCommand'] },
  { name: 'validateLive', validate: validateLive, valid: wire(LIVE) },
];

// ---------------------------------------------------------------------------
// Every validator
// ---------------------------------------------------------------------------

describe.each(CASES)('$name', ({ name, validate, valid, nullable }) => {
  const nullableKeys = new Set(nullable ?? []);

  it('accepts a valid body and returns it unchanged', () => {
    const result = validate(wire(valid)) as { ok: boolean; value?: unknown };
    expect(result.ok).toBe(true);
    expect(result.value).toEqual(valid);
  });

  it('tolerates an extra key it does not know', () => {
    expect(validate({ ...wire(valid), extraFromNewerWorker: 1 }).ok).toBe(true);
  });

  it('never throws and rejects anything that is not an object', () => {
    for (const raw of NOT_OBJECTS) {
      expect(() => validate(raw)).not.toThrow();
      expect(validate(raw).ok).toBe(false);
    }
  });

  it('rejects an error body in place of the success shape', () => {
    const errorBody = { error: { code: 'internal', message: 'Internal error.' } };
    expect(validate(errorBody).ok).toBe(false);
  });

  it('rejects an empty object', () => {
    expect(validate({}).ok).toBe(false);
  });

  it('returns invalid_response as the error', () => {
    const result = validate(undefined) as { ok: boolean; error?: unknown };
    expect(result).toEqual({ ok: false, error: 'invalid_response' });
  });

  for (const key of Object.keys(valid)) {
    it(`rejects a body with "${key}" missing`, () => {
      expect(validate(without(wire(valid), key)).ok).toBe(false);
    });

    it(`rejects a body with "${key}" of the wrong type`, () => {
      const original = valid[key];
      for (const junk of JUNK) {
        if (tag(junk) === tag(original)) continue;
        if (nullableKeys.has(key) && junk === null) continue;
        // CallerRecord.hauntEnabled is `boolean | null` (null follows the settings), and
        // the fixture holds null, so a boolean is a valid value there, not junk.
        if (name === 'validateCallerRecord' && key === 'hauntEnabled' && typeof junk === 'boolean') continue;
        const body = { ...wire(valid), [key]: junk };
        expect(validate(body).ok, `${key} = ${JSON.stringify(junk)}`).toBe(false);
      }
    });

    if (nullableKeys.has(key)) {
      it(`accepts null for "${key}"`, () => {
        expect(validate({ ...wire(valid), [key]: null }).ok).toBe(true);
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

describe('validateSettings', () => {
  const base = (): Json => wire(SETTINGS);

  it.each(['en', 'ru', 'tg'])('accepts ownerLang %s', (lang) => {
    expect(validateSettings({ ...base(), ownerLang: lang }).ok).toBe(true);
  });

  it.each(['fr', '', 'EN', 'tj'])('rejects ownerLang %j', (lang) => {
    expect(validateSettings({ ...base(), ownerLang: lang }).ok).toBe(false);
  });

  it.each(['answer', 'ignore', 'haunt'])('accepts defaultRule %s', (rule) => {
    expect(validateSettings({ ...base(), defaultRule: rule }).ok).toBe(true);
  });

  it.each(['not_now', 'never', 'block', ''])('rejects defaultRule %j', (rule) => {
    // `not_now` and `never` are caller rules, not a default for everyone.
    expect(validateSettings({ ...base(), defaultRule: rule }).ok).toBe(false);
  });

  it('rejects quietHours with a missing or mistyped field', () => {
    const qh = wire(SETTINGS.quietHours);
    for (const key of Object.keys(qh)) {
      expect(validateSettings({ ...base(), quietHours: without(qh, key) }).ok, `missing ${key}`).toBe(false);
      expect(validateSettings({ ...base(), quietHours: { ...qh, [key]: {} } }).ok, `wrong ${key}`).toBe(false);
    }
  });

  it('rejects defaultCountry with a missing or mistyped field', () => {
    const dc = wire(SETTINGS.defaultCountry);
    for (const key of ['callingCode', 'nationalLength']) {
      expect(validateSettings({ ...base(), defaultCountry: without(dc, key) }).ok, `missing ${key}`).toBe(false);
    }
    expect(validateSettings({ ...base(), defaultCountry: { ...dc, callingCode: 992 } }).ok).toBe(false);
    expect(validateSettings({ ...base(), defaultCountry: { ...dc, nationalLength: ['9'] } }).ok).toBe(false);
    expect(validateSettings({ ...base(), defaultCountry: { ...dc, nationalLength: 9 } }).ok).toBe(false);
  });

  it('accepts a string trunkPrefix as well as null', () => {
    const dc = wire(SETTINGS.defaultCountry);
    expect(validateSettings({ ...base(), defaultCountry: { ...dc, trunkPrefix: '8' } }).ok).toBe(true);
  });

  it('rejects a retentionDays that is not 30', () => {
    expect(validateSettings({ ...base(), retentionDays: 7 }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// { ok: true }
// ---------------------------------------------------------------------------

describe('validateOk', () => {
  it('rejects ok: false', () => {
    expect(validateOk({ ok: false }).ok).toBe(false);
  });

  it.each([1, 'true', null, {}, []])('rejects ok = %j', (v) => {
    expect(validateOk({ ok: v }).ok).toBe(false);
  });

  it('rejects an empty 204-style body', () => {
    expect(validateOk(undefined).ok).toBe(false);
    expect(validateOk('').ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Tracks
// ---------------------------------------------------------------------------

describe('validateTrackSummary', () => {
  const base = (): Json => wire(SUMMARY);
  const brief = (): Json => wire(BRIEF_NO_TRANSCRIPT);

  it.each(['live', 'classifying', 'done'])('accepts status %s', (status) => {
    expect(validateTrackSummary({ ...base(), status }).ok).toBe(true);
  });

  it.each(['', 'DONE', 'finished'])('rejects status %j', (status) => {
    expect(validateTrackSummary({ ...base(), status }).ok).toBe(false);
  });

  it.each(['call', 'check_message'])('accepts source %s', (source) => {
    expect(validateTrackSummary({ ...base(), source }).ok).toBe(true);
  });

  it.each(['sms', '', 'Call'])('rejects source %j', (source) => {
    expect(validateTrackSummary({ ...base(), source }).ok).toBe(false);
  });

  it('accepts a null brief (a live or classifying call)', () => {
    expect(validateTrackSummary({ ...base(), brief: null, status: 'classifying' }).ok).toBe(true);
  });

  it.each(['REAL', 'SALES', 'SCAM', 'UNCLASSIFIED'])('accepts brief kind %s', (kind) => {
    expect(validateTrackSummary({ ...base(), brief: { ...brief(), kind } }).ok).toBe(true);
  });

  it.each(['', 'real', 'SPAM', 'UNKNOWN'])('rejects brief kind %j', (kind) => {
    expect(validateTrackSummary({ ...base(), brief: { ...brief(), kind } }).ok).toBe(false);
  });

  it('rejects a brief with any required field missing', () => {
    for (const key of Object.keys(brief())) {
      expect(validateTrackSummary({ ...base(), brief: without(brief(), key) }).ok, `brief.${key}`).toBe(false);
    }
  });

  it('accepts a brief with null confidence, reason and summary', () => {
    const b = { ...brief(), kind: 'UNCLASSIFIED', confidence: null, reason: null, summary: null, reasonKey: 'could_not_classify' };
    expect(validateTrackSummary({ ...base(), brief: b }).ok).toBe(true);
  });

  it('rejects a brief with a mistyped field', () => {
    const b = brief();
    expect(validateTrackSummary({ ...base(), brief: { ...b, urgent: 'yes' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), brief: { ...b, confidence: '0.9' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), brief: { ...b, ticks: 'urgent' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), brief: { ...b, callerLang: 'fr' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), brief: { ...b, ownerLang: 'fr' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), brief: { ...b, ticks: ['sing'] } }).ok).toBe(false);
  });

  it.each([
    [{ status: 'confirmed', e164: '+992900000000' }, true],
    [{ status: 'refused' }, true],
    [{ status: 'withheld' }, true],
    [{ status: 'confirmed' }, false],
    [{ status: 'confirmed', e164: 992900000000 }, false],
    [{ status: 'unknown' }, false],
    [{ e164: '+992900000000' }, false],
    ['+992900000000', false],
    [null, false],
  ])('brief phone %j is accepted: %s', (phone, expected) => {
    expect(validateTrackSummary({ ...base(), brief: { ...brief(), phone } }).ok).toBe(expected);
  });

  it('rejects flags that are not a known reason', () => {
    expect(validateTrackSummary({ ...base(), flags: ['made_up'] }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), flags: 'urgent' }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), flags: [1] }).ok).toBe(false);
  });

  it.each([
    'urgent',
    'language_note',
    'number_refused',
    'caller_said_real_while_haunted',
  ])('accepts flag %s', (flag) => {
    expect(validateTrackSummary({ ...base(), flags: [flag] }).ok).toBe(true);
  });

  it('rejects a caller object with a missing or mistyped field', () => {
    expect(validateTrackSummary({ ...base(), caller: { id: 'cal_1' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), caller: { name: 'Aziz' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), caller: { id: 1, name: 'Aziz' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), caller: { id: 'cal_1', name: null } }).ok).toBe(false);
  });

  it('rejects ghostIds that are not an array of strings', () => {
    expect(validateTrackSummary({ ...base(), ghostIds: 'trk_old1' }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), ghostIds: [1, 2] }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), ghostIds: [] }).ok).toBe(true);
  });

  it('accepts a live track with LiveInfo and rejects a broken LiveInfo', () => {
    const live = wire(LIVE_INFO);
    expect(validateTrackSummary({ ...base(), status: 'live', brief: null, live }).ok).toBe(true);
    for (const key of Object.keys(live)) {
      expect(validateTrackSummary({ ...base(), live: without(live, key) }).ok, `live.${key}`).toBe(false);
    }
    expect(validateTrackSummary({ ...base(), live: { ...live, phase: 'sleep' } }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), live: { ...live, pendingOwnerCommand: 'dance' } }).ok).toBe(false);
  });

  it('rejects a non-finite or non-number time', () => {
    expect(validateTrackSummary({ ...base(), createdAt: '1700000000000' }).ok).toBe(false);
    expect(validateTrackSummary({ ...base(), repeatCount: '2' }).ok).toBe(false);
  });
});

describe('validateTrackDetail', () => {
  const base = (): Json => wire(DETAIL);

  it('accepts a null brief with no lines', () => {
    expect(validateTrackDetail({ ...base(), brief: null, lines: [] }).ok).toBe(true);
  });

  it('requires the transcript in the brief, which a summary does not carry', () => {
    const b = wire(BRIEF_NO_TRANSCRIPT);
    expect(validateTrackDetail({ ...base(), brief: b }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), brief: { ...b, transcript: 5 } }).ok).toBe(false);
  });

  it('rejects lines that are not an array', () => {
    expect(validateTrackDetail({ ...base(), lines: 'hello' }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), lines: {} }).ok).toBe(false);
  });

  it('rejects a line with an unknown role', () => {
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'owner', text: 'hi', atMs: 1 }] }).ok).toBe(false);
  });

  it('rejects a caller line with a missing or mistyped field', () => {
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'caller', atMs: 1 }] }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'caller', text: 5, atMs: 1 }] }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'caller', text: 'hi' }] }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'caller', text: 'hi', atMs: '1' }] }).ok).toBe(false);
  });

  it('rejects a machine line with a missing or malformed say', () => {
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'machine', atMs: 1 }] }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'machine', say: 'greeting', atMs: 1 }] }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'machine', say: { kind: 'poem', lang: 'en' }, atMs: 1 }] }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'machine', say: { kind: 'generated', lang: 'en' }, atMs: 1 }] }).ok).toBe(false);
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'machine', say: { kind: 'generated', text: 'x', lang: 'fr' }, atMs: 1 }] }).ok).toBe(false);
  });

  it.each([
    [{ kind: 'template', key: 'greeting', lang: 'en' }],
    [{ kind: 'stall', index: 3, lang: 'tg' }],
    [{ kind: 'generated', text: 'Which company is this?', lang: 'ru' }],
    [{ kind: 'personal', text: 'Mom, I will call after four.', lang: 'en' }],
  ])('accepts a machine line with say %j', (say) => {
    expect(validateTrackDetail({ ...base(), lines: [{ role: 'machine', say, atMs: 1 }] }).ok).toBe(true);
  });

  it('rejects one bad line among good ones', () => {
    const lines = [...(base().lines as unknown[]), { role: 'caller' }];
    expect(validateTrackDetail({ ...base(), lines }).ok).toBe(false);
  });
});

describe('validateListTracks', () => {
  const base = (): Json => wire(LIST);

  it('accepts an empty page', () => {
    expect(validateListTracks({ tracks: [], nextCursor: null }).ok).toBe(true);
  });

  it('rejects tracks that is not an array', () => {
    expect(validateListTracks({ ...base(), tracks: {} }).ok).toBe(false);
    expect(validateListTracks({ ...base(), tracks: null }).ok).toBe(false);
  });

  it('rejects the whole page when one track is invalid', () => {
    const good = wire(SUMMARY);
    expect(validateListTracks({ tracks: [good, without(good, 'id')], nextCursor: null }).ok).toBe(false);
    expect(validateListTracks({ tracks: [good, 'trk'], nextCursor: null }).ok).toBe(false);
    expect(validateListTracks({ tracks: [good, { ...good, status: 'x' }], nextCursor: null }).ok).toBe(false);
  });

  it('rejects a nextCursor that is not a string or null', () => {
    expect(validateListTracks({ ...base(), nextCursor: 5 }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Callers
// ---------------------------------------------------------------------------

describe('validateCallerRecord', () => {
  const base = (): Json => wire(CALLER);

  it.each(['answer', 'ignore', 'haunt', 'not_now', 'never'])('accepts rule %s', (rule) => {
    expect(validateCallerRecord({ ...base(), rule }).ok).toBe(true);
  });

  it.each(['', 'block', 'ANSWER', 'snooze'])('rejects rule %j', (rule) => {
    expect(validateCallerRecord({ ...base(), rule }).ok).toBe(false);
  });

  it.each([true, false, null])('accepts hauntEnabled %j', (hauntEnabled) => {
    expect(validateCallerRecord({ ...base(), hauntEnabled }).ok).toBe(true);
  });

  it('rejects a hauntEnabled that is a string', () => {
    expect(validateCallerRecord({ ...base(), hauntEnabled: 'yes' }).ok).toBe(false);
  });

  it('rejects a body that carries a stored hash in place of the boolean flags', () => {
    expect(validateCallerRecord({ ...without(base(), 'matchesDevice'), deviceHash: 'abc' }).ok).toBe(false);
  });
});

describe('validateListCallers', () => {
  it('accepts an empty list', () => {
    expect(validateListCallers({ callers: [] }).ok).toBe(true);
  });

  it('rejects the list when one caller is invalid', () => {
    const good = wire(CALLER);
    expect(validateListCallers({ callers: [good, without(good, 'name')] }).ok).toBe(false);
    expect(validateListCallers({ callers: [good, { ...good, rule: 'x' }] }).ok).toBe(false);
    expect(validateListCallers({ callers: [good, null] }).ok).toBe(false);
  });

  it('rejects callers that is not an array', () => {
    expect(validateListCallers({ callers: {} }).ok).toBe(false);
    expect(validateListCallers({ callers: 'none' }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Delete all
// ---------------------------------------------------------------------------

describe('validateDeleteAll', () => {
  const deleted = (): Json => wire(DELETED.deleted);

  it.each([0, 1])('accepts clip %s', (clip) => {
    expect(validateDeleteAll({ deleted: { ...deleted(), clip } }).ok).toBe(true);
  });

  it('rejects clip values other than 0 or 1', () => {
    expect(validateDeleteAll({ deleted: { ...deleted(), clip: 2 } }).ok).toBe(false);
    expect(validateDeleteAll({ deleted: { ...deleted(), clip: true } }).ok).toBe(false);
  });

  it('rejects a count that is missing or not a number', () => {
    for (const key of ['tracks', 'callers', 'clip', 'sessions']) {
      expect(validateDeleteAll({ deleted: without(deleted(), key) }).ok, `missing ${key}`).toBe(false);
      expect(validateDeleteAll({ deleted: { ...deleted(), [key]: '1' } }).ok, `string ${key}`).toBe(false);
    }
  });

  it('rejects deleted that is not an object', () => {
    expect(validateDeleteAll({ deleted: 3 }).ok).toBe(false);
    expect(validateDeleteAll({ deleted: null }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Haunt
// ---------------------------------------------------------------------------

describe('validateHaunt', () => {
  it('accepts LiveInfo for a live track', () => {
    expect(validateHaunt(wire(LIVE_INFO)).ok).toBe(true);
  });

  it('accepts { ok: true } for a remember-only call', () => {
    expect(validateHaunt({ ok: true }).ok).toBe(true);
  });

  it('rejects { ok: false }', () => {
    expect(validateHaunt({ ok: false }).ok).toBe(false);
  });

  it.each(['screening', 'haunt'])('accepts phase %s', (phase) => {
    expect(validateHaunt({ ...wire(LIVE_INFO), phase }).ok).toBe(true);
  });

  it('rejects an unknown phase', () => {
    expect(validateHaunt({ ...wire(LIVE_INFO), phase: 'ended' }).ok).toBe(false);
  });

  it.each(['haunt', 'stop', null])('accepts pendingOwnerCommand %j', (pendingOwnerCommand) => {
    expect(validateHaunt({ ...wire(LIVE_INFO), pendingOwnerCommand }).ok).toBe(true);
  });

  it('rejects an unknown pendingOwnerCommand', () => {
    expect(validateHaunt({ ...wire(LIVE_INFO), pendingOwnerCommand: 'start' }).ok).toBe(false);
  });

  it('rejects a mix of both shapes that is neither', () => {
    expect(validateHaunt({ ok: true, phase: 'haunt' }).ok).toBe(true);
    expect(validateHaunt({ phase: 'haunt' }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Live
// ---------------------------------------------------------------------------

describe('validateLive', () => {
  it('accepts an empty list of calls', () => {
    expect(validateLive({ serverNowMs: 1, calls: [] }).ok).toBe(true);
  });

  it('rejects when one call is invalid', () => {
    const good = wire(LIVE.calls[0]);
    expect(validateLive({ serverNowMs: 1, calls: [good, without(good, 'status')] }).ok).toBe(false);
  });

  it('rejects serverNowMs that is not a number', () => {
    expect(validateLive({ serverNowMs: '1', calls: [] }).ok).toBe(false);
    expect(validateLive({ calls: [] }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Hostile input
// ---------------------------------------------------------------------------

describe('hostile input', () => {
  const ALL = CASES.map((c) => c.validate);

  it('does not throw on getters, prototypes or deep nesting', () => {
    const throwing = Object.defineProperty({}, 'ok', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    let deep: unknown = {};
    for (let i = 0; i < 2000; i++) deep = { tracks: [deep], calls: [deep], callers: [deep], lines: [deep] };
    const protoLike = JSON.parse('{"__proto__":{"ok":true},"constructor":{"prototype":{}}}') as unknown;
    for (const validate of ALL) {
      for (const raw of [throwing, deep, protoLike]) {
        expect(() => validate(raw)).not.toThrow();
        expect(validate(raw).ok).toBe(false);
      }
    }
  });

  it('keeps caller text as it is and does not alter markup', () => {
    const detail = wire(DETAIL);
    const lines = [{ role: 'caller', text: '<img src=x onerror=alert(1)>', atMs: 1 }];
    const result = validateTrackDetail({ ...detail, lines }) as { ok: boolean; value?: { lines: unknown } };
    expect(result.ok).toBe(true);
    expect(result.value?.lines).toEqual(lines);
  });
});
