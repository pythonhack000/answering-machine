// Invariants checked on one machine trace (design 8.3, 8.4).
//
// Test-only. `checkTrace` covers the properties of P-M1 to P-M20 and P-H1 to P-H8 that
// can be decided from a single trace, so one generator feeds every machine property.
// It does not import `step.ts`: the step function stays a parameter of `runEvents`.
// Properties that compare two runs (P-M3 determinism, P-M14 classifier independence)
// and the ones about `hauntElapsedMs` or `pickStall` on their own are tested elsewhere.
//
// `checkTrace` collects every violation and throws one Error that names the step, the
// event and the rule, so a failing property shows what broke without a debugger.

import { normalisePhone } from '../../../src/core/phone/normalise';
import { E164_PATTERN } from '../../../src/core/phone/e164';
import type { Effect } from '../../../src/core/machine/effects';
import type { CallState } from '../../../src/core/machine/state';
import { filterHauntOutput } from '../../../src/core/text/haunt-filter';
import { shapeTurn } from '../../../src/core/text/shape-turn';
import type { FallbackKey, TemplateKey } from '../../../src/core/types';
import type { Trace, TraceStep } from './run';

const LANGS: readonly string[] = ['en', 'ru', 'tg'];
const FALLBACK_ORDER: readonly FallbackKey[] = ['ask_who', 'ask_reason', 'ask_more'];

// A record keyed by the tag union: adding a state tag without listing it here is a
// type error, so the "state stays in the declared union" check cannot go stale.
const STATE_TAGS: Record<CallState['tag'], true> = {
  idle: true,
  greeting: true,
  listening: true,
  thinking: true,
  asking: true,
  ask_number: true,
  readback: true,
  keypad: true,
  closing: true,
  haunt: true,
  ended: true,
};

// Keys the machine may speak as a template while in screening. None names a verdict,
// a snooze or a block, except `snoozed` and `not_taking_calls` (US-07, US-11.1).
const SCREENING_KEYS: readonly TemplateKey[] = [
  'greeting',
  'didnt_catch',
  'ask_who',
  'ask_reason',
  'ask_more',
  'ask_number',
  'readback',
  'readback_retry',
  'closing',
  'not_secrets',
  'i_am_machine',
  'cant_answer',
  'emergency',
  'snoozed',
  'heard_before',
  'haunt_drop',
  'haunt_end',
  'out_of_tape',
  'not_taking_calls',
];

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// Strict structural equality. A key whose value is `undefined` counts as a key, so a
// state with an `undefined` field does not equal its JSON round trip (US-06.2).
function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  if (isRecord(a) && isRecord(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function isSpeak(e: Effect): e is Extract<Effect, { tag: 'speak' }> {
  return e.tag === 'speak';
}

function templateKeys(effects: readonly Effect[]): TemplateKey[] {
  const keys: TemplateKey[] = [];
  for (const e of effects) {
    if (e.tag === 'speak' && e.say.kind === 'template') keys.push(e.say.key);
  }
  return keys;
}

function isFinish(e: Effect | undefined): e is Extract<Effect, { tag: 'finish' }> {
  return e !== undefined && e.tag === 'finish';
}

function isTemplate(e: Effect, key: TemplateKey): boolean {
  return e.tag === 'speak' && e.say.kind === 'template' && e.say.key === key;
}

// True when `tags` appear in `effects` in this order, not necessarily next to each other.
function hasInOrder(effects: readonly Effect[], preds: readonly ((e: Effect) => boolean)[]): boolean {
  let at = 0;
  for (const e of effects) {
    const p = preds[at];
    if (p === undefined) break;
    if (p(e)) at += 1;
  }
  return at === preds.length;
}

function elapsedCapped(startedAtMs: number, nowMs: number, capMs: number): number {
  return Math.min(capMs, Math.max(0, nowMs - startedAtMs));
}

const NUMBER_STATES: readonly CallState['tag'][] = ['ask_number', 'readback', 'keypad'];
const EARLY_STATES: readonly CallState['tag'][] = ['idle', 'greeting', 'listening', 'thinking', 'asking'];
const HAUNT_ENTRY_STATES: readonly CallState['tag'][] = [
  'listening',
  'thinking',
  'asking',
  'ask_number',
  'readback',
  'keypad',
];

export function checkTrace(trace: Trace): void {
  const problems: string[] = [];
  const bad = (step: TraceStep, rule: string, detail: string): void => {
    problems.push(`step ${step.index} (${step.event.tag}, ${step.before.tag} -> ${step.after.tag}): ${rule}: ${detail}`);
  };

  // Run-wide counters. They start from the state the trace began in, so a trace that
  // starts from a built state (stateAt) is still judged fairly.
  const first = trace[0];
  let classifyCount = first?.before.data.classifyEmitted === true ? 1 : 0;
  let saveCount = 0;
  let finishCount = 0;
  let notSecretsCount = first?.before.data.said.notSecrets === true ? 1 : 0;
  let emergencyCount = first?.before.data.said.emergency === true ? 1 : 0;
  let heardBeforeCount = first?.before.data.said.heardBefore === true ? 1 : 0;
  let snoozedCount = first?.before.data.said.snoozed === true ? 1 : 0;
  const fallbackSpoken = new Set<string>(first?.before.data.fallbacksUsed ?? []);
  let aiStopped = first?.before.data.aiOff === true;
  let sawFirstSpeak = first !== undefined && first.before.tag !== 'idle';
  let endedSeen = first?.before.tag === 'ended';

  for (const step of trace) {
    const { before, after, event, ctx, effects } = step;
    const bd = before.data;
    const ad = after.data;
    const limits = ctx.limits;
    const questionCeiling = limits.questionCap + limits.hauntDropExtraQuestions;
    const speaks = effects.filter(isSpeak);

    // P-M1 total: a declared state and an array of effects.
    if (!Object.prototype.hasOwnProperty.call(STATE_TAGS, after.tag)) {
      bad(step, 'P-M1', `state tag "${String(after.tag)}" is not in the union`);
      continue;
    }
    if (!Array.isArray(effects)) {
      bad(step, 'P-M1', 'effects is not an array');
      continue;
    }

    // P-M2 serialisable: plain data, no undefined, no functions, no NaN.
    if (!deepEqual(JSON.parse(JSON.stringify(after)), after)) {
      bad(step, 'P-M2', 'state does not survive a JSON round trip');
    }
    if (!deepEqual(JSON.parse(JSON.stringify(effects)), effects)) {
      bad(step, 'P-M2', 'effects do not survive a JSON round trip');
    }

    // P-M4 terminal stays terminal (G0).
    if (before.tag === 'ended') {
      if (!deepEqual(after, before) || effects.length !== 0) {
        bad(step, 'P-M4', 'ended state changed or produced effects');
      }
      continue;
    }

    // Counters and flags only move one way, and stay in range.
    if (ad.questionsAsked < bd.questionsAsked) bad(step, 'P-M5', 'questionsAsked went down');
    if (ad.audioMs < bd.audioMs) bad(step, 'P-M6', 'audioMs went down');
    if (ad.callerTurns < bd.callerTurns) bad(step, 'counters', 'callerTurns went down');
    if (ad.hauntMs < bd.hauntMs) bad(step, 'counters', 'hauntMs went down');
    if (bd.aiOff && !ad.aiOff) bad(step, 'counters', 'aiOff was cleared');
    if (bd.hauntEntered && !ad.hauntEntered) bad(step, 'counters', 'hauntEntered was cleared');
    if (bd.classifyEmitted && !ad.classifyEmitted) bad(step, 'P-M11', 'classifyEmitted was cleared');
    if (
      (bd.said.notSecrets && !ad.said.notSecrets) ||
      (bd.said.emergency && !ad.said.emergency) ||
      (bd.said.heardBefore && !ad.said.heardBefore) ||
      (bd.said.snoozed && !ad.said.snoozed)
    ) {
      bad(step, 'said', 'a said flag was cleared');
    }
    for (const f of bd.flags) {
      if (!ad.flags.includes(f)) bad(step, 'flags', `flag ${f} was removed`);
    }
    if (new Set(ad.flags).size !== ad.flags.length) bad(step, 'flags', 'flags hold a duplicate');
    if (!Number.isInteger(ad.questionsAsked) || ad.questionsAsked < 0) {
      bad(step, 'P-M5', `questionsAsked is ${String(ad.questionsAsked)}`);
    }
    // P-M5 question cap.
    if (ad.questionsAsked > questionCeiling) {
      bad(step, 'P-M5', `questionsAsked ${ad.questionsAsked} is above ${questionCeiling}`);
    }
    // P-M7 retries.
    if (ad.readbackRetries > limits.readbackRetries) bad(step, 'P-M7', 'readbackRetries above the limit');
    if (ad.numberParseFailures > 2) bad(step, 'P-M7', 'numberParseFailures above 2');
    if (ad.silenceInTurn > 1 || ad.invalidInTurn > 1) bad(step, 'counters', 'silence or invalid counter above 1');
    if (!Number.isFinite(ad.audioMs) || ad.audioMs < 0) bad(step, 'P-M6', 'audioMs is not a finite number >= 0');

    // P-M5: counted speaks match the change in questionsAsked.
    const counted = speaks.filter((s) => s.counted).length;
    if (ad.questionsAsked - bd.questionsAsked !== counted) {
      bad(step, 'P-M5', `questionsAsked grew by ${ad.questionsAsked - bd.questionsAsked} but ${counted} counted speak(s)`);
    }
    for (const s of speaks) {
      // A counted line is a follow-up question: a generated line, a fallback, or one of
      // the two fixed intent answers. Never the number question or anything else.
      if (s.counted) {
        const ok =
          s.say.kind === 'generated' ||
          (s.say.kind === 'template' &&
            (s.say.key === 'ask_who' ||
              s.say.key === 'ask_reason' ||
              s.say.key === 'ask_more' ||
              s.say.key === 'i_am_machine' ||
              s.say.key === 'cant_answer'));
        if (!ok) bad(step, 'P-M5', 'a counted speak is not a follow-up question');
      }
      if (!LANGS.includes(s.say.lang)) bad(step, 'speak', `unknown lang ${String(s.say.lang)}`);
    }

    // P-M6 audio cap: once the cap is reached no more follow-up questions are asked.
    if (ad.audioMs >= limits.audioCapMs && before.tag !== 'haunt') {
      if (counted > 0) bad(step, 'P-M6', 'counted speak after the audio cap');
      if (effects.some((e) => e.tag === 'ask_model' && e.kind === 'question')) {
        bad(step, 'P-M6', 'ask_model(question) after the audio cap');
      }
    }
    // A question request needs budget left.
    for (const e of effects) {
      if (e.tag === 'ask_model' && e.kind === 'question') {
        if (bd.questionsAsked >= questionCeiling) bad(step, 'P-M5', 'ask_model(question) with no question budget');
        if (!Number.isInteger(e.questionsLeft) || e.questionsLeft < 0 || e.questionsLeft > questionCeiling) {
          bad(step, 'P-M5', `questionsLeft ${e.questionsLeft} out of range`);
        }
      }
    }
    // Caller audio in Haunt is not added to the screening total (D4).
    if (before.tag === 'haunt' && ad.audioMs !== bd.audioMs) bad(step, 'D4', 'audioMs changed in haunt');

    // P-M8 saved number is valid, 'refused' or absent, and at most one per run.
    for (const e of effects) {
      if (e.tag !== 'save_number') continue;
      saveCount += 1;
      if (e.value !== 'refused' && !E164_PATTERN.test(e.value)) {
        bad(step, 'P-M8', `save_number value ${String(e.value)} is not E.164 or refused`);
      }
      if (e.value === 'refused') {
        if (before.tag !== 'ask_number' && before.tag !== 'keypad') bad(step, 'P-M8', 'refusal saved outside ask_number or keypad');
        if (!ad.numberRefused) bad(step, 'P-M8', 'save_number refused but numberRefused is false');
        if (!effects.some((x) => x.tag === 'flag_track' && x.reason === 'number_refused')) {
          bad(step, 'P-M8', 'refusal without flag_track number_refused');
        }
      } else {
        // P-M9: a confirmed number is exactly the candidate that was read back.
        if (before.tag !== 'readback') bad(step, 'P-M9', 'a number was saved outside readback');
        else if (before.candidate !== e.value) bad(step, 'P-M9', 'saved number differs from the read-back candidate');
        if (ad.confirmedNumber !== e.value) bad(step, 'P-M8', 'confirmedNumber differs from the saved number');
      }
      if (after.tag !== 'closing') bad(step, 'P-M8', 'save_number did not lead to closing');
    }
    if (saveCount > 1) bad(step, 'P-M8', 'more than one save_number in the run');
    if (ad.confirmedNumber !== null && !E164_PATTERN.test(ad.confirmedNumber)) {
      bad(step, 'P-M8', 'confirmedNumber is not E.164');
    }

    // P-M9 typed digits win.
    if (event.tag === 'digits_typed') {
      const n = normalisePhone(event.digits, bd.lang, ctx.numberConfig);
      if (NUMBER_STATES.includes(before.tag)) {
        if (n !== null) {
          if (after.tag !== 'readback' || after.candidate !== n) {
            bad(step, 'P-M9', 'a valid typed number did not become the read-back candidate');
          }
          if (ad.typedNumber !== n) bad(step, 'P-M9', 'typedNumber was not stored');
          const changed = before.tag !== 'readback' || before.candidate !== n;
          if (changed && !effects.some((e) => e.tag === 'readback' && e.number === n)) {
            bad(step, 'P-M9', 'no readback effect for the typed number');
          }
        } else {
          if (after.tag !== 'keypad') bad(step, 'US-09.10', 'invalid digits did not leave the machine in keypad');
          if (!effects.some((e) => e.tag === 'show_keypad')) bad(step, 'US-09.10', 'invalid digits without show_keypad');
          if (saveCount > 0 && effects.some((e) => e.tag === 'save_number')) bad(step, 'US-09.10', 'save_number on invalid digits');
        }
      } else if (EARLY_STATES.includes(before.tag)) {
        if (effects.length !== 0 || after.tag !== before.tag) bad(step, 'US-09.9', 'early digits changed state or emitted effects');
        if (n !== null && ad.typedNumber !== n) bad(step, 'US-09.9', 'early valid digits were not stored');
        if (n === null && ad.typedNumber !== bd.typedNumber) bad(step, 'US-09.9', 'invalid early digits were stored');
      } else if (
        before.tag === 'haunt' &&
        ctx.nowMs - before.startedAtMs >= limits.hauntCapMs
      ) {
        // Guard G4 runs first on every Haunt event, so a typed number at or past the cap
        // ends the call. The P-H3 check below judges the ending itself.
        if (after.tag !== 'ended' || after.reason !== 'haunt_cap') {
          bad(step, 'US-09.9', 'digits_typed in haunt at the cap did not end with haunt_cap');
        }
      } else if (!deepEqual(after, before) || effects.length !== 0) {
        // closing, haunt: a real number never reaches Haunt (US-12.6).
        bad(step, 'US-09.9', `digits_typed in ${before.tag} changed state or emitted effects`);
      }
    } else {
      // P-M9/P-M16: a number enters the data only through typed digits or, for a voice
      // number, through a caller turn in ask_number.
      if (ad.typedNumber !== bd.typedNumber && ad.typedNumber !== null) {
        bad(step, 'P-M9', 'typedNumber was set by an event that is not digits_typed');
      }
      if (ad.heardNumber !== bd.heardNumber && ad.heardNumber !== null) {
        if (before.tag !== 'ask_number') bad(step, 'P-M16', 'heardNumber was set outside ask_number');
      }
    }
    // A typed number is the one that is read back (US-04.1, US-09.9).
    if (after.tag === 'readback' && ad.typedNumber !== null && after.candidate !== ad.typedNumber) {
      bad(step, 'P-M9', 'candidate differs from the typed number');
    }
    // P-M9: in keypad a transcript never overrides a typed number.
    if (before.tag === 'keypad' && event.tag === 'caller_turn') {
      if (after.tag !== 'keypad' && after.tag !== 'closing') bad(step, 'US-09.11', 'caller_turn in keypad changed to ' + after.tag);
      if (ad.typedNumber !== bd.typedNumber) bad(step, 'US-09.11', 'caller_turn in keypad changed typedNumber');
    }

    // readback effect and state agree.
    for (const e of effects) {
      if (e.tag === 'readback') {
        if (after.tag !== 'readback' || after.candidate !== e.number) bad(step, 'readback', 'readback effect without matching state');
        if (!E164_PATTERN.test(e.number)) bad(step, 'readback', 'readback of a non-E.164 value');
      }
    }
    if (before.tag === 'readback' && event.tag === 'confirm_no' && bd.readbackRetries === 1 && after.tag !== 'keypad') {
      bad(step, 'US-09.7', 'second confirm_no did not go to keypad');
    }
    if (before.tag === 'readback' && event.tag === 'confirm_no' && bd.readbackRetries === 0) {
      if (after.tag !== 'ask_number' || ad.readbackRetries !== 1) bad(step, 'US-09.6', 'first confirm_no did not go back to ask_number');
    }

    // P-M10 the number question is spoken only on entering ask_number.
    for (const e of effects) {
      if (isTemplate(e, 'ask_number') && (after.tag !== 'ask_number' || before.tag === 'ask_number')) {
        bad(step, 'P-M10', 'ask_number spoken outside the entry to the ask_number state');
      }
    }
    if (after.tag === 'ask_number' && before.tag !== 'ask_number') {
      // A re-entry from readback after a first "no" says readback_retry instead
      // (US-09.6, design 5.4). Every other entry says ask_number.
      const line = before.tag === 'readback' ? 'readback_retry' : 'ask_number';
      const ordered = hasInOrder(effects, [
        (e) => isTemplate(e, line),
        (e) => e.tag === 'listen',
        (e) => e.tag === 'show_keypad',
      ]);
      if (!ordered) bad(step, 'US-09.1', `entry to ask_number lacks speak ${line}, listen, show_keypad in order`);
    }

    // P-M11 classify and finish.
    const classifyHere = effects.filter((e) => e.tag === 'classify').length;
    classifyCount += classifyHere;
    if (classifyCount > 1) bad(step, 'P-M11', 'classify emitted more than once in the run');
    if (classifyHere > 1) bad(step, 'P-M11', 'classify twice in one step');
    if (classifyHere === 1 && !ad.classifyEmitted) bad(step, 'P-M11', 'classify emitted but classifyEmitted is false');
    if (classifyHere === 1 && bd.classifyEmitted) bad(step, 'P-M11', 'classify emitted again after classifyEmitted');
    const finishes = effects.filter(isFinish);
    finishCount += finishes.length;
    if (after.tag === 'ended') {
      if (finishes.length !== 1) bad(step, 'P-M11', `${finishes.length} finish effects on the way to ended`);
      const last = effects[effects.length - 1];
      if (last === undefined || last.tag !== 'finish') bad(step, 'P-M11', 'finish is not the last effect');
      else {
        if (last.reason !== after.reason) bad(step, 'P-M11', 'finish reason differs from the ended reason');
        if (last.hauntMs !== null && (last.hauntMs < 0 || last.hauntMs > limits.hauntCapMs)) {
          bad(step, 'P-H3', `finish.hauntMs ${last.hauntMs} out of [0, cap]`);
        }
        // P-M19 / D13: urgent only when flagged urgent and not in quiet hours.
        if (last.urgent && (ctx.quietHours || ad.quietHours)) bad(step, 'P-M19', 'finish.urgent in quiet hours');
        if (last.urgent && !ad.flags.includes('urgent')) bad(step, 'D13', 'finish.urgent without an urgent flag');
      }
      endedSeen = true;
    } else if (finishes.length !== 0) {
      bad(step, 'P-M11', 'finish emitted without ending the call');
    }
    if (after.tag === 'ended') {
      // Nothing that waits for the caller once the call is over.
      for (const e of effects) {
        if (e.tag === 'listen' || e.tag === 'ask_model' || e.tag === 'show_keypad' || e.tag === 'readback') {
          bad(step, 'P-M11', `${e.tag} emitted on the way to ended`);
        }
      }
    }

    // Global guards G1 to G5 (design 5.2).
    if (event.tag === 'hangup') {
      if (after.tag !== 'ended') bad(step, 'G1', 'hangup did not end the call');
      else {
        const wantReason = bd.callerTurns >= 1 ? 'hangup' : 'no_message';
        if (after.reason !== wantReason) bad(step, 'G1', `reason ${after.reason}, wanted ${wantReason}`);
        if (speaks.length !== 0) bad(step, 'US-10.2', 'speak after hangup');
        const wantClassify = bd.callerTurns >= 1 && !bd.classifyEmitted;
        if ((classifyHere === 1) !== wantClassify) bad(step, 'US-10.2', 'classify after hangup does not match callerTurns');
        if (before.tag === 'haunt') {
          // Total time in Haunt: earlier stints (kept in data.hauntMs by a drop-back) plus this one.
          const want = Math.min(limits.hauntCapMs, bd.hauntMs + elapsedCapped(before.startedAtMs, ctx.nowMs, limits.hauntCapMs));
          const fin = finishes[0];
          if (fin === undefined || fin.hauntMs !== want) bad(step, 'P-H4', 'hangup in haunt reports the wrong hauntMs');
        }
      }
    }
    if (event.tag === 'budget_spent' && before.tag !== 'haunt') {
      if (after.tag !== 'ended' || after.reason !== 'budget_spent') bad(step, 'G2', 'budget_spent did not end the call');
      if (!(effects.length === 2 && isTemplate(effects[0] as Effect, 'out_of_tape'))) bad(step, 'G2', 'budget_spent effects are not [speak out_of_tape, finish]');
    }
    if (event.tag === 'rate_limited' && before.tag !== 'haunt') {
      if (after.tag !== 'ended' || after.reason !== 'rate_limited') bad(step, 'G3', 'rate_limited did not end the call');
      if (speaks.length !== 0) bad(step, 'G3', 'rate_limited is not silent');
    }
    if (event.tag === 'owner_stop' && before.tag !== 'haunt') {
      if (!deepEqual(after, before) || effects.length !== 0) bad(step, 'G5', 'owner_stop outside haunt did something');
    }

    // P-M12 greeting first, and the not-taking-calls path.
    if (!sawFirstSpeak && speaks.length > 0) {
      sawFirstSpeak = true;
      const s = speaks[0];
      if (s !== undefined && s.say.kind !== 'template' && s.say.kind !== 'personal') {
        bad(step, 'P-M12', `first speak is ${s.say.kind}, not a template or the owner's line`);
      }
    }
    if (before.tag === 'idle' && event.tag === 'start' && (ctx.rule === 'ignore' || ctx.rule === 'never')) {
      const okShape =
        after.tag === 'ended' &&
        after.reason === 'not_taking_calls' &&
        effects.length === 2 &&
        isTemplate(effects[0] as Effect, 'not_taking_calls') &&
        effects[1]?.tag === 'finish';
      if (!okShape) bad(step, 'P-M12', 'ignore or never did not produce [speak not_taking_calls, finish]');
    }
    if (templateKeys(effects).includes('not_taking_calls') && !(before.tag === 'idle' && (ctx.rule === 'ignore' || ctx.rule === 'never'))) {
      bad(step, 'P-M12', 'not_taking_calls spoken for a caller who is not ignored');
    }
    if (before.tag === 'idle' && event.tag !== 'start' && (after.tag !== 'idle' || effects.length !== 0)) {
      bad(step, 'P-M12', 'idle moved on an event other than start');
    }

    // P-M13 no verdict: only known keys, and the snooze line only for not_now.
    for (const key of templateKeys(effects)) {
      if (!SCREENING_KEYS.includes(key)) bad(step, 'P-M13', `unknown template key ${String(key)}`);
      if (key === 'snoozed') {
        snoozedCount += 1;
        if (ctx.rule !== 'not_now') bad(step, 'P-M13', 'snoozed spoken when the rule is not not_now');
      }
      if (key === 'haunt_end' && before.tag !== 'haunt') bad(step, 'P-M13', 'haunt_end spoken outside haunt');
      if (key === 'haunt_drop' && before.tag !== 'haunt') bad(step, 'P-M13', 'haunt_drop spoken outside haunt');
      if (key === 'out_of_tape' && event.tag !== 'budget_spent') bad(step, 'P-M13', 'out_of_tape without budget_spent');
    }
    if (snoozedCount > 1) bad(step, 'P-M13', 'snoozed spoken more than once');
    // Generated and stall lines have one home each.
    for (const s of speaks) {
      if (s.say.kind === 'stall' && before.tag !== 'haunt' && after.tag !== 'haunt') {
        bad(step, 'US-12.5', 'stall line outside haunt');
      }
      if (s.say.kind === 'generated' && before.tag !== 'thinking' && before.tag !== 'haunt') {
        bad(step, 'US-08', 'generated line not produced from thinking or haunt');
      }
      if (s.say.kind === 'generated') {
        if (before.tag === 'thinking') {
          if (shapeTurn(s.say.text, limits.screeningTurnMaxWords) !== s.say.text) {
            bad(step, 'US-08.14', 'generated screening line is not shapeTurn-clean');
          }
        } else {
          // P-H11
          if (shapeTurn(s.say.text, limits.hauntTurnMaxWords) !== s.say.text) {
            bad(step, 'P-H11', 'generated Haunt line is not shapeTurn-clean');
          }
          if (filterHauntOutput(s.say.text) === null) bad(step, 'P-H11', 'generated Haunt line fails filterHauntOutput');
        }
      }
      if (s.say.kind === 'stall') {
        if (!Number.isInteger(s.say.index) || s.say.index < 0 || s.say.index >= limits.stallCount) {
          bad(step, 'P-H9', `stall index ${s.say.index} out of range`);
        }
        if (before.tag === 'haunt' && before.lastStall !== null && s.say.index === before.lastStall && limits.stallCount > 1) {
          bad(step, 'P-H9', 'stall index repeats the last one');
        }
        if (after.tag === 'haunt' && after.lastStall !== s.say.index) bad(step, 'P-H9', 'lastStall not updated');
      }
    }

    // P-M15 out of tape: no model call once the AI is off.
    if (event.tag === 'budget_spent' || event.tag === 'rate_limited') aiStopped = true;
    if (aiStopped && effects.some((e) => e.tag === 'ask_model')) {
      bad(step, 'P-M15', 'ask_model after budget_spent or rate_limited');
    }
    if (aiStopped && before.tag === 'haunt' && !ad.aiOff && after.tag === 'haunt') {
      bad(step, 'D6', 'haunt did not set aiOff after budget_spent or rate_limited');
    }

    // P-M16 not_secrets once, and only while the caller is still answering questions.
    if (templateKeys(effects).includes('not_secrets')) {
      notSecretsCount += 1;
      if (before.tag !== 'listening' && before.tag !== 'asking') bad(step, 'P-M16', `not_secrets spoken in ${before.tag}`);
    }
    if (notSecretsCount > 1) bad(step, 'P-M16', 'not_secrets spoken more than once');

    // P-M17 fallbacks: fixed order, never repeated, never the number question.
    for (const key of templateKeys(effects)) {
      if (key === 'ask_who' || key === 'ask_reason' || key === 'ask_more') {
        if (fallbackSpoken.has(key)) bad(step, 'P-M17', `fallback ${key} repeated`);
        fallbackSpoken.add(key);
      }
    }
    if (ad.fallbacksUsed.length < bd.fallbacksUsed.length || !bd.fallbacksUsed.every((k, i) => ad.fallbacksUsed[i] === k)) {
      bad(step, 'P-M17', 'fallbacksUsed is not append-only');
    }
    if (!ad.fallbacksUsed.every((k, i) => FALLBACK_ORDER[i] === k)) bad(step, 'P-M17', 'fallbacksUsed is out of order');

    // P-M18 emergency once, with the urgent flag in the same step.
    if (templateKeys(effects).includes('emergency')) {
      emergencyCount += 1;
      if (!effects.some((e) => e.tag === 'flag_track' && e.reason === 'urgent')) bad(step, 'P-M18', 'emergency without flag_track urgent');
    }
    if (emergencyCount > 1) bad(step, 'P-M18', 'emergency spoken more than once');

    // flag_track effects match the stored flags.
    for (const e of effects) {
      if (e.tag === 'flag_track' && !ad.flags.includes(e.reason)) bad(step, 'flags', `flag_track ${e.reason} not stored`);
    }

    // P-M20 heard_before: once, device match only, first step only, never in or after Haunt.
    if (templateKeys(effects).includes('heard_before')) {
      heardBeforeCount += 1;
      if (!ctx.deviceFlaggedScam) bad(step, 'P-M20', 'heard_before without a flagged device');
      if (before.tag !== 'idle') bad(step, 'P-M20', 'heard_before after the first step');
      if (bd.hauntDropped || before.tag === 'haunt') bad(step, 'P-M20', 'heard_before in or after Haunt');
    }
    if (heardBeforeCount > 1) bad(step, 'P-M20', 'heard_before more than once');

    // Language: the call language changes only to a language the caller turn reported.
    if (ad.lang !== bd.lang) {
      const detected = event.tag === 'caller_turn' && event.detectedLang !== null ? event.detectedLang.toLowerCase() : null;
      if (detected !== ad.lang) bad(step, 'US-08.13', `lang changed to ${ad.lang} without a matching detectedLang`);
    }

    // Closing entry and exit (US-10.1).
    if (after.tag === 'closing' && before.tag !== 'closing') {
      if (ad.confirmedNumber === null && !ad.numberRefused) bad(step, 'US-10.1', 'closing entered without a confirmed or refused number');
      const preds: ((e: Effect) => boolean)[] = [(e) => isTemplate(e, 'closing')];
      if (!bd.classifyEmitted) preds.push((e) => e.tag === 'classify');
      if (!hasInOrder(effects, preds)) bad(step, 'US-10.1', 'closing entry is not [speak closing, classify]');
    }
    if (before.tag === 'closing' && event.tag === 'speech_done') {
      if (after.tag !== 'ended' || after.reason !== 'completed') bad(step, 'US-10.1', 'speech_done in closing did not complete the call');
    }
    if (before.tag === 'closing' && after.tag !== 'closing' && after.tag !== 'ended') {
      bad(step, 'US-10', `closing moved to ${after.tag}`);
    }

    // Haunt, P-H1 to P-H8.
    const enteredHaunt = after.tag === 'haunt' && before.tag !== 'haunt';
    if (after.tag === 'haunt') {
      if (ad.questionsAsked < 1) bad(step, 'P-H1', 'in haunt with questionsAsked 0');
      if (!ad.hauntEntered) bad(step, 'P-H1', 'in haunt but hauntEntered is false');
    }
    if (enteredHaunt) {
      if (!HAUNT_ENTRY_STATES.includes(before.tag)) bad(step, 'P-H1', `haunt entered from ${before.tag}`);
      if (bd.questionsAsked < 1) bad(step, 'P-H1', 'haunt entered with questionsAsked 0');
      // P-H2 only by rule.
      const byOwner = event.tag === 'owner_haunt';
      const byRule = event.tag === 'model_turn' && (ctx.haunt.enabled || ctx.rule === 'haunt');
      if (!byOwner && !byRule) bad(step, 'P-H2', 'haunt entered without owner_haunt or an enabled rule');
      // P-H7 no second Haunt unless the owner taps.
      if (bd.hauntEntered && !byOwner) bad(step, 'P-H7', 'second haunt without owner_haunt');
      if (after.startedAtMs !== ctx.nowMs) bad(step, 'US-12.4', 'startedAtMs is not ctx.nowMs on entry');
      if (!speaks.every((s) => s.say.kind === 'stall') || speaks.length === 0) bad(step, 'US-12.5', 'first Haunt line is not a stall template');
    }
    if (before.tag === 'haunt' && after.tag === 'haunt' && after.startedAtMs !== before.startedAtMs) {
      bad(step, 'US-12.4', 'startedAtMs changed inside haunt');
    }
    if (after.tag === 'haunt') {
      // P-H3 cap holds after every step, and time never runs before the start.
      if (after.startedAtMs > ctx.nowMs) bad(step, 'P-H3', 'startedAtMs is in the future');
      if (ctx.nowMs - after.startedAtMs >= limits.hauntCapMs) bad(step, 'P-H3', 'haunt state past the cap after a step');
    }
    if (before.tag === 'haunt' && event.tag !== 'hangup' && ctx.nowMs - before.startedAtMs >= limits.hauntCapMs) {
      const wantClassify = !bd.classifyEmitted;
      const preds: ((e: Effect) => boolean)[] = [(e) => isTemplate(e, 'haunt_end')];
      if (wantClassify) preds.push((e) => e.tag === 'classify');
      preds.push((e) => e.tag === 'finish' && e.reason === 'haunt_cap' && e.hauntMs === limits.hauntCapMs);
      if (after.tag !== 'ended' || after.reason !== 'haunt_cap' || !hasInOrder(effects, preds) || effects.length !== preds.length) {
        bad(step, 'P-H3', 'cap reached but the call did not end with [haunt_end, classify, finish haunt_cap]');
      }
    }
    if (before.tag === 'haunt' && event.tag === 'owner_stop' && ctx.nowMs - before.startedAtMs < limits.hauntCapMs) {
      if (after.tag !== 'ended' || after.reason !== 'owner_stop') bad(step, 'US-12.9', 'owner_stop did not end the Haunt call');
      if (!effects.some((e) => isTemplate(e, 'haunt_end'))) bad(step, 'US-12.9', 'owner_stop without haunt_end');
      const fin = finishes[0];
      const want = Math.min(limits.hauntCapMs, bd.hauntMs + elapsedCapped(before.startedAtMs, ctx.nowMs, limits.hauntCapMs));
      if (fin === undefined || fin.hauntMs !== want) bad(step, 'P-H4', 'owner_stop reports the wrong hauntMs');
    }
    if (before.tag === 'haunt' && after.tag === 'ended' && after.data.hauntMs !== (finishes[0]?.hauntMs ?? null)) {
      bad(step, 'P-H4', 'data.hauntMs differs from finish.hauntMs');
    }

    if (before.tag === 'haunt') {
      // P-H5 no data effects in Haunt.
      for (const e of effects) {
        if (e.tag === 'save_number' || e.tag === 'readback') bad(step, 'P-H5', `${e.tag} in haunt`);
        if (isTemplate(e, 'ask_number') || isTemplate(e, 'heard_before')) bad(step, 'P-H5', 'data line spoken in haunt');
        if (isTemplate(e, 'readback') || isTemplate(e, 'readback_retry')) bad(step, 'P-H5', 'read-back line spoken in haunt');
      }
      if (ad.confirmedNumber !== bd.confirmedNumber || ad.heardNumber !== bd.heardNumber || ad.typedNumber !== bd.typedNumber) {
        bad(step, 'P-H5', 'a number changed in haunt');
      }
      // P-H6 drop-back: asking, the flag, haunt_drop, in the same step.
      if (after.tag !== 'haunt' && after.tag !== 'ended') {
        if (after.tag !== 'asking') bad(step, 'P-H6', `haunt dropped back to ${after.tag}, not asking`);
        if (!ad.hauntDropped) bad(step, 'P-H6', 'drop-back without hauntDropped');
        if (!effects.some((e) => e.tag === 'flag_track' && e.reason === 'caller_said_real_while_haunted')) {
          bad(step, 'P-H6', 'drop-back without the caller_said_real flag');
        }
        if (!effects.some((e) => isTemplate(e, 'haunt_drop'))) bad(step, 'P-H6', 'drop-back without haunt_drop');
        if (counted !== 0) bad(step, 'P-H6', 'drop-back counted as a question');
        if (effects.some((e) => e.tag === 'ask_model')) bad(step, 'P-H6', 'ask_model on drop-back');
      }
    }
    if (before.tag !== 'haunt' && after.tag !== 'haunt') {
      if (templateKeys(effects).includes('haunt_drop')) bad(step, 'P-H6', 'haunt_drop outside a drop-back');
    }
    if (after.tag !== 'haunt' && before.tag !== 'haunt' && ad.hauntDropped !== bd.hauntDropped && !bd.hauntDropped) {
      bad(step, 'P-H7', 'hauntDropped set outside haunt');
    }
    // P-H8 / US-12.5: model calls in Haunt are stalls, never in tg, never with the AI off.
    for (const e of effects) {
      if (e.tag !== 'ask_model') continue;
      const inHaunt = before.tag === 'haunt' || after.tag === 'haunt';
      if (e.kind === 'stall' && !inHaunt) bad(step, 'US-12.5', 'ask_model(stall) outside haunt');
      if (e.kind === 'question' && inHaunt) bad(step, 'US-12.5', 'ask_model(question) in haunt');
      if (e.kind === 'stall' && (bd.lang === 'tg' || ad.lang === 'tg')) bad(step, 'P-H8', 'ask_model in haunt for tg');
      if (e.kind === 'stall' && (bd.aiOff || ad.aiOff)) bad(step, 'D6', 'ask_model in haunt with aiOff');
    }
  }

  // Run-level: finish is only ever emitted on the way to ended.
  if (!endedSeen && finishCount !== 0) problems.push('run: finish emitted but the call never reached ended');

  if (problems.length > 0) {
    throw new Error(`checkTrace found ${problems.length} problem(s):\n${problems.join('\n')}`);
  }
}
