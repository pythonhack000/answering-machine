// The dispatcher of the pure call-page model (design 5.3).
// `reduce(model, input) => { model, cmds }` is total: it never throws, and a pair that design 5.3
// does not list returns the same model and no commands. It is pure: no DOM, no timers, no clock.
//
// It routes by `stage.tag` to the handlers `start`, `controls`, `server` and `hangup`, and owns the
// few rows that belong to no handler: `reduced_motion` in every stage, `hint_timeout`, and
// `call_tapped` in the ended stage ("Call again" and the Call button of the error screens).

import { handleControls } from './controls';
import { handleHangup } from './hangup';
import { handleServer } from './server';
import { handleStart } from './start';
import type { Cmd, Input, Model } from './types';

interface Out {
  readonly model: Model;
  readonly cmds: readonly Cmd[];
}

const ignore = (model: Model): Out => ({ model, cmds: [] });

/** Inputs of the live stage that `controls.ts` owns. */
const CONTROL_TAGS: ReadonlySet<Input['tag']> = new Set<Input['tag']>([
  'press',
  'release',
  'recording_ready',
  'recording_failed',
  'recording_cancelled',
  'confirm',
  'keypad_open',
  'keypad_key',
  'keypad_back',
  'keypad_submit',
  'no_number',
  'interaction',
]);

/** Inputs of the live stage that `server.ts` owns. */
const SERVER_TAGS: ReadonlySet<Input['tag']> = new Set<Input['tag']>([
  'response',
  'request_failed',
  'line_finished',
  'beep_done',
  'tick',
  'idle_timeout',
]);

function reduceLive(model: Model, input: Input): Out {
  if (input.tag === 'hangup_tapped' || input.tag === 'pagehide') return handleHangup(model, input);
  if (CONTROL_TAGS.has(input.tag)) return handleControls(model, input);
  if (SERVER_TAGS.has(input.tag)) return handleServer(model, input);
  if (input.tag === 'hint_timeout' && model.stage.tag === 'live' && model.stage.live.hint !== null) {
    return { model: { ...model, stage: { tag: 'live', live: { ...model.stage.live, hint: null } } }, cmds: [] };
  }
  return ignore(model);
}

/**
 * `call_tapped` on an end screen. "Call again" (done, hung_up) returns to the intro screen and
 * starts nothing. The Call button of the error screens (unavailable, line_dropped) is the intro
 * tap again, so it re-runs the tap sequence through the start handler. The other end screens have
 * no Call button.
 */
function reduceEndedTap(model: Model): Out {
  if (model.stage.tag !== 'ended') return ignore(model);
  const kind = model.stage.end.kind;
  const intro: Model = { ...model, stage: { tag: 'intro', support: { ok: true }, micBlocked: false } };
  if (kind === 'done' || kind === 'hung_up') return ignore(intro);
  if (kind === 'unavailable' || kind === 'line_dropped') return handleStart(intro, { tag: 'call_tapped' });
  return ignore(model);
}

export function reduce(model: Model, input: Input): Out {
  if (input.tag === 'reduced_motion') {
    return model.reducedMotion === input.value ? ignore(model) : ignore({ ...model, reducedMotion: input.value });
  }

  switch (model.stage.tag) {
    case 'intro':
      return handleStart(model, input);
    case 'connecting':
      return input.tag === 'pagehide' ? handleHangup(model, input) : handleStart(model, input);
    case 'live':
      return reduceLive(model, input);
    case 'ended':
      if (input.tag === 'call_tapped') return reduceEndedTap(model);
      return handleHangup(model, input);
  }
}
