// Hang up and page hide (design 5.3 "pagehide" row, design 5.5).
// Pure: no DOM, no timers, no clock. The shell executes the returned commands.
//
// `handleHangup` handles:
//   - `hangup_tapped` and `pagehide` in the live stage, and `pagehide` while connecting;
//   - `response` in the ended stage, where a queued hangup tail may now be due.
// Any other stage or input returns the same model and no commands. The idle timeout uses the same
// shape and lives in `server.ts`.

import type { Cmd, Input, Live, Model } from './types';

interface Out {
  readonly model: Model;
  readonly cmds: readonly Cmd[];
}

const ignore = (model: Model): Out => ({ model, cmds: [] });

/**
 * The hang up of design 5.5. The screen is `hung_up` at once and never changes after a failed
 * hangup request (US-16.5). With a request in flight the hangup waits for its response, because
 * the Worker takes one request at a time per call.
 */
export function hangupFlow(model: Model, live: Live): Out {
  const { token, seq } = live.wire;
  const shutdown: readonly Cmd[] = [
    { tag: 'sound', name: 'clunk' },
    { tag: 'cancel_line' },
    { tag: 'discard_recording' },
    { tag: 'release_mic' },
  ];
  const sendNow = live.inFlight === null;
  return {
    model: {
      ...model,
      stage: {
        tag: 'ended',
        end: { kind: 'hung_up' },
        line: null,
        number: null,
        tail: { token, seq, state: sendNow ? 'sent' : 'queued' },
      },
    },
    cmds: sendNow
      ? [...shutdown, { tag: 'api_event', kind: 'event', token, seq, event: { tag: 'hangup' } }]
      : shutdown,
  };
}

export function handleHangup(model: Model, input: Input): Out {
  const stage = model.stage;

  switch (input.tag) {
    case 'hangup_tapped':
      return stage.tag === 'live' ? hangupFlow(model, stage.live) : ignore(model);

    case 'pagehide': {
      if (stage.tag === 'connecting') return { model, cmds: [{ tag: 'release_mic' }] };
      if (stage.tag !== 'live') return ignore(model);
      const { token, seq } = stage.live.wire;
      // The beacon is the send, so no tail is left to send later.
      return {
        model: {
          ...model,
          stage: { tag: 'ended', end: { kind: 'hung_up' }, line: null, number: null, tail: null },
        },
        cmds: [{ tag: 'beacon_hangup', token, seq }, { tag: 'release_mic' }, { tag: 'cancel_line' }],
      };
    }

    case 'response': {
      if (stage.tag !== 'ended' || stage.tail === null || stage.tail.state !== 'queued') return ignore(model);
      // The response's own actions are dropped. The screen stays `hung_up`.
      const { token } = stage.tail;
      const seq = input.response.seq;
      return {
        model: {
          ...model,
          stage: {
            tag: 'ended',
            end: { kind: 'hung_up' },
            line: null,
            number: null,
            tail: { token, seq, state: 'sent' },
          },
        },
        cmds: [{ tag: 'api_event', kind: 'event', token, seq, event: { tag: 'hangup' } }],
      };
    }

    default:
      return ignore(model);
  }
}
