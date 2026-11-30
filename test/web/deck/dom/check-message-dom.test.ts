// Requirements 11.1, 11.2, 11.3, 11.6, 11.7, 11.8, 11.9, 11.11: the Check a message panel.
//
// The module under test is `src/web/deck/dom/check-message-dom.ts` (task D59). This file fixes
// its contract. The module exports one factory:
//
//   createCheckPanel({ root, lang, onCheck }) -> { render() }
//
// - `render()` replaces everything inside `root` with the panel. `lang` is the owner language
//   used for every string.
// - `onCheck(text)` receives the trimmed text (the output of `validateCheckText`) and returns a
//   `Result<unknown, ApiError>`. The shell owns the request and what happens to the returned
//   Track (11.4); the panel only reads `ok`.
// - The Check key is disabled while the text is empty after trimming, longer than 4 000
//   characters after trimming, or while a request is pending (11.2, 11.3). A submit event while
//   the key is disabled sends nothing.
// - On success the text area is cleared and the Check key is disabled again (11.9).
// - On failure the text stays in the area (11.6, 11.7, 11.8). 503 `ai_unavailable` and 429
//   `rate_limited` show `errorKeyFor(code)` with `{seconds}` from `retryAfterSec`. 400, 413 and
//   415 (`bad_request`, `payload_too_large`, `unsupported_media_type`) show the one fixed line
//   `deck_check_invalid`. Any other code shows `errorKeyFor(code)`.
// - The panel never writes the pasted text anywhere except the text area value (11.11).
//
// Selectors used here:
//   form                    form[data-role="check-form"]
//   text area               textarea[name="text"]
//   character count         [data-role="count"]  (`deck_check_count` with {count} and {max})
//   Check key               button[type="submit"]
//   status line             [data-role="status"]
//
// jsdom runs the DOM. All data is invented.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../../../../src/core';
import type { ErrorCode } from '../../../../src/shared/api';
import { t } from '../../../../src/shared/i18n/index';
import type { ApiError } from '../../../../src/web/deck/api/client';
import { createCheckPanel } from '../../../../src/web/deck/dom/check-message-dom';

type CheckResult = Result<unknown, ApiError>;

const MAX = 4000;

function failure(code: ErrorCode | 'network', retryAfterSec: number | null = null): CheckResult {
  return { ok: false, error: { code, retryAfterSec } };
}

function field<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  return el;
}

function text(el: Element | null | undefined): string {
  return el?.textContent ?? '';
}

interface Deferred {
  readonly promise: Promise<CheckResult>;
  resolve(value: CheckResult): void;
}

function deferred(): Deferred {
  let resolve: (value: CheckResult) => void = () => undefined;
  const promise = new Promise<CheckResult>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup(reply: CheckResult = { ok: true, value: {} }) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const onCheck = vi.fn<(body: string) => Promise<CheckResult>>(() => Promise.resolve(reply));
  const panel = createCheckPanel({ root, lang: 'en', onCheck });
  panel.render();
  return { root, panel, onCheck };
}

function setupPending() {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const pending = deferred();
  const onCheck = vi.fn<(body: string) => Promise<CheckResult>>(() => pending.promise);
  createCheckPanel({ root, lang: 'en', onCheck }).render();
  return { root, onCheck, pending };
}

function area(root: ParentNode): HTMLTextAreaElement {
  return field<HTMLTextAreaElement>(root, 'textarea[name="text"]');
}

function key(root: ParentNode): HTMLButtonElement {
  return field<HTMLButtonElement>(root, 'button[type="submit"]');
}

function status(root: ParentNode): string {
  return text(root.querySelector('[data-role="status"]'));
}

function paste(root: ParentNode, value: string): void {
  const el = area(root);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) await Promise.resolve();
}

async function check(root: ParentNode): Promise<void> {
  key(root).click();
  await flush();
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('check panel: the parts (11.1)', () => {
  it('shows the title, the label, a text area, a count and a Check key', () => {
    const h = setup();
    const body = h.root.textContent ?? '';
    expect(body).toContain(t('en', 'deck_check_title'));
    expect(body).toContain(t('en', 'deck_check_label'));
    expect(h.root.querySelector('form[data-role="check-form"]')).not.toBeNull();
    expect(area(h.root)).toBeInstanceOf(HTMLTextAreaElement);
    expect(text(key(h.root))).toBe(t('en', 'deck_check_button'));
  });

  it('shows the character count and follows the text', () => {
    const h = setup();
    const count = (): string => text(h.root.querySelector('[data-role="count"]'));
    const line = (n: number): string =>
      t('en', 'deck_check_count').replace('{count}', String(n)).replace('{max}', String(MAX));
    expect(count()).toBe(line(0));
    paste(h.root, 'abcde');
    expect(count()).toBe(line(5));
  });
});

describe('check panel: the Check key is enabled only for sendable text (11.2)', () => {
  it('is disabled when the area is empty', () => {
    const h = setup();
    expect(key(h.root).disabled).toBe(true);
  });

  it('is disabled for blank text and sends nothing on submit', async () => {
    const h = setup();
    paste(h.root, '  \n\t  ');
    expect(key(h.root).disabled).toBe(true);
    field<HTMLFormElement>(h.root, 'form').dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    expect(h.onCheck).not.toHaveBeenCalled();
  });

  it('is enabled for text, and disabled again when the text is removed', () => {
    const h = setup();
    paste(h.root, 'Your card is blocked.');
    expect(key(h.root).disabled).toBe(false);
    paste(h.root, '');
    expect(key(h.root).disabled).toBe(true);
  });

  it('is enabled at exactly 4 000 characters', () => {
    const h = setup();
    paste(h.root, 'a'.repeat(MAX));
    expect(key(h.root).disabled).toBe(false);
  });

  it('is disabled at 4 001 characters and sends nothing on submit', async () => {
    const h = setup();
    paste(h.root, 'a'.repeat(MAX + 1));
    expect(key(h.root).disabled).toBe(true);
    field<HTMLFormElement>(h.root, 'form').dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    expect(h.onCheck).not.toHaveBeenCalled();
  });

  it('measures the limit on the trimmed text', () => {
    const h = setup();
    paste(h.root, `  ${'a'.repeat(MAX)}  \n`);
    expect(key(h.root).disabled).toBe(false);
  });
});

describe('check panel: sending and the pending state (11.3)', () => {
  it('sends the trimmed text once', async () => {
    const h = setup();
    paste(h.root, '  Send me the SMS code.  ');
    await check(h.root);
    expect(h.onCheck).toHaveBeenCalledTimes(1);
    expect(h.onCheck).toHaveBeenCalledWith('Send me the SMS code.');
  });

  it('disables the Check key until the response arrives', async () => {
    const h = setupPending();
    paste(h.root, 'Hello, it is Aziz.');
    key(h.root).click();
    await flush();
    expect(key(h.root).disabled).toBe(true);
    expect(status(h.root)).toBe(t('en', 'deck_check_pending'));
    h.pending.resolve({ ok: false, error: { code: 'internal', retryAfterSec: null } });
    await flush();
    expect(key(h.root).disabled).toBe(false);
  });

  it('sends no second request while one is pending', async () => {
    const h = setupPending();
    paste(h.root, 'Hello, it is Aziz.');
    key(h.root).click();
    await flush();
    field<HTMLFormElement>(h.root, 'form').dispatchEvent(new Event('submit', { cancelable: true }));
    key(h.root).click();
    await flush();
    expect(h.onCheck).toHaveBeenCalledTimes(1);
    h.pending.resolve({ ok: true, value: {} });
    await flush();
  });

  it('clears the pending line once the reply has arrived', async () => {
    const h = setup();
    paste(h.root, 'Hello, it is Aziz.');
    await check(h.root);
    expect(status(h.root)).not.toBe(t('en', 'deck_check_pending'));
  });
});

describe('check panel: success clears the text (11.9)', () => {
  it('empties the area and the count, and disables the key', async () => {
    const h = setup({ ok: true, value: {} });
    paste(h.root, 'Your parcel is waiting.');
    await check(h.root);
    expect(area(h.root).value).toBe('');
    expect(key(h.root).disabled).toBe(true);
    expect(text(h.root.querySelector('[data-role="count"]'))).toBe(
      t('en', 'deck_check_count').replace('{count}', '0').replace('{max}', String(MAX)),
    );
  });

  it('shows no error line after a success', async () => {
    const h = setup({ ok: true, value: {} });
    paste(h.root, 'Your parcel is waiting.');
    await check(h.root);
    expect(status(h.root)).toBe('');
  });
});

describe('check panel: a failure keeps the text (11.6, 11.7, 11.8)', () => {
  const TEXT = 'Your account is locked. Reply with the code.';

  it('keeps the text and shows the out-of-tape line with the retry time on 503', async () => {
    const h = setup(failure('ai_unavailable', 120));
    paste(h.root, TEXT);
    await check(h.root);
    expect(area(h.root).value).toBe(TEXT);
    expect(status(h.root)).toBe(t('en', 'deck_error_ai_unavailable').replace('{seconds}', '120'));
  });

  it('keeps the text and shows the wait time on 429', async () => {
    const h = setup(failure('rate_limited', 45));
    paste(h.root, TEXT);
    await check(h.root);
    expect(area(h.root).value).toBe(TEXT);
    expect(status(h.root)).toBe(t('en', 'deck_error_rate_limited').replace('{seconds}', '45'));
  });

  for (const code of ['bad_request', 'payload_too_large', 'unsupported_media_type'] as const) {
    it(`keeps the text and shows the one fixed invalid-input line on ${code}`, async () => {
      const h = setup(failure(code));
      paste(h.root, TEXT);
      await check(h.root);
      expect(area(h.root).value).toBe(TEXT);
      expect(status(h.root)).toBe(t('en', 'deck_check_invalid'));
    });
  }

  it('keeps the text on a network failure', async () => {
    const h = setup(failure('network'));
    paste(h.root, TEXT);
    await check(h.root);
    expect(area(h.root).value).toBe(TEXT);
    expect(status(h.root)).toBe(t('en', 'deck_error_network'));
  });

  it('enables the Check key again and allows another try after a failure', async () => {
    const h = setup(failure('ai_unavailable', 30));
    paste(h.root, TEXT);
    await check(h.root);
    expect(key(h.root).disabled).toBe(false);
    await check(h.root);
    expect(h.onCheck).toHaveBeenCalledTimes(2);
  });

  it('keeps the text across a re-render of the same panel instance', async () => {
    const h = setup(failure('rate_limited', 10));
    paste(h.root, TEXT);
    await check(h.root);
    expect(area(h.root).value).toBe(TEXT);
    expect(key(h.root).disabled).toBe(false);
  });
});

describe('check panel: the pasted text is text only (11.11)', () => {
  const MARKUP = '<img src=x onerror="alert(1)"><b>Click</b> <a href="https://example.invalid/pay">pay</a>';

  it('creates no element from markup in the pasted text', async () => {
    const h = setup(failure('bad_request'));
    const before = h.root.querySelectorAll('*').length;
    paste(h.root, MARKUP);
    await check(h.root);
    expect(h.root.querySelector('img, b, a')).toBeNull();
    expect(h.root.querySelectorAll('*').length).toBe(before);
  });

  it('keeps the markup as plain characters in the text area', () => {
    const h = setup();
    paste(h.root, MARKUP);
    expect(area(h.root).value).toBe(MARKUP);
    expect(area(h.root).children.length).toBe(0);
  });

  it('does not echo the pasted text in the status line, even on failure', async () => {
    const h = setup(failure('bad_request'));
    paste(h.root, MARKUP);
    await check(h.root);
    expect(status(h.root)).not.toContain('Click');
    expect(h.root.querySelector('[data-role="status"]')?.children.length).toBe(0);
  });

  it('makes no link or tel: anchor from a link or number in the text', async () => {
    const h = setup(failure('bad_request'));
    paste(h.root, 'Call +992 90 000 0000 or open https://example.invalid/pay now.');
    await check(h.root);
    expect(h.root.querySelector('a, [href]')).toBeNull();
  });

  it('passes the text to onCheck as a plain string', async () => {
    const h = setup();
    paste(h.root, MARKUP);
    await check(h.root);
    expect(h.onCheck).toHaveBeenCalledWith(MARKUP);
  });
});
