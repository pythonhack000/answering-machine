// Requirements 14.2, 14.4, 14.5, 14.6, 14.7, 14.8: the settings panel.
//
// The module under test is `src/web/deck/dom/settings-dom.ts` (task D57). This file fixes its
// contract. The module exports one factory:
//
//   createSettingsPanel({ root, lang, onSave }) -> { render(settings) }
//
// - `render(settings)` replaces everything inside `root` with the panel, filled from a
//   `Settings` value. `lang` is the owner language used for every string.
// - `onSave(body)` receives a `PutSettingsRequest` (all of `Settings` except the read-only
//   `retentionDays` and `hasGreetingClip`). It returns a `Result<Settings, ApiError>`.
// - The panel validates first. Quiet hours start and end must be `HH:MM` (24-hour) and the
//   time zone must not be empty after trimming. When any check fails, `onSave` is not called
//   and each error shows next to its field (14.5).
// - On success the panel shows the returned values and the line `deck_settings_saved`.
// - On failure the form keeps the values the owner typed. A `bad_request` error shows the one
//   fixed line `deck_settings_invalid` (14.6). Other codes show `errorKeyFor(code)`.
// - The retention text is read-only text taken from `Settings.retentionDays` (14.4).
// - The quiet-hours note shows only while the quiet-hours switch is on (14.7). The Haunt
//   note shows only while the default rule is Haunt (14.8). Both follow the form live.
//
// Selectors used here:
//   form                    form[data-role="settings-form"]
//   language                select[name="ownerLang"]  (en, ru, tg)
//   default rule            select[name="defaultRule"]  (answer, ignore, haunt)
//   Haunt switch            input[type="checkbox"][name="hauntEnabled"]
//   quiet-hours switch      input[type="checkbox"][name="quietEnabled"]
//   quiet start / end       input[name="quietStart"], input[name="quietEnd"]
//   time zone               input[name="tz"]
//   retention               [data-role="retention"]  (plain text, no form control inside)
//   notes                   [data-role="quiet-note"], [data-role="haunt-note"]
//   field errors            [data-role="field-error"][data-field="quietStart|quietEnd|tz"]
//   status line             [data-role="status"]
//   save key                button[type="submit"]
//
// jsdom runs the DOM. All data is invented.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../../../../src/core';
import { t } from '../../../../src/shared/i18n/index';
import type { PutSettingsRequest, Settings } from '../../../../src/shared/api';
import type { ApiError } from '../../../../src/web/deck/api/client';
import { createSettingsPanel } from '../../../../src/web/deck/dom/settings-dom';

type SaveResult = Result<Settings, ApiError>;

function base(over: Partial<Settings> = {}): Settings {
  return {
    ownerLang: 'en',
    defaultRule: 'answer',
    hauntEnabled: false,
    quietHours: { enabled: false, start: '22:00', end: '07:00', tz: 'Asia/Dushanbe' },
    defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
    retentionDays: 30,
    hasGreetingClip: false,
    ...over,
  };
}

function q(root: ParentNode, selector: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(selector);
}

function text(el: Element | null | undefined): string {
  return el?.textContent ?? '';
}

function field<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  return el;
}

function setup(settings: Settings = base(), reply?: SaveResult) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const onSave = vi.fn<(body: PutSettingsRequest) => Promise<SaveResult>>((body) =>
    Promise.resolve(reply ?? { ok: true, value: { ...settings, ...body, retentionDays: 30, hasGreetingClip: false } }),
  );
  const panel = createSettingsPanel({ root, lang: 'en', onSave });
  panel.render(settings);
  return { root, panel, onSave };
}

function type(root: HTMLElement, selector: string, value: string): void {
  const el = field<HTMLInputElement>(root, selector);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function toggle(root: HTMLElement, selector: string): void {
  field<HTMLInputElement>(root, selector).click();
}

function chooseDefaultRule(root: HTMLElement, rule: string): void {
  const el = field<HTMLSelectElement>(root, 'select[name="defaultRule"]');
  el.value = rule;
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

async function save(root: HTMLElement): Promise<void> {
  field<HTMLButtonElement>(root, 'button[type="submit"]').click();
  await Promise.resolve();
  await Promise.resolve();
}

function fieldError(root: HTMLElement, name: string): string | null {
  const el = q(root, `[data-role="field-error"][data-field="${name}"]`);
  return el === null ? null : text(el);
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('settings panel: the fields (14.2)', () => {
  it('shows the language, default rule, Haunt switch, quiet hours and time zone with their values', () => {
    const h = setup(
      base({
        ownerLang: 'ru',
        defaultRule: 'ignore',
        hauntEnabled: true,
        quietHours: { enabled: true, start: '21:30', end: '06:15', tz: 'Europe/Moscow' },
      }),
    );
    expect(field<HTMLSelectElement>(h.root, 'select[name="ownerLang"]').value).toBe('ru');
    expect(field<HTMLSelectElement>(h.root, 'select[name="defaultRule"]').value).toBe('ignore');
    expect(field<HTMLInputElement>(h.root, 'input[name="hauntEnabled"]').checked).toBe(true);
    expect(field<HTMLInputElement>(h.root, 'input[name="quietEnabled"]').checked).toBe(true);
    expect(field<HTMLInputElement>(h.root, 'input[name="quietStart"]').value).toBe('21:30');
    expect(field<HTMLInputElement>(h.root, 'input[name="quietEnd"]').value).toBe('06:15');
    expect(field<HTMLInputElement>(h.root, 'input[name="tz"]').value).toBe('Europe/Moscow');
  });

  it('offers English, Russian and Tajik, and the three default rules', () => {
    const h = setup();
    const langs = Array.from(
      field<HTMLSelectElement>(h.root, 'select[name="ownerLang"]').options,
      (o) => o.value,
    );
    const rules = Array.from(
      field<HTMLSelectElement>(h.root, 'select[name="defaultRule"]').options,
      (o) => o.value,
    );
    expect(langs).toEqual(['en', 'ru', 'tg']);
    expect(rules).toEqual(['answer', 'ignore', 'haunt']);
  });

  it('shows the title and the field labels', () => {
    const h = setup();
    expect(q(h.root, 'form[data-role="settings-form"]')).not.toBeNull();
    const body = h.root.textContent ?? '';
    for (const key of [
      'deck_settings_title',
      'deck_settings_lang',
      'deck_settings_default_rule',
      'deck_settings_haunt',
      'deck_settings_quiet',
      'deck_settings_quiet_start',
      'deck_settings_quiet_end',
      'deck_settings_timezone',
    ] as const) {
      expect(body).toContain(t('en', key));
    }
  });
});

describe('settings panel: retention is read-only text (14.4)', () => {
  it('shows the retention period from Settings.retentionDays', () => {
    const h = setup();
    expect(text(q(h.root, '[data-role="retention"]'))).toBe(t('en', 'deck_settings_retention').replace('{days}', '30'));
  });

  it('has no form control inside the retention text', () => {
    const h = setup();
    const node = field(h.root, '[data-role="retention"]');
    expect(node.querySelector('input, select, textarea, button')).toBeNull();
  });

  it('does not send the retention days or the greeting clip flag', async () => {
    const h = setup();
    await save(h.root);
    const body = h.onSave.mock.calls[0]?.[0];
    expect(body).toBeDefined();
    expect(body).not.toHaveProperty('retentionDays');
    expect(body).not.toHaveProperty('hasGreetingClip');
  });
});

describe('settings panel: quiet-hours and Haunt notes (14.7, 14.8)', () => {
  it('shows the quiet-hours note only while quiet hours are on', () => {
    const h = setup(base({ quietHours: { enabled: false, start: '22:00', end: '07:00', tz: 'UTC' } }));
    expect(q(h.root, '[data-role="quiet-note"]')).toBeNull();
    toggle(h.root, 'input[name="quietEnabled"]');
    expect(text(q(h.root, '[data-role="quiet-note"]'))).toBe(t('en', 'deck_settings_quiet_note'));
    toggle(h.root, 'input[name="quietEnabled"]');
    expect(q(h.root, '[data-role="quiet-note"]')).toBeNull();
  });

  it('shows the quiet-hours note at once when the settings have quiet hours on', () => {
    const h = setup(base({ quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } }));
    expect(text(q(h.root, '[data-role="quiet-note"]'))).toBe(t('en', 'deck_settings_quiet_note'));
  });

  it('shows the Haunt note only while the default rule is Haunt', () => {
    const h = setup(base({ defaultRule: 'answer' }));
    expect(q(h.root, '[data-role="haunt-note"]')).toBeNull();
    chooseDefaultRule(h.root, 'haunt');
    expect(text(q(h.root, '[data-role="haunt-note"]'))).toBe(t('en', 'deck_settings_haunt_note'));
    chooseDefaultRule(h.root, 'ignore');
    expect(q(h.root, '[data-role="haunt-note"]')).toBeNull();
  });

  it('shows the Haunt note at once when the default rule is Haunt', () => {
    const h = setup(base({ defaultRule: 'haunt' }));
    expect(text(q(h.root, '[data-role="haunt-note"]'))).toBe(t('en', 'deck_settings_haunt_note'));
  });
});

describe('settings panel: HH:MM and time zone validation (14.5)', () => {
  const BAD_TIMES = ['', '7:00', '24:00', '12:60', '1200', 'ab:cd', '12:5', '12:345', ' 12:00x'];
  const GOOD_TIMES = ['00:00', '07:05', '12:30', '23:59'];

  for (const bad of BAD_TIMES) {
    it(`rejects the start time "${bad}" and sends no request`, async () => {
      const h = setup(base({ quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } }));
      type(h.root, 'input[name="quietStart"]', bad);
      await save(h.root);
      expect(h.onSave).not.toHaveBeenCalled();
      expect(fieldError(h.root, 'quietStart')).toBe(t('en', 'deck_settings_err_time'));
      expect(fieldError(h.root, 'quietEnd')).toBeNull();
    });
  }

  it('rejects a bad end time next to the end field only', async () => {
    const h = setup(base({ quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } }));
    type(h.root, 'input[name="quietEnd"]', '25:00');
    await save(h.root);
    expect(h.onSave).not.toHaveBeenCalled();
    expect(fieldError(h.root, 'quietEnd')).toBe(t('en', 'deck_settings_err_time'));
    expect(fieldError(h.root, 'quietStart')).toBeNull();
  });

  for (const good of GOOD_TIMES) {
    it(`accepts the time "${good}"`, async () => {
      const h = setup(base({ quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } }));
      type(h.root, 'input[name="quietStart"]', good);
      await save(h.root);
      expect(h.onSave).toHaveBeenCalledTimes(1);
      expect(h.onSave.mock.calls[0]?.[0].quietHours.start).toBe(good);
    });
  }

  it('rejects an empty or blank time zone and sends no request', async () => {
    const h = setup(base({ quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } }));
    for (const blank of ['', '   ']) {
      type(h.root, 'input[name="tz"]', blank);
      await save(h.root);
      expect(h.onSave).not.toHaveBeenCalled();
      expect(fieldError(h.root, 'tz')).toBe(t('en', 'deck_settings_err_timezone'));
    }
  });

  it('shows every error at once when several fields are wrong', async () => {
    const h = setup(base({ quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } }));
    type(h.root, 'input[name="quietStart"]', 'x');
    type(h.root, 'input[name="quietEnd"]', 'y');
    type(h.root, 'input[name="tz"]', '');
    await save(h.root);
    expect(h.onSave).not.toHaveBeenCalled();
    expect(fieldError(h.root, 'quietStart')).not.toBeNull();
    expect(fieldError(h.root, 'quietEnd')).not.toBeNull();
    expect(fieldError(h.root, 'tz')).not.toBeNull();
  });

  it('clears old errors once the values are valid and sends the trimmed time zone', async () => {
    const h = setup(base({ quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } }));
    type(h.root, 'input[name="quietStart"]', 'x');
    await save(h.root);
    expect(fieldError(h.root, 'quietStart')).not.toBeNull();
    type(h.root, 'input[name="quietStart"]', '21:00');
    type(h.root, 'input[name="tz"]', '  Asia/Dushanbe ');
    await save(h.root);
    expect(h.onSave).toHaveBeenCalledTimes(1);
    expect(q(h.root, '[data-role="field-error"]')).toBeNull();
    expect(h.onSave.mock.calls[0]?.[0].quietHours).toEqual({
      enabled: true,
      start: '21:00',
      end: '07:00',
      tz: 'Asia/Dushanbe',
    });
  });
});

describe('settings panel: saving (14.3)', () => {
  it('sends the changed values and keeps the default country', async () => {
    const h = setup();
    const select = field<HTMLSelectElement>(h.root, 'select[name="ownerLang"]');
    select.value = 'tg';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    chooseDefaultRule(h.root, 'haunt');
    toggle(h.root, 'input[name="hauntEnabled"]');
    await save(h.root);
    const expected: PutSettingsRequest = {
      ownerLang: 'tg',
      defaultRule: 'haunt',
      hauntEnabled: true,
      quietHours: { enabled: false, start: '22:00', end: '07:00', tz: 'Asia/Dushanbe' },
      defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
    };
    expect(h.onSave).toHaveBeenCalledWith(expected);
  });

  it('shows the returned values and the saved line on success', async () => {
    const returned = base({ defaultRule: 'ignore', hauntEnabled: true });
    const h = setup(base(), { ok: true, value: returned });
    await save(h.root);
    expect(field<HTMLSelectElement>(h.root, 'select[name="defaultRule"]').value).toBe('ignore');
    expect(field<HTMLInputElement>(h.root, 'input[name="hauntEnabled"]').checked).toBe(true);
    expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_settings_saved'));
  });
});

describe('settings panel: a failed request keeps the form values (14.6)', () => {
  it('keeps every typed value and shows the one fixed line on 400', async () => {
    const h = setup(
      base({ quietHours: { enabled: true, start: '22:00', end: '07:00', tz: 'UTC' } }),
      { ok: false, error: { code: 'bad_request', retryAfterSec: null } },
    );
    type(h.root, 'input[name="quietStart"]', '20:15');
    type(h.root, 'input[name="quietEnd"]', '05:45');
    type(h.root, 'input[name="tz"]', 'Asia/Dushanbe');
    chooseDefaultRule(h.root, 'ignore');
    toggle(h.root, 'input[name="hauntEnabled"]');
    await save(h.root);
    expect(h.onSave).toHaveBeenCalledTimes(1);
    expect(field<HTMLInputElement>(h.root, 'input[name="quietStart"]').value).toBe('20:15');
    expect(field<HTMLInputElement>(h.root, 'input[name="quietEnd"]').value).toBe('05:45');
    expect(field<HTMLInputElement>(h.root, 'input[name="tz"]').value).toBe('Asia/Dushanbe');
    expect(field<HTMLSelectElement>(h.root, 'select[name="defaultRule"]').value).toBe('ignore');
    expect(field<HTMLInputElement>(h.root, 'input[name="hauntEnabled"]').checked).toBe(true);
    expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_settings_invalid'));
  });

  it('does not show the server message or the saved line on 400', async () => {
    const h = setup(base(), { ok: false, error: { code: 'bad_request', retryAfterSec: null } });
    await save(h.root);
    expect(h.root.textContent ?? '').not.toContain(t('en', 'deck_settings_saved'));
  });

  it('shows the mapped error line for a network failure and keeps the values', async () => {
    const h = setup(base(), { ok: false, error: { code: 'network', retryAfterSec: null } });
    type(h.root, 'input[name="tz"]', 'Europe/Moscow');
    await save(h.root);
    expect(field<HTMLInputElement>(h.root, 'input[name="tz"]').value).toBe('Europe/Moscow');
    expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_error_network'));
  });

  it('can be saved again after a failure', async () => {
    const h = setup(base(), { ok: false, error: { code: 'bad_request', retryAfterSec: null } });
    await save(h.root);
    await save(h.root);
    expect(h.onSave).toHaveBeenCalledTimes(2);
  });
});
