import { describe, expect, it } from 'vitest';
import { KEYPAD_MAX_DIGITS } from '../../src/call/constants';
import { canSubmit, displayValue, keyFromKeyboard, pressKey } from '../../src/call/input/keypad';
import type { PadKey } from '../../src/call/input/keypad';

function pressAll(keys: readonly PadKey[], start = ''): string {
  return keys.reduce((value, key) => pressKey(value, key), start);
}

function plain(key: string) {
  return { key, ctrlKey: false, metaKey: false, altKey: false };
}

describe('pressKey', () => {
  it('appends digits', () => {
    expect(pressAll(['9', '9', '2'])).toBe('992');
  });

  it('accepts + as the first character', () => {
    expect(pressKey('', '+')).toBe('+');
    expect(pressAll(['+', '9', '9', '2'])).toBe('+992');
  });

  it('ignores + when the value is not empty', () => {
    expect(pressKey('9', '+')).toBe('9');
    expect(pressKey('+', '+')).toBe('+');
    expect(pressKey('+992', '+')).toBe('+992');
  });

  it('accepts exactly KEYPAD_MAX_DIGITS digits', () => {
    const fifteen = '1'.repeat(KEYPAD_MAX_DIGITS);
    expect(KEYPAD_MAX_DIGITS).toBe(15);
    expect(pressAll(Array.from<PadKey>({ length: KEYPAD_MAX_DIGITS }).fill('1'))).toBe(fifteen);
  });

  it('ignores a 16th digit', () => {
    const fifteen = '1'.repeat(15);
    expect(pressKey(fifteen, '2')).toBe(fifteen);
    expect(pressKey(`+${fifteen}`, '2')).toBe(`+${fifteen}`);
  });

  it('does not count the plus sign as a digit', () => {
    const value = `+${'1'.repeat(14)}`;
    expect(pressKey(value, '2')).toBe(`${value}2`);
  });

  it('back removes the last character', () => {
    expect(pressKey('992', 'back')).toBe('99');
    expect(pressKey('+9', 'back')).toBe('+');
    expect(pressKey('+', 'back')).toBe('');
  });

  it('back does nothing on an empty value', () => {
    expect(pressKey('', 'back')).toBe('');
  });

  it('lets + be typed again after back empties the value', () => {
    expect(pressAll(['+', 'back', '+', '5'])).toBe('+5');
  });
});

describe('keyFromKeyboard', () => {
  it.each(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'])('maps %s to itself', (digit) => {
    expect(keyFromKeyboard(plain(digit))).toBe(digit);
  });

  it('maps + to +', () => {
    expect(keyFromKeyboard(plain('+'))).toBe('+');
  });

  it('maps Backspace to back', () => {
    expect(keyFromKeyboard(plain('Backspace'))).toBe('back');
  });

  it.each(['a', 'Z', 'Enter', 'Escape', 'Tab', ' ', '-', '(', 'Delete', 'ArrowLeft', '', '10', 'Unidentified'])(
    'gives null for %j',
    (key) => {
      expect(keyFromKeyboard(plain(key))).toBeNull();
    },
  );

  it.each([
    ['Ctrl', { ctrlKey: true, metaKey: false, altKey: false }],
    ['Meta', { ctrlKey: false, metaKey: true, altKey: false }],
    ['Alt', { ctrlKey: false, metaKey: false, altKey: true }],
  ])('gives null for a digit with %s held', (_name, mods) => {
    expect(keyFromKeyboard({ key: '5', ...mods })).toBeNull();
  });

  it.each([
    ['Ctrl', { ctrlKey: true, metaKey: false, altKey: false }],
    ['Meta', { ctrlKey: false, metaKey: true, altKey: false }],
    ['Alt', { ctrlKey: false, metaKey: false, altKey: true }],
  ])('gives null for Backspace and + with %s held', (_name, mods) => {
    expect(keyFromKeyboard({ key: 'Backspace', ...mods })).toBeNull();
    expect(keyFromKeyboard({ key: '+', ...mods })).toBeNull();
  });

  it('gives null when several modifiers are held', () => {
    expect(keyFromKeyboard({ key: '1', ctrlKey: true, metaKey: true, altKey: true })).toBeNull();
  });
});

describe('canSubmit', () => {
  it('is false for the empty value', () => {
    expect(canSubmit('')).toBe(false);
  });

  it('is false for a lone plus', () => {
    expect(canSubmit('+')).toBe(false);
  });

  it('is true once a digit exists', () => {
    expect(canSubmit('+9')).toBe(true);
    expect(canSubmit('9')).toBe(true);
    expect(canSubmit('+992900000000')).toBe(true);
  });
});

describe('displayValue', () => {
  it('shows + as a placeholder for the empty value', () => {
    expect(displayValue('')).toEqual({ text: '+', placeholder: true });
  });

  it('shows the typed value as it is, not as a placeholder', () => {
    expect(displayValue('+')).toEqual({ text: '+', placeholder: false });
    expect(displayValue('+992')).toEqual({ text: '+992', placeholder: false });
    expect(displayValue('5')).toEqual({ text: '5', placeholder: false });
  });
});
