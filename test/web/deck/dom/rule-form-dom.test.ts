// Requirements 8.1, 8.2, 8.3, 8.4, 8.7, 8.9, 8.12, 8.14: the rule form and the Callers panel.
//
// The module under test is `src/web/deck/dom/rule-form-dom.ts` (task D55). This file fixes its
// contract. The module exports two factories:
//
//   createRuleForm({ root, lang, onSave, onCancel }) -> { open(initial?), close() }
//   createCallersPanel({ root, lang, nowMs, formatTime, onUndo, onEdit }) -> { render(callers) }
//
// Rule form
// - `root` is the element the form owns. `open(initial)` replaces everything inside it with the
//   form. `initial` is a `Partial<RuleFormValues>`. Defaults: empty name, rule `answer`, no
//   snooze, empty greeting, `hauntEnabled` false. `close()` empties the root.
// - `onSave(body)` receives the `CallerRequestBody` built by `buildCallerRequestBody`. It
//   returns a `Result`. On success the form closes. On failure the form stays open with the
//   values kept and shows the line for `errorKeyFor(error.code)`, with `{seconds}` filled
//   from `retryAfterSec` when it is set.
// - The form validates with `validateRuleForm` first. When it returns errors, no request is
//   sent (`onSave` is not called) and each error shows next to its field (8.7).
// - `onCancel()` runs when the owner taps Cancel. The form then closes.
//
// Callers panel
// - `render(callers)` replaces everything inside `root`. `nowMs()` is the shell's clock and
//   `formatTime(ms)` turns a snooze end into text, so the tests do not depend on a locale.
// - `onUndo(id)` returns a `Result`. The record is removed only after an ok result, and a
//   failure keeps the record and shows the error line in `[data-role="status"]`.
// - `onEdit(record)` runs when the owner taps Edit.
//
// Selectors used here:
//   form                    form[data-role="rule-form"]
//   name                    input[name="name"]  (type text)
//   rule choices            input[type="radio"][name="rule"][value="answer|ignore|haunt|not_now|never"]
//   rule label / help       [data-role="rule-label"][data-rule], [data-role="rule-help"][data-rule]
//   snooze group            [data-role="snooze"]  (absent unless the rule is `not_now`)
//   snooze choices          input[type="radio"][name="snoozeFor"][value="1h|tonight|until_cleared"]
//   greeting                textarea[name="personalGreeting"], count [data-role="greeting-count"]
//   haunt allow             input[type="checkbox"][name="hauntEnabled"]
//   notes                   [data-role="note"], [data-role="secret-note"]
//   field errors            [data-role="field-error"][data-field="name|snoozeFor|personalGreeting"]
//   status line             [data-role="status"]
//   keys                    button[type="submit"], button[data-action="cancel"]
//   Callers panel           [data-role="callers-title"], [data-role="empty"], [data-role="caller"]
//                           with data-id, [data-role="caller-name"], [data-role="caller-rule"],
//                           [data-role="caller-snooze"], [data-role="caller-greeting"],
//                           button[data-action="undo"], button[data-action="edit"]
//
// jsdom runs the DOM. All data is invented.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Result } from '../../../../src/core';
import { t } from '../../../../src/shared/i18n/index';
import type { CallerRecord } from '../../../../src/shared/api';
import type { ApiError } from '../../../../src/web/deck/api/client';
import { createCallersPanel, createRuleForm } from '../../../../src/web/deck/dom/rule-form-dom';
import type { CallerRequestBody, RuleFormValues } from '../../../../src/web/deck/view/rule-form';

type SaveResult = Result<unknown, ApiError>;

const OK: SaveResult = { ok: true, value: {} };
const RULES = ['answer', 'ignore', 'haunt', 'not_now', 'never'] as const;
const NOW = 1_700_000_000_000;

function q(root: ParentNode, selector: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(selector);
}

function all(root: ParentNode, selector: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(selector));
}

function text(el: Element | null | undefined): string {
  return el?.textContent ?? '';
}

function field<T extends HTMLElement>(root: ParentNode, selector: string): T {
  const el = root.querySelector<T>(selector);
  if (el === null) throw new Error(`missing ${selector}`);
  return el;
}

function setupForm(reply: SaveResult = OK) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const onSave = vi.fn<(body: CallerRequestBody) => Promise<SaveResult>>(() => Promise.resolve(reply));
  const onCancel = vi.fn<() => void>();
  const form = createRuleForm({ root, lang: 'en', onSave, onCancel });
  return { root, form, onSave, onCancel };
}

function chooseRule(root: HTMLElement, rule: string): void {
  field<HTMLInputElement>(root, `input[type="radio"][name="rule"][value="${rule}"]`).click();
}

function typeName(root: HTMLElement, value: string): void {
  const el = field<HTMLInputElement>(root, 'input[name="name"]');
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

function typeGreeting(root: HTMLElement, value: string): void {
  const el = field<HTMLTextAreaElement>(root, 'textarea[name="personalGreeting"]');
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

async function save(root: HTMLElement): Promise<void> {
  field<HTMLButtonElement>(root, 'button[type="submit"]').click();
  await Promise.resolve();
  await Promise.resolve();
}

function record(over: Partial<CallerRecord> = {}): CallerRecord {
  return {
    id: 'cal-1',
    name: 'Aziz',
    rule: 'answer',
    snoozeUntilMs: null,
    personalGreeting: null,
    hauntEnabled: null,
    createdAt: NOW - 10_000,
    lastSeenAt: null,
    matchesDevice: true,
    matchesNumber: false,
    ...over,
  };
}

function setupPanel(undoReply: SaveResult = OK) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const onUndo = vi.fn<(id: string) => Promise<SaveResult>>(() => Promise.resolve(undoReply));
  const onEdit = vi.fn<(record: CallerRecord) => void>();
  const panel = createCallersPanel({
    root,
    lang: 'en',
    nowMs: () => NOW,
    formatTime: (ms) => `T${ms}`,
    onUndo,
    onEdit,
  });
  return { root, panel, onUndo, onEdit };
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('rule form: the five rules with help text (8.1, 8.2, 8.14)', () => {
  it('offers the five rules, each with its label and one line of help', () => {
    const h = setupForm();
    h.form.open();
    const values = all(h.root, 'input[type="radio"][name="rule"]').map((el) => (el as HTMLInputElement).value);
    expect(values).toEqual([...RULES]);
    for (const rule of RULES) {
      const label = text(q(h.root, `[data-role="rule-label"][data-rule="${rule}"]`));
      const help = text(q(h.root, `[data-role="rule-help"][data-rule="${rule}"]`));
      expect(label).toBe(t('en', `deck_rule_${rule}`));
      expect(help).toBe(t('en', `deck_rule_${rule}_help`));
      expect(help.length).toBeGreaterThan(0);
    }
  });

  it('shows the name, greeting and Haunt fields with their labels', () => {
    const h = setupForm();
    h.form.open();
    expect(q(h.root, 'form[data-role="rule-form"]')).not.toBeNull();
    expect(q(h.root, 'input[name="name"]')).not.toBeNull();
    expect(q(h.root, 'textarea[name="personalGreeting"]')).not.toBeNull();
    expect(q(h.root, 'input[type="checkbox"][name="hauntEnabled"]')).not.toBeNull();
    expect(h.root.textContent).toContain(t('en', 'deck_rule_name'));
    expect(h.root.textContent).toContain(t('en', 'deck_rule_greeting'));
    expect(h.root.textContent).toContain(t('en', 'deck_rule_haunt_allow'));
  });

  it('selects Answer by default and keeps a given initial rule', () => {
    const a = setupForm();
    a.form.open();
    expect(field<HTMLInputElement>(a.root, 'input[name="rule"][value="answer"]').checked).toBe(true);
    const b = setupForm();
    b.form.open({ rule: 'ignore' });
    expect(field<HTMLInputElement>(b.root, 'input[name="rule"][value="ignore"]').checked).toBe(true);
  });

  it('states that the caller never learns a rule applies, and the device and number note', () => {
    const h = setupForm();
    h.form.open();
    expect(text(q(h.root, '[data-role="secret-note"]'))).toBe(t('en', 'deck_rule_secret_note'));
    expect(text(q(h.root, '[data-role="note"]'))).toBe(t('en', 'deck_rule_note'));
  });

  it('fills the initial values it is given', () => {
    const h = setupForm();
    h.form.open({ name: 'Aziz', personalGreeting: 'Hello', hauntEnabled: true });
    expect(field<HTMLInputElement>(h.root, 'input[name="name"]').value).toBe('Aziz');
    expect(field<HTMLTextAreaElement>(h.root, 'textarea[name="personalGreeting"]').value).toBe('Hello');
    expect(field<HTMLInputElement>(h.root, 'input[name="hauntEnabled"]').checked).toBe(true);
  });
});

describe('rule form: snooze choices appear only for Not now (8.3)', () => {
  it('has no snooze group for the other four rules', () => {
    const h = setupForm();
    h.form.open();
    for (const rule of RULES.filter((r) => r !== 'not_now')) {
      chooseRule(h.root, rule);
      expect(q(h.root, '[data-role="snooze"]')).toBeNull();
      expect(q(h.root, 'input[name="snoozeFor"]')).toBeNull();
    }
  });

  it('shows the three choices when Not now is selected and hides them again', () => {
    const h = setupForm();
    h.form.open();
    chooseRule(h.root, 'not_now');
    const values = all(h.root, 'input[type="radio"][name="snoozeFor"]').map((el) => (el as HTMLInputElement).value);
    expect(values).toEqual(['1h', 'tonight', 'until_cleared']);
    expect(h.root.textContent).toContain(t('en', 'deck_snooze_1h'));
    expect(h.root.textContent).toContain(t('en', 'deck_snooze_tonight'));
    expect(h.root.textContent).toContain(t('en', 'deck_snooze_until_cleared'));
    chooseRule(h.root, 'never');
    expect(q(h.root, '[data-role="snooze"]')).toBeNull();
  });

  it('shows the group at once when the form opens on Not now', () => {
    const h = setupForm();
    h.form.open({ rule: 'not_now', snoozeFor: 'tonight' });
    expect(field<HTMLInputElement>(h.root, 'input[name="snoozeFor"][value="tonight"]').checked).toBe(true);
  });

  it('keeps what was typed when the rule changes', () => {
    const h = setupForm();
    h.form.open();
    typeName(h.root, 'Aziz');
    typeGreeting(h.root, 'Mom, I am in class.');
    chooseRule(h.root, 'not_now');
    chooseRule(h.root, 'never');
    expect(field<HTMLInputElement>(h.root, 'input[name="name"]').value).toBe('Aziz');
    expect(field<HTMLTextAreaElement>(h.root, 'textarea[name="personalGreeting"]').value).toBe('Mom, I am in class.');
  });

  it('requires a snooze choice for Not now and sends no request without one', async () => {
    const h = setupForm();
    h.form.open();
    typeName(h.root, 'Aziz');
    chooseRule(h.root, 'not_now');
    await save(h.root);
    expect(h.onSave).not.toHaveBeenCalled();
    expect(text(q(h.root, '[data-role="field-error"][data-field="snoozeFor"]'))).toBe(t('en', 'deck_rule_err_snooze'));
  });
});

describe('rule form: live greeting count (8.4)', () => {
  it('shows the count against the 200 limit and updates as the owner types', () => {
    const h = setupForm();
    h.form.open();
    const count = () => text(q(h.root, '[data-role="greeting-count"]'));
    expect(count()).toBe(t('en', 'deck_rule_greeting_count').replace('{count}', '0').replace('{max}', '200'));
    typeGreeting(h.root, 'Hello');
    expect(count()).toBe(t('en', 'deck_rule_greeting_count').replace('{count}', '5').replace('{max}', '200'));
  });

  it('counts a code point once', () => {
    const h = setupForm();
    h.form.open();
    typeGreeting(h.root, '\u{1F600}\u{1F600}');
    expect(text(q(h.root, '[data-role="greeting-count"]'))).toBe(
      t('en', 'deck_rule_greeting_count').replace('{count}', '2').replace('{max}', '200'),
    );
  });

  it('shows the count of the initial greeting', () => {
    const h = setupForm();
    h.form.open({ personalGreeting: 'Hi' });
    expect(text(q(h.root, '[data-role="greeting-count"]'))).toBe(
      t('en', 'deck_rule_greeting_count').replace('{count}', '2').replace('{max}', '200'),
    );
  });
});

describe('rule form: field errors block the request (8.7)', () => {
  it('shows the name error next to the name field for an empty name', async () => {
    const h = setupForm();
    h.form.open();
    typeName(h.root, '   ');
    await save(h.root);
    expect(h.onSave).not.toHaveBeenCalled();
    expect(text(q(h.root, '[data-role="field-error"][data-field="name"]'))).toBe(t('en', 'deck_rule_err_name'));
  });

  it('shows the name error for a name over 60 characters', async () => {
    const h = setupForm();
    h.form.open();
    typeName(h.root, 'a'.repeat(61));
    await save(h.root);
    expect(h.onSave).not.toHaveBeenCalled();
    expect(q(h.root, '[data-role="field-error"][data-field="name"]')).not.toBeNull();
  });

  it('shows the greeting error for a greeting over 200 characters', async () => {
    const h = setupForm();
    h.form.open();
    typeName(h.root, 'Aziz');
    typeGreeting(h.root, 'a'.repeat(201));
    await save(h.root);
    expect(h.onSave).not.toHaveBeenCalled();
    expect(text(q(h.root, '[data-role="field-error"][data-field="personalGreeting"]'))).toBe(
      t('en', 'deck_rule_err_greeting'),
    );
  });

  it('clears an old error once the values are valid', async () => {
    const h = setupForm();
    h.form.open();
    await save(h.root);
    expect(q(h.root, '[data-role="field-error"][data-field="name"]')).not.toBeNull();
    typeName(h.root, 'Aziz');
    await save(h.root);
    expect(h.onSave).toHaveBeenCalledTimes(1);
    expect(q(h.root, '[data-role="field-error"]')).toBeNull();
  });
});

describe('rule form: saving', () => {
  it('sends the body built from the form values and closes on success', async () => {
    const h = setupForm();
    h.form.open();
    typeName(h.root, '  Aziz ');
    chooseRule(h.root, 'not_now');
    field<HTMLInputElement>(h.root, 'input[name="snoozeFor"][value="1h"]').click();
    typeGreeting(h.root, '  Mom, I am in class.  ');
    field<HTMLInputElement>(h.root, 'input[name="hauntEnabled"]').click();
    await save(h.root);
    const expected: CallerRequestBody = {
      name: 'Aziz',
      rule: 'not_now',
      snoozeFor: '1h',
      personalGreeting: 'Mom, I am in class.',
      hauntEnabled: true,
    };
    expect(h.onSave).toHaveBeenCalledWith(expected);
    expect(h.root.childNodes.length).toBe(0);
  });

  it('omits the snooze and an empty greeting from the body', async () => {
    const h = setupForm();
    h.form.open({ rule: 'not_now', snoozeFor: '1h' });
    typeName(h.root, 'Aziz');
    chooseRule(h.root, 'ignore');
    typeGreeting(h.root, '   ');
    await save(h.root);
    const body = h.onSave.mock.calls[0]?.[0];
    expect(body).toBeDefined();
    expect(body).not.toHaveProperty('snoozeFor');
    expect(body).not.toHaveProperty('personalGreeting');
  });

  it('keeps the form and its values and shows the error line on failure', async () => {
    const failure: SaveResult = { ok: false, error: { code: 'rate_limited', retryAfterSec: 12 } };
    const h = setupForm(failure);
    h.form.open();
    typeName(h.root, 'Aziz');
    await save(h.root);
    expect(field<HTMLInputElement>(h.root, 'input[name="name"]').value).toBe('Aziz');
    expect(text(q(h.root, '[data-role="status"]'))).toBe(
      t('en', 'deck_error_rate_limited').replace('{seconds}', '12'),
    );
  });

  it('shows the fixed line for a network failure', async () => {
    const h = setupForm({ ok: false, error: { code: 'network', retryAfterSec: null } });
    h.form.open();
    typeName(h.root, 'Aziz');
    await save(h.root);
    expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_error_network'));
  });

  it('runs onCancel and closes on Cancel without a request', () => {
    const h = setupForm();
    h.form.open();
    typeName(h.root, 'Aziz');
    field<HTMLButtonElement>(h.root, 'button[data-action="cancel"]').click();
    expect(h.onCancel).toHaveBeenCalledTimes(1);
    expect(h.onSave).not.toHaveBeenCalled();
    expect(h.root.childNodes.length).toBe(0);
  });

  it('empties the root on close()', () => {
    const h = setupForm();
    h.form.open();
    h.form.close();
    expect(h.root.childNodes.length).toBe(0);
  });

  it('writes no markup from the initial name as an element', () => {
    const h = setupForm();
    const name = '<img src=x onerror=alert(1)>';
    h.form.open({ name });
    expect(field<HTMLInputElement>(h.root, 'input[name="name"]').value).toBe(name);
    expect(h.root.querySelector('img')).toBeNull();
  });
});

describe('rule form: the values passed to the pure builder', () => {
  it('sends a body that matches buildCallerRequestBody for the same values', async () => {
    const h = setupForm();
    const values: RuleFormValues = {
      name: 'Aziz',
      rule: 'haunt',
      snoozeFor: null,
      personalGreeting: '',
      hauntEnabled: false,
    };
    h.form.open(values);
    await save(h.root);
    expect(h.onSave).toHaveBeenCalledWith({ name: 'Aziz', rule: 'haunt', hauntEnabled: false });
  });
});

describe('Callers panel (8.9)', () => {
  it('shows the title and the empty line when there are no records', () => {
    const h = setupPanel();
    h.panel.render([]);
    expect(text(q(h.root, '[data-role="callers-title"]'))).toBe(t('en', 'deck_callers_title'));
    expect(text(q(h.root, '[data-role="empty"]'))).toBe(t('en', 'deck_callers_empty'));
    expect(all(h.root, '[data-role="caller"]')).toHaveLength(0);
  });

  it('lists name, rule, snooze end and whether a personal greeting is set', () => {
    const h = setupPanel();
    h.panel.render([
      record({ id: 'cal-1', name: 'Aziz', rule: 'not_now', snoozeUntilMs: NOW + 3_600_000, personalGreeting: 'Hi' }),
      record({ id: 'cal-2', name: 'Dilnoza', rule: 'never' }),
    ]);
    const rows = all(h.root, '[data-role="caller"]');
    expect(rows.map((r) => r.dataset['id'])).toEqual(['cal-1', 'cal-2']);
    const [first, second] = rows;
    expect(text(q(first as HTMLElement, '[data-role="caller-name"]'))).toBe('Aziz');
    expect(text(q(first as HTMLElement, '[data-role="caller-rule"]'))).toBe(t('en', 'deck_rule_not_now'));
    expect(text(q(first as HTMLElement, '[data-role="caller-snooze"]'))).toBe(
      t('en', 'deck_callers_snooze_until').replace('{time}', `T${NOW + 3_600_000}`),
    );
    expect(text(q(first as HTMLElement, '[data-role="caller-greeting"]'))).toBe(t('en', 'deck_callers_greeting_set'));
    expect(text(q(second as HTMLElement, '[data-role="caller-name"]'))).toBe('Dilnoza');
    expect(text(q(second as HTMLElement, '[data-role="caller-rule"]'))).toBe(t('en', 'deck_rule_never'));
    expect(q(second as HTMLElement, '[data-role="caller-snooze"]')).toBeNull();
    expect(q(second as HTMLElement, '[data-role="caller-greeting"]')).toBeNull();
    expect(q(h.root, '[data-role="empty"]')).toBeNull();
  });

  it('writes a caller name as text', () => {
    const h = setupPanel();
    const name = '<b>Aziz</b> & "co"';
    h.panel.render([record({ name })]);
    expect(text(q(h.root, '[data-role="caller-name"]'))).toBe(name);
    expect(h.root.querySelector('b')).toBeNull();
  });

  it('gives each record Undo and Edit keys', () => {
    const h = setupPanel();
    h.panel.render([record()]);
    expect(text(q(h.root, 'button[data-action="undo"]'))).toBe(t('en', 'deck_callers_undo'));
    expect(text(q(h.root, 'button[data-action="edit"]'))).toBe(t('en', 'deck_callers_edit'));
  });

  it('runs onEdit with the record', () => {
    const h = setupPanel();
    const rec = record({ id: 'cal-7', name: 'Aziz' });
    h.panel.render([rec]);
    field<HTMLButtonElement>(h.root, 'button[data-action="edit"]').click();
    expect(h.onEdit).toHaveBeenCalledWith(rec);
  });

  it('removes a record after Undo succeeds', async () => {
    const h = setupPanel();
    h.panel.render([record({ id: 'cal-1' }), record({ id: 'cal-2', name: 'Dilnoza' })]);
    field<HTMLButtonElement>(h.root, '[data-id="cal-1"] button[data-action="undo"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.onUndo).toHaveBeenCalledWith('cal-1');
    expect(all(h.root, '[data-role="caller"]').map((r) => r.dataset['id'])).toEqual(['cal-2']);
  });

  it('shows the empty line after the last record is undone', async () => {
    const h = setupPanel();
    h.panel.render([record({ id: 'cal-1' })]);
    field<HTMLButtonElement>(h.root, 'button[data-action="undo"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(text(q(h.root, '[data-role="empty"]'))).toBe(t('en', 'deck_callers_empty'));
  });

  it('keeps the record and shows the error line when Undo fails', async () => {
    const h = setupPanel({ ok: false, error: { code: 'network', retryAfterSec: null } });
    h.panel.render([record({ id: 'cal-1' })]);
    field<HTMLButtonElement>(h.root, 'button[data-action="undo"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(all(h.root, '[data-role="caller"]')).toHaveLength(1);
    expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_error_network'));
  });

  it('never describes a rule as visible to the caller', () => {
    const h = setupPanel();
    h.panel.render([record({ rule: 'ignore' })]);
    expect(h.root.textContent ?? '').not.toMatch(/visible to the caller|the caller sees/i);
  });
});

describe('Callers panel: the "Snooze ended" display (8.12)', () => {
  it('shows "Snooze ended" for a not_now record whose snooze end is in the past', () => {
    const h = setupPanel();
    h.panel.render([record({ rule: 'not_now', snoozeUntilMs: NOW - 1 })]);
    const line = text(q(h.root, '[data-role="caller-snooze"]'));
    expect(line).toBe(t('en', 'deck_callers_snooze_ended'));
    expect(line).not.toContain(t('en', 'deck_callers_snooze_until').replace('{time}', ''));
  });

  it('treats a snooze end equal to now as ended', () => {
    const h = setupPanel();
    h.panel.render([record({ rule: 'not_now', snoozeUntilMs: NOW })]);
    expect(text(q(h.root, '[data-role="caller-snooze"]'))).toBe(t('en', 'deck_callers_snooze_ended'));
  });

  it('shows "Snoozed until" for a snooze end in the future', () => {
    const h = setupPanel();
    h.panel.render([record({ rule: 'not_now', snoozeUntilMs: NOW + 1 })]);
    expect(text(q(h.root, '[data-role="caller-snooze"]'))).toBe(
      t('en', 'deck_callers_snooze_until').replace('{time}', `T${NOW + 1}`),
    );
  });

  it('shows no snooze line for a not_now record that has no snooze end (until cleared)', () => {
    const h = setupPanel();
    h.panel.render([record({ rule: 'not_now', snoozeUntilMs: null })]);
    expect(text(q(h.root, '[data-role="caller-snooze"]'))).not.toBe(t('en', 'deck_callers_snooze_ended'));
  });

  it('ignores a past snooze end on a record whose rule is not not_now', () => {
    const h = setupPanel();
    h.panel.render([record({ rule: 'never', snoozeUntilMs: NOW - 5000 })]);
    expect(q(h.root, '[data-role="caller-snooze"]')).toBeNull();
  });
});
