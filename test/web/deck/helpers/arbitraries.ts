// fast-check arbitraries for the owner deck properties (design, Testing Strategy).
//
// They mirror test/core/helpers/classifier-arbitraries.ts and phone-arbitraries.ts:
// the phone and language arbitraries are reused, not copied, and `RUNS` is re-exported
// from fc-runs.ts so deck tests read FC_RUNS the same way the core tests do.
//
// `arbBrief` is deliberately NOT consistent. Its flags (`callbackAllowed`,
// `phoneTappable`, `doNotCallBack`, `reasonFirst`) are drawn independently of `kind` and
// `phone`, because Property 8 says a SCAM brief offers no call-back path "whatever else
// is true", and Properties 5 and 7 must hold for hostile or broken input too.
// `arbBuiltBrief` goes through the real `buildBrief`, so it only holds shapes the Worker
// can really produce.
//
// All data is invented. Text is mixed with markup characters on purpose, so the render
// properties see `<`, `>`, `&`, quotes and link-like strings. Numbers come from
// `arbE164`, which is random digits (the `+992 90 000 0000` style, never a real person).

import fc from 'fast-check';
import { buildBrief } from '../../../../src/core';
import type {
  Brief,
  CallerRule,
  CallFacts,
  FlagReason,
  Lang,
  PhoneStatus,
} from '../../../../src/core';
import type { Tick } from '../../../../src/core/classifier/schema';
import type { LiveInfo, SnoozeFor, TrackStatus, TrackSummary } from '../../../../src/shared/api';
import { arbClassification } from '../../../core/helpers/classifier-arbitraries';
import { arbE164, arbLang } from '../../../core/helpers/phone-arbitraries';

export { RUNS } from '../../../core/helpers/fc-runs';
export { arbE164, arbLang };

// ---------------------------------------------------------------------------
// Small building blocks
// ---------------------------------------------------------------------------

const KINDS = ['REAL', 'SALES', 'SCAM', 'UNCLASSIFIED'] as const;
const TICKS: readonly Tick[] = ['please_call', 'will_call_again', 'wants_to_meet', 'urgent'];
const RULES: readonly CallerRule[] = ['answer', 'ignore', 'haunt', 'not_now', 'never'];
const SNOOZES: readonly SnoozeFor[] = ['1h', 'tonight', 'until_cleared'];
const FLAGS: readonly FlagReason[] = [
  'urgent',
  'language_note',
  'number_refused',
  'caller_said_real_while_haunted',
];
const STATUSES: readonly TrackStatus[] = ['live', 'classifying', 'done'];

// Haunt time is capped at 10 minutes by the Worker.
const HAUNT_CAP_MS = 600_000;

// Free text a caller or the model could produce. The fixed samples carry markup and
// link-like or number-like text, which the deck must show as plain text.
const HOSTILE_TEXT: readonly string[] = [
  '<b>bold</b>',
  '<img src=x onerror=alert(1)>',
  'a & b "quoted" \'single\'',
  'see http://example.invalid/pay now',
  'call +992 90 000 0000 today',
  'javascript:void(0)',
];

export const arbText: fc.Arbitrary<string> = fc.oneof(
  { weight: 3, arbitrary: fc.string({ maxLength: 120 }) },
  { weight: 1, arbitrary: fc.constantFrom(...HOSTILE_TEXT) },
);

// Never empty, so a line that must not be blank has something to show.
const arbNonEmptyText: fc.Arbitrary<string> = arbText.filter((s) => s.trim().length > 0);

export const arbTicks: fc.Arbitrary<readonly Tick[]> = fc.uniqueArray(fc.constantFrom(...TICKS), {
  maxLength: TICKS.length,
});

const arbCallerName: fc.Arbitrary<string | null> = fc.option(
  fc.string({ minLength: 1, maxLength: 60 }),
  { nil: null },
);

const arbHauntMs: fc.Arbitrary<number | null> = fc.option(
  fc.integer({ min: 0, max: HAUNT_CAP_MS }),
  { nil: null },
);

// ---------------------------------------------------------------------------
// PhoneStatus
// ---------------------------------------------------------------------------

export const arbPhoneStatus: fc.Arbitrary<PhoneStatus> = fc.oneof(
  arbE164.map((e164): PhoneStatus => ({ status: 'confirmed', e164 })),
  fc.constant<PhoneStatus>({ status: 'refused' }),
  fc.constant<PhoneStatus>({ status: 'withheld' }),
);

// ---------------------------------------------------------------------------
// Brief
// ---------------------------------------------------------------------------

// Every field drawn on its own, except the three that the type ties together
// (`UNCLASSIFIED` carries no verdict text and the `could_not_classify` key).
export const arbBrief: fc.Arbitrary<Brief> = fc
  .record({
    kind: fc.constantFrom(...KINDS),
    confidence: fc.option(
      fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true }).map((x) => x + 0),
      { nil: null },
    ),
    reason: fc.option(arbNonEmptyText, { nil: null }),
    summary: fc.option(arbText, { nil: null }),
    callerName: arbCallerName,
    phone: arbPhoneStatus,
    callerLang: arbLang,
    ownerLang: arbLang,
    ticks: arbTicks,
    urgent: fc.boolean(),
    callbackAllowed: fc.boolean(),
    doNotCallBack: fc.boolean(),
    phoneTappable: fc.boolean(),
    reasonFirst: fc.boolean(),
    tajikMarker: fc.boolean(),
    haunted: fc.boolean(),
    hauntMs: arbHauntMs,
    claimedRealWhileHaunted: fc.boolean(),
    transcript: arbText,
  })
  .map((r): Brief => {
    const unclassified = r.kind === 'UNCLASSIFIED';
    return {
      kind: r.kind,
      confidence: unclassified ? null : r.confidence,
      reason: unclassified ? null : r.reason,
      reasonKey: unclassified ? 'could_not_classify' : null,
      summary: unclassified ? null : r.summary,
      callerName: unclassified ? null : r.callerName,
      phone: r.phone,
      callerLang: r.callerLang,
      ownerLang: r.ownerLang,
      ticks: r.ticks,
      urgent: r.urgent,
      callbackAllowed: r.callbackAllowed,
      doNotCallBack: r.doNotCallBack,
      phoneTappable: r.phoneTappable,
      reasonFirst: r.reasonFirst,
      transcriptMarker: r.tajikMarker ? 'auto_transcribed_check_wording' : null,
      haunted: r.haunted,
      hauntMs: r.hauntMs,
      claimedRealWhileHaunted: r.claimedRealWhileHaunted,
      transcript: r.transcript,
    };
  });

// A brief with a fixed kind, for properties that name one (Property 8: SCAM).
export function arbBriefOfKind(kind: Brief['kind']): fc.Arbitrary<Brief> {
  return arbBrief.map((b): Brief => {
    if (kind === 'UNCLASSIFIED') {
      return {
        ...b,
        kind,
        confidence: null,
        reason: null,
        reasonKey: 'could_not_classify',
        summary: null,
        callerName: null,
      };
    }
    return {
      ...b,
      kind,
      reason: b.reason ?? 'asked for a code',
      reasonKey: null,
    };
  });
}

const arbCallFacts: fc.Arbitrary<CallFacts> = fc
  .record({
    confirmedNumber: fc.option(arbE164, { nil: null }),
    numberRefused: fc.boolean(),
    callerLang: arbLang,
    haunted: fc.boolean(),
    hauntMs: arbHauntMs,
    claimedRealWhileHaunted: fc.boolean(),
    quietHours: fc.boolean(),
    transcript: arbText,
    source: fc.constantFrom<CallFacts['source']>('call', 'check_message'),
  })
  .map((f): CallFacts => ({
    ...f,
    // The shell never sets both, and `buildBrief` reads the number first.
    numberRefused: f.confirmedNumber === null && f.numberRefused,
  }));

// Briefs the Worker can really produce: the core parser output run through `buildBrief`,
// plus the "failed twice" case. Use it to check the deck against real shapes, and
// `arbBrief` to check it against hostile ones.
export const arbBuiltBrief: fc.Arbitrary<Brief> = fc
  .tuple(arbLang, arbCallFacts, fc.integer({ min: 0, max: 9 }))
  .chain(([ownerLang, facts, pick]) =>
    pick === 0
      ? fc.constant(buildBrief('failed_twice', facts, ownerLang))
      : arbClassification(ownerLang).map((value) =>
          buildBrief({ ok: true, value }, facts, ownerLang),
        ),
  );

// ---------------------------------------------------------------------------
// TrackSummary
// ---------------------------------------------------------------------------

const arbId: fc.Arbitrary<string> = fc.uuid();

const arbLiveInfo: fc.Arbitrary<LiveInfo> = fc
  .record({
    phase: fc.constantFrom<LiveInfo['phase']>('screening', 'haunt'),
    startedAt: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
    hauntMs: fc.integer({ min: 0, max: HAUNT_CAP_MS }),
    pending: fc.constantFrom<LiveInfo['pendingOwnerCommand']>(null, 'haunt', 'stop'),
  })
  .map((r): LiveInfo => ({
    phase: r.phase,
    hauntStartedAtMs: r.phase === 'haunt' ? r.startedAt : null,
    hauntMs: r.phase === 'haunt' ? r.hauntMs : 0,
    serverNowMs: r.startedAt + r.hauntMs,
    pendingOwnerCommand: r.pending,
  }));

// The wire brief has no transcript.
function withoutTranscript(b: Brief): Omit<Brief, 'transcript'> {
  const { transcript: _transcript, ...rest } = b;
  return rest;
}

// A `done` track has a brief and no live info. A live or classifying track has no
// brief, as the Worker returns them. Ghost ids and the repeat count are independent of
// the other tracks, so list-level properties choose their own ids.
export const arbTrackSummary: fc.Arbitrary<TrackSummary> = fc
  .record({
    id: arbId,
    createdAt: fc.integer({ min: 1_700_000_000_000, max: 1_900_000_000_000 }),
    status: fc.constantFrom(...STATUSES),
    source: fc.constantFrom<TrackSummary['source']>('call', 'check_message'),
    page: fc.constantFrom<TrackSummary['page']>('default', 'page100'),
    read: fc.boolean(),
    held: fc.boolean(),
    brief: arbBrief.map(withoutTranscript),
    flags: fc.uniqueArray(fc.constantFrom(...FLAGS), { maxLength: FLAGS.length }),
    caller: fc.option(
      fc.record({ id: arbId, name: fc.string({ minLength: 1, maxLength: 60 }) }),
      { nil: null },
    ),
    repeatCount: fc.integer({ min: 1, max: 20 }),
    ghostIds: fc.array(arbId, { maxLength: 5 }),
    live: arbLiveInfo,
  })
  .map((r): TrackSummary => {
    const done = r.status === 'done';
    return {
      id: r.id,
      createdAt: r.createdAt,
      status: r.status,
      source: r.source,
      page: r.page,
      read: r.read,
      held: r.held,
      brief: done ? r.brief : null,
      flags: r.flags,
      caller: r.caller,
      repeatCount: r.repeatCount,
      ghostIds: r.ghostIds,
      live: r.status === 'live' ? r.live : null,
    };
  });

export const arbTrackList: fc.Arbitrary<readonly TrackSummary[]> = fc
  .array(arbTrackSummary, { maxLength: 12 })
  // Ids are unique in a real list, and the order properties rely on it.
  .map((tracks) => {
    const seen = new Set<string>();
    return tracks.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true)));
  });

// ---------------------------------------------------------------------------
// RuleFormValues
// ---------------------------------------------------------------------------

// Same shape as `RuleFormValues` in src/web/deck/view/rule-form.ts. Declared here so
// this helper does not depend on a file that lands in a later task. Structural typing
// makes the two interchangeable (the same approach as TestNumberConfig).
export interface TestRuleFormValues {
  readonly name: string;
  readonly rule: CallerRule;
  readonly snoozeFor: SnoozeFor | null;
  readonly personalGreeting: string;
  readonly hauntEnabled: boolean;
}

// Lengths run past the limits (name 1 to 60, greeting 200) so validation sees both
// sides. `snoozeFor` is drawn on its own, so it can be set while the rule is not
// `not_now`, and missing while it is.
export const arbRuleFormValues: fc.Arbitrary<TestRuleFormValues> = fc.record({
  name: fc.oneof(fc.string({ maxLength: 70 }), fc.constantFrom('', '   ', 'Aziz')),
  rule: fc.constantFrom(...RULES),
  snoozeFor: fc.option(fc.constantFrom(...SNOOZES), { nil: null }),
  personalGreeting: fc.oneof(
    fc.string({ maxLength: 210 }),
    fc.constantFrom('', '   ', 'Mom, I am in class. I will call after four.'),
  ),
  hauntEnabled: fc.boolean(),
});

export type { Lang };
