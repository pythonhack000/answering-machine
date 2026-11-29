// Writes a Classification in the snake_case wire shape that parseClassifierOutput reads
// (design 6.3, 7.3). Every key is always present: absent values are null, never undefined,
// so the output survives JSON.stringify unchanged.

import type { Classification } from './schema';

export function serialiseClassification(c: Classification): Record<string, unknown> {
  return {
    kind: c.kind,
    confidence: c.confidence,
    reason: c.reason,
    summary: c.summary,
    caller_name: c.callerName,
    callback_number: c.callbackNumber,
    number_refused: c.numberRefused,
    ticks: [...c.ticks], // copy, so the output shares no array with the input
    claims_real: c.claimsReal,
    caller_lang: c.callerLang,
  };
}
