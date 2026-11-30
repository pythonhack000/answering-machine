// Thin re-export so old imports of '../shared/i18n' read the one current table set in
// src/shared/i18n/. Do not add text here. A bare 'shared/i18n' resolves to this file before
// the directory, so this file must stay in step with i18n/index.ts.
//
// The one addition is the Worker's privacy rule: a 'personal' line is the owner's own
// greeting, and it is rendered as the standard greeting for that page and language. Owner
// text then never reaches a model prompt or the brief (privacy.md, voice.md).

import type { Lang, SpeakSpec } from '../core';
import { renderSay as renderSayBase } from './i18n/index';
import type { PageId } from './pages';

export { I18N, STALL_COUNT } from './i18n/index';
export type { I18nKey, Table } from './i18n/index';

export function renderSay(say: SpeakSpec, lang: Lang, page: PageId): string {
  const spec = say as unknown;
  if (typeof spec === 'object' && spec !== null && (spec as { kind?: unknown }).kind === 'personal') {
    // say.lang decides the language, as for every other kind. The owner text is dropped.
    const standard = {
      kind: 'template',
      key: 'greeting',
      lang: (spec as { lang?: unknown }).lang,
    } as unknown as SpeakSpec;
    return renderSayBase(standard, lang, page);
  }
  return renderSayBase(say, lang, page);
}
