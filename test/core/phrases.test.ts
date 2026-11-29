import { describe, expect, it } from 'vitest';
import { PHRASES } from '../../src/core/text/phrases';
import type { Lang } from '../../src/core/types';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const LISTS = [
  'real',
  'distress',
  'emergency',
  'refusal',
  'yes',
  'no',
  'verdict',
  'promise',
] as const;

// Phrases are stored already normalised (lower-case, no punctuation), so the
// comparison here only folds Unicode form and drops the combining acute that
// voice.md carries in one Tajik phrase.
function fold(s: string): string {
  return s.normalize('NFC').replace(/\u0301/g, '').toLowerCase();
}

function hasAny(list: readonly string[], variants: readonly string[]): boolean {
  const folded = new Set(list.map(fold));
  return variants.some((v) => folded.has(fold(v)));
}

describe('PHRASES', () => {
  for (const lang of LANGS) {
    describe(lang, () => {
      for (const name of LISTS) {
        it(`has a non-empty ${name} list`, () => {
          const list = PHRASES[lang][name];
          expect(Array.isArray(list)).toBe(true);
          expect(list.length).toBeGreaterThan(0);
        });

        it(`${name} entries are lower-case, unpunctuated and trimmed`, () => {
          for (const phrase of PHRASES[lang][name]) {
            expect(phrase.length).toBeGreaterThan(0);
            expect(phrase).toBe(phrase.toLowerCase());
            expect(phrase).toBe(phrase.trim());
            expect(phrase).not.toMatch(/\s{2,}/);
            // Letters, combining marks and single spaces only.
            expect(phrase).toMatch(/^[\p{L}\p{M}]+(?: [\p{L}\p{M}]+)*$/u);
          }
        });
      }
    });
  }

  describe('real phrases named in voice.md', () => {
    it('en', () => {
      const list = PHRASES.en.real;
      expect(hasAny(list, ['i am a real buyer'])).toBe(true);
      expect(hasAny(list, ['i am a real person', 'im a real person', 'i m a real person'])).toBe(
        true,
      );
      expect(
        hasAny(list, ['this isnt a scam', 'this isn t a scam', 'this is not a scam']),
      ).toBe(true);
      expect(
        hasAny(list, ['i am a real customer', 'im a real customer', 'i m a real customer']),
      ).toBe(true);
    });

    it('ru', () => {
      const list = PHRASES.ru.real;
      expect(hasAny(list, ['я реальный покупатель'])).toBe(true);
      expect(hasAny(list, ['я настоящий человек'])).toBe(true);
      expect(hasAny(list, ['это не обман'])).toBe(true);
    });

    it('tg', () => {
      const list = PHRASES.tg.real;
      // voice.md spells the first phrase with a stray combining acute, so both
      // the plain and the typed-out form are accepted.
      expect(hasAny(list, ['ман харидори воқеӣ ҳастам', 'ман харидори воқейӣ ҳастам'])).toBe(true);
      expect(hasAny(list, ['ман одами воқеӣ ҳастам'])).toBe(true);
    });
  });
});
