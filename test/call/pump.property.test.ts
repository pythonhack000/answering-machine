// Property tests of the response pump (P50, design 5.4, 13.3): PW-1, PW-3, PW-6 and PW-18.
//
// A line "finishes" here the way the reducer finishes it on `line_finished`: `lineActive` goes
// false and `pump` runs again. `drive` repeats that until no line is active, so a whole response
// is executed and every command it produces is collected in order.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applyResponse, pump } from '../../src/call/model/pump';
import type { Cmd, Model } from '../../src/call/model/types';
import type { DecodedResponse, WireAction, WireSay } from '../../src/call/protocol/wire';
import { t, tryRenderSay } from '../../src/shared/i18n/index';
import { RUNS } from '../core/helpers/fc-runs';
import { arbAction, arbLang, arbReadback, arbResponse, arbStyle } from './helpers/arbitraries';
import { liveModel, liveOf } from './helpers/model-fixtures';

type TemplateSay = Extract<WireSay, { readonly kind: 'template' }>;
type ReadbackAction = Extract<WireAction, { readonly tag: 'readback' }>;

interface Driven {
  readonly model: Model;
  readonly cmds: readonly Cmd[];
}

// More than MAX_ACTIONS (16), so a response of only lines always runs to the end.
const MAX_STEPS = 40;

/** Applies a response to a calm live model, then finishes every line until none is active. */
function drive(response: DecodedResponse): Driven {
  const start = liveModel();
  const first = applyResponse(start, liveOf(start), response, 'event', null);
  let model = first.model;
  const cmds: Cmd[] = [...first.cmds];
  for (let i = 0; i < MAX_STEPS; i += 1) {
    if (model.stage.tag !== 'live' || !model.stage.live.lineActive) break;
    const live = model.stage.live;
    const next: Model = { ...model, stage: { tag: 'live', live: { ...live, lineActive: false } } };
    const out = pump(next, liveOf(next));
    model = out.model;
    cmds.push(...out.cmds);
  }
  return { model, cmds };
}

const respOf = (actions: readonly WireAction[], ended = false): DecodedResponse => ({
  seq: 2,
  serverNowMs: 1_000_000,
  ended,
  endKind: ended ? 'done' : null,
  retryAfterSec: null,
  actions,
});

/** What the caller should see and hear, in order, for one action. Skipped actions give nothing. */
function expectedEvents(actions: readonly WireAction[]): string[] {
  const out: string[] = [];
  for (const a of actions) {
    if (a.tag === 'speak') {
      // An `unknown` say is never rendered, so it adds no event. `tryRenderSay` takes a `SpeakSpec`.
      if (a.say.kind === 'unknown') continue;
      const text = tryRenderSay(a.say, a.say.lang, 'default');
      if (text !== null) out.push(`line:${text}`);
    } else if (a.tag === 'readback') {
      out.push(`line:${t(a.lang, 'readback').split('{digits}').join(a.spoken)}`);
    } else if (a.tag === 'listen') {
      out.push('beep');
    }
  }
  return out;
}

function observedEvents(cmds: readonly Cmd[]): string[] {
  return cmds.flatMap((c): string[] => {
    if (c.tag === 'show_line') return [`line:${c.line.text}`];
    if (c.tag === 'sound' && c.name === 'beep') return ['beep'];
    return [];
  });
}

describe('PW-1: executed effects follow the order of the actions', () => {
  it('shows lines and beeps in the order of the actions, for arbitrary responses', () => {
    fc.assert(
      fc.property(arbResponse, (response) => {
        const { cmds } = drive(response);
        expect(observedEvents(cmds)).toEqual(expectedEvents(response.actions));
      }),
      { numRuns: RUNS },
    );
  });

  it('consumes the queue as a suffix of the actions and opens the keypad control only after show_keypad ran', () => {
    fc.assert(
      fc.property(fc.array(arbAction, { maxLength: 16 }), (actions) => {
        const response = respOf(actions);
        const start = liveModel();
        const first = applyResponse(start, liveOf(start), response, 'event', null);
        let model = first.model;
        for (let i = 0; i < MAX_STEPS; i += 1) {
          const live = liveOf(model);
          const consumed = actions.length - live.queue.length;
          expect(live.queue).toEqual(actions.slice(consumed));
          expect(live.typeNumberVisible).toBe(actions.slice(0, consumed).some((a) => a.tag === 'show_keypad'));
          if (!live.lineActive) break;
          const next: Model = { ...model, stage: { tag: 'live', live: { ...live, lineActive: false } } };
          model = pump(next, liveOf(next)).model;
        }
        expect(liveOf(model).queue).toEqual([]);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('PW-3: speech_done is sent iff the response is not ended and its last raw action is speak or readback', () => {
  it('holds for arbitrary responses, with the raw list taken before unknown lines are skipped', () => {
    fc.assert(
      fc.property(arbResponse, (response) => {
        const { cmds } = drive(response);
        const speechDone = cmds.filter((c) => c.tag === 'api_event' && c.event.tag === 'speech_done');
        const last = response.actions.at(-1);
        const due = !response.ended && last !== undefined && (last.tag === 'speak' || last.tag === 'readback');
        expect(speechDone).toHaveLength(due ? 1 : 0);
      }),
      { numRuns: RUNS },
    );
  });

  it('sends it with the seq of the response it answers', () => {
    fc.assert(
      fc.property(arbResponse, (response) => {
        const { cmds } = drive(response);
        for (const c of cmds) {
          if (c.tag === 'api_event') expect(c.seq).toBe(response.seq);
        }
      }),
      { numRuns: RUNS },
    );
  });
});

// Template keys that the table does not hold. The filter asks the renderer itself, so the
// generator stays right when keys are added.
const arbUnknownKey: fc.Arbitrary<TemplateSay['key']> = fc
  .oneof(
    fc.string({ maxLength: 20 }),
    fc.constantFrom('__proto__', 'constructor', 'toString', 'hasOwnProperty', 'stall_12', 'stall_-1', 'GREETING', ''),
  )
  .filter((k) => tryRenderSay({ kind: 'template', key: k as TemplateSay['key'], lang: 'en' }, 'en', 'default') === null)
  .map((k) => k as TemplateSay['key']);

const arbSkipped: fc.Arbitrary<WireAction> = fc.oneof(
  fc.constant<WireAction>({ tag: 'unknown' }),
  arbStyle.map((style): WireAction => ({ tag: 'speak', say: { kind: 'unknown' }, style })),
  fc
    .record({ key: arbUnknownKey, lang: arbLang, style: arbStyle })
    .map(({ key, lang, style }): WireAction => ({ tag: 'speak', say: { kind: 'template', key, lang }, style })),
  fc
    .record({
      index: fc.oneof(fc.integer({ min: -50, max: -1 }), fc.integer({ min: 12, max: 1000 })),
      lang: arbLang,
      style: arbStyle,
    })
    .map(({ index, lang, style }): WireAction => ({ tag: 'speak', say: { kind: 'stall', index, lang }, style })),
);

describe('PW-6: unknown tags and keys never leave a pending line', () => {
  it('completes in one pass with no line, no queue and no show_line when every action is skipped', () => {
    fc.assert(
      fc.property(fc.array(arbSkipped, { maxLength: 16 }), fc.boolean(), (actions, ended) => {
        const { model, cmds } = drive(respOf(actions, ended));
        expect(cmds.some((c) => c.tag === 'show_line')).toBe(false);
        if (model.stage.tag === 'live') {
          const live = model.stage.live;
          expect(live.lineActive).toBe(false);
          expect(live.queue).toEqual([]);
          expect(live.line).toBeNull();
        } else {
          expect(model.stage.tag).toBe('ended');
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('skips them among real actions and still ends with no line active and an empty queue', () => {
    fc.assert(
      fc.property(fc.array(fc.oneof(arbSkipped, arbAction), { maxLength: 16 }), fc.boolean(), (actions, ended) => {
        const { model } = drive(respOf(actions, ended));
        if (model.stage.tag === 'live') {
          expect(model.stage.live.lineActive).toBe(false);
          expect(model.stage.live.queue).toEqual([]);
        } else {
          expect(model.stage.tag).toBe('ended');
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('does not use up a line id on a skipped action', () => {
    fc.assert(
      fc.property(fc.array(arbSkipped, { maxLength: 16 }), (actions) => {
        const start = liveModel({}, { nextLineId: 7 });
        const out = applyResponse(start, liveOf(start), respOf(actions), 'event', null);
        expect(out.model.nextLineId).toBe(7);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('PW-18: a readback shows the number and the sentence it was given', () => {
  const check = (action: ReadbackAction): void => {
    const start = liveModel();
    const out = applyResponse(start, liveOf(start), respOf([action]), 'event', null);
    const live = liveOf(out.model);
    expect(live.readback).toEqual({ display: action.display, spoken: action.spoken });
    expect(live.lastReadback).toBe(action.display);
    expect(live.line?.lang).toBe(action.lang);
    expect(live.line?.text).toBe(t(action.lang, 'readback').split('{digits}').join(action.spoken));
    const shown = out.cmds.flatMap((c) => (c.tag === 'show_line' ? [c.line.text] : []));
    expect(shown).toEqual([live.line?.text]);
  };

  it('holds for arbitrary read-back actions', () => {
    fc.assert(
      fc.property(arbReadback, (action) => {
        check(action);
      }),
      { numRuns: RUNS },
    );
  });

  it('holds for arbitrary spoken and display strings, including "$" patterns and a "{digits}" inside spoken', () => {
    const arbText = fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.constantFrom('$&', "$'", '$`', '$1', '$$', '{digits}', 'plus {digits}', '<b>x</b>', '\u0000'),
    );
    fc.assert(
      fc.property(arbText, arbText, arbLang, (spoken, display, lang) => {
        check({ tag: 'readback', number: '+992900000000', spoken, display, chunks: ['992', '900', '000', '000'], lang });
      }),
      { numRuns: RUNS },
    );
  });
});
