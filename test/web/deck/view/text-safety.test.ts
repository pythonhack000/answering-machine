// Example tests for `looksLikeUrlOrPhone` (Requirements 4.10, 16.8).
//
// The function only tells the DOM layer not to linkify caller-derived text. It never
// changes the text. All data below is invented, in the `+992 90 000 0000` style.

import { describe, expect, it } from 'vitest';
import { looksLikeUrlOrPhone } from '../../../../src/web/deck/view/text-safety';

describe('looksLikeUrlOrPhone: URLs', () => {
  it.each([
    'https://example.com',
    'http://example.com/pay?id=1',
    'www.example.com',
    'example.com/login',
    'bank-secure.example.org',
    'ftp://files.example.com/a.zip',
    'Please open https://example.com now',
    'tel:+992900000000',
    'HTTPS://EXAMPLE.COM',
    't.me/some_channel',
  ])('returns true for %j', (text) => {
    expect(looksLikeUrlOrPhone(text)).toBe(true);
  });
});

describe('looksLikeUrlOrPhone: phone-like text', () => {
  it.each([
    '+992 90 000 0000',
    '+992900000000',
    '+1 (555) 010-0199',
    '(555) 010-0199',
    '555-010-0199',
    '8 800 555 00 00',
    '900000000',
    'Call me on +992 90 000 0000 please',
    'My number is 90 000 0000',
  ])('returns true for %j', (text) => {
    expect(looksLikeUrlOrPhone(text)).toBe(true);
  });
});

describe('looksLikeUrlOrPhone: plain text', () => {
  it.each([
    '',
    '   ',
    'Saw the listing. Asked about the mileage.',
    'Can come to see it on Saturday morning.',
    'Asked for an SMS code and claimed to be your bank.',
    'Привет, это Азиз. Перезвоните мне позже.',
    'Салом, ман Азиз ҳастам.',
    'The price is final, said the caller.',
    'Version 2.0 was mentioned.',
    'He wants to meet at 10:30.',
    'Contains a link',
  ])('returns false for %j', (text) => {
    expect(looksLikeUrlOrPhone(text)).toBe(false);
  });
});

describe('looksLikeUrlOrPhone: contract', () => {
  it('does not throw on odd input', () => {
    for (const text of ['<script>alert(1)</script>', '\u0000\u0001', '&amp;', '"\'', 'a'.repeat(10_000)]) {
      expect(() => looksLikeUrlOrPhone(text)).not.toThrow();
      expect(typeof looksLikeUrlOrPhone(text)).toBe('boolean');
    }
  });

  it('gives the same answer when called twice with the same input', () => {
    const text = 'Call me on +992 90 000 0000';
    expect(looksLikeUrlOrPhone(text)).toBe(looksLikeUrlOrPhone(text));
  });

  it('does not treat markup characters alone as a URL or phone', () => {
    expect(looksLikeUrlOrPhone('<b>bold</b> & "quoted"')).toBe(false);
  });
});
