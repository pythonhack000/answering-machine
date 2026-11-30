import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { pickVoice, speechLang, type VoiceInfo } from '../../src/call/speech/voices';
import { RUNS } from '../core/helpers/fc-runs';

type Lang = 'en' | 'ru' | 'tg';

const arbLang: fc.Arbitrary<Lang> = fc.constantFrom<Lang>('en', 'ru', 'tg');

// Voice language tags as engines report them: hyphen and underscore forms, odd case,
// regional variants, a bare code, a longer code that must not match, and junk.
const LANG_TAGS = [
  'en-US', 'en_US', 'EN-us', 'en-GB', 'en_AU', 'en',
  'ru-RU', 'ru_RU', 'RU-ru', 'ru-KZ', 'ru',
  'tg-TJ', 'tg', 'de-DE', 'fr-FR', 'eng-US', 'rus', '', 'e',
] as const;

const arbVoices: fc.Arbitrary<VoiceInfo[]> = fc
  .array(
    fc.record({
      lang: fc.constantFrom(...LANG_TAGS),
      localService: fc.boolean(),
      isDefault: fc.boolean(),
    }),
    { maxLength: 12 },
  )
  .map((rows) => rows.map((r, i) => ({ name: `voice-${i}`, ...r })));

const norm = (tag: string): string => tag.replace(/_/g, '-').toLowerCase();
const subtagOf = (tag: string): string => norm(tag).split('-')[0] ?? '';

// Independent oracle for the preference tiers of design 7.1. Lower is better, null is no match.
function tier(v: VoiceInfo, lang: Lang): number | null {
  const target = speechLang(lang);
  if (norm(v.lang) === target.toLowerCase()) return v.localService ? 1 : 3;
  if (subtagOf(v.lang) === subtagOf(target)) return v.localService ? 2 : 4;
  return null;
}

// Shuffles by a list of sort keys, so fast-check can shrink the permutation.
function permute<T>(items: readonly T[], keys: readonly number[]): T[] {
  return items
    .map((item, i) => ({ item, key: keys[i] ?? 0, i }))
    .sort((a, b) => a.key - b.key || a.i - b.i)
    .map((x) => x.item);
}

const arbCase = fc
  .tuple(arbVoices, arbLang)
  .chain(([voices, lang]) =>
    fc.tuple(
      fc.constant(voices),
      fc.constant(lang),
      fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: voices.length, maxLength: voices.length }),
    ),
  );

describe('pickVoice property (PW-21)', () => {
  it('returns a voice with the target language subtag, engine_default for an empty list, or none', () => {
    fc.assert(
      fc.property(arbVoices, arbLang, (voices, lang) => {
        const choice = pickVoice(voices, lang);
        if (choice.tag === 'voice') {
          expect(voices).toContain(choice.voice);
          expect(subtagOf(choice.voice.lang)).toBe(subtagOf(speechLang(lang)));
        } else if (choice.tag === 'engine_default') {
          expect(voices.length).toBe(0);
        } else {
          expect(voices.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('gives engine_default for an empty list and never for a non-empty one', () => {
    fc.assert(
      fc.property(arbVoices, arbLang, (voices, lang) => {
        expect(pickVoice(voices, lang).tag === 'engine_default').toBe(voices.length === 0);
      }),
      { numRuns: RUNS },
    );
  });

  it('gives none exactly when the list is non-empty and no voice matches', () => {
    fc.assert(
      fc.property(arbVoices, arbLang, (voices, lang) => {
        const anyMatch = voices.some((v) => tier(v, lang) !== null);
        const choice = pickVoice(voices, lang);
        if (voices.length > 0) {
          expect(choice.tag === 'none').toBe(!anyMatch);
          expect(choice.tag === 'voice').toBe(anyMatch);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('picks a voice from the best available tier, and the default one among equals', () => {
    fc.assert(
      fc.property(arbVoices, arbLang, (voices, lang) => {
        const choice = pickVoice(voices, lang);
        if (choice.tag !== 'voice') return;
        const ranked = voices.flatMap((v) => {
          const t = tier(v, lang);
          return t === null ? [] : [{ v, t }];
        });
        const best = Math.min(...ranked.map((r) => r.t));
        expect(tier(choice.voice, lang)).toBe(best);
        const inBest = ranked.filter((r) => r.t === best).map((r) => r.v);
        if (inBest.some((v) => v.isDefault)) expect(choice.voice.isDefault).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('gives an equivalent result for any permutation of the same voices', () => {
    fc.assert(
      fc.property(arbCase, ([voices, lang, keys]) => {
        const a = pickVoice(voices, lang);
        const b = pickVoice(permute(voices, keys), lang);
        expect(b.tag).toBe(a.tag);
        if (a.tag === 'voice' && b.tag === 'voice') {
          // Equal voices may be interchangeable in the same tier, so compare what the choice rests on.
          expect(tier(b.voice, lang)).toBe(tier(a.voice, lang));
          expect(b.voice.isDefault).toBe(a.voice.isDefault);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('gives the identical voice for any permutation when the best choice is unique', () => {
    fc.assert(
      fc.property(arbCase, ([voices, lang, keys]) => {
        const ranked = voices.flatMap((v) => {
          const t = tier(v, lang);
          return t === null ? [] : [{ v, t }];
        });
        fc.pre(ranked.length > 0);
        const best = Math.min(...ranked.map((r) => r.t));
        const inBest = ranked.filter((r) => r.t === best).map((r) => r.v);
        const defaults = inBest.filter((v) => v.isDefault);
        const contenders = defaults.length > 0 ? defaults : inBest;
        fc.pre(contenders.length === 1);
        const a = pickVoice(voices, lang);
        const b = pickVoice(permute(voices, keys), lang);
        expect(a).toEqual({ tag: 'voice', voice: contenders[0] });
        expect(b).toEqual(a);
      }),
      { numRuns: RUNS },
    );
  });

  it('is deterministic for the same input', () => {
    fc.assert(
      fc.property(arbVoices, arbLang, (voices, lang) => {
        expect(pickVoice(voices, lang)).toEqual(pickVoice(voices, lang));
      }),
      { numRuns: RUNS },
    );
  });

  it('gives tg the same choice as ru, because both are spoken with a Russian voice', () => {
    fc.assert(
      fc.property(arbVoices, (voices) => {
        expect(pickVoice(voices, 'tg')).toEqual(pickVoice(voices, 'ru'));
      }),
      { numRuns: RUNS },
    );
  });
});
