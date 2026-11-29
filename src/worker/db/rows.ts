// Row types for the D1 tables the call engine reads, plus structural validators for the
// JSON columns of a message row (US-15.6, US-29.5, worker-api design 5.2).
//
// Stored JSON is untrusted on the way back in: a migration, a bug or a hand edit can leave
// a column in a shape the code does not expect. Every validator returns a Result and never
// throws. `parseRow` turns a whole row into a view the deck can show, and degrades a broken
// row to UNCLASSIFIED with whatever lines can be read instead of failing a list route.

import { FIELD_BOUNDS, bound, buildBrief, isCallState } from '../../core';
import type {
  Brief,
  CallFacts,
  CallState,
  CallerRule,
  FlagReason,
  GreetingSpec,
  HauntMove,
  Lang,
  NumberConfig,
  Result,
  SpeakSpec,
} from '../../core';
import { asE164 } from '../../core/phone/e164';
import { renderSay } from '../../shared/i18n';
import { resolvePage } from '../../shared/pages';

// ---------------------------------------------------------------------------
// Row types (one field per column of migrations/0001_init.sql)
// ---------------------------------------------------------------------------

// BLOB columns come back from D1 as ArrayBuffer.
export interface CallRow {
  readonly id: string;
  readonly token_hash: ArrayBuffer | null;
  readonly created_at: number;
  readonly last_activity_at: number;
  readonly ended_at: number | null;
  readonly status: 'live' | 'classifying' | 'done';
  readonly source: 'call' | 'check_message';
  readonly page: string;
  readonly caller_lang: Lang;
  readonly state_json: string;
  readonly ctx_json: string;
  readonly meta_json: string;
  readonly version: number;
  readonly busy_until: number;
  readonly pending_cmd: 'haunt' | 'stop' | null;
  readonly dialogue_json: string;
  readonly flags_json: string;
  readonly phone_e164: string | null;
  readonly phone_status: 'confirmed' | 'refused' | 'withheld';
  readonly phone_hash: ArrayBuffer | null;
  readonly device_hash: ArrayBuffer | null;
  readonly caller_id: string | null;
  readonly kind: 'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED' | null;
  readonly confidence: number | null;
  readonly urgent: number;
  readonly brief_json: string | null;
  readonly haunted: number;
  readonly haunt_started_at: number | null;
  readonly haunt_ms: number | null;
  readonly model_calls: number;
  readonly haunt_model_calls: number;
  readonly audio_bytes: number;
  readonly end_reason: string | null;
  readonly notify_after: number | null;
  readonly read: number;
}

export interface CallerRow {
  readonly id: string;
  readonly name: string;
  readonly device_hash: ArrayBuffer | null;
  readonly phone_hash: ArrayBuffer | null;
  readonly rule: CallerRule;
  readonly snooze_until: number | null;
  readonly personal_greeting: string | null;
  readonly haunt_enabled: number | null;
  readonly created_at: number;
  readonly last_seen_at: number | null;
}

export interface SettingsRow {
  readonly id: number;
  readonly owner_lang: Lang;
  readonly default_rule: 'answer' | 'ignore' | 'haunt';
  readonly haunt_enabled: number;
  readonly quiet_json: string;
  readonly country_json: string;
  readonly updated_at: number;
}

// ---------------------------------------------------------------------------
// Stored JSON shapes
// ---------------------------------------------------------------------------

export type Phase = 'screen' | 'haunt';

// Caller text is already scrubbed when it is written (design D6).
export type StoredLine =
  | { readonly r: 'c'; readonly t: string; readonly at: number; readonly p: Phase }
  | { readonly r: 'm'; readonly say: SpeakSpec; readonly at: number; readonly p: Phase };

// What was resolved at call start (design D4). Owner edits mid-call do not change it.
export interface CtxSnapshot {
  readonly rule: CallerRule;
  readonly quietHours: boolean;
  readonly hauntEnabled: boolean;
  readonly deviceFlaggedScam: boolean;
  readonly greeting: GreetingSpec;
  readonly numberConfig: NumberConfig;
}

export interface CallMeta {
  readonly haveName: boolean;
  readonly haveReason: boolean;
  readonly lastHauntMove: HauntMove | null;
}

export type RowParseError = 'not_json' | 'bad_shape';

export type RowIssue =
  | 'bad_state'
  | 'bad_ctx'
  | 'bad_meta'
  | 'bad_dialogue'
  | 'bad_flags'
  | 'bad_brief';

export interface ParsedRow {
  readonly state: CallState | null;
  readonly ctx: CtxSnapshot | null;
  readonly meta: CallMeta | null;
  readonly lines: readonly StoredLine[];
  readonly flags: readonly FlagReason[];
  // Null while the call is live or classifying. For a done row it is never null.
  readonly brief: Brief | null;
  readonly issues: readonly RowIssue[];
}

// ---------------------------------------------------------------------------
// Small guards
// ---------------------------------------------------------------------------

const LANGS: readonly string[] = ['en', 'ru', 'tg'];
const RULES: readonly string[] = ['answer', 'ignore', 'haunt', 'not_now', 'never'];
const FLAGS: readonly string[] = [
  'urgent',
  'language_note',
  'number_refused',
  'caller_said_real_while_haunted',
];
const TICKS: readonly string[] = ['please_call', 'will_call_again', 'wants_to_meet', 'urgent'];
const KINDS: readonly string[] = ['REAL', 'SALES', 'SCAM', 'UNCLASSIFIED'];
const HAUNT_MOVES: readonly string[] = [
  'mishear',
  'ask_repeat',
  'wander',
  'irrelevant_question',
  'almost_code',
  'spooky',
  'narrate',
  'start_over',
];

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function isString(x: unknown): x is string {
  return typeof x === 'string';
}

function isCount(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
}

function isLang(x: unknown): x is Lang {
  return isString(x) && LANGS.includes(x);
}

function isOneOf(x: unknown, allowed: readonly string[]): x is string {
  return isString(x) && allowed.includes(x);
}

function isListOf(x: unknown, allowed: readonly string[]): boolean {
  return Array.isArray(x) && x.every((v) => isOneOf(v, allowed));
}

function parseJson(text: string): Result<unknown, 'not_json'> {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, error: 'not_json' };
  }
}

// Shared by every validator: parse, then run a type guard.
function parseWith<T>(text: string, guard: (x: unknown) => x is T): Result<T, RowParseError> {
  const j = parseJson(text);
  if (!j.ok) return j;
  return guard(j.value) ? { ok: true, value: j.value } : { ok: false, error: 'bad_shape' };
}

// ---------------------------------------------------------------------------
// state_json, flags_json, meta_json
// ---------------------------------------------------------------------------

export function parseState(json: string): Result<CallState, RowParseError> {
  return parseWith(json, isCallState);
}

function isFlagList(x: unknown): x is readonly FlagReason[] {
  return isListOf(x, FLAGS);
}

export function parseFlags(json: string): Result<readonly FlagReason[], RowParseError> {
  return parseWith(json, isFlagList);
}

function isCallMeta(x: unknown): x is CallMeta {
  if (!isRecord(x)) return false;
  const move = x['lastHauntMove'];
  return (
    typeof x['haveName'] === 'boolean' &&
    typeof x['haveReason'] === 'boolean' &&
    (move === null || isOneOf(move, HAUNT_MOVES))
  );
}

export function parseMeta(json: string): Result<CallMeta, RowParseError> {
  return parseWith(json, isCallMeta);
}

// ---------------------------------------------------------------------------
// dialogue_json
// ---------------------------------------------------------------------------

function isSpeakSpec(x: unknown): x is SpeakSpec {
  if (!isRecord(x) || !isLang(x['lang'])) return false;
  switch (x['kind']) {
    // The key is checked as a string only. An unknown key renders as '' (renderSay),
    // so a stale key never breaks the deck.
    case 'template':
      return isString(x['key']);
    case 'stall':
      return isCount(x['index']);
    case 'generated':
    case 'personal':
      return isString(x['text']);
    default:
      return false;
  }
}

function isStoredLine(x: unknown): x is StoredLine {
  if (!isRecord(x) || !isCount(x['at']) || !isOneOf(x['p'], ['screen', 'haunt'])) return false;
  if (x['r'] === 'c') return isString(x['t']);
  if (x['r'] === 'm') return isSpeakSpec(x['say']);
  return false;
}

function isStoredLines(x: unknown): x is readonly StoredLine[] {
  return Array.isArray(x) && x.every(isStoredLine);
}

export function parseDialogue(json: string): Result<readonly StoredLine[], RowParseError> {
  return parseWith(json, isStoredLines);
}

// ---------------------------------------------------------------------------
// ctx_json
// ---------------------------------------------------------------------------

function isGreeting(x: unknown): x is GreetingSpec {
  if (!isRecord(x)) return false;
  if (x['kind'] === 'standard' || x['kind'] === 'page') return isString(x['key']);
  if (x['kind'] === 'personal') return isString(x['text']);
  return false;
}

function isNumberConfig(x: unknown): x is NumberConfig {
  if (!isRecord(x)) return false;
  const c = x['defaultCountry'];
  if (!isRecord(c)) return false;
  const lengths = c['nationalLength'];
  return (
    isString(c['callingCode']) &&
    Array.isArray(lengths) &&
    lengths.every(isCount) &&
    (c['trunkPrefix'] === null || isString(c['trunkPrefix']))
  );
}

function isCtxSnapshot(x: unknown): x is CtxSnapshot {
  return (
    isRecord(x) &&
    isOneOf(x['rule'], RULES) &&
    typeof x['quietHours'] === 'boolean' &&
    typeof x['hauntEnabled'] === 'boolean' &&
    typeof x['deviceFlaggedScam'] === 'boolean' &&
    isGreeting(x['greeting']) &&
    isNumberConfig(x['numberConfig'])
  );
}

export function parseCtx(json: string): Result<CtxSnapshot, RowParseError> {
  return parseWith(json, isCtxSnapshot);
}

// ---------------------------------------------------------------------------
// brief_json
// ---------------------------------------------------------------------------

function isNullableString(x: unknown): boolean {
  return x === null || isString(x);
}

function isPhoneStatus(x: unknown): boolean {
  if (!isRecord(x)) return false;
  if (x['status'] === 'confirmed') return isString(x['e164']) && asE164(x['e164']) !== null;
  return x['status'] === 'refused' || x['status'] === 'withheld';
}

function isBrief(x: unknown): x is Brief {
  if (!isRecord(x)) return false;
  const kind = x['kind'];
  const confidence = x['confidence'];
  const unclassified = kind === 'UNCLASSIFIED';
  const hauntMs = x['hauntMs'];
  const phone = x['phone'];
  if (
    !isOneOf(kind, KINDS) ||
    // Only an unclassified brief has no confidence.
    !(unclassified
      ? confidence === null
      : typeof confidence === 'number' && Number.isFinite(confidence) && confidence >= 0 && confidence <= 1) ||
    !isNullableString(x['reason']) ||
    !(x['reasonKey'] === null || x['reasonKey'] === 'could_not_classify') ||
    !isNullableString(x['summary']) ||
    !isNullableString(x['callerName']) ||
    !isPhoneStatus(phone) ||
    !isLang(x['callerLang']) ||
    !isLang(x['ownerLang']) ||
    !isListOf(x['ticks'], TICKS) ||
    typeof x['urgent'] !== 'boolean' ||
    typeof x['callbackAllowed'] !== 'boolean' ||
    typeof x['doNotCallBack'] !== 'boolean' ||
    typeof x['phoneTappable'] !== 'boolean' ||
    typeof x['reasonFirst'] !== 'boolean' ||
    !(x['transcriptMarker'] === null || x['transcriptMarker'] === 'auto_transcribed_check_wording') ||
    typeof x['haunted'] !== 'boolean' ||
    !(hauntMs === null || isCount(hauntMs)) ||
    typeof x['claimedRealWhileHaunted'] !== 'boolean' ||
    !isString(x['transcript'])
  ) {
    return false;
  }
  // A stored brief must not offer a call-back the core would not have offered.
  // Wrong data here would put a Call back button on a SCAM or UNCLASSIFIED track.
  const confirmed = isRecord(phone) && phone['status'] === 'confirmed';
  if (x['callbackAllowed'] === true && !(kind === 'REAL' && confirmed)) return false;
  if (x['phoneTappable'] === true && x['callbackAllowed'] !== true) return false;
  return true;
}

export function parseBrief(json: string): Result<Brief, RowParseError> {
  return parseWith(json, isBrief);
}

// ---------------------------------------------------------------------------
// parseRow
// ---------------------------------------------------------------------------

// The lines that can still be read from a damaged dialogue column.
function salvageLines(json: string): readonly StoredLine[] {
  const j = parseJson(json);
  if (!j.ok || !Array.isArray(j.value)) return [];
  return (j.value as readonly unknown[]).filter(isStoredLine);
}

function transcriptOf(lines: readonly StoredLine[], row: CallRow): string {
  const page = resolvePage(row.page);
  const out: string[] = [];
  for (const line of lines) {
    const text = line.r === 'c' ? line.t : renderSay(line.say, row.caller_lang, page);
    if (text !== '') out.push(`${line.r === 'c' ? 'CALLER' : 'MACHINE'}: ${text}`);
  }
  return bound(out.join('\n'), FIELD_BOUNDS.briefTranscript);
}

// UNCLASSIFIED view for a row whose brief is missing or broken. It goes through
// buildBrief, so it can never carry a call-back, a tappable number or a verdict.
function degradedBrief(
  row: CallRow,
  lines: readonly StoredLine[],
  flags: readonly FlagReason[],
  ctx: CtxSnapshot | null,
  ownerLang: Lang,
): Brief {
  const confirmed = row.phone_e164 === null ? null : asE164(row.phone_e164);
  const facts: CallFacts = {
    confirmedNumber: row.phone_status === 'confirmed' ? confirmed : null,
    numberRefused: row.phone_status === 'refused',
    callerLang: row.caller_lang,
    haunted: row.haunted !== 0,
    hauntMs: row.haunt_ms,
    claimedRealWhileHaunted: flags.includes('caller_said_real_while_haunted'),
    quietHours: ctx?.quietHours ?? false,
    transcript: transcriptOf(lines, row),
    source: row.source,
  };
  return buildBrief('failed_twice', facts, ownerLang);
}

/**
 * Reads every JSON column of a row. Never throws. A column that fails is reported in
 * `issues` and replaced by a safe value: null for state, ctx and meta, no flags, the
 * readable lines of the dialogue, and an UNCLASSIFIED brief for a done row.
 * A live row with `bad_state` is for the caller to end as `hangup` (US-15.6).
 */
export function parseRow(row: CallRow, ownerLang: Lang): ParsedRow {
  const issues: RowIssue[] = [];

  const state = parseState(row.state_json);
  if (!state.ok) issues.push('bad_state');

  const ctx = parseCtx(row.ctx_json);
  if (!ctx.ok) issues.push('bad_ctx');

  const meta = parseMeta(row.meta_json);
  if (!meta.ok) issues.push('bad_meta');

  const dialogue = parseDialogue(row.dialogue_json);
  const lines = dialogue.ok ? dialogue.value : salvageLines(row.dialogue_json);
  if (!dialogue.ok) issues.push('bad_dialogue');

  const flagsResult = parseFlags(row.flags_json);
  const flags = flagsResult.ok ? flagsResult.value : [];
  if (!flagsResult.ok) issues.push('bad_flags');

  const ctxValue = ctx.ok ? ctx.value : null;
  let brief: Brief | null = null;
  if (row.status === 'done') {
    const parsed = row.brief_json === null ? null : parseBrief(row.brief_json);
    if (parsed !== null && parsed.ok) {
      brief = parsed.value;
    } else {
      issues.push('bad_brief');
      brief = degradedBrief(row, lines, flags, ctxValue, ownerLang);
    }
  }

  return {
    state: state.ok ? state.value : null,
    ctx: ctxValue,
    meta: meta.ok ? meta.value : null,
    lines,
    flags,
    brief,
    issues,
  };
}
