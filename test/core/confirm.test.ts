import { describe, expect, it } from 'vitest';
import { parseYesNo } from '../../src/core/text/confirm';

// Read-back confirmation (design D12, US-09.5, US-09.6). Anything that is not a
// clear yes or a clear no is "unclear", so an unconfirmed number is never saved.
// TODO(native review): the Russian and Tajik words below follow phrases.ts.

describe('parseYesNo: yes', () => {
  it('reads "yes" in English', () => {
    expect(parseYesNo('yes', 'en')).toBe('yes');
  });

  it('reads "да" in Russian', () => {
    expect(parseYesNo('да', 'ru')).toBe('yes');
  });

  it('reads the Tajik yes word', () => {
    expect(parseYesNo('ҳа', 'tg')).toBe('yes');
  });

  it('ignores case and punctuation', () => {
    expect(parseYesNo('Yes.', 'en')).toBe('yes');
    expect(parseYesNo('Да!', 'ru')).toBe('yes');
  });

  it('finds the word inside a longer answer', () => {
    expect(parseYesNo('yes that is right', 'en')).toBe('yes');
  });
});

describe('parseYesNo: no', () => {
  it('reads "no" in English', () => {
    expect(parseYesNo('no', 'en')).toBe('no');
  });

  it('reads "нет" in Russian', () => {
    expect(parseYesNo('нет', 'ru')).toBe('no');
  });

  it('reads the Tajik no word', () => {
    expect(parseYesNo('нест', 'tg')).toBe('no');
  });

  it('ignores case and punctuation', () => {
    expect(parseYesNo('No, sorry.', 'en')).toBe('no');
    expect(parseYesNo('Нет!', 'ru')).toBe('no');
  });
});

describe('parseYesNo: unclear', () => {
  it('returns unclear for an empty string', () => {
    expect(parseYesNo('', 'en')).toBe('unclear');
    expect(parseYesNo('   ', 'ru')).toBe('unclear');
  });

  it('returns unclear for an unrelated answer', () => {
    expect(parseYesNo('maybe', 'en')).toBe('unclear');
    expect(parseYesNo('что', 'ru')).toBe('unclear');
    expect(parseYesNo('шояд', 'tg')).toBe('unclear');
  });

  it('returns unclear when the answer holds both yes and no', () => {
    expect(parseYesNo('yes no', 'en')).toBe('unclear');
    expect(parseYesNo('no, yes', 'en')).toBe('unclear');
    expect(parseYesNo('да нет', 'ru')).toBe('unclear');
    expect(parseYesNo('ҳа нест', 'tg')).toBe('unclear');
  });

  it('does not match a yes or no word inside another word', () => {
    expect(parseYesNo('nothing', 'en')).toBe('unclear');
    expect(parseYesNo('yesterday', 'en')).toBe('unclear');
  });
});
