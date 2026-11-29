// The i18n table and the renderers for machine lines (call-page design 4.2, D3, D11).
// The call page and the Worker import this same module.

import { bound, stripControl } from '../../core';
import type { Lang, SpeakSpec } from '../../core';
import { PAGES, resolvePage } from '../pages';
import type { PageId } from '../pages';
import { EN } from './en';
import { STALL_COUNT } from './keys';
import type { I18nKey, Table } from './keys';
import { RU } from './ru';
import { TG } from './tg';

export { STALL_COUNT } from './keys';
export type { I18nKey, Table } from './keys';

export const I18N: Readonly<Record<Lang, Table>> = Object.freeze({ en: EN, ru: RU, tg: TG });

// Longest generated or personal line the page will show. The Worker already shaped the
// text, so this is a second, cheaper bound (design 4.2).
const MAX_LINE_CHARS = 300;

const has = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

function tableFor(lang: unknown): Table | null {
  return typeof lang === 'string' && has(I18N, lang) ? I18N[lang as Lang] : null;
}

function lookup(lang: unknown, key: unknown): string | null {
  const table = tableFor(lang);
  if (table === null || typeof key !== 'string' || !has(table, key)) return null;
  const value = (table as Readonly<Record<string, string | undefined>>)[key];
  return typeof value === 'string' ? value : null;
}

// Text for one key in one language. Total: an unknown key gives '' (a missing key is a
// compile error for typed callers, so this only guards casts).
export function t(lang: Lang, key: I18nKey): string {
  return lookup(lang, key) ?? '';
}

// Renders a machine line to text, or null when the page cannot show it (unknown kind,
// key, language or stall index). The page skips a null line (US-07.8). Never throws.
// The language is `say.lang`, not the picked language, so a mid-call switch is honoured
// (US-03.4). The `lang` and `page` parameters are the fallback shape of the public API.
export function tryRenderSay(say: SpeakSpec, _lang: Lang, page: PageId): string | null {
  try {
    const s = say as unknown;
    if (typeof s !== 'object' || s === null) return null;
    const spec = s as Record<string, unknown>;
    const lang = spec['lang'];
    switch (spec['kind']) {
      case 'template': {
        const key = spec['key'];
        if (key === 'greeting') return lookup(lang, PAGES[resolvePage(page)].greetingKey);
        return lookup(lang, key);
      }
      case 'stall': {
        const index = spec['index'];
        if (typeof index !== 'number' || !Number.isInteger(index)) return null;
        if (index < 0 || index >= STALL_COUNT) return null;
        return lookup(lang, `stall_${index}`);
      }
      case 'generated':
      case 'personal': {
        if (tableFor(lang) === null) return null;
        const text = spec['text'];
        if (typeof text !== 'string') return null;
        return bound(stripControl(text), MAX_LINE_CHARS);
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function renderSay(say: SpeakSpec, lang: Lang, page: PageId): string {
  return tryRenderSay(say, lang, page) ?? '';
}
