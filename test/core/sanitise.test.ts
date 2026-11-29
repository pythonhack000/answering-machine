import { describe, expect, it } from 'vitest';
import { bound, scrubDigitRuns, stripControl } from '../../src/core/text/sanitise';

describe('stripControl', () => {
  it('removes C0 controls', () => {
    expect(stripControl('a\u0000b\u0007c\u001Fd')).toBe('abcd');
  });

  it('removes tab, line feed and carriage return', () => {
    expect(stripControl('a\tb\nc\rd')).toBe('abcd');
  });

  it('removes DEL and C1 controls', () => {
    expect(stripControl('a\u007Fb\u0080c\u009Fd')).toBe('abcd');
  });

  it('keeps plain English text unchanged', () => {
    const text = 'Hello. Who is calling, please?';
    expect(stripControl(text)).toBe(text);
  });

  it('keeps Russian and Tajik letters', () => {
    const text = 'Здравствуйте, ман ӯро дидам, ҷавоб диҳед';
    expect(stripControl(text)).toBe(text);
  });

  it('keeps ordinary spaces, digits and punctuation', () => {
    const text = 'Call 12 times - "ok" (maybe) 100%';
    expect(stripControl(text)).toBe(text);
  });

  it('returns an empty string for an empty string', () => {
    expect(stripControl('')).toBe('');
  });

  it('returns an empty string when the input is only controls', () => {
    expect(stripControl('\u0000\u0001\u0085')).toBe('');
  });
});

describe('bound', () => {
  it('returns text shorter than the max unchanged', () => {
    expect(bound('hello world', 50)).toBe('hello world');
  });

  it('returns text exactly at the max unchanged', () => {
    expect(bound('hello world', 11)).toBe('hello world');
  });

  it('cuts at a word boundary instead of inside a word', () => {
    expect(bound('hello world foo', 13)).toBe('hello world');
  });

  it('cuts back to the previous word when the max falls inside a word', () => {
    expect(bound('hello wonderful world', 10)).toBe('hello');
  });

  it('never exceeds the max', () => {
    const text = 'one two three four five six seven eight nine ten';
    for (let max = 0; max <= text.length + 2; max += 1) {
      expect(bound(text, max).length).toBeLessThanOrEqual(max);
    }
  });

  it('never exceeds the max for a single word longer than the max', () => {
    expect(bound('supercalifragilistic', 5).length).toBeLessThanOrEqual(5);
  });

  it('returns an empty string for max 0', () => {
    expect(bound('hello', 0)).toBe('');
  });

  it('returns an empty string for an empty string', () => {
    expect(bound('', 10)).toBe('');
  });

  it('returns a prefix of the input', () => {
    const text = 'the tape is turning slowly today';
    expect(text.startsWith(bound(text, 15))).toBe(true);
  });

  it('cuts Cyrillic text at a word boundary', () => {
    expect(bound('Добрый день всем', 12)).toBe('Добрый день');
  });
});

describe('scrubDigitRuns', () => {
  it('replaces a run of exactly the minimum length', () => {
    expect(scrubDigitRuns('code 123456 now', 6)).toBe('code [number] now');
  });

  it('replaces a run longer than the minimum', () => {
    expect(scrubDigitRuns('card 4111111111111111 here', 6)).toBe('card [number] here');
  });

  it('leaves a run shorter than the minimum alone', () => {
    expect(scrubDigitRuns('code 12345 now', 6)).toBe('code 12345 now');
  });

  it('replaces each long run and keeps each short run', () => {
    expect(scrubDigitRuns('12 and 1234567 and 99 and 7654321', 6)).toBe(
      '12 and [number] and 99 and [number]',
    );
  });

  it('respects a different minimum', () => {
    expect(scrubDigitRuns('abc 1234 def', 4)).toBe('abc [number] def');
    expect(scrubDigitRuns('abc 123 def', 4)).toBe('abc 123 def');
  });

  it('leaves text without digits unchanged', () => {
    const text = 'Nothing to scrub here.';
    expect(scrubDigitRuns(text, 6)).toBe(text);
  });

  it('returns an empty string for an empty string', () => {
    expect(scrubDigitRuns('', 6)).toBe('');
  });

  it('keeps the text around the run intact', () => {
    expect(scrubDigitRuns('Мой код 987654, спасибо', 6)).toBe('Мой код [number], спасибо');
  });
});
