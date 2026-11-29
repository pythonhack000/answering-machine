import { describe, expect, it } from 'vitest';
import { buildBrief } from '../../src/core/classifier/brief';
import type { CallFacts } from '../../src/core/classifier/brief';
import type { Classification, ParseError } from '../../src/core/classifier/schema';
import { asE164 } from '../../src/core/phone/e164';
import type { Lang, Result } from '../../src/core/types';

// Invented numbers in the reserved +992 90 000 0000 style (privacy.md section 7).
const CONFIRMED = asE164('+992900000000');
const MODEL_NUMBER = asE164('+992900000001');

function classification(overrides: Partial<Classification> = {}): Classification {
  return {
    kind: 'REAL',
    confidence: 0.9,
    reason: 'Asked about the mileage and offered to see the car on Saturday.',
    summary: 'Saw the listing. Can come on Saturday morning.',
    callerName: 'Aziz',
    callbackNumber: null,
    numberRefused: false,
    ticks: ['please_call', 'wants_to_meet'],
    claimsReal: false,
    callerLang: 'ru',
    ...overrides,
  };
}

function ok(overrides: Partial<Classification> = {}): Result<Classification, ParseError> {
  return { ok: true, value: classification(overrides) };
}

function facts(overrides: Partial<CallFacts> = {}): CallFacts {
  return {
    confirmedNumber: CONFIRMED,
    numberRefused: false,
    callerLang: 'ru',
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
    quietHours: false,
    transcript: 'Caller: I saw the listing.',
    source: 'call',
    ...overrides,
  };
}

describe('buildBrief: REAL', () => {
  it('carries the classifier fields and the language pair', () => {
    const b = buildBrief(ok(), facts(), 'en');
    expect(b.kind).toBe('REAL');
    expect(b.confidence).toBe(0.9);
    expect(b.reason).toBe('Asked about the mileage and offered to see the car on Saturday.');
    expect(b.reasonKey).toBeNull();
    expect(b.summary).toBe('Saw the listing. Can come on Saturday morning.');
    expect(b.callerName).toBe('Aziz');
    expect(b.ticks).toEqual(['please_call', 'wants_to_meet']);
    expect(b.callerLang).toBe('ru');
    expect(b.ownerLang).toBe('en');
    expect(b.transcript).toBe('Caller: I saw the listing.');
  });

  it('with a confirmed number allows call back and a tappable phone', () => {
    const b = buildBrief(ok(), facts(), 'en');
    expect(b.phone).toEqual({ status: 'confirmed', e164: CONFIRMED });
    expect(b.callbackAllowed).toBe(true);
    expect(b.phoneTappable).toBe(true);
    expect(b.doNotCallBack).toBe(false);
  });

  it('uses the confirmed number when the model gave a different one', () => {
    const b = buildBrief(ok({ callbackNumber: MODEL_NUMBER }), facts(), 'en');
    expect(b.phone).toEqual({ status: 'confirmed', e164: CONFIRMED });
  });

  it('with a refused number says refused and allows no call back', () => {
    const b = buildBrief(
      ok(),
      facts({ confirmedNumber: null, numberRefused: true }),
      'en',
    );
    expect(b.phone).toEqual({ status: 'refused' });
    expect(b.callbackAllowed).toBe(false);
    expect(b.phoneTappable).toBe(false);
    expect(b.doNotCallBack).toBe(false);
  });

  it('ignores a model number when the caller refused', () => {
    const b = buildBrief(
      ok({ callbackNumber: MODEL_NUMBER }),
      facts({ confirmedNumber: null, numberRefused: true }),
      'en',
    );
    expect(b.phone).toEqual({ status: 'refused' });
    expect(b.callbackAllowed).toBe(false);
  });

  it('with no number and no refusal says withheld and allows no call back', () => {
    const b = buildBrief(
      ok(),
      facts({ confirmedNumber: null, numberRefused: false }),
      'en',
    );
    expect(b.phone).toEqual({ status: 'withheld' });
    expect(b.callbackAllowed).toBe(false);
    expect(b.phoneTappable).toBe(false);
  });

  it('ignores a model number when the call ended before the number question', () => {
    const b = buildBrief(
      ok({ callbackNumber: MODEL_NUMBER }),
      facts({ confirmedNumber: null }),
      'en',
    );
    expect(b.phone).toEqual({ status: 'withheld' });
  });
});

describe('buildBrief: SALES', () => {
  it('allows no call back and no tappable phone, even with a confirmed number', () => {
    const b = buildBrief(
      ok({ kind: 'SALES', ticks: [], reason: 'Offered a service plan.' }),
      facts(),
      'en',
    );
    expect(b.kind).toBe('SALES');
    expect(b.callbackAllowed).toBe(false);
    expect(b.phoneTappable).toBe(false);
    expect(b.doNotCallBack).toBe(false);
  });
});

describe('buildBrief: SCAM', () => {
  const scam = ok({
    kind: 'SCAM',
    confidence: 0.97,
    reason: 'Asked for an SMS code and claimed to be your bank.',
    summary: 'Said the card was blocked. Asked for the code from an SMS.',
    callerName: null,
    ticks: ['urgent'],
  });

  it('puts the reason first and says do not call back', () => {
    const b = buildBrief(scam, facts(), 'en');
    expect(b.kind).toBe('SCAM');
    expect(b.reasonFirst).toBe(true);
    expect(b.doNotCallBack).toBe(true);
    expect(b.reason).toBe('Asked for an SMS code and claimed to be your bank.');
  });

  it('shows nothing tappable and allows no call back, even with a confirmed number', () => {
    const b = buildBrief(scam, facts(), 'en');
    expect(b.callbackAllowed).toBe(false);
    expect(b.phoneTappable).toBe(false);
  });

  it('does the same when the model returned a number', () => {
    const b = buildBrief(
      ok({ kind: 'SCAM', callbackNumber: MODEL_NUMBER }),
      facts({ confirmedNumber: null }),
      'en',
    );
    expect(b.callbackAllowed).toBe(false);
    expect(b.phoneTappable).toBe(false);
    expect(b.doNotCallBack).toBe(true);
  });
});

describe('buildBrief: classification failure', () => {
  const errors: readonly ParseError[] = [
    { code: 'empty' },
    { code: 'no_json' },
    { code: 'bad_json' },
    { code: 'bad_shape', field: 'kind' },
    { code: 'out_of_range', field: 'confidence' },
  ];

  for (const error of errors) {
    it(`gives UNCLASSIFIED for a parse error: ${error.code}`, () => {
      const b = buildBrief({ ok: false, error }, facts(), 'en');
      expect(b.kind).toBe('UNCLASSIFIED');
      expect(b.reasonKey).toBe('could_not_classify');
      expect(b.reason).toBeNull();
      expect(b.summary).toBeNull();
      expect(b.confidence).toBeNull();
      expect(b.callbackAllowed).toBe(false);
      expect(b.doNotCallBack).toBe(false);
      expect(b.phoneTappable).toBe(false);
    });
  }

  it("gives the same for 'failed_twice'", () => {
    const b = buildBrief('failed_twice', facts(), 'en');
    expect(b.kind).toBe('UNCLASSIFIED');
    expect(b.reasonKey).toBe('could_not_classify');
    expect(b.callbackAllowed).toBe(false);
    expect(b.doNotCallBack).toBe(false);
  });

  it('keeps the transcript and the owner language', () => {
    const b = buildBrief('failed_twice', facts({ transcript: 'Caller: hello.' }), 'ru');
    expect(b.transcript).toBe('Caller: hello.');
    expect(b.ownerLang).toBe('ru');
  });

  it('never reports REAL or SCAM, even with a confirmed number', () => {
    const b = buildBrief({ ok: false, error: { code: 'empty' } }, facts(), 'en');
    expect(b.kind).not.toBe('REAL');
    expect(b.kind).not.toBe('SCAM');
    expect(b.callbackAllowed).toBe(false);
  });

  it('still takes the phone status from the call facts', () => {
    const b = buildBrief('failed_twice', facts({ confirmedNumber: null, numberRefused: true }), 'en');
    expect(b.phone).toEqual({ status: 'refused' });
  });
});

describe('buildBrief: Tajik transcript marker', () => {
  it('is set by code when the caller language is tg', () => {
    const b = buildBrief(ok(), facts({ callerLang: 'tg' }), 'en');
    expect(b.transcriptMarker).toBe('auto_transcribed_check_wording');
  });

  it('is absent for en and ru', () => {
    for (const lang of ['en', 'ru'] as const satisfies readonly Lang[]) {
      const b = buildBrief(ok(), facts({ callerLang: lang }), 'en');
      expect(b.transcriptMarker).toBeNull();
    }
  });

  it('is set on an unclassified brief for a tg caller', () => {
    const b = buildBrief('failed_twice', facts({ callerLang: 'tg' }), 'en');
    expect(b.transcriptMarker).toBe('auto_transcribed_check_wording');
  });

  it('does not depend on the owner language or the model caller language', () => {
    const b = buildBrief(ok({ callerLang: 'en' }), facts({ callerLang: 'tg' }), 'ru');
    expect(b.callerLang).toBe('tg');
    expect(b.transcriptMarker).toBe('auto_transcribed_check_wording');
  });
});

describe('buildBrief: quiet hours', () => {
  it('drops the urgent tick and sets urgent false', () => {
    const b = buildBrief(
      ok({ ticks: ['please_call', 'urgent'] }),
      facts({ quietHours: true }),
      'en',
    );
    expect(b.urgent).toBe(false);
    expect(b.ticks).toEqual(['please_call']);
  });

  it('keeps the urgent tick outside quiet hours', () => {
    const b = buildBrief(
      ok({ ticks: ['please_call', 'urgent'] }),
      facts({ quietHours: false }),
      'en',
    );
    expect(b.urgent).toBe(true);
    expect(b.ticks).toEqual(['please_call', 'urgent']);
  });

  it('is not urgent without the tick', () => {
    const b = buildBrief(ok({ ticks: ['please_call'] }), facts(), 'en');
    expect(b.urgent).toBe(false);
  });

  it('is not urgent when the call could not be classified', () => {
    const b = buildBrief('failed_twice', facts({ quietHours: true }), 'en');
    expect(b.urgent).toBe(false);
  });
});

describe('buildBrief: haunted calls', () => {
  const hauntedFacts = facts({ haunted: true, hauntMs: 372_000 });

  it('carries haunted and the Haunt time from the call facts', () => {
    const b = buildBrief(ok({ kind: 'SCAM' }), hauntedFacts, 'en');
    expect(b.haunted).toBe(true);
    expect(b.hauntMs).toBe(372_000);
    expect(b.claimedRealWhileHaunted).toBe(false);
  });

  it('is not haunted when the call facts say so', () => {
    const b = buildBrief(ok(), facts({ haunted: false, hauntMs: null }), 'en');
    expect(b.haunted).toBe(false);
    expect(b.hauntMs).toBeNull();
    expect(b.claimedRealWhileHaunted).toBe(false);
  });

  it('sets claimedRealWhileHaunted from the machine flag', () => {
    const b = buildBrief(
      ok({ kind: 'SCAM', claimsReal: false }),
      facts({ haunted: true, hauntMs: 60_000, claimedRealWhileHaunted: true }),
      'en',
    );
    expect(b.claimedRealWhileHaunted).toBe(true);
  });

  it('sets claimedRealWhileHaunted from the model claimsReal flag, even for SCAM', () => {
    const b = buildBrief(ok({ kind: 'SCAM', claimsReal: true }), hauntedFacts, 'en');
    expect(b.kind).toBe('SCAM');
    expect(b.claimedRealWhileHaunted).toBe(true);
  });

  it('sets claimedRealWhileHaunted when both signals are present', () => {
    const b = buildBrief(
      ok({ claimsReal: true }),
      facts({ haunted: true, hauntMs: 1_000, claimedRealWhileHaunted: true }),
      'en',
    );
    expect(b.claimedRealWhileHaunted).toBe(true);
  });

  it('does not set claimedRealWhileHaunted from the model flag when the call was not haunted', () => {
    const b = buildBrief(ok({ claimsReal: true }), facts({ haunted: false }), 'en');
    expect(b.claimedRealWhileHaunted).toBe(false);
  });

  it('keeps the haunted fields on an unclassified brief', () => {
    const b = buildBrief(
      'failed_twice',
      facts({ haunted: true, hauntMs: 90_000, claimedRealWhileHaunted: true }),
      'en',
    );
    expect(b.haunted).toBe(true);
    expect(b.hauntMs).toBe(90_000);
    expect(b.claimedRealWhileHaunted).toBe(true);
  });
});

describe('buildBrief: check a message', () => {
  it('gives phone withheld and no call back', () => {
    const b = buildBrief(
      ok({ kind: 'SCAM', callbackNumber: MODEL_NUMBER }),
      facts({ confirmedNumber: null, source: 'check_message', callerLang: 'en' }),
      'en',
    );
    expect(b.phone).toEqual({ status: 'withheld' });
    expect(b.callbackAllowed).toBe(false);
    expect(b.phoneTappable).toBe(false);
  });

  it('gives phone withheld for a REAL message too', () => {
    const b = buildBrief(
      ok({ callbackNumber: MODEL_NUMBER }),
      facts({ confirmedNumber: null, source: 'check_message' }),
      'en',
    );
    expect(b.phone).toEqual({ status: 'withheld' });
    expect(b.callbackAllowed).toBe(false);
  });
});

describe('buildBrief: confidence', () => {
  it('shows the model kind whatever the confidence', () => {
    expect(buildBrief(ok({ kind: 'SCAM', confidence: 0.01 }), facts(), 'en').kind).toBe('SCAM');
    expect(buildBrief(ok({ kind: 'REAL', confidence: 0.99 }), facts(), 'en').kind).toBe('REAL');
  });

  it('changes only the confidence field when confidence changes', () => {
    const low = buildBrief(ok({ confidence: 0.1 }), facts(), 'en');
    const high = buildBrief(ok({ confidence: 0.9 }), facts(), 'en');
    expect({ ...low, confidence: 0 }).toEqual({ ...high, confidence: 0 });
    expect(low.confidence).toBe(0.1);
    expect(high.confidence).toBe(0.9);
  });
});

describe('buildBrief: output', () => {
  it('survives a JSON round trip unchanged', () => {
    const b = buildBrief(ok(), facts(), 'en');
    expect(JSON.parse(JSON.stringify(b))).toEqual(b);
  });

  it('does not mutate its inputs', () => {
    const parsed = ok({ ticks: ['urgent', 'please_call'] });
    const f = facts({ quietHours: true });
    const before = JSON.stringify([parsed, f]);
    buildBrief(parsed, f, 'en');
    expect(JSON.stringify([parsed, f])).toBe(before);
  });
});
