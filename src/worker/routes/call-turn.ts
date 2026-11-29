// POST /api/call/turn (US-11, US-14, US-16.4, US-16.7, US-07.4 to 07.9, worker-api design
// 4.1, 6.2, 6.3, 6.5).
//
// The router has already applied the `call_turn` rate limit, the `Content-Type` gate and the
// byte cap, and has read the body. This handler decides everything else: headers, lock,
// per-state audio limits, the budget gate, the pending owner command, Whisper, the core
// step through `drive`, and the finish.
//
// Neurons: Whisper is about 0.9 per 1 000 ms of audio (46.63 per minute, plus the 15 %
// margin in neurons.ts), so a 12 s turn is about 10.7 and a 60 s turn about 53.6. The model
// call that follows adds about 24 (call/model.ts). One turn is therefore 20 to 80 Neurons.
// The Whisper estimate is added after every attempt, failed ones included (US-07.4).
//
// The audio is never stored. It exists as the request body and as one copy handed to Whisper.
// `audio_bytes` is a counter only (US-11.12, US-32.1).

import { DEFAULT_LIMITS, bound, stripControl } from '../../core';
import type { CallEvent, Result } from '../../core';
import type { CallResponse, ErrorCode } from '../../shared/api';
import type { AiError, Transcription } from '../ai';
import { mapWhisperLang } from '../ai-errors';
import { secondsToUtcMidnight, utcDay } from '../budget';
import { buildStepContext, seedFromRandom } from '../call/context';
import { drive } from '../call/drive';
import { finishCall, settleCall } from '../call/finalize';
import type { FinishOutcome } from '../call/finalize';
import { withCall } from '../call/load';
import type { LoadedCall } from '../call/load';
import { endKind } from '../call/end-kind';
import { addNeurons, markQuotaHit, readBudget } from '../db/usage';
import type { Deps } from '../env';
import { apiError, json } from '../http';
import { whisperNeurons } from '../neurons';
import type { ParsedRequest } from '../router';
import { validateTurnHeaders } from '../validate';

// The router's cap for one upload (US-14.1). 60 s of Opus is far below this.
export const MAX_UPLOAD_BYTES = 1_048_576;
// Server-side total per call, outside Haunt (US-14.3). A backstop for a lying X-Audio-Ms.
export const MAX_CALL_BYTES = 2_097_152;

// Single-upload limits that depend on the stored state (US-14.5, US-14.6).
const HAUNT_UPLOAD_MAX_MS = 20_000;
const NUMBER_UPLOAD_MAX_MS = 15_000;

// Whisper failing this many times in a row in one request counts as a Whisper outage.
const WHISPER_TRIES = 2;

// Thrown inside `withCall` so the lock is released and the row keeps its version. The
// caller can then send the same `seq` again with a shorter upload.
class TurnRefused extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

interface TurnValue {
  readonly outcome: FinishOutcome;
  readonly seq: number;
  readonly ended: boolean;
  readonly endKindValue: CallResponse['endKind'];
  readonly spentEnd: boolean;
  readonly actions: CallResponse['actions'];
}

interface Heard {
  readonly events: CallEvent[];
  readonly failures: number;
}

// One Whisper request. The estimate is added whatever the outcome.
async function transcribeOnce(
  deps: Deps,
  day: string,
  audio: Uint8Array,
  declaredMs: number,
): Promise<Result<Transcription, AiError>> {
  // A copy of exactly the uploaded bytes, not the whole underlying buffer.
  const answer = await deps.ai.transcribe(audio.slice().buffer);
  const reported = answer.ok ? (answer.value.durationMs ?? 0) : 0;
  await addNeurons(deps.db, day, whisperNeurons(Math.max(declaredMs, reported)));
  return answer;
}

// Whisper, with one retry for `unavailable`. Quota is not retried and marks the day.
async function listen(
  deps: Deps,
  day: string,
  audio: Uint8Array,
  declaredMs: number,
  inHaunt: boolean,
): Promise<Heard> {
  // In Haunt a spent day is ended by `hauntEndGuard`, which needs an event that does nothing.
  const spentEvent: CallEvent = inHaunt ? { tag: 'haunt_tick' } : { tag: 'budget_spent' };
  const silence: CallEvent = { tag: 'silence' };

  let failures = 0;
  for (let attempt = 0; attempt < WHISPER_TRIES; attempt += 1) {
    const answer = await transcribeOnce(deps, day, audio, declaredMs);
    if (answer.ok) {
      const text = bound(stripControl(answer.value.text), DEFAULT_LIMITS.maxTranscriptChars).trim();
      if (text === '') return { events: [silence], failures: 0 };
      const lang = answer.value.lang === null ? null : mapWhisperLang(answer.value.lang);
      return {
        events: [
          {
            tag: 'caller_turn',
            transcript: text,
            detectedLang: lang,
            audioMs: Math.max(declaredMs, answer.value.durationMs ?? 0),
          },
        ],
        failures: 0,
      };
    }
    if (answer.error === 'quota') {
      await markQuotaHit(deps.db, day);
      return { events: [spentEvent], failures: 0 };
    }
    failures += 1;
    if (answer.error !== 'unavailable') break;
  }

  // Event name only, no counts that could identify anything.
  deps.log('whisper_failed');
  return { events: [silence], failures };
}

function refuseOversizeUpload(call: LoadedCall, audioMs: number, bytes: number): void {
  const tag = call.state.tag;
  if (tag === 'haunt') {
    if (audioMs > HAUNT_UPLOAD_MAX_MS) throw new TurnRefused('audio_too_long');
    return;
  }
  if ((tag === 'ask_number' || tag === 'readback') && audioMs > NUMBER_UPLOAD_MAX_MS) {
    throw new TurnRefused('audio_too_long');
  }
  if (call.row.audio_bytes + bytes > MAX_CALL_BYTES) throw new TurnRefused('audio_too_long');
}

export async function handleCallTurn(req: ParsedRequest, deps: Deps): Promise<Response> {
  // 1. Headers. No D1 write and no AI call on a refusal.
  const headers = validateTurnHeaders(req.request.headers);
  if (!headers.ok) return apiError(headers.error);
  const { token, seq, audioMs } = headers.value;

  const audio = req.body;
  if (!(audio instanceof Uint8Array)) return apiError('bad_request');

  const nowMs = deps.now();
  const day = utcDay(nowMs);

  try {
    // 2. Lock, load, run, save.
    const done = await withCall<TurnValue>(deps, token, seq, async (call) => {
      // 3. Limits that need the stored state. A throw frees the lock and keeps the version.
      refuseOversizeUpload(call, audioMs, audio.byteLength);

      const storedHaunt = call.state.tag === 'haunt';
      const cmd = call.row.pending_cmd;
      const first: CallEvent[] = [];
      // 5. The owner's command goes first. The core ignores one that does not apply.
      if (cmd === 'haunt') first.push({ tag: 'owner_haunt' });
      if (cmd === 'stop') first.push({ tag: 'owner_stop' });
      const inHaunt = storedHaunt || cmd === 'haunt';

      // 4. The budget, read once. `low` does not skip: a call in progress may finish.
      const budget = await readBudget(deps.db, day);
      let failures = 0;
      if (budget.state === 'spent') {
        first.push(inHaunt ? { tag: 'haunt_tick' } : { tag: 'budget_spent' });
      } else {
        // 6 and 7. Whisper, then its estimate (added inside).
        const heard = await listen(deps, day, audio, audioMs, inHaunt);
        first.push(...heard.events);
        failures = heard.failures;
      }

      const ctx = buildStepContext(call.ctx, nowMs, seedFromRandom(deps.random));
      // 8. The core, the finish, and the save through `withCall`.
      const d = await drive(deps, call, ctx, first, { transcribeFailures: failures });
      // Haunt audio is not counted (US-14.6).
      const counted = storedHaunt ? 0 : audio.byteLength;
      const work = await finishCall(deps, call, d, { audioBytes: counted });

      const finish = d.finish;
      const value: TurnValue = {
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

    if (!done.ok) return apiError(done.error);

    const v = done.value;
    // The row is saved. Delete an empty call or hand classification to `waitUntil`.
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
  } catch (error) {
    if (error instanceof TurnRefused) return apiError(error.code);
    throw error;
  }
}
