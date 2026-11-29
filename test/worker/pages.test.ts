// @project core
import { describe, expect, it } from 'vitest';
import { PAGES, resolvePage } from '../../src/shared/pages';

// US-09.1, 09.2: one config object keyed by PageId, and a resolver that
// accepts only an exact own key. Field names follow call-page design 4.1.

const KEY_FIELDS = [
  'greetingKey',
  'tapeLabelKey',
  'titleKey',
  'subKey',
  'endedSubKey',
] as const;

describe('PAGES', () => {
  it('has exactly the keys default and page100', () => {
    expect(Object.keys(PAGES).sort()).toEqual(['default', 'page100']);
  });

  it('gives every entry a greeting key, a label key and the copy keys', () => {
    for (const [id, page] of Object.entries(PAGES)) {
      for (const field of KEY_FIELDS) {
        const value: unknown = (page as Record<string, unknown>)[field];
        expect(typeof value, `${id}.${field}`).toBe('string');
        expect((value as string).length, `${id}.${field}`).toBeGreaterThan(0);
      }
    }
  });

  it('keeps the standard greeting key on default and a different one on page100', () => {
    expect(PAGES.default.greetingKey).toBe('greeting');
    expect(PAGES.page100.greetingKey).not.toBe(PAGES.default.greetingKey);
  });

  it('is frozen, the object and every entry', () => {
    expect(Object.isFrozen(PAGES)).toBe(true);
    for (const page of Object.values(PAGES)) {
      expect(Object.isFrozen(page)).toBe(true);
    }
  });

  it('rejects writes to the config', () => {
    const mutable = PAGES as unknown as Record<string, unknown>;
    expect(() => {
      mutable['extra'] = {};
    }).toThrow();
    expect(Object.keys(PAGES).sort()).toEqual(['default', 'page100']);
  });
});

describe('resolvePage', () => {
  it('returns page100 only for the exact key', () => {
    expect(resolvePage('page100')).toBe('page100');
  });

  it('returns default for the exact key default', () => {
    expect(resolvePage('default')).toBe('default');
  });

  it.each([
    ['undefined', undefined],
    ['empty string', ''],
    ['upper case', 'PAGE100'],
    ['mixed case', 'Page100'],
    ['padded', ' page100'],
    ['trailing space', 'page100 '],
    ['__proto__', '__proto__'],
    ['constructor', 'constructor'],
    ['toString', 'toString'],
    ['hasOwnProperty', 'hasOwnProperty'],
    ['other string', 'page101'],
    ['path-like', '../page100'],
  ])('returns default for %s', (_name, input) => {
    expect(resolvePage(input)).toBe('default');
  });

  it('returns default for non-string input without throwing', () => {
    for (const input of [null, 0, 1, true, {}, [], ['page100'], () => 'page100']) {
      expect(resolvePage(input as unknown as string)).toBe('default');
    }
  });

  it('always returns a key of PAGES', () => {
    for (const input of ['page100', 'default', 'x', '', undefined]) {
      expect(Object.keys(PAGES)).toContain(resolvePage(input));
    }
  });
});
