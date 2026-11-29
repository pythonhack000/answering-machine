// Independent check of a parsed Classification (property P-P2). It is written from the
// JSON schema in design 7.2 and requirements US-13, and imports nothing from src/, so a
// bug in the parser cannot hide behind the same bug here. Bounds are repeated on purpose.

const MAX_REASON = 200;
const MAX_SUMMARY = 400;
const MAX_NAME = 60;
const MAX_SENTENCES = 2;

const KINDS: readonly string[] = ['REAL', 'SALES', 'SCAM'];
const TICKS: readonly string[] = ['please_call', 'will_call_again', 'wants_to_meet', 'urgent'];
const LANGS: readonly string[] = ['en', 'ru', 'tg'];
const E164 = /^\+[1-9]\d{6,14}$/;
// C0, DEL and C1 control characters.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const EXPECTED_KEYS: readonly string[] = [
  'kind',
  'confidence',
  'reason',
  'summary',
  'callerName',
  'callbackNumber',
  'numberRefused',
  'ticks',
  'claimsReal',
  'callerLang',
];

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function cleanString(s: unknown, max: number): s is string {
  return typeof s === 'string' && s.length <= max && !CONTROL.test(s);
}

function sentenceCount(s: string): number {
  // A sentence ends at . ! ? (or …) followed by whitespace or the end of the text.
  const parts = s.split(/(?<=[.!?\u2026]+)(?=\s|$)/u).filter((p) => p.trim().length > 0);
  return parts.length;
}

export function validateClassification(x: unknown): boolean {
  if (!isRecord(x)) return false;

  // Exactly the fields of a Classification: no more, no fewer.
  const keys = Object.keys(x);
  if (keys.length !== EXPECTED_KEYS.length) return false;
  for (const k of EXPECTED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(x, k)) return false;
  }

  const kind = x['kind'];
  if (typeof kind !== 'string' || !KINDS.includes(kind)) return false;

  const confidence = x['confidence'];
  if (typeof confidence !== 'number' || !Number.isFinite(confidence)) return false;
  if (confidence < 0 || confidence > 1) return false;

  const reason = x['reason'];
  if (!cleanString(reason, MAX_REASON) || reason.trim().length === 0) return false;

  const summary = x['summary'];
  if (!cleanString(summary, MAX_SUMMARY)) return false;
  if (sentenceCount(summary) > MAX_SENTENCES) return false;

  const callerName = x['callerName'];
  if (callerName !== null && !cleanString(callerName, MAX_NAME)) return false;

  const callbackNumber = x['callbackNumber'];
  if (callbackNumber !== null) {
    if (typeof callbackNumber !== 'string' || !E164.test(callbackNumber)) return false;
  }

  const numberRefused = x['numberRefused'];
  if (typeof numberRefused !== 'boolean') return false;

  // Cross-field rules: a scam carries no number, and a number and a refusal never coexist.
  if (kind === 'SCAM' && callbackNumber !== null) return false;
  if (callbackNumber !== null && numberRefused) return false;

  const ticks = x['ticks'];
  if (!Array.isArray(ticks)) return false;
  const seen = new Set<unknown>();
  for (const t of ticks as unknown[]) {
    if (typeof t !== 'string' || !TICKS.includes(t)) return false;
    if (seen.has(t)) return false;
    seen.add(t);
  }

  if (typeof x['claimsReal'] !== 'boolean') return false;

  const callerLang = x['callerLang'];
  if (callerLang !== null && (typeof callerLang !== 'string' || !LANGS.includes(callerLang))) {
    return false;
  }

  return true;
}
