// Feature: owner-deck, Property 15: Markup characters in caller-derived text render as text, never as elements
//
// Validates Requirements 16.8 and 4.9. `setText` is the one helper that writes caller-derived
// strings into the DOM. Whatever the string holds, the container must end up with that exact
// string as its `textContent` and with no child Element. jsdom parses markup the same way a
// browser does, so a regression to `innerHTML` would create elements and fail here.
// All data is generated or invented.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { setText } from '../../../../src/web/deck/dom/render-text';
import { RUNS } from '../helpers/arbitraries';

const MARKUP_CHARS = ['<', '>', '&', '"', "'"] as const;

const markupChar = fc.constantFrom(...MARKUP_CHARS);

// Snippets that a parser would turn into elements or entities if the string were read as HTML.
const markupSnippet = fc.constantFrom(
  '<b>x</b>',
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '<a href="tel:+992900000000">call</a>',
  '</div><div>',
  '<!-- c -->',
  '&amp;',
  '&lt;b&gt;',
  '&#60;i&#62;',
  '" onload="x',
  "' onclick='x",
);

// A mix of free text, single markup characters and whole snippets, with at least one markup
// character guaranteed so the property is never vacuous.
const arbMarkupText = fc
  .array(fc.oneof(fc.string({ maxLength: 12 }), markupChar, markupSnippet), {
    minLength: 1,
    maxLength: 12,
  })
  .map((parts) => parts.join(''))
  .filter((text) => MARKUP_CHARS.some((ch) => text.includes(ch)));

function makeContainer(): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  return container;
}

describe('setText (Property 15)', () => {
  it('keeps the string as textContent and adds no child Element', () => {
    fc.assert(
      fc.property(arbMarkupText, (text) => {
        const container = makeContainer();
        try {
          setText(container, text);
          expect(container.textContent).toBe(text);
          expect(container.children.length).toBe(0);
          expect(container.querySelectorAll('*').length).toBe(0);
        } finally {
          container.remove();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('holds on a container that already has children, which are replaced by text', () => {
    fc.assert(
      fc.property(arbMarkupText, (text) => {
        const container = makeContainer();
        try {
          const old = document.createElement('span');
          old.textContent = 'old';
          container.appendChild(old);
          setText(container, text);
          expect(container.textContent).toBe(text);
          expect(container.children.length).toBe(0);
          expect(container.contains(old)).toBe(false);
        } finally {
          container.remove();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('holds for any string, with or without markup characters', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        const container = makeContainer();
        try {
          setText(container, text);
          expect(container.textContent).toBe(text);
          expect(container.children.length).toBe(0);
        } finally {
          container.remove();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('is idempotent: writing the same string twice gives the same result', () => {
    fc.assert(
      fc.property(arbMarkupText, (text) => {
        const container = makeContainer();
        try {
          setText(container, text);
          setText(container, text);
          expect(container.textContent).toBe(text);
          expect(container.children.length).toBe(0);
        } finally {
          container.remove();
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('does not make the document gain any element outside the container', () => {
    fc.assert(
      fc.property(arbMarkupText, (text) => {
        const container = makeContainer();
        try {
          const before = document.querySelectorAll('*').length;
          setText(container, text);
          expect(document.querySelectorAll('*').length).toBe(before);
        } finally {
          container.remove();
        }
      }),
      { numRuns: RUNS },
    );
  });
});

describe('setText examples', () => {
  it.each([
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '&amp; &lt; &gt;',
    '"quoted" and \'single\'',
    'Call <a href="tel:+992 90 000 0000">+992 90 000 0000</a>',
  ])('renders %j as plain text', (text) => {
    const container = makeContainer();
    setText(container, text);
    expect(container.textContent).toBe(text);
    expect(container.children.length).toBe(0);
    container.remove();
  });

  it('writes an empty string as an empty element', () => {
    const container = makeContainer();
    container.textContent = 'before';
    setText(container, '');
    expect(container.textContent).toBe('');
    expect(container.children.length).toBe(0);
    container.remove();
  });
});
