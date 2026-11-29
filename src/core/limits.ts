// All numeric constants of the call core live here, so a change is made in one place.

export interface Limits {
  readonly questionCap: 4; // follow-up questions, number question excluded (design D1)
  readonly audioCapMs: 60_000;
  readonly readbackRetries: 1;
  readonly hauntCapMs: 600_000;
  readonly hauntConfidence: 0.85; // placeholder (design D2), one place to change
  readonly hauntDropExtraQuestions: 0;
  readonly screeningTurnMaxWords: 25;
  readonly hauntTurnMaxWords: 20;
  readonly stallCount: 12; // minimum per language in the i18n table
  readonly longDigitRun: 6; // not_secrets trigger
  readonly maxTranscriptChars: 1_000; // per caller turn, enforced by sanitise
}

export const DEFAULT_LIMITS: Limits = Object.freeze({
  questionCap: 4,
  audioCapMs: 60_000,
  readbackRetries: 1,
  hauntCapMs: 600_000,
  hauntConfidence: 0.85,
  hauntDropExtraQuestions: 0,
  screeningTurnMaxWords: 25,
  hauntTurnMaxWords: 20,
  stallCount: 12,
  longDigitRun: 6,
  maxTranscriptChars: 1_000,
} as const);

// Character bounds for strings parsed from model output.
export interface FieldBounds {
  readonly reason: 200;
  readonly summary: 400;
  readonly callerName: 60;
  readonly turnText: 300; // before the word limit is applied
  readonly briefTranscript: 8_000;
}

export const FIELD_BOUNDS: FieldBounds = Object.freeze({
  reason: 200,
  summary: 400,
  callerName: 60,
  turnText: 300,
  briefTranscript: 8_000,
} as const);
