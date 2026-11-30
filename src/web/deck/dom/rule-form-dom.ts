// The rule form and the Callers panel (Requirements 8.1, 8.2, 8.3, 8.5, 8.8 to 8.12, 8.14).
//
// Both are thin shells. Validation and the request body come from the pure `view/rule-form`
// module, and the shell decides nothing else. Owner and caller text goes in with `setText`
// or as an element property, never as markup.

import type { Result } from '../../../core';
import { t } from '../../../shared/i18n/index';
import type { I18nKey } from '../../../shared/i18n/index';
import type { CallerRecord } from '../../../shared/api';
import type { ApiError } from '../api/client';
import type { CallerRule, Lang } from '../api/types';
import { errorKeyFor } from '../view/error-map';
import { buildCallerRequestBody, GREETING_MAX_CHARS, validateRuleForm } from '../view/rule-form';
import type {
  CallerRequestBody,
  FieldError,
  FieldName,
  RuleFormValues,
  SnoozeChoice,
} from '../view/rule-form';
import { focusInput } from './focus';
import { setText } from './render-text';

type SaveResult = Result<unknown, ApiError>;

const RULES: readonly CallerRule[] = ['answer', 'ignore', 'haunt', 'not_now', 'never'];
const SNOOZE_CHOICES: readonly SnoozeChoice[] = ['1h', 'tonight', 'until_cleared'];

// Used when a 429 arrives without a readable Retry-After, as in the PIN gate.
const DEFAULT_WAIT_SEC = 60;

const FIELD_ERROR_KEYS: Readonly<Record<FieldName, I18nKey>> = {
  name: 'deck_rule_err_name',
  snoozeFor: 'deck_rule_err_snooze',
  personalGreeting: 'deck_rule_err_greeting',
};

function errorLine(lang: Lang, error: ApiError): string {
  return t(lang, errorKeyFor(error.code)).replace(
    '{seconds}',
    String(error.retryAfterSec ?? DEFAULT_WAIT_SEC),
  );
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  role?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (role !== undefined) node.dataset['role'] = role;
  return node;
}

function textEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  role: string,
  value: string,
): HTMLElementTagNameMap[K] {
  const node = el(tag, role);
  setText(node, value);
  return node;
}

function greetingCount(lang: Lang, value: string): string {
  return t(lang, 'deck_rule_greeting_count')
    .replace('{count}', String(Array.from(value).length))
    .replace('{max}', String(GREETING_MAX_CHARS));
}

// ---------------------------------------------------------------------------------------
// Rule form
// ---------------------------------------------------------------------------------------

export interface RuleFormDeps {
  readonly root: HTMLElement;
  readonly lang: Lang;
  readonly onSave: (body: CallerRequestBody) => Promise<SaveResult>;
  readonly onCancel: () => void;
}

export interface RuleForm {
  open(initial?: Partial<RuleFormValues>): void;
  close(): void;
}

export function createRuleForm(deps: RuleFormDeps): RuleForm {
  const { root, lang, onSave, onCancel } = deps;

  let values: RuleFormValues = emptyValues();
  let pending = false;
  // Bumped on open and close, so a reply that arrives after close() is ignored.
  let generation = 0;

  let snoozeAnchor: HTMLElement | null = null;
  let snoozeGroup: HTMLElement | null = null;
  let statusLine: HTMLElement | null = null;
  const errorSlots = new Map<FieldName, HTMLElement>();

  function emptyValues(): RuleFormValues {
    return { name: '', rule: 'answer', snoozeFor: null, personalGreeting: '', hauntEnabled: false };
  }

  function setValues(patch: Partial<RuleFormValues>): void {
    values = { ...values, ...patch };
  }

  function showFieldErrors(errors: readonly FieldError[]): void {
    for (const [field, slot] of errorSlots) {
      const found = errors.find((e) => e.field === field);
      if (found === undefined) {
        slot.replaceChildren();
      } else {
        slot.replaceChildren();
        const line = textEl('p', 'field-error', t(lang, FIELD_ERROR_KEYS[field]));
        line.dataset['field'] = field;
        slot.append(line);
      }
    }
  }

  function say(value: string): void {
    if (statusLine !== null) setText(statusLine, value);
  }

  function buildSnoozeGroup(): HTMLElement {
    const group = el('fieldset', 'snooze');
    group.append(textEl('legend', 'snooze-legend', t(lang, 'deck_rule_snooze')));
    for (const choice of SNOOZE_CHOICES) {
      const label = el('label');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = 'snoozeFor';
      radio.value = choice;
      radio.checked = values.snoozeFor === choice;
      radio.addEventListener('change', () => {
        if (radio.checked) setValues({ snoozeFor: choice });
      });
      const text = el('span');
      setText(text, t(lang, `deck_snooze_${choice}`));
      label.append(radio, text);
      group.append(label);
    }
    const slot = el('div');
    errorSlots.set('snoozeFor', slot);
    group.append(slot);
    return group;
  }

  // The snooze choices exist only while the rule is Not now (8.3). Typed values live in
  // `values`, so showing or hiding the group never loses them.
  function syncSnoozeGroup(): void {
    if (snoozeAnchor === null) return;
    const wanted = values.rule === 'not_now';
    if (wanted && snoozeGroup === null) {
      snoozeGroup = buildSnoozeGroup();
      snoozeAnchor.after(snoozeGroup);
    } else if (!wanted && snoozeGroup !== null) {
      snoozeGroup.remove();
      snoozeGroup = null;
      errorSlots.delete('snoozeFor');
    }
  }

  async function onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (pending) return;
    const errors = validateRuleForm(values);
    showFieldErrors(errors);
    if (errors.length > 0) {
      say('');
      return;
    }
    const mine = generation;
    say('');
    pending = true;
    let result: SaveResult;
    try {
      result = await onSave(buildCallerRequestBody(values));
    } finally {
      pending = false;
    }
    if (mine !== generation) return;
    if (result.ok) {
      close();
      return;
    }
    // The form and its values stay, so the owner can try again.
    say(errorLine(lang, result.error));
  }

  function build(): HTMLFormElement {
    errorSlots.clear();
    snoozeGroup = null;

    const form = el('form', 'rule-form');
    form.noValidate = true;
    form.addEventListener('submit', (event) => {
      void onSubmit(event);
    });

    form.append(textEl('h2', 'rule-title', t(lang, 'deck_rule_title')));

    // Name
    const nameLabel = el('label');
    nameLabel.append(textEl('span', 'name-label', t(lang, 'deck_rule_name')));
    const nameInput = el('input');
    nameInput.type = 'text';
    nameInput.name = 'name';
    nameInput.autocomplete = 'off';
    nameInput.value = values.name;
    nameInput.addEventListener('input', () => {
      setValues({ name: nameInput.value });
    });
    nameLabel.append(nameInput);
    const nameSlot = el('div');
    errorSlots.set('name', nameSlot);
    form.append(nameLabel, nameSlot);

    // Rules
    const rules = el('fieldset', 'rules');
    rules.append(textEl('legend', 'rules-legend', t(lang, 'deck_rule_rule')));
    for (const rule of RULES) {
      const label = el('label');
      const radio = el('input');
      radio.type = 'radio';
      radio.name = 'rule';
      radio.value = rule;
      radio.checked = values.rule === rule;
      radio.addEventListener('change', () => {
        if (!radio.checked) return;
        setValues({ rule });
        syncSnoozeGroup();
      });
      const name = textEl('span', 'rule-label', t(lang, `deck_rule_${rule}`));
      name.dataset['rule'] = rule;
      const help = textEl('span', 'rule-help', t(lang, `deck_rule_${rule}_help`));
      help.dataset['rule'] = rule;
      label.append(radio, name, help);
      rules.append(label);
    }
    snoozeAnchor = rules;
    form.append(rules);

    // Personal greeting with a live count (8.4)
    const greetingLabel = el('label');
    greetingLabel.append(textEl('span', 'greeting-label', t(lang, 'deck_rule_greeting')));
    const greeting = el('textarea');
    greeting.name = 'personalGreeting';
    greeting.value = values.personalGreeting;
    const count = textEl('p', 'greeting-count', greetingCount(lang, values.personalGreeting));
    greeting.addEventListener('input', () => {
      setValues({ personalGreeting: greeting.value });
      setText(count, greetingCount(lang, greeting.value));
    });
    greetingLabel.append(greeting);
    const greetingSlot = el('div');
    errorSlots.set('personalGreeting', greetingSlot);
    form.append(greetingLabel, count, greetingSlot);

    // Allow Haunt for this caller
    const hauntLabel = el('label');
    const haunt = el('input');
    haunt.type = 'checkbox';
    haunt.name = 'hauntEnabled';
    haunt.checked = values.hauntEnabled;
    haunt.addEventListener('change', () => {
      setValues({ hauntEnabled: haunt.checked });
    });
    hauntLabel.append(haunt, textEl('span', 'haunt-label', t(lang, 'deck_rule_haunt_allow')));
    form.append(hauntLabel);

    // Notes (8.8, 8.14)
    form.append(
      textEl('p', 'note', t(lang, 'deck_rule_note')),
      textEl('p', 'secret-note', t(lang, 'deck_rule_secret_note')),
    );

    const status = el('p', 'status');
    status.setAttribute('role', 'status');
    statusLine = status;
    form.append(status);

    const save = el('button');
    save.type = 'submit';
    setText(save, t(lang, 'deck_rule_save'));
    const cancel = el('button');
    cancel.type = 'button';
    cancel.dataset['action'] = 'cancel';
    setText(cancel, t(lang, 'deck_rule_cancel'));
    cancel.addEventListener('click', () => {
      close();
      onCancel();
    });
    form.append(save, cancel);

    syncSnoozeGroup();
    return form;
  }

  function open(initial?: Partial<RuleFormValues>): void {
    generation += 1;
    pending = false;
    values = { ...emptyValues(), ...initial };
    const form = build();
    root.replaceChildren(form);
    const nameInput = form.querySelector<HTMLInputElement>('input[name="name"]');
    if (nameInput !== null) focusInput(nameInput);
  }

  function close(): void {
    generation += 1;
    pending = false;
    root.replaceChildren();
    snoozeAnchor = null;
    snoozeGroup = null;
    statusLine = null;
    errorSlots.clear();
  }

  return { open, close };
}

// ---------------------------------------------------------------------------------------
// Callers panel
// ---------------------------------------------------------------------------------------

export interface CallersPanelDeps {
  readonly root: HTMLElement;
  readonly lang: Lang;
  readonly nowMs: () => number;
  readonly formatTime: (ms: number) => string;
  readonly onUndo: (id: string) => Promise<SaveResult>;
  readonly onEdit: (record: CallerRecord) => void;
}

export interface CallersPanel {
  render(callers: readonly CallerRecord[]): void;
}

export function createCallersPanel(deps: CallersPanelDeps): CallersPanel {
  const { root, lang, nowMs, formatTime, onUndo, onEdit } = deps;

  let records: readonly CallerRecord[] = [];
  let statusLine: HTMLElement | null = null;
  const undoing = new Set<string>();

  // A past `snoozeUntilMs` on a not_now record reads "Snooze ended", never "Snoozed" (8.12).
  function snoozeText(record: CallerRecord): string | null {
    if (record.rule !== 'not_now' || record.snoozeUntilMs === null) return null;
    if (record.snoozeUntilMs <= nowMs()) return t(lang, 'deck_callers_snooze_ended');
    return t(lang, 'deck_callers_snooze_until').replace('{time}', formatTime(record.snoozeUntilMs));
  }

  async function undo(record: CallerRecord): Promise<void> {
    if (undoing.has(record.id)) return;
    undoing.add(record.id);
    let result: SaveResult;
    try {
      result = await onUndo(record.id);
    } finally {
      undoing.delete(record.id);
    }
    if (!result.ok) {
      // The record stays, because the server did not remove it.
      if (statusLine !== null) setText(statusLine, errorLine(lang, result.error));
      return;
    }
    draw(records.filter((r) => r.id !== record.id));
  }

  function row(record: CallerRecord): HTMLElement {
    const item = el('li', 'caller');
    item.dataset['id'] = record.id;
    item.append(
      textEl('span', 'caller-name', record.name),
      textEl('span', 'caller-rule', t(lang, `deck_rule_${record.rule}`)),
    );
    const snooze = snoozeText(record);
    if (snooze !== null) item.append(textEl('span', 'caller-snooze', snooze));
    if (record.personalGreeting !== null && record.personalGreeting.length > 0) {
      item.append(textEl('span', 'caller-greeting', t(lang, 'deck_callers_greeting_set')));
    }

    const undoKey = el('button');
    undoKey.type = 'button';
    undoKey.dataset['action'] = 'undo';
    setText(undoKey, t(lang, 'deck_callers_undo'));
    undoKey.addEventListener('click', () => {
      void undo(record);
    });

    const editKey = el('button');
    editKey.type = 'button';
    editKey.dataset['action'] = 'edit';
    setText(editKey, t(lang, 'deck_callers_edit'));
    editKey.addEventListener('click', () => {
      onEdit(record);
    });

    item.append(undoKey, editKey);
    return item;
  }

  function draw(next: readonly CallerRecord[]): void {
    records = next;
    const title = textEl('h2', 'callers-title', t(lang, 'deck_callers_title'));
    const status = el('p', 'status');
    status.setAttribute('role', 'status');
    statusLine = status;

    const parts: HTMLElement[] = [title, status];
    if (next.length === 0) {
      parts.push(textEl('p', 'empty', t(lang, 'deck_callers_empty')));
    } else {
      const list = el('ul', 'callers');
      list.append(...next.map(row));
      parts.push(list);
    }
    root.replaceChildren(...parts);
  }

  return { render: draw };
}
