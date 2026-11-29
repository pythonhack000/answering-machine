import { describe, expect, it } from 'vitest';
import { filterHauntOutput } from '../../src/core/text/haunt-filter';

describe('filterHauntOutput: digit runs', () => {
  it('rejects three digits in a row', () => {
    expect(filterHauntOutput('The code is 123.')).toBeNull();
  });

  it('rejects a longer digit run', () => {
    expect(filterHauntOutput('Try 4821 on the other tape.')).toBeNull();
  });

  it('rejects digits separated by spaces', () => {
    expect(filterHauntOutput('It was 1 2 3 I think.')).toBeNull();
  });

  it('rejects digits separated by dashes', () => {
    expect(filterHauntOutput('It was 1-2-3 I think.')).toBeNull();
  });

  it('accepts one or two digits', () => {
    expect(filterHauntOutput('Wait, it was on tape 2.')).toBe('Wait, it was on tape 2.');
  });
});

describe('filterHauntOutput: URLs', () => {
  it('rejects a URL with https scheme', () => {
    expect(filterHauntOutput('Please open https://example.org/pay now.')).toBeNull();
  });

  it('rejects a URL with http scheme', () => {
    expect(filterHauntOutput('Go to http://example.org please.')).toBeNull();
  });

  it('rejects www.', () => {
    expect(filterHauntOutput('Visit www.example for details.')).toBeNull();
  });

  it('rejects a dotted host without a scheme', () => {
    expect(filterHauntOutput('Try example.com on the tape.')).toBeNull();
  });
});

describe('filterHauntOutput: emails', () => {
  it('rejects an email-like string', () => {
    expect(filterHauntOutput('Write to someone@example.org please.')).toBeNull();
  });

  it('rejects an email-like string with a plus tag', () => {
    expect(filterHauntOutput('Write to a.b+c@mail.example soon.')).toBeNull();
  });
});

describe('filterHauntOutput: card-like numbers', () => {
  it('rejects 16 digits with spaces', () => {
    expect(filterHauntOutput('Is it 4000 0000 0000 0000 or not?')).toBeNull();
  });

  it('rejects 16 digits with dashes', () => {
    expect(filterHauntOutput('Is it 4000-0000-0000-0000 or not?')).toBeNull();
  });

  it('rejects 16 digits written solid', () => {
    expect(filterHauntOutput('Is it 4000000000000000 or not?')).toBeNull();
  });
});

describe('filterHauntOutput: spelled digits', () => {
  it('rejects three English digit words in a row', () => {
    expect(filterHauntOutput('It was nine zero zero I think.')).toBeNull();
  });

  it('rejects three English digit words in mixed case', () => {
    expect(filterHauntOutput('It was Nine Zero ONE, maybe.')).toBeNull();
  });

  it('rejects three English digit words with commas between them', () => {
    expect(filterHauntOutput('It was nine, zero, one, maybe.')).toBeNull();
  });

  it('rejects three Russian digit words in a row', () => {
    expect(filterHauntOutput('Кажется, девять ноль пять.')).toBeNull();
  });

  it('rejects three Tajik digit words in a row', () => {
    expect(filterHauntOutput('Шояд як ду се.')).toBeNull();
  });

  it('rejects three digit words mixed across Russian and Tajik', () => {
    expect(filterHauntOutput('Кажется, як два чор.')).toBeNull();
  });

  it('accepts two English digit words in a row', () => {
    expect(filterHauntOutput('Was it one two or the other tape?')).toBe(
      'Was it one two or the other tape?',
    );
  });

  it('accepts digit words that are not adjacent', () => {
    expect(filterHauntOutput('One tape, then two reels, then three clicks.')).toBe(
      'One tape, then two reels, then three clicks.',
    );
  });
});

describe('filterHauntOutput: accepts', () => {
  it('accepts a plain stall line', () => {
    expect(filterHauntOutput('The tape is slipping.')).toBe('The tape is slipping.');
  });

  it('accepts a single English digit word', () => {
    expect(filterHauntOutput('Just one moment, the tape is turning.')).toBe(
      'Just one moment, the tape is turning.',
    );
  });

  it('accepts a single Russian digit word', () => {
    expect(filterHauntOutput('Одну минуту, лента крутится.')).toBe(
      'Одну минуту, лента крутится.',
    );
    expect(filterHauntOutput('Подождите, пять секунд.')).toBe('Подождите, пять секунд.');
  });

  it('accepts a single Tajik digit word', () => {
    expect(filterHauntOutput('Лутфан, як лаҳза.')).toBe('Лутфан, як лаҳза.');
  });

  it('accepts a question with ordinary sentence punctuation', () => {
    expect(filterHauntOutput('Is it raining where you are? Do you know how to fix a reel?')).toBe(
      'Is it raining where you are? Do you know how to fix a reel?',
    );
  });

  it('does not treat a sentence end followed by a space as a host', () => {
    expect(filterHauntOutput('Hold on. Where was I?')).toBe('Hold on. Where was I?');
  });
});
