// Types and constants for the end-of-call classifier output (design 7.1, 7.2).
// The hand-written parser in parse.ts is the authority. The JSON schema below is
// documentation, and a hint the shell may pass to the model: the model can ignore it.

import type { E164, Lang } from '../types';

export { FIELD_BOUNDS } from '../limits';
export type { FieldBounds } from '../limits';

export type ClassKind = 'REAL' | 'SALES' | 'SCAM';

export type Tick = 'please_call' | 'will_call_again' | 'wants_to_meet' | 'urgent';

export interface Classification {
  readonly kind: ClassKind;
  readonly confidence: number; // finite, 0..1
  readonly reason: string; // 1..200 chars after trim
  readonly summary: string; // <= 400 chars, <= 2 sentences
  readonly callerName: string | null; // <= 60 chars
  readonly callbackNumber: E164 | null; // always null when kind = SCAM
  readonly numberRefused: boolean; // never true together with a callbackNumber
  readonly ticks: readonly Tick[]; // deduplicated
  readonly claimsReal: boolean;
  readonly callerLang: Lang | null;
}

export type ParseError =
  | { readonly code: 'empty' }
  | { readonly code: 'no_json' }
  | { readonly code: 'bad_json' }
  | { readonly code: 'bad_shape'; readonly field: string }
  | { readonly code: 'out_of_range'; readonly field: string };

// Wire format uses snake_case and the key `kind` (design D10). additionalProperties
// is true on purpose: unknown fields are ignored, not rejected.
export const CLASSIFIER_JSON_SCHEMA = {
  type: 'object',
  required: ['kind', 'confidence', 'reason', 'summary'],
  properties: {
    kind: { type: 'string', enum: ['REAL', 'SALES', 'SCAM'] },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string', minLength: 1, maxLength: 200 },
    summary: { type: 'string', maxLength: 400 },
    caller_name: { type: ['string', 'null'], maxLength: 60 },
    callback_number: { type: ['string', 'null'], pattern: '^\\+[1-9][0-9]{6,14}$' },
    number_refused: { type: 'boolean', default: false },
    ticks: {
      type: 'array',
      uniqueItems: true,
      items: { enum: ['please_call', 'will_call_again', 'wants_to_meet', 'urgent'] },
    },
    claims_real: { type: 'boolean', default: false },
    caller_lang: { type: ['string', 'null'], enum: ['en', 'ru', 'tg', null] },
  },
  additionalProperties: true,
} as const;
