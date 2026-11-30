// The "Check a message" panel (Requirements 11.1 to 11.4, 11.6 to 11.9).
//
// The panel validates with the pure `validateCheckText` and keeps the Check key disabled
// while the text cannot be sent or a request is pending (11.2, 11.3). The shell owns the
// request and what happens to the returned Track (11.4), so the panel only reads `ok`.
// The pasted text goes into the text area value and nowhere else (11.11).

import type { Result } from '../../../core';
import { t } from '../../../shared/i18n/index';
import type { ApiError } from '../api/client';
import type { Lang } from '../api/types';
import { validateCheckText } from '../view/check-message';
import { errorKeyFor } from '../view/error-map';
import { setText } from './render-text';

type CheckResult = Result<unknown, ApiError>;

export interface CheckPanelDeps {
  readonly root: HTMLElement;
  readonly lang: Lang;
  readonly onCheck: (text: string) => Promise<CheckResult>;
}

export interface CheckPanel {
  render(): void;
}

// Shown in the count line. Mirrors the limit in `validateCheckText`, which the Worker repeats.
const MAX_CHECK_CHARS = 4000;

// Used when a 429 or 503 arrives without a readable Retry-After, as in the settings panel.
const DEFAULT_WAIT_SEC = 60;

// 400, 413 and 415 share one fixed line (11.8). The server text is never shown.
const INVALID_INPUT_CODES: readonly string[] = [
  'bad_request',
  'payload_too_large',
  'unsupported_media_type',
];

function errorLine(lang: Lang, error: ApiError): string {
  if (INVALID_INPUT_CODES.includes(error.code)) return t(lang, 'deck_check_invalid');
  return t(lang, errorKeyFor(error.code)).replace(
    '{seconds}',
    String(error.retryAfterSec ?? DEFAULT_WAIT_SEC),
  );
}

// Class names come from the stylesheets (base.css, machine.css). The panel sits in the
// plastic `.machine` drawer, so the Check key uses the plastic `.key` look and the count
// and status lines use `.note`, as the other drawer panels do. `data-role` stays for tests.
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  role?: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (role !== undefined) node.dataset['role'] = role;
  if (className !== undefined) node.className = className;
  return node;
}

function textEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  role: string,
  value: string,
  className?: string,
): HTMLElementTagNameMap[K] {
  const node = el(tag, role, className);
  setText(node, value);
  return node;
}

export function createCheckPanel(deps: CheckPanelDeps): CheckPanel {
  const { root, lang, onCheck } = deps;

  // Kept here so a re-render of the same panel does not lose the text (11.6 to 11.8).
  let draft = '';
  let pending = false;
  let statusMessage = '';

  let area: HTMLTextAreaElement | null = null;
  let countLine: HTMLElement | null = null;
  let statusLine: HTMLElement | null = null;
  let checkKey: HTMLButtonElement | null = null;

  function sendable(): boolean {
    return validateCheckText(draft).ok;
  }

  function sync(): void {
    if (countLine !== null) {
      const length = draft.trim().length;
      setText(
        countLine,
        t(lang, 'deck_check_count')
          .replace('{count}', String(length))
          .replace('{max}', String(MAX_CHECK_CHARS)),
      );
    }
    if (checkKey !== null) checkKey.disabled = pending || !sendable();
    if (statusLine !== null) {
      setText(statusLine, pending ? t(lang, 'deck_check_pending') : statusMessage);
    }
  }

  async function onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (pending) return;
    const checked = validateCheckText(draft);
    if (!checked.ok) return;
    pending = true;
    statusMessage = '';
    sync();
    let result: CheckResult;
    try {
      result = await onCheck(checked.text);
    } catch {
      // The shell returns a Result and does not throw. This keeps the key from sticking.
      result = { ok: false, error: { code: 'network', retryAfterSec: null } };
    }
    pending = false;
    if (result.ok) {
      draft = '';
      statusMessage = '';
      if (area !== null) area.value = '';
    } else {
      statusMessage = errorLine(lang, result.error);
    }
    sync();
  }

  function render(): void {
    const form = el('form', 'check-form', 'check');
    form.noValidate = true;
    form.addEventListener('submit', (event) => {
      void onSubmit(event);
    });

    const textarea = el('textarea');
    textarea.name = 'text';
    textarea.rows = 6;
    textarea.value = draft;
    textarea.setAttribute('aria-label', t(lang, 'deck_check_label'));
    textarea.addEventListener('input', () => {
      draft = textarea.value;
      sync();
    });
    area = textarea;

    const label = el('label');
    label.className = 'check__field';
    label.append(textEl('span', 'label', t(lang, 'deck_check_label'), 'check__label'), textarea);

    countLine = el('p', 'count', 'note check__count');

    const keys = el('div', undefined, 'keys check__keys');
    const key = el('button', undefined, 'key');
    key.type = 'submit';
    setText(key, t(lang, 'deck_check_button'));
    checkKey = key;
    keys.append(key);

    const status = el('p', 'status', 'note check__status');
    status.setAttribute('role', 'status');
    statusLine = status;

    form.append(
      textEl('h2', 'check-title', t(lang, 'deck_check_title'), 'check__title'),
      label,
      countLine,
      keys,
      status,
    );
    root.replaceChildren(form);
    sync();
  }

  return { render };
}
