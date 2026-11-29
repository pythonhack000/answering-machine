import type { CallMeta } from '../db/rows';

export type Slot = 'name' | 'reason' | 'subject' | 'source';

// Priority order from voice.md ("What the follow-up questions are for"): who, what they want,
// one detail about the subject, then where they got the link. Subject is asked while the
// question budget is young, source takes its place from question 3 on. Once name and reason are
// known and the 4 questions are used, nothing is left to ask.
export function slotsMissing(meta: CallMeta, questionsAsked: number): Slot[] {
  const missing: Slot[] = [];
  if (!meta.haveName) missing.push('name');
  if (!meta.haveReason) missing.push('reason');

  if (questionsAsked < 3) {
    missing.push('subject');
  } else if (questionsAsked < 4 || !meta.haveName || !meta.haveReason) {
    missing.push('source');
  }
  return missing;
}
