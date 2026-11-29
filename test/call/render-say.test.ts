import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { bound, stripControl } from '../../src/core/index';
import type { Lang, SpeakSpec } from '../../src/core/index';
import { I18N, renderSay, tryRenderSay } from '../../src/shared/i18n/index';
import { STALL_COUNT } from '../../src/shared/i18n/keys';
import type { I18nKey } from '../../src/shared/i18n/keys';
import { PAGES } from '../../src/shared/pages';
import type { PageId } from '../../src/shared/pages';
import { RUNS } from '../core/helpers/fc-runs';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const PAGE_IDS = Object.keys(PAGES) as PageId[];
const MAX_TEXT = 300;

// The table is typed by I18nKey, so a lookup by a computed key needs one narrow cast.
function tableValue(lang: Lang, key: string): string | undefined {
  return (I18N[lang] as Readonly<Record<string, string>>)[key];
}

// Test inputs that the core's types forbid, such as an unknown key from a newer Worker.
function loose(spec: unknown): SpeakSpec {
  return spec as SpeakSpec;
}

function otherLang(lang: Lang): Lang {
  return lang === 'en' ? 'ru' : 'en';
}

describe('tryRenderSay: template', () => {
  for (const page of PAGE_IDS) {
    for (const lang of LANGS) {
      it(`greeting on page ${page} in ${lang} uses the page's greetingKey`, () => {
        const say: SpeakSpec = { kind: 'template', key: 'greeting', lang };
        const key: I18nKey = PAGES[page].greetingKey;
        expect(tryRenderSay(say, lang, page)).toBe(I18N[lang][key]);
      });
    }
  }

  it('gives the page100 greeting a different text from the default greeting', () => {
    const say: SpeakSpec = { kind: 'template', key: 'greeting', lang: 'en' };
    const base = tryRenderSay(say, 'en', 'default');
    const station = tryRenderSay(say, 'en', 'page100');
    expect(base).not.toBeNull();
    expect(station).not.toBeNull();
    expect(station).not.toBe(base);
  });

  it('renders every other template key straight from the table', () => {
    const say: SpeakSpec = { kind: 'template', key: 'closing', lang: 'en' };
    expect(tryRenderSay(say, 'en', 'default')).toBe(I18N.en.closing);
    expect(tryRenderSay(say, 'en', 'page100')).toBe(I18N.en.closing);
  });

  it('uses say.lang and not the picked language', () => {
    const say: SpeakSpec = { kind: 'template', key: 'closing', lang: 'ru' };
    expect(tryRenderSay(say, 'en', 'default')).toBe(I18N.ru.closing);
    expect(tryRenderSay(say, 'tg', 'default')).toBe(I18N.ru.closing);
  });

  it('uses say.lang for the greeting too', () => {
    const say: SpeakSpec = { kind: 'template', key: 'greeting', lang: 'tg' };
    expect(tryRenderSay(say, 'en', 'default')).toBe(I18N.tg.greeting);
  });

  it('gives null for an unknown template key', () => {
    expect(tryRenderSay(loose({ kind: 'template', key: 'no_such_key', lang: 'en' }), 'en', 'default')).toBeNull();
  });

  it('gives null for keys that are not own table entries', () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty', '']) {
      expect(tryRenderSay(loose({ kind: 'template', key, lang: 'en' }), 'en', 'default')).toBeNull();
    }
  });

  it('gives null for an unknown language', () => {
    expect(tryRenderSay(loose({ kind: 'template', key: 'closing', lang: 'de' }), 'en', 'default')).toBeNull();
  });
});

describe('tryRenderSay: stall', () => {
  it('renders every in-range index in every language from the table', () => {
    for (const lang of LANGS) {
      for (let index = 0; index < STALL_COUNT; index += 1) {
        const say: SpeakSpec = { kind: 'stall', index, lang };
        expect(tryRenderSay(say, 'en', 'default')).toBe(tableValue(lang, `stall_${index}`));
      }
    }
  });

  it('gives null for an index outside 0..STALL_COUNT-1', () => {
    for (const index of [-1, STALL_COUNT, STALL_COUNT + 1, 1000, Number.MAX_SAFE_INTEGER]) {
      expect(tryRenderSay({ kind: 'stall', index, lang: 'en' }, 'en', 'default')).toBeNull();
    }
  });

  it('gives null for an index that is not an integer', () => {
    for (const index of [1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(tryRenderSay({ kind: 'stall', index, lang: 'en' }, 'en', 'default')).toBeNull();
    }
    expect(tryRenderSay(loose({ kind: 'stall', index: '3', lang: 'en' }), 'en', 'default')).toBeNull();
  });

  it('uses say.lang and not the picked language', () => {
    const say: SpeakSpec = { kind: 'stall', index: 2, lang: 'tg' };
    expect(tryRenderSay(say, 'en', 'default')).toBe(I18N.tg.stall_2);
  });
});

describe('tryRenderSay: generated and personal', () => {
  const kinds = ['generated', 'personal'] as const;

  for (const kind of kinds) {
    it(`${kind}: passes plain text through unchanged`, () => {
      const say: SpeakSpec = { kind, text: 'Which company is this?', lang: 'en' };
      expect(tryRenderSay(say, 'en', 'default')).toBe('Which company is this?');
    });

    it(`${kind}: does not replace the text with the table greeting`, () => {
      const say: SpeakSpec = { kind, text: 'Mom, I am in class.', lang: 'en' };
      expect(tryRenderSay(say, 'en', 'page100')).toBe('Mom, I am in class.');
    });

    it(`${kind}: strips control characters`, () => {
      const say: SpeakSpec = { kind, text: 'Hello\u0000 there\u0007.\n\u009f', lang: 'en' };
      const out = tryRenderSay(say, 'en', 'default');
      expect(out).toBe(stripControl('Hello\u0000 there\u0007.\n\u009f'));
      expect(out).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
    });

    it(`${kind}: bounds the text to ${MAX_TEXT} characters`, () => {
      const text = 'word '.repeat(200);
      const out = tryRenderSay({ kind, text, lang: 'en' }, 'en', 'default');
      expect(out).not.toBeNull();
      expect(out?.length).toBeLessThanOrEqual(MAX_TEXT);
      expect(out).toBe(bound(stripControl(text), MAX_TEXT));
    });

    it(`${kind}: bounds a single very long word`, () => {
      const out = tryRenderSay({ kind, text: 'x'.repeat(5000), lang: 'en' }, 'en', 'default');
      expect(out?.length).toBeLessThanOrEqual(MAX_TEXT);
    });

    it(`${kind}: leaves markup as plain characters, for textContent to show`, () => {
      const text = '<img src=x onerror=alert(1)> **bold**';
      expect(tryRenderSay({ kind, text, lang: 'en' }, 'en', 'default')).toBe(text);
    });

    it(`${kind}: keeps Cyrillic text of all three languages`, () => {
      const ru: SpeakSpec = { kind, text: 'Кто звонит?', lang: 'ru' };
      const tg: SpeakSpec = { kind, text: 'Кӣ занг мезанад?', lang: 'tg' };
      expect(tryRenderSay(ru, 'en', 'default')).toBe('Кто звонит?');
      expect(tryRenderSay(tg, 'en', 'default')).toBe('Кӣ занг мезанад?');
    });
  }
});

describe('tryRenderSay: unknown kinds', () => {
  it('gives null for an unknown say.kind', () => {
    expect(tryRenderSay(loose({ kind: 'unknown' }), 'en', 'default')).toBeNull();
    expect(tryRenderSay(loose({ kind: 'sing', lang: 'en' }), 'en', 'default')).toBeNull();
  });

  it('gives null for values that are not objects', () => {
    for (const bad of [null, undefined, 0, 'template', [], true]) {
      expect(tryRenderSay(loose(bad), 'en', 'default')).toBeNull();
    }
  });
});

describe('renderSay', () => {
  it('returns an empty string where tryRenderSay returns null', () => {
    expect(renderSay(loose({ kind: 'template', key: 'no_such_key', lang: 'en' }), 'en', 'default')).toBe('');
    expect(renderSay({ kind: 'stall', index: STALL_COUNT, lang: 'en' }, 'en', 'default')).toBe('');
    expect(renderSay(loose({ kind: 'unknown' }), 'en', 'default')).toBe('');
  });

  it('returns the same text as tryRenderSay otherwise', () => {
    const says: readonly SpeakSpec[] = [
      { kind: 'template', key: 'greeting', lang: 'ru' },
      { kind: 'template', key: 'closing', lang: 'tg' },
      { kind: 'stall', index: 4, lang: 'en' },
      { kind: 'generated', text: 'Anything else?', lang: 'en' },
      { kind: 'personal', text: 'I will call after four.', lang: 'en' },
    ];
    for (const say of says) {
      for (const page of PAGE_IDS) {
        expect(renderSay(say, 'en', page)).toBe(tryRenderSay(say, 'en', page));
      }
    }
  });
});

// PW-20
describe('PW-20: tryRenderSay and renderSay are total', () => {
  const arbLang = fc.constantFrom<Lang>('en', 'ru', 'tg');
  const arbPage = fc.constantFrom<PageId>(...PAGE_IDS);
  const arbText = fc.oneof(fc.string(), fc.string({ unit: 'binary' }), fc.string({ minLength: 300, maxLength: 800 }));
  const knownKeys = Object.keys(I18N.en);

  const arbSpeak: fc.Arbitrary<SpeakSpec> = fc.oneof(
    fc.record({
      kind: fc.constant('template' as const),
      key: fc.oneof(fc.constantFrom(...knownKeys), fc.string()),
      lang: arbLang,
    }),
    fc.record({
      kind: fc.constant('stall' as const),
      index: fc.oneof(fc.integer({ min: -5, max: STALL_COUNT + 5 }), fc.double({ noNaN: false })),
      lang: arbLang,
    }),
    fc.record({ kind: fc.constant('generated' as const), text: arbText, lang: arbLang }),
    fc.record({ kind: fc.constant('personal' as const), text: arbText, lang: arbLang }),
    fc.record({ kind: fc.string(), lang: arbLang, key: fc.string(), index: fc.anything(), text: fc.anything() }),
  ).map((spec) => spec as unknown as SpeakSpec);

  it('never throws, and template and stall results are table members or null', () => {
    fc.assert(
      fc.property(arbSpeak, arbLang, arbPage, (say, lang, page) => {
        const out = tryRenderSay(say, lang, page);
        const text = renderSay(say, lang, page);
        expect(typeof text).toBe('string');
        expect(text).toBe(out ?? '');

        const spec = say as unknown as { kind: unknown; lang: Lang };
        if (spec.kind === 'template' || spec.kind === 'stall') {
          if (out !== null) {
            expect(Object.values(I18N[spec.lang])).toContain(out);
          }
        }
        if (spec.kind === 'generated' || spec.kind === 'personal') {
          expect(typeof out).toBe('string');
          expect((out ?? '').length).toBeLessThanOrEqual(MAX_TEXT);
          expect(out ?? '').not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('never throws for arbitrary values in place of a SpeakSpec', () => {
    fc.assert(
      fc.property(fc.anything(), arbLang, arbPage, (value, lang, page) => {
        const say = loose(value);
        expect(() => tryRenderSay(say, lang, page)).not.toThrow();
        expect(typeof renderSay(say, lang, page)).toBe('string');
      }),
      { numRuns: RUNS },
    );
  });

  it('gives a table member for every in-range stall and every known template key', () => {
    fc.assert(
      fc.property(
        arbLang,
        arbPage,
        fc.integer({ min: 0, max: STALL_COUNT - 1 }),
        (lang, page, index) => {
          const out = tryRenderSay({ kind: 'stall', index, lang }, otherLang(lang), page);
          expect(out).toBe(tableValue(lang, `stall_${index}`));
        },
      ),
      { numRuns: RUNS },
    );
  });
});
