import type { CallMeta } from '../db/rows';

export type Slot = 'name' | 'reason' | 'subject' | 'source';

// Priority order from voice.md ("What the follow-up questions are for"): who, what they want,
// one detail about the subject, then where they got the link. Subject is asked while the
// question budget is young, source takes its place from question 3 on, but only while name or
// reason is still unknown. Once both are known the list is empty at every question count: the
// message is complete, and the callback number is asked by the state machine (core/machine/number.ts,
// skipped when the caller refused it), not by a slot. Listing subject here made the model
// re-ask for details the caller had already given.
export function slotsMissing(meta: CallMeta, questionsAsked: number): Slot[] {
  if (meta.haveName && meta.haveReason) return [];

  const missing: Slot[] = [];
  if (!meta.haveName) missing.push('name');
  if (!meta.haveReason) missing.push('reason');

  if (questionsAsked < 3) {
    missing.push('subject');
  } else {
    missing.push('source');
  }
  return missing;
}
