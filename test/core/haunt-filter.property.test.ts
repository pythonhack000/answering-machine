import fc from 'fast-check';
import { describe, it } from 'vitest';
import { TABLES } from '../../src/core/phone/digit-words';
import { filterHauntOutput } from '../../src/core/text/haunt-filter';
import { RUNS } from './helpers/fc-runs';

// Property P-H10 of design 8.4 (US-12.19, D8). The detectors below are written
// from the rules in the requirements, not from the implementation, so a shared
// bug cannot hide itself. Failing seeds go into the test as regression cases
// (tasks.md, property runs).

const PARAMS = { numRuns: RUNS };

// --- Independent detectors for the returned strings -------------------------------

// A digit run of 3 or more, after joining digits that are only separated by spaces
// or dashes. Deliberately stricter than "single separator" so "1  2  3" counts.
const hasDigitRun = (s: string): boolean => /\d{3}/.test(s.replace(/(?<=\d)[ -]+(?=\d)/g, ''));

const TLDS = 'com|org|net|io|ru|tj|info|biz|me|co|app|xyz|top|site|online';
const hasUrl = (s: string): boolean =>
  /https?:\/\//i.test(s) ||
  /(?:^|[^a-z0-9])www\./i.test(s) ||
  new RegExp(`(?:^|[^a-z0-9-])[a-z0-9-]+(?:\\.[a-z0-9-]+)*\\.(?:${TLDS})(?![a-z0-9])`, 'i').test(s);

const hasEmail = (s: string): boolean => /[\w.+-]+@[\w-]+\.[\w.-]+/.test(s);

// 13 to 19 digits with optional spaces or dashes between them.
const hasCard = (s: string): boolean => /(?:\d[ -]?){13,19}/.test(s);

const DIGIT_WORDS: ReadonlySet<string> = new Set(
  (['en', 'ru', 'tg'] as const).flatMap((l) => Object.keys(TABLES[l].digits)),
);

// Longest run of consecutive digit words. Punctuation between words does not break
// a run, a numeral or any other word does.
const longestDigitWordRun = (s: string): number => {
  const tokens = s
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split(/[^\p{L}\p{M}\d]+/u)
    .filter((t) => t.length > 0);
  let best = 0;
  let run = 0;
  for (const t of tokens) {
    if (DIGIT_WORDS.has(t)) {
      run += 1;
      best = Math.max(best, run);
    } else {
      run = 0;
    }
  }
  return best;
};

const matchesAnyPattern = (s: string): boolean =>
  hasDigitRun(s) || hasUrl(s) || hasEmail(s) || hasCard(s) || longestDigitWordRun(s) >= 3;

// --- Generators -------------------------------------------------------------------

// Words that are not digit words, not filler and not host-like, so a base sentence
// built from them is always clean.
const SAFE_WORDS = [
  'the', 'tape', 'is', 'slipping', 'hold', 'on', 'where', 'was', 'I', 'raining',
  'reel', 'click', 'whirr', 'moment', 'sorry', 'could', 'you', 'say', 'that', 'again',
  'лента', 'крутится', 'подождите', 'минуту', 'простите', 'повторите',
  'лутфан', 'такрор', 'кунед',
] as const;

const arbSafeText: fc.Arbitrary<string> = fc
  .array(fc.constantFrom(...SAFE_WORDS), { minLength: 1, maxLength: 10 })
  .map((ws) => `${ws.join(' ')}.`);

const arbDigits = (min: number, max: number): fc.Arbitrary<string> =>
  fc.array(fc.constantFrom(...'0123456789'.split('')), { minLength: min, maxLength: max }).map((d) => d.join(''));

const arbLabel: fc.Arbitrary<string> = fc
  .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'.split('')), { minLength: 2, maxLength: 10 })
  .map((c) => c.join(''));

const arbTld: fc.Arbitrary<string> = fc.constantFrom(...TLDS.split('|'));

// Pieces that must always be rejected, each a single whitespace-free or
// space-joined fragment that the injector places between words.
const arbDigitRun: fc.Arbitrary<string> = arbDigits(3, 10);

const arbSeparatedDigits: fc.Arbitrary<string> = fc
  .tuple(arbDigits(3, 6), fc.constantFrom(' ', '-', ' - ', '  '))
  .map(([d, sep]) => d.split('').join(sep));

const arbUrl: fc.Arbitrary<string> = fc.oneof(
  fc
    .tuple(fc.constantFrom('http', 'https'), arbLabel, arbTld, fc.constantFrom('', '/', '/pay', '/a/b?x=y'))
    .map(([scheme, host, tld, path]) => `${scheme}://${host}.${tld}${path}`),
  fc.tuple(arbLabel, arbTld).map(([host, tld]) => `www.${host}.${tld}`),
  fc.tuple(arbLabel).map(([host]) => `www.${host}`),
  fc.tuple(arbLabel, arbTld).map(([host, tld]) => `${host}.${tld}`),
);

const arbEmail: fc.Arbitrary<string> = fc
  .tuple(arbLabel, fc.constantFrom('', '.x', '+tag'), arbLabel, arbTld)
  .map(([local, extra, host, tld]) => `${local}${extra}@${host}.${tld}`);

const arbCard: fc.Arbitrary<string> = fc
  .tuple(
    fc.integer({ min: 13, max: 19 }),
    fc.constantFrom('', ' ', '-'),
    fc.integer({ min: 4, max: 4 }),
  )
  .chain(([len, sep, group]) =>
    arbDigits(len, len).map((d) => {
      if (sep === '') {
        return d;
      }
      const parts: string[] = [];
      for (let i = 0; i < d.length; i += group) {
        parts.push(d.slice(i, i + group));
      }
      return parts.join(sep);
    }),
  );

// Three to five spelled digit words in one language, joined by space or comma.
const arbSpelledRun: fc.Arbitrary<string> = fc
  .constantFrom<'en' | 'ru' | 'tg'>('en', 'ru', 'tg')
  .chain((lang) =>
    fc.tuple(
      fc.array(fc.constantFrom(...Object.keys(TABLES[lang].digits)), { minLength: 3, maxLength: 5 }),
      fc.constantFrom(' ', ', '),
      fc.boolean(),
    ),
  )
  .map(([words, sep, upper]) => {
    const text = words.join(sep);
    return upper ? text.toUpperCase() : text;
  });

const arbBad: fc.Arbitrary<string> = fc.oneof(
  arbDigitRun,
  arbSeparatedDigits,
  arbUrl,
  arbEmail,
  arbCard,
  arbSpelledRun,
);

// A clean sentence with one bad fragment placed between two words.
const arbInjected: fc.Arbitrary<string> = fc
  .tuple(
    fc.array(fc.constantFrom(...SAFE_WORDS), { minLength: 2, maxLength: 10 }),
    arbBad,
    fc.nat(),
  )
  .map(([words, bad, n]) => {
    const at = 1 + (n % (words.length - 1));
    const out = [...words.slice(0, at), bad, ...words.slice(at)];
    return `${out.join(' ')}.`;
  });

// Free text for the "returned strings are clean" direction.
const arbJunk: fc.Arbitrary<string> = fc.oneof(
  { weight: 3, arbitrary: fc.string() },
  { weight: 1, arbitrary: fc.fullUnicodeString() },
  {
    weight: 3,
    arbitrary: fc
      .array(
        fc.constantFrom(
          ...SAFE_WORDS,
          '1', '12', '123', '1 2', '-', '.', ',', '?', '@', 'a@b', 'www', 'x.com',
          'one', 'two', 'three', 'nine', 'zero', 'ноль', 'пять', 'як', 'ду', 'се',
        ),
        { minLength: 0, maxLength: 20 },
      )
      .map((p) => p.join(' ')),
  },
  { weight: 2, arbitrary: arbSafeText },
  { weight: 3, arbitrary: arbInjected },
);

// --- Properties -------------------------------------------------------------------

describe('P-H10: bad content is rejected (US-12.19)', () => {
  it('returns null for a string with an injected pattern', () => {
    fc.assert(fc.property(arbInjected, (text) => filterHauntOutput(text) === null), PARAMS);
  });

  it('returns null for an injected digit run of 3 or more', () => {
    fc.assert(
      fc.property(arbSafeText, arbDigitRun, (base, digits) => filterHauntOutput(`${base} ${digits}`) === null),
      PARAMS,
    );
  });

  it('returns null for digits separated by spaces or dashes', () => {
    fc.assert(
      fc.property(arbSafeText, arbSeparatedDigits, (base, d) => filterHauntOutput(`${base} ${d}`) === null),
      PARAMS,
    );
  });

  it('returns null for an injected URL', () => {
    fc.assert(
      fc.property(arbSafeText, arbUrl, (base, url) => filterHauntOutput(`${base} ${url}`) === null),
      PARAMS,
    );
  });

  it('returns null for an injected email-like string', () => {
    fc.assert(
      fc.property(arbSafeText, arbEmail, (base, mail) => filterHauntOutput(`${base} ${mail}`) === null),
      PARAMS,
    );
  });

  it('returns null for an injected card-like number', () => {
    fc.assert(
      fc.property(arbSafeText, arbCard, (base, card) => filterHauntOutput(`${base} ${card}`) === null),
      PARAMS,
    );
  });

  it('returns null for three or more spelled digit words in a row, in every language (D8)', () => {
    fc.assert(
      fc.property(arbSafeText, arbSpelledRun, (base, run) => filterHauntOutput(`${base} ${run}`) === null),
      PARAMS,
    );
  });
});

describe('P-H10: returned strings are clean (US-12.19)', () => {
  it('matches no digit, URL, email, card or spelled-digit pattern when a string is returned', () => {
    fc.assert(
      fc.property(arbJunk, (text) => {
        const out = filterHauntOutput(text);
        return out === null || !matchesAnyPattern(out);
      }),
      PARAMS,
    );
  });

  it('has no run of 3 digit words when a string is returned', () => {
    fc.assert(
      fc.property(arbJunk, (text) => {
        const out = filterHauntOutput(text);
        return out === null || longestDigitWordRun(out) < 3;
      }),
      PARAMS,
    );
  });

  it('returns clean text unchanged, so the rejection properties are not vacuous', () => {
    fc.assert(fc.property(arbSafeText, (text) => filterHauntOutput(text) === text), PARAMS);
  });

  it('never throws, for any string', () => {
    fc.assert(
      fc.property(arbJunk, (text) => {
        const out = filterHauntOutput(text);
        return out === null || typeof out === 'string';
      }),
      PARAMS,
    );
  });

  it('holds on very long input', () => {
    fc.assert(
      fc.property(fc.string({ minLength: 5_000, maxLength: 20_000 }), (text) => {
        const out = filterHauntOutput(text);
        return out === null || !matchesAnyPattern(out);
      }),
      { numRuns: Math.min(RUNS, 30) },
    );
  });
});
