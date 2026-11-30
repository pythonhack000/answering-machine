/// <reference types="node" />
// Post-build check for the call page (US-24.4, US-23.10). Run after `vite build`, from `npm run check`.
// It scans `dist/index.html` and `dist/privacy.html` for what the Worker's CSP would block and for
// absolute URLs, then checks that every language section of the built privacy page states the
// retention period `RETENTION_DAYS`. Exit code 1 on any problem, 0 when clean. Prints problems only,
// never page content beyond what `scanDistHtml` reports.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RETENTION_DAYS } from '../src/shared/retention';
import { scanDistHtml } from './check-dist-html';
import { substituteRetention } from './substitute-retention';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const LANGS = ['en', 'ru', 'tg'] as const;

function read(path: string, problems: string[]): string | null {
  try {
    return readFileSync(join(ROOT, path), 'utf8');
  } catch {
    problems.push(`${path}: cannot read (run \`vite build\` first)`);
    return null;
  }
}

/** Visible text of a fragment: comments and tags dropped, whitespace collapsed. */
function textOf(fragment: string): string {
  return fragment
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sectionTexts(html: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /<section\b((?:"[^"]*"|'[^']*'|[^'">])*)>([\s\S]*?)<\/section>/gi;
  for (const m of html.matchAll(re)) {
    const id = /\bid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(m[1] ?? '');
    const name = id?.[1] ?? id?.[2] ?? id?.[3];
    if (name !== undefined) out.set(name, textOf(m[2] ?? ''));
  }
  return out;
}

// The built page must equal the source page with the placeholder replaced by `RETENTION_DAYS`, section
// by section. This catches a wrong number, a leftover placeholder and a section that lost the figure.
function checkRetention(builtHtml: string, sourceHtml: string, problems: string[]): void {
  if (/\{\{\s*RETENTION_DAYS\s*\}\}/.test(builtHtml)) {
    problems.push('dist/privacy.html: unreplaced RETENTION_DAYS placeholder');
  }
  let expectedHtml: string;
  try {
    expectedHtml = substituteRetention(sourceHtml, RETENTION_DAYS);
  } catch (e) {
    problems.push(`privacy.html: ${e instanceof Error ? e.message : 'substitution failed'}`);
    return;
  }
  const expected = sectionTexts(expectedHtml);
  const built = sectionTexts(builtHtml);
  for (const lang of LANGS) {
    const want = expected.get(lang);
    const got = built.get(lang);
    if (want === undefined) {
      problems.push(`privacy.html: no <section id="${lang}">`);
    } else if (got === undefined) {
      problems.push(`dist/privacy.html: no <section id="${lang}">`);
    } else if (got !== want) {
      problems.push(`dist/privacy.html: section ${lang} does not state ${RETENTION_DAYS} days as the source does`);
    } else if (!new RegExp(`(^|\\D)${RETENTION_DAYS}(\\D|$)`).test(got)) {
      problems.push(`dist/privacy.html: section ${lang} does not contain ${RETENTION_DAYS}`);
    }
  }
}

function main(): number {
  const problems: string[] = [];
  const index = read('dist/index.html', problems);
  const privacy = read('dist/privacy.html', problems);
  const source = read('privacy.html', problems);

  if (index !== null) {
    for (const p of scanDistHtml(index)) problems.push(`dist/index.html: ${p}`);
  }
  if (privacy !== null) {
    for (const p of scanDistHtml(privacy)) problems.push(`dist/privacy.html: ${p}`);
    if (source !== null) checkRetention(privacy, source, problems);
  }

  if (problems.length === 0) {
    process.stdout.write('check-dist: ok\n');
    return 0;
  }
  for (const p of problems) process.stderr.write(`check-dist: ${p}\n`);
  return 1;
}

process.exit(main());
