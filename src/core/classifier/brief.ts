// Brief builder (design 7.4, US-14). Merges the parsed classifier answer with the facts
// the state machine produced. The model supplies the verdict and the words. It never
// supplies the phone number, the call-back permission or the Tajik marker: those come
// from CallFacts and from code, so a hostile or wrong answer cannot make a Call back
// button appear.

import type { E164, Lang, Result } from '../types';
import type { ClassKind, Classification, ParseError, Tick } from './schema';

export type PhoneStatus =
  | { readonly status: 'confirmed'; readonly e164: E164 }
  | { readonly status: 'refused' }
  | { readonly status: 'withheld' };

export interface CallFacts {
  readonly confirmedNumber: E164 | null;
  readonly numberRefused: boolean;
  readonly callerLang: Lang;
  readonly haunted: boolean;
  readonly hauntMs: number | null;
  readonly claimedRealWhileHaunted: boolean; // phrase match OR flag from the machine
  readonly quietHours: boolean;
  readonly transcript: string; // already sanitised by the shell
  readonly source: 'call' | 'check_message';
}

export interface Brief {
  readonly kind: ClassKind | 'UNCLASSIFIED';
  readonly confidence: number | null;
  readonly reason: string | null;
  readonly reasonKey: 'could_not_classify' | null; // i18n key when unclassified
  readonly summary: string | null;
  readonly callerName: string | null;
  readonly phone: PhoneStatus;
  readonly callerLang: Lang;
  readonly ownerLang: Lang;
  readonly ticks: readonly Tick[];
  readonly urgent: boolean;
  readonly callbackAllowed: boolean;
  readonly doNotCallBack: boolean;
  readonly phoneTappable: boolean;
  readonly reasonFirst: boolean;
  readonly transcriptMarker: 'auto_transcribed_check_wording' | null;
  readonly haunted: boolean;
  readonly hauntMs: number | null;
  readonly claimedRealWhileHaunted: boolean;
  readonly transcript: string;
}

// The fixed key list (US-14.13). A key map keeps this list and `Brief` in step: adding
// a field to one without the other is a type error.
const KEY_MAP: { readonly [K in keyof Brief]: true } = {
  kind: true,
  confidence: true,
  reason: true,
  reasonKey: true,
  summary: true,
  callerName: true,
  phone: true,
  callerLang: true,
  ownerLang: true,
  ticks: true,
  urgent: true,
  callbackAllowed: true,
  doNotCallBack: true,
  phoneTappable: true,
  reasonFirst: true,
  transcriptMarker: true,
  haunted: true,
  hauntMs: true,
  claimedRealWhileHaunted: true,
  transcript: true,
};

export const BRIEF_KEYS: readonly (keyof Brief)[] = Object.keys(KEY_MAP) as (keyof Brief)[];

// The number comes from the call facts only. A checked message has no caller line.
function phoneFrom(call: CallFacts): PhoneStatus {
  if (call.source === 'check_message') return { status: 'withheld' };
  if (call.confirmedNumber !== null) return { status: 'confirmed', e164: call.confirmedNumber };
  if (call.numberRefused) return { status: 'refused' };
  return { status: 'withheld' };
}

export function buildBrief(
  parsed: Result<Classification, ParseError> | 'failed_twice',
  call: CallFacts,
  ownerLang: Lang,
): Brief {
  const phone = phoneFrom(call);
  const transcriptMarker = call.callerLang === 'tg' ? 'auto_transcribed_check_wording' : null;

  const common = {
    phone,
    callerLang: call.callerLang,
    ownerLang,
    transcriptMarker,
    haunted: call.haunted,
    hauntMs: call.hauntMs,
    transcript: call.transcript,
  } as const;

  if (parsed === 'failed_twice' || !parsed.ok) {
    // Never REAL with a call-back button, never SCAM, as tech.md requires.
    return {
      ...common,
      kind: 'UNCLASSIFIED',
      confidence: null,
      reason: null,
      reasonKey: 'could_not_classify',
      summary: null,
      callerName: null,
      ticks: [],
      urgent: false,
      callbackAllowed: false,
      doNotCallBack: false,
      phoneTappable: false,
      reasonFirst: false,
      claimedRealWhileHaunted: call.claimedRealWhileHaunted,
    };
  }

  const c = parsed.value;
  // Quiet hours remove the urgent tick, so the deck never shows a stale one.
  const ticks = call.quietHours ? c.ticks.filter((t) => t !== 'urgent') : [...c.ticks];
  const hasNumber = phone.status === 'confirmed';
  const callbackAllowed = c.kind === 'REAL' && hasNumber;

  return {
    ...common,
    kind: c.kind,
    confidence: c.confidence,
    reason: c.reason,
    reasonKey: null,
    summary: c.summary,
    callerName: c.callerName,
    ticks,
    urgent: ticks.includes('urgent'),
    callbackAllowed,
    doNotCallBack: c.kind === 'SCAM',
    phoneTappable: callbackAllowed,
    reasonFirst: c.kind === 'SCAM',
    claimedRealWhileHaunted: call.claimedRealWhileHaunted || (call.haunted && c.claimsReal),
  };
}
