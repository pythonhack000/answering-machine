import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { KEYPAD_MAX_DIGITS } from '../../src/call/constants';
import { canSubmit, pressKey } from '../../src/call/input/keypad';
import type { PadKey } from '../../src/call/input/keypad';
import { RUNS } from '../core/helpers/fc-runs';

// PW-9. Weighted so that long runs of digits (to hit the 15 digit cap),
// stray plus signs and backspaces all occur often.
const arbDigit = fc.constantFrom<PadKey>('0', '1', '2', '3', '4', '5', '6', '7', '8', '9');
const arbKey: fc.Arbitrary<PadKey> = fc.oneof(
  { weight: 6, arbitrary: arbDigit },
  { weight: 2, arbitrary: fc.constant<PadKey>('+') },
  { weight: 2, arbitrary: fc.constant<PadKey>('back') },
);
const arbKeys = fc.array(arbKey, { maxLength: 60 });

const SHAPE = /^\+?[0-9]{0,15}$/;

// Every value the keypad passes through, starting from the empty value.
function trace(keys: readonly PadKey[]): string[] {
  const values = [''];
  let value = '';
  for (const key of keys) {
    value = pressKey(value, key);
    values.push(value);
  }
  return values;
}

describe('keypad value (PW-9)', () => {
  it('always matches ^\\+?[0-9]{0,15}$ after every key', () => {
    fc.assert(
      fc.property(arbKeys, (keys) => {
        for (const value of trace(keys)) {
          expect(value).toMatch(SHAPE);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('has + only as the first character', () => {
    fc.assert(
      fc.property(arbKeys, (keys) => {
        for (const value of trace(keys)) {
          expect(value.indexOf('+', 1)).toBe(-1);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('never holds more than KEYPAD_MAX_DIGITS digits', () => {
    fc.assert(
      fc.property(arbKeys, (keys) => {
        for (const value of trace(keys)) {
          expect(value.replace('+', '').length).toBeLessThanOrEqual(KEYPAD_MAX_DIGITS);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('holds the shape from any start that already has the shape', () => {
    const arbStart = fc
      .tuple(fc.boolean(), fc.stringMatching(/^[0-9]{0,15}$/))
      .map(([plus, digits]) => (plus ? `+${digits}` : digits));
    fc.assert(
      fc.property(arbStart, arbKeys, (start, keys) => {
        let value = start;
        for (const key of keys) {
          value = pressKey(value, key);
          expect(value).toMatch(SHAPE);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('canSubmit is true if and only if the value has a digit', () => {
    fc.assert(
      fc.property(arbKeys, (keys) => {
        for (const value of trace(keys)) {
          expect(canSubmit(value)).toBe(/[0-9]/.test(value));
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('keeps a typed digit run unchanged up to the cap', () => {
    fc.assert(
      fc.property(fc.array(arbDigit, { maxLength: 30 }), (keys) => {
        const value = keys.reduce((v, key) => pressKey(v, key), '');
        expect(value).toBe(keys.slice(0, KEYPAD_MAX_DIGITS).join(''));
      }),
      { numRuns: RUNS },
    );
  });
});
