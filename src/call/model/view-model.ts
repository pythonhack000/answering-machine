// The view-model of the call page (design 5.9, 5.6). A pure function of the model: the DOM layer
// applies it and holds no logic. Strings come from the i18n table or from text the reducer
// already rendered, so tests assert exactly what the caller sees.
//
// This module reads no `style` field of a line and no `hauntWait` flag. A Haunt line must look
// the same as a normal one (US-18.3), and a property test (PW-16) checks it.

import type { Lang } from '../../core';
import { t } from '../../shared/i18n/index';
import type { I18nKey } from '../../shared/i18n/index';
import { PAGES } from '../../shared/pages';
import { canSubmit, displayValue } from '../input/keypad';
import { derivePhase } from './derive';
import type { Phase } from './derive';
import type { EndScreen, Live, Model, ShownLine } from './types';

export interface ViewModel {
  /** `<html lang>` and document title language. */
  readonly lang: Lang;
  readonly phase: Phase;
  readonly pageLabel: string;
  readonly reels: 'on' | 'off';
  /** Reduced motion turns `blink` into `dim`. */
  readonly led: 'off' | 'blink' | 'dim' | 'rec';
  /** The `status_*` text for the second live region. */
  readonly status: string | null;
  readonly screen: ScreenVM;
  readonly controls: ControlsVM;
  readonly notices: {
    readonly machine: string;
    readonly recording: string;
    readonly number: string;
    readonly privacyLink: string;
  } | null;
  /** `tajik_note`, on the intro screen and, small, during a Tajik call. */
  readonly tajikNote: string | null;
  /** Device fact, not model state. The shell reports it through `dom.setNoVoice`. Always null here. */
  readonly noVoice: string | null;
  readonly announce: { readonly lineId: number; readonly text: string } | null;
  readonly focus: 'screen' | null;
}

export type ScreenVM =
  | { readonly kind: 'intro'; readonly title: string; readonly sub: string; readonly problem: string | null }
  | {
      readonly kind: 'line';
      readonly id: number;
      readonly text: string;
      readonly lang: Lang;
      readonly typed: 'animate' | 'full';
      readonly clipPlaying: boolean;
    }
  | {
      readonly kind: 'readback';
      readonly id: number;
      readonly sentence: string;
      readonly display: string;
      readonly spoken: string;
      readonly lang: Lang;
    }
  | {
      readonly kind: 'keypad';
      readonly display: string;
      readonly placeholder: boolean;
      readonly invalidMsg: string | null;
    }
  | {
      readonly kind: 'end';
      readonly text: string;
      readonly lang: Lang;
      readonly sub: string | null;
      readonly number: string | null;
    };

export type ControlsVM =
  | {
      readonly kind: 'intro';
      readonly langs: readonly {
        readonly lang: Lang;
        readonly label: 'EN' | 'RU' | 'TJ';
        readonly name: string;
        readonly pressed: boolean;
      }[];
      readonly callEnabled: boolean;
    }
  | {
      readonly kind: 'call';
      readonly talk: 'hidden' | 'disabled' | 'ready' | 'held';
      readonly talkLabel: string;
      readonly typeNumber: boolean;
      readonly yesNo: 'hidden' | 'disabled' | 'enabled';
      readonly hangup: boolean;
      readonly hint: string | null;
    }
  | {
      readonly kind: 'keypad';
      readonly canSubmit: boolean;
      readonly submitEnabled: boolean;
      readonly noNumberEnabled: boolean;
    }
  | { readonly kind: 'end'; readonly callAgain: boolean; readonly call: boolean };

// Chip names are in their own language, so a caller can find theirs (US-03.1).
const CHIPS: readonly { readonly lang: Lang; readonly label: 'EN' | 'RU' | 'TJ'; readonly name: string }[] = [
  { lang: 'en', label: 'EN', name: 'English' },
  { lang: 'ru', label: 'RU', name: 'Русский' },
  { lang: 'tg', label: 'TJ', name: 'Тоҷикӣ' },
];

// Longest wait shown to the caller, in minutes (US-17.4).
const MAX_SHOWN_WAIT_MIN = 60;

// The i18n table has no key for the unit of a wait. TODO(native review): ru and tg units, and
// move them into the table when the keys exist.
const MINUTE_UNIT: Readonly<Record<Lang, string>> = { en: 'min', ru: 'мин', tg: 'дақ' };

const STATUS_KEY: Readonly<Record<Phase, I18nKey | null>> = {
  intro: null,
  connecting: 'status_connecting',
  speaking: 'status_speaking',
  your_turn: 'status_your_turn',
  recording: 'status_recording',
  thinking: 'status_thinking',
  ended: 'status_ended',
};

const fill = (template: string, digits: string): string => template.split('{digits}').join(digits);

// A background tick is not a request the caller waits for (D5).
const busy = (live: Live): boolean => live.inFlight !== null && live.inFlight.kind !== 'tick';

function cassette(phase: Phase, reducedMotion: boolean): Pick<ViewModel, 'reels' | 'led'> {
  switch (phase) {
    case 'connecting':
    case 'speaking':
    case 'thinking':
      return { reels: 'on', led: reducedMotion ? 'dim' : 'blink' };
    case 'recording':
      return { reels: 'on', led: 'rec' };
    case 'intro':
    case 'your_turn':
    case 'ended':
      return { reels: 'off', led: 'off' };
  }
}

function liveScreen(live: Live, lang: Lang, reducedMotion: boolean): ScreenVM {
  if (live.keypad.open) {
    const shown = displayValue(live.keypad.value);
    return {
      kind: 'keypad',
      display: shown.text,
      placeholder: shown.placeholder,
      invalidMsg: live.keypad.invalid ? t(lang, 'number_invalid') : null,
    };
  }
  const line: ShownLine | null = live.line;
  if (live.readback !== null) {
    return {
      kind: 'readback',
      id: line?.id ?? 0,
      sentence: line?.text ?? '',
      display: live.readback.display,
      spoken: live.readback.spoken,
      lang: line?.lang ?? lang,
    };
  }
  return {
    kind: 'line',
    id: line?.id ?? 0,
    text: line?.text ?? '',
    lang: line?.lang ?? lang,
    // Once a line is done its text is already complete, so it is written whole.
    typed: reducedMotion || !live.lineActive ? 'full' : 'animate',
    clipPlaying: line !== null && line.clip && live.lineActive,
  };
}

function liveControls(live: Live, lang: Lang): ControlsVM {
  const idle = live.inFlight === null && !live.lineActive;
  if (live.keypad.open) {
    const can = canSubmit(live.keypad.value);
    return { kind: 'keypad', canSubmit: can, submitEnabled: can && idle, noNumberEnabled: idle };
  }
  const talk: 'disabled' | 'ready' | 'held' =
    live.talk === 'held' ? 'held' : live.talk === 'ready' && !live.lineActive && !busy(live) ? 'ready' : 'disabled';
  const yesNo = live.readback === null ? 'hidden' : idle ? 'enabled' : 'disabled';
  return {
    kind: 'call',
    talk,
    talkLabel: t(lang, live.talk === 'held' ? 'btn_release' : 'btn_talk'),
    typeNumber: live.typeNumberVisible,
    yesNo,
    hangup: true,
    hint: live.hint === null ? null : t(lang, live.hint),
  };
}

function endText(end: EndScreen, line: ShownLine | null, lang: Lang): { text: string; lang: Lang } {
  switch (end.kind) {
    case 'done':
      return { text: line?.text ?? t(lang, 'closing'), lang: line?.lang ?? lang };
    case 'not_taking_calls':
      return { text: line?.text ?? t(lang, 'not_taking_calls'), lang: line?.lang ?? lang };
    case 'out_of_tape':
      return { text: line?.text ?? t(lang, 'out_of_tape'), lang: line?.lang ?? lang };
    case 'hung_up':
      return { text: t(lang, 'hung_up'), lang };
    case 'unavailable':
      return { text: t(lang, 'unavailable'), lang };
    case 'line_dropped':
      return { text: t(lang, 'line_dropped'), lang };
    case 'rate_limited': {
      const base = t(lang, 'too_many_calls');
      const wait = end.waitMin;
      const shown = wait !== null && wait > 0 && wait <= MAX_SHOWN_WAIT_MIN;
      return { text: shown ? `${base} ${wait} ${MINUTE_UNIT[lang]}` : base, lang };
    }
  }
}

function endView(m: Model, end: EndScreen, line: ShownLine | null, number: string | null, lang: Lang): {
  screen: ScreenVM;
  controls: ControlsVM;
} {
  const { text, lang: textLang } = endText(end, line, lang);
  const done = end.kind === 'done';
  return {
    screen: {
      kind: 'end',
      text,
      lang: textLang,
      sub: done ? t(lang, PAGES[m.page].endedSubKey) : null,
      number: done && number !== null ? fill(t(lang, 'ended_number'), number) : null,
    },
    controls: {
      kind: 'end',
      callAgain: done || end.kind === 'hung_up',
      call: end.kind === 'unavailable' || end.kind === 'line_dropped',
    },
  };
}

export function toViewModel(m: Model): ViewModel {
  const stage = m.stage;
  const phase = derivePhase(m);
  const intro = stage.tag === 'intro';
  // On the intro screen the chip is the language. After that the latest machine line sets it (US-03.4).
  const lang: Lang = intro ? m.pickedLang : m.chromeLang;
  const page = PAGES[m.page];
  const statusKey = STATUS_KEY[phase];
  const base = {
    lang,
    phase,
    pageLabel: t(lang, page.tapeLabelKey),
    ...cassette(phase, m.reducedMotion),
    status: statusKey === null ? null : t(lang, statusKey),
    tajikNote: lang === 'tg' ? t('tg', 'tajik_note') : null,
    noVoice: null,
    focus: intro || stage.tag === 'live' ? null : ('screen' as const),
  };
  const notices = {
    machine: t(lang, 'notice_machine'),
    recording: t(lang, 'notice'),
    number: t(lang, 'notice_number'),
    privacyLink: t(lang, 'privacy_link'),
  };

  switch (stage.tag) {
    case 'intro':
    case 'connecting': {
      const problem =
        stage.tag === 'intro'
          ? !stage.support.ok
            ? t(lang, 'cant_record')
            : stage.micBlocked
              ? t(lang, 'mic_blocked')
              : null
          : null;
      return {
        ...base,
        screen: { kind: 'intro', title: t(lang, page.titleKey), sub: t(lang, page.subKey), problem },
        controls: {
          kind: 'intro',
          langs: CHIPS.map((c) => ({ ...c, pressed: c.lang === m.pickedLang })),
          // Call stays off while connecting, so a double tap cannot start two calls (US-05.10).
          callEnabled: stage.tag === 'intro' && stage.support.ok,
        },
        notices,
        announce: null,
      };
    }
    case 'live': {
      const live = stage.live;
      const line = live.line;
      return {
        ...base,
        screen: liveScreen(live, lang, m.reducedMotion),
        controls: liveControls(live, lang),
        notices: null,
        announce: line === null ? null : { lineId: line.id, text: line.text },
      };
    }
    case 'ended': {
      return {
        ...base,
        ...endView(m, stage.end, stage.line, stage.number, lang),
        notices,
        announce: null,
      };
    }
  }
}
