// Property 14: Every error code maps to a translated key (Requirements 15.5, 15.8).
//
// Contract assumed from the design (Components and Interfaces, error-map.ts):
//   errorKeyFor(code: ErrorCode | 'network' | 'invalid_response'): I18nKey
// The set of inputs is finite, so this is an exhaustive loop and not a fast-check run.
// The tests do not fix which key a code maps to, only that the key exists, is non-empty
// in en, ru and tg, and that the mapping is total and does not throw.

import { describe, expect, it } from 'vitest';
import type { Lang } from '../../../../src/core/index';
import type { ErrorCode } from '../../../../src/shared/api';
import { I18N } from '../../../../src/shared/i18n/index';
import { errorKeyFor } from '../../../../src/web/deck/view/error-map';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

// A Record keyed by ErrorCode fails to compile when the server adds a code and this
// list is not updated, so the loop below cannot silently miss one.
const ERROR_CODE_SET: Readonly<Record<ErrorCode, true>> = {
  bad_request: true,
  unsupported_media_type: true,
  payload_too_large: true,
  audio_too_long: true,
  rate_limited: true,
  unauthorized: true,
  forbidden: true,
  not_found: true,
  busy: true,
  stale: true,
  setup_closed: true,
  not_live: true,
  ai_unavailable: true,
  internal: true,
};

const ALL_CODES: readonly (ErrorCode | 'network' | 'invalid_response')[] = [
  ...(Object.keys(ERROR_CODE_SET) as ErrorCode[]),
  'network',
  'invalid_response',
];

function valueOf(lang: Lang, key: string): unknown {
  return (I18N[lang] as Readonly<Record<string, unknown>>)[key];
}

describe('errorKeyFor', () => {
  it('covers every server ErrorCode plus network and invalid_response', () => {
    expect(ALL_CODES.length).toBe(Object.keys(ERROR_CODE_SET).length + 2);
    expect(new Set(ALL_CODES).size).toBe(ALL_CODES.length);
  });

  for (const code of ALL_CODES) {
    describe(code, () => {
      it('does not throw and returns a string key', () => {
        expect(() => errorKeyFor(code)).not.toThrow();
        expect(typeof errorKeyFor(code)).toBe('string');
        expect(errorKeyFor(code).length).toBeGreaterThan(0);
      });

      it('returns a key that exists in en, ru and tg with a non-empty string', () => {
        const key = errorKeyFor(code);
        for (const lang of LANGS) {
          expect(
            Object.prototype.hasOwnProperty.call(I18N[lang], key),
            `${lang}: ${code} -> ${key}`,
          ).toBe(true);
          const value = valueOf(lang, key);
          expect(typeof value, `${lang}.${key}`).toBe('string');
          expect((value as string).trim().length, `${lang}.${key}`).toBeGreaterThan(0);
        }
      });

      it('is deterministic', () => {
        expect(errorKeyFor(code)).toBe(errorKeyFor(code));
      });
    });
  }

  it('gives network and invalid_response their own lines, apart from internal', () => {
    // A lost connection and an unreadable reply are different problems from a server
    // fault, and the owner should be told which one happened (Requirement 15.8).
    const internal = errorKeyFor('internal');
    expect(errorKeyFor('network')).not.toBe(internal);
    expect(errorKeyFor('invalid_response')).not.toBe(internal);
    expect(errorKeyFor('network')).not.toBe(errorKeyFor('invalid_response'));
  });

  it('never puts a raw code or server message in the shown line', () => {
    // The line comes from the i18n table, so it must not be the code itself (15.5).
    for (const code of ALL_CODES) {
      const key = errorKeyFor(code);
      for (const lang of LANGS) {
        expect(valueOf(lang, key), `${lang}.${key}`).not.toBe(code);
      }
    }
  });
});
