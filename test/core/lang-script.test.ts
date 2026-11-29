import { describe, expect, it } from 'vitest';
import { looksLikeLang } from '../../src/core/text/lang-script';

// looksLikeLang is a script test (Latin or Cyrillic), not a language detector.

describe('looksLikeLang: Cyrillic text', () => {
  const russian = 'Звонил покупатель и спросил про цену.';
  const tajik = 'Харидор занг зад ва дар бораи нарх пурсид.';

  it('passes for ru', () => {
    expect(looksLikeLang(russian, 'ru')).toBe(true);
  });

  it('passes for tg', () => {
    expect(looksLikeLang(russian, 'tg')).toBe(true);
    expect(looksLikeLang(tajik, 'tg')).toBe(true);
  });

  it('passes for tg with Tajik-only letters', () => {
    expect(looksLikeLang('Ӯ ҷӯра ҳастам, қобили ғайрӣ', 'tg')).toBe(true);
  });

  it('fails for en', () => {
    expect(looksLikeLang(russian, 'en')).toBe(false);
    expect(looksLikeLang(tajik, 'en')).toBe(false);
  });
});

describe('looksLikeLang: Latin text', () => {
  const english = 'The caller asked about the price of the car.';

  it('passes for en', () => {
    expect(looksLikeLang(english, 'en')).toBe(true);
  });

  it('fails for ru', () => {
    expect(looksLikeLang(english, 'ru')).toBe(false);
  });

  it('fails for tg', () => {
    expect(looksLikeLang(english, 'tg')).toBe(false);
  });
});

describe('looksLikeLang: ignored characters', () => {
  it('ignores digits and punctuation in English text', () => {
    expect(looksLikeLang('Asked about 3 items, 12 May: yes!', 'en')).toBe(true);
  });

  it('ignores digits and punctuation in Russian text', () => {
    expect(looksLikeLang('Спросил про 3 вещи, 12 мая: да!', 'ru')).toBe(true);
  });

  it('ignores digits and punctuation in Tajik text', () => {
    expect(looksLikeLang('Пурсид дар бораи 3 чиз, 12 май: бале!', 'tg')).toBe(true);
  });

  it('does not let digits and punctuation rescue the wrong script', () => {
    expect(looksLikeLang('Спросил про 3 вещи, 12 мая.', 'en')).toBe(false);
    expect(looksLikeLang('Asked about 3 items, 12 May.', 'ru')).toBe(false);
  });

  it('ignores a Latin phrase in straight quotes inside Russian text', () => {
    expect(looksLikeLang('Сказал "your card is blocked" и просил код.', 'ru')).toBe(true);
  });

  it('ignores a Latin phrase in guillemets inside Russian text', () => {
    expect(looksLikeLang('Сказал «your card is blocked» и просил код.', 'ru')).toBe(true);
  });

  it('ignores a Latin phrase in curly quotes inside Tajik text', () => {
    expect(looksLikeLang('Гуфт “your card is blocked” ва код пурсид.', 'tg')).toBe(true);
  });

  it('ignores a Russian phrase in quotes inside English text', () => {
    expect(looksLikeLang('He said "ваша карта заблокирована" and asked for a code.', 'en')).toBe(
      true,
    );
  });

  it('does not let a quoted phrase rescue unquoted text in the wrong script', () => {
    expect(looksLikeLang('Звонил покупатель, сказал "hello".', 'en')).toBe(false);
    expect(looksLikeLang('The caller said "привет" twice.', 'ru')).toBe(false);
  });
});

describe('looksLikeLang: ru and tg are not distinguished', () => {
  it('gives the same answer for ru and tg on Russian text', () => {
    const text = 'Спросил про цену машины.';
    expect(looksLikeLang(text, 'ru')).toBe(looksLikeLang(text, 'tg'));
  });

  it('gives the same answer for ru and tg on Tajik text', () => {
    const text = 'Дар бораи нархи мошин пурсид.';
    expect(looksLikeLang(text, 'ru')).toBe(looksLikeLang(text, 'tg'));
    expect(looksLikeLang(text, 'ru')).toBe(true);
  });

  it('gives the same answer for ru and tg on Latin text', () => {
    const text = 'Asked about the price.';
    expect(looksLikeLang(text, 'ru')).toBe(looksLikeLang(text, 'tg'));
    expect(looksLikeLang(text, 'ru')).toBe(false);
  });
});
