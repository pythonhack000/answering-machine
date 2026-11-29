import { describe, expect, it } from 'vitest';
import { shapeTurn } from '../../src/core/text/shape-turn';

const words = (n: number): string => Array.from({ length: n }, () => 'word').join(' ');

describe('shapeTurn: accepts', () => {
  it('accepts a plain one-sentence question', () => {
    expect(shapeTurn('Who is calling, please?', 25)).toBe('Who is calling, please?');
  });

  it('accepts a plain one-sentence statement', () => {
    expect(shapeTurn('One moment, the tape is turning.', 25)).toBe(
      'One moment, the tape is turning.',
    );
  });

  it('accepts a Russian question', () => {
    expect(shapeTurn('Кто звонит, пожалуйста?', 25)).toBe('Кто звонит, пожалуйста?');
  });

  it('accepts a two-sentence turn with one question', () => {
    expect(shapeTurn('Thank you. What is it about?', 25)).toBe('Thank you. What is it about?');
  });

  it('trims surrounding whitespace', () => {
    expect(shapeTurn('   Which company is this?   ', 25)).toBe('Which company is this?');
  });

  it('collapses repeated spaces', () => {
    expect(shapeTurn('Which   company    is this?', 25)).toBe('Which company is this?');
  });
});

describe('shapeTurn: rejects', () => {
  it('rejects an empty string', () => {
    expect(shapeTurn('', 25)).toBeNull();
  });

  it('rejects whitespace only', () => {
    expect(shapeTurn('   \t  ', 25)).toBeNull();
  });

  it('rejects a string that is only controls', () => {
    expect(shapeTurn('\u0000\u0007\u001F', 25)).toBeNull();
  });

  it('rejects a string that is only markdown and quotes', () => {
    expect(shapeTurn('** "" ``', 25)).toBeNull();
  });

  it('rejects more than one question mark', () => {
    expect(shapeTurn('Who is calling? What is it about?', 25)).toBeNull();
  });

  it('rejects two question marks in a row', () => {
    expect(shapeTurn('Who is calling??', 25)).toBeNull();
  });

  it('rejects more words than the limit', () => {
    expect(shapeTurn(`${words(26)}?`, 25)).toBeNull();
  });

  it('rejects text over a smaller limit', () => {
    expect(shapeTurn('Is it raining where you are today?', 5)).toBeNull();
  });

  it('accepts exactly the word limit', () => {
    const text = `${words(25)}?`;
    expect(shapeTurn(text, 25)).toBe(text);
  });

  it('returns null instead of cutting a long single sentence', () => {
    expect(shapeTurn(`${words(40)}.`, 25)).toBeNull();
  });
});

describe('shapeTurn: cleaning', () => {
  it('strips markdown characters', () => {
    const out = shapeTurn('**Who** is `calling` #now [please] ~ > _ok_?', 25);
    expect(out).not.toBeNull();
    expect(out).not.toMatch(/[*_`#>[\]~]/);
    expect(out).toContain('Who');
    expect(out).toContain('calling');
  });

  it('strips straight double quotes', () => {
    const out = shapeTurn('Did you say "hello"?', 25);
    expect(out).toBe('Did you say hello?');
  });

  it('strips straight single quotes used as quoting', () => {
    const out = shapeTurn("Did you say 'hello'?", 25);
    expect(out).not.toBeNull();
    expect(out).not.toContain("'");
  });

  it('strips curly quotes', () => {
    const out = shapeTurn('Did you say \u201Chello\u201D or \u2018hi\u2019?', 25);
    expect(out).not.toBeNull();
    expect(out).not.toMatch(/[\u201C\u201D\u2018\u2019"']/);
  });

  it('strips straight quotes in Russian text', () => {
    const out = shapeTurn('Вы сказали "привет"?', 25);
    expect(out).toBe('Вы сказали привет?');
  });

  it('strips control characters', () => {
    const out = shapeTurn('Who is\u0000 calling\u0007?', 25);
    expect(out).toBe('Who is calling?');
  });

  it('strips C1 controls', () => {
    const out = shapeTurn('Who is\u0085 calling?', 25);
    expect(out).not.toBeNull();
    expect(out).not.toMatch(/[\u0000-\u001F\u007F-\u009F]/);
  });

  it('leaves no markdown, quote or control characters in any accepted output', () => {
    const out = shapeTurn('\u0000**"Who"** is `there`?', 25);
    expect(out).not.toBeNull();
    expect(out).not.toMatch(/[*_`#>[\]~"'\u201C\u201D\u2018\u2019\u0000-\u001F\u007F-\u009F]/);
  });
});

describe('shapeTurn: sentences', () => {
  it('keeps two sentences as they are', () => {
    expect(shapeTurn('The tape is slipping. One moment.', 25)).toBe(
      'The tape is slipping. One moment.',
    );
  });

  it('keeps at most 2 sentences', () => {
    expect(shapeTurn('The tape is slipping. One moment. Hold on.', 25)).toBe(
      'The tape is slipping. One moment.',
    );
  });

  it('keeps at most 2 sentences when there are many', () => {
    const out = shapeTurn('One. Two. Three. Four. Five.', 25);
    expect(out).toBe('One. Two.');
  });

  it('applies the word limit to the kept text', () => {
    expect(shapeTurn(`Short one. ${words(30)}.`, 25)).toBeNull();
  });
});
