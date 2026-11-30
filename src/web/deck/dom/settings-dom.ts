// The settings panel (Requirements 3.8, 14.2 to 14.8).
//
// The panel validates `HH:MM` and the time zone before it sends anything (14.5), keeps the
// typed values when a request fails (14.6), and shows the retention period as plain text
// (14.4). "Erase all tapes" sits below the form and needs the owner to type the word from the
// i18n table before the confirm key works (3.8). The panel decides nothing about the
// request itself: the shell sends it and passes the `Result` back.

import type { Result } from '../../../core';
import { t } from '../../../shared/i18n/index';
import type { I18nKey } from '../../../shared/i18n/index';
import type { PutSettingsRequest, Settings } from '../../../shared/api';
import type { ApiError } from '../api/client';
import type { Lang } from '../api/types';
import { errorKeyFor } from '../view/error-map';
import { setText } from './render-text';

type SaveResult = Result<Settings, ApiError>;
type EraseResult = Result<unknown, ApiError>;

export interface SettingsPanelDeps {
  readonly root: HTMLElement;
  readonly lang: Lang;
  readonly onSave: (body: PutSettingsRequest) => Promise<SaveResult>;
  // Optional so the panel can be built without the erase key wired up.
  readonly onEraseAll?: () => Promise<EraseResult>;
}

export interface SettingsPanel {
  render(settings: Settings): void;
}

type TimeField = 'quietStart' | 'quietEnd' | 'tz';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const RULES: readonly Settings['defaultRule'][] = ['answer', 'ignore', 'haunt'];

const LANG_LABELS: Readonly<Record<Lang, string>> = {
  en: 'English',
  ru: 'Русский',
  tg: 'Тоҷикӣ',
};

// Real 24-hour times only: 00:00 to 23:59, two digits each.
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

// Used when a 429 arrives without a readable Retry-After, as in the PIN gate.
const DEFAULT_WAIT_SEC = 60;

function errorLine(lang: Lang, error: ApiError): string {
  return t(lang, errorKeyFor(error.code)).replace(
    '{seconds}',
    String(error.retryAfterSec ?? DEFAULT_WAIT_SEC),
  );
}

// Class names come from src/web/deck/styles/*.css. The settings panel sits on the felt, so
// text uses `note` (pale green, made for felt), field errors use `reason` (black on white,
// readable anywhere), the save key is the `btn` pill and the erase key is a dark `key`.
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

// A heading with a Dymo strip inside it, as the tape index labels are drawn. The heading
// keeps the role and the text, so it reads the same to a test or a screen reader.
function dymoHeading(
  tag: 'h2' | 'h3',
  role: string,
  value: string,
  modifier: 'real' | 'scam',
  className: string,
): HTMLElementTagNameMap[typeof tag] {
  const heading = el(tag, role, className);
  heading.append(textEl('span', 'dymo-text', value, `dymo dymo--${modifier}`));
  return heading;
}

interface FormValues {
  ownerLang: Lang;
  defaultRule: Settings['defaultRule'];
  hauntEnabled: boolean;
  quietEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  tz: string;
}

function valuesFrom(settings: Settings): FormValues {
  return {
    ownerLang: settings.ownerLang,
    defaultRule: settings.defaultRule,
    hauntEnabled: settings.hauntEnabled,
    quietEnabled: settings.quietHours.enabled,
    quietStart: settings.quietHours.start,
    quietEnd: settings.quietHours.end,
    tz: settings.quietHours.tz,
  };
}

function validate(values: FormValues): readonly TimeField[] {
  const bad: TimeField[] = [];
  if (!HHMM.test(values.quietStart)) bad.push('quietStart');
  if (!HHMM.test(values.quietEnd)) bad.push('quietEnd');
  if (values.tz.trim().length === 0) bad.push('tz');
  return bad;
}

const FIELD_ERROR_KEYS: Readonly<Record<TimeField, I18nKey>> = {
  quietStart: 'deck_settings_err_time',
  quietEnd: 'deck_settings_err_time',
  tz: 'deck_settings_err_timezone',
};

export function createSettingsPanel(deps: SettingsPanelDeps): SettingsPanel {
  const { root, lang, onSave, onEraseAll } = deps;

  let current: Settings | null = null;
  let values: FormValues | null = null;
  let pending = false;
  let erasing = false;
  // Bumped on every render, so a reply that arrives for an older render is ignored.
  let generation = 0;

  let statusLine: HTMLElement | null = null;
  let quietNoteSlot: HTMLElement | null = null;
  let hauntNoteSlot: HTMLElement | null = null;
  const errorSlots = new Map<TimeField, HTMLElement>();

  function say(value: string): void {
    if (statusLine !== null) setText(statusLine, value);
  }

  function patch(change: Partial<FormValues>): void {
    if (values !== null) values = { ...values, ...change };
  }

  function showFieldErrors(bad: readonly TimeField[]): void {
    for (const [field, slot] of errorSlots) {
      slot.replaceChildren();
      if (bad.includes(field)) {
        const line = textEl('p', 'field-error', t(lang, FIELD_ERROR_KEYS[field]), 'reason');
        line.dataset['field'] = field;
        slot.append(line);
      }
    }
  }

  // The notes follow the form live (14.7, 14.8).
  function syncNotes(): void {
    if (values === null) return;
    if (quietNoteSlot !== null) {
      quietNoteSlot.replaceChildren();
      if (values.quietEnabled) {
        quietNoteSlot.append(
          textEl('p', 'quiet-note', t(lang, 'deck_settings_quiet_note'), 'note settings__note'),
        );
      }
    }
    if (hauntNoteSlot !== null) {
      hauntNoteSlot.replaceChildren();
      if (values.defaultRule === 'haunt') {
        hauntNoteSlot.append(
          textEl('p', 'haunt-note', t(lang, 'deck_settings_haunt_note'), 'note settings__note'),
        );
      }
    }
  }

  function labelled(caption: string, control: HTMLElement): HTMLLabelElement {
    const label = el('label', undefined, 'settings__row');
    label.append(textEl('span', 'label', caption, 'settings__label note'), control);
    return label;
  }

  function errorSlot(field: TimeField): HTMLElement {
    const slot = el('div', undefined, 'settings__error');
    errorSlots.set(field, slot);
    return slot;
  }

  function textInput(name: TimeField, value: string): HTMLInputElement {
    const input = el('input', undefined, 'settings__control');
    input.type = 'text';
    input.name = name;
    input.autocomplete = 'off';
    input.value = value;
    input.addEventListener('input', () => {
      if (name === 'quietStart') patch({ quietStart: input.value });
      else if (name === 'quietEnd') patch({ quietEnd: input.value });
      else patch({ tz: input.value });
    });
    return input;
  }

  async function onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (pending || values === null || current === null) return;
    const bad = validate(values);
    showFieldErrors(bad);
    if (bad.length > 0) {
      say('');
      return;
    }
    const body: PutSettingsRequest = {
      ownerLang: values.ownerLang,
      defaultRule: values.defaultRule,
      hauntEnabled: values.hauntEnabled,
      quietHours: {
        enabled: values.quietEnabled,
        start: values.quietStart,
        end: values.quietEnd,
        tz: values.tz.trim(),
      },
      // Not editable here, so it goes back as it came.
      defaultCountry: current.defaultCountry,
    };
    const mine = generation;
    say('');
    pending = true;
    let result: SaveResult;
    try {
      result = await onSave(body);
    } finally {
      pending = false;
    }
    if (mine !== generation) return;
    if (result.ok) {
      render(result.value);
      say(t(lang, 'deck_settings_saved'));
      return;
    }
    // The form keeps what the owner typed. A 400 shows one fixed line, never the server text.
    say(
      result.error.code === 'bad_request'
        ? t(lang, 'deck_settings_invalid')
        : errorLine(lang, result.error),
    );
  }

  function buildForm(settings: Settings, v: FormValues): HTMLFormElement {
    errorSlots.clear();
    const form = el('form', 'settings-form', 'settings');
    form.noValidate = true;
    form.addEventListener('submit', (event) => {
      void onSubmit(event);
    });

    form.append(
      dymoHeading('h2', 'settings-title', t(lang, 'deck_settings_title'), 'real', 'settings__title'),
    );

    const langSelect = el('select', undefined, 'settings__control');
    langSelect.name = 'ownerLang';
    for (const code of LANGS) {
      const option = el('option');
      option.value = code;
      setText(option, LANG_LABELS[code]);
      langSelect.append(option);
    }
    langSelect.value = v.ownerLang;
    langSelect.addEventListener('change', () => {
      const next = LANGS.find((code) => code === langSelect.value);
      if (next !== undefined) patch({ ownerLang: next });
    });
    form.append(labelled(t(lang, 'deck_settings_lang'), langSelect));

    const ruleSelect = el('select', undefined, 'settings__control');
    ruleSelect.name = 'defaultRule';
    for (const rule of RULES) {
      const option = el('option');
      option.value = rule;
      setText(option, t(lang, `deck_rule_${rule}`));
      ruleSelect.append(option);
    }
    ruleSelect.value = v.defaultRule;
    ruleSelect.addEventListener('change', () => {
      const next = RULES.find((rule) => rule === ruleSelect.value);
      if (next !== undefined) patch({ defaultRule: next });
      syncNotes();
    });
    form.append(labelled(t(lang, 'deck_settings_default_rule'), ruleSelect));

    hauntNoteSlot = el('div', undefined, 'settings__slot');
    form.append(hauntNoteSlot);

    const haunt = el('input', undefined, 'settings__switch');
    haunt.type = 'checkbox';
    haunt.name = 'hauntEnabled';
    haunt.checked = v.hauntEnabled;
    haunt.addEventListener('change', () => {
      patch({ hauntEnabled: haunt.checked });
    });
    form.append(labelled(t(lang, 'deck_settings_haunt'), haunt));

    const quiet = el('input', undefined, 'settings__switch');
    quiet.type = 'checkbox';
    quiet.name = 'quietEnabled';
    quiet.checked = v.quietEnabled;
    quiet.addEventListener('change', () => {
      patch({ quietEnabled: quiet.checked });
      syncNotes();
    });
    form.append(labelled(t(lang, 'deck_settings_quiet'), quiet));

    quietNoteSlot = el('div', undefined, 'settings__slot');
    form.append(quietNoteSlot);

    form.append(
      labelled(t(lang, 'deck_settings_quiet_start'), textInput('quietStart', v.quietStart)),
      errorSlot('quietStart'),
      labelled(t(lang, 'deck_settings_quiet_end'), textInput('quietEnd', v.quietEnd)),
      errorSlot('quietEnd'),
      labelled(t(lang, 'deck_settings_timezone'), textInput('tz', v.tz)),
      errorSlot('tz'),
    );

    // The default country is shown, not edited here (14.2).
    form.append(
      textEl(
        'p',
        'country',
        `${t(lang, 'deck_settings_country')}: +${settings.defaultCountry.callingCode}`,
        'note settings__country',
      ),
    );

    // Plain text, no form control, so there is nothing to change (14.4).
    form.append(
      textEl(
        'p',
        'retention',
        t(lang, 'deck_settings_retention').replace('{days}', String(settings.retentionDays)),
        'note settings__retention',
      ),
    );

    const status = el('p', 'status', 'note slip__status settings__status');
    status.setAttribute('role', 'status');
    statusLine = status;
    form.append(status);

    const save = el('button', undefined, 'btn btn--call settings__save');
    save.type = 'submit';
    setText(save, t(lang, 'deck_settings_save'));
    form.append(save);

    return form;
  }

  // "Erase all tapes" with typed confirmation (3.8). The confirm key stays disabled until
  // the owner types the word from the i18n table exactly.
  function buildErase(): HTMLElement {
    const section = el('section', 'erase-all', 'settings settings--erase');
    const word = t(lang, 'deck_erase_all_word');

    section.append(
      dymoHeading('h3', 'erase-title', t(lang, 'deck_erase_all'), 'scam', 'settings__title'),
      textEl(
        'p',
        'erase-prompt',
        t(lang, 'deck_erase_all_prompt').replace('{word}', word),
        'note settings__note',
      ),
    );

    const input = el('input', undefined, 'settings__control');
    input.type = 'text';
    input.name = 'eraseWord';
    input.autocomplete = 'off';
    input.setAttribute('aria-label', t(lang, 'deck_erase_all'));

    const confirm = el('button', undefined, 'key settings__erase');
    confirm.type = 'button';
    confirm.dataset['action'] = 'erase-all';
    confirm.disabled = true;
    setText(confirm, t(lang, 'deck_erase_all_confirm'));

    const status = el('p', 'erase-status', 'note settings__status');
    status.setAttribute('role', 'status');

    input.addEventListener('input', () => {
      confirm.disabled = erasing || input.value !== word;
    });

    confirm.addEventListener('click', () => {
      if (erasing || input.value !== word || onEraseAll === undefined) return;
      const mine = generation;
      erasing = true;
      confirm.disabled = true;
      setText(status, '');
      void onEraseAll()
        .then((result) => {
          if (mine !== generation) return;
          if (result.ok) {
            input.value = '';
          } else {
            setText(status, errorLine(lang, result.error));
          }
        })
        .finally(() => {
          erasing = false;
          if (mine === generation) confirm.disabled = input.value !== word;
        });
    });

    section.append(input, confirm, status);
    return section;
  }

  function render(settings: Settings): void {
    generation += 1;
    pending = false;
    erasing = false;
    current = settings;
    values = valuesFrom(settings);
    const form = buildForm(settings, values);
    syncNotes();
    root.replaceChildren(form, buildErase());
  }

  return { render };
}
