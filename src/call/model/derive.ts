// Derived values of the call-page model (design 5.7). The visible phase is computed from the
// model and never stored, so two flags can never disagree.

import type { Live, Model } from './types';

export type Phase = 'intro' | 'connecting' | 'speaking' | 'your_turn' | 'recording' | 'thinking' | 'ended';

// A background haunt tick does not count as a request here: it must not hide the talk button (D5).
const busyWithRequest = (live: Live): boolean => live.inFlight !== null && live.inFlight.kind !== 'tick';

export function derivePhase(m: Model): Phase {
  const stage = m.stage;
  switch (stage.tag) {
    case 'intro':
      return 'intro';
    case 'connecting':
      return 'connecting';
    case 'ended':
      return 'ended';
    case 'live': {
      const live = stage.live;
      if (live.lineActive) return 'speaking';
      if (live.talk === 'held') return 'recording';
      if (busyWithRequest(live) || live.talk === 'stopping') return 'thinking';
      return 'your_turn';
    }
  }
}

export function waitingForCaller(live: Live): boolean {
  return (
    !live.lineActive &&
    live.talk !== 'held' &&
    live.talk !== 'stopping' &&
    !busyWithRequest(live) &&
    live.queue.length === 0 &&
    live.respEnded === null &&
    !live.speechDoneDue
  );
}
