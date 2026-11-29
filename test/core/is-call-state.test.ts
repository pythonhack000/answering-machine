import { describe, expect, it } from 'vitest';
import type { CallEvent } from '../../src/core/machine/events';
import { isCallState } from '../../src/core/machine/is-call-state';
import { initialState, type CallState } from '../../src/core/machine/state';
import { step } from '../../src/core/machine/step';
import type { ScreeningTurn } from '../../src/core/turn/schema';
import { defaultCtx, ev, stateAt } from './helpers/machine-fixtures';
import type { StateTag } from './helpers/machine-fixtures';

const ALL_TAGS: readonly StateTag[] = [
  'idle',
  'greeting',
  'listening',
  'thinking',
  'asking',
  'ask_number',
  'readback',
  'keypad',
  'closing',
  'haunt',
  'ended',
];

const QUESTION: ScreeningTurn = {
  text: 'Which company is this?',
  done: false,
  haveName: false,
  haveReason: false,
  intent: 'ask',
  claimsReal: false,
  assessment: null,
};

// Every state a short call passes through, from the first to the last.
function guidedRun(events: readonly CallEvent[]): CallState[] {
  const ctx = defaultCtx({ haunt: { enabled: true } });
  const states: CallState[] = [];
  let state = initialState('en', false);
  states.push(state);
  for (const event of events) {
    state = step(state, event, ctx).state;
    states.push(state);
  }
  return states;
}

const FULL_CALL: readonly CallEvent[] = [
  ev.start(),
  ev.speechDone(),
  ev.callerTurn('Hello, I saw the listing', { audioMs: 4_000 }),
  ev.modelTurn(QUESTION),
  ev.speechDone(),
  ev.callerTurn('It is about the car', { audioMs: 3_000 }),
  ev.modelTurn({ ...QUESTION, done: true, haveName: true, haveReason: true }),
  ev.speechDone(),
  ev.digitsTyped('+992 90 000 0000'),
  ev.confirmYes(),
  ev.speechDone(),
];

// A plain-object copy of a valid state, for building broken variants.
function asRecord(state: CallState): Record<string, unknown> {
  return JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
}

function dataOf(record: Record<string, unknown>): Record<string, unknown> {
  return record['data'] as Record<string, unknown>;
}

describe('isCallState: accepts real states', () => {
  it('accepts the initial state in every language and quiet-hours setting', () => {
    for (const lang of ['en', 'ru', 'tg'] as const) {
      for (const quiet of [false, true]) {
        expect(isCallState(initialState(lang, quiet))).toBe(true);
      }
    }
  });

  it('accepts a state of every tag', () => {
    for (const tag of ALL_TAGS) {
      expect(isCallState(stateAt(tag)), tag).toBe(true);
    }
  });

  it('accepts every state of a guided run', () => {
    const states = guidedRun(FULL_CALL);
    expect(states.length).toBe(FULL_CALL.length + 1);
    for (const [i, s] of states.entries()) {
      expect(isCallState(s), `step ${i} (${s.tag})`).toBe(true);
    }
    expect(states.at(-1)?.tag).toBe('ended');
  });

  it('accepts every state of a hangup run and a refused-number run', () => {
    const hangup = guidedRun([ev.start(), ev.speechDone(), ev.hangup()]);
    const refused = guidedRun([
      ev.start(),
      ev.speechDone(),
      ev.callerTurn('Hi there', { audioMs: 2_000 }),
      ev.modelTurn({ ...QUESTION, done: true }),
      ev.speechDone(),
      ev.refusedNumber(),
    ]);
    for (const s of [...hangup, ...refused]) {
      expect(isCallState(s), s.tag).toBe(true);
    }
  });

  it('accepts a Haunt state with a move, a stall index and populated data', () => {
    const s = stateAt(
      'haunt',
      { hauntMs: 12_000, hauntDropped: true, flags: ['caller_said_real_while_haunted'] },
      { startedAtMs: 5_000, phase: 'thinking', lastMove: 'mishear', lastStall: 3, hauntInvalidInTurn: 1 },
    );
    expect(isCallState(s)).toBe(true);
  });

  it('accepts a populated data record', () => {
    const s = stateAt('readback', {
      questionsAsked: 4,
      audioMs: 59_000,
      callerTurns: 4,
      fallbacksUsed: ['ask_who', 'ask_reason'],
      typedNumber: null,
      numberParseFailures: 2,
      readbackRetries: 1,
      flags: ['urgent', 'language_note'],
      said: { notSecrets: true, emergency: true, heardBefore: true, snoozed: true },
    });
    expect(isCallState(s)).toBe(true);
  });

  it('survives a JSON round trip', () => {
    const all: CallState[] = [...ALL_TAGS.map((t) => stateAt(t)), ...guidedRun(FULL_CALL)];
    for (const s of all) {
      const back: unknown = JSON.parse(JSON.stringify(s));
      expect(isCallState(back), s.tag).toBe(true);
      expect(back).toEqual(s);
    }
  });
});

describe('isCallState: rejects what is not a state', () => {
  it('rejects null, undefined, primitives and arrays', () => {
    for (const x of [null, undefined, 'idle', '', 0, 1, true, [], [initialState('en', false)]]) {
      expect(isCallState(x)).toBe(false);
    }
  });

  it('rejects a string holding valid JSON of a state', () => {
    expect(isCallState(JSON.stringify(initialState('en', false)))).toBe(false);
  });

  it('rejects an empty object and an object with an unknown tag', () => {
    expect(isCallState({})).toBe(false);
    const r = asRecord(initialState('en', false));
    r['tag'] = 'sleeping';
    expect(isCallState(r)).toBe(false);
    r['tag'] = 42;
    expect(isCallState(r)).toBe(false);
    delete r['tag'];
    expect(isCallState(r)).toBe(false);
  });

  it('rejects a missing, null or non-object data', () => {
    const noData = asRecord(initialState('en', false));
    delete noData['data'];
    expect(isCallState(noData)).toBe(false);
    expect(isCallState({ ...noData, data: null })).toBe(false);
    expect(isCallState({ ...noData, data: 'x' })).toBe(false);
    expect(isCallState({ ...noData, data: [] })).toBe(false);
  });

  it('rejects a negative or non-integer counter', () => {
    for (const field of ['questionsAsked', 'audioMs', 'callerTurns', 'hauntMs']) {
      for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
        const r = asRecord(initialState('en', false));
        dataOf(r)[field] = bad;
        expect(isCallState(r), `${field}=${String(bad)}`).toBe(false);
      }
    }
  });

  it('rejects counters outside their declared range', () => {
    for (const [field, bad] of [
      ['silenceInTurn', 2],
      ['invalidInTurn', -1],
      ['numberParseFailures', 3],
      ['readbackRetries', 2],
    ] as const) {
      const r = asRecord(initialState('en', false));
      dataOf(r)[field] = bad;
      expect(isCallState(r), field).toBe(false);
    }
  });

  it('rejects a non-array flags field and a flag that is not a known reason', () => {
    for (const bad of ['urgent', {}, null, 1, undefined, ['nope'], [1], ['urgent', 'nope']]) {
      const r = asRecord(initialState('en', false));
      dataOf(r)['flags'] = bad;
      expect(isCallState(r), JSON.stringify(bad)).toBe(false);
    }
  });

  it('rejects a bad fallbacksUsed list', () => {
    for (const bad of ['ask_who', ['ask_number'], [3], null]) {
      const r = asRecord(initialState('en', false));
      dataOf(r)['fallbacksUsed'] = bad;
      expect(isCallState(r), JSON.stringify(bad)).toBe(false);
    }
  });

  it('rejects a wrong-typed field in data', () => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['lang', 'de'],
      ['lang', 1],
      ['quietHours', 'no'],
      ['hauntDropped', 0],
      ['hauntEntered', null],
      ['aiOff', 'false'],
      ['classifyEmitted', 1],
      ['numberRefused', 'yes'],
      ['typedNumber', 992900000000],
      ['heardNumber', {}],
      ['confirmedNumber', ['+992900000000']],
      ['said', null],
      ['said', 'x'],
    ];
    for (const [field, bad] of cases) {
      const r = asRecord(initialState('en', false));
      dataOf(r)[field] = bad;
      expect(isCallState(r), `${field}=${JSON.stringify(bad)}`).toBe(false);
    }
  });

  it('rejects a data record with a missing field', () => {
    for (const field of Object.keys(initialState('en', false).data)) {
      const r = asRecord(initialState('en', false));
      delete dataOf(r)[field];
      expect(isCallState(r), `missing ${field}`).toBe(false);
    }
  });

  it('rejects a wrong-typed field inside data.said', () => {
    for (const key of ['notSecrets', 'emergency', 'heardBefore', 'snoozed']) {
      const r = asRecord(initialState('en', false));
      (dataOf(r)['said'] as Record<string, unknown>)[key] = 'true';
      expect(isCallState(r), key).toBe(false);
    }
  });

  it('rejects a number-shaped value that is not a plausible E.164 string', () => {
    for (const bad of ['0900000000', '+0123', 'abc', '']) {
      const r = asRecord(initialState('en', false));
      dataOf(r)['confirmedNumber'] = bad;
      expect(isCallState(r), bad).toBe(false);
    }
  });

  it('rejects a readback state without a valid candidate', () => {
    const missing = asRecord(stateAt('readback'));
    delete missing['candidate'];
    expect(isCallState(missing)).toBe(false);
    expect(isCallState({ ...missing, candidate: 5 })).toBe(false);
    expect(isCallState({ ...missing, candidate: 'not a number' })).toBe(false);
  });

  it('rejects a Haunt state with wrong-typed extra fields', () => {
    const base = asRecord(stateAt('haunt'));
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ['startedAtMs', '0'],
      ['startedAtMs', -1],
      ['startedAtMs', null],
      ['phase', 'sleeping'],
      ['phase', 1],
      ['lastMove', 'dance'],
      ['lastMove', 7],
      ['lastStall', 'a'],
      ['lastStall', -1],
      ['lastStall', 1.5],
      ['invalidInTurn', 2],
      ['invalidInTurn', '0'],
    ];
    for (const [field, bad] of cases) {
      expect(isCallState({ ...base, [field]: bad }), `${field}=${JSON.stringify(bad)}`).toBe(false);
    }
    for (const field of ['startedAtMs', 'phase', 'lastMove', 'lastStall', 'invalidInTurn']) {
      const r = { ...base };
      delete r[field];
      expect(isCallState(r), `missing ${field}`).toBe(false);
    }
  });

  it('rejects an ended state with an unknown or missing reason', () => {
    const base = asRecord(stateAt('ended'));
    expect(isCallState({ ...base, reason: 'because' })).toBe(false);
    expect(isCallState({ ...base, reason: 3 })).toBe(false);
    const r = { ...base };
    delete r['reason'];
    expect(isCallState(r)).toBe(false);
  });

  it('rejects a Haunt-only field on a non-Haunt state and a wrong-typed extra field', () => {
    const idle = asRecord(initialState('en', false));
    expect(isCallState({ ...idle, startedAtMs: 'soon' })).toBe(false);
    expect(isCallState({ ...idle, candidate: 12 })).toBe(false);
    expect(isCallState({ ...idle, reason: 12 })).toBe(false);
  });
});
