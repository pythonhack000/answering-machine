import { describe, expect, it } from 'vitest';
import { PAGES, pageFromSearch } from '../../src/shared/pages';
import type { PageId } from '../../src/shared/pages';
import { I18N } from '../../src/shared/i18n/index';
import type { I18nKey } from '../../src/shared/i18n/keys';

const PAGE_KEY_FIELDS = ['tapeLabelKey', 'titleKey', 'subKey', 'greetingKey', 'endedSubKey'] as const;

const pageIds = Object.keys(PAGES) as PageId[];

describe('pageFromSearch', () => {
  it('maps ?from=page100 to page100', () => {
    expect(pageFromSearch('?from=page100')).toBe('page100');
  });

  it('accepts the value with other parameters around it', () => {
    expect(pageFromSearch('?x=1&from=page100&y=2')).toBe('page100');
  });

  it('accepts a search string without the leading question mark', () => {
    expect(pageFromSearch('from=page100')).toBe('page100');
  });

  it('maps ?from=default to default', () => {
    expect(pageFromSearch('?from=default')).toBe('default');
  });

  it.each([
    ['missing search', ''],
    ['only a question mark', '?'],
    ['empty value', '?from='],
    ['no from parameter', '?other=page100'],
    ['unknown value', '?from=x'],
    ['wrong case', '?from=PAGE100'],
    ['trailing space', '?from=page100%20'],
    ['__proto__', '?from=__proto__'],
    ['constructor', '?from=constructor'],
    ['toString', '?from=toString'],
    ['hasOwnProperty', '?from=hasOwnProperty'],
  ])('gives default for %s', (_name, search) => {
    expect(pageFromSearch(search)).toBe('default');
  });
});

describe('PAGES', () => {
  it('has default and page100', () => {
    expect(pageIds.slice().sort()).toEqual(['default', 'page100']);
  });

  it.each(pageIds)('entry %s has the five page keys as non-empty strings and greetingClip', (id) => {
    const entry: Record<string, unknown> = PAGES[id];
    for (const field of PAGE_KEY_FIELDS) {
      expect(typeof entry[field]).toBe('string');
      expect(entry[field]).not.toBe('');
    }
    expect(typeof entry['greetingClip']).toBe('boolean');
  });

  it('default has greetingClip true and page100 has false', () => {
    expect(PAGES.default.greetingClip).toBe(true);
    expect(PAGES.page100.greetingClip).toBe(false);
  });

  it.each(pageIds)('every page key of %s exists in the i18n table of every language', (id) => {
    const entry: Record<string, unknown> = PAGES[id];
    for (const field of PAGE_KEY_FIELDS) {
      const key = entry[field] as I18nKey;
      for (const lang of ['en', 'ru', 'tg'] as const) {
        expect(Object.prototype.hasOwnProperty.call(I18N[lang], key), `${lang}:${key}`).toBe(true);
      }
    }
  });

  it('the default copy has no car text (C-2)', () => {
    const entry: Record<string, unknown> = PAGES.default;
    for (const field of PAGE_KEY_FIELDS) {
      const key = entry[field] as I18nKey;
      expect(I18N.en[key]).not.toMatch(/\bcars?\b/i);
      expect(I18N.ru[key]).not.toMatch(/автомобил|\bавто\b/i);
    }
  });
});
