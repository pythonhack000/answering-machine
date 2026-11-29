// The only place that knows what a spent Workers AI allowance looks like, and
// how Whisper names languages. The quota shape is recalled, not captured yet
// (design 9, O-11). When scripts/smoke-ai.ts sees the real error, change it
// here and in test/worker/helpers/fixtures/errors.ts together.
// Last reviewed: 2026-11-30.

const QUOTA_CODE = 4006;
const QUOTA_TEXT = 'daily free allocation';

// A cause chain is only followed this deep, so a hostile or looping chain ends.
const MAX_CAUSE_DEPTH = 5;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null;
}

function matchesQuota(e: Record<string, unknown>): boolean {
  const code = e['code'];
  if (code === QUOTA_CODE || code === String(QUOTA_CODE)) return true;
  const message = e['message'];
  return typeof message === 'string' && message.toLowerCase().includes(QUOTA_TEXT);
}

/** True when the binding failed because the daily free allocation is spent. Never throws. */
export function isQuotaError(e: unknown): boolean {
  try {
    const seen = new Set<unknown>();
    let current: unknown = e;
    for (let depth = 0; depth <= MAX_CAUSE_DEPTH; depth += 1) {
      if (!isRecord(current) || seen.has(current)) return false;
      seen.add(current);
      if (matchesQuota(current)) return true;
      current = current['cause'];
    }
    return false;
  } catch {
    // A getter that throws is not a quota error.
    return false;
  }
}

const WHISPER_LANGS: Readonly<Record<string, 'en' | 'ru' | 'tg'>> = {
  en: 'en',
  english: 'en',
  ru: 'ru',
  russian: 'ru',
  tg: 'tg',
  tajik: 'tg',
};

/**
 * Maps Whisper's language label to en, ru or tg. Any other label is passed
 * through lower-cased, and the core treats it as unsupported. Empty input gives null.
 */
export function mapWhisperLang(code: string): string | null {
  const lower = code.trim().toLowerCase();
  if (lower === '') return null;
  return Object.hasOwn(WHISPER_LANGS, lower) ? (WHISPER_LANGS[lower] ?? lower) : lower;
}
