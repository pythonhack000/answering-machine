import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS } from '../../src/core/limits';

describe('DEFAULT_LIMITS', () => {
  it('caps follow-up questions at 4', () => {
    expect(DEFAULT_LIMITS.questionCap).toBe(4);
  });

  it('caps caller audio at 60 000 ms', () => {
    expect(DEFAULT_LIMITS.audioCapMs).toBe(60_000);
  });

  it('allows one read-back retry', () => {
    expect(DEFAULT_LIMITS.readbackRetries).toBe(1);
  });

  it('caps Haunt at 10 minutes', () => {
    expect(DEFAULT_LIMITS.hauntCapMs).toBe(600_000);
  });

  it('uses 0.85 as the Haunt confidence threshold', () => {
    expect(DEFAULT_LIMITS.hauntConfidence).toBe(0.85);
  });

  it('allows no extra questions after a Haunt drop-back', () => {
    expect(DEFAULT_LIMITS.hauntDropExtraQuestions).toBe(0);
  });

  it('limits screening turns to 25 words and Haunt turns to 20 words', () => {
    expect(DEFAULT_LIMITS.screeningTurnMaxWords).toBe(25);
    expect(DEFAULT_LIMITS.hauntTurnMaxWords).toBe(20);
  });

  it('requires 12 stall lines per language', () => {
    expect(DEFAULT_LIMITS.stallCount).toBe(12);
  });

  it('treats a digit run of 6 as a secret', () => {
    expect(DEFAULT_LIMITS.longDigitRun).toBe(6);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(DEFAULT_LIMITS)).toBe(true);
  });

  it('rejects writes', () => {
    const mutable = DEFAULT_LIMITS as unknown as Record<string, unknown>;
    expect(() => {
      mutable['questionCap'] = 99;
    }).toThrow(TypeError);
    expect(DEFAULT_LIMITS.questionCap).toBe(4);
  });
});
