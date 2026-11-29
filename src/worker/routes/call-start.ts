// POST /api/call/start (US-08, US-09, US-10, US-07.10, worker-api design 4.1, 6.1, 6.2).
//
// The router has already applied the `call_start` limit and parsed the JSON body. This handler
// validates the body, checks the budget, resolves the call context, runs the core's `start`
// step and, unless the call ends at once, stores one live call row.
//
// No AI call is made here, so no Neuron cost: start only reads D1 (usage, settings, caller,
// device flag) and writes one row.
//
// Ignore and Never callers take the same path as everyone else up to the insert. They make the
// same reads, get the same response keys and a random token that is never stored, so the
// caller cannot tell a refusal from a normal start (US-08.7, tech.md).

import { initialState, step } from '../../core';
import type { CallState, Effect, EndReason } from '../../core';
import type { ClientAction, StartResponse } from '../../shared/api';
import { secondsToUtcMidnight, utcDay } from '../budget';
import { b64urlEncode, hmac, sha256 } from '../crypto';
import { insertCall } from '../db/calls';
import type { CallMeta, CtxSnapshot, StoredLine } from '../db/rows';
import { readBudget } from '../db/usage';
import { buildStepContext, seedFromRandom, snapshotAtStart } from '../call/context';
import { appendMachine } from '../call/dialogue';
import { endKind, speakStyle } from '../call/end-kind';
import type { Deps } from '../env';
import { apiError, json } from '../http';
import type { ParsedRequest } from '../router';
import { validateStartRequest } from '../validate';

// 128 random bits, base64url: 22 characters. Used for the call id and the call token.
const ID_BYTES = 16;

const EMPTY_META: CallMeta = { haveName: false, haveReason: false, lastHauntMove: null };

// The `budget_spent` guard of the core reads no rule, greeting or number setting. This fixed
// snapshot only completes the context, so a refusal needs no settings read and no row.
const REFUSAL_SNAPSHOT: CtxSnapshot = {
  rule: 'answer',
  quietHours: false,
  hauntEnabled: false,
  deviceFlaggedScam: false,
  greeting: { kind: 'standard', key: 'greeting' },
  numberConfig: { defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null } },
};

interface StartOutcome {
  readonly state: CallState;
  readonly actions: ClientAction[];
  readonly lines: StoredLine[];
  readonly finish: EndReason | null;
}

// Executes the effects of the first step. `start` and `budget_spent` only speak and finish.
// Every other effect is not produced at this point, so it is ignored.
function execute(
  before: CallState,
  after: CallState,
  effects: readonly Effect[],
  nowMs: number,
): StartOutcome {
  const style = speakStyle(before, after);
  const actions: ClientAction[] = [];
  let lines: StoredLine[] = [];
  let finish: EndReason | null = null;
  for (const eff of effects) {
    switch (eff.tag) {
      case 'speak':
        lines = appendMachine(lines, eff.say, nowMs, 'screen');
        actions.push({ tag: 'speak', say: eff.say, style });
        break;
      case 'listen':
        actions.push({ tag: 'listen' });
        break;
      case 'show_keypad':
        actions.push({ tag: 'show_keypad' });
        break;
      case 'finish':
        finish = eff.reason;
        break;
      case 'ask_model':
      case 'readback':
      case 'save_number':
      case 'flag_track':
      case 'classify':
        break;
      default: {
        const unreachable: never = eff;
        void unreachable;
      }
    }
  }
  return { state: after, actions, lines, finish };
}

export async function handleCallStart(req: ParsedRequest, deps: Deps): Promise<Response> {
  const valid = validateStartRequest(req.body);
  if (!valid.ok) return apiError(valid.error);
  const { lang, page, deviceId } = valid.value;

  // No salt, no call (US-31.1). There is no fallback salt.
  if (deps.secrets === null) return apiError('internal');

  const nowMs = deps.now();
  const respond = (outcome: StartOutcome, token: string): Response => {
    const reason = outcome.finish;
    const body: StartResponse = {
      callToken: token,
      page,
      seq: 1,
      serverNowMs: nowMs,
      ended: reason !== null,
      endKind: reason === null ? null : endKind(reason),
      retryAfterSec: reason === 'budget_spent' ? secondsToUtcMidnight(nowMs) : null,
      actions: outcome.actions,
    };
    return json(body);
  };

  // A low or spent budget refuses new calls and stores nothing (US-07.6). The core speaks
  // the `out_of_tape` line. In-progress calls are not affected here.
  const budget = await readBudget(deps.db, utcDay(nowMs));
  if (budget.state !== 'ok') {
    const idle = initialState(lang, false);
    const refusalCtx = buildStepContext(REFUSAL_SNAPSHOT, nowMs, seedFromRandom(deps.random));
    const refused = step(idle, { tag: 'budget_spent' }, refusalCtx);
    const token = b64urlEncode(deps.random(ID_BYTES));
    return respond(execute(idle, refused.state, refused.effects, nowMs), token);
  }

  // The raw device id is never stored or logged, only this HMAC (US-31.4).
  const deviceHash = deviceId === null ? null : await hmac(deps.secrets.deviceSalt, deviceId);

  const snapshot = await snapshotAtStart(deps.db, { nowMs, page, deviceHash });
  // No settings row means setup has not run (US-08.6).
  if (snapshot === null) return apiError('ai_unavailable');

  const ctx = buildStepContext(snapshot, nowMs, seedFromRandom(deps.random));
  const idle = initialState(lang, snapshot.quietHours);
  const first = step(idle, { tag: 'start' }, ctx);
  const outcome = execute(idle, first.state, first.effects, nowMs);

  const id = b64urlEncode(deps.random(ID_BYTES));
  const token = b64urlEncode(deps.random(ID_BYTES));

  // Ignore and Never end the call at once. Same response shape, token not stored, no row.
  if (outcome.finish !== null) return respond(outcome, token);

  await insertCall(
    deps.db,
    {
      id,
      tokenHash: await sha256(token),
      page,
      callerLang: lang,
      stateJson: JSON.stringify(outcome.state),
      ctxJson: JSON.stringify(snapshot),
      metaJson: JSON.stringify(EMPTY_META),
      dialogueJson: JSON.stringify(outcome.lines),
      deviceHash,
    },
    nowMs,
  );
  return respond(outcome, token);
}
