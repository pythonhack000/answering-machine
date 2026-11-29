// One config object per call page. `?from=page100` changes the label, greeting and copy
// and nothing else (tech.md). No other file branches on the page id.
// The Worker and the call page import this same file.

// TODO: once src/shared/i18n/keys.ts lands (call-page P06), type these fields as `I18nKey`.
// Plain strings keep this file free of a dependency on a module that does not exist yet.
// A type alias, not an interface: aliases are implicitly indexable, so tests can view an
// entry as Record<string, unknown> without a double cast.
export type PageConfig = {
  readonly tapeLabelKey: string;
  readonly titleKey: string;
  readonly subKey: string;
  readonly greetingKey: string; // text used when a speak action is template 'greeting'
  readonly endedSubKey: string;
  readonly greetingClip: boolean; // the Tajik clip may replace the greeting on this page
};

const defaultPage: PageConfig = Object.freeze({
  tapeLabelKey: 'page_default_tape',
  titleKey: 'page_default_title',
  subKey: 'page_default_sub',
  greetingKey: 'greeting',
  endedSubKey: 'page_default_ended_sub',
  greetingClip: true,
});

const page100: PageConfig = Object.freeze({
  tapeLabelKey: 'page_page100_tape',
  titleKey: 'page_page100_title',
  subKey: 'page_page100_sub',
  greetingKey: 'page_page100_greeting',
  endedSubKey: 'page_page100_ended_sub',
  greetingClip: false,
});

export const PAGES = Object.freeze({
  default: defaultPage,
  page100,
} satisfies Record<string, PageConfig>);

// Matches the `from` values of the core's PromptPage.
export type PageId = keyof typeof PAGES;

// Accepts only an exact own key. Anything else, including "__proto__", "constructor"
// and non-strings, becomes the default page without an error (US-09.2).
export function resolvePage(input: unknown): PageId {
  if (typeof input === 'string' && Object.prototype.hasOwnProperty.call(PAGES, input)) {
    return input as PageId;
  }
  return 'default';
}
