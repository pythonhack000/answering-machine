import { describe, expect, it } from 'vitest';
import { scanDistHtml } from '../../scripts/check-dist-html';

// Guard (US-01.2, US-01.3, US-24.4): the built pages must hold nothing the Worker's CSP would block
// and must name no third-party origin. `scripts/check-dist.ts` runs this scan over `dist/index.html`
// and `dist/privacy.html` in `npm run check`. The scan returns a list of problems and does not
// throw; an empty list means a clean page. These tests rely only on the list length, so they do not
// fix the shape of one problem.

const CLEAN = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
  '<meta name="referrer" content="no-referrer">',
  '<title>Answering machine</title>',
  '<script type="module" crossorigin src="/assets/index-abc123.js"></script>',
  '<link rel="stylesheet" crossorigin href="/assets/index-abc123.css">',
  '</head>',
  '<body>',
  '<main id="screen" tabindex="-1" data-phase="intro" data-reels="off" data-led="off">',
  '<p aria-live="polite" class="sr-only"></p>',
  '<a href="/privacy.html">Privacy</a>',
  '<a href="privacy.html#ru">RU</a>',
  '<button type="button" class="big" disabled hidden>Call</button>',
  '</main>',
  '</body>',
  '</html>',
].join('\n');

const page = (body: string): string => `<!doctype html><html><head></head><body>${body}</body></html>`;

describe('scanDistHtml: clean pages', () => {
  it('returns no problems for a clean built page', () => {
    expect(scanDistHtml(CLEAN)).toEqual([]);
  });

  it('returns no problems for an empty document', () => {
    expect(scanDistHtml('')).toEqual([]);
  });

  it('accepts a module script and a stylesheet that load from the same origin', () => {
    expect(scanDistHtml(page('<script type="module" src="/assets/a.js"></script><link rel="stylesheet" href="/assets/a.css">'))).toEqual([]);
    expect(scanDistHtml(page('<script src="assets/a.js" defer></script>'))).toEqual([]);
  });

  it('accepts relative URLs of every kind the app uses', () => {
    const html = page(
      '<a href="/privacy.html">p</a><a href="#en">en</a><a href="./index.html">i</a><a href="../x">x</a><link rel="icon" href="/favicon.ico">',
    );
    expect(scanDistHtml(html)).toEqual([]);
  });

  it('does not mistake ordinary attributes and words for the banned ones', () => {
    const html = page(
      '<p class="style-note" data-state="on" content="x">The word style and the word onboarding are only text.</p>' +
        '<div id="once" data-onclick-note="no"></div>',
    );
    expect(scanDistHtml(html)).toEqual([]);
  });
});

describe('scanDistHtml: inline code', () => {
  it('flags an inline script', () => {
    expect(scanDistHtml(page('<script>window.x = 1;</script>')).length).toBeGreaterThan(0);
  });

  it('flags an empty inline script', () => {
    expect(scanDistHtml(page('<script></script>')).length).toBeGreaterThan(0);
  });

  it('flags an inline script that has attributes but no src', () => {
    expect(scanDistHtml(page('<script type="module">import "/a.js";</script>')).length).toBeGreaterThan(0);
  });

  it('flags an inline script written in upper case', () => {
    expect(scanDistHtml(page('<SCRIPT>alert(1)</SCRIPT>')).length).toBeGreaterThan(0);
  });

  it('flags a bad inline script that sits beside a good external one', () => {
    const html = page('<script type="module" src="/assets/a.js"></script><script>x()</script>');
    expect(scanDistHtml(html).length).toBeGreaterThan(0);
  });

  it('flags a <style> element', () => {
    expect(scanDistHtml(page('<style>body { color: red }</style>')).length).toBeGreaterThan(0);
  });

  it('flags a <style> element with attributes and upper case', () => {
    expect(scanDistHtml(page('<STYLE media="all">p{}</STYLE>')).length).toBeGreaterThan(0);
  });

  it('flags a style attribute, whatever the quoting', () => {
    expect(scanDistHtml(page('<p style="color:red">x</p>')).length).toBeGreaterThan(0);
    expect(scanDistHtml(page("<p style='color:red'>x</p>")).length).toBeGreaterThan(0);
    expect(scanDistHtml(page('<p style=color:red>x</p>')).length).toBeGreaterThan(0);
    expect(scanDistHtml(page('<p class="a" STYLE="color:red">x</p>')).length).toBeGreaterThan(0);
  });

  it.each(['onclick', 'onload', 'onerror', 'onpointerdown', 'onsubmit'])('flags an inline %s handler', (name) => {
    expect(scanDistHtml(page(`<button ${name}="go()">x</button>`)).length).toBeGreaterThan(0);
    expect(scanDistHtml(page(`<button ${name}='go()'>x</button>`)).length).toBeGreaterThan(0);
  });

  it('flags an event handler written in upper case', () => {
    expect(scanDistHtml(page('<button ONCLICK="go()">x</button>')).length).toBeGreaterThan(0);
  });
});

describe('scanDistHtml: third-party origins', () => {
  it('flags an https:// script', () => {
    expect(scanDistHtml(page('<script src="https://cdn.example.com/a.js"></script>')).length).toBeGreaterThan(0);
  });

  it('flags an http:// stylesheet', () => {
    expect(scanDistHtml(page('<link rel="stylesheet" href="http://example.com/a.css">')).length).toBeGreaterThan(0);
  });

  it('flags a Google Fonts link, the case the design reference had', () => {
    const html = page('<link href="https://fonts.googleapis.com/css2?family=Michroma" rel="stylesheet">');
    expect(scanDistHtml(html).length).toBeGreaterThan(0);
  });

  it('flags an https:// link in an anchor, an image or plain text', () => {
    expect(scanDistHtml(page('<a href="https://example.com/">x</a>')).length).toBeGreaterThan(0);
    expect(scanDistHtml(page('<img src="https://example.com/a.png" alt="">')).length).toBeGreaterThan(0);
    expect(scanDistHtml(page('<p>See https://example.com/ for more.</p>')).length).toBeGreaterThan(0);
  });

  it('flags an origin written in upper case', () => {
    expect(scanDistHtml(page('<a href="HTTPS://EXAMPLE.COM/">x</a>')).length).toBeGreaterThan(0);
  });

  it('flags an origin even when it is the app\'s own absolute address', () => {
    // The page must use relative URLs. An absolute own-origin URL would break on another host.
    expect(scanDistHtml(page('<a href="https://answering-machine.example.workers.dev/privacy.html">p</a>')).length).toBeGreaterThan(0);
  });
});

describe('scanDistHtml: several problems', () => {
  it('reports more than one problem when different kinds are present', () => {
    const html = page(
      '<script>x()</script><style>p{}</style><p style="a:b" onclick="go()">x</p><a href="https://example.com/">y</a>',
    );
    expect(scanDistHtml(html).length).toBeGreaterThanOrEqual(2);
  });

  it('does not report a clean page after a bad one (no state kept between calls)', () => {
    expect(scanDistHtml(page('<script>x()</script>')).length).toBeGreaterThan(0);
    expect(scanDistHtml(CLEAN)).toEqual([]);
    expect(scanDistHtml(page('<script>x()</script>')).length).toBeGreaterThan(0);
  });

  it('never throws for odd input', () => {
    for (const html of ['<', '<script', '<script src="', '<p style=', '\u0000', '<<<>>>', 'https://', '<p on=>']) {
      expect(() => scanDistHtml(html)).not.toThrow();
    }
  });
});
