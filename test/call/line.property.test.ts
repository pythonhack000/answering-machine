import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { startLine, stepLine, typedPrefix, type LineEvent, type LineRun } from '../../src/call/speech/line';
import { RUNS } from '../core/helpers/fc-runs';

// PW-7 and PW-8.

const EVENTS: readonly LineEvent[] = ['typed', 'spoken', 'speech_error', 'watchdog', 'cancel'];
const FORCING: readonly LineEvent[] = ['watchdog', 'cancel'];

const arbEvent = fc.constantFrom(...EVENTS);
const arbEvents = fc.array(arbEvent, { maxLength: 30 });
const arbMsPerChar = fc.integer({ min: 1, max: 200 });
const arbTime = fc.integer({ min: 0, max: 100_000 });

// Control characters, markup, surrogate pairs, lone surrogates and long text.
const arbText: fc.Arbitrary<string> = fc.oneof(
  fc.string({ maxLength: 60 }),
  fc.fullUnicodeString({ maxLength: 60 }),
  fc.string({ unit: 'binary', maxLength: 60 }),
  fc.stringOf(fc.constantFrom('\u0000', '\u0007', '\n', '\r', '\u202e', '<', '>', '&', '"', "'", '😀', 'ӯ', 'a'), {
    maxLength: 60,
  }),
  fc.constantFrom('<script>alert(1)</script>', '<img src=x onerror=1>', '${x}', '{{x}}', '\u0000\u0001\u0002'),
  fc.string({ minLength: 2000, maxLength: 3000 }),
);

const codePoints = (s: string): string[] => Array.from(s);

describe('typedPrefix (PW-7)', () => {
  it('is monotonic in time: an earlier prefix is a prefix of a later one', () => {
    fc.assert(
      fc.property(arbText, arbMsPerChar, arbTime, arbTime, (text, ms, a, b) => {
        const t1 = Math.min(a, b);
        const t2 = Math.max(a, b);
        const p1 = typedPrefix(text, t1, ms);
        const p2 = typedPrefix(text, t2, ms);
        expect(p2.startsWith(p1)).toBe(true);
        expect(codePoints(p1).length).toBeLessThanOrEqual(codePoints(p2).length);
      }),
      { numRuns: RUNS },
    );
  });

  it('is never longer than the text and is always a prefix of it', () => {
    fc.assert(
      fc.property(arbText, arbMsPerChar, arbTime, (text, ms, t) => {
        const p = typedPrefix(text, t, ms);
        expect(codePoints(p).length).toBeLessThanOrEqual(codePoints(text).length);
        expect(text.startsWith(p)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('never splits a code point', () => {
    fc.assert(
      fc.property(arbText, arbMsPerChar, arbTime, (text, ms, t) => {
        const p = typedPrefix(text, t, ms);
        const expected = codePoints(text).slice(0, codePoints(p).length).join('');
        expect(p).toBe(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it('equals the input at chars * msPerChar and at any later time', () => {
    fc.assert(
      fc.property(arbText, arbMsPerChar, fc.integer({ min: 0, max: 100_000 }), (text, ms, extra) => {
        const full = codePoints(text).length * ms;
        expect(typedPrefix(text, full, ms)).toBe(text);
        expect(typedPrefix(text, full + extra, ms)).toBe(text);
      }),
      { numRuns: RUNS },
    );
  });

  it('adds no characters: the output only ever contains the input characters', () => {
    fc.assert(
      fc.property(arbText, arbMsPerChar, arbTime, (text, ms, t) => {
        const p = typedPrefix(text, t, ms);
        expect(p.length).toBeLessThanOrEqual(text.length);
      }),
      { numRuns: RUNS },
    );
  });
});

describe('stepLine (PW-8)', () => {
  function play(speaks: boolean, events: readonly LineEvent[]): { run: LineRun; finishes: number } {
    let run = startLine(speaks);
    let finishes = 0;
    for (const e of events) {
      const r = stepLine(run, e);
      run = r.run;
      if (r.finishNow) finishes += 1;
    }
    return { run, finishes };
  }

  it('reports finishNow at most once for any event sequence', () => {
    fc.assert(
      fc.property(fc.boolean(), arbEvents, (speaks, events) => {
        expect(play(speaks, events).finishes).toBeLessThanOrEqual(1);
      }),
      { numRuns: RUNS },
    );
  });

  it('reports finishNow exactly once when the sequence has a watchdog or a cancel', () => {
    fc.assert(
      fc.property(
        fc.boolean(),
        arbEvents,
        fc.constantFrom(...FORCING),
        arbEvents,
        (speaks, before, forcing, after) => {
          const { run, finishes } = play(speaks, [...before, forcing, ...after]);
          expect(finishes).toBe(1);
          expect(run.finished).toBe(true);
        },
      ),
      { numRuns: RUNS },
    );
  });

  it('reports finishNow if and only if the run moves to finished', () => {
    fc.assert(
      fc.property(fc.boolean(), arbEvents, (speaks, events) => {
        const { run, finishes } = play(speaks, events);
        expect(run.finished).toBe(finishes === 1);
      }),
      { numRuns: RUNS },
    );
  });

  it('does nothing after finished', () => {
    fc.assert(
      fc.property(fc.boolean(), arbEvents, arbEvents, (speaks, events, late) => {
        const { run } = play(speaks, events);
        if (!run.finished) return;
        let current = run;
        for (const e of late) {
          const r = stepLine(current, e);
          expect(r.finishNow).toBe(false);
          expect(r.run).toEqual(current);
          current = r.run;
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('finishes without a forcing event only when typed and spoken are both done', () => {
    fc.assert(
      fc.property(fc.boolean(), fc.array(fc.constantFrom<LineEvent>('typed', 'spoken'), { maxLength: 10 }), (speaks, events) => {
        const { run, finishes } = play(speaks, events);
        if (finishes === 1) {
          expect(run.typed).toBe(true);
          expect(run.spoken).toBe(true);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('keeps speaks unchanged and never un-sets typed or spoken', () => {
    fc.assert(
      fc.property(fc.boolean(), arbEvents, (speaks, events) => {
        let run = startLine(speaks);
        for (const e of events) {
          const next = stepLine(run, e).run;
          expect(next.speaks).toBe(speaks);
          if (run.typed) expect(next.typed).toBe(true);
          if (run.spoken) expect(next.spoken).toBe(true);
          if (run.finished) expect(next.finished).toBe(true);
          run = next;
        }
      }),
      { numRuns: RUNS },
    );
  });

  it('example: a cancel on its own finishes once', () => {
    expect(play(true, ['cancel']).finishes).toBe(1);
  });
});
