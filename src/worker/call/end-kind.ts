// W75 (US-13.3, US-13.4, design 3). Pure helpers that turn core facts into what the caller's
// browser may learn: an end kind and a voice style. Neither says anything about the verdict,
// the rule or Haunt beyond the voice hint.
import type { CallState, EndReason } from '../../core';
import type { EndKind } from '../../shared/api';

// The caller hears the `out_of_tape` line when the core ends with `budget_spent`, so that
// reason has no wire name of its own. An unknown value falls back to 'done' rather than throw.
export function endKind(reason: EndReason): EndKind {
  switch (reason) {
    case 'not_taking_calls':
      return 'not_taking_calls';
    case 'rate_limited':
      return 'rate_limited';
    case 'budget_spent':
      return 'out_of_tape';
    case 'completed':
    case 'hangup':
    case 'no_message':
    case 'owner_stop':
    case 'haunt_cap':
      return 'done';
    default:
      return 'done';
  }
}

// Possessed on the line that enters Haunt, while in Haunt, and on the Haunt end line.
// The drop-back line (haunt -> asking) stays normal: the old calm voice (voice.md).
export function speakStyle(before: CallState, after: CallState): 'normal' | 'possessed' {
  if (after.tag === 'haunt') return 'possessed';
  if (after.tag === 'ended' && before.tag === 'haunt') return 'possessed';
  return 'normal';
}
