// Structural check of a stored call state against the CallState union (US-15.6).
// The Worker reads `state_json` back from D1, so the value is untrusted until it
// passes here. Pure: no I/O, no clock, no randomness. Never throws.

import { E164_PATTERN } from '../phone/e164';
import type { HauntMove } from '../turn/schema';
import type { CallData, CallState, EndReason, FlagReason } from './state';

const LANGS: readonly string[] = ['en', 'ru', 'tg'];
const FLAGS: readonly FlagReason[] = [
  'urgent',
  'language_note',
  'number_refused',
  'caller_said_real_while_haunted',
];
const END_REASONS: readonly EndReason[] = [
  'completed',
  'hangup',
  'no_message',
  'not_taking_calls',
  'rate_limited',
  'budget_spent',
  'owner_stop',
  'haunt_cap',
];
const HAUNT_MOVES: readonly HauntMove[] = [
  'mishear',
  'ask_repeat',
  'wander',
  'irrelevant_question',
  'almost_code',
  'spooky',
  'narrate',
  'start_over',
];
// `ask_number` is deliberately absent: the number question is never a fallback.
const FALLBACK_KEYS: readonly string[] = ['ask_who', 'ask_reason', 'ask_more'];
const HAUNT_PHASES: readonly string[] = ['speaking', 'listening', 'thinking'];

// Tags that carry no field beyond `tag` and `data`.
const PLAIN_TAGS: readonly string[] = [
  'idle',
  'greeting',
  'listening',
  'thinking',
  'asking',
  'ask_number',
  'keypad',
  'closing',
];

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function isCount(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
}

function isBit(x: unknown): x is 0 | 1 {
  return x === 0 || x === 1;
}

function isE164String(x: unknown): boolean {
  return typeof x === 'string' && E164_PATTERN.test(x);
}

function isNullableE164(x: unknown): boolean {
  return x === null || isE164String(x);
}

function isListOf(x: unknown, allowed: readonly string[]): boolean {
  return Array.isArray(x) && x.every((v) => typeof v === 'string' && allowed.includes(v));
}

function isSaid(x: unknown): boolean {
  return (
    isRecord(x) &&
    typeof x['notSecrets'] === 'boolean' &&
    typeof x['emergency'] === 'boolean' &&
    typeof x['heardBefore'] === 'boolean' &&
    typeof x['snoozed'] === 'boolean'
  );
}

function isCallData(x: unknown): x is CallData {
  if (!isRecord(x)) return false;
  const failures = x['numberParseFailures'];
  return (
    typeof x['lang'] === 'string' &&
    LANGS.includes(x['lang']) &&
    isCount(x['questionsAsked']) &&
    isCount(x['audioMs']) &&
    isCount(x['callerTurns']) &&
    isBit(x['silenceInTurn']) &&
    isBit(x['invalidInTurn']) &&
    isListOf(x['fallbacksUsed'], FALLBACK_KEYS) &&
    isNullableE164(x['typedNumber']) &&
    isNullableE164(x['heardNumber']) &&
    (failures === 0 || failures === 1 || failures === 2) &&
    isBit(x['readbackRetries']) &&
    isNullableE164(x['confirmedNumber']) &&
    typeof x['numberRefused'] === 'boolean' &&
    isSaid(x['said']) &&
    typeof x['classifyEmitted'] === 'boolean' &&
    typeof x['quietHours'] === 'boolean' &&
    isCount(x['hauntMs']) &&
    typeof x['hauntDropped'] === 'boolean' &&
    typeof x['hauntEntered'] === 'boolean' &&
    typeof x['aiOff'] === 'boolean' &&
    isListOf(x['flags'], FLAGS)
  );
}

// Keys the state may hold besides `tag` and `data`, per tag. Any other key fails,
// so a wrong-typed extra field never slips through.
function hasOnlyKeys(x: Record<string, unknown>, extra: readonly string[]): boolean {
  return Object.keys(x).every((k) => k === 'tag' || k === 'data' || extra.includes(k));
}

export function isCallState(x: unknown): x is CallState {
  if (!isRecord(x) || typeof x['tag'] !== 'string' || !isCallData(x['data'])) {
    return false;
  }
  const tag = x['tag'];

  if (PLAIN_TAGS.includes(tag)) {
    return hasOnlyKeys(x, []);
  }
  switch (tag) {
    case 'readback':
      return hasOnlyKeys(x, ['candidate']) && isE164String(x['candidate']);
    case 'ended':
      return (
        hasOnlyKeys(x, ['reason']) &&
        typeof x['reason'] === 'string' &&
        (END_REASONS as readonly string[]).includes(x['reason'])
      );
    case 'haunt': {
      const move = x['lastMove'];
      return (
        hasOnlyKeys(x, ['startedAtMs', 'phase', 'lastMove', 'lastStall', 'invalidInTurn']) &&
        isCount(x['startedAtMs']) &&
        typeof x['phase'] === 'string' &&
        HAUNT_PHASES.includes(x['phase']) &&
        (move === null ||
          (typeof move === 'string' && (HAUNT_MOVES as readonly string[]).includes(move))) &&
        (x['lastStall'] === null || isCount(x['lastStall'])) &&
        isBit(x['invalidInTurn'])
      );
    }
    default:
      return false;
  }
}
