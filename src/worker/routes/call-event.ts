// POST /api/call/event (US-12, US-13, US-16.2, US-16.4, worker-api design 4.1, 6.2, 6.3, 6.9).
//
// The router has already applied the `call_event` rate limit, the `Content-Type` gate and the
// byte cap, and has parsed the JSON body into `req.body`. This handler decides the rest: the
// shape of the event, the token (body or `X-Call-Token`, so `sendBeacon` can carry a hangup),
// the lock, the pending owner command, the core step through `drive`, and the finish.
//
// Neurons: none of the nine caller events calls Whisper or the question model, so a request
// costs 0. The only AI call it can cause is the classifier, after the response is ready
// (about 53, see call/finalize.ts).

import type { CallEvent } from '../../core';
import type { CallResponse } from '../../shared/api';
import { secondsToUtcMidnight } from '../budget';
import { buildStepContext, seedFromRandom } from '../call/context';
import { drive } from '../call/drive';
import { endKind } from '../call/end-kind';
import { finishCall, settleCall } from '../call/finalize';
import type { FinishOutcome } from '../call/finalize';
import { withCall } from '../call/load';
import type { Deps } from '../env';
import { apiError, json } from '../http';
import type { ParsedRequest } from '../router';
import { validateCallEventRequest } from '../validate';

interface EventValue {
  readonly outcome: FinishOutcome;
  readonly seq: number;
  readonly ended: boolean;
  readonly endKindValue: CallResponse['endKind'];
  readonly spentEnd: boolean;
  readonly actions: CallResponse['actions'];
}

// A hangup for a call that is already over, or unknown, is not an error (US-12.6). A
// repeated or beaconed hangup must stay quiet.
function alreadyOver(seq: number, nowMs: number): Response {
  const body: CallResponse = {
    seq,
    serverNowMs: nowMs,
    ended: true,
    endKind: 'done',
    retryAfterSec: null,
    actions: [],
  };
  return json(body);
}

export async function handleCallEvent(req: ParsedRequest, deps: Deps): Promise<Response> {
  // 1. Shape. No D1 write and no AI call on a refusal.
  const valid = validateCallEventRequest(req.body, req.request.headers.get('X-Call-Token'));
  if (!valid.ok) return apiError(valid.error);
  const { token, seq, event } = valid.value;

  const nowMs = deps.now();

  // 2. Lock, load, run, save.
  const done = await withCall<EventValue>(deps, token, seq, async (call) => {
    // 3. The owner's command goes first. The core ignores one that does not apply.
    const first: CallEvent[] = [];
    if (call.row.pending_cmd === 'haunt') first.push({ tag: 'owner_haunt' });
    if (call.row.pending_cmd === 'stop') first.push({ tag: 'owner_stop' });
    first.push(event);

    // 4. The core, the finish, and the save through `withCall`. `haunt_tick` is the clock
    // check for the Haunt cap: every event carries `nowMs` (US-16.2).
    const ctx = buildStepContext(call.ctx, nowMs, seedFromRandom(deps.random));
    const d = await drive(deps, call, ctx, first);
    const work = await finishCall(deps, call, d);

    const finish = d.finish;
    const value: EventValue = {
      outcome: work.value,
      seq: call.row.version + 1,
      ended: finish !== null,
      endKindValue: finish === null ? null : endKind(finish.reason),
      spentEnd:
        finish !== null && (finish.reason === 'budget_spent' || d.endOverride === 'budget_spent'),
      actions: d.actions,
    };
    return { save: work.save, value };
  });

  if (!done.ok) {
    if (done.error === 'unauthorized' && event.tag === 'hangup') return alreadyOver(seq, nowMs);
    return apiError(done.error);
  }

  const v = done.value;
  // The row is saved. Delete an empty call or hand classification to `waitUntil`, so the
  // caller never waits for the model (US-12.4).
  await settleCall(deps, v.outcome);

  const body: CallResponse = {
    seq: v.seq,
    serverNowMs: nowMs,
    ended: v.ended,
    endKind: v.endKindValue,
    retryAfterSec: v.spentEnd ? secondsToUtcMidnight(nowMs) : null,
    actions: v.actions,
  };
  return json(body);
}
