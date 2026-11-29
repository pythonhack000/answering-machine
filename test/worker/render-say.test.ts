// @project core
import { describe, expect, it } from 'vitest';
import type { Lang, SpeakSpec, TemplateKey } from '../../src/core';
import { renderSay } from '../../src/shared/i18n';
import type { PageId } from '../../src/shared/pages';

// Contract test for renderSay (W18, design 8 helpers, design 13.2, US-04.9).
// The Worker uses it to put machine lines into prompts and the brief
// transcript. It must always return a string and never throw.
//
// The page argument follows the call-page contract (call-page design 4.2):
// renderSay(say, lang, page). The `page` greeting is template `greeting`
// rendered with PAGES[page].greetingKey.

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const PAGE_IDS: readonly PageId[] = ['default', 'page100'];

const EN_GREETING =
  "Hello. You've reached the answering machine. Who's calling, and what's it about?";

const template = (key: TemplateKey, lang: Lang): SpeakSpec => ({ kind: 'template', key, lang });

describe('renderSay: template', () => {
  it('renders the English greeting from the table (voice.md)', () => {
    expect(renderSay(template('greeting', 'en'), 'en', 'default')).toBe(EN_GREETING);
  });

  it('renders the fixed English lines of voice.md', () => {
    expect(renderSay(template('closing', 'en'), 'en', 'default')).toBe(
      'Message recorded. Goodbye.',
    );
    expect(renderSay(template('ask_who', 'en'), 'en', 'default')).toBe(
      'Who is calling, please?',
    );
    expect(renderSay(template('haunt_end', 'en'), 'en', 'default')).toBe(
      'The tape has run out. Goodbye.',
    );
    expect(renderSay(template('not_taking_calls', 'en'), 'en', 'default')).toBe(
      'This line is not taking calls.',
    );
  });

  it('renders every template key to a non-empty string in en, ru and tg', () => {
    const keys: readonly TemplateKey[] = [
      'greeting',
      'didnt_catch',
      'ask_who',
      'ask_reason',
      'ask_more',
      'ask_number',
      'readback',
      'readback_retry',
      'closing',
      'not_secrets',
      'i_am_machine',
      'cant_answer',
      'emergency',
      'snoozed',
      'heard_before',
      'haunt_drop',
      'haunt_end',
      'out_of_tape',
      'not_taking_calls',
    ];
    for (const lang of LANGS) {
      for (const key of keys) {
        const text = renderSay(template(key, lang), lang, 'default');
        expect(text.length, `${lang}.${key}`).toBeGreaterThan(0);
      }
    }
  });

  it('uses say.lang, not the second argument, to pick the language', () => {
    const ru = renderSay(template('closing', 'ru'), 'en', 'default');
    expect(ru).toBe(renderSay(template('closing', 'ru'), 'ru', 'default'));
    expect(ru).not.toBe(renderSay(template('closing', 'en'), 'en', 'default'));
  });

  it('gives different text per language for the same key', () => {
    const texts = LANGS.map((lang) => renderSay(template('closing', lang), lang, 'default'));
    expect(new Set(texts).size).toBe(3);
  });
});

describe('renderSay: page greeting', () => {
  it('renders the page100 greeting instead of the standard one', () => {
    for (const lang of LANGS) {
      const standard = renderSay(template('greeting', lang), lang, 'default');
      const page = renderSay(template('greeting', lang), lang, 'page100');
      expect(page.length, lang).toBeGreaterThan(0);
      expect(page, lang).not.toBe(standard);
    }
  });

  it('does not change any other template line with the page', () => {
    for (const lang of LANGS) {
      expect(renderSay(template('closing', lang), lang, 'page100')).toBe(
        renderSay(template('closing', lang), lang, 'default'),
      );
    }
  });
});

describe('renderSay: generated', () => {
  it('returns generated text as is', () => {
    const text = 'Which company is this?';
    expect(renderSay({ kind: 'generated', text, lang: 'en' }, 'en', 'default')).toBe(text);
  });

  it('returns generated Russian and Tajik text as is', () => {
    const ru = 'Из какой вы компании?';
    const tg = 'Аз кадом ширкат занг мезанед?';
    expect(renderSay({ kind: 'generated', text: ru, lang: 'ru' }, 'ru', 'default')).toBe(ru);
    expect(renderSay({ kind: 'generated', text: tg, lang: 'tg' }, 'tg', 'default')).toBe(tg);
  });

  it('does not depend on the page', () => {
    const say: SpeakSpec = { kind: 'generated', text: 'What is it about?', lang: 'en' };
    for (const page of PAGE_IDS) {
      expect(renderSay(say, 'en', page)).toBe('What is it about?');
    }
  });
});

describe('renderSay: personal greeting', () => {
  const OWNER_TEXT = 'Mom, I am in class, I will call after four.';

  it('renders the standard greeting, never the owner text', () => {
    const say: SpeakSpec = { kind: 'personal', text: OWNER_TEXT, lang: 'en' };
    const out = renderSay(say, 'en', 'default');
    expect(out).toBe(renderSay(template('greeting', 'en'), 'en', 'default'));
    expect(out).not.toContain('Mom');
    expect(out).not.toContain('class');
  });

  it('follows say.lang and the page like the standard greeting', () => {
    for (const lang of LANGS) {
      for (const page of PAGE_IDS) {
        const out = renderSay({ kind: 'personal', text: OWNER_TEXT, lang }, lang, page);
        expect(out, `${lang}/${page}`).toBe(renderSay(template('greeting', lang), lang, page));
      }
    }
  });

  it('does not leak owner text of any content', () => {
    const secret = 'Owner Name, Lenin street 1, +992 90 000 0000';
    const out = renderSay({ kind: 'personal', text: secret, lang: 'en' }, 'en', 'default');
    expect(out).not.toContain('Lenin');
    expect(out).not.toContain('992');
  });
});

describe('renderSay: stall', () => {
  it('renders stall lines 0 to 11 to non-empty text in en, ru and tg', () => {
    for (const lang of LANGS) {
      for (let index = 0; index < 12; index += 1) {
        const text = renderSay({ kind: 'stall', index, lang }, lang, 'default');
        expect(text.length, `${lang}.stall_${index}`).toBeGreaterThan(0);
      }
    }
  });

  it('returns an empty string for an index outside the list', () => {
    for (const index of [-1, 12, 99, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(renderSay({ kind: 'stall', index, lang: 'en' }, 'en', 'default')).toBe('');
    }
  });
});

describe('renderSay: unknown input', () => {
  const asSay = (value: unknown): SpeakSpec => value as SpeakSpec;

  it('returns an empty string for an unknown template key', () => {
    const say = asSay({ kind: 'template', key: 'no_such_key', lang: 'en' });
    expect(renderSay(say, 'en', 'default')).toBe('');
  });

  it('returns an empty string for keys that exist in Object.prototype', () => {
    for (const key of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
      const say = asSay({ kind: 'template', key, lang: 'en' });
      expect(renderSay(say, 'en', 'default'), key).toBe('');
    }
  });

  it('returns an empty string for an unknown kind', () => {
    expect(renderSay(asSay({ kind: 'audio', lang: 'en' }), 'en', 'default')).toBe('');
  });

  it('returns an empty string for an unknown say.lang', () => {
    const say = asSay({ kind: 'template', key: 'closing', lang: 'de' });
    expect(renderSay(say, 'en', 'default')).toBe('');
  });

  it('never throws and always returns a string for malformed values', () => {
    const values: unknown[] = [
      null,
      undefined,
      0,
      'greeting',
      [],
      {},
      { kind: 'template' },
      { kind: 'template', key: 7, lang: 'en' },
      { kind: 'stall', index: 'x', lang: 'en' },
      { kind: 'generated', lang: 'en' },
      { kind: 'generated', text: 5, lang: 'en' },
      { kind: 'personal', lang: 'en' },
    ];
    for (const value of values) {
      let out: unknown;
      expect(() => {
        out = renderSay(asSay(value), 'en', 'default');
      }).not.toThrow();
      expect(typeof out).toBe('string');
    }
  });
});
