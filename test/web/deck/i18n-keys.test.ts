import { describe, expect, it } from 'vitest';
import type { Lang } from '../../../src/core/index';
import type { ErrorCode } from '../../../src/shared/api';
import { I18N } from '../../../src/shared/i18n/index';
import { errorKeyFor } from '../../../src/web/deck/view/error-map';

// Requirements 14.9, 15.8: every deck string exists in en, ru and tg, and every error
// line the deck can show has a translation.

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

// A Record keyed by ErrorCode fails to compile when the server adds a code and this
// list is not updated.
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
const ERROR_CODES = Object.keys(ERROR_CODE_SET) as ErrorCode[];
const DECK_ONLY_CODES = ['network', 'invalid_response'] as const;

function keysOf(lang: Lang): string[] {
  return Object.keys(I18N[lang]);
}

function deckKeysOf(lang: Lang): string[] {
  return keysOf(lang).filter((key) => key.startsWith('deck_'));
}

function valueOf(lang: Lang, key: string): unknown {
  return (I18N[lang] as Readonly<Record<string, unknown>>)[key];
}

describe('deck i18n keys', () => {
  it('has deck_* keys in the English table', () => {
    expect(deckKeysOf('en').length).toBeGreaterThan(0);
  });

  it('has the same deck_* keys in en, ru and tg', () => {
    const all = new Set<string>();
    for (const lang of LANGS) for (const key of deckKeysOf(lang)) all.add(key);
    for (const lang of LANGS) {
      const missing = [...all].filter((key) => !Object.prototype.hasOwnProperty.call(I18N[lang], key));
      expect({ lang, missing }).toEqual({ lang, missing: [] });
    }
  });

  it('has a non-empty string for every deck_* key in every language', () => {
    for (const lang of LANGS) {
      for (const key of deckKeysOf(lang)) {
        const value = valueOf(lang, key);
        expect(typeof value, `${lang}.${key}`).toBe('string');
        expect((value as string).trim().length, `${lang}.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('has the {time} placeholder in deck_haunt_counter in every language', () => {
    for (const lang of LANGS) {
      expect(valueOf(lang, 'deck_haunt_counter'), lang).toContain('{time}');
    }
  });

  it('maps every ErrorCode and every deck-only code to a key that exists in en, ru and tg', () => {
    const codes: readonly (ErrorCode | 'network' | 'invalid_response')[] = [
      ...ERROR_CODES,
      ...DECK_ONLY_CODES,
    ];
    for (const code of codes) {
      const key = errorKeyFor(code);
      for (const lang of LANGS) {
        expect(Object.prototype.hasOwnProperty.call(I18N[lang], key), `${lang}: ${code} -> ${key}`).toBe(true);
        const value = valueOf(lang, key);
        expect(typeof value, `${lang}.${key}`).toBe('string');
        expect((value as string).trim().length, `${lang}.${key}`).toBeGreaterThan(0);
      }
    }
  });
});
