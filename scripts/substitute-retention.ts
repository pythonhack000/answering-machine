// Pure part of the build step that writes the retention period into privacy.html (US-23.9, US-23.10).
// The number must come from `RETENTION_DAYS`, so a bad value or a placeholder that was not replaced
// fails the build instead of shipping a page that says "{{RETENTION_DAYS}} days".

const PLACEHOLDER = '{{RETENTION_DAYS}}';
// Catches spaced variants such as `{{ RETENTION_DAYS }}`, which the exact replacement leaves behind.
const LEFTOVER = /\{\{\s*RETENTION_DAYS\s*\}\}/;

export function substituteRetention(html: string, days: number): string {
  if (!Number.isSafeInteger(days) || days <= 0) {
    throw new Error('retention days must be a positive safe integer');
  }
  // split/join, not String.replace, so `$&` and `$1` in the page are never read as replacement patterns.
  const out = html.split(PLACEHOLDER).join(String(days));
  if (LEFTOVER.test(out)) {
    throw new Error('privacy page has an unreplaced RETENTION_DAYS placeholder');
  }
  return out;
}
