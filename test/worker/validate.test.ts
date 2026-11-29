// @project core
import { describe, expect, it } from 'vitest';
import {
  parseAudioMs,
  validateCallEventRequest,
  validateCheckRequest,
  validateDeleteAll,
  validateHauntRequest,
  validateId,
  validatePin,
  validatePutCaller,
  validatePutSettings,
  validatePutTrackCaller,
  validateSetupRequest,
  validateStartRequest,
  validateTurnHeaders,
} from '../../src/worker/validate';

// W39 (US-02.5, US-08.1, US-12.1, 12.2, US-14.2, US-21.2, US-25.2, US-26).
// Request validators for the Worker. The task text leaves the signatures open,
// so this file pins them. Every validator is pure, never throws, and returns a
// `Result<T, E>` (`{ ok: true, value }` or `{ ok: false, error }`). `E` is an
// `ErrorCode` of src/shared/api.ts, so a handler can pass it to `apiError`.
//
// Shared rules:
// - The input is `unknown` (parsed JSON). Anything that is not a plain object
//   (null, an array, a string, a number) gives `bad_request`.
// - Unknown fields are ignored and are not copied into the value.
// - Strings are bounded. Enumerations are exact (case-sensitive).
// - Strings the owner or caller types have control characters stripped; names
//   and greetings are also trimmed.
//
//   validateStartRequest(input)
//     -> Result<{ lang: Lang; page: PageId; deviceId: string | null }, 'bad_request'>
//        `lang` is exactly en, ru or tg. `page` goes through `resolvePage`, so an
//        unknown or non-string page becomes `default`; a page string longer than
//        64 characters is rejected. `deviceId` must match `^[A-Za-z0-9_-]{16,64}$`;
//        anything else (wrong shape, too long, not a string) becomes `null`, it
//        never rejects the call.
//
//   validateCallEventRequest(input, headerToken: string | null)
//     -> Result<{ token: string; seq: number; event: CallerEvent }, 'bad_request'>
//        The token is the body `token` when it is a valid string, else
//        `headerToken`. A valid token matches `^[A-Za-z0-9_-]{16,64}$`; with no
//        valid token anywhere the result is `bad_request`. `seq` is an integer >= 0.
//        `event.tag` is one of the nine caller tags. `digits_typed` needs `digits`
//        matching `^[0-9+ ()\-.]{1,32}$`. The value's event holds only `tag`
//        (and `digits` for `digits_typed`).
//
//   validateTurnHeaders(headers: Headers)
//     -> Result<{ token: string; seq: number; audioMs: number },
//               'bad_request' | 'audio_too_long'>
//        Reads X-Call-Token (same shape as above), X-Call-Seq (integer >= 0, plain
//        decimal digits) and X-Audio-Ms (see parseAudioMs with a 60 000 cap).
//
//   parseAudioMs(headers: Headers, maxMs: number)
//     -> Result<number, 'bad_request' | 'audio_too_long'>
//        X-Audio-Ms must be plain decimal digits. Missing, empty, negative,
//        fractional or exponent forms give `bad_request`. A value above `maxMs`
//        gives `audio_too_long`. `maxMs` itself is accepted.
//
//   validatePutSettings(input) -> Result<PutSettingsRequest, 'bad_request'>
//        All five fields are required. Time is HH:MM 24-hour with two digits each.
//        `tz` must be accepted by `Intl.DateTimeFormat`. `defaultRule` is answer,
//        ignore or haunt. The country config: `callingCode` 1 to 3 digits,
//        `nationalLength` a non-empty list of positive integers with
//        `callingCode.length + n <= 15`, `trunkPrefix` null or 1 to 3 digits.
//        A body that contains `retentionDays` (any value) is rejected, because it
//        is read-only (US-26.6). `hasGreetingClip` is an unknown field and ignored.
//
//   validatePutTrackCaller(input) -> Result<PutTrackCallerRequest, 'bad_request'>
//   validatePutCaller(input)      -> Result<PutCallerRequest, 'bad_request'>
//        `name` is 1 to 60 characters after control characters are stripped and the
//        text is trimmed (required for the track form, optional for the caller form).
//        `rule` is one of the five rules, `snoozeFor` one of 1h, tonight,
//        until_cleared, `personalGreeting` at most 200 characters, `hauntEnabled`
//        a boolean. The value holds only the fields that were present.
//
//   validateHauntRequest(input)
//     -> Result<{ action: 'start' | 'stop'; remember: boolean }, 'bad_request'>
//        `remember` defaults to false.
//
//   validateCheckRequest(input) -> Result<{ text: string }, 'bad_request'>
//        `text` has 1 to 4 000 characters (characters, not bytes) and is not only
//        white space.
//
//   validatePin(input: unknown) -> Result<string, 'bad_request'>
//        A string of 6 to 12 ASCII digits and nothing else.
//   validateSetupRequest(input) -> Result<{ pin: string }, 'bad_request'>
//
//   validateId(input: unknown) -> Result<string, 'not_found'>
//        A track or caller id: 22 characters from `[A-Za-z0-9_-]`. Anything else
//        is `not_found`, never `bad_request`, so ids cannot be probed (US-23.4).
//
//   validateDeleteAll(input) -> Result<{ confirm: 'delete-all' }, 'bad_request'>
//        `confirm` must be exactly the string "delete-all".

type R<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

function value<T, E>(r: R<T, E>): T {
  if (!r.ok) throw new Error(`expected ok, got error ${String(r.error)}`);
  return r.value;
}

function error<T, E>(r: R<T, E>): E {
  if (r.ok) throw new Error('expected an error, got ok');
  return r.error;
}

const NOT_OBJECTS: readonly unknown[] = [null, undefined, [], [{}], 'x', '', 7, true];

// 22 and 43 characters of base64url, invented.
const TOKEN = 'kQ1xAbCdEfGhIjKlMnOpQr';
const ID = 'AbCdEfGhIjKlMnOpQrStUv';

describe('validateStartRequest', () => {
  it('accepts a minimal body and fills the defaults', () => {
    expect(value(validateStartRequest({ lang: 'en' }))).toEqual({
      lang: 'en',
      page: 'default',
      deviceId: null,
    });
  });

  it.each(['en', 'ru', 'tg'])('accepts lang %s', (lang) => {
    expect(value(validateStartRequest({ lang })).lang).toBe(lang);
  });

  it.each(['EN', 'fr', '', 'en ', 'english', 7, null, undefined, ['en'], { v: 'en' }])(
    'rejects lang %j',
    (lang) => {
      expect(error(validateStartRequest({ lang }))).toBe('bad_request');
    },
  );

  it('rejects a missing lang', () => {
    expect(error(validateStartRequest({}))).toBe('bad_request');
  });

  it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
    expect(error(validateStartRequest(body))).toBe('bad_request');
  });

  it('keeps page100', () => {
    expect(value(validateStartRequest({ lang: 'ru', page: 'page100' })).page).toBe('page100');
  });

  it.each(['nope', '', 'PAGE100', 'page100 ', '__proto__', 'constructor', 'toString', 7, null, {}])(
    'turns the unknown page %j into default',
    (page) => {
      expect(value(validateStartRequest({ lang: 'en', page })).page).toBe('default');
    },
  );

  it('rejects a page string over 64 characters', () => {
    expect(error(validateStartRequest({ lang: 'en', page: 'p'.repeat(65) }))).toBe('bad_request');
    expect(value(validateStartRequest({ lang: 'en', page: 'p'.repeat(64) })).page).toBe('default');
  });

  it('accepts a valid deviceId', () => {
    const deviceId = 'k3J9-abc_DEF-1234';
    expect(value(validateStartRequest({ lang: 'en', deviceId })).deviceId).toBe(deviceId);
  });

  it('accepts a deviceId of 16 and of 64 characters', () => {
    expect(value(validateStartRequest({ lang: 'en', deviceId: 'a'.repeat(16) })).deviceId).toBe(
      'a'.repeat(16),
    );
    expect(value(validateStartRequest({ lang: 'en', deviceId: 'a'.repeat(64) })).deviceId).toBe(
      'a'.repeat(64),
    );
  });

  it.each([
    'a'.repeat(15),
    'a'.repeat(65),
    'a'.repeat(10_000),
    'abcdefghijklmnop qrs',
    'abcdefghijklmnop+/=',
    'abcdefghijklmnop\n',
    'abcdefghijklmnopé',
    '',
    12345678901234567890,
    null,
    true,
    {},
    ['a'.repeat(16)],
  ])('ignores the invalid deviceId %j without rejecting the call', (deviceId) => {
    const r = validateStartRequest({ lang: 'ru', deviceId });
    expect(value(r)).toEqual({ lang: 'ru', page: 'default', deviceId: null });
  });

  it('ignores unknown fields and does not copy them', () => {
    const v = value(validateStartRequest({ lang: 'en', rule: 'ignore', admin: true }));
    expect(Object.keys(v).sort()).toEqual(['deviceId', 'lang', 'page']);
  });

  it('is not fooled by a __proto__ key', () => {
    const body: unknown = JSON.parse('{"lang":"en","__proto__":{"lang":"ru"}}');
    expect(value(validateStartRequest(body)).lang).toBe('en');
  });
});

describe('validateCallEventRequest', () => {
  const bare = ['speech_done', 'silence', 'confirm_yes', 'confirm_no', 'keypad_opened', 'refused_number', 'haunt_tick', 'hangup'];

  it.each(bare)('accepts the caller tag %s', (tag) => {
    const v = value(validateCallEventRequest({ token: TOKEN, seq: 3, event: { tag } }, null));
    expect(v).toEqual({ token: TOKEN, seq: 3, event: { tag } });
  });

  it('accepts digits_typed with digits', () => {
    const v = value(
      validateCallEventRequest(
        { token: TOKEN, seq: 4, event: { tag: 'digits_typed', digits: '+992 90 000 0000' } },
        null,
      ),
    );
    expect(v.event).toEqual({ tag: 'digits_typed', digits: '+992 90 000 0000' });
  });

  it('accepts exactly nine caller tags', () => {
    expect(bare.length + 1).toBe(9);
  });

  it.each([
    'caller_turn',
    'model_turn',
    'model_invalid_twice',
    'owner_haunt',
    'owner_stop',
    'rate_limited',
    'budget_spent',
    'start',
    'finish',
    'nope',
    '',
    'HANGUP',
    'hangup ',
    'constructor',
    '__proto__',
  ])('rejects the tag %j', (tag) => {
    expect(error(validateCallEventRequest({ token: TOKEN, seq: 1, event: { tag } }, null))).toBe(
      'bad_request',
    );
  });

  it.each([undefined, null, 'hangup', 7, [], [{ tag: 'hangup' }], {}, { tag: 7 }, { tag: null }])(
    'rejects the event %j',
    (event) => {
      expect(error(validateCallEventRequest({ token: TOKEN, seq: 1, event }, null))).toBe('bad_request');
    },
  );

  it('rejects an object tag that stringifies to a caller tag', () => {
    const tag = { toString: () => 'hangup' };
    expect(error(validateCallEventRequest({ token: TOKEN, seq: 1, event: { tag } }, null))).toBe(
      'bad_request',
    );
  });

  it.each(['+992 90 000 0000', '(992) 90-000.0000', '0', '1234567890', '+', ' ', '-.()', '9'.repeat(32)])(
    'accepts digits %j',
    (digits) => {
      const v = value(
        validateCallEventRequest({ token: TOKEN, seq: 1, event: { tag: 'digits_typed', digits } }, null),
      );
      expect(v.event).toEqual({ tag: 'digits_typed', digits });
    },
  );

  it.each([
    '',
    '9'.repeat(33),
    '12a',
    '12\n',
    '\n12',
    '+992,90',
    '+992/90',
    '١٢٣',
    '１２３',
    '12\u0000',
    '12_3',
    7,
    null,
    undefined,
    ['1'],
  ])('rejects digits %j', (digits) => {
    expect(
      error(validateCallEventRequest({ token: TOKEN, seq: 1, event: { tag: 'digits_typed', digits } }, null)),
    ).toBe('bad_request');
  });

  it('requires digits for digits_typed', () => {
    expect(error(validateCallEventRequest({ token: TOKEN, seq: 1, event: { tag: 'digits_typed' } }, null))).toBe(
      'bad_request',
    );
  });

  it('does not copy extra fields into the event', () => {
    const v = value(
      validateCallEventRequest(
        { token: TOKEN, seq: 1, event: { tag: 'hangup', digits: '123', transcript: 'hi' }, extra: 1 },
        null,
      ),
    );
    expect(v).toEqual({ token: TOKEN, seq: 1, event: { tag: 'hangup' } });
  });

  it('takes the token from the header when the body has none', () => {
    const v = value(validateCallEventRequest({ seq: 2, event: { tag: 'hangup' } }, TOKEN));
    expect(v.token).toBe(TOKEN);
  });

  it('prefers a valid body token over the header', () => {
    const other = 'ZZZZZZZZZZZZZZZZZZZZZZ';
    const v = value(validateCallEventRequest({ token: TOKEN, seq: 2, event: { tag: 'hangup' } }, other));
    expect(v.token).toBe(TOKEN);
  });

  it('rejects a request with no token anywhere', () => {
    expect(error(validateCallEventRequest({ seq: 2, event: { tag: 'hangup' } }, null))).toBe('bad_request');
  });

  it.each(['short', 'a'.repeat(65), 'has space 1234567890', 'bad+char/1234567890=', '', 7, null])(
    'rejects the token %j',
    (token) => {
      expect(error(validateCallEventRequest({ token, seq: 1, event: { tag: 'hangup' } }, null))).toBe(
        'bad_request',
      );
    },
  );

  it.each([0, 1, 7, 1000])('accepts seq %j', (seq) => {
    expect(value(validateCallEventRequest({ token: TOKEN, seq, event: { tag: 'hangup' } }, null)).seq).toBe(seq);
  });

  it.each([-1, 1.5, '3', null, undefined, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60, [3], {}])(
    'rejects seq %j',
    (seq) => {
      expect(error(validateCallEventRequest({ token: TOKEN, seq, event: { tag: 'hangup' } }, null))).toBe(
        'bad_request',
      );
    },
  );

  it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
    expect(error(validateCallEventRequest(body, TOKEN))).toBe('bad_request');
  });
});

describe('audio headers', () => {
  const headers = (extra: Record<string, string>): Headers =>
    new Headers({ 'X-Call-Token': TOKEN, 'X-Call-Seq': '3', ...extra });

  describe('parseAudioMs', () => {
    it.each(['0', '1', '7400', '59999', '60000'])('accepts %s with a 60 000 cap', (ms) => {
      expect(value(parseAudioMs(new Headers({ 'X-Audio-Ms': ms }), 60_000))).toBe(Number(ms));
    });

    it('gives 400 for a missing header', () => {
      expect(error(parseAudioMs(new Headers(), 60_000))).toBe('bad_request');
    });

    it.each(['', ' ', '-1', '-0', '1.5', '7400.0', '1e3', '0x10', '12abc', 'abc', 'NaN', 'Infinity', '+5'])(
      'gives 400 for %j',
      (ms) => {
        expect(error(parseAudioMs(new Headers({ 'X-Audio-Ms': ms }), 60_000))).toBe('bad_request');
      },
    );

    it('gives audio_too_long above the cap', () => {
      expect(error(parseAudioMs(new Headers({ 'X-Audio-Ms': '60001' }), 60_000))).toBe('audio_too_long');
      expect(error(parseAudioMs(new Headers({ 'X-Audio-Ms': '999999999' }), 60_000))).toBe('audio_too_long');
    });

    it('gives audio_too_long, not bad_request, for a huge integer', () => {
      expect(error(parseAudioMs(new Headers({ 'X-Audio-Ms': '9'.repeat(30) }), 60_000))).toBe('audio_too_long');
    });

    it('uses the cap it is given (the 20 s clip)', () => {
      expect(value(parseAudioMs(new Headers({ 'X-Audio-Ms': '20000' }), 20_000))).toBe(20_000);
      expect(error(parseAudioMs(new Headers({ 'X-Audio-Ms': '20001' }), 20_000))).toBe('audio_too_long');
    });
  });

  describe('validateTurnHeaders', () => {
    it('accepts a valid turn', () => {
      expect(value(validateTurnHeaders(headers({ 'X-Audio-Ms': '7400' })))).toEqual({
        token: TOKEN,
        seq: 3,
        audioMs: 7400,
      });
    });

    it('accepts 60 000 ms and rejects 60 001 ms as audio_too_long', () => {
      expect(value(validateTurnHeaders(headers({ 'X-Audio-Ms': '60000' }))).audioMs).toBe(60_000);
      expect(error(validateTurnHeaders(headers({ 'X-Audio-Ms': '60001' })))).toBe('audio_too_long');
    });

    it('gives 400 for X-Audio-Ms missing, negative or not an integer', () => {
      expect(error(validateTurnHeaders(headers({})))).toBe('bad_request');
      expect(error(validateTurnHeaders(headers({ 'X-Audio-Ms': '-5' })))).toBe('bad_request');
      expect(error(validateTurnHeaders(headers({ 'X-Audio-Ms': '12.5' })))).toBe('bad_request');
    });

    it.each(['', '-1', '1.5', '1e2', 'abc', '+3'])('gives 400 for X-Call-Seq %j', (seq) => {
      expect(error(validateTurnHeaders(headers({ 'X-Audio-Ms': '100', 'X-Call-Seq': seq })))).toBe(
        'bad_request',
      );
    });

    it('gives 400 for a missing X-Call-Seq', () => {
      const h = new Headers({ 'X-Call-Token': TOKEN, 'X-Audio-Ms': '100' });
      expect(error(validateTurnHeaders(h))).toBe('bad_request');
    });

    it('accepts X-Call-Seq 0 and large integers', () => {
      expect(value(validateTurnHeaders(headers({ 'X-Audio-Ms': '1', 'X-Call-Seq': '0' }))).seq).toBe(0);
      expect(value(validateTurnHeaders(headers({ 'X-Audio-Ms': '1', 'X-Call-Seq': '123456' }))).seq).toBe(123_456);
    });

    it('gives 400 for a missing or malformed X-Call-Token', () => {
      expect(error(validateTurnHeaders(new Headers({ 'X-Call-Seq': '1', 'X-Audio-Ms': '1' })))).toBe('bad_request');
      expect(
        error(validateTurnHeaders(headers({ 'X-Audio-Ms': '1', 'X-Call-Token': 'not a token!!!!!!!!' }))),
      ).toBe('bad_request');
    });

    it('checks bad_request before audio_too_long when both apply', () => {
      expect(error(validateTurnHeaders(headers({ 'X-Audio-Ms': '70000', 'X-Call-Seq': 'x' })))).toBe('bad_request');
    });
  });
});

describe('validatePutSettings', () => {
  const good = {
    ownerLang: 'ru',
    defaultRule: 'answer',
    hauntEnabled: true,
    quietHours: { enabled: true, start: '22:00', end: '07:30', tz: 'Asia/Dushanbe' },
    defaultCountry: { callingCode: '992', nationalLength: [9], trunkPrefix: null },
  };
  const withField = (patch: Record<string, unknown>): Record<string, unknown> => ({ ...good, ...patch });
  const withQuiet = (patch: Record<string, unknown>): Record<string, unknown> =>
    withField({ quietHours: { ...good.quietHours, ...patch } });
  const withCountry = (patch: Record<string, unknown>): Record<string, unknown> =>
    withField({ defaultCountry: { ...good.defaultCountry, ...patch } });

  it('accepts a full valid body and returns it unchanged', () => {
    expect(value(validatePutSettings(good))).toEqual(good);
  });

  it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
    expect(error(validatePutSettings(body))).toBe('bad_request');
  });

  it.each(['ownerLang', 'defaultRule', 'hauntEnabled', 'quietHours', 'defaultCountry'])(
    'requires %s',
    (field) => {
      const body: Record<string, unknown> = { ...good };
      delete body[field];
      expect(error(validatePutSettings(body))).toBe('bad_request');
    },
  );

  it.each(['en', 'ru', 'tg'])('accepts ownerLang %s', (ownerLang) => {
    expect(value(validatePutSettings(withField({ ownerLang }))).ownerLang).toBe(ownerLang);
  });

  it.each(['fr', 'RU', '', null, 7])('rejects ownerLang %j', (ownerLang) => {
    expect(error(validatePutSettings(withField({ ownerLang })))).toBe('bad_request');
  });

  it('accepts hauntEnabled false and rejects a non-boolean', () => {
    expect(value(validatePutSettings(withField({ hauntEnabled: false }))).hauntEnabled).toBe(false);
    expect(error(validatePutSettings(withField({ hauntEnabled: 1 })))).toBe('bad_request');
    expect(error(validatePutSettings(withField({ hauntEnabled: 'true' })))).toBe('bad_request');
  });

  describe('defaultRule', () => {
    it.each(['answer', 'ignore', 'haunt'])('accepts %s', (defaultRule) => {
      expect(value(validatePutSettings(withField({ defaultRule }))).defaultRule).toBe(defaultRule);
    });

    it.each(['not_now', 'never', 'Answer', '', null, 7])('rejects %j', (defaultRule) => {
      expect(error(validatePutSettings(withField({ defaultRule })))).toBe('bad_request');
    });
  });

  describe('quiet hours', () => {
    it.each(['00:00', '07:30', '12:59', '23:59'])('accepts the time %s', (t) => {
      const v = value(validatePutSettings(withQuiet({ start: t, end: t })));
      expect(v.quietHours.start).toBe(t);
      expect(v.quietHours.end).toBe(t);
    });

    it.each(['24:00', '12:60', '7:30', '07:3', '0730', '07-30', '07:30:00', ' 07:30', '07:30 ', '', 'ab:cd', '-1:00', '٠٧:٣٠', 730, null])(
      'rejects the time %j',
      (t) => {
        expect(error(validatePutSettings(withQuiet({ start: t })))).toBe('bad_request');
        expect(error(validatePutSettings(withQuiet({ end: t })))).toBe('bad_request');
      },
    );

    it.each(['Asia/Dushanbe', 'Europe/Moscow', 'UTC', 'America/New_York'])('accepts the time zone %s', (tz) => {
      expect(value(validatePutSettings(withQuiet({ tz }))).quietHours.tz).toBe(tz);
    });

    it.each(['Not/AZone', 'Mars/Base', '', ' ', 'Asia/', '../etc/passwd', 'UTC+99', 7, null, {}])(
      'rejects the time zone %j',
      (tz) => {
        expect(error(validatePutSettings(withQuiet({ tz })))).toBe('bad_request');
      },
    );

    it('accepts start equal to end, which means off', () => {
      expect(value(validatePutSettings(withQuiet({ start: '08:00', end: '08:00' }))).quietHours.start).toBe('08:00');
    });

    it('accepts enabled false and rejects a non-boolean', () => {
      expect(value(validatePutSettings(withQuiet({ enabled: false }))).quietHours.enabled).toBe(false);
      expect(error(validatePutSettings(withQuiet({ enabled: 'yes' })))).toBe('bad_request');
    });

    it.each([null, 'x', 7, [], undefined])('rejects quietHours %j', (quietHours) => {
      expect(error(validatePutSettings(withField({ quietHours })))).toBe('bad_request');
    });

    it('requires every quietHours field', () => {
      for (const field of ['enabled', 'start', 'end', 'tz']) {
        const q: Record<string, unknown> = { ...good.quietHours };
        delete q[field];
        expect(error(validatePutSettings(withField({ quietHours: q })))).toBe('bad_request');
      }
    });
  });

  describe('defaultCountry', () => {
    it.each(['1', '44', '992'])('accepts callingCode %s', (callingCode) => {
      expect(value(validatePutSettings(withCountry({ callingCode }))).defaultCountry.callingCode).toBe(callingCode);
    });

    it.each(['', '+992', '99a', '1234', ' 992', '992 ', '٩٩٢', 992, null])('rejects callingCode %j', (callingCode) => {
      expect(error(validatePutSettings(withCountry({ callingCode })))).toBe('bad_request');
    });

    it('accepts several national lengths', () => {
      const v = value(validatePutSettings(withCountry({ nationalLength: [9, 10] })));
      expect(v.defaultCountry.nationalLength).toEqual([9, 10]);
    });

    it.each([[], [0], [-9], [9.5], ['9'], [null], [9, 'x'], '9', 9, null, {}])(
      'rejects nationalLength %j',
      (nationalLength) => {
        expect(error(validatePutSettings(withCountry({ nationalLength })))).toBe('bad_request');
      },
    );

    it('keeps callingCode length plus national length within 15 digits', () => {
      expect(value(validatePutSettings(withCountry({ callingCode: '992', nationalLength: [12] }))).defaultCountry.nationalLength).toEqual([12]);
      expect(error(validatePutSettings(withCountry({ callingCode: '992', nationalLength: [13] })))).toBe('bad_request');
      expect(value(validatePutSettings(withCountry({ callingCode: '1', nationalLength: [14] }))).defaultCountry.nationalLength).toEqual([14]);
      expect(error(validatePutSettings(withCountry({ callingCode: '1', nationalLength: [15] })))).toBe('bad_request');
      expect(error(validatePutSettings(withCountry({ callingCode: '992', nationalLength: [9, 13] })))).toBe('bad_request');
    });

    it.each([null, '0', '8', '00', '810'])('accepts trunkPrefix %j', (trunkPrefix) => {
      expect(value(validatePutSettings(withCountry({ trunkPrefix }))).defaultCountry.trunkPrefix).toBe(trunkPrefix);
    });

    it.each(['', 'a', '0123456', '+0', ' 0', 0, 8, [], {}])('rejects trunkPrefix %j', (trunkPrefix) => {
      expect(error(validatePutSettings(withCountry({ trunkPrefix })))).toBe('bad_request');
    });

    it.each([null, 'x', 7, [], undefined])('rejects defaultCountry %j', (defaultCountry) => {
      expect(error(validatePutSettings(withField({ defaultCountry })))).toBe('bad_request');
    });
  });

  describe('read-only fields', () => {
    it.each([30, 7, 0, null, '30'])('rejects a body with retentionDays %j', (retentionDays) => {
      expect(error(validatePutSettings(withField({ retentionDays })))).toBe('bad_request');
    });

    it('ignores hasGreetingClip and does not copy it', () => {
      const v = value(validatePutSettings(withField({ hasGreetingClip: true })));
      expect('hasGreetingClip' in v).toBe(false);
    });
  });

  it('ignores unknown fields and does not copy them', () => {
    const v = value(validatePutSettings(withField({ admin: true, pin: '123456' })));
    expect(Object.keys(v).sort()).toEqual(['defaultCountry', 'defaultRule', 'hauntEnabled', 'ownerLang', 'quietHours']);
  });

  it('does not copy unknown fields of the nested objects', () => {
    const v = value(
      validatePutSettings(
        withField({
          quietHours: { ...good.quietHours, extra: 1 },
          defaultCountry: { ...good.defaultCountry, extra: 1 },
        }),
      ),
    );
    expect(v).toEqual(good);
  });
});

describe('caller bodies', () => {
  describe('validatePutTrackCaller', () => {
    it('accepts a name alone', () => {
      expect(value(validatePutTrackCaller({ name: 'Aziz' }))).toEqual({ name: 'Aziz' });
    });

    it('accepts every field', () => {
      const body = {
        name: 'Aziz',
        rule: 'not_now',
        snoozeFor: '1h',
        personalGreeting: 'Mom, I am in class. I will call after four.',
        hauntEnabled: false,
      };
      expect(value(validatePutTrackCaller(body))).toEqual(body);
    });

    it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
      expect(error(validatePutTrackCaller(body))).toBe('bad_request');
    });

    it('requires a name', () => {
      expect(error(validatePutTrackCaller({ rule: 'ignore' }))).toBe('bad_request');
    });

    it('accepts a name of 1 and of 60 characters and rejects 0 and 61', () => {
      expect(value(validatePutTrackCaller({ name: 'A' })).name).toBe('A');
      expect(value(validatePutTrackCaller({ name: 'A'.repeat(60) })).name).toBe('A'.repeat(60));
      expect(error(validatePutTrackCaller({ name: '' }))).toBe('bad_request');
      expect(error(validatePutTrackCaller({ name: 'A'.repeat(61) }))).toBe('bad_request');
    });

    it('counts Cyrillic characters, not bytes', () => {
      expect(value(validatePutTrackCaller({ name: 'Я'.repeat(60) })).name).toBe('Я'.repeat(60));
    });

    it('strips control characters and trims', () => {
      expect(value(validatePutTrackCaller({ name: '  Az\u0000iz\u0007\n ' })).name).toBe('Aziz');
    });

    it('rejects a name that is empty after stripping and trimming', () => {
      expect(error(validatePutTrackCaller({ name: '\u0000\u0001' }))).toBe('bad_request');
      expect(error(validatePutTrackCaller({ name: '   ' }))).toBe('bad_request');
    });

    it.each([7, null, ['Aziz'], {}, true])('rejects the non-string name %j', (name) => {
      expect(error(validatePutTrackCaller({ name }))).toBe('bad_request');
    });

    it.each(['answer', 'ignore', 'haunt', 'not_now', 'never'])('accepts rule %s', (rule) => {
      expect(value(validatePutTrackCaller({ name: 'A', rule })).rule).toBe(rule);
    });

    it.each(['Ignore', 'block', '', null, 7, 'always'])('rejects rule %j', (rule) => {
      expect(error(validatePutTrackCaller({ name: 'A', rule }))).toBe('bad_request');
    });

    it.each(['1h', 'tonight', 'until_cleared'])('accepts snoozeFor %s', (snoozeFor) => {
      expect(value(validatePutTrackCaller({ name: 'A', snoozeFor })).snoozeFor).toBe(snoozeFor);
    });

    it.each(['2h', '1H', '', 'tomorrow', null, 3600, 'forever'])('rejects snoozeFor %j', (snoozeFor) => {
      expect(error(validatePutTrackCaller({ name: 'A', snoozeFor }))).toBe('bad_request');
    });

    it('accepts a personalGreeting of 200 characters and rejects 201', () => {
      expect(value(validatePutTrackCaller({ name: 'A', personalGreeting: 'g'.repeat(200) })).personalGreeting).toBe(
        'g'.repeat(200),
      );
      expect(error(validatePutTrackCaller({ name: 'A', personalGreeting: 'g'.repeat(201) }))).toBe('bad_request');
    });

    it('strips control characters from the personalGreeting', () => {
      expect(value(validatePutTrackCaller({ name: 'A', personalGreeting: 'Hi\u0000 there\u0008' })).personalGreeting).toBe(
        'Hi there',
      );
    });

    it.each([7, null, ['x'], {}])('rejects the non-string personalGreeting %j', (personalGreeting) => {
      expect(error(validatePutTrackCaller({ name: 'A', personalGreeting }))).toBe('bad_request');
    });

    it.each([1, 0, 'true', null, 'yes'])('rejects the non-boolean hauntEnabled %j', (hauntEnabled) => {
      expect(error(validatePutTrackCaller({ name: 'A', hauntEnabled }))).toBe('bad_request');
    });

    it('accepts hauntEnabled true and false', () => {
      expect(value(validatePutTrackCaller({ name: 'A', hauntEnabled: true })).hauntEnabled).toBe(true);
      expect(value(validatePutTrackCaller({ name: 'A', hauntEnabled: false })).hauntEnabled).toBe(false);
    });

    it('ignores unknown fields and does not copy them', () => {
      const v = value(validatePutTrackCaller({ name: 'A', id: 'x', deviceHash: 'abc', snoozeUntilMs: 5 }));
      expect(v).toEqual({ name: 'A' });
    });
  });

  describe('validatePutCaller', () => {
    it('accepts an empty body', () => {
      expect(value(validatePutCaller({}))).toEqual({});
    });

    it('returns only the fields that were present', () => {
      expect(value(validatePutCaller({ rule: 'never' }))).toEqual({ rule: 'never' });
    });

    it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
      expect(error(validatePutCaller(body))).toBe('bad_request');
    });

    it('applies the same name rules when a name is present', () => {
      expect(value(validatePutCaller({ name: ' Aziz ' })).name).toBe('Aziz');
      expect(error(validatePutCaller({ name: '' }))).toBe('bad_request');
      expect(error(validatePutCaller({ name: 'A'.repeat(61) }))).toBe('bad_request');
    });

    it('applies the same rule, snooze, greeting and haunt checks', () => {
      expect(error(validatePutCaller({ rule: 'block' }))).toBe('bad_request');
      expect(error(validatePutCaller({ snoozeFor: '5h' }))).toBe('bad_request');
      expect(error(validatePutCaller({ personalGreeting: 'g'.repeat(201) }))).toBe('bad_request');
      expect(error(validatePutCaller({ hauntEnabled: 'no' }))).toBe('bad_request');
    });

    it('accepts every field together', () => {
      const body = {
        name: 'Aziz',
        rule: 'not_now',
        snoozeFor: 'tonight',
        personalGreeting: 'Hello.',
        hauntEnabled: true,
      };
      expect(value(validatePutCaller(body))).toEqual(body);
    });

    it('ignores unknown fields and does not copy them', () => {
      expect(value(validatePutCaller({ rule: 'answer', matchesDevice: true }))).toEqual({ rule: 'answer' });
    });
  });
});

describe('validateHauntRequest', () => {
  it.each(['start', 'stop'])('accepts action %s', (action) => {
    expect(value(validateHauntRequest({ action }))).toEqual({ action, remember: false });
  });

  it('keeps remember when it is a boolean', () => {
    expect(value(validateHauntRequest({ action: 'start', remember: true }))).toEqual({
      action: 'start',
      remember: true,
    });
    expect(value(validateHauntRequest({ action: 'stop', remember: false })).remember).toBe(false);
  });

  it.each(['Start', 'pause', '', null, 7, undefined, ['start']])('rejects action %j', (action) => {
    expect(error(validateHauntRequest({ action }))).toBe('bad_request');
  });

  it.each([1, 0, 'true', null])('rejects the non-boolean remember %j', (remember) => {
    expect(error(validateHauntRequest({ action: 'start', remember }))).toBe('bad_request');
  });

  it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
    expect(error(validateHauntRequest(body))).toBe('bad_request');
  });

  it('ignores unknown fields and does not copy them', () => {
    const v = value(validateHauntRequest({ action: 'stop', seconds: 5 }));
    expect(Object.keys(v).sort()).toEqual(['action', 'remember']);
  });
});

describe('validateCheckRequest', () => {
  it('accepts a normal message', () => {
    expect(value(validateCheckRequest({ text: 'Your card is blocked. Send the SMS code.' }))).toEqual({
      text: 'Your card is blocked. Send the SMS code.',
    });
  });

  it('accepts 4 000 characters and rejects 4 001', () => {
    expect(value(validateCheckRequest({ text: 'a'.repeat(4000) })).text).toHaveLength(4000);
    expect(error(validateCheckRequest({ text: 'a'.repeat(4001) }))).toBe('bad_request');
  });

  it('counts characters, not bytes: 4 000 Cyrillic characters pass', () => {
    expect(value(validateCheckRequest({ text: 'я'.repeat(4000) })).text).toHaveLength(4000);
  });

  it.each(['', ' ', '   \n\t ', '\u0000'])('rejects the empty or blank text %j', (text) => {
    expect(error(validateCheckRequest({ text }))).toBe('bad_request');
  });

  it.each([undefined, null, 7, ['a'], { a: 1 }, true])('rejects the non-string text %j', (text) => {
    expect(error(validateCheckRequest({ text }))).toBe('bad_request');
  });

  it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
    expect(error(validateCheckRequest(body))).toBe('bad_request');
  });

  it('ignores unknown fields and does not copy them', () => {
    expect(Object.keys(value(validateCheckRequest({ text: 'hi', source: 'voice' })))).toEqual(['text']);
  });
});

describe('validatePin', () => {
  it.each(['123456', '000000', '1234567', '12345678', '123456789', '1234567890', '12345678901', '123456789012'])(
    'accepts the PIN %s',
    (pin) => {
      expect(value(validatePin(pin))).toBe(pin);
    },
  );

  it.each([
    '',
    '1',
    '12345',
    '1234567890123',
    '12345a',
    'abcdef',
    '123 456',
    ' 123456',
    '123456 ',
    '123456\n',
    '+123456',
    '123-456',
    '１２３４５６',
    '١٢٣٤٥٦',
    '12345.6',
  ])('rejects the PIN %j', (pin) => {
    expect(error(validatePin(pin))).toBe('bad_request');
  });

  it.each([123456, null, undefined, true, ['123456'], { pin: '123456' }])('rejects the non-string PIN %j', (pin) => {
    expect(error(validatePin(pin))).toBe('bad_request');
  });

  it('does not echo the PIN in the error', () => {
    expect(error(validatePin('12345a'))).toBe('bad_request');
  });
});

describe('validateSetupRequest', () => {
  it('accepts a valid PIN', () => {
    expect(value(validateSetupRequest({ pin: '123456' }))).toEqual({ pin: '123456' });
  });

  it.each(['12345', '1234567890123', 'abcdef', '', 123456, null, undefined])('rejects the PIN %j', (pin) => {
    expect(error(validateSetupRequest({ pin }))).toBe('bad_request');
  });

  it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
    expect(error(validateSetupRequest(body))).toBe('bad_request');
  });

  it('ignores unknown fields and does not copy them', () => {
    expect(value(validateSetupRequest({ pin: '654321', link: 'x', admin: true }))).toEqual({ pin: '654321' });
  });
});

describe('validateId', () => {
  it.each([ID, 'a'.repeat(22), 'A_-0123456789abcdefghi', '_'.repeat(22), '-'.repeat(22)])(
    'accepts the id %s',
    (id) => {
      expect(value(validateId(id))).toBe(id);
    },
  );

  it.each([
    '',
    'a'.repeat(21),
    'a'.repeat(23),
    'a'.repeat(100),
    `${ID.slice(0, 21)}+`,
    `${ID.slice(0, 21)}/`,
    `${ID.slice(0, 21)}=`,
    `${ID.slice(0, 21)} `,
    `${ID}\n`,
    `${ID.slice(0, 21)}é`,
    "'; DROP TABLE calls;--",
    '../../etc/passwd',
    '%00',
  ])('gives not_found for the id %j', (id) => {
    expect(error(validateId(id))).toBe('not_found');
  });

  it.each([null, undefined, 7, true, [], {}, [ID]])('gives not_found for the non-string id %j', (id) => {
    expect(error(validateId(id))).toBe('not_found');
  });

  it('never gives bad_request', () => {
    for (const id of ['', 'x', 7, null, 'a'.repeat(500)]) {
      expect(error(validateId(id))).toBe('not_found');
    }
  });
});

describe('validateDeleteAll', () => {
  it('accepts the exact confirm string', () => {
    expect(value(validateDeleteAll({ confirm: 'delete-all' }))).toEqual({ confirm: 'delete-all' });
  });

  it.each(['Delete-All', 'delete-all ', ' delete-all', 'delete_all', 'deleteall', 'delete-all\n', 'yes', '', true, 1, null, undefined, ['delete-all']])(
    'rejects confirm %j',
    (confirm) => {
      expect(error(validateDeleteAll({ confirm }))).toBe('bad_request');
    },
  );

  it('rejects a missing confirm', () => {
    expect(error(validateDeleteAll({}))).toBe('bad_request');
  });

  it.each(NOT_OBJECTS)('rejects a body that is %j', (body) => {
    expect(error(validateDeleteAll(body))).toBe('bad_request');
  });

  it('ignores unknown fields and does not copy them', () => {
    expect(value(validateDeleteAll({ confirm: 'delete-all', keepClip: true }))).toEqual({ confirm: 'delete-all' });
  });
});

describe('every validator never throws', () => {
  const hostile: readonly unknown[] = [
    ...NOT_OBJECTS,
    Object.create(null),
    { toString: () => { throw new Error('boom'); } },
    JSON.parse('{"__proto__":{"lang":"en"},"constructor":{"prototype":{}}}'),
    { lang: { toString: () => { throw new Error('boom'); } } },
    { text: 'x'.repeat(100_000) },
    Number.NaN,
    Symbol('s'),
    () => 1,
  ];

  const validators: ReadonlyArray<readonly [string, (x: unknown) => unknown]> = [
    ['validateStartRequest', validateStartRequest],
    ['validateCallEventRequest', (x) => validateCallEventRequest(x, null)],
    ['validatePutSettings', validatePutSettings],
    ['validatePutTrackCaller', validatePutTrackCaller],
    ['validatePutCaller', validatePutCaller],
    ['validateHauntRequest', validateHauntRequest],
    ['validateCheckRequest', validateCheckRequest],
    ['validatePin', validatePin],
    ['validateSetupRequest', validateSetupRequest],
    ['validateId', validateId],
    ['validateDeleteAll', validateDeleteAll],
  ];

  for (const [name, fn] of validators) {
    it(`${name} returns a Result for hostile input`, () => {
      for (const input of hostile) {
        const r = fn(input) as { ok?: unknown };
        expect(typeof r.ok).toBe('boolean');
      }
    });
  }
});
