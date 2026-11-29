// Public surface of the call core. Everything the Worker and the web code may import.

// Values
export { normalisePhone } from './phone/normalise';
export { chooseNumber } from './phone/choose-number';
export { buildReadback, renderReadbackSentence } from './phone/readback';
export { step } from './machine/step';
export { initialState } from './machine/state';
export { hauntElapsedMs } from './machine/haunt';
export { shapeTurn } from './text/shape-turn';
export { filterHauntOutput } from './text/haunt-filter';
export { parseYesNo } from './text/confirm';
export { looksLikeLang } from './text/lang-script';
export { parseClassifierOutput } from './classifier/parse';
export { serialiseClassification } from './classifier/serialise';
export { parseScreeningTurn, parseHauntTurn } from './turn/parse-turn';
export { buildBrief } from './classifier/brief';
export { DEFAULT_LIMITS, FIELD_BOUNDS } from './limits';
export { stripControl, bound, scrubDigitRuns } from './text/sanitise';
export { scrubSpokenDigits } from './text/scrub-spoken';
export { isCallState } from './machine/is-call-state';

// Types
export type {
  Lang,
  Result,
  E164,
  CallerRule,
  TemplateKey,
  FallbackKey,
  StallIndex,
} from './types';
export type { Limits, FieldBounds } from './limits';
export type { NumberConfig, CountryConfig } from './phone/normalise';
export type { NumberSource } from './phone/choose-number';
export type { Readback } from './phone/readback';
export type {
  CallState,
  CallData,
  EndReason,
  FlagReason,
} from './machine/state';
export type { CallEvent } from './machine/events';
export type { Effect, SpeakSpec } from './machine/effects';
export type { StepContext, HauntPolicy, GreetingSpec } from './machine/context';
export type { StepResult } from './machine/closing';
export type { ClassKind, Tick, Classification, ParseError } from './classifier/schema';
export type { Brief, CallFacts, PhoneStatus } from './classifier/brief';
export type { HauntMove, ScreeningTurn, HauntTurn } from './turn/schema';
export type {
  DialogueLine,
  PromptPage,
  RepairHint,
  ScreeningTurnInput,
  HauntTurnInput,
  ClassifierInput,
  CheckMessageInput,
} from './prompt-io';
