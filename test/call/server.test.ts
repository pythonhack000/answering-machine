// Tests of the server-result handlers (P56, design 5.3 "Live: server results" rows).
//
// `handleServer(model, input)` is the entry point P57 must export from `src/call/model/server.ts`.
// It takes the whole model and one input and returns `{ model, cmds }`, like `handleStart` and
// `handleControls`. It handles the live stage only. Inputs whose guard fails return the same
// model and no commands. Hang up and `pagehide` belong to P59, so they are not tested here. The
// idle timeout is tested only for whether it hangs up, and for the shape of the hang up that
// design 5.5 fixes. The tail rules of the hang up are P58's.

import { describe, expect, it } from 'vitest';
import { applyResponse } from '../../src/call/model/pump';
import { handleServer } from '../../src/call/model/server';
import type { CallerEvent, Cmd, InFlight, Input, Live, Model, ShownLine } from '../../src/call/model/types';
import type { DecodedResponse, WireAction } from '../../src/call/protocol/wire';
import { t } from '../../src/shared/i18n/index';
import {
  cmdTags,
  endedResp,
  listenResp,
  liveModel,
  liveOf,
  speakResp,
} from './helpers/model-fixtures';

const TOKEN = 'tok-test-0001';
const SEQ = 1;

const LINE: ShownLine = { id: 3, text: 'Who is calling, please?', lang: 'en', style: 'normal', clip: false };
const TICK: InFlight = { kind: 'tick', event: { tag: 'haunt_tick' } };
const TURN: InFlight = { kind: 'turn', event: null };
const HAUNT_TICK: CallerEvent = { tag: 'haunt_tick' };

const run = (m: Model, input: Input) => handleServer(m, input);

const speakAction = (key: string, style: 'normal' | 'possessed' = 'normal'): WireAction =>
  ({ tag: 'speak', say: { kind: 'template', key, lang: 'en' }, style }) as WireAction;

const showLines = (cmds: readonly Cmd[]) => cmds.flatMap((c) => (c.tag === 'show_line' ? [c.line] : []));

/** A model that is waiting for the caller in Haunt: the state in which a tick is allowed. */
const hauntWaiting = (live: Partial<Live> = {}, model: Partial<Omit<Model, 'stage'>> = {}) =>
  liveModel({ hauntWait: true, talk: 'ready', line: LINE, ...live }, model);

/** A model that is waiting for the caller in a normal call: the state in which idle may hang up. */
const waiting = (live: Partial<Live> = {}) => liveModel({ talk: 'ready', line: LINE, ...live });

describe('response', () => {
  it.each([
    ['a speak with a listen', speakResp('ask_who', { seq: 2, then: [{ tag: 'listen' }] })],
    ['a bare listen', listenResp({ seq: 3 })],
    ['an ended response', endedResp('done', { seq: 4 })],
    ['an empty response', { ...listenResp({ seq: 5 }), actions: [] } as DecodedResponse],
  ])('goes through applyResponse: %s', (_name, response) => {
    const event: CallerEvent = { tag: 'speech_done' };
    const before = liveModel({ inFlight: { kind: 'event', event }, talk: 'off' });
    const expected = applyResponse(before, liveOf(before), response, 'event', event);
    const out = run(before, { tag: 'response', req: 'event', event, response });
    expect(out.model).toEqual(expected.model);
    expect(out.cmds).toEqual(expected.cmds);
  });

  it('passes req and event on, so a digits response is recognised', () => {
    const event: CallerEvent = { tag: 'digits_typed', digits: '+992900000000' };
    const before = liveModel({ inFlight: { kind: 'event', event } });
    const response = speakResp('ask_more', { seq: 2 });
    const out = run(before, { tag: 'response', req: 'event', event, response });
    // The line is still active, so drain has not run and the flag is still set.
    expect(liveOf(out.model).digitsResponse).toBe(true);
  });

  it('takes the new seq, clears inFlight and keeps the token', () => {
    const before = liveModel({ inFlight: TURN });
    const out = run(before, { tag: 'response', req: 'turn', event: null, response: listenResp({ seq: 9 }) });
    const live = liveOf(out.model);
    expect(live.inFlight).toBeNull();
    expect(live.wire).toEqual({ token: TOKEN, seq: 9 });
  });

  it('a tick response is executed like any other: a possessed line is shown', () => {
    const before = hauntWaiting({ inFlight: TICK });
    const response = speakResp('ask_more', { seq: 2, style: 'possessed' });
    const out = run(before, { tag: 'response', req: 'tick', event: HAUNT_TICK, response });
    const live = liveOf(out.model);
    expect(live.inFlight).toBeNull();
    expect(live.lineActive).toBe(true);
    expect(live.hauntWait).toBe(true);
    expect(showLines(out.cmds).map((l) => l.text)).toEqual([t('en', 'ask_more')]);
  });

  it('a tick response with no actions only moves seq and clears the tick', () => {
    const before = hauntWaiting({ inFlight: TICK });
    const response: DecodedResponse = { ...listenResp({ seq: 6 }), actions: [] };
    const out = run(before, { tag: 'response', req: 'tick', event: HAUNT_TICK, response });
    const live = liveOf(out.model);
    expect(live.inFlight).toBeNull();
    expect(live.wire.seq).toBe(6);
    expect(out.cmds).toEqual([]);
  });

  it('a tick response that ends the call finishes it after the last line', () => {
    const before = hauntWaiting({ inFlight: TICK });
    const response = endedResp('done', { seq: 7, actions: [speakAction('haunt_end', 'possessed')] });
    const shown = run(before, { tag: 'response', req: 'tick', event: HAUNT_TICK, response });
    expect(liveOf(shown.model).respEnded).toBe('done');
    expect(shown.model.stage.tag).toBe('live');
    const finished = run(shown.model, { tag: 'line_finished', id: liveOf(shown.model).line?.id ?? -1 });
    expect(finished.model.stage.tag).toBe('ended');
    expect(cmdTags(finished.cmds)).toEqual(['release_mic']);
    for (const c of finished.cmds) expect(c.tag.startsWith('api_')).toBe(false);
  });
});

describe('request_failed', () => {
  it.each(['hold_hint', 'send_failed'] as const)('recoverable %s gives talk ready, the hint and no inFlight', (hint) => {
    const before = liveModel({ inFlight: TURN, talk: 'off' });
    const out = run(before, { tag: 'request_failed', req: 'turn', failure: { tag: 'recoverable', hint } });
    const live = liveOf(out.model);
    expect(live.talk).toBe('ready');
    expect(live.hint).toBe(hint);
    expect(live.inFlight).toBeNull();
    expect(out.cmds).toEqual([]);
  });

  it('recoverable clears a queued turn', () => {
    const before = liveModel({ inFlight: TURN, talk: 'off', turnQueued: 2150 });
    const out = run(before, {
      tag: 'request_failed',
      req: 'turn',
      failure: { tag: 'recoverable', hint: 'send_failed' },
    });
    expect(liveOf(out.model).turnQueued).toBeNull();
  });

  it('recoverable sends no request and plays no beep', () => {
    const out = run(liveModel({ inFlight: TURN }), {
      tag: 'request_failed',
      req: 'turn',
      failure: { tag: 'recoverable', hint: 'hold_hint' },
    });
    expect(out.cmds.some((c) => c.tag.startsWith('api_') || c.tag === 'sound')).toBe(false);
  });

  it.each([
    ['line_dropped', { kind: 'line_dropped' }],
    ['unavailable', { kind: 'unavailable' }],
    ['rate_limited', { kind: 'rate_limited', waitMin: 5 }],
  ] as const)('end with %s gives the ended stage, cancel_line and release_mic', (_name, screen) => {
    const before = liveModel({ inFlight: { kind: 'event', event: { tag: 'speech_done' } }, line: LINE, lineActive: true });
    const out = run(before, { tag: 'request_failed', req: 'event', failure: { tag: 'end', screen } });
    expect(out.model.stage.tag).toBe('ended');
    if (out.model.stage.tag === 'ended') expect(out.model.stage.end).toEqual(screen);
    expect(cmdTags(out.cmds)).toEqual(['cancel_line', 'release_mic']);
  });

  it('end sends no request', () => {
    const out = run(liveModel({ inFlight: TURN }), {
      tag: 'request_failed',
      req: 'turn',
      failure: { tag: 'end', screen: { kind: 'line_dropped' } },
    });
    expect(out.cmds.some((c) => c.tag.startsWith('api_'))).toBe(false);
  });
});

describe('line_finished', () => {
  it('with the current id ends the line and runs the pump: the next queued line is shown', () => {
    const before = liveModel({ lineActive: true, line: LINE, queue: [speakAction('ask_more')] }, { nextLineId: 4 });
    const out = run(before, { tag: 'line_finished', id: LINE.id });
    const live = liveOf(out.model);
    expect(live.lineActive).toBe(true);
    expect(live.queue).toEqual([]);
    expect(showLines(out.cmds).map((l) => l.text)).toEqual([t('en', 'ask_more')]);
  });

  it('with the current id and an empty queue drains: speech_done is sent with the current seq', () => {
    const before = liveModel({ lineActive: true, line: LINE, speechDoneDue: true });
    const out = run(before, { tag: 'line_finished', id: LINE.id });
    const live = liveOf(out.model);
    expect(live.lineActive).toBe(false);
    expect(live.speechDoneDue).toBe(false);
    expect(live.inFlight).toEqual({ kind: 'event', event: { tag: 'speech_done' } });
    expect(out.cmds).toEqual([
      { tag: 'api_event', kind: 'event', token: TOKEN, seq: SEQ, event: { tag: 'speech_done' } },
    ]);
  });

  it('with the current id and a queued listen plays the beep', () => {
    const before = liveModel({ lineActive: true, line: LINE, queue: [{ tag: 'listen' }] });
    const out = run(before, { tag: 'line_finished', id: LINE.id });
    expect(liveOf(out.model).talk).toBe('arming');
    expect(out.cmds).toEqual([{ tag: 'sound', name: 'beep' }]);
  });

  it('with the current id after an ended response finishes the call', () => {
    const before = liveModel({ lineActive: true, line: LINE, respEnded: 'done' });
    const out = run(before, { tag: 'line_finished', id: LINE.id });
    expect(out.model.stage.tag).toBe('ended');
    expect(cmdTags(out.cmds)).toEqual(['release_mic']);
  });

  it.each([LINE.id - 1, LINE.id + 1, 0, -1])('with a stale id %i is ignored', (id) => {
    const before = liveModel({ lineActive: true, line: LINE, queue: [speakAction('ask_more')], speechDoneDue: true });
    const out = run(before, { tag: 'line_finished', id });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('is ignored when no line is active, even with the id of the last line', () => {
    const before = liveModel({ lineActive: false, line: LINE, queue: [speakAction('ask_more')] });
    const out = run(before, { tag: 'line_finished', id: LINE.id });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('is ignored when there is no line at all', () => {
    const before = liveModel({ lineActive: true, line: null });
    const out = run(before, { tag: 'line_finished', id: 0 });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('beep_done', () => {
  it('moves arming to ready', () => {
    const out = run(liveModel({ talk: 'arming' }), { tag: 'beep_done' });
    expect(liveOf(out.model).talk).toBe('ready');
    expect(out.cmds).toEqual([]);
  });

  it('changes nothing else', () => {
    const before = liveModel({ talk: 'arming', hint: 'hold_hint', activity: 2 });
    const out = run(before, { tag: 'beep_done' });
    expect(liveOf(out.model)).toEqual({ ...liveOf(before), talk: 'ready' });
  });

  it.each(['off', 'ready', 'held', 'stopping'] as const)('is ignored when talk is %s', (talk) => {
    const before = liveModel({ talk });
    const out = run(before, { tag: 'beep_done' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('tick', () => {
  it('sends haunt_tick with the current seq while waiting in Haunt', () => {
    const out = run(hauntWaiting(), { tag: 'tick' });
    expect(liveOf(out.model).inFlight).toEqual(TICK);
    expect(out.cmds).toEqual([
      { tag: 'api_event', kind: 'tick', token: TOKEN, seq: SEQ, event: { tag: 'haunt_tick' } },
    ]);
  });

  it('uses the seq of the last applied response', () => {
    const out = run(hauntWaiting({ wire: { token: 'tok-other-0002', seq: 8 } }), { tag: 'tick' });
    expect(out.cmds).toEqual([
      { tag: 'api_event', kind: 'tick', token: 'tok-other-0002', seq: 8, event: { tag: 'haunt_tick' } },
    ]);
  });

  it('does not change the talk button or the hint', () => {
    const before = hauntWaiting({ hint: 'hold_hint' });
    const live = liveOf(run(before, { tag: 'tick' }).model);
    expect(live.talk).toBe('ready');
    expect(live.hint).toBe('hold_hint');
  });

  it.each([
    ['not in Haunt wait', { hauntWait: false }],
    ['a line active', { lineActive: true }],
    ['the caller holding the button', { talk: 'held' }],
    ['a recording being stopped', { talk: 'stopping' }],
    ['a turn in flight', { inFlight: TURN }],
    ['a tick already in flight', { inFlight: TICK }],
    ['an event in flight', { inFlight: { kind: 'event', event: { tag: 'speech_done' } } }],
    ['actions still queued', { queue: [{ tag: 'listen' }] }],
    ['an ended response waiting to finish', { respEnded: 'done' }],
    ['a speech_done due', { speechDoneDue: true }],
  ] as const)('is ignored with %s', (_name, live) => {
    const before = hauntWaiting(live as Partial<Live>);
    const out = run(before, { tag: 'tick' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('is ignored in a normal call with no Haunt wait', () => {
    const before = waiting();
    const out = run(before, { tag: 'tick' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('idle_timeout', () => {
  it('hangs up when waiting for the caller outside Haunt wait', () => {
    const out = run(waiting(), { tag: 'idle_timeout' });
    expect(out.model.stage.tag).toBe('ended');
    if (out.model.stage.tag === 'ended') expect(out.model.stage.end).toEqual({ kind: 'hung_up' });
  });

  it('sends hangup with the current token and seq after the shutdown commands (design 5.5)', () => {
    const out = run(waiting({ wire: { token: TOKEN, seq: 5 } }), { tag: 'idle_timeout' });
    expect(cmdTags(out.cmds)).toEqual(['sound', 'cancel_line', 'discard_recording', 'release_mic', 'api_event']);
    expect(out.cmds[out.cmds.length - 1]).toEqual({
      tag: 'api_event',
      kind: 'event',
      token: TOKEN,
      seq: 5,
      event: { tag: 'hangup' },
    });
  });

  it.each([
    ['in Haunt wait', { hauntWait: true }],
    ['a line active', { lineActive: true }],
    ['the caller holding the button', { talk: 'held' }],
    ['a recording being stopped', { talk: 'stopping' }],
    ['a turn in flight', { inFlight: TURN }],
    ['a tick in flight', { inFlight: TICK }],
    ['an event in flight', { inFlight: { kind: 'event', event: { tag: 'confirm_yes' } } }],
    ['actions still queued', { queue: [{ tag: 'listen' }] }],
    ['an ended response waiting to finish', { respEnded: 'done' }],
    ['a speech_done due', { speechDoneDue: true }],
  ] as const)('does not hang up with %s', (_name, live) => {
    const before = waiting(live as Partial<Live>);
    const out = run(before, { tag: 'idle_timeout' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});
