import { describe, expect, it } from 'vitest';
import { matchesAny, normaliseForMatch } from '../../src/core/text/match-phrase';

describe('normaliseForMatch', () => {
  it('lower-cases Latin text', () => {
    expect(normaliseForMatch('I Am A REAL Buyer')).toBe('i am a real buyer');
  });

  it('lower-cases Cyrillic text', () => {
    expect(normaliseForMatch('Я РЕАЛЬНЫЙ Покупатель')).toBe('я реальный покупатель');
  });

  it('removes punctuation next to words', () => {
    expect(normaliseForMatch('Hello! This is real.')).toBe('hello this is real');
    expect(normaliseForMatch('Это не обман!')).toBe('это не обман');
    expect(normaliseForMatch('"Yes", please?')).toBe('yes please');
  });

  it('folds ё to е in lower and upper case', () => {
    expect(normaliseForMatch('ещё')).toBe('еще');
    expect(normaliseForMatch('ЁЛКА')).toBe('елка');
  });

  it('collapses runs of spaces and trims the ends', () => {
    expect(normaliseForMatch('  one   two \t three  ')).toBe('one two three');
  });

  it('keeps Tajik letters as they are, lower-cased', () => {
    expect(normaliseForMatch('Ман ҲАСТАМ')).toBe('ман ҳастам');
  });

  it('keeps digits', () => {
    expect(normaliseForMatch('Call 123 now.')).toBe('call 123 now');
  });

  it('returns an empty string for an empty string', () => {
    expect(normaliseForMatch('')).toBe('');
  });

  it('returns an empty string when the input is only punctuation and spaces', () => {
    expect(normaliseForMatch(' ... !? ')).toBe('');
  });

  it('is idempotent on a sample', () => {
    const once = normaliseForMatch('  Ещё,  ЁЛКА!  Yes. ');
    expect(normaliseForMatch(once)).toBe(once);
  });
});

describe('matchesAny', () => {
  it('matches a phrase that is the whole text', () => {
    expect(matchesAny('i am a real buyer', ['i am a real buyer'])).toBe(true);
  });

  it('matches a phrase inside a longer sentence', () => {
    expect(
      matchesAny('Listen, I am a real buyer and I want to see the car', ['i am a real buyer']),
    ).toBe(true);
  });

  it('ignores case in the text', () => {
    expect(matchesAny('I AM A REAL BUYER', ['i am a real buyer'])).toBe(true);
  });

  it('ignores punctuation in the text', () => {
    expect(matchesAny('I am... a real, buyer!', ['i am a real buyer'])).toBe(true);
  });

  it('ignores extra spaces in the text', () => {
    expect(matchesAny('i   am  a   real buyer', ['i am a real buyer'])).toBe(true);
  });

  it('matches Russian phrases regardless of case, punctuation and ё', () => {
    expect(matchesAny('Поверьте, Я реальный покупатель!', ['я реальный покупатель'])).toBe(true);
    expect(matchesAny('Это не обман.', ['это не обман'])).toBe(true);
    expect(matchesAny('Мне нужно ещё раз', ['еще раз'])).toBe(true);
    expect(matchesAny('Мне нужно еще раз', ['ещё раз'])).toBe(true);
  });

  it('matches Tajik Cyrillic phrases inside a sentence', () => {
    expect(matchesAny('Бубахшед, ман ҳастам одами воқеӣ', ['ман ҳастам'])).toBe(true);
  });

  it('matches when any one of several phrases matches', () => {
    expect(matchesAny('this is not a scam', ['real person', 'not a scam'])).toBe(true);
  });

  it('does not match when no phrase is present', () => {
    expect(matchesAny('what is the price', ['real buyer', 'not a scam'])).toBe(false);
  });

  it('does not match a partial word at the end of the text word', () => {
    expect(matchesAny('this is surreal', ['real'])).toBe(false);
  });

  it('does not match a partial word at the start of the text word', () => {
    expect(matchesAny('a realtor called', ['real'])).toBe(false);
  });

  it('does not match a phrase inside a longer word in Cyrillic', () => {
    expect(matchesAny('нереальный человек', ['реальный'])).toBe(false);
    expect(matchesAny('реальный человек', ['реальный'])).toBe(true);
  });

  it('does not match when only some of the words of a phrase are present', () => {
    expect(matchesAny('i am a buyer', ['i am a real buyer'])).toBe(false);
  });

  it('does not match words in a different order', () => {
    expect(matchesAny('buyer real a am i', ['i am a real buyer'])).toBe(false);
  });

  it('returns false for an empty phrase list', () => {
    expect(matchesAny('anything at all', [])).toBe(false);
  });

  it('returns false for empty text', () => {
    expect(matchesAny('', ['real buyer'])).toBe(false);
  });

  it('never matches an empty phrase', () => {
    expect(matchesAny('anything at all', [''])).toBe(false);
  });
});
