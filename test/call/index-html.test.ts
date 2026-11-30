/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guard (US-01.1 to 01.3, US-01.10, US-02.7, US-08.6, US-15.8, US-19.7, design 11.3, 12):
// rules for the call page entry that a type checker cannot see. It reads `index.html` from the
// repo root and parses it with a small tag scanner, because tests run in Node with no DOM library
// (open point C-5). The ids checked here are the ones `ui/dom.ts` and `ui/events.ts` look up.

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RAW = readFileSync(join(ROOT, 'index.html'), 'utf8');
// Comments may legitimately mention a URL or an attribute, so the rules judge the markup only.
const HTML = RAW.replace(/<!--[\s\S]*?-->/g, '');

interface Tag {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  /** Attribute names exactly as written, lower-cased, including valueless ones. */
  readonly names: readonly string[];
  readonly index: number;
}

function parseAttrs(src: string): { attrs: Map<string, string>; names: string[] } {
  const attrs = new Map<string, string>();
  const names: string[] = [];
  const re = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  for (const m of src.matchAll(re)) {
    const name = (m[1] ?? '').toLowerCase();
    names.push(name);
    attrs.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return { attrs, names };
}

function startTags(html: string): Tag[] {
  const tags: Tag[] = [];
  for (const m of html.matchAll(/<([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g)) {
    const { attrs, names } = parseAttrs(m[2] ?? '');
    tags.push({ name: (m[1] ?? '').toLowerCase(), attrs, names, index: m.index ?? 0 });
  }
  return tags;
}

const TAGS = startTags(HTML);

function byId(id: string): Tag | undefined {
  return TAGS.find((t) => t.attrs.get('id') === id);
}

function need(id: string): Tag {
  const tag = byId(id);
  expect(tag, `#${id} exists in index.html`).toBeDefined();
  return tag as Tag;
}

function withTag(name: string): Tag[] {
  return TAGS.filter((t) => t.name === name);
}

describe('index.html: no inline code, no third party (US-01.1 to 01.3, US-24.4)', () => {
  it('has no inline <script>: every script has a src', () => {
    const scripts = withTag('script');
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) expect(s.attrs.get('src') ?? '').not.toBe('');
    // A script with a body would also show up as text between the tags.
    expect(/<script\b[^>]*>\s*\S/i.test(HTML)).toBe(false);
  });

  it('loads exactly one module script and at least one stylesheet link', () => {
    const modules = withTag('script').filter((s) => s.attrs.get('type') === 'module');
    expect(modules).toHaveLength(1);
    expect(withTag('script')).toHaveLength(1);
    expect(modules[0]?.attrs.get('src')).toMatch(/\/src\/call\/main\.ts$/);
    const sheets = withTag('link').filter((l) => (l.attrs.get('rel') ?? '').toLowerCase() === 'stylesheet');
    expect(sheets.length).toBeGreaterThanOrEqual(1);
    for (const l of sheets) expect(l.attrs.get('href') ?? '').not.toBe('');
  });

  it('has no <style> element and no style attribute', () => {
    expect(withTag('style')).toHaveLength(0);
    for (const t of TAGS) expect(t.names, `<${t.name}>`).not.toContain('style');
  });

  it('has no on* event-handler attribute', () => {
    for (const t of TAGS) {
      for (const n of t.names) expect(/^on[a-z]+$/.test(n), `<${t.name} ${n}>`).toBe(false);
    }
  });

  it('has no <input> element and no free-text control (US-15.8)', () => {
    expect(withTag('input')).toHaveLength(0);
    expect(withTag('textarea')).toHaveLength(0);
    expect(withTag('select')).toHaveLength(0);
    for (const t of TAGS) expect(t.attrs.get('contenteditable') ?? 'false').not.toBe('true');
  });

  it('names no absolute http or https URL', () => {
    expect(/https?:\/\//i.test(HTML)).toBe(false);
    // A protocol-relative URL is a third-party host as well.
    for (const t of TAGS) {
      for (const attr of ['src', 'href', 'action', 'poster']) {
        expect(t.attrs.get(attr) ?? '', `<${t.name} ${attr}>`).not.toMatch(/^\/\//);
      }
    }
  });
});

describe('index.html: head (US-01.10)', () => {
  it('sets the viewport meta with viewport-fit=cover', () => {
    const meta = withTag('meta').find((m) => m.attrs.get('name') === 'viewport');
    expect(meta).toBeDefined();
    const content = meta?.attrs.get('content') ?? '';
    expect(content).toContain('width=device-width');
    expect(content).toContain('initial-scale=1');
    expect(content).toContain('viewport-fit=cover');
  });

  it('sets the no-referrer meta', () => {
    const meta = withTag('meta').find((m) => m.attrs.get('name') === 'referrer');
    expect(meta?.attrs.get('content')).toBe('no-referrer');
  });

  it('declares a document language and a title element', () => {
    const html = withTag('html')[0];
    expect(html?.attrs.get('lang') ?? '').not.toBe('');
    expect(withTag('title')).toHaveLength(1);
  });
});

describe('index.html: accessibility structure (US-08.6, US-19.2, US-21.3)', () => {
  it('has exactly two aria-live="polite" regions: the line and the status', () => {
    const live = TAGS.filter((t) => t.attrs.has('aria-live'));
    expect(live).toHaveLength(2);
    for (const t of live) expect(t.attrs.get('aria-live')).toBe('polite');
    expect(need('announce-line').attrs.get('aria-live')).toBe('polite');
    expect(need('status').attrs.get('aria-live')).toBe('polite');
  });

  it('keeps the animated line element aria-hidden', () => {
    expect(need('line').attrs.get('aria-hidden')).toBe('true');
  });

  it('keeps the cassette header aria-hidden', () => {
    const cassette = TAGS.find((t) => (t.attrs.get('class') ?? '').split(/\s+/).includes('cassette'));
    expect(cassette, 'an element with class "cassette"').toBeDefined();
    expect(cassette?.attrs.get('aria-hidden')).toBe('true');
    // The tape label sits after the cassette opens, inside the hidden header.
    expect(need('tape').index).toBeGreaterThan(cassette?.index ?? Number.POSITIVE_INFINITY);
  });

  it('makes #screen a programmatic focus target (tabindex="-1")', () => {
    expect(need('screen').attrs.get('tabindex')).toBe('-1');
  });

  it('gives language chips a data-lang for en, ru and tg', () => {
    need('chips');
    const langs = TAGS.filter((t) => t.attrs.has('data-lang')).map((t) => t.attrs.get('data-lang'));
    expect([...langs].sort()).toEqual(['en', 'ru', 'tg']);
    for (const t of TAGS.filter((x) => x.attrs.has('data-lang'))) expect(t.name).toBe('button');
  });
});

describe('index.html: required elements exist (design 11.3)', () => {
  const REQUIRED = [
    'phone',
    'tape',
    'screen',
    'screen-intro',
    'screen-line',
    'screen-readback',
    'screen-keypad',
    'screen-end',
    'intro-title',
    'intro-sub',
    'intro-problem',
    'line',
    'line-clip',
    'rb-sentence',
    'rb-number',
    'rb-spoken',
    'kp-display',
    'kp-invalid',
    'end-text',
    'end-sub',
    'end-number',
    'notices',
    'notice-machine',
    'notice-recording',
    'notice-number',
    'privacy-link',
    'tajik-note',
    'no-voice',
    'status',
    'announce-line',
    'controls',
    'controls-intro',
    'controls-call',
    'controls-keypad',
    'controls-end',
    'chips',
    'btn-call',
    'btn-talk',
    'btn-type-number',
    'yesno',
    'btn-yes',
    'btn-no',
    'btn-hangup',
    'hint',
    'keypad',
    'btn-use-number',
    'btn-no-number',
    'btn-back',
    'btn-call-again',
    'btn-call-end',
  ] as const;

  it.each(REQUIRED)('has #%s', (id) => {
    need(id);
  });

  it('has no duplicate id', () => {
    const ids = TAGS.map((t) => t.attrs.get('id')).filter((v): v is string => v !== undefined);
    expect(ids.length).toBe(new Set(ids).size);
  });

  it('uses <button> for every control, with type="button"', () => {
    const controls = [
      'btn-call',
      'btn-talk',
      'btn-type-number',
      'btn-yes',
      'btn-no',
      'btn-hangup',
      'btn-use-number',
      'btn-no-number',
      'btn-back',
      'btn-call-again',
      'btn-call-end',
    ];
    for (const id of controls) {
      const t = need(id);
      expect(t.name, `#${id}`).toBe('button');
      expect(t.attrs.get('type'), `#${id}`).toBe('button');
    }
  });

  it('has the keypad keys 0 to 9, +, and back as buttons with data-key (US-15.2)', () => {
    const keys = TAGS.filter((t) => t.attrs.has('data-key'));
    expect(keys.map((k) => k.attrs.get('data-key')).sort()).toEqual(
      ['+', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 'back'].sort(),
    );
    for (const k of keys) {
      expect(k.name).toBe('button');
      expect(k.attrs.get('type')).toBe('button');
    }
    // The keys live inside the #keypad container that events.ts delegates from.
    const pad = need('keypad');
    for (const k of keys) expect(k.index).toBeGreaterThan(pad.index);
  });

  it('starts every non-intro screen and every non-intro panel hidden (templates toggled by hidden)', () => {
    for (const id of ['screen-line', 'screen-readback', 'screen-keypad', 'screen-end']) {
      expect(need(id).attrs.has('hidden'), `#${id}`).toBe(true);
    }
    for (const id of ['controls-call', 'controls-keypad', 'controls-end']) {
      expect(need(id).attrs.has('hidden'), `#${id}`).toBe(true);
    }
    expect(need('screen-intro').attrs.has('hidden')).toBe(false);
    expect(need('controls-intro').attrs.has('hidden')).toBe(false);
  });
});

describe('index.html: privacy link (US-02.7)', () => {
  it('points to /privacy.html and opens in the same tab', () => {
    const link = need('privacy-link');
    expect(link.name).toBe('a');
    expect(link.attrs.get('href')).toBe('/privacy.html');
    const target = link.attrs.get('target');
    expect(target === undefined || target === '_self').toBe(true);
  });
});

describe('index.html: intro order (US-19.7)', () => {
  it('runs label, title, sub, machine notice, recording notice, chips, Tajik note, Call, privacy link', () => {
    const order = [
      'tape',
      'intro-title',
      'intro-sub',
      'notice-machine',
      'notice-recording',
      'chips',
      'tajik-note',
      'btn-call',
      'privacy-link',
    ];
    const positions = order.map((id) => need(id).index);
    const sorted = [...positions].sort((a, b) => a - b);
    expect(positions).toEqual(sorted);
    expect(new Set(positions).size).toBe(positions.length);
  });

  it('puts the number sentence inside the recording notice block (US-02.3)', () => {
    const recording = need('notice-recording');
    const number = need('notice-number');
    expect(number.index).toBeGreaterThan(recording.index);
  });
});
