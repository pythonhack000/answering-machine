// Intro and connecting handlers (design 5.3, "Intro and start" rows).
// Pure: no DOM, no timers, no clock. The shell executes the returned commands.
//
// `handleStart` handles the `intro` and `connecting` stages only. Any other stage, and any input
// the table does not list for the stage, returns the same model and no commands. The dispatcher
// (`reduce.ts`) owns the other stages.

import { applyResponse } from './pump';
import type { Cmd, Input, Live, Model } from './types';

interface Out {
  readonly model: Model;
  readonly cmds: readonly Cmd[];
}

const ignore = (model: Model): Out => ({ model, cmds: [] });

// All four run inside the tap handler, so speech and audio unlock on iOS (US-05.3). The order is fixed.
const TAP_SEQUENCE: readonly Cmd[] = [
  { tag: 'sound', name: 'clunk' },
  { tag: 'unlock_speech' },
  { tag: 'unlock_clip_audio' },
  { tag: 'request_mic' },
];

/** A fresh live call. The token and `seq` live here, in memory only (US-01.7). */
function freshLive(token: string, seq: number): Live {
  return {
    wire: { token, seq },
    inFlight: null,
    queue: [],
    respEnded: null,
    speechDoneDue: false,
    responseHadListen: false,
    digitsResponse: false,
    retryAfterSec: null,
    line: null,
    lineActive: false,
    talk: 'off',
    turnQueued: null,
    readback: null,
    lastReadback: null,
    confirmedDisplay: null,
    typeNumberVisible: false,
    keypad: { open: false, value: '', invalid: false },
    hint: null,
    hauntWait: false,
    activity: 0,
  };
}

const unavailable = (model: Model): Out => ({
  model: {
    ...model,
    stage: { tag: 'ended', end: { kind: 'unavailable' }, line: null, number: null, tail: null },
  },
  cmds: [{ tag: 'release_mic' }],
});

export function handleStart(model: Model, input: Input): Out {
  const stage = model.stage;

  if (stage.tag === 'intro') {
    switch (input.tag) {
      case 'lang_picked':
        return { model: { ...model, pickedLang: input.lang, chromeLang: input.lang }, cmds: [] };
      case 'call_tapped':
        // The button is disabled for an unsupported browser (US-05.2), so a tap does nothing.
        if (!stage.support.ok) return ignore(model);
        return { model: { ...model, stage: { tag: 'connecting', step: 'mic' } }, cmds: TAP_SEQUENCE };
      default:
        return ignore(model);
    }
  }

  if (stage.tag !== 'connecting') return ignore(model);

  if (stage.step === 'mic') {
    if (input.tag !== 'mic_result') return ignore(model); // includes a second tap
    if (input.result === 'granted') {
      return {
        model: { ...model, stage: { tag: 'connecting', step: 'start' } },
        // No deviceId: DEVICE_ID_ENABLED is false (US-06).
        cmds: [{ tag: 'api_start', lang: model.pickedLang, page: model.page }],
      };
    }
    // Only a supported browser reaches the mic step, so support is ok here.
    return {
      model: { ...model, stage: { tag: 'intro', support: { ok: true }, micBlocked: true } },
      cmds: [{ tag: 'release_mic' }],
    };
  }

  // step === 'start'
  if (input.tag === 'request_failed' && input.req === 'start') {
    // `start` is never retried (US-05.11). A recoverable failure is not expected here.
    if (input.failure.tag === 'end') {
      return {
        model: {
          ...model,
          stage: { tag: 'ended', end: input.failure.screen, line: null, number: null, tail: null },
        },
        cmds: [{ tag: 'release_mic' }],
      };
    }
    return unavailable(model);
  }

  if (input.tag === 'response' && input.req === 'start') {
    const token = input.response.callToken;
    if (token === undefined || token === '') return unavailable(model);
    const live = freshLive(token, input.response.seq);
    // An ended start takes the same path, so an ignored caller hears and sees the same code (US-05.8).
    const out = applyResponse(
      { ...model, stage: { tag: 'live', live } },
      live,
      input.response,
      'start',
      null,
    );
    // The mic is released first when the server ended the call, since nothing will be recorded.
    return input.response.ended ? { model: out.model, cmds: [{ tag: 'release_mic' }, ...out.cmds] } : out;
  }

  return ignore(model);
}
