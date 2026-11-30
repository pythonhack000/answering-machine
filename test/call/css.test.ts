/// <reference types="node" />
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guard (US-01.4, US-12.9, US-19.6, US-20.4, US-21.1, US-21.2, design 12, 13.4):
// rules for the call page style sheets that a type checker cannot see. It reads
// every file in `src/call/styles/` with a small block parser, so a rule inside
// `@media` or `@supports` is judged with the at-rules around it.

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const STYLES_DIR = join(ROOT, 'src/call/styles');
const EXPECTED_FILES = [
  'tokens.css',
  'base.css',
  'machine.css',
  'controls.css',
  'motion.css',
  'fonts.css',
] as const;

const TALK_SELECTOR = '#btn-talk';
const FOCUS_RING = '3px solid #1b6bff';
const FOCUS_OFFSET = '3px';
const MUTED_LIMIT = '#5a5348';
const FONT_NAMES = ['Michroma', 'Instrument Sans', 'Special Elite'] as const;
const GENERIC_FACES = new Set([
  'monospace',
  'sans-serif',
  'serif',
  'system-ui',
  'ui-monospace',
  'ui-sans-serif',
  'ui-serif',
  'arial',
  'courier new',
  'inherit',
  'initial',
  'unset',
]);
// Faces that ship with the operating system. Only these (plus the generic
// keywords above) may end a stack.
const SYSTEM_FACES = new Set([
  'monospace',
  'sans-serif',
  'serif',
  'system-ui',
  'ui-monospace',
  'ui-sans-serif',
  'ui-serif',
]);

export interface Decl {
  readonly prop: string;
  readonly value: string;
  /** Preludes of the enclosing blocks, outermost first. */
  readonly chain: readonly string[];
  /** Identity of the enclosing block, for "same rule" checks. */
  readonly block: number;
  readonly index: number;
}

export interface Parsed {
  readonly decls: readonly Decl[];
  /** Preludes of every block, with the declarations that sit directly in it. */
  readonly blocks: ReadonlyMap<number, { prelude: string; chain: readonly string[] }>;
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

// Splits on `{`, `}` and `;` outside strings and parentheses, so `url(a;b)`
// and `content: "}"` do not break the block structure.
export function parseCss(source: string): Parsed {
  const css = stripComments(source);
  const decls: Decl[] = [];
  const blocks = new Map<number, { prelude: string; chain: readonly string[] }>();
  const stack: { prelude: string; id: number }[] = [];
  let nextId = 1;
  let buf = '';
  let paren = 0;
  let quote: string | null = null;
  let index = 0;

  const flush = (): void => {
    const text = buf.trim();
    buf = '';
    if (text === '') return;
    const colon = text.indexOf(':');
    if (colon <= 0) return;
    const top = stack[stack.length - 1];
    decls.push({
      prop: text.slice(0, colon).trim().toLowerCase(),
      value: text.slice(colon + 1).trim(),
      chain: stack.map((s) => s.prelude),
      block: top === undefined ? 0 : top.id,
      index: index++,
    });
  };

  for (const ch of css) {
    if (quote !== null) {
      buf += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      buf += ch;
      continue;
    }
    if (ch === '(') paren += 1;
    if (ch === ')') paren = Math.max(0, paren - 1);
    if (paren > 0) {
      buf += ch;
      continue;
    }
    if (ch === '{') {
      const prelude = buf.trim().replace(/\s+/g, ' ');
      buf = '';
      const id = nextId++;
      blocks.set(id, { prelude, chain: stack.map((s) => s.prelude) });
      stack.push({ prelude, id });
    } else if (ch === '}') {
      flush();
      stack.pop();
    } else if (ch === ';') {
      flush();
    } else {
      buf += ch;
    }
  }
  flush();
  return { decls, blocks };
}

const ANIMATION_PROP = /^(?:-webkit-)?(?:animation|transition)(?:-[a-z-]+)?$/;
const NO_PREFERENCE = /^@media[^{]*\(\s*prefers-reduced-motion\s*:\s*no-preference\s*\)/i;

export function motionOutsideNoPreference(parsed: Parsed): string[] {
  const problems: string[] = [];
  for (const d of parsed.decls) {
    if (!ANIMATION_PROP.test(d.prop)) continue;
    if (d.chain.some((p) => NO_PREFERENCE.test(p))) continue;
    problems.push(`${d.prop}: ${d.value} in "${d.chain.join(' > ')}"`);
  }
  return problems;
}

export function fontFaceProblems(parsed: Parsed): string[] {
  const problems: string[] = [];
  const faces = [...parsed.blocks.entries()].filter(([, b]) => /^@font-face$/i.test(b.prelude));
  for (const [id] of faces) {
    const own = parsed.decls.filter((d) => d.block === id);
    const display = own.find((d) => d.prop === 'font-display');
    if (display === undefined || display.value.toLowerCase() !== 'swap') {
      problems.push(`@font-face #${id} lacks font-display: swap`);
    }
  }
  return problems;
}

const URL_CALL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi;
const IMPORT_RULE = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)')/gi;

// Same origin means a relative path or a root-relative path. Schemes,
// protocol-relative URLs and data URIs are all rejected.
export function urlProblems(source: string): string[] {
  const css = stripComments(source);
  const problems: string[] = [];
  const check = (raw: string | undefined): void => {
    if (raw === undefined) return;
    const url = raw.trim();
    if (url === '') return;
    if (url.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(url)) {
      problems.push(`not same-origin: ${url}`);
    }
  };
  for (const m of css.matchAll(URL_CALL)) check(m[1] ?? m[2] ?? m[3]);
  for (const m of css.matchAll(IMPORT_RULE)) check(m[1] ?? m[2]);
  return problems;
}

export function remoteUrlProblems(source: string): string[] {
  return /https?:\/\//i.test(source) ? ['contains http:// or https://'] : [];
}

function splitFamilies(value: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: string | null = null;
  let depth = 0;
  for (const ch of value) {
    if (quote !== null) {
      cur += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '(') {
      depth += 1;
      cur += ch;
    } else if (ch === ')') {
      depth -= 1;
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() !== '') out.push(cur.trim());
  return out;
}

function unquote(s: string): string {
  return s.replace(/^["']|["']$/g, '').trim();
}

// Every stack the sheets declare, with `var(--x)` replaced by each value of
// `--x`. The `font` shorthand counts too (its family list is the tail).
export function fontStacks(parsed: Parsed): string[] {
  const vars = new Map<string, string[]>();
  for (const d of parsed.decls) {
    if (!d.prop.startsWith('--')) continue;
    vars.set(d.prop, [...(vars.get(d.prop) ?? []), d.value]);
  }
  const stacks: string[] = [];
  const expand = (value: string, depth: number): string[] => {
    const m = /^var\(\s*(--[\w-]+)\s*(?:,[^)]*)?\)$/.exec(value.trim());
    if (m === null || m[1] === undefined) return [value];
    if (depth > 5) return [];
    return (vars.get(m[1]) ?? []).flatMap((v) => expand(v, depth + 1));
  };
  for (const d of parsed.decls) {
    const inFace = d.chain.some((p) => /^@font-face$/i.test(p));
    if (inFace) continue;
    if (d.prop === 'font-family') stacks.push(...expand(d.value, 0));
    else if (d.prop === 'font') stacks.push(...expand(d.value, 0));
    else if (d.prop.startsWith('--') && /font|face|mono|sans/.test(d.prop)) {
      stacks.push(...expand(d.value, 0));
    }
  }
  return stacks;
}

export function stackProblems(parsed: Parsed): string[] {
  const problems: string[] = [];
  for (const stack of fontStacks(parsed)) {
    const families = splitFamilies(stack);
    let last = families[families.length - 1] ?? '';
    // `font: 12px/1 Name` has no comma: the family is the tail after the size.
    if (families.length === 1 && !/["']/.test(last) && /\s/.test(last)) {
      last = last.split(/\s+/).pop() ?? last;
    }
    const face = unquote(last).toLowerCase();
    if (!SYSTEM_FACES.has(face) && !GENERIC_FACES.has(face)) {
      problems.push(`stack does not end in a system face: ${stack}`);
    }
  }
  return problems;
}

function declsOfSelector(parsed: Parsed, needle: string): Decl[] {
  const ids = new Set<number>();
  for (const [id, b] of parsed.blocks) {
    if (!b.prelude.startsWith('@') && b.prelude.includes(needle)) ids.add(id);
  }
  return parsed.decls.filter((d) => ids.has(d.block));
}

export function talkButtonProblems(parsed: Parsed): string[] {
  const own = declsOfSelector(parsed, TALK_SELECTOR);
  const has = (prop: string, value: string): boolean =>
    own.some((d) => d.prop === prop && d.value.toLowerCase().replace(/\s*!important$/, '') === value);
  const problems: string[] = [];
  if (!has('touch-action', 'none')) problems.push(`${TALK_SELECTOR} lacks touch-action: none`);
  if (!has('-webkit-touch-callout', 'none')) {
    problems.push(`${TALK_SELECTOR} lacks -webkit-touch-callout: none`);
  }
  if (!has('user-select', 'none')) problems.push(`${TALK_SELECTOR} lacks user-select: none`);
  return problems;
}

export function focusRingProblems(parsed: Parsed): string[] {
  const ids = new Set<number>();
  for (const [id, b] of parsed.blocks) {
    if (!b.prelude.startsWith('@') && /:focus(?:-visible)?\b/.test(b.prelude)) ids.add(id);
  }
  const norm = (v: string): string => v.trim().replace(/\s+/g, ' ').toLowerCase();
  const rings = parsed.decls.filter(
    (d) => ids.has(d.block) && d.prop === 'outline' && norm(d.value) === FOCUS_RING,
  );
  const problems: string[] = [];
  if (rings.length === 0) problems.push(`no focus rule sets outline: ${FOCUS_RING}`);
  for (const ring of rings) {
    const offset = parsed.decls.find(
      (d) => d.block === ring.block && d.prop === 'outline-offset' && norm(d.value) === FOCUS_OFFSET,
    );
    if (offset === undefined) problems.push(`focus ring lacks outline-offset: ${FOCUS_OFFSET}`);
  }
  return problems;
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (m === null || m[1] === undefined) return null;
  let h = m[1];
  if (h.length === 3) h = [...h].map((c) => c + c).join('');
  return [
    Number.parseInt(h.slice(0, 2), 16),
    Number.parseInt(h.slice(2, 4), 16),
    Number.parseInt(h.slice(4, 6), 16),
  ];
}

function luminance(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function mutedProblems(parsed: Parsed): string[] {
  const muted = parsed.decls.filter((d) => d.prop === '--muted');
  if (muted.length === 0) return ['--muted is not defined'];
  const limit = hexToRgb(MUTED_LIMIT);
  if (limit === null) return ['bad limit'];
  const problems: string[] = [];
  for (const d of muted) {
    const rgb = hexToRgb(d.value);
    if (rgb === null) problems.push(`--muted is not a hex colour: ${d.value}`);
    else if (luminance(rgb) > luminance(limit) + 1e-9) {
      problems.push(`--muted ${d.value} is lighter than ${MUTED_LIMIT}`);
    }
  }
  return problems;
}

// Each `100dvh` needs an earlier `100vh` for the same property in the same
// block, so older browsers keep a height.
export function viewportProblems(parsed: Parsed): string[] {
  const problems: string[] = [];
  for (const d of parsed.decls) {
    if (!/\b100dvh\b/.test(d.value)) continue;
    const fallback = parsed.decls.some(
      (e) =>
        e.block === d.block && e.prop === d.prop && e.index < d.index && /\b100vh\b/.test(e.value),
    );
    if (!fallback) problems.push(`${d.prop}: ${d.value} has no 100vh fallback`);
  }
  return problems;
}

function readSheets(): { name: string; text: string }[] {
  if (!existsSync(STYLES_DIR)) return [];
  return readdirSync(STYLES_DIR)
    .filter((f) => f.endsWith('.css'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(STYLES_DIR, name), 'utf8') }));
}

function mergeParsed(sheets: readonly { text: string }[]): Parsed {
  // Block ids restart per file, so each file is parsed alone and its ids are
  // shifted to stay unique in the merged view.
  const decls: Decl[] = [];
  const blocks = new Map<number, { prelude: string; chain: readonly string[] }>();
  let shift = 0;
  let indexShift = 0;
  for (const s of sheets) {
    const p = parseCss(s.text);
    let max = 0;
    for (const [id, b] of p.blocks) {
      blocks.set(id + shift, b);
      max = Math.max(max, id);
    }
    for (const d of p.decls) {
      decls.push({ ...d, block: d.block === 0 ? 0 : d.block + shift, index: d.index + indexShift });
    }
    shift += max;
    indexShift += p.decls.length;
  }
  return { decls, blocks };
}

describe('css parser (self-check)', () => {
  it('tracks the at-rules around a declaration', () => {
    const p = parseCss(
      '@media (prefers-reduced-motion: no-preference) { .a { animation: x 1s; } } .b { color: red; }',
    );
    const anim = p.decls.find((d) => d.prop === 'animation');
    expect(anim?.chain).toEqual(['@media (prefers-reduced-motion: no-preference)', '.a']);
    expect(p.decls.find((d) => d.prop === 'color')?.chain).toEqual(['.b']);
  });

  it('is not fooled by semicolons in url() or braces in strings', () => {
    const p = parseCss('.a { background: url(data:image/png;base64,AAA); content: "}"; color: red }');
    expect(p.decls.map((d) => d.prop)).toEqual(['background', 'content', 'color']);
  });

  it('ignores comments', () => {
    expect(parseCss('/* .a { animation: x } */ .b { color: red }').decls.map((d) => d.prop)).toEqual([
      'color',
    ]);
  });
});

describe('css checkers (self-check)', () => {
  it('flags motion outside no-preference, including the reduce block', () => {
    expect(motionOutsideNoPreference(parseCss('.a { transition: color 1s }'))).toHaveLength(1);
    expect(
      motionOutsideNoPreference(
        parseCss('@media (prefers-reduced-motion: reduce) { .a { animation: x 1s } }'),
      ),
    ).toHaveLength(1);
    expect(
      motionOutsideNoPreference(
        parseCss('@media (prefers-reduced-motion: no-preference) { .a { animation-name: x } }'),
      ),
    ).toHaveLength(0);
  });

  it('flags @font-face without swap', () => {
    expect(fontFaceProblems(parseCss('@font-face { font-family: X; src: url(a.woff2) }'))).toHaveLength(1);
    expect(
      fontFaceProblems(parseCss('@font-face { font-family: X; src: url(a.woff2); font-display: swap }')),
    ).toHaveLength(0);
  });

  it('flags remote and non same-origin urls', () => {
    expect(urlProblems('a { src: url(https://x.test/a.woff2) }')).toHaveLength(1);
    expect(urlProblems('a { src: url(//x.test/a.woff2) }')).toHaveLength(1);
    expect(urlProblems('a { src: url(data:font/woff2;base64,AAA) }')).toHaveLength(1);
    expect(urlProblems('@import "https://x.test/a.css";')).toHaveLength(1);
    expect(urlProblems('a { src: url("../fonts/a.woff2") } b { src: url(/assets/a.woff2) }')).toHaveLength(0);
    expect(remoteUrlProblems('/* see http://x.test */')).toHaveLength(1);
  });

  it('flags a stack that ends in a web font, and follows var()', () => {
    expect(stackProblems(parseCss('a { font-family: "Michroma" }'))).toHaveLength(1);
    expect(stackProblems(parseCss('a { font-family: "Michroma", "Arial", sans-serif }'))).toHaveLength(0);
    expect(
      stackProblems(parseCss(':root { --mono: "Special Elite", monospace } a { font-family: var(--mono) }')),
    ).toHaveLength(0);
    expect(
      stackProblems(parseCss(':root { --mono: "Special Elite" } a { font-family: var(--mono) }')),
    ).toHaveLength(2);
  });

  it('flags a talk button without the touch properties', () => {
    expect(talkButtonProblems(parseCss('#btn-talk { touch-action: none }'))).toHaveLength(2);
    expect(
      talkButtonProblems(
        parseCss('#btn-talk { touch-action: none; -webkit-touch-callout: none; user-select: none }'),
      ),
    ).toHaveLength(0);
  });

  it('flags a wrong focus ring and a missing offset', () => {
    expect(focusRingProblems(parseCss(':focus-visible { outline: 2px solid #1b6bff }'))).not.toHaveLength(0);
    expect(focusRingProblems(parseCss(':focus-visible { outline: 3px solid #1b6bff }'))).toHaveLength(1);
    expect(
      focusRingProblems(
        parseCss(':focus-visible { outline: 3px solid #1B6BFF; outline-offset: 3px }'),
      ),
    ).toHaveLength(0);
  });

  it('judges --muted by luminance', () => {
    expect(mutedProblems(parseCss(':root { --muted: #6d665a }'))).toHaveLength(1);
    expect(mutedProblems(parseCss(':root { --muted: #5a5348 }'))).toHaveLength(0);
    expect(mutedProblems(parseCss(':root { --muted: #444 }'))).toHaveLength(0);
    expect(mutedProblems(parseCss(':root { --x: red }'))).toHaveLength(1);
  });

  it('wants a 100vh line before 100dvh in the same block', () => {
    expect(viewportProblems(parseCss('a { min-height: 100dvh }'))).toHaveLength(1);
    expect(viewportProblems(parseCss('a { min-height: 100dvh; min-height: 100vh }'))).toHaveLength(1);
    expect(viewportProblems(parseCss('a { min-height: 100vh; min-height: 100dvh }'))).toHaveLength(0);
  });
});

describe('call page style sheets (US-01.4, US-12.9, US-19.6, US-20.4, US-21)', () => {
  const sheets = readSheets();
  const all = mergeParsed(sheets);

  it('has the six sheets of design 1', () => {
    expect(sheets.map((s) => s.name).sort()).toEqual([...EXPECTED_FILES].sort());
  });

  it('puts every animation and transition inside prefers-reduced-motion: no-preference', () => {
    for (const s of sheets) {
      expect(motionOutsideNoPreference(parseCss(s.text)), s.name).toEqual([]);
    }
  });

  it('gives every @font-face font-display: swap, and there are three of them', () => {
    expect(fontFaceProblems(all)).toEqual([]);
    const faces = [...all.blocks.values()].filter((b) => /^@font-face$/i.test(b.prelude));
    expect(faces.length).toBeGreaterThanOrEqual(FONT_NAMES.length);
  });

  it('uses only same-origin url() and no http:// or https:// anywhere', () => {
    for (const s of sheets) {
      expect(urlProblems(s.text), s.name).toEqual([]);
      expect(remoteUrlProblems(s.text), s.name).toEqual([]);
    }
  });

  it('ends every font stack in a system face, and names the three fonts', () => {
    expect(stackProblems(all)).toEqual([]);
    const stacks = fontStacks(all).join('\n');
    for (const name of FONT_NAMES) expect(stacks).toContain(name);
  });

  it('sets the touch properties on the talk button', () => {
    expect(talkButtonProblems(all)).toEqual([]);
  });

  it('uses the focus ring 3px solid #1b6bff with offset 3px', () => {
    expect(focusRingProblems(all)).toEqual([]);
  });

  it('keeps --muted at #5a5348 or darker', () => {
    expect(mutedProblems(all)).toEqual([]);
  });

  it('puts a 100vh fallback before every 100dvh, and uses 100dvh', () => {
    expect(viewportProblems(all)).toEqual([]);
    expect(all.decls.some((d) => /\b100dvh\b/.test(d.value))).toBe(true);
  });

  it('uses the safe-area insets', () => {
    expect(all.decls.some((d) => /env\(\s*safe-area-inset-/.test(d.value))).toBe(true);
  });
});
