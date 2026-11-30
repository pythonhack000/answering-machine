// Pure scan of a built HTML page (US-01.2, US-01.3, US-24.4). `scripts/check-dist.ts` runs it over
// `dist/index.html` and `dist/privacy.html`. It finds what the Worker's CSP would block (inline
// script, <style>, style= and on*= attributes) and any absolute http(s) origin, since the pages
// must use relative URLs only. It returns a list of problems and never throws; empty means clean.

// A start tag: a name, then attribute text in which quoted values may contain `>`.
const TAG = /<([a-zA-Z][^\s>/]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
// One attribute: a name and an optional quoted or bare value.
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+))?/g;
const ORIGIN = /https?:\/\/[^\s"'<>)]*/gi;

export function scanDistHtml(html: string): string[] {
  const problems: string[] = [];
  try {
    for (const tag of html.matchAll(TAG)) {
      const name = (tag[1] ?? '').toLowerCase();
      const attrText = tag[2] ?? '';
      const attrNames: string[] = [];
      for (const attr of attrText.matchAll(ATTR)) {
        attrNames.push((attr[1] ?? '').toLowerCase());
      }

      if (name === 'script' && !attrNames.includes('src')) {
        problems.push('inline <script> (no src)');
      }
      if (name === 'style') {
        problems.push('<style> element');
      }
      for (const attrName of attrNames) {
        if (attrName === 'style') {
          problems.push(`style attribute on <${name}>`);
        } else if (/^on[a-z]+$/.test(attrName)) {
          problems.push(`inline event handler ${attrName} on <${name}>`);
        }
      }
    }

    for (const origin of html.matchAll(ORIGIN)) {
      problems.push(`absolute URL: ${origin[0].slice(0, 80)}`);
    }
  } catch {
    // Total by contract. A scan that cannot finish must not look clean.
    problems.push('scan failed');
  }
  return problems;
}
