// Name and rule form: request body and validation (Requirements 8.3, 8.4, 8.6, 8.7, 8.15).
//
// Both functions are pure and total. The body builder does not validate: the shell
// calls `validateRuleForm` first and sends no request when it returns errors (8.7).

import type { SnoozeFor } from '../../../shared/api';
import type { CallerRule } from '../api/types';

export type SnoozeChoice = SnoozeFor;

export const NAME_MAX_CHARS = 60;
export const GREETING_MAX_CHARS = 200;

export interface RuleFormValues {
  readonly name: string;
  readonly rule: CallerRule;
  readonly snoozeFor: SnoozeChoice | null;
  readonly personalGreeting: string;
  readonly hauntEnabled: boolean;
}

export interface CallerRequestBody {
  readonly name: string;
  readonly rule: CallerRule;
  readonly snoozeFor?: SnoozeChoice;
  readonly personalGreeting?: string;
  readonly hauntEnabled: boolean;
}

export type FieldName = 'name' | 'snoozeFor' | 'personalGreeting';

export interface FieldError {
  readonly field: FieldName;
  readonly code: 'required' | 'too_long';
}

// Count code points, so one emoji or Tajik letter is one character, as in the Worker.
function charCount(text: string): number {
  return Array.from(text).length;
}

export function buildCallerRequestBody(values: RuleFormValues): CallerRequestBody {
  const greeting = values.personalGreeting.trim();
  return {
    name: values.name.trim(),
    rule: values.rule,
    // A stale snooze choice must not leak into another rule (8.6, 8.15).
    ...(values.rule === 'not_now' && values.snoozeFor !== null
      ? { snoozeFor: values.snoozeFor }
      : {}),
    ...(greeting.length > 0 ? { personalGreeting: greeting } : {}),
    hauntEnabled: values.hauntEnabled,
  };
}

export function validateRuleForm(values: RuleFormValues): readonly FieldError[] {
  const errors: FieldError[] = [];
  const nameLength = charCount(values.name.trim());
  if (nameLength === 0) errors.push({ field: 'name', code: 'required' });
  else if (nameLength > NAME_MAX_CHARS) errors.push({ field: 'name', code: 'too_long' });

  if (values.rule === 'not_now' && values.snoozeFor === null) {
    errors.push({ field: 'snoozeFor', code: 'required' });
  }

  if (charCount(values.personalGreeting.trim()) > GREETING_MAX_CHARS) {
    errors.push({ field: 'personalGreeting', code: 'too_long' });
  }
  return errors;
}
