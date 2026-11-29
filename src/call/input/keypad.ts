// Pure keypad value reducer. The value always matches ^\+?[0-9]{0,15}$.
// It does not validate the number: the core's normaliser decides (US-15.5).
import { KEYPAD_MAX_DIGITS } from '../constants';

export type PadKey = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '+' | 'back';

const DIGITS: ReadonlySet<string> = new Set(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']);

function digitCount(value: string): number {
  return value.startsWith('+') ? value.length - 1 : value.length;
}

export function pressKey(value: string, key: PadKey): string {
  if (key === 'back') {
    return value.slice(0, -1);
  }
  if (key === '+') {
    // A plus is only valid as the first character.
    return value === '' ? '+' : value;
  }
  return digitCount(value) >= KEYPAD_MAX_DIGITS ? value : value + key;
}

export function keyFromKeyboard(e: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}): PadKey | null {
  // Modifier combinations stay with the browser (Ctrl+R must still reload).
  if (e.ctrlKey || e.metaKey || e.altKey) {
    return null;
  }
  if (e.key === 'Backspace') {
    return 'back';
  }
  if (e.key === '+') {
    return '+';
  }
  if (DIGITS.has(e.key)) {
    return e.key as PadKey;
  }
  return null;
}

export function canSubmit(value: string): boolean {
  return /[0-9]/.test(value);
}

export function displayValue(value: string): { text: string; placeholder: boolean } {
  return value === '' ? { text: '+', placeholder: true } : { text: value, placeholder: false };
}
