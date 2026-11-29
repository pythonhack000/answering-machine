// Tests of the intro and start handlers (P52, design 5.3 "Intro and start" rows).
//
// `handleStart(model, input)` is the entry point P53 must export from `src/call/model/start.ts`.
// It takes the whole model and one input and returns `{ model, cmds }`, like `finishCall` and
// `applyResponse`. It handles the `intro` and `connecting` stages only. Rows for other stages
// belong to the dispatcher (P64), so they are not tested here.

import { describe, expect, it } from 'vitest';
import { handleStart } from '../../src/call/model/start';
import type { Cmd, Input, Model, Stage } from '../../src/call/model/types';
import type { PageId } from '../../src/shared/pages';
import {
  cmdTags,
  endedResp,
  introModel,
  liveOf,
  speakResp,
} from './helpers/model-fixtures';

const TOKEN = 'tok-start-0001';

const TAP_SEQUENCE: readonly Cmd[] = [
  { tag: 'sound', name: 'clunk' },
  { tag: 'unlock_speech' },
  { tag: 'unlock_clip_audio' },
  { tag: 'request_mic' },
];

function connectingModel(step: 'mic' | 'start', overrides: Partial<Omit<Model, 'stage'>> = {}): Model {
  return { ...introModel(overrides), stage: { tag: 'connecting', step } };
}

function stageOf<T extends Stage['tag']>(m: Model, tag: T): Extract<Stage, { readonly tag: T }> {
  if (m.stage.tag !== tag) throw new Error(`expected ${tag} stage, got ${m.stage.tag}`);
  return m.stage as Extract<Stage, { readonly tag: T }>;
}

const run = (m: Model, input: Input) => handleStart(m, input);

describe('lang_picked', () => {
  it('sets pickedLang and chromeLang, starts nothing and stays on intro', () => {
    const before = introModel({ pickedLang: 'en', chromeLang: 'en' });
    const out = run(before, { tag: 'lang_picked', lang: 'tg' });
    expect(out.model.pickedLang).toBe('tg');
    expect(out.model.chromeLang).toBe('tg');
    expect(out.model.stage).toEqual(before.stage);
    expect(out.cmds).toEqual([]);
  });
});

describe('call_tapped', () => {
  it('moves to connecting(mic) and emits the four commands in the fixed order', () => {
    const out = run(introModel(), { tag: 'call_tapped' });
    expect(out.model.stage).toEqual({ tag: 'connecting', step: 'mic' });
    expect(out.cmds).toEqual(TAP_SEQUENCE);
  });

  it('emits nothing that waits on the network or on a promise between the four commands', () => {
    const out = run(introModel(), { tag: 'call_tapped' });
    expect(cmdTags(out.cmds)).toEqual(['sound', 'unlock_speech', 'unlock_clip_audio', 'request_mic']);
    expect(out.cmds.some((c) => c.tag.startsWith('api_'))).toBe(false);
  });

  it('sends no api_start before the microphone answers', () => {
    const out = run(introModel(), { tag: 'call_tapped' });
    expect(cmdTags(out.cmds)).not.toContain('api_start');
  });

  it('keeps the picked language, the page and the reduced-motion flag', () => {
    const before = introModel({ pickedLang: 'ru', chromeLang: 'ru', page: 'page100', reducedMotion: true });
    const out = run(before, { tag: 'call_tapped' });
    expect(out.model.pickedLang).toBe('ru');
    expect(out.model.chromeLang).toBe('ru');
    expect(out.model.page).toBe('page100');
    expect(out.model.reducedMotion).toBe(true);
  });

  it('works again after the microphone was blocked (the retry Call button)', () => {
    const out = run(introModel({}, { micBlocked: true }), { tag: 'call_tapped' });
    expect(out.model.stage).toEqual({ tag: 'connecting', step: 'mic' });
    expect(out.cmds).toEqual(TAP_SEQUENCE);
  });

  it.each(['insecure', 'no_mic_api', 'no_recorder', 'no_mime'] as const)(
    'is ignored when the browser is unsupported (%s)',
    (reason) => {
      const before = introModel({}, { support: { ok: false, reason } });
      const out = run(before, { tag: 'call_tapped' });
      expect(out.model).toEqual(before);
      expect(out.cmds).toEqual([]);
    },
  );

  it.each(['mic', 'start'] as const)('is ignored while connecting (%s), so a double tap starts nothing', (step) => {
    const before = connectingModel(step);
    const out = run(before, { tag: 'call_tapped' });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });

  it('a second tap after the first changes nothing', () => {
    const first = run(introModel(), { tag: 'call_tapped' });
    const second = run(first.model, { tag: 'call_tapped' });
    expect(second.model).toEqual(first.model);
    expect(second.cmds).toEqual([]);
  });
});

describe('mic_result', () => {
  it.each(['denied', 'unavailable'] as const)('%s returns to intro with micBlocked and releases the mic', (result) => {
    const out = run(connectingModel('mic', { pickedLang: 'ru', chromeLang: 'ru' }), { tag: 'mic_result', result });
    expect(out.model.stage).toEqual({ tag: 'intro', support: { ok: true }, micBlocked: true });
    expect(out.cmds).toEqual([{ tag: 'release_mic' }]);
    expect(out.model.pickedLang).toBe('ru');
  });

  it('granted moves to connecting(start) and sends api_start with the picked language and page', () => {
    const out = run(connectingModel('mic', { pickedLang: 'ru', chromeLang: 'ru' }), { tag: 'mic_result', result: 'granted' });
    expect(out.model.stage).toEqual({ tag: 'connecting', step: 'start' });
    expect(out.cmds).toEqual([{ tag: 'api_start', lang: 'ru', page: 'default' }]);
  });

  it.each(['default', 'page100'] as const)('granted sends page %s', (page: PageId) => {
    const out = run(connectingModel('mic', { page }), { tag: 'mic_result', result: 'granted' });
    expect(out.cmds).toEqual([{ tag: 'api_start', lang: 'en', page }]);
  });

  it('granted sends no deviceId (DEVICE_ID_ENABLED is false)', () => {
    const out = run(connectingModel('mic'), { tag: 'mic_result', result: 'granted' });
    const cmd = out.cmds[0];
    expect(cmd?.tag).toBe('api_start');
    expect(cmd !== undefined && 'deviceId' in cmd).toBe(false);
  });

  it('uses the language picked when Call was tapped, not a later chrome language', () => {
    const out = run(connectingModel('mic', { pickedLang: 'tg', chromeLang: 'en' }), { tag: 'mic_result', result: 'granted' });
    expect(out.cmds).toEqual([{ tag: 'api_start', lang: 'tg', page: 'default' }]);
  });
});

describe('start response', () => {
  const startOpts = { callToken: TOKEN, seq: 1 };

  it('ended: false enters the live stage with the token and seq in memory and shows the first line', () => {
    const out = run(connectingModel('start'), {
      tag: 'response',
      req: 'start',
      event: null,
      response: speakResp('greeting', startOpts),
    });
    const live = liveOf(out.model);
    expect(live.wire).toEqual({ token: TOKEN, seq: 1 });
    expect(live.inFlight).toBeNull();
    expect(live.lineActive).toBe(true);
    expect(live.line?.text).toBe("Hello. You've reached the answering machine. Who's calling, and what's it about?");
    expect(cmdTags(out.cmds)).toEqual(['show_line']);
    expect(out.cmds).not.toContainEqual({ tag: 'release_mic' });
  });

  it('ended: false queues speech_done for after the greeting', () => {
    const out = run(connectingModel('start'), {
      tag: 'response',
      req: 'start',
      event: null,
      response: speakResp('greeting', startOpts),
    });
    expect(liveOf(out.model).speechDoneDue).toBe(true);
  });

  it('ended: false counts the line and sets the chrome language from it', () => {
    const out = run(connectingModel('start', { nextLineId: 0 }), {
      tag: 'response',
      req: 'start',
      event: null,
      response: speakResp('greeting', { ...startOpts, lang: 'ru' }),
    });
    expect(out.model.nextLineId).toBe(1);
    expect(out.model.chromeLang).toBe('ru');
  });

  it('ended: true emits release_mic first, then the same commands as the not-ended path', () => {
    const actions = speakResp('not_taking_calls', startOpts).actions;
    const normal = run(connectingModel('start'), {
      tag: 'response',
      req: 'start',
      event: null,
      response: speakResp('not_taking_calls', startOpts),
    });
    const ended = run(connectingModel('start'), {
      tag: 'response',
      req: 'start',
      event: null,
      response: endedResp('not_taking_calls', { ...startOpts, actions }),
    });
    expect(ended.cmds[0]).toEqual({ tag: 'release_mic' });
    expect(ended.cmds.slice(1)).toEqual(normal.cmds);
  });

  it('ended: true still plays the returned line and ends only after it (same code path)', () => {
    const out = run(connectingModel('start'), {
      tag: 'response',
      req: 'start',
      event: null,
      response: endedResp('not_taking_calls', startOpts),
    });
    const live = liveOf(out.model);
    expect(live.lineActive).toBe(true);
    expect(live.line?.text).toBe('This line is not taking calls.');
    expect(live.respEnded).toBe('not_taking_calls');
    expect(live.wire).toEqual({ token: TOKEN, seq: 1 });
  });

  it('ended: true and ended: false leave the same stage tag and the same line', () => {
    const response = (ended: boolean) =>
      ended
        ? endedResp('done', { ...startOpts, actions: speakResp('greeting', startOpts).actions })
        : speakResp('greeting', startOpts);
    const a = run(connectingModel('start'), { tag: 'response', req: 'start', event: null, response: response(false) });
    const b = run(connectingModel('start'), { tag: 'response', req: 'start', event: null, response: response(true) });
    expect(a.model.stage.tag).toBe('live');
    expect(b.model.stage.tag).toBe('live');
    expect(liveOf(a.model).line).toEqual(liveOf(b.model).line);
  });
});

describe('failed start', () => {
  it('unavailable gives an error screen, releases the mic and sends nothing', () => {
    const out = run(connectingModel('start'), {
      tag: 'request_failed',
      req: 'start',
      failure: { tag: 'end', screen: { kind: 'unavailable' } },
    });
    expect(stageOf(out.model, 'ended')).toEqual({
      tag: 'ended',
      end: { kind: 'unavailable' },
      line: null,
      number: null,
      tail: null,
    });
    expect(out.cmds).toEqual([{ tag: 'release_mic' }]);
  });

  it('rate_limited keeps its wait and does not retry', () => {
    const out = run(connectingModel('start'), {
      tag: 'request_failed',
      req: 'start',
      failure: { tag: 'end', screen: { kind: 'rate_limited', waitMin: 5 } },
    });
    expect(stageOf(out.model, 'ended').end).toEqual({ kind: 'rate_limited', waitMin: 5 });
    expect(cmdTags(out.cmds)).toEqual(['release_mic']);
  });

  it('never emits api_start again after a failure', () => {
    const out = run(connectingModel('start'), {
      tag: 'request_failed',
      req: 'start',
      failure: { tag: 'end', screen: { kind: 'unavailable' } },
    });
    expect(cmdTags(out.cmds)).not.toContain('api_start');
  });
});
