// Tests of the controller (P86, design 11.2). The target is `createController(ports, boot)` from
// `src/call/ui/controller.ts`, which P88 writes. It returns `{ dispatch(input), model() }`.
//
// The reducer is already covered by its own tests, so these tests are about the shell: what the
// controller does with each command, in which order, and when timers are armed and cleared.
// All ports are the fakes of `helpers/fake-ports.ts`. Nothing here touches a browser API, the
// network, real timers or Workers AI (US-24.6). Numbers and tokens are invented.

import { describe, expect, it } from 'vitest';
import {
  HAUNT_TICK_MS,
  IDLE_HANGUP_MS,
  LINE_PAUSE_MS,
  RELEASE_TAIL_MS,
  VOICES_WAIT_MS,
} from '../../src/call/constants';
import type { BootParams } from '../../src/call/model/initial';
import type { Ports, ClockPort, EventArgs, TurnArgs } from '../../src/call/io/ports';
import type { DecodedResponse } from '../../src/call/protocol/wire';
import { lineTimings } from '../../src/call/speech/line';
import { createController } from '../../src/call/ui/controller';
import { t } from '../../src/shared/i18n/index';
import {
  createFakeClock,
  createFakePorts,
  noActivatingCalls,
  responseOutcome,
} from './helpers/fake-ports';
import type { FakePorts, FakePortsOptions } from './helpers/fake-ports';
import { endedResp, listenResp, liveOf, readbackResp, speakResp } from './helpers/model-fixtures';

const TOKEN = 'tok-ctrl-0001';

const BOOT: BootParams = {
  pickedLang: 'en',
  page: 'default',
  support: { ok: true },
  reducedMotion: false,
};

const START = { seq: 1, callToken: TOKEN, page: 'default' } as const;

/** Lets resolved promises (the fake ports answer through them) run their continuations. */
async function flush(rounds = 10): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function setup(options: FakePortsOptions = {}) {
  const ports = createFakePorts(options);
  const controller = createController(ports, BOOT);
  return { ports, controller };
}

type Controller = ReturnType<typeof createController>;

/** Taps Call and lets the mic and start answers arrive. `first` is the start response. */
async function startCall(ports: FakePorts, c: Controller, first: DecodedResponse): Promise<void> {
  ports.api.script('start', responseOutcome(first));
  c.dispatch({ tag: 'call_tapped' });
  await flush();
}

const eventsOf = (p: FakePorts): EventArgs[] =>
  p.api.calls.flatMap((call) => (call.kind === 'event' ? [call.args] : []));
const turnsOf = (p: FakePorts): TurnArgs[] =>
  p.api.calls.flatMap((call) => (call.kind === 'turn' ? [call.args] : []));

/** Both halves of a line are done: typing and speech. The pause is left to the test. */
function finishLine(p: FakePorts): void {
  p.animator.finishTyping();
  p.speech.endLast();
}

/** Wraps a method so that each call is also written to a shared, ordered log. */
function spy(log: string[], label: string, obj: object, key: string): void {
  const target = obj as Record<string, unknown>;
  const original = target[key];
  if (typeof original !== 'function') throw new Error(`${label} is not a function`);
  target[key] = (...args: unknown[]): unknown => {
    log.push(label);
    return (original as (...a: unknown[]) => unknown).apply(obj, args);
  };
}

describe('boot (US-02.6)', () => {
  it('makes no activating call on capture, sound, speech, clip or api before call_tapped', () => {
    const { ports } = setup();
    expect(noActivatingCalls(ports)).toBe(true);
  });

  it('still makes none after inputs that are not the tap', () => {
    const { ports, controller } = setup();
    controller.dispatch({ tag: 'lang_picked', lang: 'tg' });
    controller.dispatch({ tag: 'reduced_motion', value: true });
    controller.dispatch({ tag: 'interaction' });
    controller.dispatch({ tag: 'press' });
    expect(noActivatingCalls(ports)).toBe(true);
  });

  it('starts on the intro stage with the boot parameters', () => {
    const { controller } = setup();
    const m = controller.model();
    expect(m.stage.tag).toBe('intro');
    expect(m.pickedLang).toBe('en');
    expect(m.page).toBe('default');
  });
});

describe('the tap sequence (US-05.3)', () => {
  it('runs clunk (with the unlock first), speech unlock, clip unlock and the mic request in order', () => {
    const { ports, controller } = setup();
    const log: string[] = [];
    spy(log, 'sound.unlock', ports.sound, 'unlock');
    spy(log, 'sound.clunk', ports.sound, 'clunk');
    spy(log, 'speech.unlock', ports.speech, 'unlock');
    spy(log, 'clip.unlock', ports.clip, 'unlock');
    spy(log, 'capture.acquire', ports.capture, 'acquire');

    controller.dispatch({ tag: 'call_tapped' });

    expect(log).toEqual(['sound.unlock', 'sound.clunk', 'speech.unlock', 'clip.unlock', 'capture.acquire']);
  });

  it('request_mic runs acquire and whenVoices with VOICES_WAIT_MS', () => {
    const { ports, controller } = setup();
    controller.dispatch({ tag: 'call_tapped' });
    expect(ports.capture.acquireCount).toBe(1);
    expect(ports.speech.whenVoicesCalls).toEqual([VOICES_WAIT_MS]);
  });

  it('sends start with the picked language and page once the mic is granted', async () => {
    const { ports, controller } = setup();
    controller.dispatch({ tag: 'lang_picked', lang: 'ru' });
    controller.dispatch({ tag: 'call_tapped' });
    expect(ports.api.callsOf('start')).toHaveLength(0); // not before the mic answers
    await flush();
    const starts = ports.api.callsOf('start');
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ kind: 'start', req: { lang: 'ru', page: 'default' } });
  });

  it('sends no start and releases the mic when the mic is denied', async () => {
    const { ports, controller } = setup();
    ports.capture.acquireResult = 'denied';
    controller.dispatch({ tag: 'call_tapped' });
    await flush();
    expect(ports.api.callsOf('start')).toHaveLength(0);
    expect(controller.model().stage).toMatchObject({ tag: 'intro', micBlocked: true });
    expect(ports.capture.releaseCount).toBe(1);
  });

  it('shows the unavailable end screen and releases the mic when start fails', async () => {
    const { ports, controller } = setup();
    ports.api.script('start', {
      tag: 'failed',
      failure: { tag: 'end', screen: { kind: 'unavailable' } },
    });
    controller.dispatch({ tag: 'call_tapped' });
    await flush();
    expect(controller.model().stage).toMatchObject({ tag: 'ended', end: { kind: 'unavailable' } });
    expect(ports.capture.releaseCount).toBe(1);
    expect(ports.capture.tracks.every((tr) => tr.stopCalls === 1)).toBe(true);
  });
});

describe('sound clunk', () => {
  it('unlocks the sound once, on first use, and plays the clunk every time', async () => {
    const { ports, controller } = setup();
    // show_keypad alone opens the keypad, so key taps are allowed with no line on screen.
    await startCall(ports, controller, {
      seq: 1,
      serverNowMs: 0,
      ended: false,
      endKind: null,
      retryAfterSec: null,
      actions: [{ tag: 'show_keypad' }],
      callToken: TOKEN,
      page: 'default',
    });
    controller.dispatch({ tag: 'keypad_key', key: '5' });
    controller.dispatch({ tag: 'keypad_key', key: '6' });

    expect(ports.sound.log.slice(0, 2)).toEqual(['unlock', 'clunk']);
    expect(ports.sound.count('unlock')).toBe(1);
    expect(ports.sound.count('clunk')).toBe(3); // the tap and two keys
  });
});

describe('sound beep', () => {
  it('dispatches beep_done after ms + 60', async () => {
    const { ports, controller } = setup({ beepMs: 500 });
    await startCall(ports, controller, listenResp(START));
    expect(ports.sound.count('beep')).toBe(1);
    expect(liveOf(controller.model()).talk).toBe('arming');
    expect(ports.clock.pendingDelays()).toContain(560);

    ports.clock.advance(559);
    expect(liveOf(controller.model()).talk).toBe('arming');
    ports.clock.advance(1);
    expect(liveOf(controller.model()).talk).toBe('ready');
  });

  it('dispatches beep_done at once when the beep is silent (ms is 0)', async () => {
    const { ports, controller } = setup({ beepMs: 0 });
    await startCall(ports, controller, listenResp(START));
    expect(ports.sound.count('beep')).toBe(1);
    expect(liveOf(controller.model()).talk).toBe('ready');
  });
});

describe('show_line', () => {
  it('picks the voice by the line language, starts speech, typing and the plain hiss', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', START));

    expect(ports.speech.spoken).toHaveLength(1);
    const plan = ports.speech.spoken[0]?.plan;
    expect(plan?.text).toBe(t('en', 'ask_who'));
    expect(plan?.bcp47).toBe('en-US');
    expect(plan?.voice?.name).toBe('Fake English');
    expect(plan?.rate).toBe(0.95);
    expect(plan?.pitch).toBe(1);

    expect(ports.animator.starts).toHaveLength(1);
    expect(ports.animator.starts[0]?.text).toBe(t('en', 'ask_who'));
    expect(ports.sound.count('startHiss')).toBe(1);
    expect(ports.sound.count('startHissPossessed')).toBe(0);
  });

  it('reads a Russian line with the Russian voice and a Tajik line with the Russian voice', async () => {
    const ru = setup();
    await startCall(ru.ports, ru.controller, speakResp('ask_who', { ...START, lang: 'ru' }));
    expect(ru.ports.speech.spoken[0]?.plan.voice?.name).toBe('Fake Russian');
    expect(ru.ports.speech.spoken[0]?.plan.bcp47).toBe('ru-RU');

    const tg = setup();
    await startCall(tg.ports, tg.controller, speakResp('ask_who', { ...START, lang: 'tg' }));
    expect(tg.ports.speech.spoken[0]?.plan.voice?.name).toBe('Fake Russian');
    expect(tg.ports.speech.spoken[0]?.plan.bcp47).toBe('ru-RU');
    expect(tg.ports.speech.spoken[0]?.plan.text).toBe(t('tg', 'ask_who'));
  });

  it('starts the possessed hiss, with the low rate and pitch, for a possessed line', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', { ...START, style: 'possessed' }));
    expect(ports.sound.count('startHissPossessed')).toBe(1);
    expect(ports.sound.count('startHiss')).toBe(0);
    expect(ports.speech.spoken[0]?.plan.rate).toBe(0.78);
    expect(ports.speech.spoken[0]?.plan.pitch).toBe(0.35);
  });

  it('dispatches line_finished once, after the typing, the speech and LINE_PAUSE_MS', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', START));
    const id = liveOf(controller.model()).line?.id;
    expect(liveOf(controller.model()).lineActive).toBe(true);

    ports.animator.finishTyping();
    ports.clock.advance(LINE_PAUSE_MS * 2);
    expect(liveOf(controller.model()).lineActive).toBe(true); // speech is not done yet

    ports.speech.endLast();
    ports.clock.advance(LINE_PAUSE_MS - 1);
    expect(liveOf(controller.model()).lineActive).toBe(true);
    ports.clock.advance(1);
    await flush();

    expect(liveOf(controller.model()).line?.id).toBe(id);
    expect(liveOf(controller.model()).lineActive).toBe(false);
    // The server waits for speech_done after a line that ends the response, so it is sent once.
    expect(eventsOf(ports).filter((e) => e.event.tag === 'speech_done')).toHaveLength(1);
    expect(ports.sound.count('stopHiss')).toBeGreaterThanOrEqual(1);
  });

  it('finishes a line once even when the engine fires onEnd, onError and the watchdog', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', START));
    const { watchdogMs } = lineTimings(t('en', 'ask_who'), { reducedMotion: false, speaks: true });

    finishLine(ports);
    ports.speech.endLast();
    ports.speech.errorLast();
    ports.animator.finishTyping();
    ports.clock.advance(LINE_PAUSE_MS);
    await flush();
    ports.clock.advance(watchdogMs + LINE_PAUSE_MS);
    await flush();

    expect(eventsOf(ports).filter((e) => e.event.tag === 'speech_done')).toHaveLength(1);
  });

  it('finishes a line at the watchdog when the engine never fires onEnd, and ignores a late onEnd', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', START));
    const { watchdogMs } = lineTimings(t('en', 'ask_who'), { reducedMotion: false, speaks: true });

    ports.animator.finishTyping();
    ports.clock.advance(watchdogMs - 1);
    await flush();
    expect(eventsOf(ports)).toHaveLength(0);

    ports.clock.advance(1 + LINE_PAUSE_MS);
    await flush();
    expect(eventsOf(ports).filter((e) => e.event.tag === 'speech_done')).toHaveLength(1);

    ports.speech.endLast(); // late
    ports.clock.advance(LINE_PAUSE_MS * 4);
    await flush();
    expect(eventsOf(ports).filter((e) => e.event.tag === 'speech_done')).toHaveLength(1);
  });

  it('treats a speech error as the end of the line', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', START));
    ports.animator.finishTyping();
    ports.speech.errorLast();
    ports.clock.advance(LINE_PAUSE_MS);
    await flush();
    expect(eventsOf(ports).filter((e) => e.event.tag === 'speech_done')).toHaveLength(1);
  });

  it('sends speech_done with the token and the seq of the last response', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', START));
    finishLine(ports);
    ports.clock.advance(LINE_PAUSE_MS);
    await flush();
    expect(eventsOf(ports)[0]).toEqual({
      kind: 'event',
      token: TOKEN,
      seq: 1,
      event: { tag: 'speech_done' },
    });
  });

  it('plays the read-back sentence as a line, then waits for the caller', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, readbackResp(START));
    expect(ports.speech.spoken).toHaveLength(1);
    expect(liveOf(controller.model()).readback).not.toBeNull();
    finishLine(ports);
    ports.clock.advance(LINE_PAUSE_MS);
    await flush();
    // The read-back ends the response, so the core waits for speech_done.
    expect(eventsOf(ports).filter((e) => e.event.tag === 'speech_done')).toHaveLength(1);
  });
});

describe('a line with no voice (US-09.5)', () => {
  const ENGLISH_ONLY = [{ name: 'Fake English', lang: 'en-US', localService: true, isDefault: true }] as const;

  it('calls setNoVoice once, speaks nothing and paces by estimateMs', async () => {
    const { ports, controller } = setup({ voices: ENGLISH_ONLY });
    await startCall(ports, controller, speakResp('ask_who', { ...START, lang: 'ru' }));

    expect(ports.speech.spoken).toHaveLength(0);
    expect(ports.dom.noVoice).toEqual(['ru']);

    const { estimateMs } = lineTimings(t('ru', 'ask_who'), { reducedMotion: false, speaks: false });
    ports.animator.finishTyping();
    ports.clock.advance(estimateMs - 1);
    await flush();
    expect(eventsOf(ports)).toHaveLength(0); // still pacing

    ports.clock.advance(LINE_PAUSE_MS + 2);
    await flush();
    expect(eventsOf(ports).filter((e) => e.event.tag === 'speech_done')).toHaveLength(1);
  });

  it('does not repeat setNoVoice for a second line in the same call', async () => {
    const { ports, controller } = setup({ voices: ENGLISH_ONLY });
    ports.api.script('event', responseOutcome(speakResp('ask_reason', { seq: 2, lang: 'ru' })));
    await startCall(ports, controller, speakResp('ask_who', { ...START, lang: 'ru' }));

    const { estimateMs } = lineTimings(t('ru', 'ask_who'), { reducedMotion: false, speaks: false });
    ports.animator.finishTyping();
    ports.clock.advance(estimateMs + LINE_PAUSE_MS + 2);
    await flush();
    expect(ports.animator.starts).toHaveLength(2); // the second line is on screen

    expect(ports.speech.spoken).toHaveLength(0);
    expect(ports.dom.noVoice).toEqual(['ru']);
  });

  it('lets the engine pick when the voice list is empty, and still speaks', async () => {
    const { ports, controller } = setup({ voices: [] });
    await startCall(ports, controller, speakResp('ask_who', START));
    expect(ports.speech.spoken).toHaveLength(1);
    expect(ports.speech.spoken[0]?.plan.voice).toBeNull();
    expect(ports.dom.noVoice).toEqual([]);
  });
});

describe('the Tajik greeting clip (US-10.3)', () => {
  const tajikGreeting = speakResp('greeting', { ...START, lang: 'tg', then: [{ tag: 'listen' }] });

  it('fetches and plays the clip, speaks nothing, and finishes the line when the clip ends', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, tajikGreeting);

    expect(ports.clip.fetchCount).toBe(1);
    expect(ports.clip.playCount).toBe(1);
    expect(ports.speech.spoken).toHaveLength(0);

    ports.clip.started();
    ports.clip.ended();
    ports.clock.advance(LINE_PAUSE_MS);
    await flush();

    expect(liveOf(controller.model()).lineActive).toBe(false);
    expect(ports.sound.count('beep')).toBe(1); // the listen after the greeting
  });

  it('counts a clip error after the sound started as the end of the greeting', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, tajikGreeting);
    ports.clip.started();
    ports.clip.errorWhilePlaying();
    ports.clock.advance(LINE_PAUSE_MS);
    await flush();
    expect(ports.speech.spoken).toHaveLength(0);
    expect(liveOf(controller.model()).lineActive).toBe(false);
  });

  it('falls back to the typed Tajik text and the Russian voice when there is no clip', async () => {
    const { ports, controller } = setup();
    ports.clip.fetchResult = { status: 'missing' };
    await startCall(ports, controller, tajikGreeting);

    expect(ports.clip.playCount).toBe(0);
    expect(ports.speech.spoken).toHaveLength(1);
    expect(ports.speech.spoken[0]?.plan.bcp47).toBe('ru-RU');
    expect(ports.speech.spoken[0]?.plan.text).toBe(t('tg', 'greeting'));
    expect(ports.animator.starts[0]?.text).toBe(t('tg', 'greeting'));
  });

  it('falls back to text when the browser cannot play the clip type', async () => {
    const { ports, controller } = setup();
    ports.clip.fetchResult = { status: 'ok', canPlay: false };
    await startCall(ports, controller, tajikGreeting);
    expect(ports.clip.playCount).toBe(0);
    expect(ports.speech.spoken).toHaveLength(1);
  });

  it('falls back to text when the clip does not start within 3 s', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, tajikGreeting);
    expect(ports.clip.playCount).toBe(1);
    expect(ports.speech.spoken).toHaveLength(0);

    ports.clock.advance(3001);
    await flush();

    expect(ports.clip.stopCount).toBeGreaterThanOrEqual(1);
    expect(ports.speech.spoken).toHaveLength(1);
    expect(ports.speech.spoken[0]?.plan.text).toBe(t('tg', 'greeting'));
  });

  it('does not use the clip for a Tajik line that is not the greeting', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', { ...START, lang: 'tg' }));
    expect(ports.clip.fetchCount).toBe(0);
    expect(ports.speech.spoken).toHaveLength(1);
  });
});

describe('recording and api_turn (US-12, US-13)', () => {
  async function readyToTalk(options: FakePortsOptions = {}) {
    const s = setup(options);
    await startCall(s.ports, s.controller, listenResp(START));
    s.ports.clock.advance(560);
    expect(liveOf(s.controller.model()).talk).toBe('ready');
    return s;
  }

  it('keeps the microphone muted outside a hold and hot only while held', async () => {
    const { ports, controller } = await readyToTalk();
    expect(ports.capture.isMuted()).toBe(true);

    controller.dispatch({ tag: 'press' });
    expect(ports.capture.isHot()).toBe(true);
    expect(ports.capture.isRecording()).toBe(true);

    controller.dispatch({ tag: 'release', heldMs: 1000 });
    await flush();
    expect(ports.capture.isHot()).toBe(false);
    expect(ports.capture.isMuted()).toBe(true);
  });

  it('sends the recorded blob with the token, the seq and the hold plus the release tail', async () => {
    const { ports, controller } = await readyToTalk();
    controller.dispatch({ tag: 'press' });
    controller.dispatch({ tag: 'release', heldMs: 1000 });
    await flush();

    const turns = turnsOf(ports);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.token).toBe(TOKEN);
    expect(turns[0]?.seq).toBe(1);
    expect(turns[0]?.audioMs).toBe(1000 + RELEASE_TAIL_MS);
    expect(turns[0]?.blob.size).toBe(3);
  });

  it('takes a fresh blob for each turn and never resends an old one', async () => {
    const { ports, controller } = await readyToTalk();
    ports.api.script('turn', responseOutcome(listenResp({ seq: 2 })));

    controller.dispatch({ tag: 'press' });
    controller.dispatch({ tag: 'release', heldMs: 1000 });
    await flush();
    ports.clock.advance(560); // the beep of the next listen
    expect(liveOf(controller.model()).talk).toBe('ready');

    ports.capture.endResult = {
      ok: true,
      blob: new Blob([new Uint8Array([9, 9, 9, 9, 9])], { type: 'audio/webm' }),
    };
    controller.dispatch({ tag: 'press' });
    controller.dispatch({ tag: 'release', heldMs: 2000 });
    await flush();

    const turns = turnsOf(ports);
    expect(turns).toHaveLength(2);
    expect(turns[0]?.blob.size).toBe(3);
    expect(turns[1]?.blob.size).toBe(5);
    expect(turns[1]?.blob).not.toBe(turns[0]?.blob);
    expect(turns[1]?.seq).toBe(2);
  });

  it('sends nothing for a hold shorter than MIN_HOLD_MS and discards the recording', async () => {
    const { ports, controller } = await readyToTalk();
    controller.dispatch({ tag: 'press' });
    controller.dispatch({ tag: 'release', heldMs: 100 });
    await flush();
    expect(turnsOf(ports)).toHaveLength(0);
    expect(ports.capture.discardCount).toBe(1);
    expect(ports.capture.isMuted()).toBe(true);
    expect(liveOf(controller.model()).talk).toBe('ready');
  });

  it('gives the hint and re-enables talk when the recorder cannot start', async () => {
    const { ports, controller } = await readyToTalk();
    ports.capture.beginResult = false;
    controller.dispatch({ tag: 'press' });
    await flush();
    const live = liveOf(controller.model());
    expect(live.talk).toBe('ready');
    expect(live.hint).toBe('send_failed');
    expect(turnsOf(ports)).toHaveLength(0);
  });

  it('gives the hint and sends nothing when the recording comes back empty', async () => {
    const { ports, controller } = await readyToTalk();
    ports.capture.endResult = { ok: false };
    controller.dispatch({ tag: 'press' });
    controller.dispatch({ tag: 'release', heldMs: 1000 });
    await flush();
    const live = liveOf(controller.model());
    expect(live.talk).toBe('ready');
    expect(live.hint).toBe('send_failed');
    expect(turnsOf(ports)).toHaveLength(0);
  });

  it('starts no recording while a line is active', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', { ...START, then: [{ tag: 'listen' }] }));
    controller.dispatch({ tag: 'press' });
    expect(ports.capture.beginCount).toBe(0);
    expect(ports.capture.isHot()).toBe(false);
  });
});

describe('release_mic and cancel_line', () => {
  it('stops every track exactly once, cancels speech and stops the hiss when the server ends the call', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, endedResp('done', START));
    expect(controller.model().stage.tag).toBe('live'); // the closing line is still playing
    finishLine(ports);
    ports.clock.advance(LINE_PAUSE_MS);
    await flush();

    expect(controller.model().stage.tag).toBe('ended');
    expect(ports.capture.releaseCount).toBe(1);
    expect(ports.capture.tracks.every((tr) => tr.stopCalls === 1)).toBe(true);
    expect(ports.speech.cancelCount).toBeGreaterThanOrEqual(1);
    expect(ports.sound.count('stopHiss')).toBeGreaterThanOrEqual(1);
  });

  it('ignores late typing, speech and timer callbacks after the caller hangs up', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, speakResp('ask_who', START));

    controller.dispatch({ tag: 'hangup_tapped' });
    await flush();
    expect(ports.animator.stopCount).toBeGreaterThanOrEqual(1);
    expect(ports.clip.stopCount).toBeGreaterThanOrEqual(1);
    expect(ports.capture.releaseCount).toBe(1);

    ports.animator.finishTyping();
    ports.speech.endLast();
    ports.clock.advance(60_000);
    await flush();

    const events = eventsOf(ports);
    expect(events.map((e) => e.event.tag)).toEqual(['hangup']);
    expect(controller.model().stage).toMatchObject({ tag: 'ended', end: { kind: 'hung_up' } });
  });

  it('sends the pagehide beacon with the token and seq, and releases the mic', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, listenResp(START));
    controller.dispatch({ tag: 'pagehide' });
    expect(ports.api.calls.filter((c) => c.kind === 'beacon')).toEqual([
      { kind: 'beacon', token: TOKEN, seq: 1 },
    ]);
    expect(ports.capture.releaseCount).toBe(1);
  });
});

describe('dispatch is re-entrancy safe', () => {
  it('runs a command batch in order even when the ports answer synchronously', async () => {
    const ports = createFakePorts({ beepMs: 0 });
    ports.speech.autoEnd = true;

    // A clock that runs short timers (the line pause, the beep) at once, inside setTimeout, and
    // leaves the long ones (watchdog, idle) to the fake clock, so they never fire here.
    const slow = createFakeClock();
    const syncClock: ClockPort = {
      now: () => slow.now(),
      setTimeout(fn, ms) {
        if (ms <= 1000) {
          fn();
          return 0;
        }
        return slow.setTimeout(fn, ms);
      },
      clearTimeout: (id) => slow.clearTimeout(id),
    };
    // An animator that finishes typing inside `start`.
    const syncAnimator = {
      start(id: number, text: string, onTyped: () => void): void {
        ports.animator.start(id, text, () => undefined);
        onTyped();
      },
      stop: () => ports.animator.stop(),
    };
    const p: Ports = { ...ports, clock: syncClock, animator: syncAnimator };
    const controller = createController(p, BOOT);

    ports.api.script('start', responseOutcome(speakResp('ask_who', { ...START, then: [{ tag: 'listen' }] })));
    controller.dispatch({ tag: 'call_tapped' });
    await flush();

    // Nested dispatches (line_finished, beep_done) wait for the running batch, so the hiss that
    // show_line starts is never stopped before it was started.
    const log = ports.sound.log;
    expect(log.indexOf('startHiss')).toBeGreaterThanOrEqual(0);
    expect(log.indexOf('stopHiss')).toBeGreaterThan(log.indexOf('startHiss'));
    expect(ports.speech.spoken).toHaveLength(1);
    expect(ports.sound.count('beep')).toBe(1);
    expect(liveOf(controller.model()).lineActive).toBe(false);
    expect(liveOf(controller.model()).talk).toBe('ready');
  });
});

describe('timers from timersFor (US-16.8, US-18.1)', () => {
  /** A possessed line, finished, then the speech_done answered by a quiet response. */
  async function hauntWaiting() {
    const s = setup();
    await startCall(s.ports, s.controller, speakResp('ask_who', { ...START, style: 'possessed' }));
    finishLine(s.ports);
    s.ports.clock.advance(LINE_PAUSE_MS);
    await flush();
    expect(liveOf(s.controller.model()).hauntWait).toBe(true);
    return s;
  }

  const ticksOf = (p: FakePorts): EventArgs[] => eventsOf(p).filter((e) => e.kind === 'tick');

  it('arms a haunt tick every HAUNT_TICK_MS while waiting under Haunt, and carries the right seq', async () => {
    const { ports } = await hauntWaiting();

    ports.clock.advance(HAUNT_TICK_MS - 1);
    await flush();
    expect(ticksOf(ports)).toHaveLength(0);

    ports.clock.advance(1);
    await flush();
    expect(ticksOf(ports)).toHaveLength(1);
    expect(ticksOf(ports)[0]).toMatchObject({ token: TOKEN, seq: 2, event: { tag: 'haunt_tick' } });

    ports.clock.advance(HAUNT_TICK_MS);
    await flush();
    expect(ticksOf(ports)).toHaveLength(2);
  });

  it('plans no idle hang-up while Haunt is waiting', async () => {
    const { ports } = await hauntWaiting();
    ports.clock.advance(IDLE_HANGUP_MS + 1);
    await flush();
    expect(eventsOf(ports).filter((e) => e.event.tag === 'hangup')).toHaveLength(0);
  });

  it('clears the tick timer when the caller hangs up', async () => {
    const { ports, controller } = await hauntWaiting();
    controller.dispatch({ tag: 'hangup_tapped' });
    await flush();
    ports.clock.advance(HAUNT_TICK_MS * 6);
    await flush();
    expect(ticksOf(ports)).toHaveLength(0);
    expect(eventsOf(ports).filter((e) => e.event.tag === 'hangup')).toHaveLength(1);
  });

  it('hangs up after IDLE_HANGUP_MS of waiting with no interaction', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, listenResp(START));
    ports.clock.advance(IDLE_HANGUP_MS - 1);
    await flush();
    expect(eventsOf(ports)).toHaveLength(0);

    ports.clock.advance(1);
    await flush();
    expect(eventsOf(ports).map((e) => e.event.tag)).toEqual(['hangup']);
    expect(controller.model().stage).toMatchObject({ tag: 'ended', end: { kind: 'hung_up' } });
  });

  it('restarts the idle timer on an interaction', async () => {
    const { ports, controller } = setup();
    await startCall(ports, controller, listenResp(START));
    ports.clock.advance(60_000);
    controller.dispatch({ tag: 'interaction' });

    ports.clock.advance(IDLE_HANGUP_MS - 1);
    await flush();
    expect(eventsOf(ports)).toHaveLength(0);

    ports.clock.advance(1);
    await flush();
    expect(eventsOf(ports).map((e) => e.event.tag)).toEqual(['hangup']);
  });

  it('arms no tick and no idle timer on the intro screen', () => {
    const { ports } = setup();
    expect(ports.clock.pending()).toBe(0);
  });
});

describe('the DOM is applied only when the view-model changed', () => {
  it('applies on a visible change and not on an input that changes only hidden state', async () => {
    const { ports, controller } = setup();
    const before = ports.dom.applied.length;
    controller.dispatch({ tag: 'lang_picked', lang: 'ru' });
    expect(ports.dom.applied.length).toBe(before + 1);
    expect(ports.dom.last()?.lang).toBe('ru');

    await startCall(ports, controller, listenResp(START));
    ports.clock.advance(560);
    const steady = ports.dom.applied.length;

    controller.dispatch({ tag: 'interaction' }); // bumps `activity`, which the screen does not show
    controller.dispatch({ tag: 'interaction' });
    expect(ports.dom.applied.length).toBe(steady);
  });

  it('applies nothing for an input the stage ignores', () => {
    const { ports, controller } = setup();
    controller.dispatch({ tag: 'press' });
    controller.dispatch({ tag: 'tick' });
    const n = ports.dom.applied.length;
    controller.dispatch({ tag: 'press' });
    expect(ports.dom.applied.length).toBe(n);
  });
});
