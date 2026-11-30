// Slip view model (Requirements 4.2 to 4.7, 4.11, 4.12, 5.1, 5.2, 5.5 to 5.11).
//
// Pure: turns a Brief into the plain object the DOM layer renders. The call-back path is
// decided here and only from `kind`, `callbackAllowed` and `phone`. `phoneTappable` and
// `doNotCallBack` are ignored on purpose, so a wrong flag cannot put a button on a scam.

import type { Brief, Lang, PhoneStatus, Tick } from '../../../core';
import type { I18nKey } from '../../../shared/i18n/index';
import { pickCallerName } from './caller-name';
import { dangerStateOf, type DangerState } from './danger-state';
import { looksLikeUrlOrPhone } from './text-safety';

type Vars = Readonly<Record<string, string | number>>;
type Lookup = (key: I18nKey, vars?: Vars) => string;

type TickKey =
  | 'deck_tick_please_call'
  | 'deck_tick_will_call_again'
  | 'deck_tick_wants_to_meet'
  | 'deck_tick_urgent';

export type SlipAction =
  | { readonly kind: 'call_back'; readonly href: string; readonly numberText: string }
  | { readonly kind: 'copy_number'; readonly number: string }
  | { readonly kind: 'mark_read' }
  | { readonly kind: 'block_caller' };

export interface SlipView {
  readonly from: string;
  readonly fromHeard: boolean;
  readonly phoneText: string;
  readonly telHref: string | null;
  readonly languageText: string;
  readonly message: string;
  readonly reasonLine: string | null;
  readonly reasonFirst: boolean;
  readonly ticks: ReadonlyArray<{ readonly labelKey: TickKey; readonly on: boolean }>;
  readonly transcriptNote: string | null;
  readonly haunt: { readonly totalText: string; readonly claimedRealWhileHaunted: boolean } | null;
  readonly actions: readonly SlipAction[];
  readonly dangerState: DangerState;
  // True when caller-derived text holds a link or number. The DOM layer must show it as
  // plain text and never linkify it.
  readonly noLinkify: boolean;
}

const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const HAUNT_CAP_MS = 600_000;

const TICK_ORDER: ReadonlyArray<readonly [Tick, TickKey]> = [
  ['please_call', 'deck_tick_please_call'],
  ['will_call_again', 'deck_tick_will_call_again'],
  ['wants_to_meet', 'deck_tick_wants_to_meet'],
  ['urgent', 'deck_tick_urgent'],
];

export function telHref(phone: PhoneStatus): string | null {
  if (phone.status !== 'confirmed') return null;
  return E164_PATTERN.test(phone.e164) ? `tel:${phone.e164}` : null;
}

export function phoneLine(phone: PhoneStatus, i18n: Lookup): string {
  if (phone.status === 'refused') return i18n('deck_phone_refused');
  if (phone.status === 'withheld') return i18n('deck_phone_withheld');
  const number = phone.e164.length > 0 ? phone.e164 : i18n('deck_phone_withheld');
  return `${number} (${i18n('deck_phone_confirmed')})`;
}

export function actionList(brief: Brief): readonly SlipAction[] {
  if (brief.kind === 'SCAM') return [{ kind: 'block_caller' }];
  if (brief.kind === 'SALES') return [{ kind: 'mark_read' }];
  const href = telHref(brief.phone);
  if (brief.kind === 'REAL' && brief.callbackAllowed && brief.phone.status === 'confirmed' && href !== null) {
    return [
      { kind: 'call_back', href, numberText: brief.phone.e164 },
      { kind: 'copy_number', number: brief.phone.e164 },
    ];
  }
  return [];
}

function mmss(ms: number): string {
  const total = Math.floor(Math.min(Math.max(ms, 0), HAUNT_CAP_MS) / 1000);
  const s = total % 60;
  return `${Math.floor(total / 60)}:${s < 10 ? '0' : ''}${s}`;
}

export function buildSlipView(brief: Brief, _ownerLang: Lang, i18n: Lookup): SlipView {
  const caller = pickCallerName(null, brief.callerName, i18n('deck_unknown_caller'));
  const unclassified = brief.kind === 'UNCLASSIFIED';
  const scam = brief.kind === 'SCAM';
  const actions = actionList(brief);
  const call = actions.find((a) => a.kind === 'call_back');

  let reasonLine: string | null = brief.reason;
  if (unclassified || brief.reasonKey === 'could_not_classify') reasonLine = i18n('deck_could_not_classify');
  // The Reason_Line leads a SCAM slip, so it is never empty there.
  if (scam && reasonLine === null) reasonLine = i18n('deck_stamp');

  const message = unclassified ? brief.transcript : (brief.summary ?? '');

  return {
    from: caller.from,
    fromHeard: caller.heard,
    phoneText: phoneLine(brief.phone, i18n),
    telHref: call?.kind === 'call_back' ? call.href : null,
    languageText: i18n('deck_language_line', {
      caller: i18n(`deck_lang_${brief.callerLang}`),
      owner: i18n(`deck_lang_${brief.ownerLang}`),
    }),
    message,
    reasonLine,
    reasonFirst: scam,
    ticks: TICK_ORDER.map(([tick, labelKey]) => ({
      labelKey,
      on: brief.ticks.includes(tick) || (tick === 'urgent' && brief.urgent),
    })),
    transcriptNote: brief.transcriptMarker === 'auto_transcribed_check_wording' ? i18n('deck_transcript_marker') : null,
    haunt: brief.haunted
      ? {
          totalText: i18n('deck_haunt_line', { time: mmss(brief.hauntMs ?? 0) }),
          claimedRealWhileHaunted: brief.claimedRealWhileHaunted,
        }
      : null,
    actions,
    dangerState: dangerStateOf(brief.kind, null),
    noLinkify: [message, reasonLine ?? '', caller.from].some(looksLikeUrlOrPhone),
  };
}
