import { describe, expect, it } from 'vitest';
import { asE164 } from '../../src/core/phone/e164';

describe('asE164', () => {
  it('accepts a valid number', () => {
    expect(asE164('+992900000000')).toBe('+992900000000');
  });

  it('accepts the shortest and the longest allowed lengths', () => {
    expect(asE164('+1234567')).toBe('+1234567'); // 7 digits
    expect(asE164('+123456789012345')).toBe('+123456789012345'); // 15 digits
  });

  it('rejects a bare zero', () => {
    expect(asE164('0')).toBeNull();
  });

  it('rejects a number whose first digit is 0', () => {
    expect(asE164('+0123456')).toBeNull();
  });

  it('rejects a number that is too short', () => {
    expect(asE164('+12345')).toBeNull();
    expect(asE164('+123456')).toBeNull(); // 6 digits
  });

  it('rejects a number with 16 digits', () => {
    expect(asE164('+1234567890123456')).toBeNull();
  });

  it('rejects text with spaces', () => {
    expect(asE164('+992 90 000 0000')).toBeNull();
    expect(asE164(' +992900000000')).toBeNull();
    expect(asE164('+992900000000 ')).toBeNull();
  });

  it('rejects a number without the leading plus', () => {
    expect(asE164('992900000000')).toBeNull();
  });

  it('rejects an empty string', () => {
    expect(asE164('')).toBeNull();
  });
});
