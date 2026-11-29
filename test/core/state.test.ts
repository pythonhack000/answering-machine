import { describe, expect, it } from 'vitest';
import { initialState } from '../../src/core/machine/state';
import type { Lang } from '../../src/core/types';

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

describe('initialState', () => {
  it('starts in the idle tag', () => {
    expect(initialState('en', false).tag).toBe('idle');
  });

  it('keeps the call language', () => {
    for (const lang of LANGS) {
      expect(initialState(lang, false).data.lang).toBe(lang);
    }
  });

  it('keeps the quiet-hours flag', () => {
    expect(initialState('en', true).data.quietHours).toBe(true);
    expect(initialState('en', false).data.quietHours).toBe(false);
  });

  it('has zero counters', () => {
    const { data } = initialState('en', false);
    expect(data.questionsAsked).toBe(0);
    expect(data.audioMs).toBe(0);
    expect(data.callerTurns).toBe(0);
    expect(data.silenceInTurn).toBe(0);
    expect(data.invalidInTurn).toBe(0);
    expect(data.numberParseFailures).toBe(0);
    expect(data.readbackRetries).toBe(0);
    expect(data.hauntMs).toBe(0);
  });

  it('has empty arrays', () => {
    const { data } = initialState('en', false);
    expect(data.fallbacksUsed).toEqual([]);
    expect(data.flags).toEqual([]);
  });

  it('has null numbers and no refusal', () => {
    const { data } = initialState('en', false);
    expect(data.typedNumber).toBeNull();
    expect(data.heardNumber).toBeNull();
    expect(data.confirmedNumber).toBeNull();
    expect(data.numberRefused).toBe(false);
  });

  it('has every said flag false', () => {
    const { data } = initialState('en', false);
    expect(data.said).toEqual({
      notSecrets: false,
      emergency: false,
      heardBefore: false,
      snoozed: false,
    });
  });

  it('has every Haunt and classify flag false', () => {
    const { data } = initialState('en', false);
    expect(data.classifyEmitted).toBe(false);
    expect(data.hauntDropped).toBe(false);
    expect(data.hauntEntered).toBe(false);
    expect(data.aiOff).toBe(false);
  });

  it('survives a JSON round trip unchanged', () => {
    for (const lang of LANGS) {
      for (const quiet of [false, true]) {
        const state = initialState(lang, quiet);
        expect(JSON.parse(JSON.stringify(state))).toEqual(state);
      }
    }
  });

  it('has no undefined values', () => {
    const state = initialState('ru', true);
    expect(JSON.stringify(state)).not.toContain('undefined');
    expect(Object.values(state.data).every((v) => v !== undefined)).toBe(true);
  });

  it('returns equal values on repeated calls', () => {
    expect(initialState('tg', false)).toEqual(initialState('tg', false));
  });
});
