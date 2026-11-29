// The call driver (US-13, US-16.7, worker-api design 6.4, 6.5, D11).
//
// `drive` feeds core events to `step`, executes the effects in order, answers `ask_model`
// through `runModel`, and feeds the Worker's own follow-up events (model results, the Haunt
// end guard) back through `step`. It does not save and it does not build the HTTP response:
// `finalize.ts` and the routes do that. It never reads the clock (`ctx.nowMs` is the one
// instant of the request) and never touches the network except through `runModel`.

import { buildReadback, step } from '../../core';
import type { CallEvent, CallState, E164, EndReason, FlagReason, StepContext } from '../../core';
import type { ClientAction } from '../../shared/api';
import { resolvePage } from '../../shared/pages';
import type { PageId } from '../../shared/pages';
import { utcDay } from '../budget';
import { readBudget } from '../db/usage';
import type { CallMeta, Phase, StoredLine } from '../db/rows';
import type { Deps } from '../env';
import { appendCaller, appendMachine } from './dialogue';
import { speakStyle } from './end-kind';
import type { LoadedCall } from './load';
import { runModel } from './model';
import type { ModelTurnState } from './model';

export interface Drive {
  state: CallState; // the state after the last event
  actions: ClientAction[]; // for the caller, in effect order
  lines: StoredLine[]; // the stored lines first, then this request's lines
  flags: Set<FlagReason>; // the stored flags plus every `flag_track`
  phone: { value: E164 | 'refused' | null }; // set by `save_number`
  classify: boolean; // a `classify` effect was seen
  finish: { reason: EndReason; urgent: boolean; hauntMs: number | null } | null;
  meta: CallMeta; // updated by runModel after a valid turn
  modelCalls: number; // LLM calls made in this request
  hauntModelCalls: number; // the Haunt share of `modelCalls`
  readonly hauntModelCallsStored: number; // Haunt calls saved by earlier requests (runModel reads it)
  readonly page: PageId; // runModel reads it for prompts
  readonly transcribeFailures: number; // Whisper failures in this request
  endOverride: 'budget_spent' | 'transcribe_failed' | null; // the real cause of a Worker-ended Haunt
}

export interface DriveOptions {
  readonly transcribeFailures?: number;
}

// Whisper failing this many times in a row ends a Haunt (design 6.5).
const TRANSCRIBE_FAILURES_END = 2;

// A guard against a programmer error that would make the queue grow for ever. A real request
// needs a handful of events: the request's own, a model result, a repair and a Haunt end.
const MAX_EVENTS = 32;

function phaseOf(style: 'normal' | 'possessed'): Phase {
  return style === 'possessed' ? 'haunt' : 'screen';
}

function initDrive(call: LoadedCall, opts: DriveOptions): Drive {
  return {
    state: call.state,
    actions: [],
    lines: [...call.lines],
    flags: new Set(call.flags),
    phone: { value: null },
    classify: false,
    finish: null,
    meta: call.meta,
    modelCalls: 0,
    hauntModelCalls: 0,
    hauntModelCallsStored: call.row.haunt_model_calls,
    page: resolvePage(call.row.page),
    transcribeFailures: opts.transcribeFailures ?? 0,
    endOverride: null,
  };
}

export async function drive(
  deps: Deps,
  call: LoadedCall,
  ctx: StepContext,
  first: readonly CallEvent[],
  opts: DriveOptions = {},
): Promise<Drive> {
  const d = initDrive(call, opts);
  const queue: CallEvent[] = [...first];
  // One per request: a caller turn gets one model request and one repair, never a third.
  const turn: ModelTurnState = { modelCalls: 0, lastError: null };

  let processed = 0;
  while (processed < MAX_EVENTS) {
    const ev = queue.shift();
    if (ev === undefined) break;
    processed += 1;

    const before = d.state;
    if (ev.tag === 'caller_turn') {
      // The scrubbed text is stored, and it is what the model prompt reads (D6).
      const phase: Phase = before.tag === 'haunt' ? 'haunt' : 'screen';
      d.lines = appendCaller(d.lines, ev.transcript, before.data.lang, ctx.nowMs, phase);
    }

    const result = step(before, ev, ctx);
    d.state = result.state;
    const style = speakStyle(before, result.state);

    for (const eff of result.effects) {
      switch (eff.tag) {
        case 'speak':
          d.lines = appendMachine(d.lines, eff.say, ctx.nowMs, phaseOf(style));
          d.actions.push({ tag: 'speak', say: eff.say, style });
          break;
        case 'listen':
          d.actions.push({ tag: 'listen' });
          break;
        case 'show_keypad':
          d.actions.push({ tag: 'show_keypad' });
          break;
        case 'readback':
          d.actions.push({
            tag: 'readback',
            number: eff.number,
            ...buildReadback(eff.number, eff.lang),
            lang: eff.lang,
          });
          break;
        case 'save_number':
          d.phone.value = eff.value;
          break;
        case 'flag_track':
          d.flags.add(eff.reason);
          break;
        case 'classify':
          d.classify = true;
          break;
        case 'finish':
          d.finish = { reason: eff.reason, urgent: eff.urgent, hauntMs: eff.hauntMs };
          break;
        case 'ask_model':
          // The answer is an event. It runs right after the remaining effects of this step.
          queue.unshift(await runModel(deps, d, ctx, eff, turn));
          break;
        default: {
          const unreachable: never = eff;
          void unreachable;
        }
      }
    }

    // Worker-side Haunt ends are decided between events, from facts only the Worker knows.
    const forced = await hauntEndGuard(deps, d, ctx);
    if (forced !== null) queue.push(forced);
  }
  return d;
}

/**
 * Ends a Haunt the Worker cannot continue (US-16.7, US-07.9, D11). Returns `owner_stop`
 * once and records the real cause in `d.endOverride`, which `finalize.ts` lets win in the
 * row. The core's own reason stays in `finish`. Budget `low` is not enough: that only
 * switches Haunt to fixed lines.
 */
export async function hauntEndGuard(
  deps: Deps,
  d: Drive,
  ctx: StepContext,
): Promise<CallEvent | null> {
  if (d.endOverride !== null || d.state.tag !== 'haunt') return null;

  // Budget wins when both causes hold.
  const budget = await readBudget(deps.db, utcDay(ctx.nowMs));
  if (budget.state === 'spent') {
    d.endOverride = 'budget_spent';
    return { tag: 'owner_stop' };
  }
  if (d.transcribeFailures >= TRANSCRIBE_FAILURES_END) {
    d.endOverride = 'transcribe_failed';
    return { tag: 'owner_stop' };
  }
  return null;
}
