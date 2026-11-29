// Total parser for the classifier's answer (design 7.3). The model output is untrusted:
// nothing is repaired, clamped or defaulted into a verdict. Every failure is a typed
// error, and the function never throws.

import { FIELD_BOUNDS } from '../limits';
import { asE164 } from '../phone/e164';
import { bound, stripControl } from '../text/sanitise';
import { looksLikeLang } from '../text/lang-script';
import type { Lang, Result } from '../types';
import { extractFirstObject } from './extract-json';
import type { Classification, ClassKind, ParseError, Tick } from './schema';

const KINDS: readonly ClassKind[] = ['REAL', 'SALES', 'SCAM'];
const TICKS: readonly Tick[] = ['please_call', 'will_call_again', 'wants_to_meet', 'urgent'];
const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const MAX_SUMMARY_SENTENCES = 2;

type Fields = Readonly<Record<string, unknown>>;

const badShape = (field: string): Result<never, ParseError> => ({
  ok: false,
  error: { code: 'bad_shape', field },
});

const outOfRange = (field: string): Result<never, ParseError> => ({
  ok: false,
  error: { code: 'out_of_range', field },
});

function isRecord(x: unknown): x is Fields {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

// Tabs and line breaks become spaces first, so removing controls cannot glue two
// words or two sentences together.
function clean(s: string): string {
  return stripControl(s.replace(/[\t\n\r]/g, ' ')).trim();
}

// Keeps the first two sentences. A sentence ends at . ! ? or an ellipsis that is
// followed by white space or the end of the text.
function firstSentences(s: string, count: number): string {
  const ends = /[.!?\u2026]+(?=\s|$)/g;
  let match = ends.exec(s);
  for (let seen = 1; match !== null; seen += 1) {
    if (seen === count) return s.slice(0, match.index + match[0].length);
    match = ends.exec(s);
  }
  return s;
}

function parseKind(value: unknown): ClassKind | null {
  if (typeof value !== 'string') return null;
  const upper = value.trim().toUpperCase();
  return KINDS.find((k) => k === upper) ?? null;
}

function parseTicks(value: unknown): Tick[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const out: Tick[] = [];
  for (const item of value as unknown[]) {
    const tick = TICKS.find((t) => t === item);
    if (tick !== undefined && !out.includes(tick)) out.push(tick);
  }
  return out;
}

export function parseClassifierOutput(raw: string, ownerLang: Lang): Result<Classification, ParseError> {
  // 1. Locate the object.
  if (raw.trim() === '') return { ok: false, error: { code: 'empty' } };
  const text = extractFirstObject(raw);
  if (text === null) return { ok: false, error: { code: 'no_json' } };

  // 2. Parse. This is the only try/catch in the module.
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: { code: 'bad_json' } };
  }
  if (!isRecord(parsed)) return badShape('root');

  // 3. kind has no default.
  const kind = parseKind(parsed['kind']);
  if (kind === null) return badShape('kind');

  // 4. confidence is checked, never clamped.
  const confidence = parsed['confidence'];
  if (typeof confidence !== 'number') return badShape('confidence');
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return outOfRange('confidence');
  }

  // 5. reason and summary.
  const rawReason = parsed['reason'];
  if (typeof rawReason !== 'string') return badShape('reason');
  const reason = bound(clean(rawReason), FIELD_BOUNDS.reason).trim();
  if (reason === '') return badShape('reason');

  const rawSummary = parsed['summary'];
  if (typeof rawSummary !== 'string') return badShape('summary');
  const summary = bound(
    firstSentences(clean(rawSummary), MAX_SUMMARY_SENTENCES),
    FIELD_BOUNDS.summary,
  ).trim();

  // 6. number_refused.
  const refusedRaw = parsed['number_refused'];
  if (refusedRaw !== undefined && typeof refusedRaw !== 'boolean') return badShape('number_refused');
  const numberRefused = refusedRaw ?? false;

  // 7. callback_number: kept only if it is already valid E.164. Never repaired.
  const numberRaw = parsed['callback_number'];
  const validNumber = typeof numberRaw === 'string' ? asE164(numberRaw) : null;
  if (validNumber !== null && numberRefused) return badShape('number_refused');
  const callbackNumber = kind === 'SCAM' ? null : validNumber;

  // 8. ticks.
  const ticks = parseTicks(parsed['ticks']);
  if (ticks === null) return badShape('ticks');

  // 9. caller_name.
  const nameRaw = parsed['caller_name'];
  let callerName: string | null = null;
  if (typeof nameRaw === 'string') {
    const name = bound(clean(nameRaw), FIELD_BOUNDS.callerName).trim();
    callerName = name === '' ? null : name;
  }

  // 10. claims_real and caller_lang.
  const claimsRaw = parsed['claims_real'];
  if (claimsRaw !== undefined && typeof claimsRaw !== 'boolean') return badShape('claims_real');
  const claimsReal = claimsRaw ?? false;
  const callerLang = LANGS.find((l) => l === parsed['caller_lang']) ?? null;

  // 11. The text must be in the owner's script. A script test, not a language detector.
  if (!looksLikeLang(summary, ownerLang)) return badShape('summary');
  if (!looksLikeLang(reason, ownerLang)) return badShape('reason');

  return {
    ok: true,
    value: {
      kind,
      confidence,
      reason,
      summary,
      callerName,
      callbackNumber,
      numberRefused,
      ticks,
      claimsReal,
      callerLang,
    },
  };
}
