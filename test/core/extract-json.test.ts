import { describe, expect, it } from 'vitest';
import { extractFirstObject } from '../../src/core/classifier/extract-json';
import {
  BRACES_IN_STRINGS,
  CLEAN,
  FENCED,
  PROSE_AROUND,
  TRUNCATED,
  TWO_OBJECTS,
} from './fixtures/classifier/raw';

describe('extractFirstObject: first balanced object', () => {
  it('returns a bare object unchanged', () => {
    expect(extractFirstObject('{"a":1}')).toBe('{"a":1}');
  });

  it('returns the whole clean fixture', () => {
    expect(extractFirstObject(CLEAN)).toBe(CLEAN);
  });

  it('returns nested objects as one balanced object', () => {
    const obj = '{"a":{"b":{"c":1}},"d":[{"e":2}]}';
    expect(extractFirstObject(obj)).toBe(obj);
  });

  it('skips text before the first brace', () => {
    expect(extractFirstObject('Here you go: {"a":1}')).toBe('{"a":1}');
  });

  it('skips text after the closing brace', () => {
    expect(extractFirstObject('{"a":1} thanks!')).toBe('{"a":1}');
  });

  it('extracts the object from prose on both sides', () => {
    expect(extractFirstObject(PROSE_AROUND)).toBe(CLEAN);
  });

  it('ignores leading and trailing whitespace', () => {
    expect(extractFirstObject('  \n {"a":1} \n ')).toBe('{"a":1}');
  });
});

describe('extractFirstObject: braces and quotes inside strings', () => {
  it('ignores a closing brace inside a string', () => {
    const obj = '{"a":"x}y","b":2}';
    expect(extractFirstObject(obj)).toBe(obj);
  });

  it('ignores an opening brace inside a string', () => {
    const obj = '{"a":"x{y","b":2}';
    expect(extractFirstObject(obj)).toBe(obj);
  });

  it('honours an escaped quote inside a string', () => {
    const obj = '{"a":"say \\"}\\" now","b":2}';
    expect(extractFirstObject(obj)).toBe(obj);
  });

  it('treats an escaped backslash before a closing quote as the end of the string', () => {
    // The string value is a single backslash, so the quote after it closes the string
    // and the brace after that is real.
    const obj = '{"a":"\\\\"}';
    expect(extractFirstObject(obj)).toBe(obj);
  });

  it('handles the braces-in-strings fixture', () => {
    const out = extractFirstObject(BRACES_IN_STRINGS);
    expect(out).not.toBeNull();
    expect(out?.startsWith('{')).toBe(true);
    expect(out?.endsWith('}')).toBe(true);
    expect(out).not.toContain('(end)');
    expect(out).not.toContain('Result:');
    expect(JSON.parse(out ?? '')).toMatchObject({ kind: 'SALES' });
  });
});

describe('extractFirstObject: code fences', () => {
  it('extracts the object from a json fence', () => {
    expect(extractFirstObject(FENCED)).toBe(CLEAN);
  });

  it('extracts the object from a bare fence', () => {
    expect(extractFirstObject('```\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it('extracts the object from a fence with text around it', () => {
    expect(extractFirstObject('Answer:\n```json\n{"a":1}\n```\nDone.')).toBe('{"a":1}');
  });
});

describe('extractFirstObject: unbalanced input', () => {
  it('returns null for an empty string', () => {
    expect(extractFirstObject('')).toBeNull();
  });

  it('returns null for whitespace only', () => {
    expect(extractFirstObject('   \n\t ')).toBeNull();
  });

  it('returns null when there is no brace', () => {
    expect(extractFirstObject('no object here')).toBeNull();
  });

  it('returns null for a lone opening brace', () => {
    expect(extractFirstObject('{')).toBeNull();
  });

  it('returns null for a lone closing brace', () => {
    expect(extractFirstObject('}')).toBeNull();
  });

  it('returns null when the object is never closed', () => {
    expect(extractFirstObject('{"a":{"b":1}')).toBeNull();
  });

  it('returns null for truncated model output', () => {
    expect(extractFirstObject(TRUNCATED)).toBeNull();
  });

  it('returns null when the only closing brace is inside a string', () => {
    expect(extractFirstObject('{"a":"}')).toBeNull();
  });

  it('returns null when the first brace never balances, even if a later object does', () => {
    expect(extractFirstObject('{ "a": 1 text {"b":2}')).toBeNull();
  });

  it('ignores a stray closing brace before the object', () => {
    expect(extractFirstObject('} {"a":1}')).toBe('{"a":1}');
  });
});

describe('extractFirstObject: more than one object', () => {
  it('returns only the first of two objects', () => {
    const out = extractFirstObject(TWO_OBJECTS);
    expect(out).not.toBeNull();
    expect(out).toContain('Offered a discount');
    expect(out).not.toContain('Second object');
  });

  it('returns the first of two adjacent objects', () => {
    expect(extractFirstObject('{"a":1}{"b":2}')).toBe('{"a":1}');
  });

  it('does not return a second object that sits inside a string of the first', () => {
    const obj = '{"a":"{\\"b\\":2}"}';
    expect(extractFirstObject(obj)).toBe(obj);
  });
});
