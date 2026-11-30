// Tests of the live caller-control handlers (P54, design 5.3 "Live: callers' controls" rows).
//
// `handleControls(model, input)` is the entry point P55 must export from `src/call/model/controls.ts`.
// It takes the whole model and one input and returns `{ model, cmds }`, like `handleStart`. It
// handles the live stage only. Inputs that do not apply (a guard fails) return the same model and
// no commands. Server results, hang up and timers belong to P57 and P59, so they are not tested here.

import { describe, expect, it } from 'vitest';
import { handleControls } from '../../src/call/model/controls';
import type { Input, Live, Model, ShownLine } from '../../src/call/model/types';
import { MAX_HOLD_MS, MIN_HOLD_MS, RELEASE_TAIL_MS } from '../../src/call/constants';
import { cmdTags, liveModel, liveOf } from './helpers/model-fixtures';

const TOKEN = 'tok-test-0001';
const SEQ = 1;

const LINE: ShownLine = { id: 3, text: 'Who is calling, please?', lang: 'en', style: 'normal', clip: false };
const READBACK = { display: '+992 900 000 000', spoken: 'plus 9 9 2 9 0 0 0 0 0 0 0 0' };

const run = (m: Model, input: Input) => handleControls(m, input);
const ready = (live: Partial<Live> = {}, model: Partial<Omit<Model, 'stage'>> = {}) =>
  liveModel({ talk: 'ready', ...live }, model);
const held = (live: Partial<Live> = {}) => liveModel({ talk: 'held', ...live });
const keypadModel = (live: Partial<Live> = {}) =>
  liveModel({ typeNumberVisible: true, keypad: { open: true, value: '', invalid: false }, ...live });
const readbackModel = (live: Partial<Live> = {}) => liveModel({ readback: READBACK, ...live });

const noRequest = (cmds: readonly { readonly tag: string }[]) =>
  expect(cmds.some((c) => c.tag.startsWith('api_'))).toBe(false);

describe('press', () => {
  it('starts recording when ready, with no keypad and no active line', () => {
    const out = run(ready({ hint: 'hold_hint' }), { tag: 'press' });
    const live = liveOf(out.model);
    expect(live.talk).toBe('held');
    expect(live.hint).toBeNull();
    expect(out.cmds).toEqual([{ tag: 'start_recording' }]);
  });

  it.each(['off', 'arming', 'held', 'stopping'] as const)('is ignored when talk is %s', (talk) => {
    const before = liveModel({ talk });
    const out = run(before, { tag: 'press' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('is ignored while the keypad is open', () => {
    const before = ready({ typeNumberVisible: true, keypad: { open: true, value: '', invalid: false } });
    const out = run(before, { tag: 'press' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('is ignored while a line is active', () => {
    const before = ready({ lineActive: true, line: LINE });
    const out = run(before, { tag: 'press' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('release', () => {
  it.each([0, 1, MIN_HOLD_MS - 1])('a hold of %i ms gives hold_hint, discards and sends nothing', (heldMs) => {
    const out = run(held(), { tag: 'release', heldMs });
    const live = liveOf(out.model);
    expect(live.talk).toBe('ready');
    expect(live.hint).toBe('hold_hint');
    expect(live.inFlight).toBeNull();
    expect(out.cmds).toEqual([{ tag: 'discard_recording' }]);
  });

  it('a hold of exactly MIN_HOLD_MS is a normal release', () => {
    const out = run(held(), { tag: 'release', heldMs: MIN_HOLD_MS });
    expect(liveOf(out.model).talk).toBe('stopping');
    expect(out.cmds).toEqual([{ tag: 'stop_recording', audioMs: MIN_HOLD_MS + RELEASE_TAIL_MS }]);
  });

  it('a normal release moves to stopping and emits stop_recording with the tail added', () => {
    const out = run(held(), { tag: 'release', heldMs: 2000 });
    expect(liveOf(out.model).talk).toBe('stopping');
    expect(liveOf(out.model).hint).toBeNull();
    expect(out.cmds).toEqual([{ tag: 'stop_recording', audioMs: 2000 + RELEASE_TAIL_MS }]);
  });

  it('sends no request on release: the turn goes out on recording_ready', () => {
    noRequest(run(held(), { tag: 'release', heldMs: 2000 }).cmds);
  });

  it('rounds audioMs to a whole number', () => {
    const out = run(held(), { tag: 'release', heldMs: 1000.4 });
    expect(out.cmds).toEqual([{ tag: 'stop_recording', audioMs: 1150 }]);
  });

  it('clamps audioMs to MAX_HOLD_MS + RELEASE_TAIL_MS', () => {
    const out = run(held(), { tag: 'release', heldMs: MAX_HOLD_MS + 5000 });
    expect(out.cmds).toEqual([{ tag: 'stop_recording', audioMs: MAX_HOLD_MS + RELEASE_TAIL_MS }]);
  });

  it('a hold of exactly MAX_HOLD_MS is clamped to the same cap', () => {
    const out = run(held(), { tag: 'release', heldMs: MAX_HOLD_MS });
    expect(out.cmds).toEqual([{ tag: 'stop_recording', audioMs: MAX_HOLD_MS + RELEASE_TAIL_MS }]);
  });

  it.each(['off', 'arming', 'ready', 'stopping'] as const)('is ignored when talk is %s', (talk) => {
    const before = liveModel({ talk });
    const out = run(before, { tag: 'release', heldMs: 2000 });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('recording_ready', () => {
  it('sends the turn with the token, seq and audioMs when nothing is in flight', () => {
    const out = run(liveModel({ talk: 'stopping' }), { tag: 'recording_ready', audioMs: 2150 });
    const live = liveOf(out.model);
    expect(live.talk).toBe('off');
    expect(live.inFlight).toEqual({ kind: 'turn', event: null });
    expect(live.turnQueued).toBeNull();
    expect(out.cmds).toEqual([{ tag: 'api_turn', token: TOKEN, seq: SEQ, audioMs: 2150 }]);
  });

  it('uses the seq of the last applied response', () => {
    const out = run(liveModel({ talk: 'stopping', wire: { token: 'tok-other-0002', seq: 7 } }), {
      tag: 'recording_ready',
      audioMs: 900,
    });
    expect(out.cmds).toEqual([{ tag: 'api_turn', token: 'tok-other-0002', seq: 7, audioMs: 900 }]);
  });

  it('queues the turn behind a tick and sends nothing yet (D5)', () => {
    const tick = { kind: 'tick', event: { tag: 'haunt_tick' } } as const;
    const out = run(liveModel({ talk: 'stopping', inFlight: tick }), { tag: 'recording_ready', audioMs: 2150 });
    const live = liveOf(out.model);
    expect(live.talk).toBe('off');
    expect(live.turnQueued).toBe(2150);
    expect(live.inFlight).toEqual(tick);
    expect(out.cmds).toEqual([]);
  });

  it.each(['off', 'arming', 'ready', 'held'] as const)('is ignored when talk is %s', (talk) => {
    const before = liveModel({ talk });
    const out = run(before, { tag: 'recording_ready', audioMs: 2150 });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('recording_failed and recording_cancelled', () => {
  it.each(['held', 'stopping'] as const)('recording_failed while %s gives ready and send_failed', (talk) => {
    const out = run(liveModel({ talk }), { tag: 'recording_failed' });
    expect(liveOf(out.model).talk).toBe('ready');
    expect(liveOf(out.model).hint).toBe('send_failed');
    noRequest(out.cmds);
  });

  it.each(['held', 'stopping'] as const)('recording_cancelled while %s gives ready and discards', (talk) => {
    const out = run(liveModel({ talk }), { tag: 'recording_cancelled' });
    expect(liveOf(out.model).talk).toBe('ready');
    expect(out.cmds).toEqual([{ tag: 'discard_recording' }]);
  });

  it.each(['off', 'arming', 'ready'] as const)('both are ignored when talk is %s', (talk) => {
    const before = liveModel({ talk });
    for (const input of [{ tag: 'recording_failed' }, { tag: 'recording_cancelled' }] as const) {
      const out = run(before, input);
      expect(out.model).toEqual(before);
      expect(out.cmds).toEqual([]);
    }
  });
});

describe('confirm', () => {
  it.each([
    ['yes', 'confirm_yes'],
    ['no', 'confirm_no'],
  ] as const)('%s sends %s with a clunk when idle', (answer, tag) => {
    const out = run(readbackModel(), { tag: 'confirm', answer });
    expect(liveOf(out.model).inFlight).toEqual({ kind: 'event', event: { tag } });
    expect(out.cmds).toEqual([
      { tag: 'sound', name: 'clunk' },
      { tag: 'api_event', kind: 'event', token: TOKEN, seq: SEQ, event: { tag } },
    ]);
  });

  it('sends once: a second tap while the first is in flight does nothing', () => {
    const first = run(readbackModel(), { tag: 'confirm', answer: 'yes' });
    const second = run(first.model, { tag: 'confirm', answer: 'no' });
    expect(second.model).toEqual(first.model);
    expect(second.cmds).toEqual([]);
  });

  it('is ignored with no read-back on screen', () => {
    const before = liveModel();
    const out = run(before, { tag: 'confirm', answer: 'yes' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it.each([
    ['a turn in flight', { inFlight: { kind: 'turn', event: null } }],
    ['a tick in flight', { inFlight: { kind: 'tick', event: { tag: 'haunt_tick' } } }],
    ['an active line', { lineActive: true, line: LINE }],
  ] as const)('is ignored with %s', (_name, live) => {
    const before = readbackModel(live);
    const out = run(before, { tag: 'confirm', answer: 'yes' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('keypad_open', () => {
  it('opens a cleared keypad with a clunk and sends no event (R-3)', () => {
    const before = liveModel({ typeNumberVisible: true, keypad: { open: false, value: '+99', invalid: true } });
    const out = run(before, { tag: 'keypad_open' });
    expect(liveOf(out.model).keypad).toEqual({ open: true, value: '', invalid: false });
    expect(out.cmds).toEqual([{ tag: 'sound', name: 'clunk' }]);
    noRequest(out.cmds);
  });

  it('cancels a hold: discards the recording, goes back to ready and sends no event', () => {
    const before = held({ typeNumberVisible: true });
    const out = run(before, { tag: 'keypad_open' });
    const live = liveOf(out.model);
    expect(live.talk).toBe('ready');
    expect(live.keypad.open).toBe(true);
    expect(out.cmds).toContainEqual({ tag: 'discard_recording' });
    noRequest(out.cmds);
  });

  it('is ignored when the keypad is not offered', () => {
    const before = liveModel({ typeNumberVisible: false });
    const out = run(before, { tag: 'keypad_open' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('is ignored when the keypad is already open', () => {
    const before = keypadModel({ keypad: { open: true, value: '+99', invalid: false } });
    const out = run(before, { tag: 'keypad_open' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('keypad_key and keypad_back', () => {
  it('appends a digit, clears invalid and clunks', () => {
    const before = keypadModel({ keypad: { open: true, value: '+99', invalid: true } });
    const out = run(before, { tag: 'keypad_key', key: '2' });
    expect(liveOf(out.model).keypad).toEqual({ open: true, value: '+992', invalid: false });
    expect(out.cmds).toEqual([{ tag: 'sound', name: 'clunk' }]);
  });

  it('accepts + only as the first character', () => {
    const first = run(keypadModel(), { tag: 'keypad_key', key: '+' });
    expect(liveOf(first.model).keypad.value).toBe('+');
    const second = run(first.model, { tag: 'keypad_key', key: '+' });
    expect(liveOf(second.model).keypad.value).toBe('+');
  });

  it('ignores a 16th digit', () => {
    const full = '1'.repeat(15);
    const out = run(keypadModel({ keypad: { open: true, value: full, invalid: false } }), { tag: 'keypad_key', key: '7' });
    expect(liveOf(out.model).keypad.value).toBe(full);
  });

  it('the back key of the pad removes the last character', () => {
    const before = keypadModel({ keypad: { open: true, value: '+992', invalid: false } });
    const out = run(before, { tag: 'keypad_key', key: 'back' });
    expect(liveOf(out.model).keypad).toEqual({ open: true, value: '+99', invalid: false });
  });

  it('keypad_key is ignored when the keypad is closed', () => {
    const before = liveModel({ typeNumberVisible: true });
    const out = run(before, { tag: 'keypad_key', key: '5' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('keypad_back closes the keypad and clears the value', () => {
    const before = keypadModel({ keypad: { open: true, value: '+992', invalid: true } });
    const out = run(before, { tag: 'keypad_back' });
    expect(liveOf(out.model).keypad).toEqual({ open: false, value: '', invalid: false });
    noRequest(out.cmds);
  });

  it('keypad_back is ignored when the keypad is closed', () => {
    const before = liveModel({ typeNumberVisible: true });
    const out = run(before, { tag: 'keypad_back' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('keypad_submit', () => {
  it('sends the digits exactly as typed', () => {
    const value = '+992900000000';
    const out = run(keypadModel({ keypad: { open: true, value, invalid: false } }), { tag: 'keypad_submit' });
    const event = { tag: 'digits_typed', digits: value } as const;
    expect(liveOf(out.model).inFlight).toEqual({ kind: 'event', event });
    expect(out.cmds).toEqual([{ tag: 'api_event', kind: 'event', token: TOKEN, seq: SEQ, event }]);
  });

  it('sends a number without a plus unchanged', () => {
    const out = run(keypadModel({ keypad: { open: true, value: '900000000', invalid: false } }), { tag: 'keypad_submit' });
    expect(out.cmds).toEqual([
      { tag: 'api_event', kind: 'event', token: TOKEN, seq: SEQ, event: { tag: 'digits_typed', digits: '900000000' } },
    ]);
  });

  it.each(['', '+'])('is blocked when the value %j has no digit', (value) => {
    const before = keypadModel({ keypad: { open: true, value, invalid: false } });
    const out = run(before, { tag: 'keypad_submit' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it.each([
    ['a request in flight', { inFlight: { kind: 'turn', event: null } }],
    ['a tick in flight', { inFlight: { kind: 'tick', event: { tag: 'haunt_tick' } } }],
    ['an active line', { lineActive: true, line: LINE }],
  ] as const)('is ignored with %s', (_name, live) => {
    const before = keypadModel({ keypad: { open: true, value: '+992', invalid: false }, ...live });
    const out = run(before, { tag: 'keypad_submit' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('is ignored when the keypad is closed', () => {
    const before = liveModel({ typeNumberVisible: true, keypad: { open: false, value: '+992', invalid: false } });
    const out = run(before, { tag: 'keypad_submit' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('sends once: a second submit while the first is in flight does nothing', () => {
    const first = run(keypadModel({ keypad: { open: true, value: '+992', invalid: false } }), { tag: 'keypad_submit' });
    const second = run(first.model, { tag: 'keypad_submit' });
    expect(second.model).toEqual(first.model);
    expect(second.cmds).toEqual([]);
  });
});

describe('no_number', () => {
  it('sends refused_number from the open keypad', () => {
    const out = run(keypadModel(), { tag: 'no_number' });
    const event = { tag: 'refused_number' } as const;
    expect(liveOf(out.model).inFlight).toEqual({ kind: 'event', event });
    expect(out.cmds).toEqual([{ tag: 'api_event', kind: 'event', token: TOKEN, seq: SEQ, event }]);
  });

  it('works with no digit typed and with digits typed', () => {
    const typed = run(keypadModel({ keypad: { open: true, value: '+99', invalid: false } }), { tag: 'no_number' });
    expect(cmdTags(typed.cmds)).toEqual(['api_event']);
  });

  it.each([
    ['the keypad closed', { keypad: { open: false, value: '', invalid: false } }],
    ['a request in flight', { inFlight: { kind: 'turn', event: null } }],
    ['an active line', { lineActive: true, line: LINE }],
  ] as const)('is ignored with %s', (_name, live) => {
    const before = keypadModel(live);
    const out = run(before, { tag: 'no_number' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('interaction', () => {
  it('bumps activity by one and emits nothing', () => {
    const out = run(liveModel({ activity: 4 }), { tag: 'interaction' });
    expect(liveOf(out.model).activity).toBe(5);
    expect(out.cmds).toEqual([]);
  });

  it('changes nothing else', () => {
    const before = liveModel({ activity: 0, talk: 'ready', hint: 'hold_hint' });
    const out = run(before, { tag: 'interaction' });
    expect(liveOf(out.model)).toEqual({ ...liveOf(before), activity: 1 });
  });
});
