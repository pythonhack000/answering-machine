// Live caller-control handlers (design 5.3, "Live: callers' controls" rows).
// Pure: no DOM, no timers, no clock. The shell executes the returned commands.
//
// `handleControls` handles the live stage only. Any other stage, and any input whose guard fails,
// returns the same model and no commands. Server results, hang up and timers belong to
// `server.ts` and `hangup.ts`.

import { MAX_HOLD_MS, MIN_HOLD_MS, RELEASE_TAIL_MS } from '../constants';
import { canSubmit, pressKey } from '../input/keypad';
import type { CallerEvent, Cmd, Input, Live, Model } from './types';

interface Out {
  readonly model: Model;
  readonly cmds: readonly Cmd[];
}

const ignore = (model: Model): Out => ({ model, cmds: [] });

const withLive = (model: Model, live: Live): Model => ({ ...model, stage: { tag: 'live', live } });

const CLOSED_KEYPAD: Live['keypad'] = { open: false, value: '', invalid: false };

/** One request at a time: the event goes out now and the model records it as in flight. */
function sendEvent(model: Model, live: Live, event: CallerEvent, cmds: readonly Cmd[]): Out {
  return {
    model: withLive(model, { ...live, inFlight: { kind: 'event', event } }),
    cmds: [
      ...cmds,
      { tag: 'api_event', kind: 'event', token: live.wire.token, seq: live.wire.seq, event },
    ],
  };
}

export function handleControls(model: Model, input: Input): Out {
  const stage = model.stage;
  if (stage.tag !== 'live') return ignore(model);
  const live = stage.live;

  switch (input.tag) {
    case 'press': {
      if (live.talk !== 'ready' || live.keypad.open || live.lineActive) return ignore(model);
      return {
        model: withLive(model, { ...live, talk: 'held', hint: null }),
        cmds: [{ tag: 'start_recording' }],
      };
    }

    case 'release': {
      if (live.talk !== 'held') return ignore(model);
      // A short hold is an accident: nothing is sent (US-12.10).
      if (input.heldMs < MIN_HOLD_MS) {
        return {
          model: withLive(model, { ...live, talk: 'ready', hint: 'hold_hint' }),
          cmds: [{ tag: 'discard_recording' }],
        };
      }
      const cap = MAX_HOLD_MS + RELEASE_TAIL_MS;
      const audioMs = Math.min(Math.max(Math.round(input.heldMs + RELEASE_TAIL_MS), 0), cap);
      return {
        model: withLive(model, { ...live, talk: 'stopping', hint: null }),
        cmds: [{ tag: 'stop_recording', audioMs }],
      };
    }

    case 'recording_ready': {
      if (live.talk !== 'stopping') return ignore(model);
      // A request already in flight (a haunt tick, D5) delays the turn. It goes out in `drain`
      // with the new seq, so the caller's words are never lost.
      if (live.inFlight !== null) {
        return { model: withLive(model, { ...live, talk: 'off', turnQueued: input.audioMs }), cmds: [] };
      }
      return {
        model: withLive(model, { ...live, talk: 'off', inFlight: { kind: 'turn', event: null }, turnQueued: null }),
        cmds: [{ tag: 'api_turn', token: live.wire.token, seq: live.wire.seq, audioMs: input.audioMs }],
      };
    }

    case 'recording_failed': {
      if (live.talk !== 'held' && live.talk !== 'stopping') return ignore(model);
      return { model: withLive(model, { ...live, talk: 'ready', hint: 'send_failed' }), cmds: [] };
    }

    case 'recording_cancelled': {
      if (live.talk !== 'held' && live.talk !== 'stopping') return ignore(model);
      return {
        model: withLive(model, { ...live, talk: 'ready' }),
        cmds: [{ tag: 'discard_recording' }],
      };
    }

    case 'confirm': {
      if (live.readback === null || live.inFlight !== null || live.lineActive) return ignore(model);
      const event: CallerEvent = { tag: input.answer === 'yes' ? 'confirm_yes' : 'confirm_no' };
      return sendEvent(model, live, event, [{ tag: 'sound', name: 'clunk' }]);
    }

    case 'keypad_open': {
      if (!live.typeNumberVisible || live.keypad.open) return ignore(model);
      // Opening the keypad cancels a hold in progress. No event is sent (R-3).
      const wasHeld = live.talk === 'held';
      const next: Live = {
        ...live,
        talk: wasHeld ? 'ready' : live.talk,
        keypad: { open: true, value: '', invalid: false },
      };
      const cmds: readonly Cmd[] = wasHeld
        ? [{ tag: 'discard_recording' }, { tag: 'sound', name: 'clunk' }]
        : [{ tag: 'sound', name: 'clunk' }];
      return { model: withLive(model, next), cmds };
    }

    case 'keypad_key': {
      if (!live.keypad.open) return ignore(model);
      const value = pressKey(live.keypad.value, input.key);
      return {
        model: withLive(model, { ...live, keypad: { open: true, value, invalid: false } }),
        cmds: [{ tag: 'sound', name: 'clunk' }],
      };
    }

    case 'keypad_back': {
      if (!live.keypad.open) return ignore(model);
      // Typed digits are cleared when the caller leaves the keypad (US-15.9).
      return { model: withLive(model, { ...live, keypad: CLOSED_KEYPAD }), cmds: [] };
    }

    case 'keypad_submit': {
      if (!live.keypad.open || !canSubmit(live.keypad.value) || live.inFlight !== null || live.lineActive) {
        return ignore(model);
      }
      // Sent exactly as typed. The core's normaliser decides (US-15.5).
      return sendEvent(model, live, { tag: 'digits_typed', digits: live.keypad.value }, []);
    }

    case 'no_number': {
      if (!live.keypad.open || live.inFlight !== null || live.lineActive) return ignore(model);
      return sendEvent(model, live, { tag: 'refused_number' }, []);
    }

    case 'interaction':
      return { model: withLive(model, { ...live, activity: live.activity + 1 }), cmds: [] };

    default:
      return ignore(model);
  }
}
