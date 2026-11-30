// Properties 5 to 8 and examples for the slip view (Requirements 4.2 to 4.6, 4.11, 4.14,
// 5.1, 5.5 to 5.11, 6.5).
//
// Contract assumed from the design (Components and Interfaces, slip.ts):
//   buildSlipView(brief, ownerLang, i18n) => SlipView
//   telHref(phone: PhoneStatus) => string | null
// `i18n` is a lookup `(key, vars?) => string`. The tests pass a fake that echoes the key
// and the variables, so an example can check which key and which values the view used
// without depending on the wording of any language.
// The phone line, the call-back action and the copy-number action all come from `brief`
// only. Hostile briefs (arbBrief) set the flags independently of `kind`, so Properties 7
// and 8 check that the view reads `kind`, `callbackAllowed` and `phone`, not `phoneTappable`
// or `doNotCallBack`.
// All data is invented. Numbers are in the `+992 90 000 0000` style.

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { Brief, E164, Lang, PhoneStatus } from '../../../../src/core';
import type { I18nKey } from '../../../../src/shared/i18n/index';
import { buildSlipView, telHref } from '../../../../src/web/deck/view/slip';
import {
  RUNS,
  arbBrief,
  arbBriefOfKind,
  arbBuiltBrief,
  arbE164,
  arbLang,
} from '../helpers/arbitraries';

type Vars = Readonly<Record<string, string | number>>;

// Echoes the key and the sorted variables: `[deck_phone_confirmed|time=6:12]`.
const fakeI18n = (key: I18nKey, vars?: Vars): string => {
  const parts = Object.entries(vars ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${String(v)}`);
  return `[${[key, ...parts].join('|')}]`;
};

const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const asE164 = (s: string): E164 => s as E164;

const confirmed = (e164: string): PhoneStatus => ({ status: 'confirmed', e164: asE164(e164) });

function baseBrief(over: Partial<Brief> = {}): Brief {
  return {
    kind: 'REAL',
    confidence: 0.9,
    reason: 'Asked about the listing.',
    reasonKey: null,
    summary: 'Saw the listing. Can come on Saturday.',
    callerName: null,
    phone: confirmed('+992900000000'),
    callerLang: 'ru',
    ownerLang: 'en',
    ticks: [],
    urgent: false,
    callbackAllowed: true,
    doNotCallBack: false,
    phoneTappable: true,
    reasonFirst: false,
    transcriptMarker: null,
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
    transcript: 'Caller: hello',
    ...over,
  };
}

const kindsOf = (b: Brief, lang: Lang = b.ownerLang) =>
  buildSlipView(b, lang, fakeI18n).actions.map((a) => a.kind);

// A string that is not a valid E.164 number, for the "confirmed but malformed" case.
const arbBadNumber: fc.Arbitrary<string> = fc
  .oneof(
    fc.string({ maxLength: 30 }),
    fc.constantFrom('', '+', '0', '+0123456789', '+12345', '+1234567890123456', '992900000000', '+99 290', 'tel:+992900000000'),
  )
  .filter((s) => !E164_PATTERN.test(s));

// Feature: owner-deck, Property 5: Slip view totality and non-empty core lines
describe('Property 5: slip view totality and non-empty core lines', () => {
  it('never throws and always has a From, Phone and Language line', () => {
    fc.assert(
      fc.property(fc.oneof(arbBrief, arbBuiltBrief), arbLang, (brief, lang) => {
        const view = buildSlipView(brief, lang, fakeI18n);
        expect(view.from.length).toBeGreaterThan(0);
        expect(view.phoneText.length).toBeGreaterThan(0);
        expect(view.languageText.length).toBeGreaterThan(0);
      }),
      { numRuns: RUNS },
    );
  });

  it('holds for UNCLASSIFIED briefs with every null field', () => {
    fc.assert(
      fc.property(arbBriefOfKind('UNCLASSIFIED'), arbLang, (brief, lang) => {
        const view = buildSlipView(brief, lang, fakeI18n);
        expect(view.from.length).toBeGreaterThan(0);
        expect(view.phoneText.length).toBeGreaterThan(0);
        expect(view.languageText.length).toBeGreaterThan(0);
      }),
      { numRuns: RUNS },
    );
  });

  it('holds when a confirmed number is malformed', () => {
    fc.assert(
      fc.property(arbBrief, arbBadNumber, arbLang, (brief, bad, lang) => {
        const view = buildSlipView({ ...brief, phone: confirmed(bad) }, lang, fakeI18n);
        expect(view.phoneText.length).toBeGreaterThan(0);
      }),
      { numRuns: RUNS },
    );
  });

  it('returns the same view for the same input', () => {
    fc.assert(
      fc.property(arbBrief, arbLang, (brief, lang) => {
        expect(buildSlipView(brief, lang, fakeI18n)).toEqual(buildSlipView(brief, lang, fakeI18n));
      }),
      { numRuns: RUNS },
    );
  });

  it('sets dangerState to scam exactly for SCAM briefs', () => {
    fc.assert(
      fc.property(arbBrief, arbLang, (brief, lang) => {
        const view = buildSlipView(brief, lang, fakeI18n);
        expect(view.dangerState === 'scam').toBe(brief.kind === 'SCAM');
      }),
      { numRuns: RUNS },
    );
  });
});

// Feature: owner-deck, Property 6: tel: href only for valid E.164-shaped numbers
describe('Property 6: tel: href only for valid E.164-shaped numbers', () => {
  it('returns tel: plus the number for a valid number', () => {
    fc.assert(
      fc.property(arbE164, (n) => {
        expect(telHref(confirmed(n))).toBe(`tel:${n}`);
      }),
      { numRuns: RUNS },
    );
  });

  it('returns a href if and only if a confirmed string matches the pattern', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 30 }), (s) => {
        const href = telHref(confirmed(s));
        expect(href !== null).toBe(E164_PATTERN.test(s));
        if (href !== null) expect(href).toBe(`tel:${s}`);
      }),
      { numRuns: RUNS },
    );
  });

  it('returns null for malformed numbers, including look-alikes', () => {
    fc.assert(
      fc.property(arbBadNumber, (s) => {
        expect(telHref(confirmed(s))).toBeNull();
      }),
      { numRuns: RUNS },
    );
  });

  it('returns null for refused and withheld', () => {
    expect(telHref({ status: 'refused' })).toBeNull();
    expect(telHref({ status: 'withheld' })).toBeNull();
  });

  it('rejects a trailing newline or space that a loose pattern would accept', () => {
    expect(telHref(confirmed('+992900000000\n'))).toBeNull();
    expect(telHref(confirmed(' +992900000000'))).toBeNull();
    expect(telHref(confirmed('+992900000000;rm'))).toBeNull();
  });
});

// Feature: owner-deck, Property 7: Call-back action presence matches its exact conditions
describe('Property 7: call-back action presence matches its exact conditions', () => {
  it('has call_back iff REAL, callbackAllowed, and a confirmed valid E.164 number', () => {
    const arbPhone: fc.Arbitrary<PhoneStatus> = fc.oneof(
      arbE164.map(confirmed),
      arbBadNumber.map(confirmed),
      fc.constant<PhoneStatus>({ status: 'refused' }),
      fc.constant<PhoneStatus>({ status: 'withheld' }),
    );
    fc.assert(
      fc.property(arbBrief, arbPhone, (brief, phone) => {
        const b: Brief = { ...brief, phone };
        const expected =
          b.kind === 'REAL' &&
          b.callbackAllowed &&
          b.phone.status === 'confirmed' &&
          E164_PATTERN.test(b.phone.e164);
        expect(kindsOf(b).includes('call_back')).toBe(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it('ignores phoneTappable and doNotCallBack when deciding', () => {
    fc.assert(
      fc.property(arbE164, fc.boolean(), fc.boolean(), (n, tappable, dnc) => {
        const b = baseBrief({ phone: confirmed(n), phoneTappable: tappable, doNotCallBack: dnc });
        expect(kindsOf(b)).toContain('call_back');
      }),
      { numRuns: RUNS },
    );
  });

  it('puts the same number in the call_back href and the copy_number action', () => {
    fc.assert(
      fc.property(arbE164, (n) => {
        const view = buildSlipView(baseBrief({ phone: confirmed(n) }), 'en', fakeI18n);
        const callBack = view.actions.find((a) => a.kind === 'call_back');
        const copy = view.actions.find((a) => a.kind === 'copy_number');
        expect(callBack).toBeDefined();
        expect(copy).toBeDefined();
        if (callBack?.kind === 'call_back') expect(callBack.href).toBe(`tel:${n}`);
        if (copy?.kind === 'copy_number') expect(copy.number).toBe(n);
        expect(view.telHref).toBe(`tel:${n}`);
      }),
      { numRuns: RUNS },
    );
  });

  it('shows copy_number only together with call_back', () => {
    fc.assert(
      fc.property(arbBrief, (brief) => {
        const kinds = kindsOf(brief);
        expect(kinds.includes('copy_number')).toBe(kinds.includes('call_back'));
      }),
      { numRuns: RUNS },
    );
  });

  it('has a null telHref whenever there is no call_back action', () => {
    fc.assert(
      fc.property(arbBrief, (brief) => {
        const view = buildSlipView(brief, brief.ownerLang, fakeI18n);
        if (!view.actions.some((a) => a.kind === 'call_back')) expect(view.telHref).toBeNull();
      }),
      { numRuns: RUNS },
    );
  });

  it.each(['SALES', 'UNCLASSIFIED'] as const)('never has call_back for %s', (kind) => {
    fc.assert(
      fc.property(arbBriefOfKind(kind), (brief) => {
        const kinds = kindsOf(brief);
        expect(kinds).not.toContain('call_back');
        expect(kinds).not.toContain('copy_number');
      }),
      { numRuns: RUNS },
    );
  });

  it('has no call_back when callbackAllowed is false, even for a REAL confirmed brief', () => {
    expect(kindsOf(baseBrief({ callbackAllowed: false }))).not.toContain('call_back');
  });

  it('has no call_back for a malformed confirmed number', () => {
    fc.assert(
      fc.property(arbBadNumber, (bad) => {
        expect(kindsOf(baseBrief({ phone: confirmed(bad) }))).not.toContain('call_back');
      }),
      { numRuns: RUNS },
    );
  });
});

// Feature: owner-deck, Property 8: SCAM never offers a callback path, whatever else is true
describe('Property 8: SCAM never offers a callback path, whatever else is true', () => {
  it('has no call_back and no copy_number for any SCAM brief', () => {
    fc.assert(
      fc.property(arbBriefOfKind('SCAM'), arbLang, (brief, lang) => {
        const kinds = kindsOf(brief, lang);
        expect(kinds).not.toContain('call_back');
        expect(kinds).not.toContain('copy_number');
      }),
      { numRuns: RUNS },
    );
  });

  it('has no tel: link anywhere in the view for a SCAM brief with a valid number', () => {
    fc.assert(
      fc.property(arbE164, fc.boolean(), fc.boolean(), fc.boolean(), (n, allowed, tappable, dnc) => {
        const b = baseBrief({
          kind: 'SCAM',
          phone: confirmed(n),
          callbackAllowed: allowed,
          phoneTappable: tappable,
          doNotCallBack: dnc,
        });
        const view = buildSlipView(b, 'en', fakeI18n);
        expect(view.telHref).toBeNull();
        expect(JSON.stringify(view)).not.toContain('tel:');
        expect(view.actions.every((a) => a.kind === 'mark_read' || a.kind === 'block_caller')).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it('offers block_caller and the scam danger state', () => {
    fc.assert(
      fc.property(arbBriefOfKind('SCAM'), (brief) => {
        const view = buildSlipView(brief, brief.ownerLang, fakeI18n);
        expect(view.actions.map((a) => a.kind)).toContain('block_caller');
        expect(view.dangerState).toBe('scam');
      }),
      { numRuns: RUNS },
    );
  });

  it('puts the Reason_Line first for SCAM, even when the brief flag says otherwise', () => {
    fc.assert(
      fc.property(arbBriefOfKind('SCAM'), (brief) => {
        const view = buildSlipView({ ...brief, reasonFirst: false }, brief.ownerLang, fakeI18n);
        expect(view.reasonFirst).toBe(true);
        expect(view.reasonLine).not.toBeNull();
      }),
      { numRuns: RUNS },
    );
  });
});

describe('slip view examples', () => {
  it('From: the model-heard name is marked heard', () => {
    const view = buildSlipView(baseBrief({ callerName: 'Aziz' }), 'en', fakeI18n);
    expect(view.from).toBe('Aziz');
    expect(view.fromHeard).toBe(true);
  });

  it('From: no name falls back to the unknown caller text and is not heard', () => {
    const view = buildSlipView(baseBrief({ callerName: null }), 'en', fakeI18n);
    expect(view.from).toBe(fakeI18n('deck_unknown_caller'));
    expect(view.fromHeard).toBe(false);
  });

  it('Phone: a confirmed number shows the digits and the confirmed text', () => {
    const view = buildSlipView(baseBrief(), 'en', fakeI18n);
    expect(view.phoneText.replace(/\D/g, '')).toContain('992900000000');
    expect(view.phoneText).toContain('deck_phone_confirmed');
  });

  it('Phone: refused and withheld use their own texts and show no digits', () => {
    const refused = buildSlipView(baseBrief({ phone: { status: 'refused' } }), 'en', fakeI18n);
    const withheld = buildSlipView(baseBrief({ phone: { status: 'withheld' } }), 'en', fakeI18n);
    expect(refused.phoneText).toBe(fakeI18n('deck_phone_refused'));
    expect(withheld.phoneText).toBe(fakeI18n('deck_phone_withheld'));
  });

  it('Language: caller language and owner language fill the language line', () => {
    const view = buildSlipView(baseBrief({ callerLang: 'ru', ownerLang: 'en' }), 'en', fakeI18n);
    expect(view.languageText).toBe(
      fakeI18n('deck_language_line', {
        caller: fakeI18n('deck_lang_ru'),
        owner: fakeI18n('deck_lang_en'),
      }),
    );
  });

  it('message is the summary', () => {
    const view = buildSlipView(baseBrief({ summary: 'Wants to see the car.' }), 'en', fakeI18n);
    expect(view.message).toBe('Wants to see the car.');
  });

  it('keeps markup and links in caller text as the same plain string', () => {
    const text = '<b>x</b> see http://example.invalid/pay';
    const view = buildSlipView(baseBrief({ summary: text, reason: text }), 'en', fakeI18n);
    expect(view.message).toBe(text);
    expect(view.reasonLine).toBe(text);
    expect(view.actions.every((a) => a.kind !== 'call_back' || a.href.startsWith('tel:+'))).toBe(true);
  });

  it('ticks: all four in the fixed order, on exactly for those in the brief', () => {
    const view = buildSlipView(baseBrief({ ticks: ['wants_to_meet', 'please_call'] }), 'en', fakeI18n);
    expect(view.ticks.map((t) => t.labelKey)).toEqual([
      'deck_tick_please_call',
      'deck_tick_will_call_again',
      'deck_tick_wants_to_meet',
      'deck_tick_urgent',
    ]);
    expect(view.ticks.map((t) => t.on)).toEqual([true, false, true, false]);
  });

  it('ticks: urgent shows as checked when brief.urgent is true (4.12)', () => {
    const view = buildSlipView(baseBrief({ ticks: ['urgent'], urgent: true }), 'en', fakeI18n);
    expect(view.ticks.find((t) => t.labelKey === 'deck_tick_urgent')?.on).toBe(true);
  });

  it('UNCLASSIFIED: the could-not-classify text is the reason line and the transcript is the message', () => {
    const b = baseBrief({
      kind: 'UNCLASSIFIED',
      confidence: null,
      reason: null,
      reasonKey: 'could_not_classify',
      summary: null,
      callerName: null,
      callbackAllowed: false,
      transcript: 'Caller: hello there',
    });
    const view = buildSlipView(b, 'en', fakeI18n);
    expect(view.reasonLine).toBe(fakeI18n('deck_could_not_classify'));
    expect(view.message).toBe('Caller: hello there');
    expect(view.dangerState).toBe('real');
    expect(view.actions.map((a) => a.kind)).not.toContain('call_back');
  });

  it('transcript note: set for the Tajik marker, null otherwise (4.7)', () => {
    const marked = buildSlipView(
      baseBrief({ transcriptMarker: 'auto_transcribed_check_wording' }),
      'en',
      fakeI18n,
    );
    const plain = buildSlipView(baseBrief({ transcriptMarker: null }), 'en', fakeI18n);
    expect(marked.transcriptNote).toBe(fakeI18n('deck_transcript_marker'));
    expect(plain.transcriptNote).toBeNull();
  });

  it('haunt: shows the m:ss total and the claimed-real flag when haunted (4.11)', () => {
    const view = buildSlipView(
      baseBrief({ kind: 'SCAM', haunted: true, hauntMs: 372_000, claimedRealWhileHaunted: true }),
      'en',
      fakeI18n,
    );
    expect(view.haunt).not.toBeNull();
    expect(view.haunt?.totalText).toContain('6:12');
    expect(view.haunt?.claimedRealWhileHaunted).toBe(true);
  });

  it('haunt: absent when the track was not haunted', () => {
    fc.assert(
      fc.property(arbBrief, (brief) => {
        const view = buildSlipView({ ...brief, haunted: false }, brief.ownerLang, fakeI18n);
        expect(view.haunt).toBeNull();
      }),
      { numRuns: RUNS },
    );
  });

  it('haunt: carries claimedRealWhileHaunted false when the caller did not claim it', () => {
    const view = buildSlipView(
      baseBrief({ kind: 'SCAM', haunted: true, hauntMs: 60_000, claimedRealWhileHaunted: false }),
      'en',
      fakeI18n,
    );
    expect(view.haunt?.claimedRealWhileHaunted).toBe(false);
  });

  it('REAL with a confirmed number: Call back and Copy number (5.1, 5.2)', () => {
    const view = buildSlipView(baseBrief(), 'en', fakeI18n);
    expect(view.actions.map((a) => a.kind)).toEqual(
      expect.arrayContaining(['call_back', 'copy_number']),
    );
    expect(view.telHref).toBe('tel:+992900000000');
    const cb = view.actions.find((a) => a.kind === 'call_back');
    expect(cb?.kind === 'call_back' && cb.numberText.replace(/\D/g, '')).toContain('992900000000');
  });

  it('REAL with a refused number: no call back (5.1)', () => {
    const b = baseBrief({ phone: { status: 'refused' }, callbackAllowed: false });
    expect(kindsOf(b)).not.toContain('call_back');
  });

  it('SALES: mark_read is offered and there is no call back (5.6, 5.7)', () => {
    const kinds = kindsOf(baseBrief({ kind: 'SALES', callbackAllowed: false }));
    expect(kinds).toContain('mark_read');
    expect(kinds).not.toContain('call_back');
    expect(kinds).not.toContain('copy_number');
  });

  it('SCAM: reason first, danger scam, block_caller offered (5.5, 5.8, 6.5)', () => {
    const view = buildSlipView(
      baseBrief({
        kind: 'SCAM',
        reason: 'Asked for an SMS code and claimed to be your bank.',
        callbackAllowed: false,
        doNotCallBack: true,
        phoneTappable: false,
        reasonFirst: true,
      }),
      'en',
      fakeI18n,
    );
    expect(view.reasonFirst).toBe(true);
    expect(view.reasonLine).toBe('Asked for an SMS code and claimed to be your bank.');
    expect(view.dangerState).toBe('scam');
    expect(view.actions.map((a) => a.kind)).toContain('block_caller');
  });

  it('non-SCAM briefs from the real builder do not put the Reason_Line first', () => {
    fc.assert(
      fc.property(arbBuiltBrief, (brief) => {
        const view = buildSlipView(brief, brief.ownerLang, fakeI18n);
        expect(view.reasonFirst).toBe(brief.kind === 'SCAM');
      }),
      { numRuns: RUNS },
    );
  });
});
