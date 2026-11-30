// Executing a server response, one action at a time (design 5.4).
// Pure: no DOM, no timers, no clock. The shell executes the returned commands.
//
// `applyResponse` stores a response in the live state and starts the pump. `pump` takes actions
// off the queue until a line is on screen (it waits for `line_finished`) or the queue is empty.
// `drain` then runs the steps that follow the last action, in the order of design 5.4.

import { renderReadbackSentence } from '../../core';
import type { SpeakSpec } from '../../core';
import { PAGES } from '../../shared/pages';
import { t, tryRenderSay } from '../../shared/i18n/index';
import type { DecodedResponse, WireAction } from '../protocol/wire';
import { finishCall } from './end';
import type { CallerEvent, Cmd, Live, Model, RequestKind, ShownLine } from './types';

interface Out {
  readonly model: Model;
  readonly cmds: readonly Cmd[];
}

const withLive = (model: Model, live: Live): Model => ({ ...model, stage: { tag: 'live', live } });

/**
 * True when the read-back on screen was put there by the response being executed, not left over
 * from an earlier one. `Live` has no field for this, so it is read from the current line: a
 * read-back line is the i18n sentence with `spoken` filled in, and no other line has that text.
 */
function readbackIsCurrent(live: Live): boolean {
  const rb = live.readback;
  const line = live.line;
  if (rb === null || line === null) return false;
  const sentence = renderReadbackSentence(t(line.lang, 'readback'), { spoken: rb.spoken, display: rb.display, chunks: [] });
  return line.text === sentence;
}

/** The steps that run once the queue is empty and no line is active (design 5.4, steps 1 to 6). */
export function drain(model: Model, live: Live): Out {
  // 1. The server ended the call: finish after the last line.
  if (live.respEnded !== null) return finishCall(model, live, live.respEnded);

  let l = live;
  const cmds: Cmd[] = [];

  // 2. The core waits for `speech_done` after a speak or a read-back.
  if (l.speechDoneDue) {
    const event: CallerEvent = { tag: 'speech_done' };
    l = { ...l, speechDoneDue: false, inFlight: { kind: 'event', event } };
    cmds.push({ tag: 'api_event', kind: 'event', token: l.wire.token, seq: l.wire.seq, event });
  }

  // 3 and 4. The answer to typed digits had no read-back. `applyResponse` closed the keypad, so an
  // open keypad here means this response held `show_keypad`: the number was rejected (step 4).
  // Otherwise the core stored the number for later (step 3).
  if (l.digitsResponse && !readbackIsCurrent(l)) {
    l = l.keypad.open
      ? { ...l, keypad: { open: true, value: l.keypad.value, invalid: true } }
      : { ...l, keypad: { open: false, value: '', invalid: false }, hint: 'number_noted' };
  }

  // 5. A recording that finished behind a tick goes out now, with the new seq. Not while the
  // speech_done above is in flight: one request at a time.
  if (l.turnQueued !== null && l.inFlight === null) {
    cmds.push({ tag: 'api_turn', token: l.wire.token, seq: l.wire.seq, audioMs: l.turnQueued });
    l = { ...l, inFlight: { kind: 'turn', event: null }, turnQueued: null, talk: 'off' };
  }

  // 6. A read-back leaves the screen with the first response that has none.
  if (!readbackIsCurrent(l)) l = { ...l, readback: null };

  return { model: withLive(model, { ...l, digitsResponse: false }), cmds };
}

/**
 * Takes actions off the queue in order. A `speak` or `readback` starts a line and stops the pump
 * until `line_finished`. Unknown actions and lines the page cannot render are skipped.
 */
export function pump(model: Model, live: Live): Out {
  let nextLineId = model.nextLineId;
  let chromeLang = model.chromeLang;
  let l = live;
  const cmds: Cmd[] = [];

  const current = (): Model => withLive({ ...model, nextLineId, chromeLang }, l);
  const startLine = (line: ShownLine): void => {
    nextLineId += 1;
    chromeLang = line.lang;
    cmds.push({ tag: 'show_line', line });
  };

  while (!l.lineActive) {
    const action: WireAction | undefined = l.queue[0];
    if (action === undefined) {
      const drained = drain(current(), l);
      return { model: drained.model, cmds: [...cmds, ...drained.cmds] };
    }
    l = { ...l, queue: l.queue.slice(1) };

    switch (action.tag) {
      case 'speak': {
        if (action.say.kind === 'unknown') break;
        const say: SpeakSpec = action.say;
        const text = tryRenderSay(say, say.lang, model.page);
        if (text === null) break;
        const closing = say.kind === 'template' && say.key === 'closing';
        const retry = say.kind === 'template' && say.key === 'readback_retry';
        const clip = say.kind === 'template' && say.key === 'greeting' && say.lang === 'tg' && PAGES[model.page].greetingClip;
        const line: ShownLine = { id: nextLineId, text, lang: say.lang, style: action.style, clip };
        l = {
          ...l,
          line,
          lineActive: true,
          hauntWait: action.style === 'possessed',
          hint: null,
          confirmedDisplay: closing && l.lastReadback !== null ? l.lastReadback : retry ? null : l.confirmedDisplay,
          lastReadback: retry ? null : l.lastReadback,
        };
        startLine(line);
        break;
      }
      case 'listen':
        l = { ...l, talk: 'arming' };
        cmds.push({ tag: 'sound', name: 'beep' });
        break;
      case 'show_keypad':
        l = {
          ...l,
          typeNumberVisible: true,
          // With a listen in the same response the caller may speak, so the keypad only becomes available.
          keypad: l.responseHadListen ? l.keypad : { open: true, value: l.keypad.value, invalid: false },
        };
        break;
      case 'readback': {
        const text = renderReadbackSentence(t(action.lang, 'readback'), {
          spoken: action.spoken,
          display: action.display,
          chunks: action.chunks,
        });
        const line: ShownLine = { id: nextLineId, text, lang: action.lang, style: 'normal', clip: false };
        l = {
          ...l,
          readback: { display: action.display, spoken: action.spoken },
          lastReadback: action.display,
          keypad: { open: false, value: '', invalid: false },
          line,
          lineActive: true,
        };
        startLine(line);
        break;
      }
      case 'unknown':
        break;
    }
  }

  return { model: current(), cmds };
}

/**
 * Stores a response in the live state, then runs the pump (design 5.4, steps 1 to 5).
 * `event` is what the page sent to get this response, or null for a turn.
 */
export function applyResponse(
  model: Model,
  live: Live,
  response: DecodedResponse,
  _req: RequestKind,
  event: CallerEvent | null,
): Out {
  // `Array.prototype.at` is not in the Safari 15 floor (design 1).
  const last = response.actions[response.actions.length - 1];
  const digitsResponse = event !== null && event.tag === 'digits_typed';
  const next: Live = {
    ...live,
    inFlight: null,
    wire: { token: live.wire.token, seq: response.seq },
    queue: response.actions,
    respEnded: response.ended ? (response.endKind ?? 'done') : null,
    retryAfterSec: response.retryAfterSec,
    // The raw list decides, before unknown lines are skipped: the core is waiting either way (R-2).
    speechDoneDue: !response.ended && last !== undefined && (last.tag === 'speak' || last.tag === 'readback'),
    responseHadListen: response.actions.some((a) => a.tag === 'listen'),
    digitsResponse,
    talk: 'off',
    // The typed value stays so a rejected number can be corrected. The keypad reopens in `drain`
    // only if this response holds `show_keypad`.
    keypad: digitsResponse ? { open: false, value: live.keypad.value, invalid: false } : live.keypad,
  };
  return pump(model, next);
}
