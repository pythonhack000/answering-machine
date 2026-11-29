// P32, PW-17 (US-07.8, design 6.3). Red until P33 adds src/call/protocol/wire.ts.
// decodeResponse is total: arbitrary unknown input never throws, and any ok value is bounded.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MAX_ACTIONS } from '../../src/call/constants';
import { decodeResponse } from '../../src/call/protocol/wire';
import { RUNS } from '../core/helpers/fc-runs';

const MAX_TEXT = 300;

// Values as JSON.parse could give them, plus the odd non-JSON value (undefined, NaN, bigint,
// symbol, function) that a hostile or buggy caller of the decoder might pass.
const arbJson = fc.jsonValue({ maxDepth: 4 });
const arbOdd = fc.oneof(
  fc.anything(),
  fc.constantFrom<unknown>(undefined, Number.NaN, Number.POSITIVE_INFINITY, 10n, Symbol('x'), () => 1),
  arbJson,
);

// A "mostly right" response whose fields are each replaced now and then by arbitrary junk,
// so the generator gets past the top-level checks and into the action and say decoding.
function maybeJunk<T>(good: fc.Arbitrary<T>): fc.Arbitrary<unknown> {
  return fc.oneof({ weight: 6, arbitrary: good }, { weight: 1, arbitrary: arbOdd });
}

const arbText = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.string({ minLength: 290, maxLength: 700 }),
  fc.string({ unit: 'binary', maxLength: 400 }),
  fc.constantFrom('', 'a'.repeat(5000), 'x\u0000y\u0007z'),
);

const arbSay = fc.oneof(
  fc.record({
    kind: fc.constant('template'),
    key: maybeJunk(fc.constantFrom('greeting', 'ask_who', 'closing', 'from_the_future', '__proto__')),
    lang: maybeJunk(fc.constantFrom('en', 'ru', 'tg', 'de')),
  }),
  fc.record({ kind: fc.constant('stall'), index: maybeJunk(fc.integer({ min: -5, max: 40 })), lang: maybeJunk(fc.constantFrom('en', 'ru', 'tg')) }),
  fc.record({ kind: fc.constantFrom('generated', 'personal'), text: maybeJunk(arbText), lang: maybeJunk(fc.constantFrom('en', 'ru', 'tg')) }),
  fc.record({ kind: arbOdd }),
  arbOdd,
);

const arbAction = fc.oneof(
  fc.record({ tag: fc.constant('speak'), say: arbSay, style: maybeJunk(fc.constantFrom('normal', 'possessed')) }),
  fc.constant({ tag: 'listen' }),
  fc.constant({ tag: 'show_keypad' }),
  fc.record({
    tag: fc.constant('readback'),
    number: maybeJunk(arbText),
    spoken: maybeJunk(arbText),
    display: maybeJunk(arbText),
    chunks: maybeJunk(fc.array(arbText, { maxLength: 6 })),
    lang: maybeJunk(fc.constantFrom('en', 'ru', 'tg')),
  }),
  fc.record({ tag: arbOdd }),
  arbOdd,
);

const arbResponse = fc.record({
  seq: maybeJunk(fc.integer({ min: 0, max: 1_000_000 })),
  serverNowMs: maybeJunk(fc.integer({ min: 0, max: 2_000_000_000_000 })),
  ended: maybeJunk(fc.boolean()),
  endKind: maybeJunk(fc.constantFrom(null, 'done', 'not_taking_calls', 'out_of_tape', 'rate_limited')),
  retryAfterSec: maybeJunk(fc.oneof(fc.constant(null), fc.integer({ min: 0, max: 100_000 }))),
  actions: maybeJunk(fc.array(arbAction, { maxLength: MAX_ACTIONS * 3 })),
  callToken: maybeJunk(fc.string({ maxLength: 40 })),
  page: maybeJunk(fc.constantFrom('default', 'page100', 'other')),
});

// Reads the decoded value as plain records, so the test does not depend on how the
// implementation types its `unknown` action and `unknown` say.
function checkBounded(value: unknown): void {
  const v = value as Record<string, unknown>;
  const actions = v['actions'];
  expect(Array.isArray(actions)).toBe(true);
  const list = actions as Record<string, unknown>[];
  expect(list.length).toBeLessThanOrEqual(MAX_ACTIONS);
  expect(typeof v['seq']).toBe('number');
  expect(Number.isInteger(v['seq'])).toBe(true);
  expect(typeof v['ended']).toBe('boolean');
  for (const action of list) {
    expect(typeof action).toBe('object');
    expect(action).not.toBeNull();
    expect(typeof action['tag']).toBe('string');
    if (action['tag'] === 'unknown') {
      expect(Object.keys(action)).toEqual(['tag']);
    }
    if (action['tag'] === 'speak') {
      const say = action['say'] as Record<string, unknown>;
      expect(typeof say).toBe('object');
      expect(say).not.toBeNull();
      if (say['kind'] === 'generated' || say['kind'] === 'personal') {
        expect(typeof say['text']).toBe('string');
        expect((say['text'] as string).length).toBeLessThanOrEqual(MAX_TEXT);
        // eslint-disable-next-line no-control-regex
        expect(say['text']).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
      }
      if (say['kind'] === 'unknown') {
        expect(Object.keys(say)).toEqual(['kind']);
      }
    }
  }
}

describe('decodeResponse never throws (PW-17)', () => {
  it('returns a Result for arbitrary unknown input', () => {
    fc.assert(
      fc.property(arbOdd, (body) => {
        const r = decodeResponse(body);
        expect(typeof r.ok).toBe('boolean');
        if (!r.ok) expect(r.error).toBe('bad_shape');
      }),
      { numRuns: RUNS },
    );
  });

  it('returns a Result for arbitrary JSON text parsed the way the adapter does', () => {
    fc.assert(
      fc.property(fc.json({ maxDepth: 4 }), (text) => {
        const r = decodeResponse(JSON.parse(text) as unknown);
        expect(typeof r.ok).toBe('boolean');
      }),
      { numRuns: RUNS },
    );
  });

  it('returns a Result for near-valid responses with junk fields', () => {
    fc.assert(
      fc.property(arbResponse, (body) => {
        const r = decodeResponse(body);
        expect(typeof r.ok).toBe('boolean');
      }),
      { numRuns: RUNS },
    );
  });

  it('does not throw when a property getter throws', () => {
    fc.assert(
      fc.property(arbResponse, fc.constantFrom('seq', 'ended', 'actions', 'endKind', 'retryAfterSec', 'callToken'), (body, field) => {
        const trap = { ...(body as Record<string, unknown>) };
        Object.defineProperty(trap, field, {
          get() {
            throw new Error('boom');
          },
          enumerable: true,
        });
        expect(() => decodeResponse(trap)).not.toThrow();
      }),
      { numRuns: RUNS },
    );
  });

  it('does not throw for a Proxy that throws on every trap', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('get');
        },
        has() {
          throw new Error('has');
        },
        ownKeys() {
          throw new Error('ownKeys');
        },
        getOwnPropertyDescriptor() {
          throw new Error('descriptor');
        },
        getPrototypeOf() {
          throw new Error('proto');
        },
      },
    );
    expect(() => decodeResponse(hostile)).not.toThrow();
    expect(decodeResponse(hostile).ok).toBe(false);
  });
});

describe('decodeResponse bounds its output (PW-17)', () => {
  it('gives an ok value with at most MAX_ACTIONS actions and bounded say text', () => {
    let okCount = 0;
    fc.assert(
      fc.property(arbResponse, (body) => {
        const r = decodeResponse(body);
        if (r.ok) {
          okCount += 1;
          checkBounded(r.value);
        }
      }),
      { numRuns: RUNS },
    );
    // The generator must reach the ok branch, or the bounds above are checked on nothing.
    expect(okCount).toBeGreaterThan(0);
  });

  it('bounds an oversized action list and oversized text together', () => {
    const arbBig = fc.record({
      seq: fc.integer({ min: 0, max: 1000 }),
      serverNowMs: fc.constant(1),
      ended: fc.boolean(),
      endKind: fc.constant(null),
      retryAfterSec: fc.constant(null),
      actions: fc.array(
        fc.record({
          tag: fc.constant('speak'),
          say: fc.record({
            kind: fc.constantFrom('generated', 'personal'),
            text: fc.string({ minLength: 301, maxLength: 3000 }),
            lang: fc.constant('en'),
          }),
          style: fc.constant('normal'),
        }),
        { minLength: MAX_ACTIONS + 1, maxLength: MAX_ACTIONS * 4 },
      ),
    });
    fc.assert(
      fc.property(arbBig, (body) => {
        const r = decodeResponse(body);
        expect(r.ok).toBe(true);
        if (r.ok) {
          checkBounded(r.value);
          const actions = (r.value as unknown as { actions: unknown[] }).actions;
          expect(actions).toHaveLength(MAX_ACTIONS);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('does not pollute Object.prototype for any input', () => {
    fc.assert(
      fc.property(arbOdd, (body) => {
        decodeResponse(body);
        expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
        expect(Object.getPrototypeOf({})).toBe(Object.prototype);
      }),
      { numRuns: RUNS },
    );
  });

  it('does not change its input', () => {
    fc.assert(
      fc.property(fc.json({ maxDepth: 4 }), (text) => {
        const body = JSON.parse(text) as unknown;
        const before = JSON.stringify(body);
        decodeResponse(body);
        expect(JSON.stringify(body)).toBe(before);
      }),
      { numRuns: RUNS },
    );
  });
});
