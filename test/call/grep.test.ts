/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guard (US-01.8, US-01.9, US-04.2, US-24.4, design 13.4): source rules for the
// call page that a type checker cannot see. It walks `src/call/` and
// `src/shared/` and passes with no violations while the directories are empty
// or missing, then enforces the rules as files land.

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SCAN_DIRS = ['src/call', 'src/shared'] as const;
const TEXT_EXTENSIONS = ['.ts', '.tsx', '.js', '.mjs', '.css', '.html'] as const;

// Only the device-id adapter may touch storage (US-06).
const STORAGE_ALLOWED = 'src/call/io/device-id.ts';
// The one config object and the i18n tables may name the page (US-04.2).
const PAGE_LITERAL_ALLOWED_FILES: readonly string[] = ['src/shared/pages.ts'];
const PAGE_LITERAL_ALLOWED_DIRS: readonly string[] = ['src/shared/i18n/'];

const BANNED_SUBSTRINGS = [
  'innerHTML',
  'outerHTML',
  'insertAdjacentHTML',
  'document.write',
  'console.',
  "from 'node:",
  'from "node:',
] as const;
const STORAGE_NAMES = ['localStorage', 'sessionStorage'] as const;
const PAGE_LITERAL = 'page100';
// A bare `eval(`, not `retrieval(` or `obj.eval(`.
const EVAL_CALL = /(?<![\w$.])eval\s*\(/;
const FETCH_CALL = /(?<![\w$])fetch\s*\(/g;
const API_PATH = '/api/call/';

export type Rule =
  | 'banned'
  | 'eval'
  | 'storage'
  | 'fetch_url'
  | 'page_literal';

export interface Violation {
  readonly file: string;
  readonly rule: Rule;
  readonly detail: string;
}

function isApiPathLiteral(rest: string): boolean {
  const first = rest[0];
  if (first !== "'" && first !== '"' && first !== '`') return false;
  return rest.slice(1).startsWith(API_PATH);
}

// An identifier argument is accepted when the same file declares it as a
// `/api/call/` string literal, so `const START = '/api/call/start'` works.
function isApiConstant(text: string, rest: string): boolean {
  const match = /^([A-Za-z_$][\w$]*)\s*[,)]/.exec(rest);
  if (match === null || match[1] === undefined) return false;
  const name = match[1].replace(/\$/g, '\\$');
  const decl = new RegExp(`\\b(?:const|let|var)\\s+${name}\\b[^=]*=\\s*(['"\`])${API_PATH}`);
  return decl.test(text);
}

// `file` is relative to the repo root, with forward slashes.
export function findViolations(file: string, text: string): Violation[] {
  const found: Violation[] = [];

  for (const needle of BANNED_SUBSTRINGS) {
    if (text.includes(needle)) found.push({ file, rule: 'banned', detail: needle });
  }
  if (EVAL_CALL.test(text)) found.push({ file, rule: 'eval', detail: 'eval(' });

  if (file !== STORAGE_ALLOWED) {
    for (const name of STORAGE_NAMES) {
      if (text.includes(name)) found.push({ file, rule: 'storage', detail: name });
    }
  }

  for (const match of text.matchAll(FETCH_CALL)) {
    const rest = text.slice(match.index + match[0].length).trimStart();
    if (!isApiPathLiteral(rest) && !isApiConstant(text, rest)) {
      found.push({ file, rule: 'fetch_url', detail: `fetch(${rest.slice(0, 24)}` });
    }
  }

  const pageAllowed =
    PAGE_LITERAL_ALLOWED_FILES.includes(file) ||
    PAGE_LITERAL_ALLOWED_DIRS.some((dir) => file.startsWith(dir));
  if (!pageAllowed && text.includes(PAGE_LITERAL)) {
    found.push({ file, rule: 'page_literal', detail: PAGE_LITERAL });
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

describe('src/call and src/shared source rules', () => {
  it('has no banned API, storage use, foreign fetch or stray page literal', () => {
    const violations: Violation[] = [];
    for (const dir of SCAN_DIRS) {
      for (const path of listFiles(join(ROOT, dir))) {
        const rel = relative(ROOT, path).split(sep).join('/');
        violations.push(...findViolations(rel, readFileSync(path, 'utf8')));
      }
    }
    expect(violations).toEqual([]);
  });

  describe('detector', () => {
    it('flags each banned substring', () => {
      for (const needle of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'console.']) {
        expect(findViolations('src/call/ui/dom.ts', `x.${needle}(a)`)).toEqual([
          { file: 'src/call/ui/dom.ts', rule: 'banned', detail: needle },
        ]);
      }
      expect(findViolations('src/call/a.ts', "import { x } from 'node:fs';")).toHaveLength(1);
      expect(findViolations('src/call/a.ts', 'import { x } from "node:fs";')).toHaveLength(1);
    });

    it('flags eval( but not words that end in eval', () => {
      expect(findViolations('src/call/a.ts', 'eval("1")')).toEqual([
        { file: 'src/call/a.ts', rule: 'eval', detail: 'eval(' },
      ]);
      expect(findViolations('src/call/a.ts', 'retrieval(1); self.eval(2)')).toEqual([]);
    });

    it('allows storage only in io/device-id.ts', () => {
      expect(findViolations('src/call/io/device-id.ts', 'localStorage.getItem(k)')).toEqual([]);
      expect(findViolations('src/call/io/device-id.ts', 'sessionStorage.getItem(k)')).toEqual([]);
      expect(findViolations('src/call/main.ts', 'localStorage.getItem(k)')).toEqual([
        { file: 'src/call/main.ts', rule: 'storage', detail: 'localStorage' },
      ]);
      expect(findViolations('src/shared/x.ts', 'sessionStorage.x')).toHaveLength(1);
    });

    it('accepts fetch( only for /api/call/ paths', () => {
      expect(findViolations('src/call/io/api.ts', "fetch('/api/call/start', init)")).toEqual([]);
      expect(findViolations('src/call/io/api.ts', 'fetch(`/api/call/turn`, init)')).toEqual([]);
      expect(findViolations('src/call/io/api.ts', 'fetch( "/api/call/event")')).toEqual([]);
      expect(findViolations('src/call/io/api.ts', "const START = '/api/call/start';\nfetch(START, init)")).toEqual([]);
      expect(findViolations('src/call/io/api.ts', "fetch('/api/owner/me')")).toHaveLength(1);
      expect(findViolations('src/call/io/api.ts', "fetch('https://example.org/api/call/x')")).toHaveLength(1);
      expect(findViolations('src/call/io/api.ts', 'fetch(url, init)')).toHaveLength(1);
      expect(findViolations('src/call/io/api.ts', "const U = '/other';\nfetch(U)")).toHaveLength(1);
    });

    it('allows the page literal only in pages.ts, i18n/ and not elsewhere', () => {
      expect(findViolations('src/shared/pages.ts', 'const page100 = 1')).toEqual([]);
      expect(findViolations('src/shared/i18n/en.ts', "page_page100_tape: 'x'")).toEqual([]);
      expect(findViolations('src/shared/i18n.ts', 'page_page100_tape')).toEqual([
        { file: 'src/shared/i18n.ts', rule: 'page_literal', detail: 'page100' },
      ]);
      expect(findViolations('src/call/model/pump.ts', "page === 'page100'")).toEqual([
        { file: 'src/call/model/pump.ts', rule: 'page_literal', detail: 'page100' },
      ]);
    });

    it('accepts clean text', () => {
      expect(findViolations('src/call/a.ts', 'el.textContent = text; // no markup here')).toEqual([]);
    });
  });
});
