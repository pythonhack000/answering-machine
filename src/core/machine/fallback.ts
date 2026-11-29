import type { FallbackKey, StallIndex } from '../types';

// Fixed order from voice.md. `ask_number` is not here on purpose: the number
// question belongs to the number phase and is never a counted fallback.
const FALLBACK_ORDER: readonly FallbackKey[] = ['ask_who', 'ask_reason', 'ask_more'];

// Returns the first fallback key not yet used, or null when all are spent.
export function nextFallback(used: readonly FallbackKey[]): FallbackKey | null {
  for (const key of FALLBACK_ORDER) {
    if (!used.includes(key)) return key;
  }
  return null;
}

// Pure stall choice: the shell supplies `seed`, so there is no Math.random here.
// The result is in [0, count) and differs from `last` whenever count > 1, so the
// same stall line never plays twice in a row.
export function pickStall(seed: number, last: StallIndex | null, count: number): StallIndex {
  if (!Number.isFinite(count) || count <= 1) return 0;
  const n = Math.trunc(count);
  if (n <= 1) return 0;
  const s = Number.isFinite(seed) ? Math.trunc(seed) : 0;
  // Double modulo keeps negative seeds inside [0, n).
  const base = ((s % n) + n) % n;
  return base === last ? (base + 1) % n : base;
}
