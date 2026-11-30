/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guard (Requirements 16.3, 18.3, 6.11; design DD3, DD5): source rules for the
// owner deck that a type checker cannot see. It walks `src/web/deck/` and
// passes while the directory is empty or missing, then enforces the rules as
// files land.

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DECK_DIR = 'src/web/deck';
const TEXT_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.css', '.html'] as const;

const VIEW_PREFIX = 'src/web/deck/view/';
const API_PREFIX = 'src/web/deck/api/';
// The public demo deck swaps the owner API for fixtures. Its fetch stand-in is a
// deliberate alternate transport and only reads /demo/voice/ files, so it may
// mention `fetch`. This exempts the fetch rule only; every other rule applies.
const DEMO_PREFIX = 'src/web/deck/demo/';
const DECK_HTML = 'src/web/deck/deck.html';

// Anywhere under src/web/deck/ (Requirement 16.3).
const BANNED_SUBSTRINGS = [
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'document.write',
  'localStorage',
  'sessionStorage',
  'console.',
] as const;
// A bare `eval(`, not `retrieval(` or `obj.eval(`.
const EVAL_CALL = /(?<![\w$.])eval\s*\(/;
const NEW_FUNCTION = /\bnew\s+Function\b/;

// Under view/ only (Requirement 18.3): no DOM types and no impure sources.
const VIEW_DOM_TYPES =
  /\b(?:Document|Window|Element|Node|NodeList|Event|EventTarget|HTML\w*Element|SVG\w*Element|MouseEvent|KeyboardEvent|document|window|navigator)\b/;
const VIEW_IMPURE: readonly (readonly [string, RegExp])[] = [
  ['fetch', /(?<![\w$])fetch\b/],
  ['Date.now', /\bDate\s*\.\s*now\b/],
  ['performance.now', /\bperformance\s*\.\s*now\b/],
  ['Math.random', /\bMath\s*\.\s*random\b/],
];

// Outside api/ (the Api_Client is the only module that talks to the network).
const FETCH_ANY = /(?<![\w$])fetch\b/;

// deck.html only (Requirement 6.11).
const INLINE_STYLE_ATTR = /<[^>]*\sstyle\s*=/i;
const STYLE_BLOCK = /<style[\s>]/i;

export type Rule =
  | 'banned'
  | 'eval'
  | 'new_function'
  | 'view_dom_type'
  | 'view_impure'
  | 'fetch_outside_api'
  | 'inline_style';

export interface Violation {
  readonly file: string;
  readonly rule: Rule;
  readonly detail: string;
}

// `file` is relative to the repo root, with forward slashes.
export function findViolations(file: string, text: string): Violation[] {
  const found: Violation[] = [];

  for (const needle of BANNED_SUBSTRINGS) {
    if (text.includes(needle)) found.push({ file, rule: 'banned', detail: needle });
  }
  if (EVAL_CALL.test(text)) found.push({ file, rule: 'eval', detail: 'eval(' });
  if (NEW_FUNCTION.test(text)) found.push({ file, rule: 'new_function', detail: 'new Function' });

  const inView = file.startsWith(VIEW_PREFIX);
  if (inView) {
    const dom = VIEW_DOM_TYPES.exec(text);
    if (dom !== null) found.push({ file, rule: 'view_dom_type', detail: dom[0] });
    for (const [name, pattern] of VIEW_IMPURE) {
      if (pattern.test(text)) found.push({ file, rule: 'view_impure', detail: name });
    }
  }

  // view/ already reports `fetch` as impure, so it is not reported twice.
  // api/ and demo/ are the only places allowed to touch the network (see DEMO_PREFIX).
  if (
    !inView &&
    !file.startsWith(API_PREFIX) &&
    !file.startsWith(DEMO_PREFIX) &&
    FETCH_ANY.test(text)
  ) {
    found.push({ file, rule: 'fetch_outside_api', detail: 'fetch' });
  }

  if (file === DECK_HTML) {
    if (INLINE_STYLE_ATTR.test(text)) found.push({ file, rule: 'inline_style', detail: 'style=' });
    if (STYLE_BLOCK.test(text)) found.push({ file, rule: 'inline_style', detail: '<style>' });
  }

  return found;
}

function listFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // The directory does not exist until the first task that writes into it.
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  }
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(path));
    else if (entry.isFile() && TEXT_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) {
      out.push(path);
    }
  }
  return out.sort();
}

describe('src/web/deck source rules', () => {
  it('has no banned API, impure view code, stray fetch or inline style', () => {
    const violations: Violation[] = [];
    for (const path of listFiles(join(ROOT, DECK_DIR))) {
      const rel = relative(ROOT, path).split(sep).join('/');
      violations.push(...findViolations(rel, readFileSync(path, 'utf8')));
    }
    expect(violations).toEqual([]);
  });

  describe('detector', () => {
    it('flags each banned substring anywhere under the deck', () => {
      for (const needle of [
        'innerHTML',
        'outerHTML',
        'insertAdjacentHTML',
        'document.write',
        'localStorage',
        'sessionStorage',
        'console.',
      ]) {
        expect(findViolations('src/web/deck/dom/x.ts', `x.${needle}(a)`)).toEqual([
          { file: 'src/web/deck/dom/x.ts', rule: 'banned', detail: needle },
        ]);
      }
    });

    it('flags eval( and new Function but not look-alikes', () => {
      expect(findViolations('src/web/deck/a.ts', 'eval("1")')).toEqual([
        { file: 'src/web/deck/a.ts', rule: 'eval', detail: 'eval(' },
      ]);
      expect(findViolations('src/web/deck/a.ts', 'new Function("return 1")')).toEqual([
        { file: 'src/web/deck/a.ts', rule: 'new_function', detail: 'new Function' },
      ]);
      expect(findViolations('src/web/deck/a.ts', 'retrieval(1); self.eval(2); makeFunction()')).toEqual([]);
    });

    it('flags DOM types in view/ only', () => {
      for (const text of [
        'let a: HTMLElement;',
        'let a: Element;',
        'let a: Node;',
        'function f(e: Event) {}',
        'const d = document;',
        'const w = window;',
        'const n = navigator;',
      ]) {
        const found = findViolations('src/web/deck/view/slip.ts', text);
        expect(found.map((v) => v.rule)).toEqual(['view_dom_type']);
      }
      expect(findViolations('src/web/deck/dom/slip-view.ts', 'let a: HTMLElement;')).toEqual([]);
      expect(findViolations('src/web/deck/view/slip.ts', 'type TickEvents = readonly string[];')).toEqual([]);
    });

    it('flags impure sources in view/ only', () => {
      expect(findViolations('src/web/deck/view/haunt.ts', 'Date.now()')).toEqual([
        { file: 'src/web/deck/view/haunt.ts', rule: 'view_impure', detail: 'Date.now' },
      ]);
      expect(findViolations('src/web/deck/view/haunt.ts', 'performance.now()')).toEqual([
        { file: 'src/web/deck/view/haunt.ts', rule: 'view_impure', detail: 'performance.now' },
      ]);
      expect(findViolations('src/web/deck/view/ghosts.ts', 'Math.random()')).toEqual([
        { file: 'src/web/deck/view/ghosts.ts', rule: 'view_impure', detail: 'Math.random' },
      ]);
      expect(findViolations('src/web/deck/view/ghosts.ts', 'fetch(u)')).toEqual([
        { file: 'src/web/deck/view/ghosts.ts', rule: 'view_impure', detail: 'fetch' },
      ]);
      expect(findViolations('src/web/deck/dom/shell.ts', 'Date.now(); Math.random()')).toEqual([]);
    });

    it('allows fetch only under api/', () => {
      expect(findViolations('src/web/deck/api/client.ts', "fetch('/api/owner/me')")).toEqual([]);
      expect(findViolations('src/web/deck/dom/shell.ts', "fetch('/api/owner/me')")).toEqual([
        { file: 'src/web/deck/dom/shell.ts', rule: 'fetch_outside_api', detail: 'fetch' },
      ]);
      expect(findViolations('src/web/deck/main.ts', 'window.fetch(u)')).toHaveLength(1);
      expect(findViolations('src/web/deck/dom/shell.ts', 'prefetchTracks(); refetched = 1')).toEqual([]);
    });

    it('allows fetch under demo/ but keeps every other rule there', () => {
      expect(findViolations('src/web/deck/demo/demo-fetch.ts', "staticFetch('/demo/voice/a.mp3'); fetch(u)")).toEqual([]);
      expect(findViolations('src/web/deck/demo/demo-fetch.ts', 'el.innerHTML = x;')).toEqual([
        { file: 'src/web/deck/demo/demo-fetch.ts', rule: 'banned', detail: 'innerHTML' },
      ]);
      expect(findViolations('src/web/deck/demo/demo-fetch.ts', 'eval("1")').map((v) => v.rule)).toEqual(['eval']);
      // Only the exact directory is exempt.
      expect(findViolations('src/web/deck/demo-extra/x.ts', 'fetch(u)').map((v) => v.rule)).toEqual([
        'fetch_outside_api',
      ]);
    });

    it('flags inline style attributes and style blocks in deck.html only', () => {
      expect(findViolations(DECK_HTML, '<div style="color:red"></div>')).toEqual([
        { file: DECK_HTML, rule: 'inline_style', detail: 'style=' },
      ]);
      expect(findViolations(DECK_HTML, '<style>body{}</style>')).toEqual([
        { file: DECK_HTML, rule: 'inline_style', detail: '<style>' },
      ]);
      expect(findViolations(DECK_HTML, '<link rel="stylesheet" href="styles/base.css">')).toEqual([]);
      expect(findViolations('src/web/deck/styles/base.css', '.a { color: red }')).toEqual([]);
    });

    it('accepts clean text', () => {
      expect(findViolations('src/web/deck/view/slip.ts', 'export const x = 1; // plain')).toEqual([]);
      expect(findViolations('src/web/deck/dom/render-text.ts', 'el.textContent = text;')).toEqual([]);
    });
  });
});
