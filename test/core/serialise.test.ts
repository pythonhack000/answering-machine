import { describe, expect, it } from 'vitest';
import { asE164 } from '../../src/core/phone/e164';
import { CLASSIFIER_JSON_SCHEMA } from '../../src/core/classifier/schema';
import type { Classification } from '../../src/core/classifier/schema';
import { serialiseClassification } from '../../src/core/classifier/serialise';

const NUMBER = asE164('+992900000000');

function make(overrides: Partial<Classification> = {}): Classification {
  return {
    kind: 'REAL',
    confidence: 0.9,
    reason: 'Asked about the listing and gave a name.',
    summary: 'Saw the listing. Can come on Saturday.',
    callerName: 'Aziz',
    callbackNumber: NUMBER,
    numberRefused: false,
    ticks: ['please_call', 'wants_to_meet'],
    claimsReal: false,
    callerLang: 'ru',
    ...overrides,
  };
}

const WIRE_KEYS = [
  'kind',
  'confidence',
  'reason',
  'summary',
  'caller_name',
  'callback_number',
  'number_refused',
  'ticks',
  'claims_real',
  'caller_lang',
];

describe('serialiseClassification: wire keys', () => {
  it('writes exactly the snake_case keys of the wire format', () => {
    expect(Object.keys(serialiseClassification(make())).sort()).toEqual([...WIRE_KEYS].sort());
  });

  it('writes every property named in the classifier JSON schema', () => {
    const out = serialiseClassification(make());
    for (const key of Object.keys(CLASSIFIER_JSON_SCHEMA.properties)) {
      expect(out).toHaveProperty(key);
    }
  });

  it('writes no camelCase key', () => {
    const keys = Object.keys(serialiseClassification(make()));
    for (const key of keys) {
      expect(key).toBe(key.toLowerCase());
    }
    expect(keys).not.toContain('callerName');
    expect(keys).not.toContain('callbackNumber');
    expect(keys).not.toContain('numberRefused');
    expect(keys).not.toContain('claimsReal');
    expect(keys).not.toContain('callerLang');
  });

  it('uses `kind`, not `type`', () => {
    const out = serialiseClassification(make());
    expect(out).toHaveProperty('kind', 'REAL');
    expect(out).not.toHaveProperty('type');
  });
});

describe('serialiseClassification: values', () => {
  it('carries every field value under its wire key', () => {
    expect(serialiseClassification(make())).toEqual({
      kind: 'REAL',
      confidence: 0.9,
      reason: 'Asked about the listing and gave a name.',
      summary: 'Saw the listing. Can come on Saturday.',
      caller_name: 'Aziz',
      callback_number: '+992900000000',
      number_refused: false,
      ticks: ['please_call', 'wants_to_meet'],
      claims_real: false,
      caller_lang: 'ru',
    });
  });

  it('keeps null fields as null and does not drop the keys', () => {
    const out = serialiseClassification(
      make({ callerName: null, callbackNumber: null, callerLang: null }),
    );
    expect(out).toHaveProperty('caller_name', null);
    expect(out).toHaveProperty('callback_number', null);
    expect(out).toHaveProperty('caller_lang', null);
  });

  it('keeps an empty ticks array', () => {
    expect(serialiseClassification(make({ ticks: [] }))).toHaveProperty('ticks', []);
  });

  it('keeps false booleans', () => {
    const out = serialiseClassification(make({ numberRefused: false, claimsReal: false }));
    expect(out).toHaveProperty('number_refused', false);
    expect(out).toHaveProperty('claims_real', false);
  });

  it('keeps true booleans', () => {
    const out = serialiseClassification(
      make({ callbackNumber: null, numberRefused: true, claimsReal: true }),
    );
    expect(out).toHaveProperty('number_refused', true);
    expect(out).toHaveProperty('claims_real', true);
  });

  it('writes a SCAM with no number', () => {
    const out = serialiseClassification(
      make({ kind: 'SCAM', callbackNumber: null, ticks: ['urgent'] }),
    );
    expect(out).toHaveProperty('kind', 'SCAM');
    expect(out).toHaveProperty('callback_number', null);
  });

  it('writes confidence at the bounds', () => {
    expect(serialiseClassification(make({ confidence: 0 }))).toHaveProperty('confidence', 0);
    expect(serialiseClassification(make({ confidence: 1 }))).toHaveProperty('confidence', 1);
  });

  it('does not change the text fields', () => {
    const c = make({
      reason: 'Said {"a": 1} and "quoted" text with a \\ backslash.',
      summary: 'Спросил про код.',
    });
    const out = serialiseClassification(c);
    expect(out).toHaveProperty('reason', c.reason);
    expect(out).toHaveProperty('summary', c.summary);
  });
});

describe('serialiseClassification: JSON-safe output', () => {
  it('survives JSON.stringify and JSON.parse unchanged', () => {
    const out = serialiseClassification(make());
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it('survives the same round trip with null fields and no ticks', () => {
    const out = serialiseClassification(
      make({ callerName: null, callbackNumber: null, callerLang: null, ticks: [] }),
    );
    expect(JSON.parse(JSON.stringify(out))).toEqual(out);
  });

  it('holds no undefined value', () => {
    const out = serialiseClassification(make({ callerName: null, callbackNumber: null }));
    for (const value of Object.values(out)) {
      expect(value).not.toBeUndefined();
    }
  });

  it('keeps the same number of keys after a JSON round trip', () => {
    const out = serialiseClassification(make({ callerName: null }));
    expect(Object.keys(JSON.parse(JSON.stringify(out)) as object)).toHaveLength(
      Object.keys(out).length,
    );
  });

  it('writes a plain array for ticks, not a shared reference', () => {
    const ticks: Classification['ticks'] = ['urgent'];
    const out = serialiseClassification(make({ ticks }));
    const written = out['ticks'];
    expect(Array.isArray(written)).toBe(true);
    expect(written).not.toBe(ticks);
  });

  it('does not mutate its input', () => {
    const c = make();
    const before = JSON.stringify(c);
    serialiseClassification(c);
    expect(JSON.stringify(c)).toBe(before);
  });

  it('gives equal output for equal input', () => {
    expect(serialiseClassification(make())).toEqual(serialiseClassification(make()));
  });
});
