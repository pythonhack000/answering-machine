import type { E164 } from '../types';

// One shared E.164 check, so the classifier parser and the normaliser agree.
export const E164_PATTERN = /^\+[1-9]\d{6,14}$/;

// Only this file and normalise.ts create E164 values.
export function asE164(s: string): E164 | null {
  return E164_PATTERN.test(s) ? (s as E164) : null;
}
