// Tests of the dispatcher (P64, design 5.3, US-16.4, US-17).
//
// `reduce(model, input)` is the entry point P69 must export from `src/call/model/reduce.ts`.
// It takes the whole model and one input and returns `{ model, cmds }`. It is total: it
// dispatches on `stage.tag` to `start`, `controls`, `server` and `hangup`, and it owns the
// rows that no handler owns:
//   - `reduced_motion` in every stage;
//   - `call_tapped` in the ended stage ("Call again" and the Call button of the error screens).
// The handlers have their own tests (P52, P54, P56, P58). This file checks only the seams:
// a pair that design 5.3 does not list changes nothing, and the rows above.
//
// Samples below never use `req: 'start'`, so a `response` or `request_failed` sample can never
// be the one start answer that `connecting(start)` is waiting for.

import { describe, expect, it } from 'vitest';
import { reduce } from '../../src/call/model/reduce';
import type { Cmd, EndScreen, Input, Model, Stage } from '../../src/call/model/types';
import { introModel, liveModel, speakResp } from './helpers/model-fixtures';

const TAP_SEQUENCE: readonly Cmd[] = [
  { tag: 'sound', name: 'clunk' },
  { tag: 'unlock_speech' },
  { tag: 'unlock_clip_audio' },
  { tag: 'request_mic' },
];

// One sample of every `Input` tag. Invented data only.
const SAMPLES: readonly Input[] = [
  { tag: 'lang_picked', lang: 'ru' },
  { tag: 'call_tapped' },
  { tag: 'mic_result', result: 'granted' },
  { tag: 'mic_result', result: 'denied' },
  { tag: 'mic_result', result: 'unavailable' },
  { tag: 'response', req: 'event', event: { tag: 'speech_done' }, response: speakResp('ask_who', { seq: 9 }) },
  { tag: 'request_failed', req: 'turn', failure: { tag: 'recoverable', hint: 'send_failed' } },
  { tag: 'request_failed', req: 'event', failure: { tag: 'end', screen: { kind: 'line_dropped' } } },
  { tag: 'line_finished', id: 0 },
  { tag: 'beep_done' },
  { tag: 'press' },
  { tag: 'release', heldMs: 1200 },
  { tag: 'recording_ready', audioMs: 1350 },
  { tag: 'recording_failed' },
  { tag: 'recording_cancelled' },
  { tag: 'confirm', answer: 'yes' },
  { tag: 'confirm', answer: 'no' },
  { tag: 'keypad_open' },
  { tag: 'keypad_key', key: '7' },
  { tag: 'keypad_back' },
  { tag: 'keypad_submit' },
  { tag: 'no_number' },
  { tag: 'hangup_tapped' },
  { tag: 'tick' },
  { tag: 'idle_timeout' },
  { tag: 'interaction' },
  { tag: 'hint_timeout' },
  { tag: 'pagehide' },
  { tag: 'reduced_motion', value: true },
  { tag: 'reduced_motion', value: false },
];

const without = (tags: readonly Input['tag'][]): readonly Input[] => SAMPLES.filter((i) => !tags.includes(i.tag));

const label = (i: Input): string => {
  switch (i.tag) {
    case 'mic_result':
      return `mic_result ${i.result}`;
    case 'confirm':
      return `confirm ${i.answer}`;
    case 'reduced_motion':
      return `reduced_motion ${String(i.value)}`;
    case 'request_failed':
      return `request_failed ${i.failure.tag}`;
    default:
      return i.tag;
  }
};

const connectingModel = (step: 'mic' | 'start', over: Partial<Omit<Model, 'stage'>> = {}): Model => ({
  ...introModel(over),
  stage: { tag: 'connecting', step },
});

const endedModel = (end: EndScreen, over: Partial<Omit<Model, 'stage'>> = {}, tail: Extract<Stage, { tag: 'ended' }>['tail'] = null): Model => ({
  ...introModel(over),
  stage: { tag: 'ended', end, line: null, number: null, tail },
});

const END_SCREENS: readonly EndScreen[] = [
  { kind: 'done' },
  { kind: 'hung_up' },
  { kind: 'not_taking_calls' },
  { kind: 'out_of_tape' },
  { kind: 'unavailable' },
  { kind: 'line_dropped' },
  { kind: 'rate_limited', waitMin: 5 },
];

function expectIgnored(before: Model, input: Input): void {
  const out = reduce(before, input);
  expect(out.model).toEqual(before);
  expect(out.cmds).toEqual([]);
}

describe('pairs that design 5.3 does not list change nothing', () => {
  describe('intro', () => {
    // Listed: lang_picked, call_tapped, reduced_motion.
    it.each(without(['lang_picked', 'call_tapped', 'reduced_motion']).map((i) => [label(i), i] as const))(
      '%s is ignored',
      (_name, input) => {
        expectIgnored(introModel({ pickedLang: 'ru', chromeLang: 'ru' }), input);
      },
    );

    it('is ignored after the microphone was blocked too', () => {
      for (const input of without(['lang_picked', 'call_tapped', 'reduced_motion'])) {
        expectIgnored(introModel({}, { micBlocked: true }), input);
      }
    });
  });

  describe('connecting(mic)', () => {
    // Listed: mic_result, pagehide, reduced_motion.
    it.each(without(['mic_result', 'pagehide', 'reduced_motion']).map((i) => [label(i), i] as const))(
      '%s is ignored',
      (_name, input) => {
        expectIgnored(connectingModel('mic'), input);
      },
    );
  });

  describe('connecting(start)', () => {
    // Listed: the start answer (response or request_failed), pagehide, reduced_motion.
    it.each(
      without(['response', 'request_failed', 'pagehide', 'reduced_motion']).map((i) => [label(i), i] as const),
    )('%s is ignored', (_name, input) => {
      expectIgnored(connectingModel('start'), input);
    });
  });

  describe('live', () => {
    // Not listed for the live stage: lang_picked (the chips are hidden), call_tapped (no Call
    // button) and mic_result (the microphone was granted before `start`).
    it.each(
      SAMPLES.filter((i) => ['lang_picked', 'call_tapped', 'mic_result'].includes(i.tag)).map(
        (i) => [label(i), i] as const,
      ),
    )('%s is ignored', (_name, input) => {
      expectIgnored(liveModel({ talk: 'ready', typeNumberVisible: true }), input);
    });
  });

  describe('ended', () => {
    // Listed: call_tapped (by screen, below), reduced_motion, and a response while a hangup tail
    // is queued. Nothing else reaches an ended call.
    const unlisted = without(['call_tapped', 'reduced_motion']);

    it.each(END_SCREENS.map((e) => [e.kind, e] as const))('every other input is ignored on %s', (_kind, end) => {
      for (const input of unlisted) expectIgnored(endedModel(end), input);
    });

    it('a response is ignored when the hangup tail was already sent', () => {
      const before = endedModel({ kind: 'hung_up' }, {}, { token: 'tok-test-0001', seq: 4, state: 'sent' });
      for (const input of unlisted) expectIgnored(before, input);
    });
  });
});

describe('reduced_motion', () => {
  const MODELS: readonly (readonly [string, Model])[] = [
    ['intro', introModel()],
    ['intro, browser unsupported', introModel({}, { support: { ok: false, reason: 'insecure' } })],
    ['connecting(mic)', connectingModel('mic')],
    ['connecting(start)', connectingModel('start')],
    ['live', liveModel({ talk: 'ready' })],
    ['live, line active', liveModel({ lineActive: true })],
    ...END_SCREENS.map((e) => [`ended ${e.kind}`, endedModel(e)] as const),
  ];

  it.each(MODELS)('updates the flag to true in %s and changes nothing else', (_name, before) => {
    const out = reduce({ ...before, reducedMotion: false }, { tag: 'reduced_motion', value: true });
    expect(out.model).toEqual({ ...before, reducedMotion: true });
    expect(out.cmds).toEqual([]);
  });

  it.each(MODELS)('updates the flag to false in %s and changes nothing else', (_name, before) => {
    const out = reduce({ ...before, reducedMotion: true }, { tag: 'reduced_motion', value: false });
    expect(out.model).toEqual({ ...before, reducedMotion: false });
    expect(out.cmds).toEqual([]);
  });

  it('keeps the flag when the same value arrives again', () => {
    const before = liveModel({}, { reducedMotion: true });
    const out = reduce(before, { tag: 'reduced_motion', value: true });
    expect(out.model).toEqual(before);
    expect(out.cmds).toEqual([]);
  });
});

describe('Call again (call_tapped on done and hung_up)', () => {
  it.each(['done', 'hung_up'] as const)('%s returns to intro and starts nothing', (kind) => {
    const out = reduce(endedModel({ kind }), { tag: 'call_tapped' });
    expect(out.model.stage).toEqual({ tag: 'intro', support: { ok: true }, micBlocked: false });
    expect(out.cmds).toEqual([]);
  });

  it.each(['en', 'ru', 'tg'] as const)('keeps the picked language %s', (lang) => {
    const out = reduce(endedModel({ kind: 'done' }, { pickedLang: lang, chromeLang: lang }), { tag: 'call_tapped' });
    expect(out.model.pickedLang).toBe(lang);
    expect(out.model.chromeLang).toBe(lang);
  });

  it.each(['default', 'page100'] as const)('keeps the page %s', (page) => {
    const out = reduce(endedModel({ kind: 'hung_up' }, { page }), { tag: 'call_tapped' });
    expect(out.model.page).toBe(page);
  });

  it('keeps the reduced-motion flag and the line counter', () => {
    const out = reduce(endedModel({ kind: 'done' }, { reducedMotion: true, nextLineId: 7 }), { tag: 'call_tapped' });
    expect(out.model.reducedMotion).toBe(true);
    expect(out.model.nextLineId).toBe(7);
  });

  it('drops the kept line, the confirmed number and the hangup tail', () => {
    const before: Model = {
      ...introModel(),
      stage: {
        tag: 'ended',
        end: { kind: 'done' },
        line: { id: 4, text: 'Message recorded. Goodbye.', lang: 'en', style: 'normal', clip: false },
        number: '+992 900 000 000',
        tail: null,
      },
    };
    expect(reduce(before, { tag: 'call_tapped' }).model.stage).toEqual({
      tag: 'intro',
      support: { ok: true },
      micBlocked: false,
    });
  });

  it('emits no unlock, no microphone request and no api command', () => {
    const out = reduce(endedModel({ kind: 'done' }), { tag: 'call_tapped' });
    expect(out.cmds.map((c) => c.tag)).toEqual([]);
  });

  it('a second tap on the intro screen then starts the call as usual', () => {
    const intro = reduce(endedModel({ kind: 'done' }), { tag: 'call_tapped' }).model;
    const out = reduce(intro, { tag: 'call_tapped' });
    expect(out.model.stage).toEqual({ tag: 'connecting', step: 'mic' });
    expect(out.cmds).toEqual(TAP_SEQUENCE);
  });
});

describe('call_tapped on the error screens with a Call button', () => {
  it.each(['unavailable', 'line_dropped'] as const)('%s re-runs the tap sequence', (kind) => {
    const out = reduce(endedModel({ kind }), { tag: 'call_tapped' });
    expect(out.model.stage).toEqual({ tag: 'connecting', step: 'mic' });
    expect(out.cmds).toEqual(TAP_SEQUENCE);
  });

  it.each(['unavailable', 'line_dropped'] as const)('%s keeps the picked language and the page', (kind) => {
    const out = reduce(
      endedModel({ kind }, { pickedLang: 'tg', chromeLang: 'ru', page: 'page100', reducedMotion: true }),
      { tag: 'call_tapped' },
    );
    expect(out.model.pickedLang).toBe('tg');
    expect(out.model.page).toBe('page100');
    expect(out.model.reducedMotion).toBe(true);
  });

  it.each(['unavailable', 'line_dropped'] as const)('%s sends nothing to the network yet', (kind) => {
    const out = reduce(endedModel({ kind }), { tag: 'call_tapped' });
    expect(out.cmds.some((c) => c.tag.startsWith('api_'))).toBe(false);
  });

  it('the new attempt then goes through the usual start path', () => {
    const connecting = reduce(endedModel({ kind: 'unavailable' }, { pickedLang: 'ru', chromeLang: 'ru' }), {
      tag: 'call_tapped',
    }).model;
    const out = reduce(connecting, { tag: 'mic_result', result: 'granted' });
    expect(out.cmds).toEqual([{ tag: 'api_start', lang: 'ru', page: 'default' }]);
  });
});

describe('call_tapped on the end screens without a Call button', () => {
  it.each([
    { kind: 'not_taking_calls' },
    { kind: 'out_of_tape' },
    { kind: 'rate_limited', waitMin: null },
    { kind: 'rate_limited', waitMin: 12 },
  ] as const satisfies readonly EndScreen[])('is ignored on %o', (end) => {
    expectIgnored(endedModel(end), { tag: 'call_tapped' });
  });

  it('a repeated tap on these screens never starts a call', () => {
    for (const end of [{ kind: 'not_taking_calls' }, { kind: 'out_of_tape' }, { kind: 'rate_limited', waitMin: 3 }] as const) {
      let m = endedModel(end);
      for (let i = 0; i < 3; i += 1) {
        const out = reduce(m, { tag: 'call_tapped' });
        expect(out.cmds).toEqual([]);
        m = out.model;
      }
      expect(m.stage.tag).toBe('ended');
    }
  });
});

describe('totality', () => {
  it('returns a model and a command list for every stage and every sample input, without throwing', () => {
    const models: readonly Model[] = [
      introModel(),
      introModel({}, { support: { ok: false, reason: 'no_mime' } }),
      connectingModel('mic'),
      connectingModel('start'),
      liveModel(),
      liveModel({ talk: 'held' }),
      liveModel({ lineActive: true, line: { id: 0, text: 'Who is calling, please?', lang: 'en', style: 'normal', clip: false } }),
      ...END_SCREENS.map((e) => endedModel(e)),
    ];
    for (const m of models) {
      for (const input of SAMPLES) {
        const out = reduce(m, input);
        expect(out.model.stage.tag).toMatch(/^(intro|connecting|live|ended)$/);
        expect(Array.isArray(out.cmds)).toBe(true);
      }
    }
  });
});
