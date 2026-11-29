// @project core
import { describe, expect, it } from 'vitest';
import { buildBrief, hauntElapsedMs } from '../../src/core';
import type { Brief, CallFacts, Classification, Lang } from '../../src/core';
import { initialState } from '../../src/core/machine/state';
import type { TrackDetail, TrackSummary } from '../../src/shared/api';
import type { TrackRow } from '../../src/worker/db/calls-query';
import type { CallMeta, CtxSnapshot, StoredLine } from '../../src/worker/db/rows';
import { toDetail, toSummary } from '../../src/worker/db/tracks';
import { TEST_NUMBER, TEST_NUMBER_CONFIG, stateAt } from '../core/helpers/machine-fixtures';

// W66: row to `TrackSummary` and `TrackDetail` (US-22.3 to 22.6, US-23.1, US-28.2).
// Red until W67 adds `src/worker/db/tracks.ts`.
//
// Contract assumed from the task text, to be matched by W67:
//   toSummary(row: TrackRow, serverNowMs: number, ownerLang: Lang): TrackSummary
//   toDetail(row: TrackRow, serverNowMs: number, ownerLang: Lang): TrackDetail
//   Both are pure and never throw. `TrackRow` is the row `db/calls-query.ts` returns: no
//   hash columns, plus `caller_name`, `repeat_count` and `ghost_ids`. The clock comes in as
//   `serverNowMs`. `ownerLang` is used only for the UNCLASSIFIED brief of a broken row
//   (`parseRow`, W50).
//
// Mapping the tests pin:
//   - `brief`: null unless `status` is 'done'. A summary carries the brief without
//     `transcript`. A detail carries the whole brief.
//   - `caller`: `{ id: caller_id, name: caller_name }` only when the owner named the caller.
//     It is never built from `brief.callerName` (the name the model heard).
//   - `held`: `notify_after` is not null and is greater than `serverNowMs`.
//   - `page`: `resolvePage(row.page)`.
//   - `live`: null unless `status` is 'live'. For a live row:
//       phase 'haunt' when the stored state is the `haunt` state, else 'screening'.
//       In Haunt: `hauntStartedAtMs = row.haunt_started_at` and
//       `hauntMs = hauntElapsedMs(haunt_started_at, serverNowMs)`, so at most 600 000.
//       Otherwise `hauntStartedAtMs` is null and `hauntMs` is 0.
//       `serverNowMs` is the argument. `pendingOwnerCommand` is `pending_cmd`.
//   - `lines` (detail only): the stored dialogue in stored order. A caller line is
//     `{ role: 'caller', text, atMs }`. A machine line is `{ role: 'machine', say, atMs }`
//     with the `SpeakSpec` untouched. The `r`, `t`, `at` and `p` names do not leak.
//   - A row that fails validation degrades to an UNCLASSIFIED brief with no call-back and
//     the readable lines. No exception.
//
// All data below is invented. The number is in the +992 90 000 0000 style.

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CLASSIFICATION: Classification = {
  kind: 'REAL',
  confidence: 0.9,
  reason: 'Asked about the listing and left a number.',
  summary: 'Saw the listing. Asked about the mileage.',
  callerName: 'Model Heard Name',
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
  { r: 'c', t: 'Number is [number]', at: 6_000, p: 'screen' },
];

const json = (x: unknown): string => JSON.stringify(x);

const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
const NOW = T0 + 1_000_000;
const MIN = 60_000;
const HAUNT_CAP = 600_000;

// Every field of a TrackRow, with plain valid values for a finished REAL call.
function trackRow(over: Partial<TrackRow> = {}): TrackRow {
  return {
    id: 'AAAAAAAAAAAAAAAAAAAAAA',
    created_at: T0,
    last_activity_at: T0 + 2_000,
    ended_at: T0 + 3_000,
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
    caller_name: null,
    repeat_count: 1,
    ghost_ids: [],
    ...over,
  };
}

function liveRow(over: Partial<TrackRow> = {}): TrackRow {
  return trackRow({
    status: 'live',
    state_json: json(stateAt('asking')),
    brief_json: null,
    kind: null,
    confidence: null,
    ended_at: null,
    end_reason: null,
    ...over,
  });
}

function hauntRow(startedAt: number, over: Partial<TrackRow> = {}): TrackRow {
  return liveRow({
    state_json: json(stateAt('haunt', { questionsAsked: 2 }, { startedAtMs: startedAt })),
    haunted: 1,
    haunt_started_at: startedAt,
    ...over,
  });
}

const SUMMARY_KEYS = [
  'brief',
  'caller',
  'createdAt',
  'flags',
  'ghostIds',
  'held',
  'id',
  'live',
  'page',
  'read',
  'repeatCount',
  'source',
  'status',
];

const sorted = (x: object): string[] => Object.keys(x).sort();

// ---------------------------------------------------------------------------
// Plain fields
// ---------------------------------------------------------------------------

describe('toSummary: plain fields', () => {
  it('maps a finished row to the summary shape and nothing more', () => {
    const s = toSummary(trackRow({ read: 1, repeat_count: 3, ghost_ids: ['b', 'c'] }), NOW, 'en');
    expect(sorted(s)).toEqual(SUMMARY_KEYS);
    expect(s.id).toBe('AAAAAAAAAAAAAAAAAAAAAA');
    expect(s.createdAt).toBe(T0);
    expect(s.status).toBe('done');
    expect(s.source).toBe('call');
    expect(s.page).toBe('default');
    expect(s.read).toBe(true);
    expect(s.held).toBe(false);
    expect(s.flags).toEqual(['urgent']);
    expect(s.repeatCount).toBe(3);
    expect(s.ghostIds).toEqual(['b', 'c']);
    expect(s.live).toBeNull();
  });

  it('turns the read column into a boolean', () => {
    expect(toSummary(trackRow({ read: 0 }), NOW, 'en').read).toBe(false);
    expect(toSummary(trackRow({ read: 1 }), NOW, 'en').read).toBe(true);
  });

  it('keeps the source and the page', () => {
    const s = toSummary(trackRow({ source: 'check_message', page: 'page100' }), NOW, 'en');
    expect(s.source).toBe('check_message');
    expect(s.page).toBe('page100');
  });

  it('maps an unknown stored page to default', () => {
    for (const page of ['', 'PAGE100', '__proto__', 'nope']) {
      expect(toSummary(trackRow({ page }), NOW, 'en').page, page).toBe('default');
    }
  });

  it('keeps up to five ghost ids in the given order', () => {
    const ids = ['e', 'd', 'c', 'b', 'a'];
    expect(toSummary(trackRow({ ghost_ids: ids }), NOW, 'en').ghostIds).toEqual(ids);
  });

  it('leaks no column of the row: no hash, token, JSON column or counter', () => {
    const text = JSON.stringify(toDetail(trackRow({ caller_id: 'k', caller_name: 'Aziz' }), NOW, 'en'));
    for (const word of [
      'token_hash',
      'device_hash',
      'phone_hash',
      'state_json',
      'ctx_json',
      'meta_json',
      'dialogue_json',
      'brief_json',
      'busy_until',
      'audio_bytes',
      'model_calls',
      'notify_after',
      'phone_e164',
    ]) {
      expect(text, word).not.toContain(word);
    }
  });
});

// ---------------------------------------------------------------------------
// brief
// ---------------------------------------------------------------------------

describe('brief', () => {
  it('is null while the call is live or classifying (US-22.3)', () => {
    for (const status of ['live', 'classifying'] as const) {
      const row = trackRow({
        status,
        state_json: json(stateAt('listening')),
        brief_json: null,
        kind: null,
        confidence: null,
      });
      expect(toSummary(row, NOW, 'en').brief, status).toBeNull();
      expect(toDetail(row, NOW, 'en').brief, status).toBeNull();
    }
  });

  it('is null for a live row even when brief_json holds text', () => {
    const row = liveRow({ brief_json: json(REAL_BRIEF) });
    expect(toSummary(row, NOW, 'en').brief).toBeNull();
    expect(toDetail(row, NOW, 'en').brief).toBeNull();
  });

  it('is the stored brief without `transcript` in a summary', () => {
    const s = toSummary(trackRow(), NOW, 'en');
    expect(s.brief).not.toBeNull();
    expect(s.brief).not.toHaveProperty('transcript');
    const { transcript: _transcript, ...rest } = REAL_BRIEF;
    expect(s.brief).toEqual(rest);
  });

  it('is the whole stored brief, transcript included, in a detail', () => {
    const d = toDetail(trackRow(), NOW, 'en');
    expect(d.brief).toEqual(REAL_BRIEF);
    expect(d.brief?.transcript).toContain('Test Caller about the listing');
  });

  it('keeps the SCAM brief flags: no call-back, not tappable', () => {
    const row = trackRow({ kind: 'SCAM', brief_json: json(SCAM_BRIEF) });
    for (const b of [toSummary(row, NOW, 'en').brief, toDetail(row, NOW, 'en').brief]) {
      expect(b?.kind).toBe('SCAM');
      expect(b?.callbackAllowed).toBe(false);
      expect(b?.phoneTappable).toBe(false);
      expect(b?.doNotCallBack).toBe(true);
    }
  });

  it('does not mutate the stored object it was given', () => {
    const row = trackRow();
    const copy = structuredClone(row);
    toSummary(row, NOW, 'en');
    toDetail(row, NOW, 'en');
    expect(row).toEqual(copy);
  });
});

// ---------------------------------------------------------------------------
// caller: the owner-given name only (US-22.5)
// ---------------------------------------------------------------------------

describe('caller', () => {
  it('is null when the owner has not named the caller', () => {
    expect(toSummary(trackRow({ caller_id: null, caller_name: null }), NOW, 'en').caller).toBeNull();
  });

  it('is the owner-given name and id when the caller is named', () => {
    const s = toSummary(trackRow({ caller_id: 'CALLER1', caller_name: 'Aziz' }), NOW, 'en');
    expect(s.caller).toEqual({ id: 'CALLER1', name: 'Aziz' });
  });

  it('never takes the name the model heard (brief.callerName)', () => {
    expect(REAL_BRIEF.callerName).toBe('Model Heard Name');
    const unnamed = toSummary(trackRow(), NOW, 'en');
    expect(unnamed.caller).toBeNull();
    expect(unnamed.brief?.callerName).toBe('Model Heard Name');

    const named = toSummary(trackRow({ caller_id: 'CALLER1', caller_name: 'Aziz' }), NOW, 'en');
    expect(named.caller?.name).toBe('Aziz');
    expect(named.brief?.callerName).toBe('Model Heard Name');
  });

  it('is null when the id is set but the name is missing, and the other way round', () => {
    expect(toSummary(trackRow({ caller_id: 'CALLER1', caller_name: null }), NOW, 'en').caller).toBeNull();
    expect(toSummary(trackRow({ caller_id: null, caller_name: 'Aziz' }), NOW, 'en').caller).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// held (US-22.4)
// ---------------------------------------------------------------------------

describe('held', () => {
  it('is true only while notify_after is in the future', () => {
    expect(toSummary(trackRow({ notify_after: NOW + 1 }), NOW, 'en').held).toBe(true);
    expect(toSummary(trackRow({ notify_after: Number.MAX_SAFE_INTEGER }), NOW, 'en').held).toBe(true);
  });

  it('is false at the instant it ends, after it, and when there is no snooze', () => {
    expect(toSummary(trackRow({ notify_after: NOW }), NOW, 'en').held).toBe(false);
    expect(toSummary(trackRow({ notify_after: NOW - 1 }), NOW, 'en').held).toBe(false);
    expect(toSummary(trackRow({ notify_after: null }), NOW, 'en').held).toBe(false);
  });

  it('follows the clock it is given', () => {
    const row = trackRow({ notify_after: NOW + 5_000 });
    expect(toSummary(row, NOW, 'en').held).toBe(true);
    expect(toSummary(row, NOW + 5_000, 'en').held).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// live (US-22.3, US-28.2)
// ---------------------------------------------------------------------------

describe('live', () => {
  it('is null for classifying and done rows', () => {
    expect(toSummary(trackRow({ status: 'done' }), NOW, 'en').live).toBeNull();
    expect(
      toSummary(trackRow({ status: 'classifying', brief_json: null, kind: null }), NOW, 'en').live,
    ).toBeNull();
  });

  it('is a screening view with no Haunt counter for a live call outside Haunt', () => {
    const live = toSummary(liveRow(), NOW, 'en').live;
    expect(live).toEqual({
      phase: 'screening',
      hauntStartedAtMs: null,
      hauntMs: 0,
      serverNowMs: NOW,
      pendingOwnerCommand: null,
    });
  });

  it('uses hauntElapsedMs(startedAt, serverNowMs) for a call in Haunt', () => {
    const startedAt = NOW - 6 * MIN - 12_000;
    const live = toSummary(hauntRow(startedAt), NOW, 'en').live;
    expect(live?.phase).toBe('haunt');
    expect(live?.hauntStartedAtMs).toBe(startedAt);
    expect(live?.hauntMs).toBe(hauntElapsedMs(startedAt, NOW));
    expect(live?.hauntMs).toBe(6 * MIN + 12_000);
    expect(live?.serverNowMs).toBe(NOW);
  });

  it('counts from the clock it is given, so a later response shows a larger value', () => {
    const startedAt = NOW - MIN;
    const a = toSummary(hauntRow(startedAt), NOW, 'en').live?.hauntMs;
    const b = toSummary(hauntRow(startedAt), NOW + 5_000, 'en').live?.hauntMs;
    expect(a).toBe(MIN);
    expect(b).toBe(MIN + 5_000);
  });

  it('is capped at 600 000 ms', () => {
    for (const elapsed of [HAUNT_CAP, HAUNT_CAP + 1, 20 * MIN, 24 * 60 * MIN]) {
      const live = toSummary(hauntRow(NOW - elapsed), NOW, 'en').live;
      expect(live?.hauntMs, String(elapsed)).toBe(HAUNT_CAP);
    }
    expect(toSummary(hauntRow(NOW - (HAUNT_CAP - 1)), NOW, 'en').live?.hauntMs).toBe(HAUNT_CAP - 1);
  });

  it('is never negative when the stored start is after the response clock', () => {
    const live = toSummary(hauntRow(NOW + 30_000), NOW, 'en').live;
    expect(live?.hauntMs).toBe(0);
  });

  it('carries the pending owner command', () => {
    for (const cmd of ['haunt', 'stop'] as const) {
      expect(toSummary(liveRow({ pending_cmd: cmd }), NOW, 'en').live?.pendingOwnerCommand, cmd).toBe(cmd);
      expect(toSummary(hauntRow(NOW - MIN, { pending_cmd: cmd }), NOW, 'en').live?.pendingOwnerCommand, cmd).toBe(cmd);
    }
    expect(toSummary(liveRow({ pending_cmd: null }), NOW, 'en').live?.pendingOwnerCommand).toBeNull();
  });

  it('is the same in the detail as in the summary', () => {
    const row = hauntRow(NOW - 2 * MIN, { pending_cmd: 'stop' });
    expect(toDetail(row, NOW, 'en').live).toEqual(toSummary(row, NOW, 'en').live);
  });

  it('puts no Haunt marker, verdict or counter on a done row', () => {
    const s = toSummary(
      trackRow({ haunted: 1, haunt_started_at: NOW - MIN, haunt_ms: 5 * MIN }),
      NOW,
      'en',
    );
    expect(s.live).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// detail lines (US-23.1)
// ---------------------------------------------------------------------------

describe('toDetail: lines', () => {
  it('extends the summary: every summary field is equal', () => {
    const row = trackRow({ caller_id: 'CALLER1', caller_name: 'Aziz', repeat_count: 2, ghost_ids: ['x'] });
    const d: TrackDetail = toDetail(row, NOW, 'en');
    const s: TrackSummary = toSummary(row, NOW, 'en');
    const { lines: _lines, brief: dBrief, ...dRest } = d;
    const { brief: sBrief, ...sRest } = s;
    expect(dRest).toEqual(sRest);
    expect(dBrief?.kind).toBe(sBrief?.kind);
    expect(sorted(d)).toEqual([...SUMMARY_KEYS, 'lines'].sort());
  });

  it('maps caller lines to { role, text, atMs } and keeps the stored order', () => {
    const d = toDetail(trackRow(), NOW, 'en');
    expect(d.lines).toHaveLength(LINES.length);
    expect(d.lines[1]).toEqual({ role: 'caller', text: 'Hello, about the listing', atMs: 2_000 });
    expect(d.lines[5]).toEqual({ role: 'caller', text: 'Number is [number]', atMs: 6_000 });
    expect(d.lines.map((l) => l.atMs)).toEqual([1_000, 2_000, 3_000, 4_000, 5_000, 6_000]);
  });

  it('keeps machine lines as SpeakSpec values, not rendered text', () => {
    const d = toDetail(trackRow(), NOW, 'en');
    expect(d.lines[0]).toEqual({
      role: 'machine',
      say: { kind: 'template', key: 'greeting', lang: 'en' },
      atMs: 1_000,
    });
    expect(d.lines[2]).toEqual({
      role: 'machine',
      say: { kind: 'generated', text: 'Which item is it?', lang: 'en' },
      atMs: 3_000,
    });
    expect(d.lines[3]).toEqual({
      role: 'machine',
      say: { kind: 'stall', index: 2, lang: 'en' },
      atMs: 4_000,
    });
    expect(d.lines[4]).toEqual({
      role: 'machine',
      say: { kind: 'personal', text: 'I am in class.', lang: 'en' },
      atMs: 5_000,
    });
  });

  it('does not leak the storage field names', () => {
    const d = toDetail(trackRow(), NOW, 'en');
    for (const line of d.lines) {
      const keys = Object.keys(line);
      expect(keys).not.toContain('r');
      expect(keys).not.toContain('t');
      expect(keys).not.toContain('at');
      expect(keys).not.toContain('p');
    }
  });

  it('returns no lines for an empty dialogue', () => {
    expect(toDetail(trackRow({ dialogue_json: '[]' }), NOW, 'en').lines).toEqual([]);
  });

  it('gives a live row its lines too, with a null brief', () => {
    const d = toDetail(liveRow(), NOW, 'en');
    expect(d.brief).toBeNull();
    expect(d.lines).toHaveLength(LINES.length);
    expect(d.live?.phase).toBe('screening');
  });

  it('puts a Tajik call marker in the brief of the detail, as stored', () => {
    const tg = buildBrief(
      { ok: true, value: { ...CLASSIFICATION, callerLang: 'tg' } },
      { ...FACTS, callerLang: 'tg' },
      'en',
    );
    expect(tg.transcriptMarker).toBe('auto_transcribed_check_wording');
    const d = toDetail(trackRow({ caller_lang: 'tg', brief_json: json(tg) }), NOW, 'en');
    expect(d.brief?.transcriptMarker).toBe('auto_transcribed_check_wording');
  });
});

// ---------------------------------------------------------------------------
// bad rows degrade to UNCLASSIFIED (US-29.5)
// ---------------------------------------------------------------------------

describe('bad rows', () => {
  it('turns a done row with a broken brief into UNCLASSIFIED with no call-back', () => {
    for (const brief_json of ['{', 'null', '[]', json({ ...REAL_BRIEF, kind: 'MAYBE' }), null]) {
      const row = trackRow({ brief_json });
      for (const brief of [toSummary(row, NOW, 'ru').brief, toDetail(row, NOW, 'ru').brief]) {
        expect(brief?.kind, String(brief_json)).toBe('UNCLASSIFIED');
        expect(brief?.callbackAllowed, String(brief_json)).toBe(false);
        expect(brief?.phoneTappable, String(brief_json)).toBe(false);
        expect(brief?.doNotCallBack, String(brief_json)).toBe(false);
        expect(brief?.ownerLang, String(brief_json)).toBe('ru' satisfies Lang);
      }
    }
  });

  it('does not trust the kind column over a broken brief', () => {
    for (const kind of ['REAL', 'SCAM'] as const) {
      const s = toSummary(trackRow({ kind, brief_json: '{' }), NOW, 'en');
      expect(s.brief?.kind, kind).toBe('UNCLASSIFIED');
      expect(s.brief?.callbackAllowed, kind).toBe(false);
    }
  });

  it('keeps the readable lines of a broken dialogue and still returns the detail', () => {
    const broken = [LINES[0], { r: 'c', t: 42, at: 1, p: 'screen' }, null, LINES[1], 'x', LINES[2]];
    const d = toDetail(trackRow({ dialogue_json: json(broken) }), NOW, 'en');
    expect(d.lines.map((l) => l.atMs)).toEqual([1_000, 2_000, 3_000]);
  });

  it('returns no lines for a dialogue that is not a list', () => {
    for (const dialogue_json of ['{', '', 'null', '{}', '"x"']) {
      expect(toDetail(trackRow({ dialogue_json }), NOW, 'en').lines, dialogue_json).toEqual([]);
    }
  });

  it('reads a bad flags column as no flags', () => {
    expect(toSummary(trackRow({ flags_json: '["nope"]' }), NOW, 'en').flags).toEqual([]);
    expect(toSummary(trackRow({ flags_json: '{' }), NOW, 'en').flags).toEqual([]);
  });

  it('keeps a live row with a bad state as a screening view, not a Haunt', () => {
    const bad = JSON.parse(JSON.stringify(initialState('en', false))) as Record<string, unknown>;
    (bad['data'] as Record<string, unknown>)['questionsAsked'] = -1;
    for (const state_json of ['{', 'null', json({ tag: 'sleeping', data: {} }), json(bad)]) {
      const live = toSummary(liveRow({ state_json, haunt_started_at: NOW - MIN }), NOW, 'en').live;
      expect(live?.phase, state_json).toBe('screening');
      expect(live?.hauntMs, state_json).toBe(0);
      expect(live?.hauntStartedAtMs, state_json).toBeNull();
    }
  });

  it('never throws, whatever the JSON columns hold', () => {
    const junk: readonly string[] = ['', ' ', '{', '[1,', 'nope', 'null', '1', '[]', '{}', json({ a: 1 })];
    for (const s of junk) {
      for (const status of ['live', 'classifying', 'done'] as const) {
        const row = trackRow({
          status,
          state_json: s,
          ctx_json: s,
          meta_json: s,
          dialogue_json: s,
          flags_json: s,
          brief_json: s,
        });
        expect(() => toSummary(row, NOW, 'en'), `${status} ${s}`).not.toThrow();
        expect(() => toDetail(row, NOW, 'en'), `${status} ${s}`).not.toThrow();
      }
    }
  });

  it('never gives a done row a null brief', () => {
    for (const s of ['', '{', 'null']) {
      expect(toSummary(trackRow({ brief_json: s }), NOW, 'en').brief, s).not.toBeNull();
    }
  });
});
