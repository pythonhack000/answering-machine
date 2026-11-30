// The PIN gate (Requirements 1.2 to 1.7). It owns one root element. While the form is shown,
// the root holds nothing else, so no Track, Brief or transcript can stay on screen.
//
// The PIN lives only in the input element. It is read once per submit and the input is cleared
// at once, before the request is sent, so no copy stays in a variable or in the DOM.

import type { Result } from '../../../core';
import { t } from '../../../shared/i18n/index';
import type { I18nKey } from '../../../shared/i18n/index';
import type { ApiError } from '../api/client';
import type { Lang } from '../api/types';
import { errorKeyFor } from '../view/error-map';
import { focusInput } from './focus';
import { setText } from './render-text';

export interface PinGateDeps {
  readonly root: HTMLElement;
  readonly lang: Lang;
  readonly link: string;
  readonly login: (link: string, pin: string) => Promise<Result<{ ok: true }, ApiError>>;
  readonly onSuccess: () => void;
}

export interface PinGate {
  show(): void;
  hide(): void;
}

// ASCII digits only: `\d` would also match other scripts in some engines.
const PIN_PATTERN = /^[0-9]{6,12}$/;

// Used when a 429 arrives without a readable Retry-After, so the key is never left open.
const DEFAULT_WAIT_SEC = 60;

const INPUT_ID = 'deck-pin-input';

export function createPinGate(deps: PinGateDeps): PinGate {
  const { root, lang, link, login, onSuccess } = deps;

  let input: HTMLInputElement | null = null;
  let submitKey: HTMLButtonElement | null = null;
  let messageLine: HTMLElement | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let waiting = false;
  let pending = false;
  // Bumped on every show and hide, so a reply that arrives after hide() is ignored.
  let generation = 0;

  function stopTimer(): void {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    waiting = false;
  }

  function say(text: string): void {
    if (messageLine !== null) setText(messageLine, text);
  }

  function sayKey(key: I18nKey): void {
    say(t(lang, key));
  }

  function waitLine(seconds: number): string {
    return t(lang, 'deck_pin_wait').replace('{seconds}', String(seconds));
  }

  function startWait(seconds: number): void {
    stopTimer();
    waiting = true;
    let remaining = Math.max(1, Math.ceil(seconds));
    if (submitKey !== null) submitKey.disabled = true;
    say(waitLine(remaining));
    timer = setInterval(() => {
      remaining -= 1;
      if (remaining > 0) {
        say(waitLine(remaining));
        return;
      }
      stopTimer();
      if (submitKey !== null) submitKey.disabled = false;
      say('');
      if (input !== null) focusInput(input);
    }, 1000);
  }

  function showFailure(error: ApiError): void {
    if (error.code === 'unauthorized') {
      // One fixed line: it must not reveal whether the link or the PIN was wrong (1.4).
      sayKey('deck_pin_wrong');
      return;
    }
    if (error.code === 'rate_limited') {
      startWait(error.retryAfterSec ?? DEFAULT_WAIT_SEC);
      return;
    }
    say(t(lang, errorKeyFor(error.code)).replace('{seconds}', String(DEFAULT_WAIT_SEC)));
  }

  async function onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (input === null || waiting || pending) return;
    const mine = generation;
    const pin = input.value;
    input.value = '';

    if (!PIN_PATTERN.test(pin)) {
      sayKey('deck_pin_invalid');
      focusInput(input);
      return;
    }

    say('');
    pending = true;
    let result: Result<{ ok: true }, ApiError>;
    try {
      result = await login(link, pin);
    } finally {
      pending = false;
    }
    if (mine !== generation) return;

    if (result.ok) {
      onSuccess();
      return;
    }
    showFailure(result.error);
    if (!waiting && input !== null) focusInput(input);
  }

  function show(): void {
    stopTimer();
    generation += 1;
    pending = false;

    const form = document.createElement('form');
    form.noValidate = true;

    const title = document.createElement('h1');
    setText(title, t(lang, 'deck_pin_title'));

    const label = document.createElement('label');
    label.htmlFor = INPUT_ID;
    setText(label, t(lang, 'deck_pin_label'));

    const field = document.createElement('input');
    field.id = INPUT_ID;
    field.type = 'password';
    field.inputMode = 'numeric';
    field.autocomplete = 'off';
    field.maxLength = 64;

    const key = document.createElement('button');
    key.type = 'submit';
    setText(key, t(lang, 'deck_pin_submit'));

    const line = document.createElement('p');
    line.setAttribute('role', 'alert');

    form.append(title, label, field, key, line);
    form.addEventListener('submit', (event) => {
      void onSubmit(event);
    });

    input = field;
    submitKey = key;
    messageLine = line;
    // replaceChildren drops whatever was in the root, so nothing else stays on screen (1.2).
    root.replaceChildren(form);
    focusInput(field);
  }

  function hide(): void {
    stopTimer();
    generation += 1;
    pending = false;
    root.replaceChildren();
    input = null;
    submitKey = null;
    messageLine = null;
  }

  return { show, hide };
}
