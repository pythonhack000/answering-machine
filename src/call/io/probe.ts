// Probe adapter (design 5.10). Reads browser facts once; the decision rules live in
// `model/support.ts` (`checkSupport`). Nothing here asks for a permission or opens a device.

import type { Probe } from '../model/support';

export function createProbe(): Probe {
  // `navigator.mediaDevices` is undefined outside secure contexts, so test it before use.
  const hasGetUserMedia =
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices !== 'undefined' &&
    typeof navigator.mediaDevices.getUserMedia === 'function';

  const hasMediaRecorder = typeof MediaRecorder !== 'undefined';

  return {
    isSecureContext: window.isSecureContext === true,
    hasGetUserMedia,
    hasMediaRecorder,
    // A throwing isTypeSupported counts as "not supported", so the probe never throws at load.
    isTypeSupported: (mime: string): boolean => {
      if (!hasMediaRecorder || typeof MediaRecorder.isTypeSupported !== 'function') return false;
      try {
        return MediaRecorder.isTypeSupported(mime);
      } catch {
        return false;
      }
    },
  };
}
