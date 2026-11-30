// Server-result handlers of the live stage (design 5.3, "Live: server results" rows).
// Pure: no DOM, no timers, no clock. The shell executes the returned commands.
//
// `handleServer` handles the live stage only. Any other stage, and any input whose guard fails,
// returns the same model and no commands. Hang up from the button and `pagehide` belong to
// `hangup.ts` (P59). The idle timeout hangs up here with the shape that design 5.5 fixes.

import { applyResponse, pump } from './pump';
import { waitingForCaller } from './derive';
import type { Cmd, Input, Live, Model } from './types';

interface Out {
  readonly model: Model;
  readonly cmds: readonly Cmd[];
}

const ignore = (model: Model): Out => ({ model, cmds: [] });

const withLive = (model: Model, live: Live): Model => ({ ...model, stage: { tag: 'live', live } });

/**
 * The idle hang up of design 5.5: shutdown commands, then `hangup` with the current seq. The
 * screen is `hung_up` at once. Nothing is in flight here (the guard checks), so the tail is sent.
 */
function idleHangup(model: Model, live: Live): Out {
  return {
    model: {
      ...model,
      stage: {
        tag: 'ended',
        end: { kind: 'hung_up' },
        line: null,
        number: null,
        tail: { token: live.wire.token, seq: live.wire.seq, state: 'sent' },
      },
    },
    cmds: [
      { tag: 'sound', name: 'clunk' },
      { tag: 'cancel_line' },
      { tag: 'discard_recording' },
      { tag: 'release_mic' },
      {
        tag: 'api_event',
        kind: 'event',
        token: live.wire.token,
        seq: live.wire.seq,
        event: { tag: 'hangup' },
      },
    ],
  };
}

export function handleServer(model: Model, input: Input): Out {
  const stage = model.stage;
  if (stage.tag !== 'live') return ignore(model);
  const live = stage.live;

  switch (input.tag) {
    case 'response':
      return applyResponse(model, live, input.response, input.req, input.event);

    case 'request_failed': {
      if (input.failure.tag === 'end') {
        return {
          model: {
            ...model,
            stage: { tag: 'ended', end: input.failure.screen, line: null, number: null, tail: null },
          },
          cmds: [{ tag: 'cancel_line' }, { tag: 'release_mic' }],
        };
      }
      // The shell already discarded the audio. No beep, no request (US-13.7).
      return {
        model: withLive(model, {
          ...live,
          inFlight: null,
          talk: 'ready',
          hint: input.failure.hint,
          turnQueued: null,
        }),
        cmds: [],
      };
    }

    case 'line_finished': {
      // A late callback of an old line is harmless (US-09.4).
      if (!live.lineActive || live.line === null || live.line.id !== input.id) return ignore(model);
      return pump(model, { ...live, lineActive: false });
    }

    case 'beep_done': {
      if (live.talk !== 'arming') return ignore(model);
      return { model: withLive(model, { ...live, talk: 'ready' }), cmds: [] };
    }

    case 'tick': {
      if (!live.hauntWait || live.inFlight !== null || !waitingForCaller(live)) return ignore(model);
      return {
        model: withLive(model, { ...live, inFlight: { kind: 'tick', event: { tag: 'haunt_tick' } } }),
        cmds: [
          {
            tag: 'api_event',
            kind: 'tick',
            token: live.wire.token,
            seq: live.wire.seq,
            event: { tag: 'haunt_tick' },
          },
        ],
      };
    }

    case 'idle_timeout': {
      if (live.hauntWait || live.inFlight !== null || !waitingForCaller(live)) return ignore(model);
      return idleHangup(model, live);
    }

    default:
      return ignore(model);
  }
}
