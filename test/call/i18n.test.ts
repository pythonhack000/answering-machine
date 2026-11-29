import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, filterHauntOutput, shapeTurn } from '../../src/core/index';
import type { Lang } from '../../src/core/index';
import { I18N } from '../../src/shared/i18n/index';
import { STALL_COUNT } from '../../src/shared/i18n/keys';
import type { I18nKey, UiKey } from '../../src/shared/i18n/keys';
import { PAGES } from '../../src/shared/pages';
import type { PageId } from '../../src/shared/pages';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const OTHER_LANGS: readonly Lang[] = ['ru', 'tg'];
const PAGE_IDS = Object.keys(PAGES) as PageId[];

// voice.md "Template lines". `notice` is a UiKey too, so it is listed once here.
const VOICE_TEMPLATE_KEYS: readonly I18nKey[] = [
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
  'notice',
];

// US-23.4. `call_title` and `call_sub` are the page_default_title and page_default_sub
// keys (design R-10), covered by PAGE_KEYS below.
const UI_KEYS: readonly UiKey[] = [
  'notice_machine',
  'notice',
  'notice_number',
  'tajik_note',
  'no_voice',
  'cant_record',
  'mic_blocked',
  'btn_call',
  'btn_talk',
  'btn_release',
  'btn_yes',
  'btn_no',
  'btn_type_number',
  'btn_use_number',
  'btn_no_number',
  'btn_back',
  'btn_hangup',
  'btn_call_again',
  'hold_hint',
  'send_failed',
  'number_invalid',
  'number_noted',
  'unavailable',
  'too_many_calls',
  'line_dropped',
  'hung_up',
  'ended_sub',
  'ended_number',
  'greeting_clip_playing',
  'privacy_link',
  'status_connecting',
  'status_speaking',
  'status_your_turn',
  'status_recording',
  'status_thinking',
  'status_ended',
];

const PAGE_KEYS: readonly I18nKey[] = PAGE_IDS.flatMap((id) => {
  const cfg = PAGES[id];
  return [cfg.tapeLabelKey, cfg.titleKey, cfg.subKey, cfg.greetingKey, cfg.endedSubKey];
});

const STALL_KEYS: readonly I18nKey[] = Array.from(
  { length: STALL_COUNT },
  (_, i) => `stall_${i}` as I18nKey,
);

const REQUIRED_KEYS: readonly I18nKey[] = [
  ...new Set<I18nKey>([...VOICE_TEMPLATE_KEYS, ...UI_KEYS, ...PAGE_KEYS, ...STALL_KEYS]),
];

function entries(lang: Lang): [string, string][] {
  return Object.entries(I18N[lang]);
}

function value(lang: Lang, key: I18nKey): string | undefined {
  return (Object.entries(I18N[lang]).find(([k]) => k === key) ?? [])[1];
}

function placeholders(text: string): string[] {
  return (text.match(/\{[A-Za-z_][A-Za-z0-9_]*\}/g) ?? []).sort();
}

describe('i18n table: keys', () => {
  it.each(LANGS)('%s has every required key with a non-empty value', (lang) => {
    for (const key of REQUIRED_KEYS) {
      const v = value(lang, key);
      expect(v, `${lang}.${key}`).toBeTypeOf('string');
      expect((v ?? '').trim().length, `${lang}.${key} is empty`).toBeGreaterThan(0);
    }
  });

  it.each(LANGS)('%s has no empty value under any key', (lang) => {
    for (const [key, v] of entries(lang)) {
      expect(v.trim().length, `${lang}.${key} is empty`).toBeGreaterThan(0);
    }
  });

  it.each(OTHER_LANGS)('%s has exactly the same keys as en', (lang) => {
    const en = entries('en')
      .map(([k]) => k)
      .sort();
    const other = entries(lang)
      .map(([k]) => k)
      .sort();
    expect(other).toEqual(en);
  });

  it('covers every page config key for every page', () => {
    for (const lang of LANGS) {
      for (const key of PAGE_KEYS) {
        expect(value(lang, key), `${lang}.${key}`).toBeTypeOf('string');
      }
    }
  });
});

describe('i18n table: placeholders', () => {
  it.each(OTHER_LANGS)('every {placeholder} of an English value appears in %s', (lang) => {
    for (const [key, en] of entries('en')) {
      const other = value(lang, key as I18nKey) ?? '';
      for (const p of placeholders(en)) {
        expect(other, `${lang}.${key} misses ${p}`).toContain(p);
      }
    }
  });
});

describe('i18n table: tone and content rules', () => {
  it.each(LANGS)('%s has no TODO in any value', (lang) => {
    for (const [key, v] of entries(lang)) {
      expect(v, `${lang}.${key}`).not.toContain('TODO');
    }
  });

  it('Tajik values contain no Latin letters except {digits}', () => {
    for (const [key, v] of entries('tg')) {
      const withoutDigits = v.replace(/\{digits\}/g, '');
      expect(withoutDigits, `tg.${key}`).not.toMatch(/[A-Za-z]/);
    }
  });

  it.each(LANGS)('%s has no exclamation mark and no emoji', (lang) => {
    for (const [key, v] of entries(lang)) {
      expect(v, `${lang}.${key} has "!"`).not.toMatch(/[!\uFF01\u01C3\u203C\u2757]/u);
      expect(v, `${lang}.${key} has an emoji`).not.toMatch(
        /\p{Extended_Pictographic}|\p{Emoji_Presentation}/u,
      );
    }
  });
});

describe('i18n table: notice wording (privacy.md section 1)', () => {
  it('the en notice says "No audio is stored"', () => {
    expect(value('en', 'notice')).toContain('No audio is stored');
  });

  it('the en notice says the machine is automated', () => {
    expect(value('en', 'notice')).toContain('automated answering machine');
  });

  it.each(LANGS)('no %s value says "nothing is recorded" or "nothing leaves your device"', (lang) => {
    const banned = [
      /nothing\s+is\s+(?:being\s+)?recorded/i,
      /nothing\s+leaves\s+your\s+device/i,
      /ничего\s+не\s+(?:записывается|записываем)/i,
      /ничего\s+не\s+покидает/i,
    ];
    for (const [key, v] of entries(lang)) {
      for (const re of banned) {
        expect(v, `${lang}.${key}`).not.toMatch(re);
      }
    }
  });
});

describe('i18n table: ended screens promise nothing (voice.md)', () => {
  // The machine says "I'll pass it on", never that the owner will call back.
  const PROMISES: Readonly<Record<Lang, readonly RegExp[]>> = {
    en: [/\bwill\s+(?:call|phone|ring|contact|get\s+back|reply|respond)/i, /call(?:ing)?\s+you\s+back/i],
    // TODO(native review): promise patterns for ru and tg
    ru: [/перезвон/i, /позвон(?:ит|ят)/i, /свяж(?:ется|утся)/i, /ответ(?:ит|ят)/i],
    tg: [/занг\s+мез/i, /тамос\s+мегир/i, /ҷавоб\s+мед/i],
  };

  const ENDED_KEYS: readonly I18nKey[] = [
    'closing',
    'hung_up',
    'ended_sub',
    'ended_number',
    'status_ended',
    'out_of_tape',
    'not_taking_calls',
    ...PAGE_IDS.map((id) => PAGES[id].endedSubKey),
  ];

  it.each(LANGS)('no %s ended-screen text promises a callback', (lang) => {
    for (const key of ENDED_KEYS) {
      const v = value(lang, key) ?? '';
      for (const re of PROMISES[lang]) {
        expect(v, `${lang}.${key}`).not.toMatch(re);
      }
    }
  });

  it.each(LANGS)('ended_sub of every page is neutral in %s', (lang) => {
    for (const id of PAGE_IDS) {
      const key = PAGES[id].endedSubKey;
      const v = value(lang, key) ?? '';
      expect(v.trim().length, `${lang}.${key}`).toBeGreaterThan(0);
      for (const re of PROMISES[lang]) {
        expect(v, `${lang}.${key}`).not.toMatch(re);
      }
      // A neutral line states a fact. It has no question and no instruction to the caller.
      expect(v, `${lang}.${key}`).not.toContain('?');
      expect(v, `${lang}.${key}`).not.toMatch(/\p{Nd}/u);
      expect(v, `${lang}.${key}`).not.toContain('{');
    }
  });
});

describe('i18n table: stall lines (voice.md "Stall lines are templates too")', () => {
  it('STALL_COUNT equals DEFAULT_LIMITS.stallCount', () => {
    expect(STALL_COUNT).toBe(DEFAULT_LIMITS.stallCount);
  });

  it.each(LANGS)('%s has at least STALL_COUNT stall lines', (lang) => {
    const stalls = entries(lang).filter(([k]) => /^stall_\d+$/.test(k));
    expect(stalls.length).toBeGreaterThanOrEqual(STALL_COUNT);
  });

  it.each(LANGS)('%s stall indexes 0..STALL_COUNT-1 all exist', (lang) => {
    for (let i = 0; i < STALL_COUNT; i += 1) {
      expect(value(lang, `stall_${i}` as I18nKey), `${lang}.stall_${i}`).toBeTypeOf('string');
    }
  });

  it.each(LANGS)('every %s stall has no digit, passes filterHauntOutput and shapeTurn unchanged', (lang) => {
    const stalls = entries(lang).filter(([k]) => /^stall_\d+$/.test(k));
    for (const [key, v] of stalls) {
      expect(v, `${lang}.${key} has a digit`).not.toMatch(/\p{Nd}/u);
      expect(filterHauntOutput(v), `${lang}.${key} filterHauntOutput`).toBe(v);
      expect(shapeTurn(v, 20), `${lang}.${key} shapeTurn`).toBe(v);
    }
  });
});
