import fc from 'fast-check';
import { describe, it } from 'vitest';
import { shapeTurn } from '../../src/core/text/shape-turn';
import { RUNS } from './helpers/fc-runs';

// Properties P-S1 and P-S2 of design 8.4 (US-08.14). The checks below are written
// from the rules, not from the implementation, so a shared bug cannot hide itself.
// Failing seeds go into the test as regression cases (tasks.md, property runs).

const PARAMS = { numRuns: RUNS };

const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const MARKDOWN = /[*_`#>[\]~]/;
const QUOTES = /["'\u201C\u201D\u2018\u2019]/;

const wordCount = (s: string): number => s.split(/\s+/).filter((w) => w.length > 0).length;
const questionMarks = (s: string): number => s.split('?').length - 1;

const arbMaxWords: fc.Arbitrary<number> = fc.integer({ min: 1, max: 40 });

// Pieces that the model might emit: plain words in two scripts, sentence ends,
// and every character class the shaper must remove or reject.
const PIECES = [
  'who', 'is', 'calling', 'the', 'tape', 'slipping', 'one', 'moment', 'please',
  'кто', 'звонит', 'пожалуйста', 'минуту',
  '.', '?', '!', ',', '...', ' ', '  ', '\n', '\t',
  '*', '**', '_', '`', '#', '>', '[', ']', '~',
  '"', "'", '\u201C', '\u201D', '\u2018', '\u2019',
  '\u0000', '\u0007', '\u001F', '\u007F', '\u0085', '\u009F',
  '1', '42',
] as const;

const arbPieces: fc.Arbitrary<string> = fc
  .array(fc.constantFrom(...PIECES), { minLength: 0, maxLength: 60 })
  .map((parts) => parts.join(' '));

// Short plain sentences, so a good share of the runs reach the non-null branch.
const arbPlainSentence: fc.Arbitrary<string> = fc
  .tuple(
    fc.array(fc.constantFrom('who', 'is', 'calling', 'the', 'tape', 'is', 'slipping', 'кто', 'звонит'), {
      minLength: 1,
      maxLength: 12,
    }),
    fc.constantFrom('.', '?', '!', ''),
  )
  .map(([ws, end]) => `${ws.join(' ')}${end}`);

const arbPlainText: fc.Arbitrary<string> = fc
  .array(arbPlainSentence, { minLength: 1, maxLength: 4 })
  .map((ss) => ss.join(' '));

// Plain text with markdown, quotes and controls sprinkled in.
const arbDirtyText: fc.Arbitrary<string> = fc
  .tuple(arbPlainText, fc.array(fc.constantFrom(...PIECES.filter((p) => p.trim().length > 0)), { maxLength: 6 }))
  .map(([text, noise]) => {
    const chars = text.split('');
    noise.forEach((n, i) => {
      const at = (i * 7) % (chars.length + 1);
      chars.splice(at, 0, n);
    });
    return chars.join('');
  });

const arbText: fc.Arbitrary<string> = fc.oneof(
  { weight: 2, arbitrary: fc.string() },
  { weight: 1, arbitrary: fc.fullUnicodeString() },
  { weight: 2, arbitrary: arbPieces },
  { weight: 3, arbitrary: arbPlainText },
  { weight: 3, arbitrary: arbDirtyText },
);

describe('P-S1: output is null or clean and within limits (US-08.14)', () => {
  it('has at most maxWords words', () => {
    fc.assert(
      fc.property(arbText, arbMaxWords, (text, maxWords) => {
        const out = shapeTurn(text, maxWords);
        return out === null || wordCount(out) <= maxWords;
      }),
      PARAMS,
    );
  });

  it('has at most one question mark', () => {
    fc.assert(
      fc.property(arbText, arbMaxWords, (text, maxWords) => {
        const out = shapeTurn(text, maxWords);
        return out === null || questionMarks(out) <= 1;
      }),
      PARAMS,
    );
  });

  it('has no control, markdown or quote characters', () => {
    fc.assert(
      fc.property(arbText, arbMaxWords, (text, maxWords) => {
        const out = shapeTurn(text, maxWords);
        return out === null || (!CONTROL.test(out) && !MARKDOWN.test(out) && !QUOTES.test(out));
      }),
      PARAMS,
    );
  });

  it('is never empty and has no surrounding whitespace when it is a string', () => {
    fc.assert(
      fc.property(arbText, arbMaxWords, (text, maxWords) => {
        const out = shapeTurn(text, maxWords);
        return out === null || (out.length > 0 && out === out.trim());
      }),
      PARAMS,
    );
  });

  it('never throws, for any text and any limit', () => {
    fc.assert(
      fc.property(arbText, fc.integer({ min: -5, max: 100 }), (text, maxWords) => {
        const out = shapeTurn(text, maxWords);
        return out === null || typeof out === 'string';
      }),
      PARAMS,
    );
  });

  it('holds on very long input', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 5_000, maxLength: 20_000 }), arbMaxWords, (text, maxWords) => {
        const out = shapeTurn(text, maxWords);
        return out === null || (wordCount(out) <= maxWords && questionMarks(out) <= 1 && !CONTROL.test(out));
      }),
      { numRuns: Math.min(RUNS, 30) },
    );
  });
});

describe('P-S2: idempotent (US-08.14)', () => {
  it('shapeTurn(shapeTurn(x)) equals shapeTurn(x) when the first result is a string', () => {
    fc.assert(
      fc.property(arbText, arbMaxWords, (text, maxWords) => {
        const once = shapeTurn(text, maxWords);
        if (once === null) {
          return true;
        }
        return shapeTurn(once, maxWords) === once;
      }),
      PARAMS,
    );
  });

  it('holds for dirty plain text, which reaches the string branch often', () => {
    fc.assert(
      fc.property(arbDirtyText, arbMaxWords, (text, maxWords) => {
        const once = shapeTurn(text, maxWords);
        if (once === null) {
          return true;
        }
        return shapeTurn(once, maxWords) === once;
      }),
      PARAMS,
    );
  });
});
