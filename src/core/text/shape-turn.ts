// Shapes one machine turn (US-08.14, voice.md "Output shape"). Pure and total: it
// returns clean text or null, and never cuts a sentence in the middle. A null result
// means the caller falls back to a fixed template line.

import { stripControl } from './sanitise';

const MAX_SENTENCES = 2;

// Markdown marks and every kind of quote. Apostrophes go too, so "you've" becomes
// "youve"; the fixed templates carry the contractions, generated turns do not need them.
const MARKDOWN_AND_QUOTES = /[*_`#>[\]~"'\u201C\u201D\u2018\u2019]/g;

// A run of text up to and including its end marks, or a run of end marks alone.
// Written without nested backtracking so a 20 000 character input stays linear.
const SENTENCE = /[^.!?\u2026]+[.!?\u2026]*|[.!?\u2026]+/g;

const HAS_WORD_CHAR = /[\p{L}\p{N}]/u;

export function shapeTurn(text: string, maxWords: number): string | null {
  if (!Number.isFinite(maxWords) || maxWords < 1) return null;

  // Tabs and line breaks separate words; other controls are deleted.
  const cleaned = stripControl(text.replace(/[\t\n\r]/g, ' '))
    .replace(MARKDOWN_AND_QUOTES, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return null;

  const sentences = (cleaned.match(SENTENCE) ?? [])
    .map((s) => s.trim())
    .filter((s) => HAS_WORD_CHAR.test(s))
    .slice(0, MAX_SENTENCES);
  if (sentences.length === 0) return null;

  const out = sentences.join(' ');

  if (out.split('?').length - 1 > 1) return null;
  if (out.split(' ').length > maxWords) return null;

  return out;
}
