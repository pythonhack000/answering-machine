// P31 (US-07.8, US-17.4, design 6.3). Red until P33 adds src/call/protocol/wire.ts.
// Bodies are built as plain unknown values, the way JSON.parse would give them, so the tests
// can send shapes that the wire types forbid.

import { describe, expect, it } from 'vitest';
import { MAX_ACTIONS } from '../../src/call/constants';
import { decodeResponse, parseRetryAfter } from '../../src/call/protocol/wire';

const MAX_TEXT = 300;

function goodEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 3,
    serverNowMs: 1_700_000_000_000,
    ended: false,
    endKind: null,
    retryAfterSec: null,
    actions: [
      { tag: 'speak', say: { kind: 'template', key: 'ask_who', lang: 'en' }, style: 'normal' },
      { tag: 'listen' },
    ],
    ...overrides,
  };
}

function goodStart(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return goodEvent({
    callToken: 'tok_AAAAAAAAAAAAAAAAAAAAAA',
    page: 'default',
    seq: 1,
    actions: [
      { tag: 'speak', say: { kind: 'template', key: 'greeting', lang: 'en' }, style: 'normal' },
      { tag: 'listen' },
    ],
    ...overrides,
  });
}

// The decoded value is read through plain records so the tests do not depend on how the
// implementation types its `unknown` action and `unknown` say.
function valueOf(body: unknown): Record<string, unknown> {
  const r = decodeResponse(body);
  if (!r.ok) throw new Error(`expected ok, got error ${String(r.error)}`);
  return r.value as unknown as Record<string, unknown>;
}

function actionsOf(body: unknown): Record<string, unknown>[] {
  const actions = valueOf(body)['actions'];
  if (!Array.isArray(actions)) throw new Error('actions is not an array');
  return actions as Record<string, unknown>[];
}

function sayOf(action: Record<string, unknown> | undefined): Record<string, unknown> {
  if (action === undefined) throw new Error('no action');
  return action['say'] as Record<string, unknown>;
}

describe('decodeResponse: good bodies', () => {
  it('accepts a good start response and keeps the token and page', () => {
    const v = valueOf(goodStart());
    expect(v['callToken']).toBe('tok_AAAAAAAAAAAAAAAAAAAAAA');
    expect(v['seq']).toBe(1);
    expect(v['ended']).toBe(false);
    expect(actionsOf(goodStart())).toHaveLength(2);
  });

  it('accepts a good event response and keeps the actions in order', () => {
    const v = valueOf(goodEvent());
    expect(v['seq']).toBe(3);
    expect(v['endKind']).toBeNull();
    const actions = actionsOf(goodEvent());
    expect(actions.map((a) => a['tag'])).toEqual(['speak', 'listen']);
    expect(sayOf(actions[0])).toEqual({ kind: 'template', key: 'ask_who', lang: 'en' });
    expect(actions[0]?.['style']).toBe('normal');
  });

  it('accepts every action tag the page knows, including readback and show_keypad', () => {
    const readback = {
      tag: 'readback',
      number: '+992900000000',
      spoken: 'plus nine nine two nine zero zero zero zero zero zero zero',
      display: '+992 90 000 0000',
      chunks: ['+992', '90', '000', '0000'],
      lang: 'en',
    };
    const actions = actionsOf(
      goodEvent({
        actions: [
          { tag: 'speak', say: { kind: 'stall', index: 4, lang: 'ru' }, style: 'possessed' },
          { tag: 'show_keypad' },
          readback,
        ],
      }),
    );
    expect(actions.map((a) => a['tag'])).toEqual(['speak', 'show_keypad', 'readback']);
    expect(actions[0]?.['style']).toBe('possessed');
    expect(actions[2]).toMatchObject({ display: '+992 90 000 0000', lang: 'en' });
  });

  it('accepts an ended response with each end kind and a retry-after', () => {
    for (const endKind of ['done', 'not_taking_calls', 'out_of_tape', 'rate_limited']) {
      const v = valueOf(goodEvent({ ended: true, endKind, retryAfterSec: endKind === 'done' ? null : 600 }));
      expect(v['ended']).toBe(true);
      expect(v['endKind']).toBe(endKind);
    }
  });

  it('accepts an empty action list', () => {
    expect(actionsOf(goodEvent({ actions: [] }))).toEqual([]);
  });
});

describe('decodeResponse: rejects bad shapes', () => {
  it('rejects a missing seq', () => {
    const body = goodEvent();
    delete body['seq'];
    expect(decodeResponse(body).ok).toBe(false);
  });

  it('rejects a seq that is not an integer', () => {
    for (const seq of ['3', 3.5, null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(decodeResponse(goodEvent({ seq })).ok).toBe(false);
    }
  });

  it('rejects a missing or non-boolean ended', () => {
    const missing = goodEvent();
    delete missing['ended'];
    expect(decodeResponse(missing).ok).toBe(false);
    for (const ended of ['true', 1, 0, null, {}]) {
      expect(decodeResponse(goodEvent({ ended })).ok).toBe(false);
    }
  });

  it('rejects missing or non-array actions', () => {
    const missing = goodEvent();
    delete missing['actions'];
    expect(decodeResponse(missing).ok).toBe(false);
    for (const actions of ['listen', 1, null, { length: 1 }, { 0: { tag: 'listen' } }]) {
      expect(decodeResponse(goodEvent({ actions })).ok).toBe(false);
    }
  });

  it('rejects bodies that are not objects', () => {
    for (const body of [null, undefined, 42, 'text', true, [], [goodEvent()]]) {
      expect(decodeResponse(body).ok).toBe(false);
    }
  });

  it('returns the bad_shape error', () => {
    const r = decodeResponse({});
    expect(r).toEqual({ ok: false, error: 'bad_shape' });
  });
});

describe('decodeResponse: unknown tags and kinds', () => {
  it('maps an unknown action tag to unknown and keeps its position', () => {
    const actions = actionsOf(
      goodEvent({
        actions: [
          { tag: 'speak', say: { kind: 'template', key: 'ask_who', lang: 'en' }, style: 'normal' },
          { tag: 'vibrate', ms: 200 },
          { tag: 'listen' },
        ],
      }),
    );
    expect(actions.map((a) => a['tag'])).toEqual(['speak', 'unknown', 'listen']);
  });

  it('maps a non-object action, a missing tag and a non-string tag to unknown', () => {
    const actions = actionsOf(goodEvent({ actions: [null, 7, 'listen', {}, { tag: 5 }, { tag: 'listen' }] }));
    expect(actions.map((a) => a['tag'])).toEqual(['unknown', 'unknown', 'unknown', 'unknown', 'unknown', 'listen']);
  });

  it('keeps nothing from an unknown action except its tag', () => {
    const actions = actionsOf(goodEvent({ actions: [{ tag: 'open_url', url: 'https://example.invalid/x' }] }));
    expect(actions).toEqual([{ tag: 'unknown' }]);
  });

  it('maps an unknown say.kind to kind unknown', () => {
    const actions = actionsOf(
      goodEvent({ actions: [{ tag: 'speak', say: { kind: 'song', text: 'la la', lang: 'en' }, style: 'normal' }] }),
    );
    expect(actions[0]?.['tag']).toBe('speak');
    expect(sayOf(actions[0])).toEqual({ kind: 'unknown' });
  });

  it('maps a speak action with a missing or non-object say to kind unknown', () => {
    for (const say of [undefined, null, 'greeting', 5, [], {}]) {
      const action: Record<string, unknown> = { tag: 'speak', style: 'normal' };
      if (say !== undefined) action['say'] = say;
      const actions = actionsOf(goodEvent({ actions: [action] }));
      expect(actions[0]?.['tag']).toBe('speak');
      expect(sayOf(actions[0])).toEqual({ kind: 'unknown' });
    }
  });

  it('keeps an unknown template key as data, for tryRenderSay to skip', () => {
    const actions = actionsOf(
      goodEvent({ actions: [{ tag: 'speak', say: { kind: 'template', key: 'from_the_future', lang: 'en' }, style: 'normal' }] }),
    );
    expect(sayOf(actions[0])).toMatchObject({ kind: 'template', lang: 'en' });
  });
});

describe('decodeResponse: bounds', () => {
  it('caps the number of actions at MAX_ACTIONS', () => {
    const many = Array.from({ length: MAX_ACTIONS + 10 }, () => ({ tag: 'listen' }));
    expect(actionsOf(goodEvent({ actions: many }))).toHaveLength(MAX_ACTIONS);
  });

  it('keeps exactly MAX_ACTIONS actions when given exactly that many', () => {
    const exact = Array.from({ length: MAX_ACTIONS }, () => ({ tag: 'show_keypad' }));
    expect(actionsOf(goodEvent({ actions: exact }))).toHaveLength(MAX_ACTIONS);
  });

  it('caps generated text at 300 characters', () => {
    const long = 'a'.repeat(5000);
    const actions = actionsOf(
      goodEvent({ actions: [{ tag: 'speak', say: { kind: 'generated', text: long, lang: 'en' }, style: 'normal' }] }),
    );
    const say = sayOf(actions[0]);
    expect(say['kind']).toBe('generated');
    expect(say['text']).toBe('a'.repeat(MAX_TEXT));
  });

  it('caps personal text at 300 characters', () => {
    const long = 'b'.repeat(MAX_TEXT + 1);
    const actions = actionsOf(
      goodEvent({ actions: [{ tag: 'speak', say: { kind: 'personal', text: long, lang: 'ru' }, style: 'normal' }] }),
    );
    const say = sayOf(actions[0]);
    expect(say['kind']).toBe('personal');
    expect(say['text']).toBe('b'.repeat(MAX_TEXT));
  });

  it('leaves text of exactly 300 characters unchanged', () => {
    const text = 'c'.repeat(MAX_TEXT);
    const actions = actionsOf(
      goodEvent({ actions: [{ tag: 'speak', say: { kind: 'generated', text, lang: 'en' }, style: 'normal' }] }),
    );
    expect(sayOf(actions[0])['text']).toBe(text);
  });

  it('strips control characters from generated and personal text', () => {
    const actions = actionsOf(
      goodEvent({
        actions: [
          { tag: 'speak', say: { kind: 'generated', text: 'Who\u0000 is\u0007 it?', lang: 'en' }, style: 'normal' },
        ],
      }),
    );
    expect(sayOf(actions[0])['text']).toBe('Who is it?');
  });

  it('maps generated or personal text that is not a string to kind unknown', () => {
    for (const kind of ['generated', 'personal']) {
      for (const text of [undefined, null, 5, {}, ['x']]) {
        const say: Record<string, unknown> = { kind, lang: 'en' };
        if (text !== undefined) say['text'] = text;
        const actions = actionsOf(goodEvent({ actions: [{ tag: 'speak', say, style: 'normal' }] }));
        expect(sayOf(actions[0])).toEqual({ kind: 'unknown' });
      }
    }
  });
});

describe('decodeResponse: hostile input', () => {
  it('survives __proto__ keys at the top level, in actions and in say, without polluting', () => {
    const body: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"seq":2,"serverNowMs":1,"ended":false,"endKind":null,' +
        '"retryAfterSec":null,"actions":[' +
        '{"__proto__":{"polluted":true},"tag":"listen"},' +
        '{"tag":"speak","style":"normal","say":{"__proto__":{"polluted":true},"kind":"template","key":"ask_who","lang":"en"}},' +
        '{"__proto__":{"tag":"listen"}}' +
        ']}',
    );
    const r = decodeResponse(body);
    expect(r.ok).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
    if (r.ok) {
      const v = r.value as unknown as Record<string, unknown>;
      expect(Object.prototype.hasOwnProperty.call(v, 'polluted')).toBe(false);
      const actions = v['actions'] as Record<string, unknown>[];
      expect(actions.map((a) => a['tag'])).toEqual(['listen', 'speak', 'unknown']);
      for (const a of actions) {
        expect(Object.prototype.hasOwnProperty.call(a, 'polluted')).toBe(false);
      }
    }
  });

  it('survives a huge action array and returns at most MAX_ACTIONS', () => {
    const huge = Array.from({ length: 200_000 }, () => ({ tag: 'listen' }));
    const actions = actionsOf(goodEvent({ actions: huge }));
    expect(actions.length).toBeLessThanOrEqual(MAX_ACTIONS);
  });

  it('survives a huge array of non-objects', () => {
    const huge = Array.from({ length: 200_000 }, () => null);
    const actions = actionsOf(goodEvent({ actions: huge }));
    expect(actions.length).toBeLessThanOrEqual(MAX_ACTIONS);
  });

  it('survives very long strings in fields it does not cap by name', () => {
    const long = 'z'.repeat(1_000_000);
    const actions = actionsOf(
      goodEvent({
        actions: [{ tag: 'readback', number: long, spoken: long, display: long, chunks: [long], lang: 'en' }],
      }),
    );
    expect(actions).toHaveLength(1);
  });

  it('does not throw on objects with throwing getters or on cyclic input', () => {
    const cyclic: Record<string, unknown> = goodEvent();
    cyclic['self'] = cyclic;
    expect(() => decodeResponse(cyclic)).not.toThrow();
    const trap = goodEvent();
    Object.defineProperty(trap, 'actions', {
      get() {
        throw new Error('boom');
      },
      enumerable: true,
    });
    expect(() => decodeResponse(trap)).not.toThrow();
    expect(decodeResponse(trap).ok).toBe(false);
  });
});

describe('parseRetryAfter', () => {
  it('accepts integer seconds from 0 to 86 400', () => {
    expect(parseRetryAfter('0')).toBe(0);
    expect(parseRetryAfter('1')).toBe(1);
    expect(parseRetryAfter('120')).toBe(120);
    expect(parseRetryAfter('3600')).toBe(3600);
    expect(parseRetryAfter('86400')).toBe(86_400);
  });

  it('returns null above 86 400', () => {
    expect(parseRetryAfter('86401')).toBeNull();
    expect(parseRetryAfter('999999999')).toBeNull();
    expect(parseRetryAfter('99999999999999999999')).toBeNull();
  });

  it('returns null for a missing header', () => {
    expect(parseRetryAfter(null)).toBeNull();
    expect(parseRetryAfter('')).toBeNull();
  });

  it('returns null for negative, fractional and exponent forms', () => {
    expect(parseRetryAfter('-1')).toBeNull();
    expect(parseRetryAfter('-0')).toBeNull();
    expect(parseRetryAfter('1.5')).toBeNull();
    expect(parseRetryAfter('1e3')).toBeNull();
    expect(parseRetryAfter('0x10')).toBeNull();
    expect(parseRetryAfter('Infinity')).toBeNull();
    expect(parseRetryAfter('NaN')).toBeNull();
  });

  it('returns null for words and HTTP dates', () => {
    expect(parseRetryAfter('soon')).toBeNull();
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:00 GMT')).toBeNull();
    expect(parseRetryAfter('10 seconds')).toBeNull();
  });
});
