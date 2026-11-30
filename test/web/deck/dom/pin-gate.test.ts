// Requirements 1.2, 1.4, 1.5, 1.6, 1.7, 1.10: the PIN gate.
//
// The module under test is `src/web/deck/dom/pin-gate.ts` (task D49). This file fixes its
// contract:
//
//   createPinGate({ root, lang, link, login, onSuccess }) -> { show(), hide() }
//
// - `root` is the element the gate owns. `show()` replaces everything inside it with the
//   PIN form, so no Track, Brief or transcript data can stay on screen (1.2).
// - `login(link, pin)` is `ApiClient.login`. It returns a `Result` and never throws.
// - `onSuccess()` runs once after a successful login. The shell then loads the Tape_Index.
// - Selectors used here: `form`, `input[type="password"]`, `button[type="submit"]` and
//   `[role="alert"]` for the message line.
//
// jsdom runs the DOM. Timers are fake, so the 429 wait is checked without waiting.
// All data is invented. PINs are made-up digit strings.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../../../../src/core';
import { t } from '../../../../src/shared/i18n/index';
import type { ApiError } from '../../../../src/web/deck/api/client';
import { createPinGate } from '../../../../src/web/deck/dom/pin-gate';

type LoginResult = Result<{ ok: true }, ApiError>;

const LINK = 'demo-link-token';
const GOOD_PIN = '123456';

const OK: LoginResult = { ok: true, value: { ok: true } };

function failure(code: ApiError['code'], retryAfterSec: number | null = null): LoginResult {
  return { ok: false, error: { code, retryAfterSec } };
}

interface Harness {
  readonly root: HTMLElement;
  readonly login: ReturnType<typeof vi.fn<(link: string, pin: string) => Promise<LoginResult>>>;
  readonly onSuccess: ReturnType<typeof vi.fn<() => void>>;
  readonly gate: ReturnType<typeof createPinGate>;
}

function setup(reply: LoginResult = OK): Harness {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const login = vi.fn<(link: string, pin: string) => Promise<LoginResult>>(() => Promise.resolve(reply));
  const onSuccess = vi.fn<() => void>();
  const gate = createPinGate({ root, lang: 'en', link: LINK, login, onSuccess });
  return { root, login, onSuccess, gate };
}

function input(root: HTMLElement): HTMLInputElement {
  const el = root.querySelector<HTMLInputElement>('input[type="password"]');
  if (el === null) throw new Error('no password input');
  return el;
}

function submitKey(root: HTMLElement): HTMLButtonElement {
  const el = root.querySelector<HTMLButtonElement>('button[type="submit"]');
  if (el === null) throw new Error('no submit key');
  return el;
}

function message(root: HTMLElement): string {
  return root.querySelector('[role="alert"]')?.textContent ?? '';
}

async function submit(root: HTMLElement, pin: string): Promise<void> {
  input(root).value = pin;
  submitKey(root).click();
  await vi.advanceTimersByTimeAsync(0);
}

function waitText(seconds: number): string {
  return t('en', 'deck_pin_wait').replace('{seconds}', String(seconds));
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe('PIN gate: nothing else is rendered (1.2)', () => {
  it('replaces any data in the root with the form', () => {
    const h = setup();
    h.root.innerHTML = '<ul><li class="track">Secret transcript</li></ul><article>Brief text</article>';
    h.gate.show();
    expect(h.root.textContent).not.toContain('Secret transcript');
    expect(h.root.textContent).not.toContain('Brief text');
    expect(h.root.querySelector('.track, article, ul')).toBeNull();
    expect(h.root.querySelectorAll('form').length).toBe(1);
  });

  it('shows the title, the label and the submit text from the table', () => {
    const h = setup();
    h.gate.show();
    expect(h.root.textContent).toContain(t('en', 'deck_pin_title'));
    expect(h.root.textContent).toContain(t('en', 'deck_pin_label'));
    expect(submitKey(h.root).textContent).toBe(t('en', 'deck_pin_submit'));
  });

  it('shows no error message before the first submit', () => {
    const h = setup();
    h.gate.show();
    expect(message(h.root)).toBe('');
  });

  it('hide() removes the form', () => {
    const h = setup();
    h.gate.show();
    h.gate.hide();
    expect(h.root.querySelector('form')).toBeNull();
    expect(h.root.querySelector('input')).toBeNull();
  });
});

describe('PIN gate: the input (1.6)', () => {
  it('is a password field', () => {
    const h = setup();
    h.gate.show();
    expect(input(h.root).type).toBe('password');
  });

  it('has a label tied to the input', () => {
    const h = setup();
    h.gate.show();
    const el = input(h.root);
    const label = h.root.querySelector(`label[for="${el.id}"]`);
    expect(el.id).not.toBe('');
    expect(label?.textContent).toBe(t('en', 'deck_pin_label'));
  });
});

describe('PIN gate: validation before any request (1.6)', () => {
  it.each([
    ['empty', ''],
    ['5 digits', '12345'],
    ['13 digits', '1234567890123'],
    ['a letter', '12345a'],
    ['a space', '123 456'],
    ['leading space', ' 123456'],
    ['punctuation', '123-456'],
    ['non-Latin digits', '١٢٣٤٥٦'],
    ['markup', '<b>123456</b>'],
  ])('rejects %s without a request', async (_name, pin) => {
    const h = setup();
    h.gate.show();
    await submit(h.root, pin);
    expect(h.login).not.toHaveBeenCalled();
    expect(h.onSuccess).not.toHaveBeenCalled();
    expect(message(h.root)).toBe(t('en', 'deck_pin_invalid'));
  });

  it.each([
    ['6 digits', '123456'],
    ['9 digits', '123456789'],
    ['12 digits', '123456789012'],
  ])('accepts %s and sends it with the link', async (_name, pin) => {
    const h = setup();
    h.gate.show();
    await submit(h.root, pin);
    expect(h.login).toHaveBeenCalledTimes(1);
    expect(h.login).toHaveBeenCalledWith(LINK, pin);
  });
});

describe('PIN gate: login outcomes', () => {
  it('calls onSuccess once after a 200', async () => {
    const h = setup(OK);
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    expect(h.onSuccess).toHaveBeenCalledTimes(1);
  });

  it('shows one fixed message after a 401 and does not call onSuccess (1.4)', async () => {
    const h = setup(failure('unauthorized'));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    expect(message(h.root)).toBe(t('en', 'deck_pin_wrong'));
    expect(h.onSuccess).not.toHaveBeenCalled();
  });

  it('shows the same 401 text for every wrong attempt, in every language', async () => {
    for (const lang of ['en', 'ru', 'tg'] as const) {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const login = vi.fn<(link: string, pin: string) => Promise<LoginResult>>(() =>
        Promise.resolve(failure('unauthorized')),
      );
      createPinGate({ root, lang, link: LINK, login, onSuccess: vi.fn() }).show();
      await submit(root, '111111');
      const first = message(root);
      await submit(root, '222222');
      expect(first).toBe(t(lang, 'deck_pin_wrong'));
      expect(message(root)).toBe(first);
    }
  });

  it('does not say whether the link or the PIN was wrong (1.4)', async () => {
    const h = setup(failure('unauthorized'));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    const text = message(h.root).toLowerCase();
    expect(text).not.toMatch(/(only|just) the (link|pin)/);
    expect(text).not.toMatch(/(link|pin) (is|was) (wrong|incorrect|unknown)/);
  });

  it('clears the message of an earlier failure when the next submit is rejected locally', async () => {
    const h = setup(failure('unauthorized'));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    await submit(h.root, '1');
    expect(message(h.root)).toBe(t('en', 'deck_pin_invalid'));
  });

  it('shows a translated line for a network failure', async () => {
    const h = setup(failure('network'));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    expect(message(h.root)).toBe(t('en', 'deck_error_network'));
    expect(h.onSuccess).not.toHaveBeenCalled();
  });
});

describe('PIN gate: 429 wait (1.5)', () => {
  it('shows the wait time from Retry-After and disables the submit key', async () => {
    const h = setup(failure('rate_limited', 30));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    expect(message(h.root)).toBe(waitText(30));
    expect(submitKey(h.root).disabled).toBe(true);
    expect(h.onSuccess).not.toHaveBeenCalled();
  });

  it('keeps the key disabled until the time has passed, then enables it', async () => {
    const h = setup(failure('rate_limited', 30));
    h.gate.show();
    await submit(h.root, GOOD_PIN);

    await vi.advanceTimersByTimeAsync(29_000);
    expect(submitKey(h.root).disabled).toBe(true);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(submitKey(h.root).disabled).toBe(false);
  });

  it('sends no request while the key is disabled', async () => {
    const h = setup(failure('rate_limited', 30));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    expect(h.login).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    await submit(h.root, GOOD_PIN);
    expect(h.login).toHaveBeenCalledTimes(1);
  });

  it('allows a new attempt after the wait', async () => {
    const h = setup(failure('rate_limited', 5));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    await vi.advanceTimersByTimeAsync(5_000);

    h.login.mockResolvedValueOnce(OK);
    await submit(h.root, GOOD_PIN);
    expect(h.login).toHaveBeenCalledTimes(2);
    expect(h.onSuccess).toHaveBeenCalledTimes(1);
  });

  it('counts the wait down in the message', async () => {
    const h = setup(failure('rate_limited', 10));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(message(h.root)).toBe(waitText(6));
  });
});

describe('PIN gate: the PIN is kept only in the input (1.7, 1.10)', () => {
  it.each([
    ['an invalid value', OK, '12'],
    ['a 200', OK, GOOD_PIN],
    ['a 401', failure('unauthorized'), GOOD_PIN],
    ['a 429', failure('rate_limited', 20), GOOD_PIN],
    ['a network failure', failure('network'), GOOD_PIN],
  ] as const)('clears the input after %s', async (_name, reply, pin) => {
    const h = setup(reply);
    h.gate.show();
    await submit(h.root, pin);
    expect(input(h.root).value).toBe('');
  });

  it('does not copy the PIN into the DOM text or attributes', async () => {
    const h = setup(failure('unauthorized'));
    h.gate.show();
    const pin = '987654';
    await submit(h.root, pin);
    expect(h.root.textContent).not.toContain(pin);
    expect(h.root.innerHTML).not.toContain(pin);
  });

  it('writes nothing to storage, cookies or the console', async () => {
    const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    );
    const storageWrites = vi.spyOn(Storage.prototype, 'setItem');
    const h = setup(failure('unauthorized'));
    h.gate.show();
    await submit(h.root, GOOD_PIN);
    h.login.mockResolvedValueOnce(failure('rate_limited', 3));
    await submit(h.root, GOOD_PIN);
    await vi.advanceTimersByTimeAsync(3_000);
    h.login.mockResolvedValueOnce(OK);
    await submit(h.root, GOOD_PIN);

    // Count writes on the Storage prototype instead of reading `window.localStorage.length`.
    // Under some Node versions `window.localStorage` is undefined in the jsdom project, which
    // made the old check throw. A write spy checks the same rule (no PIN or token is stored)
    // without depending on that global.
    expect(storageWrites).not.toHaveBeenCalled();
    expect(document.cookie).toBe('');
    for (const spy of consoleSpies) expect(spy).not.toHaveBeenCalled();
  });
});
