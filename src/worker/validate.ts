// Request validators for the Worker (US-02.5, US-08.1, US-12.1, 12.2, US-14.2,
// US-21.2, US-25.2, US-26). Every validator is pure, never throws and returns a
// `Result` whose error is an `ErrorCode` of src/shared/api.ts, so a handler can
// pass it straight to `apiError`.
//
// Shared rules: input is `unknown`; anything that is not a plain object gives
// `bad_request`; only own properties are read; unknown fields are ignored and
// never copied into the value; strings are bounded; enumerations are exact.

import { stripControl } from '../core/index';
import type { CountryConfig, Lang, Result } from '../core/index';
import type {
  CallerEvent,
  PutCallerRequest,
  PutSettingsRequest,
  PutTrackCallerRequest,
  QuietHours,
  SnoozeFor,
} from '../shared/api';
import { resolvePage } from '../shared/pages';
import type { PageId } from '../shared/pages';

type CallerRule = NonNullable<PutCallerRequest['rule']>;

const BAD = 'bad_request' as const;
type Bad = typeof BAD;

const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
const fail = <E>(error: E): Result<never, E> => ({ ok: false, error });

// A hostile input (a throwing getter or toString) must still give a Result.
function guard<T, E>(fallback: E, run: () => Result<T, E>): Result<T, E> {
  try {
    return run();
  } catch {
    return fail(fallback);
  }
}

type Obj = Readonly<Record<string, unknown>>;

function isObj(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function has(o: Obj, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, key);
}

// Own properties only, so `constructor` and `__proto__` from the prototype are never read.
function get(o: Obj, key: string): unknown {
  return has(o, key) ? o[key] : undefined;
}

// Code points, not UTF-16 units and not bytes. The cheap length test first keeps
// a huge string from being walked.
function withinChars(s: string, max: number): boolean {
  if (s.length > max * 2) return false;
  return Array.from(s).length <= max;
}

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const RULES: readonly CallerRule[] = ['answer', 'ignore', 'haunt', 'not_now', 'never'];
const SNOOZES: readonly SnoozeFor[] = ['1h', 'tonight', 'until_cleared'];
const DEFAULT_RULES: readonly PutSettingsRequest['defaultRule'][] = ['answer', 'ignore', 'haunt'];

function isOneOf<T extends string>(list: readonly T[], x: unknown): x is T {
  return typeof x === 'string' && (list as readonly string[]).includes(x);
}

const TOKEN_RE = /^[A-Za-z0-9_-]{16,64}$/;
const DEVICE_RE = /^[A-Za-z0-9_-]{16,64}$/;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const DIGITS_RE = /^[0-9+ ()\-.]{1,32}$/;
const UINT_RE = /^[0-9]+$/;
const PIN_RE = /^[0-9]{6,12}$/;
const TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const TZ_SHAPE_RE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const CODE_RE = /^[0-9]{1,3}$/;

const MAX_PAGE_CHARS = 64;
const MAX_NAME_CHARS = 60;
const MAX_GREETING_CHARS = 200;
const MAX_CHECK_CHARS = 4000;
const MAX_NATIONAL_LENGTHS = 8;
const E164_MAX_DIGITS = 15;
const CALL_AUDIO_MAX_MS = 60_000;

// ---------------------------------------------------------------------------
// Caller side
// ---------------------------------------------------------------------------

export interface ValidStart {
  readonly lang: Lang;
  readonly page: PageId;
  readonly deviceId: string | null;
}

export function validateStartRequest(input: unknown): Result<ValidStart, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    const lang = get(input, 'lang');
    if (!isOneOf(LANGS, lang)) return fail(BAD);

    const rawPage = get(input, 'page');
    if (typeof rawPage === 'string' && rawPage.length > MAX_PAGE_CHARS) return fail(BAD);

    // A bad deviceId never blocks a call (US-08.1).
    const rawDevice = get(input, 'deviceId');
    const deviceId = typeof rawDevice === 'string' && DEVICE_RE.test(rawDevice) ? rawDevice : null;

    return ok({ lang, page: resolvePage(rawPage), deviceId });
  });
}

function tokenOrNull(x: unknown): string | null {
  return typeof x === 'string' && TOKEN_RE.test(x) ? x : null;
}

// A seq is plain decimal digits that fit a safe integer.
function seqOrNull(n: unknown): number | null {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function parseCallerEvent(x: unknown): CallerEvent | null {
  if (!isObj(x)) return null;
  const tag = get(x, 'tag');
  switch (tag) {
    case 'speech_done':
    case 'silence':
    case 'confirm_yes':
    case 'confirm_no':
    case 'keypad_opened':
    case 'refused_number':
    case 'haunt_tick':
    case 'hangup':
      return { tag };
    case 'digits_typed': {
      const digits = get(x, 'digits');
      return typeof digits === 'string' && DIGITS_RE.test(digits) ? { tag, digits } : null;
    }
    default:
      return null;
  }
}

export interface ValidCallEvent {
  readonly token: string;
  readonly seq: number;
  readonly event: CallerEvent;
}

export function validateCallEventRequest(
  input: unknown,
  headerToken: string | null,
): Result<ValidCallEvent, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    const token = tokenOrNull(get(input, 'token')) ?? tokenOrNull(headerToken);
    if (token === null) return fail(BAD);
    const seq = seqOrNull(get(input, 'seq'));
    if (seq === null) return fail(BAD);
    const event = parseCallerEvent(get(input, 'event'));
    if (event === null) return fail(BAD);
    return ok({ token, seq, event });
  });
}

export function parseAudioMs(headers: Headers, maxMs: number): Result<number, Bad | 'audio_too_long'> {
  return guard<number, Bad | 'audio_too_long'>(BAD, () => {
    const raw = headers.get('X-Audio-Ms');
    if (raw === null || !UINT_RE.test(raw)) return fail(BAD);
    // A huge integer parses to a huge float, which is still above the cap.
    const ms = Number(raw);
    if (ms > maxMs) return fail('audio_too_long');
    return ok(ms);
  });
}

export interface ValidTurnHeaders {
  readonly token: string;
  readonly seq: number;
  readonly audioMs: number;
}

export function validateTurnHeaders(headers: Headers): Result<ValidTurnHeaders, Bad | 'audio_too_long'> {
  return guard<ValidTurnHeaders, Bad | 'audio_too_long'>(BAD, () => {
    const token = tokenOrNull(headers.get('X-Call-Token'));
    if (token === null) return fail(BAD);
    const rawSeq = headers.get('X-Call-Seq');
    if (rawSeq === null || !UINT_RE.test(rawSeq)) return fail(BAD);
    const seq = seqOrNull(Number(rawSeq));
    if (seq === null) return fail(BAD);
    // Shape errors win over the length error when both apply.
    const audio = parseAudioMs(headers, CALL_AUDIO_MAX_MS);
    if (!audio.ok) return fail(audio.error);
    return ok({ token, seq, audioMs: audio.value });
  });
}

// ---------------------------------------------------------------------------
// Owner side: settings
// ---------------------------------------------------------------------------

function validTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !TZ_SHAPE_RE.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function parseQuietHours(x: unknown): QuietHours | null {
  if (!isObj(x)) return null;
  const enabled = get(x, 'enabled');
  const start = get(x, 'start');
  const end = get(x, 'end');
  const tz = get(x, 'tz');
  if (typeof enabled !== 'boolean') return null;
  if (typeof start !== 'string' || !TIME_RE.test(start)) return null;
  if (typeof end !== 'string' || !TIME_RE.test(end)) return null;
  if (!validTimeZone(tz)) return null;
  return { enabled, start, end, tz };
}

function parseCountry(x: unknown): CountryConfig | null {
  if (!isObj(x)) return null;
  const callingCode = get(x, 'callingCode');
  const lengths = get(x, 'nationalLength');
  const trunkPrefix = get(x, 'trunkPrefix');
  if (typeof callingCode !== 'string' || !CODE_RE.test(callingCode)) return null;
  if (!Array.isArray(lengths) || lengths.length === 0 || lengths.length > MAX_NATIONAL_LENGTHS) return null;

  const nationalLength: number[] = [];
  for (const n of lengths as readonly unknown[]) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) return null;
    if (callingCode.length + n > E164_MAX_DIGITS) return null;
    nationalLength.push(n);
  }

  if (trunkPrefix !== null && (typeof trunkPrefix !== 'string' || !CODE_RE.test(trunkPrefix))) return null;
  return { callingCode, nationalLength, trunkPrefix };
}

export function validatePutSettings(input: unknown): Result<PutSettingsRequest, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    // Read-only (US-26.6): sending it at all is an error.
    if (has(input, 'retentionDays')) return fail(BAD);

    const ownerLang = get(input, 'ownerLang');
    const defaultRule = get(input, 'defaultRule');
    const hauntEnabled = get(input, 'hauntEnabled');
    if (!isOneOf(LANGS, ownerLang)) return fail(BAD);
    if (!isOneOf(DEFAULT_RULES, defaultRule)) return fail(BAD);
    if (typeof hauntEnabled !== 'boolean') return fail(BAD);

    const quietHours = parseQuietHours(get(input, 'quietHours'));
    if (quietHours === null) return fail(BAD);
    const defaultCountry = parseCountry(get(input, 'defaultCountry'));
    if (defaultCountry === null) return fail(BAD);

    return ok({ ownerLang, defaultRule, hauntEnabled, quietHours, defaultCountry });
  });
}

// ---------------------------------------------------------------------------
// Owner side: callers
// ---------------------------------------------------------------------------

type CallerFields = {
  -readonly [K in keyof PutCallerRequest]: PutCallerRequest[K];
};

// An absent field is `undefined`; a present field of the wrong type is an error.
function present(o: Obj, key: string): boolean {
  return get(o, key) !== undefined;
}

function cleanText(s: string): string {
  return stripControl(s).trim();
}

function parseCallerFields(o: Obj, nameRequired: boolean): CallerFields | null {
  const out: CallerFields = {};

  if (present(o, 'name') || nameRequired) {
    const raw = get(o, 'name');
    if (typeof raw !== 'string') return null;
    const name = cleanText(raw);
    if (name.length === 0 || !withinChars(name, MAX_NAME_CHARS)) return null;
    out.name = name;
  }

  if (present(o, 'rule')) {
    const rule = get(o, 'rule');
    if (!isOneOf(RULES, rule)) return null;
    out.rule = rule;
  }

  if (present(o, 'snoozeFor')) {
    const snoozeFor = get(o, 'snoozeFor');
    if (!isOneOf(SNOOZES, snoozeFor)) return null;
    out.snoozeFor = snoozeFor;
  }

  if (present(o, 'personalGreeting')) {
    const raw = get(o, 'personalGreeting');
    if (typeof raw !== 'string') return null;
    // Owner text, spoken as written: bound and strip, never reword (US-10.7).
    const greeting = cleanText(raw);
    if (!withinChars(greeting, MAX_GREETING_CHARS)) return null;
    out.personalGreeting = greeting;
  }

  if (present(o, 'hauntEnabled')) {
    const hauntEnabled = get(o, 'hauntEnabled');
    if (typeof hauntEnabled !== 'boolean') return null;
    out.hauntEnabled = hauntEnabled;
  }

  return out;
}

export function validatePutTrackCaller(input: unknown): Result<PutTrackCallerRequest, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    const fields = parseCallerFields(input, true);
    if (fields === null || fields.name === undefined) return fail(BAD);
    return ok({ ...fields, name: fields.name });
  });
}

export function validatePutCaller(input: unknown): Result<PutCallerRequest, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    const fields = parseCallerFields(input, false);
    return fields === null ? fail(BAD) : ok(fields);
  });
}

// ---------------------------------------------------------------------------
// Owner side: Haunt, check a message, PIN, ids, delete-all
// ---------------------------------------------------------------------------

export interface ValidHaunt {
  readonly action: 'start' | 'stop';
  readonly remember: boolean;
}

export function validateHauntRequest(input: unknown): Result<ValidHaunt, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    const action = get(input, 'action');
    if (action !== 'start' && action !== 'stop') return fail(BAD);
    const rawRemember = get(input, 'remember');
    if (rawRemember !== undefined && typeof rawRemember !== 'boolean') return fail(BAD);
    return ok({ action, remember: rawRemember ?? false });
  });
}

export function validateCheckRequest(input: unknown): Result<{ readonly text: string }, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    const raw = get(input, 'text');
    if (typeof raw !== 'string') return fail(BAD);
    // Line breaks become spaces so two lines never fuse into one word; the
    // prompt builder collapses whitespace anyway.
    const text = stripControl(raw.replace(/[\t\n\r]/g, ' ')).trim();
    if (text.length === 0 || !withinChars(text, MAX_CHECK_CHARS)) return fail(BAD);
    return ok({ text });
  });
}

export function validatePin(input: unknown): Result<string, Bad> {
  return typeof input === 'string' && PIN_RE.test(input) ? ok(input) : fail(BAD);
}

export function validateSetupRequest(input: unknown): Result<{ readonly pin: string }, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    const pin = validatePin(get(input, 'pin'));
    return pin.ok ? ok({ pin: pin.value }) : fail(BAD);
  });
}

// `not_found`, never `bad_request`, so ids cannot be probed (US-23.4).
export function validateId(input: unknown): Result<string, 'not_found'> {
  return typeof input === 'string' && ID_RE.test(input) ? ok(input) : fail('not_found');
}

export function validateDeleteAll(input: unknown): Result<{ readonly confirm: 'delete-all' }, Bad> {
  return guard(BAD, () => {
    if (!isObj(input)) return fail(BAD);
    return get(input, 'confirm') === 'delete-all' ? ok({ confirm: 'delete-all' as const }) : fail(BAD);
  });
}
