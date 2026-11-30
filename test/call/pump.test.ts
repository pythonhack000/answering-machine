// Tests of the response pump (P49, design 5.4). One test per row of the action table, then the
// drain steps 1 to 6. The functions follow the shape of `finishCall`: they take the model and its
// live part and return `{ model, cmds }`.
//
// A line "finishes" in these tests by setting `lineActive` to false and calling `pump` again,
// which is what the reducer does on `line_finished`.

import { describe, expect, it } from 'vitest';
import { renderReadbackSentence } from '../../src/core';
import { applyResponse, pump } from '../../src/call/model/pump';
import type { CallerEvent, Cmd, InFlight, Live, Model } from '../../src/call/model/types';
import type { DecodedResponse, WireAction } from '../../src/call/protocol/wire';
import { t } from '../../src/shared/i18n/index';
import {
  cmdTags,
  endedResp,
  listenResp,
  liveModel,
  liveOf,
  readbackResp,
  speakResp,
} from './helpers/model-fixtures';

interface Out {
  readonly model: Model;
  readonly cmds: readonly Cmd[];
}

const TOKEN = 'tok-test-0001';

/** Applies a response to a live model built from the overrides. */
function apply(
  response: DecodedResponse,
  live: Partial<Live> = {},
  opts: { readonly req?: 'turn' | 'event' | 'tick'; readonly event?: CallerEvent | null; readonly model?: Partial<Omit<Model, 'stage'>> } = {},
): Out {
  const m = liveModel(live, opts.model ?? {});
  return applyResponse(m, liveOf(m), response, opts.req ?? 'event', opts.event ?? null);
}

/** The reducer's `line_finished`: the line is over, run the pump again. */
function finishLine(m: Model): Out {
  const live = liveOf(m);
  const next: Model = { ...m, stage: { tag: 'live', live: { ...live, lineActive: false } } };
  return pump(next, liveOf(next));
}

const showLines = (cmds: readonly Cmd[]) =>
  cmds.flatMap((c) => (c.tag === 'show_line' ? [c.line] : []));

const speakAction = (key: string, o: { lang?: 'en' | 'ru' | 'tg'; style?: 'normal' | 'possessed' } = {}): WireAction =>
  ({
    tag: 'speak',
    say: { kind: 'template', key, lang: o.lang ?? 'en' },
    style: o.style ?? 'normal',
  }) as WireAction;

function resp(actions: readonly WireAction[], seq = 2): DecodedResponse {
  return { ...listenResp({ seq }), actions };
}

describe('applyResponse: start of every response (steps 1 to 4)', () => {
  it('clears inFlight, takes the new seq and keeps the token', () => {
    const inFlight: InFlight = { kind: 'turn', event: null };
    const out = apply(listenResp({ seq: 9 }), { inFlight });
    const live = liveOf(out.model);
    expect(live.inFlight).toBeNull();
    expect(live.wire).toEqual({ token: TOKEN, seq: 9 });
  });

  it('sets respEnded from endKind and keeps retryAfterSec', () => {
    const out = apply(endedResp('rate_limited', { retryAfterSec: 120, actions: [speakAction('closing')] }));
    const live = liveOf(out.model);
    expect(live.respEnded).toBe('rate_limited');
    expect(live.retryAfterSec).toBe(120);
  });

  it('sets responseHadListen and digitsResponse from the response and the event', () => {
    const digits: CallerEvent = { tag: 'digits_typed', digits: '+992900000000' };
    const out = apply(speakResp('ask_more', { then: [{ tag: 'listen' }] }), {}, { event: digits });
    const live = liveOf(out.model);
    expect(live.responseHadListen).toBe(true);
    expect(live.digitsResponse).toBe(true);
    const other = apply(speakResp('ask_more'), {}, { event: { tag: 'speech_done' } });
    expect(liveOf(other.model).responseHadListen).toBe(false);
    expect(liveOf(other.model).digitsResponse).toBe(false);
  });

  it('sets talk to off before the pump runs', () => {
    const out = apply(speakResp('ask_who'), { talk: 'ready' });
    expect(liveOf(out.model).talk).toBe('off');
  });
});

describe('pump row: speak', () => {
  it('renders the text, shows the line and waits for line_finished', () => {
    const out = apply(speakResp('ask_who', { then: [{ tag: 'listen' }] }));
    const live = liveOf(out.model);
    expect(live.lineActive).toBe(true);
    expect(live.line?.text).toBe(t('en', 'ask_who'));
    expect(cmdTags(out.cmds)).toEqual(['show_line']);
    // The listen after the speak has not run: no beep, talk still off, the action is still queued.
    expect(live.talk).toBe('off');
    expect(live.queue).toEqual([{ tag: 'listen' }]);
  });

  it('gives the line the next id and counts it', () => {
    const out = apply(speakResp('ask_who'), {}, { model: { nextLineId: 3 } });
    expect(liveOf(out.model).line?.id).toBe(3);
    expect(out.model.nextLineId).toBe(4);
  });

  it('uses say.lang for the text, the line lang and chromeLang', () => {
    const out = apply(speakResp('ask_who', { lang: 'ru' }), {}, { model: { pickedLang: 'en', chromeLang: 'en' } });
    expect(liveOf(out.model).line?.lang).toBe('ru');
    expect(liveOf(out.model).line?.text).toBe(t('ru', 'ask_who'));
    expect(out.model.chromeLang).toBe('ru');
    expect(out.model.pickedLang).toBe('en');
  });

  it('sets hauntWait from the style, both ways', () => {
    const possessed = apply(speakResp('ask_who', { style: 'possessed' }));
    expect(liveOf(possessed.model).hauntWait).toBe(true);
    expect(liveOf(possessed.model).line?.style).toBe('possessed');
    const normal = apply(speakResp('ask_who', { style: 'normal' }), { hauntWait: true });
    expect(liveOf(normal.model).hauntWait).toBe(false);
  });

  it('clears the hint', () => {
    const out = apply(speakResp('ask_who'), { hint: 'send_failed' });
    expect(liveOf(out.model).hint).toBeNull();
  });

  it('blocks until line_finished, then runs the next action', () => {
    const first = apply(speakResp('ask_who', { then: [{ tag: 'listen' }] }));
    const second = finishLine(first.model);
    const live = liveOf(second.model);
    expect(live.talk).toBe('arming');
    expect(cmdTags(second.cmds)).toEqual(['sound']);
    expect(live.queue).toEqual([]);
  });

  it('shows two speaks one after the other, with ids in order', () => {
    const out = apply(resp([speakAction('ask_who'), speakAction('ask_reason')]));
    expect(showLines(out.cmds).map((l) => l.text)).toEqual([t('en', 'ask_who')]);
    const next = finishLine(out.model);
    expect(showLines(next.cmds).map((l) => [l.id, l.text])).toEqual([[1, t('en', 'ask_reason')]]);
  });
});

describe('pump rows: unknown say and unknown action', () => {
  it('skips a speak whose say is unknown and goes on in the same pass', () => {
    const out = apply(
      resp([{ tag: 'speak', say: { kind: 'unknown' }, style: 'normal' }, { tag: 'listen' }]),
    );
    const live = liveOf(out.model);
    expect(showLines(out.cmds)).toEqual([]);
    expect(live.lineActive).toBe(false);
    expect(live.line).toBeNull();
    expect(live.talk).toBe('arming');
  });

  it('skips a speak whose template key is not in the table', () => {
    const out = apply(resp([speakAction('no_such_key'), { tag: 'listen' }]));
    expect(showLines(out.cmds)).toEqual([]);
    expect(liveOf(out.model).talk).toBe('arming');
  });

  it('skips a stall index out of range', () => {
    const stall: WireAction = { tag: 'speak', say: { kind: 'stall', index: 99, lang: 'en' }, style: 'possessed' };
    const out = apply(resp([stall, { tag: 'listen' }]));
    expect(showLines(out.cmds)).toEqual([]);
    expect(liveOf(out.model).hauntWait).toBe(false);
  });

  it('skips an unknown action and goes on', () => {
    const out = apply(resp([{ tag: 'unknown' }, speakAction('ask_who')]));
    expect(showLines(out.cmds).map((l) => l.text)).toEqual([t('en', 'ask_who')]);
  });

  it('does not take a line id for a skipped line', () => {
    const out = apply(resp([speakAction('no_such_key'), speakAction('ask_who')]), {}, { model: { nextLineId: 5 } });
    expect(liveOf(out.model).line?.id).toBe(5);
    expect(out.model.nextLineId).toBe(6);
  });

  it('still owes speech_done when the last raw action is a skipped speak', () => {
    const out = apply(resp([{ tag: 'speak', say: { kind: 'unknown' }, style: 'normal' }]));
    const live = liveOf(out.model);
    expect(live.inFlight).toEqual({ kind: 'event', event: { tag: 'speech_done' } });
    expect(out.cmds).toEqual([{ tag: 'api_event', kind: 'event', token: TOKEN, seq: 2, event: { tag: 'speech_done' } }]);
  });
});

describe('pump row: speak sets the clip flag', () => {
  const clipOf = (r: DecodedResponse, model: Partial<Omit<Model, 'stage'>> = {}): boolean | undefined =>
    liveOf(apply(r, {}, { model }).model).line?.clip;

  it('is true for the greeting, lang tg, on a page with greetingClip', () => {
    expect(clipOf(speakResp('greeting', { lang: 'tg' }))).toBe(true);
  });

  it('is false for the greeting in en and ru', () => {
    expect(clipOf(speakResp('greeting', { lang: 'en' }))).toBe(false);
    expect(clipOf(speakResp('greeting', { lang: 'ru' }))).toBe(false);
  });

  it('is false for another template in tg', () => {
    expect(clipOf(speakResp('ask_who', { lang: 'tg' }))).toBe(false);
  });

  it('is false for the greeting in tg on a page without greetingClip', () => {
    expect(clipOf(speakResp('greeting', { lang: 'tg' }), { page: 'page100' })).toBe(false);
  });

  it('is false for a stall line in tg', () => {
    const stall: WireAction = { tag: 'speak', say: { kind: 'stall', index: 0, lang: 'tg' }, style: 'possessed' };
    expect(clipOf(resp([stall]))).toBe(false);
  });

  it('is false for generated text in tg', () => {
    const gen: WireAction = { tag: 'speak', say: { kind: 'generated', text: 'Салом', lang: 'tg' }, style: 'normal' };
    expect(clipOf(resp([gen]))).toBe(false);
  });
});

describe('pump row: speak of closing and readback_retry', () => {
  it('sets confirmedDisplay from lastReadback when closing follows a read-back', () => {
    const out = apply(endedResp('done'), { lastReadback: '+992 900 000 000' });
    expect(liveOf(out.model).confirmedDisplay).toBe('+992 900 000 000');
  });

  it('leaves confirmedDisplay null when there was no read-back', () => {
    const out = apply(endedResp('done'), { lastReadback: null });
    expect(liveOf(out.model).confirmedDisplay).toBeNull();
  });

  it('does not set confirmedDisplay for another template', () => {
    const out = apply(speakResp('ask_more'), { lastReadback: '+992 900 000 000' });
    expect(liveOf(out.model).confirmedDisplay).toBeNull();
  });

  it('readback_retry clears lastReadback and confirmedDisplay', () => {
    const out = apply(speakResp('readback_retry'), {
      lastReadback: '+992 900 000 000',
      confirmedDisplay: '+992 900 000 000',
    });
    const live = liveOf(out.model);
    expect(live.lastReadback).toBeNull();
    expect(live.confirmedDisplay).toBeNull();
  });
});

describe('pump row: listen', () => {
  it('sets talk to arming and emits sound beep', () => {
    const out = apply(listenResp());
    expect(liveOf(out.model).talk).toBe('arming');
    expect(out.cmds).toEqual([{ tag: 'sound', name: 'beep' }]);
  });

  it('does not stop the pump: the next action runs in the same pass', () => {
    const out = apply(resp([{ tag: 'listen' }, speakAction('ask_who')]));
    expect(cmdTags(out.cmds)).toEqual(['sound', 'show_line']);
  });
});

describe('pump row: show_keypad', () => {
  it('without a listen opens the keypad and shows the type-number control', () => {
    const out = apply(resp([speakAction('ask_number'), { tag: 'show_keypad' }]));
    const done = finishLine(out.model);
    const live = liveOf(done.model);
    expect(live.typeNumberVisible).toBe(true);
    expect(live.keypad).toEqual({ open: true, value: '', invalid: false });
  });

  it('with a listen only shows the type-number control and leaves the keypad closed', () => {
    const out = apply(resp([speakAction('ask_number'), { tag: 'listen' }, { tag: 'show_keypad' }]));
    const done = finishLine(out.model);
    const live = liveOf(done.model);
    expect(live.responseHadListen).toBe(true);
    expect(live.typeNumberVisible).toBe(true);
    expect(live.keypad.open).toBe(false);
    expect(live.talk).toBe('arming');
  });

  it('emits no command of its own', () => {
    const out = apply(resp([{ tag: 'show_keypad' }]));
    expect(out.cmds).toEqual([]);
  });
});

describe('pump row: readback', () => {
  it('sets readback and lastReadback, shows the sentence and closes the keypad', () => {
    const out = apply(readbackResp({ digits: '992900000000' }), {
      keypad: { open: true, value: '+99', invalid: true },
      typeNumberVisible: true,
    });
    const live = liveOf(out.model);
    const rb = { spoken: 'plus 9 9 2 9 0 0 0 0 0 0 0 0', display: '+992 900 000 000', chunks: ['992', '900', '000', '000'] };
    expect(live.readback).toEqual({ display: rb.display, spoken: rb.spoken });
    expect(live.lastReadback).toBe(rb.display);
    expect(live.keypad).toEqual({ open: false, value: '', invalid: false });
    expect(live.lineActive).toBe(true);
    expect(live.line).toMatchObject({ lang: 'en', style: 'normal', clip: false });
    expect(live.line?.text).toBe(renderReadbackSentence(t('en', 'readback'), rb));
    expect(cmdTags(out.cmds)).toEqual(['show_line']);
  });

  it('uses the language of the action for the sentence and the line', () => {
    const out = apply(readbackResp({ lang: 'ru' }));
    expect(liveOf(out.model).line?.lang).toBe('ru');
    expect(liveOf(out.model).line?.text.startsWith(t('ru', 'readback').split('{digits}')[0] ?? '')).toBe(true);
  });

  it('blocks until line_finished', () => {
    const out = apply(resp([...readbackResp().actions, { tag: 'listen' }]));
    expect(liveOf(out.model).talk).toBe('off');
    const next = finishLine(out.model);
    expect(liveOf(next.model).talk).toBe('arming');
  });
});

describe('drain step 1: an ended response finishes after the last line', () => {
  it('stays live while the closing line is active, with no release_mic yet', () => {
    const out = apply(endedResp('done'));
    expect(out.model.stage.tag).toBe('live');
    expect(cmdTags(out.cmds)).toEqual(['show_line']);
  });

  it('moves to ended when the last line finishes and emits release_mic once', () => {
    const out = apply(endedResp('done'), { lastReadback: '+992 900 000 000' });
    const done = finishLine(out.model);
    expect(done.model.stage).toMatchObject({
      tag: 'ended',
      end: { kind: 'done' },
      number: '+992 900 000 000',
    });
    if (done.model.stage.tag === 'ended') expect(done.model.stage.line?.text).toBe(t('en', 'closing'));
    expect(done.cmds.filter((c) => c.tag === 'release_mic')).toHaveLength(1);
  });

  it('finishes at once when the ended response has no lines', () => {
    const out = apply(endedResp('not_taking_calls', { actions: [] }));
    expect(out.model.stage).toMatchObject({ tag: 'ended', end: { kind: 'not_taking_calls' } });
    expect(cmdTags(out.cmds)).toEqual(['release_mic']);
  });

  it('keeps the wait minutes of a rate_limited end', () => {
    const out = apply(endedResp('rate_limited', { retryAfterSec: 300, actions: [] }));
    expect(out.model.stage).toMatchObject({ tag: 'ended', end: { kind: 'rate_limited', waitMin: 5 } });
  });

  it('sends no speech_done on an ended response', () => {
    const out = apply(endedResp('done'));
    const done = finishLine(out.model);
    expect(done.cmds.some((c) => c.tag === 'api_event')).toBe(false);
  });
});

describe('drain step 2: speech_done is due after speak or readback only', () => {
  it('is sent after a response that ends in a speak', () => {
    const out = apply(speakResp('ask_who'), { wire: { token: TOKEN, seq: 1 } });
    const done = finishLine(out.model);
    expect(done.cmds).toEqual([
      { tag: 'api_event', kind: 'event', token: TOKEN, seq: 2, event: { tag: 'speech_done' } },
    ]);
    expect(liveOf(done.model).inFlight).toEqual({ kind: 'event', event: { tag: 'speech_done' } });
    expect(liveOf(done.model).speechDoneDue).toBe(false);
  });

  it('is sent after a response that ends in a readback, and the read-back stays on screen', () => {
    const out = apply(readbackResp({ seq: 6 }));
    const done = finishLine(out.model);
    expect(done.cmds).toEqual([
      { tag: 'api_event', kind: 'event', token: TOKEN, seq: 6, event: { tag: 'speech_done' } },
    ]);
    expect(liveOf(done.model).readback).not.toBeNull();
  });

  it('is not sent after a response that ends in a listen', () => {
    const out = apply(speakResp('ask_who', { then: [{ tag: 'listen' }] }));
    const done = finishLine(out.model);
    expect(done.cmds.some((c) => c.tag === 'api_event')).toBe(false);
    expect(liveOf(done.model).inFlight).toBeNull();
  });

  it('is not sent after a response that ends in show_keypad', () => {
    const out = apply(resp([speakAction('ask_number'), { tag: 'show_keypad' }]));
    const done = finishLine(out.model);
    expect(done.cmds.some((c) => c.tag === 'api_event')).toBe(false);
  });

  it('takes precedence over a queued turn: one request at a time', () => {
    const out = apply(speakResp('ask_who'), { turnQueued: 1500 });
    const done = finishLine(out.model);
    expect(cmdTags(done.cmds)).toEqual(['api_event']);
  });
});

describe('drain step 3: typed digits stored for later', () => {
  const digits: CallerEvent = { tag: 'digits_typed', digits: '+992900000000' };
  const typedState = {
    keypad: { open: true, value: '+992900000000', invalid: false },
    typeNumberVisible: true,
    inFlight: { kind: 'event', event: digits } as InFlight,
  } satisfies Partial<Live>;

  it('closes the keypad and sets the number_noted hint', () => {
    const out = apply(resp([speakAction('ask_more'), { tag: 'listen' }], 4), typedState, { event: digits });
    const done = finishLine(out.model);
    const live = liveOf(done.model);
    expect(live.hint).toBe('number_noted');
    expect(live.keypad).toEqual({ open: false, value: '', invalid: false });
    expect(live.digitsResponse).toBe(false);
  });

  it('does not set the hint for a response to another event', () => {
    const out = apply(resp([speakAction('ask_more'), { tag: 'listen' }]), {}, { event: { tag: 'speech_done' } });
    const done = finishLine(out.model);
    expect(liveOf(done.model).hint).toBeNull();
  });

  it('does not set the hint when the response holds a readback', () => {
    const out = apply(resp([...readbackResp().actions, { tag: 'listen' }]), typedState, { event: digits });
    const done = finishLine(out.model);
    expect(liveOf(done.model).hint).toBeNull();
    expect(liveOf(done.model).readback).not.toBeNull();
  });
});

describe('drain step 4: typed digits rejected', () => {
  const digits: CallerEvent = { tag: 'digits_typed', digits: '+12' };

  it('reopens the keypad with invalid set', () => {
    const out = apply(
      resp([speakAction('number_invalid'), { tag: 'show_keypad' }]),
      { keypad: { open: false, value: '', invalid: false }, typeNumberVisible: true },
      { event: digits },
    );
    const done = finishLine(out.model);
    const live = liveOf(done.model);
    expect(live.keypad).toEqual({ open: true, value: '', invalid: true });
    expect(live.hint).toBeNull();
    expect(live.digitsResponse).toBe(false);
  });

  it('does not reopen the keypad on a response to another event', () => {
    const out = apply(resp([speakAction('number_invalid'), { tag: 'show_keypad' }]), {}, { event: { tag: 'refused_number' } });
    const done = finishLine(out.model);
    expect(liveOf(done.model).keypad.invalid).toBe(false);
  });
});

describe('drain step 5: a queued turn is sent with the new seq', () => {
  it('sends the turn after the last action, with the response seq and the stored audioMs', () => {
    const out = apply(
      resp(
        [{ tag: 'speak', say: { kind: 'stall', index: 0, lang: 'en' }, style: 'possessed' }, { tag: 'listen' }],
        7,
      ),
      { turnQueued: 2400, inFlight: { kind: 'tick', event: { tag: 'haunt_tick' } } },
      { req: 'tick', event: { tag: 'haunt_tick' } },
    );
    const done = finishLine(out.model);
    const live = liveOf(done.model);
    expect(done.cmds.filter((c) => c.tag === 'api_turn')).toEqual([
      { tag: 'api_turn', token: TOKEN, seq: 7, audioMs: 2400 },
    ]);
    expect(live.inFlight).toEqual({ kind: 'turn', event: null });
    expect(live.turnQueued).toBeNull();
    expect(live.talk).toBe('off');
  });

  it('sends nothing when no turn is queued', () => {
    const out = apply(listenResp());
    expect(out.cmds.some((c) => c.tag === 'api_turn')).toBe(false);
  });
});

describe('drain step 6: the read-back leaves with the next response that has none', () => {
  const shown = { display: '+992 900 000 000', spoken: 'plus nine nine two' };

  it('clears readback when the response held no readback', () => {
    const out = apply(listenResp(), { readback: shown, lastReadback: shown.display });
    expect(liveOf(out.model).readback).toBeNull();
    expect(liveOf(out.model).lastReadback).toBe(shown.display);
  });

  it('keeps readback while its line is still active', () => {
    const out = apply(speakResp('readback_retry'), { readback: shown });
    expect(liveOf(out.model).readback).toEqual(shown);
    const done = finishLine(out.model);
    expect(liveOf(done.model).readback).toBeNull();
  });
});
