// Text hygiene for untrusted strings (model output, Whisper output, caller text).

// C0 controls (including tab, LF, CR), DEL and C1 controls.
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

export function stripControl(s: string): string {
  return s.replace(CONTROL_CHARS, '');
}

// Cuts at a word boundary so a stored string never ends mid-word. A single word
// longer than `max` has no boundary to cut at, so it is cut hard.
export function bound(s: string, max: number): string {
  if (max <= 0) return '';
  if (s.length <= max) return s;

  const head = s.slice(0, max);
  const next = s.charAt(max);
  if (/\s/.test(next)) return head.trimEnd();

  const lastSpace = head.search(/\s\S*$/);
  if (lastSpace > 0) return head.slice(0, lastSpace).trimEnd();

  // Do not leave half of a surrogate pair at the end.
  const lastCode = head.charCodeAt(head.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) return head.slice(0, -1);
  return head;
}

// Replaces every run of `minRun` or more ASCII digits with a fixed marker.
export function scrubDigitRuns(s: string, minRun: number): string {
  const n = Math.max(1, Math.floor(minRun));
  return s.replace(new RegExp(`[0-9]{${n},}`, 'g'), '[number]');
}
