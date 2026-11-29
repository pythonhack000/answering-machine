// @project core
import { describe, expect, it } from 'vitest';
import { buildBrief } from '../../src/core';
import type { Brief, CallFacts, Classification, Lang } from '../../src/core';
import { initialState } from '../../src/core/machine/state';
import {
  parseBrief,
  parseCtx,
  parseDialogue,
  parseFlags,
  parseMeta,
  parseRow,
  parseState,
} from '../../src/worker/db/rows';
import type {
  CallMeta,
  CallRow,
  CtxSnapshot,
  StoredLine,
} from '../../src/worker/db/rows';
import { TEST_NUMBER, TEST_NUMBER_CONFIG, stateAt } from '../core/helpers/machine-fixtures';

// W49: structural validators for the JSON columns of a message row, and the
// degraded view parseRow returns instead of throwing (US-15.6, US-29.5, design 5.2).
//
// Contract assumed from the task text, to be matched by W50:
//   parseState, parseDialogue, parseFlags, parseCtx, parseMeta, parseBrief
//     (json: string) => Result<T, 'not_json' | 'bad_shape'>
//   parseRow(row: CallRow, ownerLang: Lang) => ParsedRow, never throws.
//     ParsedRow: { state, ctx, meta, lines, flags, brief, issues }
//     brief is null while the row is live or classifying. issues lists the columns
//     that failed ('bad_state' | 'bad_ctx' | 'bad_meta' | 'bad_dialogue' | 'bad_flags'
//     | 'bad_brief').
//   The task text calls the last function `loadRow`, W50 calls it `parseRow`. The
//   test uses the W50 name.
// All data below is invented. The number is in the +992 90 000 0000 style.

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CLASSIFICATION: Classification = {
  kind: 'REAL',
  confidence: 0.9,
  reason: 'Asked about the listing and left a number.',
  summary: 'Saw the listing. Asked about the mileage.',
  callerName: 'Test Caller',
  callbackNumber: null,
  numberRefused: false,
  ticks: ['please_call'],
  claimsReal: false,
  callerLang: 'en',
};

const FACTS: CallFacts = {
  confirmedNumber: TEST_NUMBER,
  numberRefused: false,
  callerLang: 'en',
  haunted: false,
  hauntMs: null,
  claimedRealWhileHaunted: false,
  quietHours: false,
  transcript: 'MACHINE: Who is calling?\nCALLER: Test Caller about the listing.',
  source: 'call',
};

const REAL_BRIEF: Brief = buildBrief({ ok: true, value: CLASSIFICATION }, FACTS, 'en');
const SCAM_BRIEF: Brief = buildBrief(
  { ok: true, value: { ...CLASSIFICATION, kind: 'SCAM', callerLang: 'ru' } },
  { ...FACTS, callerLang: 'ru' },
  'en',
);
const UNCLASSIFIED_BRIEF: Brief = buildBrief('failed_twice', FACTS, 'en');

const CTX: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: true,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: TEST_NUMBER_CONFIG,
};

const META: CallMeta = { haveName: true, haveReason: false, lastHauntMove: null };

const LINES: readonly StoredLine[] = [
  { r: 'm', say: { kind: 'template', key: 'greeting', lang: 'en' }, at: 1_000, p: 'screen' },
  { r: 'c', t: 'Hello, about the listing', at: 2_000, p: 'screen' },
  { r: 'm', say: { kind: 'generated', text: 'Which item is it?', lang: 'en' }, at: 3_000, p: 'screen' },
  { r: 'm', say: { kind: 'stall', index: 2, lang: 'en' }, at: 4_000, p: 'haunt' },
  { r: 'm', say: { kind: 'personal', text: 'I am in class.', lang: 'en' }, at: 5_000, p: 'screen' },
];

const json = (x: unknown): string => JSON.stringify(x);

// Every column of a call row, with plain valid values. BLOB columns are null.
function rawRow(over: Partial<CallRow> = {}): CallRow {
  return {
    id: 'AAAAAAAAAAAAAAAAAAAAAA',
    token_hash: null,
    created_at: 1_000,
    last_activity_at: 2_000,
    ended_at: 3_000,
    status: 'done',
    source: 'call',
    page: 'default',
    caller_lang: 'en',
    state_json: json(stateAt('ended')),
    ctx_json: json(CTX),
    meta_json: json(META),
    version: 5,
    busy_until: 0,
    pending_cmd: null,
    dialogue_json: json(LINES),
    flags_json: json(['urgent']),
    phone_e164: '+992900000000',
    phone_status: 'confirmed',
    phone_hash: null,
    device_hash: null,
    caller_id: null,
    kind: 'REAL',
    confidence: 0.9,
    urgent: 0,
    brief_json: json(REAL_BRIEF),
    haunted: 0,
    haunt_started_at: null,
    haunt_ms: null,
    model_calls: 3,
    haunt_model_calls: 0,
    audio_bytes: 0,
    end_reason: 'completed',
    notify_after: null,
    read: 0,
    ...over,
  };
}

const NOT_JSON: readonly string[] = ['', ' ', '{', '[1,', 'undefined', 'nope', '{"a":}', "{'a':1}"];

const asRecord = (x: unknown): Record<string, unknown> =>
  JSON.parse(JSON.stringify(x)) as Record<string, unknown>;

// ---------------------------------------------------------------------------
// state_json
// ---------------------------------------------------------------------------

describe('parseState', () => {
  it('accepts valid states and returns them unchanged', () => {
    for (const s of [initialState('en', false), stateAt('thinking'), stateAt('haunt'), stateAt('ended')]) {
      const r = parseState(json(s));
      expect(r.ok, s.tag).toBe(true);
      if (r.ok) expect(r.value).toEqual(s);
    }
  });

  it('goes through isCallState: a negative counter or an unknown tag fails', () => {
    const negative = asRecord(initialState('en', false));
    (negative['data'] as Record<string, unknown>)['questionsAsked'] = -1;
    expect(parseState(json(negative))).toEqual({ ok: false, error: 'bad_shape' });

    const unknownTag = { ...asRecord(initialState('en', false)), tag: 'sleeping' };
    expect(parseState(json(unknownTag))).toEqual({ ok: false, error: 'bad_shape' });
  });

  it('fails with bad_shape on valid JSON of the wrong type', () => {
    for (const x of [null, 1, 'idle', [], {}, { tag: 'idle' }, { tag: 'idle', data: null }]) {
      expect(parseState(json(x)), json(x)).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('fails with not_json on text that is not JSON', () => {
    for (const s of NOT_JSON) {
      expect(parseState(s), s).toEqual({ ok: false, error: 'not_json' });
    }
  });
});

// ---------------------------------------------------------------------------
// dialogue_json
// ---------------------------------------------------------------------------

describe('parseDialogue', () => {
  it('accepts caller lines and machine lines of every SpeakSpec kind, in both phases', () => {
    const r = parseDialogue(json(LINES));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(LINES);
  });

  it('accepts an empty list', () => {
    expect(parseDialogue('[]')).toEqual({ ok: true, value: [] });
  });

  it('rejects a value that is not an array', () => {
    for (const x of [null, 1, 'x', {}, { r: 'c', t: 'x', at: 1, p: 'screen' }]) {
      expect(parseDialogue(json(x)), json(x)).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('rejects a line with a wrong type or a missing field', () => {
    const bad: readonly unknown[] = [
      null,
      'line',
      [],
      {},
      { r: 'x', t: 'a', at: 1, p: 'screen' },
      { r: 'c', at: 1, p: 'screen' },
      { r: 'c', t: 5, at: 1, p: 'screen' },
      { r: 'c', t: 'a', p: 'screen' },
      { r: 'c', t: 'a', at: '1', p: 'screen' },
      { r: 'c', t: 'a', at: -1, p: 'screen' },
      { r: 'c', t: 'a', at: 1.5, p: 'screen' },
      { r: 'c', t: 'a', at: 1 },
      { r: 'c', t: 'a', at: 1, p: 'other' },
      { r: 'm', at: 1, p: 'screen' },
      { r: 'm', say: null, at: 1, p: 'screen' },
      { r: 'm', say: 'greeting', at: 1, p: 'screen' },
      { r: 'm', say: { kind: 'template', key: 'greeting' }, at: 1, p: 'screen' },
      { r: 'm', say: { kind: 'template', key: 'greeting', lang: 'de' }, at: 1, p: 'screen' },
      { r: 'm', say: { kind: 'template', key: 7, lang: 'en' }, at: 1, p: 'screen' },
      { r: 'm', say: { kind: 'generated', lang: 'en' }, at: 1, p: 'screen' },
      { r: 'm', say: { kind: 'generated', text: 3, lang: 'en' }, at: 1, p: 'screen' },
      { r: 'm', say: { kind: 'stall', index: 'a', lang: 'en' }, at: 1, p: 'haunt' },
      { r: 'm', say: { kind: 'stall', index: -1, lang: 'en' }, at: 1, p: 'haunt' },
      { r: 'm', say: { kind: 'personal', lang: 'en' }, at: 1, p: 'screen' },
      { r: 'm', say: { kind: 'mystery', text: 'x', lang: 'en' }, at: 1, p: 'screen' },
    ];
    for (const line of bad) {
      expect(parseDialogue(json([line])), json(line)).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('rejects a list where one line among valid ones is broken', () => {
    const mixed = [LINES[0], { r: 'c', t: 1, at: 1, p: 'screen' }, LINES[1]];
    expect(parseDialogue(json(mixed))).toEqual({ ok: false, error: 'bad_shape' });
  });

  it('fails with not_json on text that is not JSON', () => {
    for (const s of NOT_JSON) {
      expect(parseDialogue(s), s).toEqual({ ok: false, error: 'not_json' });
    }
  });
});

// ---------------------------------------------------------------------------
// flags_json
// ---------------------------------------------------------------------------

describe('parseFlags', () => {
  it('accepts an empty list and every known reason', () => {
    expect(parseFlags('[]')).toEqual({ ok: true, value: [] });
    const all = ['urgent', 'language_note', 'number_refused', 'caller_said_real_while_haunted'];
    const r = parseFlags(json(all));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value).toEqual(all);
  });

  it('rejects a non-array, an unknown reason and a non-string entry', () => {
    for (const x of ['urgent', {}, null, 1, ['nope'], [1], ['urgent', 'nope'], [null], [['urgent']]]) {
      expect(parseFlags(json(x)), json(x)).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('fails with not_json on text that is not JSON', () => {
    for (const s of NOT_JSON) {
      expect(parseFlags(s), s).toEqual({ ok: false, error: 'not_json' });
    }
  });
});

// ---------------------------------------------------------------------------
// ctx_json
// ---------------------------------------------------------------------------

describe('parseCtx', () => {
  it('accepts a snapshot with each greeting kind and each rule', () => {
    const greetings: readonly CtxSnapshot['greeting'][] = [
      { kind: 'standard', key: 'greeting' },
      { kind: 'page', key: 'greeting' },
      { kind: 'personal', text: 'Mom, I am in class.' },
    ];
    for (const greeting of greetings) {
      for (const rule of ['answer', 'ignore', 'haunt', 'not_now', 'never'] as const) {
        const ctx: CtxSnapshot = { ...CTX, rule, greeting };
        const r = parseCtx(json(ctx));
        expect(r.ok, `${rule} ${greeting.kind}`).toBe(true);
        if (r.ok) expect(r.value).toEqual(ctx);
      }
    }
  });

  it('rejects wrong types and unknown values', () => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['rule', 'maybe'],
      ['rule', 3],
      ['rule', null],
      ['quietHours', 'no'],
      ['quietHours', 0],
      ['hauntEnabled', null],
      ['hauntEnabled', 'true'],
      ['deviceFlaggedScam', 1],
      ['greeting', null],
      ['greeting', 'greeting'],
      ['greeting', { kind: 'standard' }],
      ['greeting', { kind: 'standard', key: 5 }],
      ['greeting', { kind: 'personal' }],
      ['greeting', { kind: 'personal', text: 5 }],
      ['greeting', { kind: 'other', key: 'greeting' }],
      ['numberConfig', null],
      ['numberConfig', {}],
      ['numberConfig', { defaultCountry: null }],
      ['numberConfig', { defaultCountry: { callingCode: 992, nationalLength: [9], trunkPrefix: null } }],
      ['numberConfig', { defaultCountry: { callingCode: '992', nationalLength: 9, trunkPrefix: null } }],
      ['numberConfig', { defaultCountry: { callingCode: '992', nationalLength: ['9'], trunkPrefix: null } }],
      ['numberConfig', { defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: 0 } }],
    ];
    for (const [field, bad] of cases) {
      const r = { ...asRecord(CTX), [field]: bad };
      expect(parseCtx(json(r)), `${field}=${json(bad)}`).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('rejects a snapshot with a missing field', () => {
    for (const field of Object.keys(CTX)) {
      const r = asRecord(CTX);
      delete r[field];
      expect(parseCtx(json(r)), `missing ${field}`).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('rejects valid JSON that is not an object', () => {
    for (const x of [null, 1, 'x', [], [CTX]]) {
      expect(parseCtx(json(x)), json(x)).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('fails with not_json on text that is not JSON', () => {
    for (const s of NOT_JSON) {
      expect(parseCtx(s), s).toEqual({ ok: false, error: 'not_json' });
    }
  });
});

// ---------------------------------------------------------------------------
// meta_json
// ---------------------------------------------------------------------------

describe('parseMeta', () => {
  it('accepts a meta record with and without a last Haunt move', () => {
    for (const move of [null, 'mishear', 'ask_repeat', 'wander', 'irrelevant_question', 'almost_code', 'spooky', 'narrate', 'start_over'] as const) {
      const meta: CallMeta = { ...META, lastHauntMove: move };
      const r = parseMeta(json(meta));
      expect(r.ok, String(move)).toBe(true);
      if (r.ok) expect(r.value).toEqual(meta);
    }
  });

  it('rejects wrong types, an unknown move and missing fields', () => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['haveName', 'yes'],
      ['haveName', null],
      ['haveReason', 1],
      ['lastHauntMove', 'dance'],
      ['lastHauntMove', 4],
    ];
    for (const [field, bad] of cases) {
      const r = { ...asRecord(META), [field]: bad };
      expect(parseMeta(json(r)), `${field}=${json(bad)}`).toEqual({ ok: false, error: 'bad_shape' });
    }
    for (const field of Object.keys(META)) {
      const r = asRecord(META);
      delete r[field];
      expect(parseMeta(json(r)), `missing ${field}`).toEqual({ ok: false, error: 'bad_shape' });
    }
    for (const x of [null, 1, 'x', [], [META]]) {
      expect(parseMeta(json(x)), json(x)).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('fails with not_json on text that is not JSON', () => {
    for (const s of NOT_JSON) {
      expect(parseMeta(s), s).toEqual({ ok: false, error: 'not_json' });
    }
  });
});

// ---------------------------------------------------------------------------
// brief_json
// ---------------------------------------------------------------------------

describe('parseBrief', () => {
  it('accepts the briefs the core builds, for every kind', () => {
    for (const b of [REAL_BRIEF, SCAM_BRIEF, UNCLASSIFIED_BRIEF]) {
      const r = parseBrief(json(b));
      expect(r.ok, b.kind).toBe(true);
      if (r.ok) expect(r.value).toEqual(b);
    }
  });

  it('accepts every phone status', () => {
    const phones: readonly Brief['phone'][] = [
      { status: 'confirmed', e164: TEST_NUMBER },
      { status: 'refused' },
      { status: 'withheld' },
    ];
    for (const phone of phones) {
      // Call back is only offered with a confirmed number, so a refused or
      // withheld number must come with the call-back flags off.
      const offered = phone.status === 'confirmed';
      const brief = { ...REAL_BRIEF, phone, callbackAllowed: offered, phoneTappable: offered };
      expect(parseBrief(json(brief)).ok, phone.status).toBe(true);
    }
  });

  it('rejects wrong types and unknown values', () => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['kind', 'MAYBE'],
      ['kind', null],
      ['kind', 1],
      ['confidence', 'high'],
      ['confidence', Number.NaN],
      ['reason', 5],
      ['summary', 5],
      ['callerName', 5],
      ['phone', null],
      ['phone', 'confirmed'],
      ['phone', { status: 'confirmed' }],
      ['phone', { status: 'confirmed', e164: 5 }],
      ['phone', { status: 'unknown' }],
      ['callerLang', 'de'],
      ['ownerLang', 'de'],
      ['ticks', 'urgent'],
      ['ticks', ['sing']],
      ['ticks', [1]],
      ['urgent', 'no'],
      ['callbackAllowed', 1],
      ['doNotCallBack', null],
      ['phoneTappable', 'false'],
      ['reasonFirst', 0],
      ['reasonKey', 'nope'],
      ['transcriptMarker', 'maybe'],
      ['haunted', 'yes'],
      ['hauntMs', '5'],
      ['claimedRealWhileHaunted', 2],
      ['transcript', 5],
      ['transcript', null],
    ];
    for (const [field, bad] of cases) {
      const r = { ...asRecord(REAL_BRIEF), [field]: bad };
      // NaN becomes null in JSON, which is also invalid for `confidence` here.
      expect(parseBrief(json(r)), `${field}=${String(bad)}`).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('rejects a brief with a missing field', () => {
    for (const field of Object.keys(REAL_BRIEF)) {
      const r = asRecord(REAL_BRIEF);
      delete r[field];
      expect(parseBrief(json(r)), `missing ${field}`).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('rejects valid JSON that is not an object', () => {
    for (const x of [null, 1, 'REAL', [], [REAL_BRIEF]]) {
      expect(parseBrief(json(x)), json(x)).toEqual({ ok: false, error: 'bad_shape' });
    }
  });

  it('fails with not_json on text that is not JSON', () => {
    for (const s of NOT_JSON) {
      expect(parseBrief(s), s).toEqual({ ok: false, error: 'not_json' });
    }
  });
});

describe('validators never throw', () => {
  it('returns a Result for odd strings, deep nesting and huge numbers', () => {
    const odd: readonly string[] = [
      ...NOT_JSON,
      '"\\u0000"',
      '[' .repeat(500) + ']'.repeat(500),
      '{"tag":"idle","data":{"questionsAsked":1e999}}',
      '{"__proto__":{"tag":"idle"}}',
      '{"constructor":{"prototype":{}}}',
    ];
    const fns = [parseState, parseDialogue, parseFlags, parseCtx, parseMeta, parseBrief];
    for (const fn of fns) {
      for (const s of odd) {
        expect(() => fn(s), `${fn.name} ${s.slice(0, 20)}`).not.toThrow();
        expect(typeof fn(s).ok).toBe('boolean');
      }
    }
  });
});

// ---------------------------------------------------------------------------
// parseRow
// ---------------------------------------------------------------------------

describe('parseRow: a healthy row', () => {
  it('returns every parsed column and no issues', () => {
    const p = parseRow(rawRow(), 'en');
    expect(p.issues).toEqual([]);
    expect(p.state).toEqual(stateAt('ended'));
    expect(p.ctx).toEqual(CTX);
    expect(p.meta).toEqual(META);
    expect(p.lines).toEqual(LINES);
    expect(p.flags).toEqual(['urgent']);
    expect(p.brief).toEqual(REAL_BRIEF);
  });

  it('keeps brief null while the call is live or classifying', () => {
    for (const status of ['live', 'classifying'] as const) {
      const p = parseRow(
        rawRow({ status, brief_json: null, state_json: json(stateAt('listening')) }),
        'en',
      );
      expect(p.brief, status).toBeNull();
      expect(p.issues, status).toEqual([]);
    }
  });
});

describe('parseRow: degraded views', () => {
  it('never throws, whatever the JSON columns hold', () => {
    const junk: readonly string[] = [...NOT_JSON, 'null', '1', '[]', '{}', json({ a: 1 })];
    for (const s of junk) {
      for (const status of ['live', 'classifying', 'done'] as const) {
        const row = rawRow({
          status,
          state_json: s,
          ctx_json: s,
          meta_json: s,
          dialogue_json: s,
          flags_json: s,
          brief_json: s,
        });
        expect(() => parseRow(row, 'en'), `${status} ${s}`).not.toThrow();
      }
    }
  });

  it('turns a done row with a broken brief into an UNCLASSIFIED view with no call-back', () => {
    for (const brief_json of ['{', 'null', '[]', json({ ...REAL_BRIEF, kind: 'MAYBE' })]) {
      const p = parseRow(rawRow({ brief_json }), 'ru');
      expect(p.issues, brief_json).toContain('bad_brief');
      expect(p.brief?.kind, brief_json).toBe('UNCLASSIFIED');
      expect(p.brief?.callbackAllowed, brief_json).toBe(false);
      expect(p.brief?.phoneTappable, brief_json).toBe(false);
      expect(p.brief?.doNotCallBack, brief_json).toBe(false);
      expect(p.brief?.reasonKey, brief_json).toBe('could_not_classify');
      expect(p.brief?.ownerLang, brief_json).toBe('ru' satisfies Lang);
    }
  });

  it('turns a done row with no brief at all into an UNCLASSIFIED view', () => {
    const p = parseRow(rawRow({ brief_json: null }), 'en');
    expect(p.brief?.kind).toBe('UNCLASSIFIED');
    expect(p.brief?.callbackAllowed).toBe(false);
  });

  it('never invents REAL or SCAM when the stored kind column says so but the brief is broken', () => {
    for (const kind of ['REAL', 'SCAM'] as const) {
      const p = parseRow(rawRow({ kind, brief_json: '{' }), 'en');
      expect(p.brief?.kind, kind).toBe('UNCLASSIFIED');
      expect(p.brief?.callbackAllowed, kind).toBe(false);
    }
  });

  it('keeps the readable lines of a broken dialogue', () => {
    const broken = [LINES[0], { r: 'c', t: 42, at: 1, p: 'screen' }, null, LINES[1], 'text', LINES[2]];
    const p = parseRow(rawRow({ dialogue_json: json(broken) }), 'en');
    expect(p.issues).toContain('bad_dialogue');
    expect(p.lines).toEqual([LINES[0], LINES[1], LINES[2]]);
  });

  it('returns no lines for a dialogue that is not JSON or not a list', () => {
    for (const dialogue_json of ['{', '', 'null', '{}', '"x"']) {
      const p = parseRow(rawRow({ dialogue_json }), 'en');
      expect(p.issues, dialogue_json).toContain('bad_dialogue');
      expect(p.lines, dialogue_json).toEqual([]);
    }
  });

  it('puts the readable caller text into the transcript of a degraded brief', () => {
    const p = parseRow(rawRow({ brief_json: '{' }), 'en');
    expect(p.brief?.transcript).toContain('Hello, about the listing');
  });

  it('degrades a bad flags column to no flags and reports it', () => {
    const p = parseRow(rawRow({ flags_json: '["nope"]' }), 'en');
    expect(p.flags).toEqual([]);
    expect(p.issues).toContain('bad_flags');
  });

  it('reports a bad ctx or meta column and leaves it null', () => {
    const p = parseRow(rawRow({ ctx_json: '{', meta_json: '[]' }), 'en');
    expect(p.ctx).toBeNull();
    expect(p.meta).toBeNull();
    expect(p.issues).toContain('bad_ctx');
    expect(p.issues).toContain('bad_meta');
  });

  it('degrades one broken column without touching the others', () => {
    const p = parseRow(rawRow({ flags_json: '{' }), 'en');
    expect(p.issues).toEqual(['bad_flags']);
    expect(p.lines).toEqual(LINES);
    expect(p.brief).toEqual(REAL_BRIEF);
    expect(p.state).toEqual(stateAt('ended'));
  });
});

describe('parseRow: a bad live state', () => {
  it('reports bad_state so the caller can end the call, and returns a null state', () => {
    const bad = asRecord(initialState('en', false));
    (bad['data'] as Record<string, unknown>)['questionsAsked'] = -1;
    for (const state_json of ['{', json(bad), json({ tag: 'sleeping', data: {} }), 'null']) {
      const p = parseRow(
        rawRow({ status: 'live', state_json, brief_json: null, end_reason: null, ended_at: null }),
        'en',
      );
      expect(p.issues, state_json).toContain('bad_state');
      expect(p.state, state_json).toBeNull();
    }
  });

  it('does not report bad_state for a valid live state', () => {
    const p = parseRow(
      rawRow({ status: 'live', state_json: json(stateAt('asking')), brief_json: null }),
      'en',
    );
    expect(p.issues).not.toContain('bad_state');
    expect(p.state?.tag).toBe('asking');
  });

  it('keeps the lines of a live row whose state is bad', () => {
    const p = parseRow(
      rawRow({ status: 'live', state_json: '{', brief_json: null }),
      'en',
    );
    expect(p.lines).toEqual(LINES);
  });
});
