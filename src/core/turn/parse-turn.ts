// Total parsers for the model's per-turn answers (design 6.1, 6.2). Model output is
// untrusted: nothing is repaired, clamped or defaulted into a value the model did not
// give. Every failure is a typed error, and neither function throws.

import { extractFirstObject } from '../classifier/extract-json';
import type { ClassKind, ParseError } from '../classifier/schema';
import { FIELD_BOUNDS } from '../limits';
import { bound, stripControl } from '../text/sanitise';
import type { Result } from '../types';
import type { HauntMove, HauntTurn, ScreeningTurn } from './schema';

const KINDS: readonly ClassKind[] = ['REAL', 'SALES', 'SCAM'];
const INTENTS: readonly ScreeningTurn['intent'][] = ['ask', 'says_machine', 'cant_answer'];
const MOVES: readonly HauntMove[] = [
  'mishear',
  'ask_repeat',
  'wander',
  'irrelevant_question',
  'almost_code',
  'spooky',
  'narrate',
  'start_over',
];

type Fields = Readonly<Record<string, unknown>>;
type Fail = { readonly ok: false; readonly error: ParseError };

const badShape = (field: string): Fail => ({ ok: false, error: { code: 'bad_shape', field } });
const outOfRange = (field: string): Fail => ({ ok: false, error: { code: 'out_of_range', field } });

function isRecord(x: unknown): x is Fields {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// Steps 1 and 2 of the classifier parser: find the first object, then JSON.parse it.
// This is the only try/catch in the module.
function parseObject(raw: string): Result<Fields, ParseError> {
  if (raw.trim() === '') return { ok: false, error: { code: 'empty' } };
  const text = extractFirstObject(raw);
  if (text === null) return { ok: false, error: { code: 'no_json' } };

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: 'bad_json' } };
  }
  if (!isRecord(parsed)) return badShape('root');
  return { ok: true, value: parsed };
}

// Tabs and line breaks become spaces first, so removing controls cannot glue two words.
// Returns null when nothing is left, because an empty turn cannot be spoken.
function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = stripControl(value.replace(/[\t\n\r]/g, ' ')).trim();
  const bounded = bound(cleaned, FIELD_BOUNDS.turnText).trim();
  return bounded === '' ? null : bounded;
}

function pick<T extends string>(allowed: readonly T[], value: unknown): T | null {
  return allowed.find((a) => a === value) ?? null;
}

export function parseScreeningTurn(raw: string): Result<ScreeningTurn, ParseError> {
  const object = parseObject(raw);
  if (!object.ok) return object;
  const fields = object.value;

  const text = cleanText(fields['text']);
  if (text === null) return badShape('text');

  // The model never writes the lines for `says_machine` and `cant_answer`; an unknown
  // intent is an error, not a default.
  const intent = pick(INTENTS, fields['intent']);
  if (intent === null) return badShape('intent');

  const done = fields['done'];
  if (typeof done !== 'boolean') return badShape('done');
  const haveName = fields['have_name'];
  if (typeof haveName !== 'boolean') return badShape('have_name');
  const haveReason = fields['have_reason'];
  if (typeof haveReason !== 'boolean') return badShape('have_reason');
  const claimsReal = fields['claims_real'];
  if (typeof claimsReal !== 'boolean') return badShape('claims_real');

  // An absent or null assessment means "no opinion". It is only an input to the Haunt
  // decision, so an opinion is never invented.
  const rawAssessment = fields['assessment'];
  let assessment: ScreeningTurn['assessment'] = null;
  if (rawAssessment !== undefined && rawAssessment !== null) {
    if (!isRecord(rawAssessment)) return badShape('assessment');
    const kind = pick(KINDS, rawAssessment['kind']);
    if (kind === null) return badShape('assessment');
    const confidence = rawAssessment['confidence'];
    if (typeof confidence !== 'number') return badShape('assessment');
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      return outOfRange('assessment');
    }
    assessment = { kind, confidence };
  }

  return { ok: true, value: { text, done, haveName, haveReason, intent, claimsReal, assessment } };
}

export function parseHauntTurn(raw: string): Result<HauntTurn, ParseError> {
  const object = parseObject(raw);
  if (!object.ok) return object;
  const fields = object.value;

  const text = cleanText(fields['text']);
  if (text === null) return badShape('text');

  const move = pick(MOVES, fields['move']);
  if (move === null) return badShape('move');

  const claimsReal = fields['claims_real'];
  if (typeof claimsReal !== 'boolean') return badShape('claims_real');
  const distress = fields['distress'];
  if (typeof distress !== 'boolean') return badShape('distress');

  // filterHauntOutput is applied by the state machine, not here (design 6.2).
  return { ok: true, value: { text, move, claimsReal, distress } };
}
