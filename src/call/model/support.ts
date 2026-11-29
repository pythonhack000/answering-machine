import { pickMime } from '../audio/mime';

/** Browser facts read once at load by `io/probe.ts`. Plain data, so this module stays pure. */
export interface Probe {
  readonly isSecureContext: boolean;
  readonly hasGetUserMedia: boolean;
  readonly hasMediaRecorder: boolean;
  readonly isTypeSupported: (mime: string) => boolean;
}

/**
 * Same shape as `Support` in `model/types.ts` (P38). Written out here so this file
 * does not depend on a file that lands later; the two are structurally identical.
 */
type SupportResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'insecure' | 'no_mic_api' | 'no_recorder' | 'no_mime' };

/**
 * Decides whether this browser can run a call. The first failing check wins, in the
 * order insecure, no_mic_api, no_recorder, no_mime. `isTypeSupported` is only asked
 * when the earlier checks pass.
 */
export function checkSupport(p: Probe): SupportResult {
  if (!p.isSecureContext) return { ok: false, reason: 'insecure' };
  if (!p.hasGetUserMedia) return { ok: false, reason: 'no_mic_api' };
  if (!p.hasMediaRecorder) return { ok: false, reason: 'no_recorder' };
  if (pickMime(p.isTypeSupported) === null) return { ok: false, reason: 'no_mime' };
  return { ok: true };
}
