// @project core
import { describe, expect, it } from 'vitest';
import { isQuotaError, mapWhisperLang } from '../../src/worker/ai-errors';
import {
  QUOTA_CODE,
  QUOTA_MESSAGE,
  genericFailure,
  nonQuotaErrors,
  notErrorValues,
  quotaErrorNested,
  quotaErrorNestedObject,
  quotaErrorObject,
  quotaErrorWithMessage,
  quotaErrors,
  timeoutError,
  unrelatedError,
} from './helpers/fixtures/errors';

// W28 (US-04.2, design 9). The quota match lives only in ai-errors.ts, so this
// file pins it against the recorded shapes from W27. The shapes are recalled,
// not captured yet (O-11): when scripts/smoke-ai.ts sees the real error, update
// the fixtures first and this test follows.

describe('isQuotaError', () => {
  it('is true for an Error whose message carries the quota text', () => {
    expect(isQuotaError(quotaErrorWithMessage)).toBe(true);
  });

  it('is true for a plain error object with the quota code', () => {
    expect(isQuotaError(quotaErrorObject)).toBe(true);
  });

  it('is true when the quota error sits in a nested cause', () => {
    expect(isQuotaError(quotaErrorNested)).toBe(true);
    expect(isQuotaError(quotaErrorNestedObject)).toBe(true);
  });

  it('is true for every recorded quota shape', () => {
    for (const e of quotaErrors) {
      expect(isQuotaError(e)).toBe(true);
    }
  });

  it('matches the code alone, without the message text', () => {
    expect(isQuotaError({ code: QUOTA_CODE, message: 'something else' })).toBe(true);
    expect(isQuotaError({ code: QUOTA_CODE })).toBe(true);
  });

  it('matches the message text alone, in any letter case, without a code', () => {
    expect(isQuotaError(new Error('You have used up your DAILY FREE ALLOCATION of neurons'))).toBe(true);
    expect(isQuotaError({ message: QUOTA_MESSAGE.toLowerCase() })).toBe(true);
  });

  it('is false for a timeout', () => {
    expect(isQuotaError(timeoutError)).toBe(false);
  });

  it('is false for a generic capacity failure and an unrelated error', () => {
    expect(isQuotaError(genericFailure)).toBe(false);
    expect(isQuotaError(unrelatedError)).toBe(false);
  });

  it('is false for every recorded non-quota error', () => {
    for (const e of nonQuotaErrors) {
      expect(isQuotaError(e)).toBe(false);
    }
  });

  it('is false for a nested cause that is not a quota error', () => {
    const wrapped = new Error('Failed to run the model', { cause: timeoutError });
    expect(isQuotaError(wrapped)).toBe(false);
  });

  it('is false for a different numeric code', () => {
    expect(isQuotaError({ code: 3040, message: 'Capacity temporarily exceeded' })).toBe(false);
  });

  it('never throws on null, a string or a number, and says false for them', () => {
    expect(() => isQuotaError(null)).not.toThrow();
    expect(() => isQuotaError('a string')).not.toThrow();
    expect(() => isQuotaError(42)).not.toThrow();
    expect(isQuotaError(null)).toBe(false);
    expect(isQuotaError('a string')).toBe(false);
    expect(isQuotaError(42)).toBe(false);
  });

  it('never throws on any recorded non-error value, and says false for each', () => {
    for (const v of notErrorValues) {
      expect(() => isQuotaError(v)).not.toThrow();
      expect(isQuotaError(v)).toBe(false);
    }
  });

  it('never throws on a cause chain that loops back on itself', () => {
    const a: { message: string; cause?: unknown } = { message: 'outer' };
    const b: { message: string; cause?: unknown } = { message: 'inner', cause: a };
    a.cause = b;
    expect(() => isQuotaError(a)).not.toThrow();
    expect(isQuotaError(a)).toBe(false);
  });
});

describe('mapWhisperLang', () => {
  it('maps the English codes and names to en', () => {
    expect(mapWhisperLang('en')).toBe('en');
    expect(mapWhisperLang('english')).toBe('en');
  });

  it('maps the Russian codes and names to ru', () => {
    expect(mapWhisperLang('ru')).toBe('ru');
    expect(mapWhisperLang('russian')).toBe('ru');
  });

  it('maps the Tajik codes and names to tg', () => {
    expect(mapWhisperLang('tg')).toBe('tg');
    expect(mapWhisperLang('tajik')).toBe('tg');
  });

  it('ignores letter case', () => {
    expect(mapWhisperLang('EN')).toBe('en');
    expect(mapWhisperLang('English')).toBe('en');
    expect(mapWhisperLang('RU')).toBe('ru');
    expect(mapWhisperLang('Russian')).toBe('ru');
    expect(mapWhisperLang('Tg')).toBe('tg');
    expect(mapWhisperLang('TAJIK')).toBe('tg');
  });

  it('passes other codes through, lower-cased', () => {
    expect(mapWhisperLang('fa')).toBe('fa');
    expect(mapWhisperLang('FA')).toBe('fa');
    expect(mapWhisperLang('Persian')).toBe('persian');
    expect(mapWhisperLang('de')).toBe('de');
  });

  it('returns null for empty input', () => {
    expect(mapWhisperLang('')).toBeNull();
  });
});
