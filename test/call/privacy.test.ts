/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guard (US-23.9, privacy.md section 1): the static privacy page. It reads `privacy.html` from the
// repo root and scans it with small regexes, because tests run in Node with no DOM library
// (open point C-5). The retention number is a `{{RETENTION_DAYS}}` placeholder in the source and is
// substituted at build time (P99, P100), so the source must carry the placeholder in every language.
// The Russian and Tajik keyword lists are loose on purpose: they check that each fact is stated,
// not the exact wording a native reviewer will settle.

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RAW = readFileSync(join(ROOT, 'privacy.html'), 'utf8');
// Comments (TODO(native review) notes) may mention anything, so the rules judge the markup only.
const HTML = RAW.replace(/<!--[\s\S]*?-->/g, '');

const LANGS = ['en', 'ru', 'tg'] as const;
type PageLang = (typeof LANGS)[number];

interface Section {
  readonly attrs: ReadonlyMap<string, string>;
  readonly body: string;
}

function parseAttrs(src: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of src.matchAll(re)) attrs.set((m[1] ?? '').toLowerCase(), m[2] ?? m[3] ?? m[4] ?? '');
  return attrs;
}

function sections(html: string): Section[] {
  const out: Section[] = [];
  for (const m of html.matchAll(/<section\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/section>/gi)) {
    out.push({ attrs: parseAttrs(m[1] ?? ''), body: m[2] ?? '' });
  }
  return out;
}

const SECTIONS = sections(HTML);

function sectionFor(lang: PageLang): Section {
  const found = SECTIONS.find((s) => s.attrs.get('id') === lang);
  expect(found, `<section id="${lang}"> exists`).toBeDefined();
  return found as Section;
}

/** Visible text of a fragment: tags dropped, whitespace collapsed. */
function textOf(fragment: string): string {
  return fragment
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

describe('privacy.html: no script, no inline code (US-23.9)', () => {
  it('has no <script> element', () => {
    expect(/<script\b/i.test(HTML)).toBe(false);
  });

  it('has no on* event-handler attribute and no javascript: URL', () => {
    for (const m of HTML.matchAll(/<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g)) {
      const attrs = parseAttrs(m[2] ?? '');
      for (const name of attrs.keys()) expect(/^on[a-z]+$/.test(name), `<${m[1]} ${name}>`).toBe(false);
      for (const v of attrs.values()) expect(/^\s*javascript:/i.test(v)).toBe(false);
    }
  });

  it('has no <style> element, no style attribute and no <input>', () => {
    expect(/<style\b/i.test(HTML)).toBe(false);
    expect(/<[a-zA-Z][^>]*\sstyle\s*=/i.test(HTML)).toBe(false);
    expect(/<input\b/i.test(HTML)).toBe(false);
  });

  it('names no absolute http or https URL and no protocol-relative URL', () => {
    expect(/https?:\/\//i.test(HTML)).toBe(false);
    expect(/(?:src|href|action)\s*=\s*["']?\/\//i.test(HTML)).toBe(false);
  });

  it('links a stylesheet and sets a document language and title', () => {
    expect(/<link\b[^>]*rel\s*=\s*["']?stylesheet/i.test(HTML)).toBe(true);
    expect(/<html\b[^>]*\slang\s*=/i.test(HTML)).toBe(true);
    expect(/<title\b[^>]*>\s*\S/i.test(HTML)).toBe(true);
  });
});

describe('privacy.html: three language sections selected by :target (US-23.9)', () => {
  it('has exactly three sections, with lang and id equal to en, ru and tg', () => {
    expect(SECTIONS).toHaveLength(3);
    expect(SECTIONS.map((s) => s.attrs.get('id')).sort()).toEqual([...LANGS].sort());
    for (const s of SECTIONS) expect(s.attrs.get('lang')).toBe(s.attrs.get('id'));
  });

  it('does not hide a section with the hidden attribute (visibility is CSS :target only)', () => {
    for (const s of SECTIONS) expect(s.attrs.has('hidden')).toBe(false);
  });

  it('has a linked stylesheet from this repo that selects sections with :target', () => {
    const hrefs = [...HTML.matchAll(/<link\b[^>]*>/gi)]
      .map((m) => parseAttrs(m[0].replace(/^<link\b/i, '').replace(/\/?>$/, '')))
      .filter((a) => (a.get('rel') ?? '').toLowerCase() === 'stylesheet')
      .map((a) => a.get('href') ?? '');
    expect(hrefs.length).toBeGreaterThan(0);
    let css = '';
    for (const href of hrefs) {
      expect(href).not.toMatch(/^[a-z]+:/i);
      const file = join(ROOT, href.replace(/^\//, '').replace(/[?#].*$/, ''));
      if (existsSync(file)) css += `${readFileSync(file, 'utf8')}\n`;
    }
    expect(css, 'a linked stylesheet is readable from the repo').not.toBe('');
    expect(css).toContain(':target');
    for (const lang of LANGS) expect(css, `#${lang}`).toContain(`#${lang}`);
  });
});

describe('privacy.html: language links are plain anchors', () => {
  it.each(LANGS)('section %s links to the other two languages with #fragment hrefs', (lang) => {
    const body = sectionFor(lang).body;
    const anchors = [...body.matchAll(/<a\b((?:"[^"]*"|'[^']*'|[^'">])*)>/gi)].map((m) => parseAttrs(m[1] ?? ''));
    const targets = anchors.map((a) => a.get('href')).filter((h): h is string => h !== undefined);
    for (const other of LANGS.filter((l) => l !== lang)) expect(targets).toContain(`#${other}`);
    for (const a of anchors) {
      const href = a.get('href') ?? '';
      expect(href, 'every anchor has an href').not.toBe('');
      expect(/^\s*javascript:/i.test(href)).toBe(false);
    }
  });

  it('uses no button or role-based control for switching language', () => {
    expect(/<button\b/i.test(HTML)).toBe(false);
  });
});

describe('privacy.html: retention placeholder (US-23.9, US-23.10)', () => {
  it.each(LANGS)('section %s contains {{RETENTION_DAYS}}', (lang) => {
    expect(sectionFor(lang).body).toContain('{{RETENTION_DAYS}}');
  });

  it('writes no literal retention figure of its own outside the placeholder', () => {
    for (const lang of LANGS) {
      const text = textOf(sectionFor(lang).body).replace(/\{\{RETENTION_DAYS\}\}/g, '');
      expect(/\b30\b/.test(text), `${lang} must not hard-code 30`).toBe(false);
    }
  });
});

// One row per fact of privacy.md. Each fact must be stated in every language.
const FACTS: readonly {
  readonly name: string;
  readonly patterns: Readonly<Record<PageLang, RegExp>>;
}[] = [
  {
    name: 'who runs the line: the owner who gave out the link',
    patterns: {
      en: /\bowner\b/i,
      ru: /владел/i,
      tg: /соҳиб|молик/i,
    },
  },
  {
    name: 'the caller talks to an automated answering machine',
    patterns: {
      en: /automated answering machine/i,
      ru: /автоответчик|автоматическ/i,
      tg: /автоответчик|автоматӣ|автомат|ҷавобгӯ|посухгӯ/i,
    },
  },
  {
    name: 'audio is not stored',
    patterns: {
      en: /no audio is stored|audio is not stored|not stored/i,
      ru: /аудио[^.]*не\s+(?:сохраня|хран)/i,
      tg: /аудио[^.]*(?:нигоҳ\s+дошта\s+намешавад|захира\s+намешавад|нигоҳ\s+намедорем|нигоҳ\s+дошта\s+нашуда)|(?:нигоҳ\s+дошта\s+намешавад|захира\s+намешавад)[^.]*аудио/i,
    },
  },
  {
    name: 'the words are kept as text for the owner only',
    patterns: {
      en: /\btext\b[^.]*\bowner\b[^.]*\bonly\b|\bonly\b[^.]*\bowner\b|\bowner\b[^.]*\bonly\b/i,
      ru: /текст[^.]*(?:только|лишь)[^.]*владел|(?:только|лишь)[^.]*владел/i,
      tg: /матн[^.]*(?:танҳо|фақат)[^.]*(?:соҳиб|молик)|(?:танҳо|фақат)[^.]*(?:соҳиб|молик)/i,
    },
  },
  {
    name: 'a confirmed callback number is kept',
    patterns: {
      en: /\bnumber\b/i,
      ru: /номер/i,
      tg: /рақам|нумера/i,
    },
  },
  {
    name: 'nothing goes to third parties',
    patterns: {
      en: /third part(?:y|ies)/i,
      ru: /третьим|сторонн/i,
      tg: /тарафи\s+сеюм|шахсони\s+сеюм|шахси\s+сеюм|сеюм|тарафҳои\s+дигар|бегона/i,
    },
  },
  {
    name: 'no cookies and no analytics',
    patterns: {
      en: /\bcookies?\b[\s\S]*\banalytics\b|\banalytics\b[\s\S]*\bcookies?\b/i,
      ru: /(?:cookie|куки)[\s\S]*аналитик|аналитик[\s\S]*(?:cookie|куки)/i,
      tg: /(?:cookie|куки|кукӣ)[\s\S]*(?:таҳлил|аналитик|статистик)|(?:таҳлил|аналитик|статистик)[\s\S]*(?:cookie|куки|кукӣ)/i,
    },
  },
];

describe('privacy.html: facts of privacy.md in every language (US-23.9)', () => {
  for (const fact of FACTS) {
    it.each(LANGS)(`${fact.name} (%s)`, (lang) => {
      const text = textOf(sectionFor(lang).body);
      expect(text).toMatch(fact.patterns[lang]);
    });
  }

  it.each(LANGS)('section %s has visible text of substance', (lang) => {
    expect(textOf(sectionFor(lang).body).length).toBeGreaterThan(200);
  });

  it('keeps Tajik text free of Latin letters outside the placeholder and anchors (voice.md)', () => {
    const text = textOf(sectionFor('tg').body).replace(/\{\{RETENTION_DAYS\}\}/g, '');
    // Allowed Latin: the word "cookie" only, which has no Tajik common word.
    const stripped = text.replace(/cookies?/gi, '');
    expect(/[A-Za-z]/.test(stripped)).toBe(false);
  });
});

describe('privacy.html: no voice recognition claim (privacy.md section 6)', () => {
  const FORBIDDEN: readonly RegExp[] = [
    /voice\s+recogni/i,
    /recogni[sz]\w*\s+(?:you|your|callers?|people|someone)\s+by\s+(?:your\s+|their\s+)?voice/i,
    /voice\s*print/i,
    /voice\s+biometric/i,
    /speaker\s+(?:recognition|identification|verification)/i,
    /heard\s+your\s+voice\s+before/i,
    /распознаван\w*\s+(?:по\s+)?голос/i,
    /по\s+голосу/i,
    /голосов\w*\s+(?:отпечат|биометр)/i,
    /биометр/i,
    /аз\s+рӯи\s+овоз/i,
    /шиносоии\s+овоз/i,
    /овозро\s+мешинос/i,
  ];

  it.each(LANGS)('section %s makes no voice recognition or voiceprint statement', (lang) => {
    const text = textOf(sectionFor(lang).body);
    for (const re of FORBIDDEN) expect(re.test(text), String(re)).toBe(false);
  });
});
