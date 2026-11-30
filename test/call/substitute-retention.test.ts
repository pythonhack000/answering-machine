/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { substituteRetention } from '../../scripts/substitute-retention';
import { RETENTION_DAYS } from '../../src/shared/retention';

// Guard (US-23.9, US-23.10): the privacy page states the retention period, and the number must come
// from `RETENTION_DAYS`, not from text typed three times. The build step replaces the placeholder in
// `privacy.html`; this function is the pure part of it. A leftover placeholder or a bad number must
// fail the build, never ship a page that says "{{RETENTION_DAYS}} days".

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PLACEHOLDER = '{{RETENTION_DAYS}}';

describe('substituteRetention: replacement', () => {
  it('replaces one placeholder with the number', () => {
    expect(substituteRetention(`<p>Kept for ${PLACEHOLDER} days.</p>`, 30)).toBe('<p>Kept for 30 days.</p>');
  });

  it('replaces every placeholder, not only the first', () => {
    const html = `<p>${PLACEHOLDER}</p><p>${PLACEHOLDER}</p><p>${PLACEHOLDER} ${PLACEHOLDER}</p>`;
    expect(substituteRetention(html, 7)).toBe('<p>7</p><p>7</p><p>7 7</p>');
  });

  it('returns a page without placeholders unchanged', () => {
    const html = '<p>No number here.</p>';
    expect(substituteRetention(html, 30)).toBe(html);
  });

  it('uses the number as written, with no padding or separators', () => {
    expect(substituteRetention(`a${PLACEHOLDER}b`, 1)).toBe('a1b');
    expect(substituteRetention(`a${PLACEHOLDER}b`, 365)).toBe('a365b');
  });

  it('leaves the text around the placeholder untouched, including other braces and $ patterns', () => {
    const html = `<p>{ x } $& $1 ${PLACEHOLDER} $$</p>`;
    expect(substituteRetention(html, 30)).toBe('<p>{ x } $& $1 30 $$</p>');
  });
});

describe('substituteRetention: failures', () => {
  it.each([0, -1, -30, 1.5, 30.0001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'throws for days = %s',
    (days) => {
      expect(() => substituteRetention(`<p>${PLACEHOLDER}</p>`, days)).toThrow();
    },
  );

  it('throws for a bad number even when the page has no placeholder', () => {
    expect(() => substituteRetention('<p>none</p>', 0)).toThrow();
  });

  it('throws for a number that is not a safe integer', () => {
    expect(() => substituteRetention(`<p>${PLACEHOLDER}</p>`, Number.MAX_SAFE_INTEGER + 2)).toThrow();
  });

  it('throws on a leftover placeholder with different spacing', () => {
    expect(() => substituteRetention('<p>{{ RETENTION_DAYS }} days</p>', 30)).toThrow();
    expect(() => substituteRetention(`<p>${PLACEHOLDER} and {{RETENTION_DAYS }}</p>`, 30)).toThrow();
  });
});

describe('substituteRetention: the real privacy.html', () => {
  const source = (): string => readFileSync(join(ROOT, 'privacy.html'), 'utf8');

  // Same section match as test/call/privacy.test.ts, on markup with comments removed.
  const sectionBodies = (html: string): Map<string, string> => {
    const out = new Map<string, string>();
    const clean = html.replace(/<!--[\s\S]*?-->/g, '');
    for (const m of clean.matchAll(/<section\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/section>/gi)) {
      const id = /\bid\s*=\s*["']([^"']*)["']/i.exec(m[1] ?? '')?.[1];
      if (id !== undefined) out.set(id, m[2] ?? '');
    }
    return out;
  };

  it('has the placeholder in the source, so the substitution has something to do', () => {
    expect(source()).toContain(PLACEHOLDER);
  });

  it('leaves no placeholder behind and puts RETENTION_DAYS in all three sections', () => {
    const built = substituteRetention(source(), RETENTION_DAYS);
    expect(built).not.toContain('{{');
    expect(built).not.toContain('RETENTION_DAYS');

    const bodies = sectionBodies(built);
    expect([...bodies.keys()].sort()).toEqual(['en', 'ru', 'tg']);
    for (const [lang, body] of bodies) {
      const text = body.replace(/<[^>]*>/g, ' ');
      expect(new RegExp(`(^|\\D)${RETENTION_DAYS}(\\D|$)`).test(text), `section ${lang} states ${RETENTION_DAYS}`).toBe(true);
    }
  });

  it('gives the same count of numbers as the source had placeholders', () => {
    const src = source();
    const before = src.split(PLACEHOLDER).length - 1;
    const built = substituteRetention(src, RETENTION_DAYS);
    expect(before).toBeGreaterThanOrEqual(3);
    expect(built.split(String(RETENTION_DAYS)).length - 1).toBeGreaterThanOrEqual(before);
  });

  it('changes only the placeholders: undoing the substitution restores the source', () => {
    const src = source();
    const built = substituteRetention(src, 9_999);
    expect(built.split('9999').join(PLACEHOLDER)).toBe(src);
  });
});
