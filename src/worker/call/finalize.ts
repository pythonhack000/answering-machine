// Finishing a call and classifying it (US-17.1 to 17.10, US-07.8, US-13.6, US-16.7, D2,
// worker-api design 6.7).
//
// `finishCall` runs inside `withCall` (load.ts). It writes nothing itself: it returns the
// `CallSave` that `withCall` stores with the compare-and-set, plus an outcome. `settleCall`
// is the step that has to follow the save, because a row cannot be deleted inside its own
// compare-and-set save, and because classification runs after the caller has the response.
// `classifyCall` turns a `classifying` row into a `done` row with a brief.
//
// The clock is `deps.now()`. This module never reads `Date.now()`.

import { DEFAULT_LIMITS, FIELD_BOUNDS, bound, buildBrief, parseClassifierOutput } from '../../core';
import type {
  CallFacts,
  CallState,
  Classification,
  ClassifierInput,
  Lang,
  ParseError,
  RepairHint,
  Result,
} from '../../core';
import { asE164 } from '../../core/phone/e164';
import { renderSay } from '../../shared/i18n';
import { resolvePage } from '../../shared/pages';
import type { PageId } from '../../shared/pages';
import type { AiError } from '../ai';
import { utcDay } from '../budget';
import { hmac } from '../crypto';
import { findByDevice, findByPhone, updateCaller } from '../db/callers';
import type { CallSave } from '../db/calls';
import { deleteCall } from '../db/calls';
import { parseRow } from '../db/rows';
import type { CallRow, CallerRow, StoredLine } from '../db/rows';
import { loadSettings } from '../db/settings';
import { addNeurons, markQuotaHit, readBudget } from '../db/usage';
import type { Deps } from '../env';
import { llamaNeurons } from '../neurons';
import { CLASSIFIER_OPTIONS, classifierMessages } from '../prompts';
import { classifierTurns } from './dialogue';
import type { Drive } from './drive';
import type { CallWork, LoadedCall } from './load';

export interface FinishOpts {
  readonly audioBytes?: number; // bytes of this request, default 0
}

export type FinishOutcome =
  | { readonly kind: 'live' } // the call goes on, nothing to settle
  | { readonly kind: 'empty'; readonly callId: string } // no caller turn: delete the row (D2)
  | { readonly kind: 'classify'; readonly callId: string; readonly useModel: boolean };

// One request plus one repair, never a third call (US-17.4).
const MAX_CLASSIFIER_CALLS = 2;

// ---------------------------------------------------------------------------
// finishCall
// ---------------------------------------------------------------------------

interface PhoneSave {
  readonly phoneE164: string | null;
  readonly phoneStatus: 'confirmed' | 'refused' | 'withheld';
  readonly phoneHash: Uint8Array | null;
}

// A number saved in this request replaces what the row holds. Otherwise the row is kept.
async function phoneSave(deps: Deps, row: CallRow, d: Drive): Promise<PhoneSave> {
  const value = d.phone.value;
  if (value === null) {
    return {
      phoneE164: row.phone_e164,
      phoneStatus: row.phone_status,
      phoneHash: row.phone_hash === null ? null : new Uint8Array(row.phone_hash),
    };
  }
  if (value === 'refused') return { phoneE164: null, phoneStatus: 'refused', phoneHash: null };
  // Without salts there is no hash and nothing else changes (US-31.1). Only the number
  // the caller confirmed is hashed (US-31.3).
  const phoneHash = deps.secrets === null ? null : await hmac(deps.secrets.phoneSalt, value);
  return { phoneE164: value, phoneStatus: 'confirmed', phoneHash };
}

// The state stored once the number is settled. A live state must carry the typed, heard and
// read-back numbers to the next request. After the caller confirms, the machine is in
// `closing` (or `ended`), and the confirmed number is kept only in `phone_e164` (US-32.3,
// design 11.5). The closing step does not read these fields, and the brief takes the number
// from `phone_e164`.
function storedState(d: Drive): CallState {
  if (d.state.tag !== 'ended' && d.state.tag !== 'closing') return d.state;
  return {
    ...d.state,
    data: { ...d.state.data, typedNumber: null, heardNumber: null, confirmedNumber: null },
  };
}

// The Haunt state of this request, else of the state it started in, else the row.
function hauntStartedAt(call: LoadedCall, d: Drive): number | null {
  if (d.state.tag === 'haunt') return d.state.startedAtMs;
  if (call.state.tag === 'haunt') return call.state.startedAtMs;
  return call.row.haunt_started_at;
}

export async function finishCall(
  deps: Deps,
  call: LoadedCall,
  d: Drive,
  opts: FinishOpts = {},
): Promise<CallWork<FinishOutcome>> {
  const phone = await phoneSave(deps, call.row, d);
  const finish = d.finish;
  const callerTurns = d.state.data.callerTurns;

  let status: CallSave['status'] = 'live';
  let outcome: FinishOutcome = { kind: 'live' };
  if (finish !== null) {
    if (callerTurns === 0) {
      // Nobody spoke, so there is no track (D2). settleCall deletes the row.
      status = 'done';
      outcome = { kind: 'empty', callId: call.row.id };
    } else {
      status = 'classifying';
      // The core asks for classification on a confirmed number or a hangup after the
      // caller spoke. budget_spent and rate_limited end with an UNCLASSIFIED brief (US-13.6).
      outcome = { kind: 'classify', callId: call.row.id, useModel: d.state.data.classifyEmitted };
    }
  }

  // Every end path (completed, hangup, sweep timeout) goes through here. The core can end
  // a haunted call with `hauntMs: null` (a hangup), which left the deck showing 0:00. Fill
  // it from the stored timestamps, clamped to [0, cap] like the core's own total.
  const endedAt = finish === null ? null : deps.now();
  const startedAt = hauntStartedAt(call, d);
  let hauntMs: number | null = null;
  if (finish !== null && endedAt !== null) {
    hauntMs = finish.hauntMs ?? call.row.haunt_ms;
    if (hauntMs === null && d.state.data.hauntEntered && startedAt !== null) {
      hauntMs = Math.min(DEFAULT_LIMITS.hauntCapMs, Math.max(0, endedAt - startedAt));
    }
  }

  const save: CallSave = {
    stateJson: JSON.stringify(storedState(d)),
    dialogueJson: JSON.stringify(d.lines),
    flagsJson: JSON.stringify([...d.flags]),
    metaJson: JSON.stringify(d.meta),
    phoneE164: phone.phoneE164,
    phoneStatus: phone.phoneStatus,
    phoneHash: phone.phoneHash,
    haunted: d.state.data.hauntEntered,
    hauntStartedAt: startedAt,
    hauntMs,
    modelCalls: d.modelCalls,
    hauntModelCalls: d.hauntModelCalls,
    audioBytes: opts.audioBytes ?? 0,
    // The route fed the pending command before the caller's event, so it is spent.
    pendingCmd: null,
    status,
    tokenHash: finish === null ? call.tokenHash : null,
    endedAt,
    // The Worker's real cause wins over the core's reason (US-16.7).
    endReason: finish === null ? null : (d.endOverride ?? finish.reason),
    urgent: finish === null ? call.row.urgent !== 0 : finish.urgent,
  };
  return { save, value: outcome };
}

// ---------------------------------------------------------------------------
// settleCall
// ---------------------------------------------------------------------------

export async function settleCall(deps: Deps, outcome: FinishOutcome): Promise<void> {
  switch (outcome.kind) {
    case 'live':
      return;
    case 'empty':
      await deleteCall(deps.db, outcome.callId);
      return;
    case 'classify': {
      // The caller does not wait for the model (US-17.3). A failure leaves the row
      // `classifying`, and the sweep gives it an UNCLASSIFIED brief (design 6.8).
      const work = classifyCall(deps, outcome.callId, { useModel: outcome.useModel }).then(
        () => undefined,
        () => {
          deps.log('classify_failed');
        },
      );
      deps.waitUntil(work);
      return;
    }
    default: {
      const unreachable: never = outcome;
      void unreachable;
    }
  }
}

// ---------------------------------------------------------------------------
// classifyCall
// ---------------------------------------------------------------------------

// The stored lines as one text for the brief. The text was scrubbed when it was written (D6).
function transcriptOf(lines: readonly StoredLine[], page: PageId): string {
  const out: string[] = [];
  for (const line of lines) {
    const text = line.r === 'c' ? line.t : renderSay(line.say, line.say.lang, page);
    if (text !== '') out.push(`${line.r === 'c' ? 'CALLER' : 'MACHINE'}: ${text}`);
  }
  return bound(out.join('\n'), FIELD_BOUNDS.briefTranscript);
}

// One classifier call. The estimate is added after every call, failed ones too (US-07.4).
async function askClassifier(
  deps: Deps,
  day: string,
  input: ClassifierInput,
): Promise<Result<string, AiError>> {
  // Neurons: about 53 per call (1 500 in, 200 out), up to about 80 with an 8 000 character
  // dialogue. A repair adds the same again (neurons.ts).
  const messages = classifierMessages(input);
  const answer = await deps.ai.chat(messages, CLASSIFIER_OPTIONS);
  const inChars = messages.reduce((sum, m) => sum + m.content.length, 0);
  await addNeurons(deps.db, day, llamaNeurons(inChars, answer.ok ? answer.value.length : 0));
  if (!answer.ok && answer.error === 'quota') await markQuotaHit(deps.db, day);
  return answer;
}

// One request, then at most one repair after a parse error. An unavailable or quota answer
// gives up at once: a repair would not help and could cost more Neurons.
async function runClassifier(
  deps: Deps,
  day: string,
  base: Omit<ClassifierInput, 'repair'>,
  ownerLang: Lang,
): Promise<Result<Classification, ParseError> | 'failed_twice'> {
  let repair: RepairHint | null = null;
  for (let attempt = 0; attempt < MAX_CLASSIFIER_CALLS; attempt += 1) {
    const answer = await askClassifier(deps, day, { ...base, repair });
    if (!answer.ok) return 'failed_twice';
    const parsed = parseClassifierOutput(answer.value, ownerLang);
    if (parsed.ok) return parsed;
    // Code and field only. The rejected text is never sent back.
    repair = { code: parsed.error.code, field: 'field' in parsed.error ? parsed.error.field : null };
  }
  return 'failed_twice';
}

// By the stored number hash first, then by the device hash. Read only.
async function matchCaller(db: D1Database, row: CallRow): Promise<CallerRow | null> {
  if (row.phone_hash !== null) {
    const byNumber = await findByPhone(db, new Uint8Array(row.phone_hash));
    if (byNumber !== null) return byNumber;
  }
  if (row.device_hash !== null) return findByDevice(db, new Uint8Array(row.device_hash));
  return null;
}

// When a snoozed caller's track becomes visible (US-22.4). Until cleared holds it for good.
function notifyAfter(caller: CallerRow | null, nowMs: number): number | null {
  if (caller === null || caller.rule !== 'not_now') return null;
  if (caller.snooze_until === null) return Number.MAX_SAFE_INTEGER;
  return caller.snooze_until > nowMs ? caller.snooze_until : null;
}

export async function classifyCall(
  deps: Deps,
  callId: string,
  opts: { readonly useModel?: boolean } = {},
): Promise<'done' | 'skipped'> {
  const row = await deps.db
    .prepare('SELECT * FROM calls WHERE id = ?')
    .bind(callId)
    .first<CallRow>();
  // Any other row, or none, does nothing, so a second run makes no model call.
  if (row === null || row.status !== 'classifying') return 'skipped';

  const nowMs = deps.now();
  const day = utcDay(nowMs);
  // The brief is written in the owner's language of now, not of the call start (US-17.1).
  const ownerLang: Lang = (await loadSettings(deps.db))?.ownerLang ?? 'en';
  const parsedRow = parseRow(row, ownerLang);
  const page = resolvePage(row.page);

  const facts: CallFacts = {
    confirmedNumber: row.phone_status === 'confirmed' && row.phone_e164 !== null ? asE164(row.phone_e164) : null,
    numberRefused: row.phone_status === 'refused',
    callerLang: row.caller_lang,
    haunted: row.haunted !== 0,
    hauntMs: row.haunt_ms,
    claimedRealWhileHaunted: parsedRow.flags.includes('caller_said_real_while_haunted'),
    quietHours: parsedRow.ctx?.quietHours ?? false,
    transcript: transcriptOf(parsedRow.lines, page),
    source: row.source,
  };

  // Budget `low` does not skip: a call in progress may finish (US-07.6).
  const budget = await readBudget(deps.db, day);
  const skipModel = opts.useModel === false || budget.state === 'spent';
  const parsed: Result<Classification, ParseError> | 'failed_twice' = skipModel
    ? 'failed_twice'
    : await runClassifier(
        deps,
        day,
        {
          ownerLang,
          callerLang: row.caller_lang,
          turns: classifierTurns(parsedRow.lines, page),
          // Status only. The model never receives the number.
          numberStatus: row.phone_status,
          transcriptMayHaveErrors: row.caller_lang === 'tg',
          page: { from: page },
        },
        ownerLang,
      );

  // Exactly the core's brief. The Worker adds no field and never lets the model touch rules.
  const brief = buildBrief(parsed, facts, ownerLang);
  const caller = await matchCaller(deps.db, row);

  const result = await deps.db
    .prepare(
      `UPDATE calls
          SET brief_json = ?1, kind = ?2, confidence = ?3, status = 'done',
              caller_id = ?4, notify_after = ?5
        WHERE id = ?6 AND status = 'classifying'`,
    )
    .bind(
      JSON.stringify(brief),
      brief.kind,
      brief.confidence,
      caller === null ? null : caller.id,
      notifyAfter(caller, nowMs),
      callId,
    )
    .run();
  // The row was deleted or settled by someone else while the model ran.
  if (result.meta.changes !== 1) return 'skipped';

  if (caller !== null) await updateCaller(deps.db, caller.id, { lastSeenAt: nowMs });
  return 'done';
}
