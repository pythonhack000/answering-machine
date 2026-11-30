// Text safety helper for the Slip (Requirement 4.10, design: text-safety.ts).
//
// `looksLikeUrlOrPhone` only tells the DOM layer that caller-derived text must not be
// linkified. It never changes the text. The check leans towards true: a false positive only
// means a harmless word is left unlinked, a false negative could make a scam link tappable.
// Pure: no DOM, no I/O, no clock, no randomness.

// A scheme such as `https://`, `ftp://`, or a `tel:`, `mailto:`, `sms:` style prefix.
const SCHEME = /\b[a-z][a-z0-9+.-]*:\/\//i;
const ACTION_SCHEME = /\b(?:tel|mailto|sms|javascript|data):/i;
const WWW = /\bwww\./i;
// A host name: labels joined by dots, ending in a letters-only top-level label of 2 or more.
// "2.0" and "listing. Asked" do not match: the dot must have no space and the end must be letters.
const HOST = /(?:^|[^\p{L}\p{N}_-])[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}(?![\p{L}\p{N}_-])/iu;
// A run that starts and ends with a digit and holds only digits and common phone separators.
const DIGIT_RUN = /\+?\d[\d\s().-]{5,}\d/g;
const MIN_PHONE_DIGITS = 7;

function hasPhoneRun(text: string): boolean {
  for (const match of text.matchAll(DIGIT_RUN)) {
    let digits = 0;
    for (const ch of match[0]) {
      if (ch >= '0' && ch <= '9') digits += 1;
    }
    if (digits >= MIN_PHONE_DIGITS) return true;
  }
  return false;
}

export function looksLikeUrlOrPhone(text: string): boolean {
  if (text.length === 0) return false;
  if (SCHEME.test(text) || ACTION_SCHEME.test(text) || WWW.test(text)) return true;
  if (HOST.test(text)) return true;
  return hasPhoneRun(text);
}
