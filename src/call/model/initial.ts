// The model before the caller has done anything (design 11.4). Pure: the shell reads
// `location.search`, `navigator.languages`, the probe and `matchMedia`, and passes the results in.

import type { Lang } from '../../core';
import type { PageId } from '../../shared/pages';
import type { Model, Support } from './types';

export interface BootParams {
  readonly pickedLang: Lang;
  readonly page: PageId;
  readonly support: Support;
  readonly reducedMotion: boolean;
}

/** Intro stage with nothing started. All fields are plain data, so a JSON round trip is lossless. */
export function initialModel(boot: BootParams): Model {
  return {
    pickedLang: boot.pickedLang,
    chromeLang: boot.pickedLang,
    page: boot.page,
    reducedMotion: boot.reducedMotion,
    stage: { tag: 'intro', support: boot.support, micBlocked: false },
    nextLineId: 0,
  };
}

/**
 * The first browser language whose primary subtag is en, ru or tg, else en (US-03.2).
 * Accepts `-` and `_` separators and any case, because some Android builds report `ru_RU`.
 */
export function firstSupported(languages: readonly string[]): Lang {
  for (const tag of languages) {
    const primary = tag.split(/[-_]/, 1)[0]?.toLowerCase();
    if (primary === 'en' || primary === 'ru' || primary === 'tg') return primary;
  }
  return 'en';
}
