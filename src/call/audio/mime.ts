import { MIME_PREFERENCE } from '../constants';

/**
 * Picks the MediaRecorder MIME type: the first entry of MIME_PREFERENCE that the
 * browser supports, or null. The support check is a parameter so this stays pure
 * (the caller passes `MediaRecorder.isTypeSupported`).
 */
export function pickMime(isSupported: (t: string) => boolean): string | null {
  for (const type of MIME_PREFERENCE) {
    if (isSupported(type)) return type;
  }
  return null;
}
