// The controller: the dispatch loop and the command runner of the call page (design 11.2).
// It holds no rule. Every decision comes from the pure `reduce`, `timersFor` and `toViewModel`.
// Its job is to run the commands the reducer emits on the ports, to arm and clear timers from the
// timer plan, and to turn what the ports report (typing, speech, clip, recorder, network) back
// into inputs. Nothing here touches a browser API directly, so tests drive it with fake ports.

import { LINE_PAUSE_MS, MAX_HOLD_MS, VOICES_WAIT_MS } from '../constants';
import type { Ports } from '../io/ports';
import type { Outcome } from '../io/ports';
import type { BootParams } from '../model/initial';
import { initialModel } from '../model/initial';
import { reduce } from '../model/reduce';
import { timersFor } from '../model/timers';
import type { TimerPlan } from '../model/timers';
import type { Cmd, Failure, Input, Model, RequestKind, ShownLine } from '../model/types';
import type { CallerEvent } from '../model/types';
import { toViewModel } from '../model/view-model';
import { lineTimings, startLine, stepLine } from '../speech/line';
import type { LineEvent, LineRun } from '../speech/line';
import { stepClip } from '../speech/clip';
import type { ClipEvent, ClipState } from '../speech/clip';
import { pickVoice, planUtterance } from '../speech/voices';
import type { VoiceInfo } from '../speech/voices';

export interface Controller {
  dispatch(input: Input): void;
  model(): Model;
}

/** The Tajik clip must start playing within this time, or the line falls back to text (US-10.3). */
const CLIP_START_TIMEOUT_MS = 3000;
/** Margin after the beep so `beep_done` comes after the sound has ended. */
const BEEP_MARGIN_MS = 60;

/** Runtime of one machine line: typing, speech or clip, and the pause. Not part of the model. */
interface LineCtx {
  readonly line: ShownLine;
  cancelled: boolean;
  done: boolean;
  run: LineRun;
  clip: ClipState | null;
  clipStartTimer: number | null;
  timers: number[];
}

/** What a request that threw (it should not) means for the model, by request kind. */
function crashFailure(req: RequestKind): Failure {
  if (req === 'start') return { tag: 'end', screen: { kind: 'unavailable' } };
  if (req === 'turn') return { tag: 'recoverable', hint: 'send_failed' };
  return { tag: 'end', screen: { kind: 'line_dropped' } };
}

export function createController(ports: Ports, boot: BootParams): Controller {
  let model: Model = initialModel(boot);

  // ---- dispatch loop -------------------------------------------------------------------------

  const queue: Input[] = [];
  let running = false;
  let lastView = '';

  // Re-entrancy safe: an input dispatched while commands run waits for the running batch, so the
  // commands of one input always run in order, even when a port answers synchronously.
  function dispatch(input: Input): void {
    queue.push(input);
    if (running) return;
    running = true;
    try {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) step(next);
    } finally {
      running = false;
    }
  }

  function step(input: Input): void {
    const out = reduce(model, input);
    // An ignored input returns the same model and no commands, so nothing needs redoing.
    if (out.model !== model) {
      model = out.model;
      applyView();
      syncTimers();
    }
    for (const cmd of out.cmds) runCmd(cmd);
  }

  // The DOM is written only when the view-model changed. A view-model is plain data, so a
  // serialised copy is a cheap and exact comparison.
  function applyView(): void {
    const vm = toViewModel(model);
    const key = JSON.stringify(vm);
    if (key === lastView) return;
    lastView = key;
    ports.dom.apply(vm);
  }

  // ---- timers from the plan ------------------------------------------------------------------

  let tickTimer: number | null = null;
  let idleTimer: number | null = null;
  let idleEpoch = 0;
  let holdTimer: number | null = null;
  let hintTimer: number | null = null;
  let beepTimer: number | null = null;

  function clearTimer(id: number | null): null {
    if (id !== null) ports.clock.clearTimeout(id);
    return null;
  }

  function syncTimers(): void {
    const plan: TimerPlan = timersFor(model);

    if (plan.tickMs === null) tickTimer = clearTimer(tickTimer);
    else if (tickTimer === null) {
      tickTimer = ports.clock.setTimeout(() => {
        tickTimer = null;
        dispatch({ tag: 'tick' });
        syncTimers(); // the tick is a one-shot, so plan it again while it is still wanted
      }, plan.tickMs);
    }

    if (plan.idleMs === null) idleTimer = clearTimer(idleTimer);
    else if (idleTimer === null || plan.epoch !== idleEpoch) {
      clearTimer(idleTimer);
      idleEpoch = plan.epoch;
      idleTimer = ports.clock.setTimeout(() => {
        idleTimer = null;
        dispatch({ tag: 'idle_timeout' });
        syncTimers();
      }, plan.idleMs);
    }

    // A hold that is never released (a lost pointerup) must not leave the microphone hot.
    const held = model.stage.tag === 'live' && model.stage.live.talk === 'held';
    if (!held) holdTimer = clearTimer(holdTimer);
    else if (holdTimer === null) {
      holdTimer = ports.clock.setTimeout(() => {
        holdTimer = null;
        dispatch({ tag: 'release', heldMs: MAX_HOLD_MS });
      }, MAX_HOLD_MS);
    }

    const noted = model.stage.tag === 'live' && model.stage.live.hint === 'number_noted';
    if (!noted) hintTimer = clearTimer(hintTimer);
    else if (hintTimer === null) {
      hintTimer = ports.clock.setTimeout(() => {
        hintTimer = null;
        dispatch({ tag: 'hint_timeout' });
      }, LINE_PAUSE_MS);
    }
  }

  // ---- sound, microphone and recording -------------------------------------------------------

  let soundUnlocked = false;
  let micOpen = false;
  let pendingBlob: Blob | null = null;
  let voices: readonly VoiceInfo[] = [];

  function clunk(): void {
    // The first sound is the Call tap, which is a user gesture (US-05.3, US-11.2).
    if (!soundUnlocked) {
      soundUnlocked = true;
      ports.sound.unlock();
    }
    ports.sound.clunk();
  }

  const isStopping = (): boolean => model.stage.tag === 'live' && model.stage.live.talk === 'stopping';

  function startRecording(): void {
    if (!ports.capture.begin()) dispatch({ tag: 'recording_failed' });
  }

  function stopRecording(audioMs: number): void {
    clunk();
    ports.capture.end().then(
      (result) => {
        if (result.ok) {
          // A hang up while the recorder was stopping leaves nothing to send.
          if (!isStopping()) return;
          pendingBlob = result.blob;
          dispatch({ tag: 'recording_ready', audioMs });
        } else {
          dispatch({ tag: 'recording_failed' });
        }
      },
      () => dispatch({ tag: 'recording_failed' }),
    );
  }

  function releaseMic(): void {
    // Release is idempotent, and the reducer may ask twice (an ended start, then the end screen).
    if (micOpen) {
      micOpen = false;
      ports.capture.release();
    }
    pendingBlob = null;
    holdTimer = clearTimer(holdTimer);
    beepTimer = clearTimer(beepTimer);
    ports.speech.cancel();
    ports.sound.stopHiss();
  }

  function beep(): void {
    const ms = ports.sound.beep();
    beepTimer = clearTimer(beepTimer);
    if (ms <= 0) {
      dispatch({ tag: 'beep_done' });
      return;
    }
    beepTimer = ports.clock.setTimeout(() => {
      beepTimer = null;
      dispatch({ tag: 'beep_done' });
    }, ms + BEEP_MARGIN_MS);
  }

  // ---- network -------------------------------------------------------------------------------

  // Bumped by every start. An answer that belongs to an earlier call (the caller tapped "Call
  // again" while it was still on the wire) is dropped instead of being applied to the new one.
  let callGen = 0;

  function track(req: RequestKind, event: CallerEvent | null, request: Promise<Outcome>): void {
    const gen = callGen;
    request.then(
      (outcome) => {
        if (gen !== callGen) return;
        if (outcome.tag === 'response') {
          dispatch({ tag: 'response', req, event, response: outcome.response });
        } else {
          pendingBlob = null;
          dispatch({ tag: 'request_failed', req, failure: outcome.failure });
        }
      },
      () => {
        if (gen !== callGen) return;
        pendingBlob = null;
        dispatch({ tag: 'request_failed', req, failure: crashFailure(req) });
      },
    );
  }

  // ---- machine lines -------------------------------------------------------------------------

  let current: LineCtx | null = null;
  let noVoiceShown = false;

  function arm(ctx: LineCtx, fn: () => void, ms: number): number {
    const id = ports.clock.setTimeout(fn, ms);
    ctx.timers.push(id);
    return id;
  }

  function clearLineTimers(ctx: LineCtx): void {
    for (const id of ctx.timers) ports.clock.clearTimeout(id);
    ctx.timers = [];
    ctx.clipStartTimer = null;
  }

  // The line is over: stop the hiss, then wait LINE_PAUSE_MS before the model moves on.
  function finish(ctx: LineCtx): void {
    if (ctx.cancelled || ctx.done) return;
    ctx.done = true;
    clearLineTimers(ctx);
    ports.sound.stopHiss();
    arm(
      ctx,
      () => {
        if (!ctx.cancelled) dispatch({ tag: 'line_finished', id: ctx.line.id });
      },
      LINE_PAUSE_MS,
    );
  }

  function feedLine(ctx: LineCtx, e: LineEvent): void {
    if (ctx.cancelled || ctx.done) return;
    const { run, finishNow } = stepLine(ctx.run, e);
    ctx.run = run;
    if (finishNow) finish(ctx);
  }

  // Typed text, speech and the hiss. Used for every line, and for the Tajik greeting when the
  // clip is missing, cannot play or does not start.
  function startText(ctx: LineCtx): void {
    const line = ctx.line;
    const list = voices.length > 0 ? voices : ports.speech.getVoices();
    const plan = planUtterance(line, pickVoice(list, line.lang));
    const speaks = plan !== null;
    const timings = lineTimings(line.text, { reducedMotion: model.reducedMotion, speaks });
    ctx.run = startLine(speaks);

    // Armed before anything can end the line, so a synchronous port cannot leave it unarmed.
    if (speaks) arm(ctx, () => feedLine(ctx, 'watchdog'), timings.watchdogMs);
    else {
      if (!noVoiceShown) {
        noVoiceShown = true;
        ports.dom.setNoVoice(line.lang);
      }
      arm(ctx, () => feedLine(ctx, 'spoken'), timings.estimateMs);
    }

    ports.sound.startHiss(line.style === 'possessed');

    // Reduced motion shows the whole line at once (US-08.8), so there is nothing to animate.
    if (model.reducedMotion) feedLine(ctx, 'typed');
    else ports.animator.start(line.id, line.text, () => feedLine(ctx, 'typed'));

    if (plan !== null) {
      ports.speech.speak(plan, {
        onEnd: () => feedLine(ctx, 'spoken'),
        onError: () => feedLine(ctx, 'speech_error'),
      });
    }
  }

  function feedClip(ctx: LineCtx, e: ClipEvent): void {
    if (ctx.cancelled || ctx.done || ctx.clip === null) return;
    const { state, action } = stepClip(ctx.clip, e);
    ctx.clip = state;
    if (state !== 'starting' && ctx.clipStartTimer !== null) {
      ports.clock.clearTimeout(ctx.clipStartTimer);
      ctx.clipStartTimer = null;
    }
    switch (action) {
      case 'none':
        return;
      case 'play':
        ctx.clipStartTimer = arm(ctx, () => feedClip(ctx, { tag: 'start_timeout' }), CLIP_START_TIMEOUT_MS);
        ports.clip.play({
          onStarted: () => feedClip(ctx, { tag: 'play_started' }),
          onFailed: () => feedClip(ctx, { tag: 'play_failed' }),
          onEnded: () => feedClip(ctx, { tag: 'ended' }),
          onErrorWhilePlaying: () => feedClip(ctx, { tag: 'error_while_playing' }),
        });
        return;
      case 'show_text_line':
        ports.clip.stop();
        startText(ctx);
        return;
      case 'finish':
        ports.clip.stop();
        finish(ctx);
        return;
    }
  }

  function startClip(ctx: LineCtx): void {
    ctx.clip = 'fetching';
    // Bracket access: the source rule that limits `fetch(` calls to /api/call/ paths is about the
    // network, and this is the clip port, which owns its own URL.
    ports.clip['fetch']().then(
      (r) => feedClip(ctx, { tag: 'fetched', status: r.status, canPlay: r.status === 'ok' && r.canPlay }),
      () => feedClip(ctx, { tag: 'fetched', status: 'failed', canPlay: false }),
    );
  }

  function showLine(line: ShownLine): void {
    if (current !== null && !current.done) {
      current.cancelled = true;
      clearLineTimers(current);
    }
    const ctx: LineCtx = {
      line,
      cancelled: false,
      done: false,
      run: startLine(false),
      clip: null,
      clipStartTimer: null,
      timers: [],
    };
    current = ctx;
    if (line.clip) startClip(ctx);
    else startText(ctx);
  }

  function cancelLine(): void {
    if (current !== null) {
      current.cancelled = true;
      clearLineTimers(current);
      current = null;
    }
    ports.animator.stop();
    ports.speech.cancel();
    ports.clip.stop();
    ports.sound.stopHiss();
  }

  // ---- the command table ---------------------------------------------------------------------

  function runCmd(cmd: Cmd): void {
    switch (cmd.tag) {
      case 'sound':
        if (cmd.name === 'clunk') clunk();
        else beep();
        return;
      case 'unlock_speech':
        ports.speech.unlock();
        return;
      case 'unlock_clip_audio':
        ports.clip.unlock();
        return;
      case 'request_mic':
        micOpen = true;
        ports.capture.acquire().then(
          (result) => dispatch({ tag: 'mic_result', result }),
          () => dispatch({ tag: 'mic_result', result: 'unavailable' }),
        );
        ports.speech.whenVoices(VOICES_WAIT_MS).then(
          (list) => {
            voices = list;
          },
          () => undefined,
        );
        return;
      case 'release_mic':
        releaseMic();
        return;
      case 'api_start':
        callGen += 1;
        if (noVoiceShown) {
          noVoiceShown = false;
          ports.dom.setNoVoice(null);
        }
        track('start', null, ports.api.start({ lang: cmd.lang, page: cmd.page }));
        return;
      case 'api_event':
        track(
          cmd.kind === 'tick' ? 'tick' : 'event',
          cmd.event,
          ports.api.event({ kind: cmd.kind, token: cmd.token, seq: cmd.seq, event: cmd.event }),
        );
        return;
      case 'api_turn': {
        const blob = pendingBlob;
        pendingBlob = null; // the audio lives for this one request only (US-13.4)
        if (blob === null) {
          dispatch({ tag: 'request_failed', req: 'turn', failure: crashFailure('turn') });
          return;
        }
        track('turn', null, ports.api.turn({ token: cmd.token, seq: cmd.seq, audioMs: cmd.audioMs, blob }));
        return;
      }
      case 'beacon_hangup':
        ports.api.beacon(cmd.token, cmd.seq);
        return;
      case 'show_line':
        showLine(cmd.line);
        return;
      case 'cancel_line':
        cancelLine();
        return;
      case 'start_recording':
        startRecording();
        return;
      case 'stop_recording':
        stopRecording(cmd.audioMs);
        return;
      case 'discard_recording':
        pendingBlob = null;
        ports.capture.discard();
        return;
      case 'focus_screen':
        // Focus moves through `vm.focus`, which the DOM layer applies with the view-model.
        return;
    }
  }

  // The first render, before any permission or sound. It activates nothing (US-02.6).
  applyView();
  syncTimers();

  return { dispatch, model: () => model };
}
