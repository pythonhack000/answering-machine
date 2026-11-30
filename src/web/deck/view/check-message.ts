// Check a message: text validation (Requirements 11.2, 11.12).
//
// Pure and total. The limit applies to the trimmed text, so surrounding space never
// pushes a message over it. The Worker enforces the same limit; this one is for UX.

const MAX_CHECK_CHARS = 4000;

export type CheckTextResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly error: 'empty' | 'too_long' };

export function validateCheckText(raw: string): CheckTextResult {
  const text = raw.trim();
  if (text.length === 0) return { ok: false, error: 'empty' };
  if (text.length > MAX_CHECK_CHARS) return { ok: false, error: 'too_long' };
  return { ok: true, text };
}
