// Recorded shapes of Workers AI failures and odd answers, as invented values.
// Nothing here came from a real caller. Used by ai-errors.test.ts and ai.test.ts.
//
// The quota text and code 4006 are recalled from Cloudflare's error for the spent
// Free allowance, not captured on this account yet (design 9, O-11). When
// scripts/smoke-ai.ts sees the real error, update these values and the date.
// Last reviewed: 2026-11-30.

export const QUOTA_CODE = 4006;

export const QUOTA_MESSAGE =
  '4006: you have used up your daily free allocation of 10,000 neurons, ' +
  "please upgrade to Cloudflare's Workers Paid plan if you would like to continue usage.";

// The binding rejects with an Error whose message carries the code and text.
export const quotaErrorWithMessage: Error = new Error(`AiError: ${QUOTA_MESSAGE}`);

// A plain object with a numeric code, as some runtime layers rethrow it.
export const quotaErrorObject: { readonly code: number; readonly message: string } = {
  code: QUOTA_CODE,
  message: QUOTA_MESSAGE,
};

// The quota error wrapped by a layer that only forwards `cause`.
export const quotaErrorNested: Error = new Error('Failed to run the model', {
  cause: quotaErrorWithMessage,
});

// Same, with the plain object as the cause.
export const quotaErrorNestedObject: Error = new Error('Failed to run the model', {
  cause: quotaErrorObject,
});

export const quotaErrors: readonly unknown[] = [
  quotaErrorWithMessage,
  quotaErrorObject,
  quotaErrorNested,
  quotaErrorNestedObject,
];

// Failures that must not count as quota.
export const timeoutError: Error = new Error('The operation was aborted due to timeout');

export const genericFailure: Error = new Error('AiError: 3040: Capacity temporarily exceeded, please try again.');

export const unrelatedError: Error = new TypeError('Cannot read properties of undefined');

export const nonQuotaErrors: readonly unknown[] = [timeoutError, genericFailure, unrelatedError];

// Values a caller might pass that are not errors at all. isQuotaError must not throw on them.
export const notErrorValues: readonly unknown[] = [null, undefined, 'a string', 42, {}, []];

// Chat answers, in the shape the binding returns (choices[0].message.content).
export const chatAnswerOk: unknown = {
  choices: [{ message: { role: 'assistant', content: '{"text":"Which company is this?"}' } }],
};

export const chatAnswerEmpty: unknown = {
  choices: [{ message: { role: 'assistant', content: '' } }],
};

export const chatAnswerNoChoices: unknown = { choices: [] };

export const chatAnswerNonString: unknown = {
  choices: [{ message: { role: 'assistant', content: { text: 'not a string' } } }],
};

// Whisper answers.
export const whisperWithInfo: unknown = {
  text: 'Здравствуйте, я звоню по объявлению.',
  transcription_info: { language: 'ru', language_probability: 0.98, duration: 7.4 },
};

// Language only, no duration: durationMs must come back null.
export const whisperWithInfoNoDuration: unknown = {
  text: 'Hello, I am calling about the listing.',
  transcription_info: { language: 'en' },
};

export const whisperWithoutInfo: unknown = {
  text: 'Hello, I am calling about the listing.',
};
