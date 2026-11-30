// Tests of the hang up flow (P58, design 5.5, US-16.5 to US-16.7, US-16.9).
//
// `handleHangup(model, input)` is the entry point P59 must export from `src/call/model/hangup.ts`.
// It takes the whole model and one input and returns `{ model, cmds }`, like `handleServer`. It
// handles three kinds of input:
//   - `hangup_tapped` and `pagehide` in the live stage, and `pagehide` while connecting;
//   - `response` and `request_failed` in the ended stage, where a queued hangup tail may be due.
// Any other stage or input returns the same model and no commands. `hangupFlow` is the shared
// helper behind `hangup_tapped`. It is exercised here through `handleHangup`.
// The idle timeout uses the same flow and is tested in `server.test.ts`.

import { describe, expect, it } from 'vitest';
import { handleHangup } from '../../src/call/model/hangup';
import type { CallerEvent, Cmd, InFlight, Input, Live, Model, ShownLine, Stage } from '../../src/call/model/types';
import { cmdTags, endedResp, introModel, listenResp, liveModel, liveOf, speakResp } from './helpers/model-fixtures';

const TOKEN = 'tok-test-0001';

const LINE: ShownLine = { id: 3, text: 'Who is calling, please?', lang: 'en', style: 'normal', clip: false };
const TURN: InFlight = { kind: 'turn', event: null };
const TICK: InFlight = { kind: 'tick', event: { tag: 'haunt_tick' } };
const EVENT: InFlight = { kind: 'event', event: { tag: 'speech_done' } };
const HANGUP: CallerEvent = { tag: 'hangup' };

const run = (m: Model, input: Input) => handleHangup(m, input);

const endedStage = (m: Model) => {
  if (m.stage.tag !== 'ended') throw new Error(`expected ended stage, got ${m.stage.tag}`);
  return m.stage;
};

const SHUTDOWN: readonly string[] = ['sound', 'cancel_line', 'discard_recording', 'release_mic'];

/** A model that is already ended with a hangup tail, as the flow leaves it. */
const endedWithTail = (state: 'queued' | 'sent', seq = 4): Model => ({
  ...liveModel(),
  stage: {
    tag: 'ended',
    end: { kind: 'hung_up' },
    line: null,
    number: null,
    tail: { token: TOKEN, seq, state },
  } satisfies Stage,
});

describe('hangup_tapped with nothing in flight', () => {
  it('emits the shutdown commands, then hangup with the current token and seq', () => {
    const out = run(liveModel({ wire: { token: TOKEN, seq: 5 } }), { tag: 'hangup_tapped' });
    expect(cmdTags(out.cmds)).toEqual([...SHUTDOWN, 'api_event']);
    expect(out.cmds[0]).toEqual({ tag: 'sound', name: 'clunk' });
    expect(out.cmds[out.cmds.length - 1]).toEqual({
      tag: 'api_event',
      kind: 'event',
      token: TOKEN,
      seq: 5,
      event: HANGUP,
    });
  });

  it('shows hung_up at once, with the tail sent and no kept line or number', () => {
    const before = liveModel({ wire: { token: TOKEN, seq: 5 }, line: LINE, confirmedDisplay: '+992 900 000 000' });
    const stage = endedStage(run(before, { tag: 'hangup_tapped' }).model);
    expect(stage.end).toEqual({ kind: 'hung_up' });
    expect(stage.tail).toEqual({ token: TOKEN, seq: 5, state: 'sent' });
    expect(stage.line).toBeNull();
    expect(stage.number).toBeNull();
  });

  it.each([
    ['a line active', { lineActive: true, line: LINE }],
    ['the caller holding the button', { talk: 'held' }],
    ['a recording being stopped', { talk: 'stopping' }],
    ['the keypad open', { typeNumberVisible: true, keypad: { open: true, value: '+99', invalid: false } }],
    ['actions queued', { queue: [{ tag: 'listen' }] }],
    ['a read-back showing', { readback: { display: '+992 900 000 000', spoken: 'plus 9 9 2' } }],
    ['Haunt waiting', { hauntWait: true }],
  ] as const)('works with %s', (_name, live) => {
    const out = run(liveModel(live as Partial<Live>), { tag: 'hangup_tapped' });
    expect(cmdTags(out.cmds)).toEqual([...SHUTDOWN, 'api_event']);
    expect(endedStage(out.model).end).toEqual({ kind: 'hung_up' });
  });

  it('releases the microphone exactly once', () => {
    const out = run(liveModel(), { tag: 'hangup_tapped' });
    expect(out.cmds.filter((c) => c.tag === 'release_mic')).toHaveLength(1);
  });

  it('sends exactly one request', () => {
    const out = run(liveModel(), { tag: 'hangup_tapped' });
    expect(out.cmds.filter((c) => c.tag.startsWith('api_'))).toHaveLength(1);
  });
});

describe('hangup_tapped with a request in flight', () => {
  it.each([
    ['a turn', TURN],
    ['an event', EVENT],
    ['a tick', TICK],
  ] as const)('with %s sends no request, queues the tail and shows hung_up', (_name, inFlight) => {
    const out = run(liveModel({ inFlight, wire: { token: TOKEN, seq: 6 } }), { tag: 'hangup_tapped' });
    expect(cmdTags(out.cmds)).toEqual(SHUTDOWN);
    expect(out.cmds[0]).toEqual({ tag: 'sound', name: 'clunk' });
    const stage = endedStage(out.model);
    expect(stage.end).toEqual({ kind: 'hung_up' });
    expect(stage.tail).toEqual({ token: TOKEN, seq: 6, state: 'queued' });
  });

  it('sends the hangup when that response arrives, with the response seq, and drops its actions', () => {
    const queued = run(liveModel({ inFlight: TURN, wire: { token: TOKEN, seq: 6 } }), { tag: 'hangup_tapped' }).model;
    const out = run(queued, {
      tag: 'response',
      req: 'turn',
      event: null,
      response: speakResp('ask_more', { seq: 7, then: [{ tag: 'listen' }] }),
    });
    expect(out.cmds).toEqual([{ tag: 'api_event', kind: 'event', token: TOKEN, seq: 7, event: HANGUP }]);
    const stage = endedStage(out.model);
    expect(stage.end).toEqual({ kind: 'hung_up' });
    expect(stage.tail?.state).toBe('sent');
    expect(stage.line).toBeNull();
  });

  it('shows no line from the dropped response and plays no beep', () => {
    const queued = endedWithTail('queued');
    const out = run(queued, { tag: 'response', req: 'turn', event: null, response: listenResp({ seq: 5 }) });
    expect(out.cmds.some((c) => c.tag === 'show_line' || c.tag === 'sound')).toBe(false);
  });

  it('sends the hangup after a tick response too', () => {
    const queued = run(liveModel({ inFlight: TICK, hauntWait: true, wire: { token: TOKEN, seq: 2 } }), {
      tag: 'hangup_tapped',
    }).model;
    const out = run(queued, {
      tag: 'response',
      req: 'tick',
      event: { tag: 'haunt_tick' },
      response: speakResp('ask_more', { seq: 3, style: 'possessed' }),
    });
    expect(out.cmds).toEqual([{ tag: 'api_event', kind: 'event', token: TOKEN, seq: 3, event: HANGUP }]);
  });

  it('sends the hangup once even when the response itself ended the call', () => {
    const out = run(endedWithTail('queued'), {
      tag: 'response',
      req: 'event',
      event: { tag: 'speech_done' },
      response: endedResp('done', { seq: 9 }),
    });
    expect(out.cmds).toEqual([{ tag: 'api_event', kind: 'event', token: TOKEN, seq: 9, event: HANGUP }]);
    expect(endedStage(out.model).end).toEqual({ kind: 'hung_up' });
  });

  it('sends no second hangup for a later response', () => {
    const first = run(endedWithTail('queued'), { tag: 'response', req: 'turn', event: null, response: listenResp({ seq: 5 }) });
    const second = run(first.model, { tag: 'response', req: 'event', event: HANGUP, response: endedResp('done', { seq: 6 }) });
    expect(second.cmds).toEqual([]);
    expect(second.model).toEqual(first.model);
  });
});

describe('responses in the ended stage with no queued tail', () => {
  it.each([
    ['a sent tail', endedWithTail('sent')],
    [
      'no tail',
      { ...liveModel(), stage: { tag: 'ended', end: { kind: 'hung_up' }, line: null, number: null, tail: null } } as Model,
    ],
  ])('with %s ignores the response: no commands, same model', (_name, before) => {
    const out = run(before, { tag: 'response', req: 'event', event: HANGUP, response: endedResp('done', { seq: 8 }) });
    expect(out.cmds).toEqual([]);
    expect(out.model).toEqual(before);
  });
});

describe('a failed hangup never changes the screen', () => {
  it.each([
    ['line_dropped', { kind: 'line_dropped' }],
    ['unavailable', { kind: 'unavailable' }],
    ['rate_limited', { kind: 'rate_limited', waitMin: 5 }],
  ] as const)('request_failed with end %s keeps hung_up', (_name, screen) => {
    const before = endedWithTail('sent');
    const out = run(before, { tag: 'request_failed', req: 'event', failure: { tag: 'end', screen } });
    expect(endedStage(out.model).end).toEqual({ kind: 'hung_up' });
    expect(out.cmds.some((c) => c.tag === 'show_line')).toBe(false);
  });

  it('request_failed recoverable keeps hung_up', () => {
    const out = run(endedWithTail('sent'), {
      tag: 'request_failed',
      req: 'turn',
      failure: { tag: 'recoverable', hint: 'send_failed' },
    });
    expect(endedStage(out.model).end).toEqual({ kind: 'hung_up' });
  });

  it('request_failed for the request that held a queued tail keeps hung_up', () => {
    const out = run(endedWithTail('queued'), {
      tag: 'request_failed',
      req: 'turn',
      failure: { tag: 'end', screen: { kind: 'line_dropped' } },
    });
    expect(endedStage(out.model).end).toEqual({ kind: 'hung_up' });
  });

  it('a failed request from a live call that was hung up while in flight cannot reopen the call', () => {
    const queued = run(liveModel({ inFlight: TURN }), { tag: 'hangup_tapped' }).model;
    const out = run(queued, {
      tag: 'request_failed',
      req: 'turn',
      failure: { tag: 'recoverable', hint: 'hold_hint' },
    });
    expect(out.model.stage.tag).toBe('ended');
  });
});

describe('pagehide', () => {
  it('live emits beacon_hangup, release_mic and cancel_line in that order, with the current token and seq', () => {
    const out = run(liveModel({ wire: { token: TOKEN, seq: 4 } }), { tag: 'pagehide' });
    expect(out.cmds).toEqual<Cmd[]>([
      { tag: 'beacon_hangup', token: TOKEN, seq: 4 },
      { tag: 'release_mic' },
      { tag: 'cancel_line' },
    ]);
  });

  it('live ends hung_up', () => {
    const out = run(liveModel({ line: LINE, lineActive: true }), { tag: 'pagehide' });
    expect(endedStage(out.model).end).toEqual({ kind: 'hung_up' });
  });

  it('live sends no api request, because the beacon is the send', () => {
    const out = run(liveModel(), { tag: 'pagehide' });
    expect(out.cmds.some((c) => c.tag.startsWith('api_'))).toBe(false);
  });

  it('live with a request in flight still sends the beacon with the last applied seq', () => {
    const out = run(liveModel({ inFlight: TURN, wire: { token: TOKEN, seq: 8 } }), { tag: 'pagehide' });
    expect(out.cmds[0]).toEqual({ tag: 'beacon_hangup', token: TOKEN, seq: 8 });
  });

  it('live sends no second hangup when a response arrives afterwards', () => {
    const ended = run(liveModel({ inFlight: TURN }), { tag: 'pagehide' }).model;
    const out = run(ended, { tag: 'response', req: 'turn', event: null, response: listenResp({ seq: 2 }) });
    expect(out.cmds).toEqual([]);
  });

  it('live releases the microphone exactly once', () => {
    const out = run(liveModel({ talk: 'held' }), { tag: 'pagehide' });
    expect(out.cmds.filter((c) => c.tag === 'release_mic')).toHaveLength(1);
  });

  it.each(['mic', 'start'] as const)('while connecting (%s) emits release_mic only', (step) => {
    const before: Model = { ...introModel(), stage: { tag: 'connecting', step } };
    const out = run(before, { tag: 'pagehide' });
    expect(out.cmds).toEqual([{ tag: 'release_mic' }]);
  });

  it('on the intro screen does nothing', () => {
    const before = introModel();
    const out = run(before, { tag: 'pagehide' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('after the call ended does nothing', () => {
    const before = endedWithTail('sent');
    const out = run(before, { tag: 'pagehide' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('inputs that do not apply', () => {
  it.each([
    ['intro', introModel()],
    ['connecting', { ...introModel(), stage: { tag: 'connecting', step: 'start' } } as Model],
    ['ended', endedWithTail('sent')],
  ])('hangup_tapped on %s is ignored', (_name, before) => {
    const out = run(before, { tag: 'hangup_tapped' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it.each([
    { tag: 'press' },
    { tag: 'tick' },
    { tag: 'interaction' },
    { tag: 'idle_timeout' },
    { tag: 'beep_done' },
  ] as const)('a live %s is ignored here', (input) => {
    const before = liveModel({ talk: 'ready' });
    const out = run(before, input);
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('a live response is not handled here', () => {
    const before = liveModel({ inFlight: TURN });
    const out = run(before, { tag: 'response', req: 'turn', event: null, response: listenResp({ seq: 2 }) });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('a live line active is cancelled by hangup_tapped and the live model is not mutated', () => {
    const before = liveModel({ lineActive: true, line: LINE });
    const snapshot = JSON.parse(JSON.stringify(before)) as Model;
    run(before, { tag: 'hangup_tapped' });
    expect(before).toEqual(snapshot);
    expect(liveOf(before).lineActive).toBe(true);
  });
});
