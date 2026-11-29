// Injected context for `step` (design 5.1). Time, variety and owner rules arrive here,
// so the machine itself never reads a clock or a random source.

import type { Limits } from '../limits';
import type { NumberConfig } from '../phone/normalise';
import type { CallerRule, TemplateKey } from '../types';

// The owner allows Haunt for this caller. An `owner_haunt` tap ignores this flag,
// because the tap is the decision.
export interface HauntPolicy {
  readonly enabled: boolean;
}

export type GreetingSpec =
  | { readonly kind: 'standard' | 'page'; readonly key: TemplateKey }
  // The owner's own words for a known caller, spoken as written.
  | { readonly kind: 'personal'; readonly text: string };

export interface StepContext {
  // Worker time from stored timestamps, never the client clock.
  readonly nowMs: number;
  // Integer supplied by the shell. Only varies which stall line is picked.
  readonly seed: number;
  readonly rule: CallerRule;
  readonly quietHours: boolean;
  readonly haunt: HauntPolicy;
  // Device already flagged SCAM (salted hash match). Not a voice match.
  readonly deviceFlaggedScam: boolean;
  readonly greeting: GreetingSpec;
  readonly numberConfig: NumberConfig;
  readonly limits: Limits;
}
