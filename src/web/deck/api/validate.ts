// One small hand-written validator per owner API response type (Requirement 15.4).
// The Api_Client runs every response body through one of these before the deck uses it.
//
// Rules:
// - A validator never throws, on any input. Each one is wrapped so a hostile getter
//   or exotic object becomes `invalid_response`.
// - A required key that is missing, a value of the wrong type, or a value outside a
//   fixed set is rejected, also inside nested items.
// - A key that may be null on the wire must still be present.
// - Extra keys are tolerated, so a newer Worker does not break an older deck.
// - On success the value is returned as given. Nothing is copied or rewritten, so
//   caller text reaches the view exactly as the Worker sent it.

import type { Result } from '../../../core';
import type {
  CallerRecord,
  DeleteAllResponse,
  HauntResponse,
  ListCallersResponse,
  ListTracksResponse,
  LiveResponse,
  Settings,
  TrackDetail,
  TrackSummary,
} from '../../../shared/api';

type Invalid = 'invalid_response';
type Check = (raw: unknown) => boolean;

type Obj = Readonly<Record<string, unknown>>;

// ---------------------------------------------------------------------------
// Primitive checks
// ---------------------------------------------------------------------------

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const isString: Check = (v) => typeof v === 'string';
const isBool: Check = (v) => typeof v === 'boolean';
const isNum: Check = (v) => typeof v === 'number' && Number.isFinite(v);

function nullable(check: Check): Check {
  return (v) => v === null || check(v);
}

function oneOf(values: readonly string[]): Check {
  return (v) => typeof v === 'string' && values.includes(v);
}

function arrayOf(check: Check): Check {
  return (v) => Array.isArray(v) && v.every((item: unknown) => check(item));
}

// Every listed key must be present on the object and pass its check. A key that is
// absent reads as `undefined`, which fails every check above, including `nullable`.
function shape(fields: Readonly<Record<string, Check>>): Check {
  return (v) => {
    if (!isObj(v)) return false;
    for (const key of Object.keys(fields)) {
      const check = fields[key];
      if (check === undefined || !(key in v) || !check(v[key])) return false;
    }
    return true;
  };
}

// ---------------------------------------------------------------------------
// Fixed sets
// ---------------------------------------------------------------------------

const isLang = oneOf(['en', 'ru', 'tg']);
const isKind = oneOf(['REAL', 'SALES', 'SCAM', 'UNCLASSIFIED']);
const isTick = oneOf(['please_call', 'will_call_again', 'wants_to_meet', 'urgent']);
const isFlag = oneOf(['urgent', 'language_note', 'number_refused', 'caller_said_real_while_haunted']);
const isCallerRule = oneOf(['answer', 'ignore', 'haunt', 'not_now', 'never']);

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------

const isPhoneStatus: Check = (v) => {
  if (!isObj(v)) return false;
  if (v['status'] === 'confirmed') return isString(v['e164']);
  return v['status'] === 'refused' || v['status'] === 'withheld';
};

const BRIEF_FIELDS: Readonly<Record<string, Check>> = {
  kind: isKind,
  confidence: nullable(isNum),
  reason: nullable(isString),
  reasonKey: nullable(oneOf(['could_not_classify'])),
  summary: nullable(isString),
  callerName: nullable(isString),
  phone: isPhoneStatus,
  callerLang: isLang,
  ownerLang: isLang,
  ticks: arrayOf(isTick),
  urgent: isBool,
  callbackAllowed: isBool,
  doNotCallBack: isBool,
  phoneTappable: isBool,
  reasonFirst: isBool,
  transcriptMarker: nullable(oneOf(['auto_transcribed_check_wording'])),
  haunted: isBool,
  hauntMs: nullable(isNum),
  claimedRealWhileHaunted: isBool,
};

// A summary brief has no transcript. A detail brief must have one.
const isSummaryBrief = shape(BRIEF_FIELDS);
const isDetailBrief = shape({ ...BRIEF_FIELDS, transcript: isString });

const isLiveInfo = shape({
  phase: oneOf(['screening', 'haunt']),
  hauntStartedAtMs: nullable(isNum),
  hauntMs: isNum,
  serverNowMs: isNum,
  pendingOwnerCommand: nullable(oneOf(['haunt', 'stop'])),
});

function trackFields(brief: Check): Readonly<Record<string, Check>> {
  return {
    id: isString,
    createdAt: isNum,
    status: oneOf(['live', 'classifying', 'done']),
    source: oneOf(['call', 'check_message']),
    page: oneOf(['default', 'page100']),
    read: isBool,
    held: isBool,
    brief,
    flags: arrayOf(isFlag),
    caller: nullable(shape({ id: isString, name: isString })),
    repeatCount: isNum,
    ghostIds: arrayOf(isString),
    live: nullable(isLiveInfo),
  };
}

const isTrackSummary = shape(trackFields(nullable(isSummaryBrief)));

const isSay = (v: unknown): boolean => {
  if (!isObj(v) || !isLang(v['lang'])) return false;
  switch (v['kind']) {
    case 'template':
      return isString(v['key']);
    case 'stall':
      return isNum(v['index']);
    case 'generated':
    case 'personal':
      return isString(v['text']);
    default:
      return false;
  }
};

const isLine = (v: unknown): boolean => {
  if (!isObj(v) || !isNum(v['atMs'])) return false;
  if (v['role'] === 'caller') return isString(v['text']);
  if (v['role'] === 'machine') return isSay(v['say']);
  return false;
};

const isTrackDetailShape = shape({
  ...trackFields(nullable(isDetailBrief)),
  lines: arrayOf(isLine),
});

const isTrackDetail: Check = (v) => {
  if (!isTrackDetailShape(v) || !isObj(v)) return false;
  // A detail with no brief carries no transcript lines either. A body that has lines
  // but no brief is not a shape the Worker produces, so it is treated as malformed.
  if (v['brief'] === null) {
    const lines = v['lines'];
    return Array.isArray(lines) && lines.length === 0;
  }
  return true;
};

const isCallerRecord = shape({
  id: isString,
  name: isString,
  rule: isCallerRule,
  snoozeUntilMs: nullable(isNum),
  personalGreeting: nullable(isString),
  hauntEnabled: nullable(isBool),
  createdAt: isNum,
  lastSeenAt: nullable(isNum),
  matchesDevice: isBool,
  matchesNumber: isBool,
});

const isSettings = shape({
  ownerLang: isLang,
  defaultRule: oneOf(['answer', 'ignore', 'haunt']),
  hauntEnabled: isBool,
  quietHours: shape({ enabled: isBool, start: isString, end: isString, tz: isString }),
  defaultCountry: shape({
    callingCode: isString,
    nationalLength: arrayOf(isNum),
    trunkPrefix: nullable(isString),
  }),
  retentionDays: (v) => v === 30,
  hasGreetingClip: isBool,
});

const isOk = shape({ ok: (v) => v === true });

const isListTracks = shape({
  tracks: arrayOf(isTrackSummary),
  nextCursor: nullable(isString),
});

const isListCallers = shape({ callers: arrayOf(isCallerRecord) });

const isDeleteAll = shape({
  deleted: shape({
    tracks: isNum,
    callers: isNum,
    clip: (v) => v === 0 || v === 1,
    sessions: isNum,
  }),
});

const isLive = shape({
  serverNowMs: isNum,
  calls: arrayOf(isTrackSummary),
});

// ---------------------------------------------------------------------------
// Public validators
// ---------------------------------------------------------------------------

// The cast is the one place a checked `unknown` becomes a wire type. `check` is the
// only thing that makes it safe, so each export below pairs it with the right shape.
function make<T>(check: Check): (raw: unknown) => Result<T, Invalid> {
  return (raw) => {
    try {
      if (check(raw)) return { ok: true, value: raw as T };
    } catch {
      // A throwing getter or proxy is a malformed body, not a programmer error.
    }
    return { ok: false, error: 'invalid_response' };
  };
}

export const validateSettings = make<Settings>(isSettings);
export const validateOk = make<{ readonly ok: true }>(isOk);
export const validateTrackSummary = make<TrackSummary>(isTrackSummary);
export const validateTrackDetail = make<TrackDetail>(isTrackDetail);
export const validateListTracks = make<ListTracksResponse>(isListTracks);
export const validateDeleteAll = make<DeleteAllResponse>(isDeleteAll);
export const validateCallerRecord = make<CallerRecord>(isCallerRecord);
export const validateListCallers = make<ListCallersResponse>(isListCallers);
// `{ ok: true }` (remember only) or LiveInfo (a live track). Both are tried.
export const validateHaunt = make<HauntResponse>((v) => isOk(v) || isLiveInfo(v));
export const validateLive = make<LiveResponse>(isLive);
