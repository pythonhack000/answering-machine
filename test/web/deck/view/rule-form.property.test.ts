// Property 10: Caller rule request body carries `snoozeFor` exactly when the rule is `not_now`.
//
// The body builder is pure, so the tests feed it arbitrary form values, including
// values the validator would reject, and check the conditional fields. Examples cover
// the length limits (name 1 to 60, greeting 200) and `not_now` without a snooze choice.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { CallerRule } from '../../../../src/core';
import {
  buildCallerRequestBody,
  validateRuleForm,
  type RuleFormValues,
} from '../../../../src/web/deck/view/rule-form';
import { RUNS } from '../helpers/arbitraries';

const RULES: readonly CallerRule[] = ['answer', 'ignore', 'haunt', 'not_now', 'never'];
const SNOOZES = ['1h', 'tonight', 'until_cleared'] as const;

const arbRule: fc.Arbitrary<CallerRule> = fc.constantFrom(...RULES);
const arbSnooze = fc.option(fc.constantFrom(...SNOOZES), { nil: null });

// Whitespace-only and padded greetings are included on purpose (Requirement 8.6).
const arbGreeting: fc.Arbitrary<string> = fc.oneof(
  fc.string({ maxLength: 200 }),
  fc.constantFrom('', ' ', '   ', '\t', '\n', ' \t\n '),
);

const arbValues: fc.Arbitrary<RuleFormValues> = fc.record({
  name: fc.string({ maxLength: 80 }),
  rule: arbRule,
  snoozeFor: arbSnooze,
  personalGreeting: arbGreeting,
  hauntEnabled: fc.boolean(),
});

function base(overrides: Partial<RuleFormValues> = {}): RuleFormValues {
  return {
    name: 'Aziz',
    rule: 'answer',
    snoozeFor: null,
    personalGreeting: '',
    hauntEnabled: false,
    ...overrides,
  };
}

function fields(values: RuleFormValues): readonly string[] {
  return validateRuleForm(values).map((e) => e.field);
}

describe('Property 10: request body conditional fields', () => {
  it('contains snoozeFor if and only if the rule is not_now and a choice was made', () => {
    fc.assert(
      fc.property(arbValues, (values) => {
        const body = buildCallerRequestBody(values);
        const has = 'snoozeFor' in body;
        if (values.rule === 'not_now' && values.snoozeFor !== null) {
          expect(has).toBe(true);
          expect(body.snoozeFor).toBe(values.snoozeFor);
        } else {
          expect(has).toBe(false);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('never carries snoozeFor for a rule other than not_now, whatever the form holds', () => {
    fc.assert(
      fc.property(arbValues, (values) => {
        fc.pre(values.rule !== 'not_now');
        expect('snoozeFor' in buildCallerRequestBody(values)).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });

  it('carries snoozeFor for every not_now form that validates', () => {
    fc.assert(
      fc.property(arbValues, (values) => {
        const form = { ...values, rule: 'not_now' as const };
        fc.pre(validateRuleForm(form).length === 0);
        const body = buildCallerRequestBody(form);
        expect(body.snoozeFor).toBe(form.snoozeFor);
      }),
      { numRuns: RUNS },
    );
  });

  it('omits personalGreeting if and only if it is empty after trimming', () => {
    fc.assert(
      fc.property(arbValues, (values) => {
        const body = buildCallerRequestBody(values);
        expect('personalGreeting' in body).toBe(values.personalGreeting.trim().length > 0);
      }),
      { numRuns: RUNS },
    );
  });

  it('passes name, rule and hauntEnabled through', () => {
    fc.assert(
      fc.property(arbValues, (values) => {
        const body = buildCallerRequestBody(values);
        expect(body.rule).toBe(values.rule);
        expect(body.hauntEnabled).toBe(values.hauntEnabled);
        expect(typeof body.name).toBe('string');
      }),
      { numRuns: RUNS },
    );
  });

  it('never throws for arbitrary values', () => {
    fc.assert(
      fc.property(arbValues, (values) => {
        expect(() => buildCallerRequestBody(values)).not.toThrow();
        expect(() => validateRuleForm(values)).not.toThrow();
      }),
      { numRuns: RUNS },
    );
  });
});

describe('rule form examples', () => {
  it('accepts a name of 1 character', () => {
    expect(fields(base({ name: 'A' }))).not.toContain('name');
  });

  it('accepts a name of 60 characters', () => {
    expect(fields(base({ name: 'a'.repeat(60) }))).not.toContain('name');
  });

  it('rejects an empty name', () => {
    expect(fields(base({ name: '' }))).toContain('name');
  });

  it('rejects a name of 61 characters', () => {
    expect(fields(base({ name: 'a'.repeat(61) }))).toContain('name');
  });

  it('accepts a greeting of 200 characters', () => {
    expect(fields(base({ personalGreeting: 'a'.repeat(200) }))).not.toContain('personalGreeting');
  });

  it('rejects a greeting of 201 characters', () => {
    expect(fields(base({ personalGreeting: 'a'.repeat(201) }))).toContain('personalGreeting');
  });

  it('rejects not_now without a snooze choice', () => {
    expect(fields(base({ rule: 'not_now', snoozeFor: null }))).toContain('snoozeFor');
  });

  it('accepts not_now with each snooze choice', () => {
    for (const snoozeFor of SNOOZES) {
      expect(validateRuleForm(base({ rule: 'not_now', snoozeFor }))).toEqual([]);
    }
  });

  it('a valid form has no errors', () => {
    expect(validateRuleForm(base())).toEqual([]);
  });

  it('builds a not_now body with snoozeFor and a greeting', () => {
    expect(
      buildCallerRequestBody(
        base({ rule: 'not_now', snoozeFor: '1h', personalGreeting: 'Mom, I am in class.' }),
      ),
    ).toEqual({
      name: 'Aziz',
      rule: 'not_now',
      snoozeFor: '1h',
      personalGreeting: 'Mom, I am in class.',
      hauntEnabled: false,
    });
  });

  it('drops a stale snooze choice when the rule is not not_now', () => {
    expect(buildCallerRequestBody(base({ rule: 'ignore', snoozeFor: 'tonight' }))).toEqual({
      name: 'Aziz',
      rule: 'ignore',
      hauntEnabled: false,
    });
  });

  it('omits a whitespace-only greeting', () => {
    expect('personalGreeting' in buildCallerRequestBody(base({ personalGreeting: '   ' }))).toBe(
      false,
    );
  });
});
