import { describe, expect, it } from 'vitest';
import { endScreenFor, finishCall } from '../../src/call/model/end';
import type { EndScreen, Live, Model, ShownLine } from '../../src/call/model/types';
import type { EndKind } from '../../src/shared/api';
import { liveModel, liveOf } from './helpers/model-fixtures';

const CLOSING: ShownLine = { id: 4, text: 'Message recorded. Goodbye.', lang: 'en', style: 'normal', clip: false };
const NOT_TAKING: ShownLine = { id: 1, text: 'This line is not taking calls.', lang: 'en', style: 'normal', clip: false };

const ALL_KINDS: readonly EndKind[] = ['done', 'not_taking_calls', 'out_of_tape', 'rate_limited'];

/** Runs `finishCall` on a live model and returns the pieces a test looks at. */
function finish(live: Partial<Live>, endKind: EndKind, model: Partial<Omit<Model, 'stage'>> = {}) {
  const before = liveModel(live, model);
  const out = finishCall(before, liveOf(before), endKind);
  return { before, ...out };
}

function endedStage(m: Model) {
  if (m.stage.tag !== 'ended') throw new Error(`expected ended stage, got ${m.stage.tag}`);
  return m.stage;
}

describe('endScreenFor: kind mapping', () => {
  it('done maps to done', () => {
    expect(endScreenFor('done', null)).toEqual({ kind: 'done' });
  });

  it('not_taking_calls maps to not_taking_calls', () => {
    expect(endScreenFor('not_taking_calls', null)).toEqual({ kind: 'not_taking_calls' });
  });

  it('out_of_tape maps to out_of_tape', () => {
    expect(endScreenFor('out_of_tape', null)).toEqual({ kind: 'out_of_tape' });
  });

  it('rate_limited maps to rate_limited', () => {
    expect(endScreenFor('rate_limited', null).kind).toBe('rate_limited');
  });

  it.each(['done', 'not_taking_calls', 'out_of_tape'] as const)(
    '%s ignores retryAfterSec and carries no wait',
    (kind) => {
      expect(endScreenFor(kind, 120)).toEqual({ kind });
    },
  );
});

describe('endScreenFor: waitMin for rate_limited', () => {
  it('is whole minutes rounded up from retryAfterSec', () => {
    expect(endScreenFor('rate_limited', 120)).toEqual({ kind: 'rate_limited', waitMin: 2 });
    expect(endScreenFor('rate_limited', 61)).toEqual({ kind: 'rate_limited', waitMin: 2 });
    expect(endScreenFor('rate_limited', 60)).toEqual({ kind: 'rate_limited', waitMin: 1 });
    expect(endScreenFor('rate_limited', 1)).toEqual({ kind: 'rate_limited', waitMin: 1 });
  });

  it('accepts exactly 3 600 s, which is 60 minutes', () => {
    expect(endScreenFor('rate_limited', 3600)).toEqual({ kind: 'rate_limited', waitMin: 60 });
  });

  it('is null above 3 600 s', () => {
    expect(endScreenFor('rate_limited', 3601)).toEqual({ kind: 'rate_limited', waitMin: null });
    expect(endScreenFor('rate_limited', 86_400)).toEqual({ kind: 'rate_limited', waitMin: null });
  });

  it('is null when retryAfterSec is absent', () => {
    expect(endScreenFor('rate_limited', null)).toEqual({ kind: 'rate_limited', waitMin: null });
  });

  it('is null for a negative or non-finite retryAfterSec', () => {
    expect(endScreenFor('rate_limited', -5)).toEqual({ kind: 'rate_limited', waitMin: null });
    expect(endScreenFor('rate_limited', Number.NaN)).toEqual({ kind: 'rate_limited', waitMin: null });
    expect(endScreenFor('rate_limited', Number.POSITIVE_INFINITY)).toEqual({
      kind: 'rate_limited',
      waitMin: null,
    });
  });
});

describe('finishCall: the end screen', () => {
  it.each([
    ['done', { kind: 'done' }],
    ['not_taking_calls', { kind: 'not_taking_calls' }],
    ['out_of_tape', { kind: 'out_of_tape' }],
  ] as const)('%s ends on the matching screen', (endKind, expected) => {
    const { model } = finish({}, endKind);
    expect(endedStage(model).end).toEqual(expected);
  });

  it('rate_limited takes waitMin from the live retryAfterSec', () => {
    const { model } = finish({ retryAfterSec: 300 }, 'rate_limited');
    expect(endedStage(model).end).toEqual({ kind: 'rate_limited', waitMin: 5 });
  });

  it('rate_limited has waitMin null above 3 600 s', () => {
    const { model } = finish({ retryAfterSec: 7200 }, 'rate_limited');
    expect(endedStage(model).end).toEqual({ kind: 'rate_limited', waitMin: null });
  });

  it('rate_limited has waitMin null when retryAfterSec is absent', () => {
    const { model } = finish({ retryAfterSec: null }, 'rate_limited');
    expect(endedStage(model).end).toEqual({ kind: 'rate_limited', waitMin: null });
  });

  it('agrees with endScreenFor for every kind', () => {
    for (const kind of ALL_KINDS) {
      const expected: EndScreen = endScreenFor(kind, 180);
      const { model } = finish({ retryAfterSec: 180 }, kind);
      expect(endedStage(model).end).toEqual(expected);
    }
  });
});

describe('finishCall: what survives', () => {
  it('keeps the last machine line for the end screen', () => {
    const { model } = finish({ line: CLOSING }, 'done');
    expect(endedStage(model).line).toEqual(CLOSING);
  });

  it('keeps the not_taking_calls line', () => {
    const { model } = finish({ line: NOT_TAKING }, 'not_taking_calls');
    expect(endedStage(model).line).toEqual(NOT_TAKING);
  });

  it('has a null line when the response had none', () => {
    const { model } = finish({ line: null }, 'out_of_tape');
    expect(endedStage(model).line).toBeNull();
  });

  it('takes number from confirmedDisplay', () => {
    const { model } = finish({ line: CLOSING, confirmedDisplay: '+992 900 000 000' }, 'done');
    expect(endedStage(model).number).toBe('+992 900 000 000');
  });

  it('does not take number from lastReadback when the number was not confirmed', () => {
    const { model } = finish({ lastReadback: '+992 900 000 000', confirmedDisplay: null }, 'done');
    expect(endedStage(model).number).toBeNull();
  });

  it('has a null number when nothing was confirmed', () => {
    const { model } = finish({}, 'done');
    expect(endedStage(model).number).toBeNull();
  });

  it('does not use the keypad value as the number', () => {
    const { model } = finish({ keypad: { open: true, value: '+992900000001', invalid: false } }, 'done');
    expect(endedStage(model).number).toBeNull();
  });

  it('starts with no hangup tail', () => {
    const { model } = finish({}, 'done');
    expect(endedStage(model).tail).toBeNull();
  });

  it('leaves the language, page, motion flag and line counter unchanged', () => {
    const { before, model } = finish(
      { line: CLOSING },
      'done',
      { pickedLang: 'ru', chromeLang: 'tg', page: 'page100', reducedMotion: true, nextLineId: 9 },
    );
    expect(model.pickedLang).toBe(before.pickedLang);
    expect(model.chromeLang).toBe(before.chromeLang);
    expect(model.page).toBe(before.page);
    expect(model.reducedMotion).toBe(before.reducedMotion);
    expect(model.nextLineId).toBe(before.nextLineId);
  });

  it('does not change the input model', () => {
    const before = liveModel({ line: CLOSING, confirmedDisplay: '+992 900 000 000' });
    const snapshot = JSON.stringify(before);
    finishCall(before, liveOf(before), 'done');
    expect(JSON.stringify(before)).toBe(snapshot);
  });

  it('survives a JSON round trip', () => {
    const { model } = finish({ line: CLOSING, confirmedDisplay: '+992 900 000 000' }, 'done');
    expect(JSON.parse(JSON.stringify(model))).toEqual(model);
  });
});

describe('finishCall: commands', () => {
  it.each(ALL_KINDS)('%s emits release_mic exactly once and nothing else', (kind) => {
    const { cmds } = finish({ line: CLOSING, retryAfterSec: 60 }, kind);
    expect(cmds).toEqual([{ tag: 'release_mic' }]);
  });

  it('emits no request command', () => {
    for (const kind of ALL_KINDS) {
      const { cmds } = finish({}, kind);
      expect(cmds.some((c) => c.tag.startsWith('api_') || c.tag === 'beacon_hangup')).toBe(false);
    }
  });
});
