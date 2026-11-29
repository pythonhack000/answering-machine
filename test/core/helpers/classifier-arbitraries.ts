// fast-check arbitraries for the classifier parser properties (design 8.2).
//
// `arbClassification` builds values that are already normal: trimmed, within bounds,
// control-free, at most 2 sentences, written in the owner's script, with the
// cross-field rules applied (SCAM carries no number, a number and `numberRefused`
// never coexist). So `parse(wire(c))` must give `c` back (P-P3, P-P7).
//
// The wire conversion lives here on purpose and does not import serialise.ts, so a
// bug in the implementation cannot cancel itself out in a round trip.

import fc from 'fast-check';
import type { Classification, ClassKind, Tick } from '../../../src/core/classifier/schema';
import type { Lang } from '../../../src/core/types';
import { arbE164, arbLang } from './phone-arbitraries';

const KINDS: readonly ClassKind[] = ['REAL', 'SALES', 'SCAM'];
const TICKS: readonly Tick[] = ['please_call', 'will_call_again', 'wants_to_meet', 'urgent'];

// Plain words per owner language. Letters only, so the script check in looksLikeLang
// sees a clear majority. The ru and tg entries are test data, not product copy.
const WORDS: Readonly<Record<Lang, readonly string[]>> = {
  en: ['asked', 'for', 'a', 'code', 'said', 'bank', 'card', 'blocked', 'wants', 'to', 'see', 'the', 'listing', 'on', 'saturday', 'price', 'call', 'again', 'company', 'branch', 'mileage'],
  ru: ['спросил', 'про', 'код', 'из', 'сообщения', 'назвался', 'банком', 'карта', 'заблокирована', 'хочет', 'посмотреть', 'объявление', 'в', 'субботу', 'цена', 'перезвонит', 'компания', 'отделение'],
  tg: ['пурсид', 'дар', 'бораи', 'рамз', 'аз', 'паёмак', 'бонк', 'корт', 'баста', 'мехоҳад', 'эълон', 'рӯзи', 'шанбе', 'нарх', 'занг', 'ширкат', 'шӯъба'],
};

const arbWord = (lang: Lang): fc.Arbitrary<string> => fc.constantFrom(...WORDS[lang]);

// Text that stresses brace matching and JSON escaping. The letters stay outside the
// quotes, because looksLikeLang ignores quoted text.
const SPECIALS: readonly string[] = ['{', '}', '{}', '"x"', '{"a": 1}', 'a\\b', '\\"', '[', ']'];

function sentence(lang: Lang, specials: boolean): fc.Arbitrary<string> {
  return fc
    .tuple(
      fc.array(arbWord(lang), { minLength: 2, maxLength: 8 }),
      specials ? fc.constantFrom(...SPECIALS) : fc.constant(''),
      fc.nat(),
    )
    .map(([words, special, at]) => {
      const parts = [...words];
      if (special !== '') {
        parts.splice(at % (parts.length + 1), 0, special);
      }
      return `${parts.join(' ')}.`;
    });
}

// 1 sentence for `reason`, 1 or 2 for `summary`. No terminator appears inside a
// sentence, so the count is exact.
function arbReason(lang: Lang, specials: boolean): fc.Arbitrary<string> {
  return sentence(lang, specials);
}

function arbSummary(lang: Lang, specials: boolean): fc.Arbitrary<string> {
  return fc
    .tuple(sentence(lang, specials), sentence(lang, false), fc.boolean())
    .map(([a, b, two]) => (two ? `${a} ${b}` : a));
}

const NAME_LETTERS: Readonly<Record<Lang, string>> = {
  en: 'abcdefghijklmnopqrstuvwxyz',
  ru: 'абвгдежзиклмнопрстуфхцчшэюя',
  tg: 'абвгдежзиқклмнопрстуфхҷчшэюя',
};

const arbCallerName: fc.Arbitrary<string | null> = fc.oneof(
  { weight: 1, arbitrary: fc.constant(null) },
  {
    weight: 2,
    arbitrary: arbLang.chain((lang) =>
      fc
        .array(fc.constantFrom(...NAME_LETTERS[lang].split('')), { minLength: 2, maxLength: 20 })
        .map((chars) => {
          const s = chars.join('');
          return s.charAt(0).toUpperCase() + s.slice(1);
        }),
    ),
  },
);

export interface ArbClassificationOptions {
  // Put braces, quotes and backslashes inside reason and summary (P-P4).
  readonly specials?: boolean;
}

// Values the parser must return unchanged after a round trip through the wire format.
export function arbClassification(
  ownerLang: Lang = 'en',
  options: ArbClassificationOptions = {},
): fc.Arbitrary<Classification> {
  const specials = options.specials ?? false;
  return fc
    .record({
      kind: fc.constantFrom(...KINDS),
      // `+ 0` turns -0 into 0, which JSON cannot carry and toEqual would tell apart.
      confidence: fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }).map((x) => x + 0),
      reason: arbReason(ownerLang, specials),
      summary: arbSummary(ownerLang, specials),
      callerName: arbCallerName,
      number: arbE164,
      hasNumber: fc.boolean(),
      refused: fc.boolean(),
      ticks: fc.uniqueArray(fc.constantFrom(...TICKS), { maxLength: TICKS.length }),
      claimsReal: fc.boolean(),
      callerLang: fc.oneof(fc.constant(null), arbLang),
    })
    .map((r): Classification => {
      const numberAllowed = r.kind !== 'SCAM' && r.hasNumber;
      const callbackNumber = numberAllowed ? r.number : null;
      return {
        kind: r.kind,
        confidence: r.confidence,
        reason: r.reason,
        summary: r.summary,
        callerName: r.callerName,
        callbackNumber,
        numberRefused: callbackNumber === null && r.refused,
        ticks: r.ticks,
        claimsReal: r.claimsReal,
        callerLang: r.callerLang,
      };
    });
}

// The model's JSON shape: snake_case keys, `kind` as the type key (design D10).
export type WireObject = Record<string, unknown>;

export function toWire(c: Classification): WireObject {
  return {
    kind: c.kind,
    confidence: c.confidence,
    reason: c.reason,
    summary: c.summary,
    caller_name: c.callerName,
    callback_number: c.callbackNumber,
    number_refused: c.numberRefused,
    ticks: [...c.ticks],
    claims_real: c.claimsReal,
    caller_lang: c.callerLang,
  };
}

export function arbWireObject(
  ownerLang: Lang = 'en',
  options: ArbClassificationOptions = {},
): fc.Arbitrary<WireObject> {
  return arbClassification(ownerLang, options).map(toWire);
}

function reorder(obj: WireObject, keys: readonly string[]): WireObject {
  const out: WireObject = {};
  for (const k of keys) {
    out[k] = obj[k];
  }
  return out;
}

// Same fields, random key order (P-P5). JSON.stringify keeps insertion order, so the
// shuffled object also serialises in the shuffled order.
export function arbKeyShuffle(obj: WireObject): fc.Arbitrary<WireObject> {
  const keys = Object.keys(obj);
  return fc
    .shuffledSubarray(keys, { minLength: keys.length, maxLength: keys.length })
    .map((order) => reorder(obj, order));
}

// A wire object together with a shuffled copy, for the key-order property.
export function arbWireAndShuffled(
  ownerLang: Lang = 'en',
): fc.Arbitrary<{ readonly wire: WireObject; readonly shuffled: WireObject }> {
  return arbWireObject(ownerLang).chain((wire) =>
    arbKeyShuffle(wire).map((shuffled) => ({ wire, shuffled })),
  );
}
