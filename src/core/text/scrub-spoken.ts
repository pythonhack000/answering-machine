// Replaces long runs of spoken digit words with a marker, before a transcript is
// stored. scrubDigitRuns (sanitise.ts) handles numerals. This handles "one two three
// four five six", so a secret read out loud never sits in D1 (US-32.3, design D6).
//
// The word tables are the tokeniser's, so the accepted words, the spelling variants
// and the repeat words ("double five") stay in one place.

import { tokenise } from '../phone/tokenise';
import type { Token } from '../phone/tokenise';
import type { Lang } from '../types';

const MARK = '[number]';

// The longest table phrase is three words ("my number is").
const MAX_PHRASE_WORDS = 3;

const WORD = /[\p{L}\p{M}\p{N}'\u2019]+/gu;
// Between two words of one phrase only whitespace is allowed.
const PHRASE_GAP = /^\s+$/;
// Between two numbers of one run, spaces and the separators people dictate with.
// A bracket is not allowed, so a "[number]" marker never joins a neighbouring run.
const RUN_GAP = /^[\s,.\-()]+$/;

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Item extends Span {
  readonly kind: 'digit' | 'repeat' | 'filler' | 'other';
  readonly count: number;
}

function classify(token: Token): Item['kind'] {
  switch (token.tag) {
    case 'word':
      return 'digit';
    case 'repeat':
      return 'repeat';
    case 'filler':
      return 'filler';
    default:
      return 'other';
  }
}

function itemsOf(text: string, lang: Lang): Item[] {
  const words: Span[] = [];
  for (const m of text.matchAll(WORD)) {
    const start = m.index ?? 0;
    words.push({ start, end: start + m[0].length });
  }

  const items: Item[] = [];
  let i = 0;
  while (i < words.length) {
    let found: Item | null = null;
    let used = 1;
    const longest = Math.min(MAX_PHRASE_WORDS, words.length - i);
    for (let len = longest; len >= 1 && found === null; len -= 1) {
      let joined = true;
      for (let k = 0; k < len - 1; k += 1) {
        const a = words[i + k];
        const b = words[i + k + 1];
        if (a === undefined || b === undefined || !PHRASE_GAP.test(text.slice(a.end, b.start))) joined = false;
      }
      const first = words[i];
      const last = words[i + len - 1];
      if (!joined || first === undefined || last === undefined) continue;
      const tokens = tokenise(text.slice(first.start, last.end), lang);
      const only = tokens.length === 1 ? tokens[0] : undefined;
      if (only === undefined) continue;
      const kind = classify(only);
      if (kind === 'other') continue;
      found = {
        start: first.start,
        end: last.end,
        kind,
        count: only.tag === 'repeat' ? only.count : 1,
      };
      used = len;
    }
    if (found === null) {
      const w = words[i];
      if (w === undefined) break;
      found = { start: w.start, end: w.end, kind: 'other', count: 0 };
    }
    items.push(found);
    i += used;
  }
  return items;
}

export function scrubSpokenDigits(text: string, lang: Lang, minRun: number): string {
  const min = Math.max(1, Math.floor(minRun));
  const items = itemsOf(text, lang);

  const cuts: Span[] = [];
  let run: { start: number; end: number; count: number } | null = null;
  let prev: Item | null = null;

  const flush = (): void => {
    if (run !== null && run.count >= min) cuts.push({ start: run.start, end: run.end });
    run = null;
  };

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    if (item === undefined) continue;
    const connected = prev !== null && RUN_GAP.test(text.slice(prev.end, item.start));
    if (!connected) flush();
    prev = item;

    if (item.kind === 'filler') continue;

    let count = 0;
    let end = item.end;
    if (item.kind === 'digit') {
      count = 1;
    } else if (item.kind === 'repeat') {
      // A repeat word counts only together with the digit word right after it.
      const next = items[idx + 1];
      if (next !== undefined && next.kind === 'digit' && PHRASE_GAP.test(text.slice(item.end, next.start))) {
        count = item.count;
        end = next.end;
        idx += 1;
        prev = next;
      }
    }

    if (count === 0) {
      flush();
      continue;
    }
    if (run === null) run = { start: item.start, end, count };
    else {
      run.end = end;
      run.count += count;
    }
  }
  flush();

  let out = '';
  let at = 0;
  for (const cut of cuts) {
    out += text.slice(at, cut.start) + MARK;
    at = cut.end;
  }
  return out + text.slice(at);
}
