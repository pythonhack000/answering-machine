// P62: the view-model of the call page (design 5.9, 5.6, US-17, US-19, US-20.2, US-21.5, US-03.5).
// `toViewModel` is a pure function of the model. These tests fix what the caller sees in every
// phase: cassette state, status key, screen, controls, and the end screens. The model is built
// with the fixtures of P40. Numbers use the +992 90 000 0000 style (privacy.md section 7).

import { describe, expect, it } from 'vitest';
import type { Lang } from '../../src/core';
import type { I18nKey } from '../../src/shared/i18n/index';
import { t } from '../../src/shared/i18n/index';
import { PAGES } from '../../src/shared/pages';
import type { PageId } from '../../src/shared/pages';
import type { EndScreen, Live, Model, ShownLine, Stage } from '../../src/call/model/types';
import { toViewModel } from '../../src/call/model/view-model';
import type { ControlsVM, ScreenVM, ViewModel } from '../../src/call/model/view-model';
import { introModel, liveModel } from './helpers/model-fixtures';

// ---- helpers ----

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

const line = (o: Partial<ShownLine> = {}): ShownLine => ({
  id: 1,
  text: 'Who is calling, please?',
  lang: 'en',
  style: 'normal',
  clip: false,
  ...o,
});

const turnInFlight = { kind: 'turn', event: null } as const;
const tickInFlight = { kind: 'tick', event: { tag: 'haunt_tick' } } as const;

const live = (l: Partial<Live> = {}, m: Partial<Omit<Model, 'stage'>> = {}): ViewModel =>
  toViewModel(liveModel(l, m));

function endedModel(
  end: EndScreen,
  o: { line?: ShownLine | null; number?: string | null } = {},
  m: Partial<Omit<Model, 'stage'>> = {},
): Model {
  const stage: Stage = { tag: 'ended', end, line: o.line ?? null, number: o.number ?? null, tail: null };
  return { ...introModel(m), stage };
}

const ended = (
  end: EndScreen,
  o: { line?: ShownLine | null; number?: string | null } = {},
  m: Partial<Omit<Model, 'stage'>> = {},
): ViewModel => toViewModel(endedModel(end, o, m));

const connecting = (step: 'mic' | 'start'): ViewModel =>
  toViewModel({ ...introModel(), stage: { tag: 'connecting', step } });

function screenOf<K extends ScreenVM['kind']>(vm: ViewModel, kind: K): Extract<ScreenVM, { kind: K }> {
  const s = vm.screen;
  if (s.kind !== kind) throw new Error(`expected screen ${kind}, got ${s.kind}`);
  return s as Extract<ScreenVM, { kind: K }>;
}

function controlsOf<K extends ControlsVM['kind']>(vm: ViewModel, kind: K): Extract<ControlsVM, { kind: K }> {
  const c = vm.controls;
  if (c.kind !== kind) throw new Error(`expected controls ${kind}, got ${c.kind}`);
  return c as Extract<ControlsVM, { kind: K }>;
}

const text = (lang: Lang, key: I18nKey): string => t(lang, key);

// ---- the phase table (design 5.9) ----

describe('toViewModel: reels, LED and status key per phase', () => {
  const cases: readonly {
    readonly name: string;
    readonly vm: () => ViewModel;
    readonly reels: 'on' | 'off';
    readonly led: 'off' | 'blink' | 'rec';
    readonly status: I18nKey | null;
  }[] = [
    { name: 'intro', vm: () => toViewModel(introModel()), reels: 'off', led: 'off', status: null },
    { name: 'connecting (mic)', vm: () => connecting('mic'), reels: 'on', led: 'blink', status: 'status_connecting' },
    { name: 'connecting (start)', vm: () => connecting('start'), reels: 'on', led: 'blink', status: 'status_connecting' },
    {
      name: 'speaking',
      vm: () => live({ line: line(), lineActive: true }),
      reels: 'on',
      led: 'blink',
      status: 'status_speaking',
    },
    { name: 'your turn', vm: () => live({ talk: 'ready' }), reels: 'off', led: 'off', status: 'status_your_turn' },
    { name: 'recording', vm: () => live({ talk: 'held' }), reels: 'on', led: 'rec', status: 'status_recording' },
    {
      name: 'thinking (turn in flight)',
      vm: () => live({ inFlight: turnInFlight }),
      reels: 'on',
      led: 'blink',
      status: 'status_thinking',
    },
    {
      name: 'thinking (recording stopping)',
      vm: () => live({ talk: 'stopping' }),
      reels: 'on',
      led: 'blink',
      status: 'status_thinking',
    },
    {
      name: 'ended',
      vm: () => ended({ kind: 'done' }, { line: line({ text: 'Message recorded. Goodbye.' }) }),
      reels: 'off',
      led: 'off',
      status: 'status_ended',
    },
  ];

  for (const c of cases) {
    it(`${c.name}: reels ${c.reels}, led ${c.led}`, () => {
      const vm = c.vm();
      expect(vm.reels).toBe(c.reels);
      expect(vm.led).toBe(c.led);
    });

    it(`${c.name}: status is ${c.status ?? 'none'}`, () => {
      const vm = c.vm();
      expect(vm.status).toBe(c.status === null ? null : text('en', c.status));
    });
  }

  it('a tick in flight does not change the phase: still your turn', () => {
    const vm = live({ talk: 'ready', inFlight: tickInFlight });
    expect(vm.reels).toBe('off');
    expect(vm.led).toBe('off');
    expect(vm.status).toBe(text('en', 'status_your_turn'));
  });

  it('the status text follows the language of the latest machine line', () => {
    for (const lang of LANGS) {
      const vm = live({ line: line({ lang }), lineActive: true }, { chromeLang: lang });
      expect(vm.status).toBe(text(lang, 'status_speaking'));
      expect(vm.lang).toBe(lang);
    }
  });

  it('the phase is shown by the status text as well as by the LED (US-19.4, US-21.5)', () => {
    const recording = live({ talk: 'held' });
    expect(recording.led).toBe('rec');
    expect(recording.status).toBe(text('en', 'status_recording'));
    expect(recording.status).not.toBe(live({ talk: 'ready' }).status);
  });
});

describe('toViewModel: reduced motion (US-20.2)', () => {
  it('turns blink into dim in every phase that blinks', () => {
    const blinking: readonly ViewModel[] = [
      connecting('mic'),
      connecting('start'),
      live({ line: line(), lineActive: true }),
      live({ inFlight: turnInFlight }),
      live({ talk: 'stopping' }),
    ];
    for (const vm of blinking) expect(vm.led).toBe('blink');

    const calm: readonly ViewModel[] = [
      toViewModel({ ...introModel({ reducedMotion: true }), stage: { tag: 'connecting', step: 'mic' } }),
      toViewModel({ ...introModel({ reducedMotion: true }), stage: { tag: 'connecting', step: 'start' } }),
      live({ line: line(), lineActive: true }, { reducedMotion: true }),
      live({ inFlight: turnInFlight }, { reducedMotion: true }),
      live({ talk: 'stopping' }, { reducedMotion: true }),
    ];
    for (const vm of calm) expect(vm.led).toBe('dim');
  });

  it('keeps the recording LED solid red, and the off states off', () => {
    expect(live({ talk: 'held' }, { reducedMotion: true }).led).toBe('rec');
    expect(live({ talk: 'ready' }, { reducedMotion: true }).led).toBe('off');
    expect(toViewModel(introModel({ reducedMotion: true })).led).toBe('off');
    expect(ended({ kind: 'done' }, {}, { reducedMotion: true }).led).toBe('off');
  });

  it('never reports blink while reduced motion is on', () => {
    const models: readonly Model[] = [
      introModel({ reducedMotion: true }),
      liveModel({ line: line(), lineActive: true }, { reducedMotion: true }),
      liveModel({ talk: 'held' }, { reducedMotion: true }),
      liveModel({ inFlight: turnInFlight }, { reducedMotion: true }),
      endedModel({ kind: 'hung_up' }, {}, { reducedMotion: true }),
    ];
    for (const m of models) expect(toViewModel(m).led).not.toBe('blink');
  });

  it('shows the whole line at once instead of typing it', () => {
    const l = line({ text: 'What is it about, in a few words?' });
    expect(screenOf(live({ line: l, lineActive: true }), 'line').typed).toBe('animate');
    expect(screenOf(live({ line: l, lineActive: true }, { reducedMotion: true }), 'line').typed).toBe('full');
  });

  it('does not change the reels or the status text', () => {
    const on = live({ line: line(), lineActive: true }, { reducedMotion: true });
    const off = live({ line: line(), lineActive: true });
    expect(on.reels).toBe(off.reels);
    expect(on.status).toBe(off.status);
  });
});

// ---- screens while live ----

describe('toViewModel: the machine line screen', () => {
  it('shows the line text, id and language', () => {
    const l = line({ id: 4, text: 'Is there anything else you want me to pass on?', lang: 'en' });
    const s = screenOf(live({ line: l, lineActive: true }), 'line');
    expect(s.id).toBe(4);
    expect(s.text).toBe(l.text);
    expect(s.lang).toBe('en');
  });

  it('carries the lang of the line, so Tajik text is tagged tg', () => {
    const l = line({ text: 'Шумо кистед?', lang: 'tg' });
    const s = screenOf(live({ line: l, lineActive: true }, { chromeLang: 'tg' }), 'line');
    expect(s.lang).toBe('tg');
  });

  it('keeps the last line on screen when it is no longer active', () => {
    const l = line({ text: 'Who is calling, please?' });
    const s = screenOf(live({ line: l, lineActive: false, talk: 'ready' }), 'line');
    expect(s.text).toBe(l.text);
  });

  it('marks the clip path only for a clip line', () => {
    const clip = line({ text: 'Салом.', lang: 'tg', clip: true });
    expect(screenOf(live({ line: clip, lineActive: true }, { chromeLang: 'tg' }), 'line').clipPlaying).toBe(true);
    expect(screenOf(live({ line: line(), lineActive: true }), 'line').clipPlaying).toBe(false);
  });

  it('announces the full line once, keyed by the line id', () => {
    const l = line({ id: 7, text: 'What is it about, in a few words?' });
    expect(live({ line: l, lineActive: true }).announce).toEqual({ lineId: 7, text: l.text });
    expect(live({ line: l, lineActive: false, talk: 'ready' }).announce).toEqual({ lineId: 7, text: l.text });
    expect(toViewModel(introModel()).announce).toBeNull();
  });
});

describe('toViewModel: the read-back screen (US-14)', () => {
  const rbLine = line({ id: 5, text: 'I heard: plus nine nine two. Is that right?' });
  const readback = { display: '+992 90 000 0000', spoken: 'plus nine nine two nine zero' };

  it('shows the sentence, the large number and the spoken words, exactly as given', () => {
    const s = screenOf(live({ readback, line: rbLine, lineActive: true }), 'readback');
    expect(s.id).toBe(5);
    expect(s.sentence).toBe(rbLine.text);
    expect(s.display).toBe(readback.display);
    expect(s.spoken).toBe(readback.spoken);
    expect(s.lang).toBe('en');
  });

  it('puts markup in the number through unchanged, as plain text (the DOM layer uses textContent)', () => {
    const odd = { display: '<b>+992</b>', spoken: '<i>plus</i>' };
    const s = screenOf(live({ readback: odd, line: rbLine }), 'readback');
    expect(s.display).toBe('<b>+992</b>');
    expect(s.spoken).toBe('<i>plus</i>');
  });

  it('yes and no are hidden with no read-back', () => {
    const c = controlsOf(live({ talk: 'ready', line: line() }), 'call');
    expect(c.yesNo).toBe('hidden');
  });

  it('yes and no are enabled only with a read-back and an idle model', () => {
    const idle = controlsOf(live({ readback, line: rbLine, talk: 'ready' }), 'call');
    expect(idle.yesNo).toBe('enabled');
  });

  it('yes and no are disabled while the read-back line is still active', () => {
    const c = controlsOf(live({ readback, line: rbLine, lineActive: true }), 'call');
    expect(c.yesNo).toBe('disabled');
  });

  it('yes and no are disabled while a request is in flight, a tick included (D5)', () => {
    const base = { readback, line: rbLine, talk: 'ready' } as const;
    expect(controlsOf(live({ ...base, inFlight: turnInFlight }), 'call').yesNo).toBe('disabled');
    expect(controlsOf(live({ ...base, inFlight: { kind: 'event', event: { tag: 'confirm_yes' } } }), 'call').yesNo).toBe(
      'disabled',
    );
    expect(controlsOf(live({ ...base, inFlight: tickInFlight }), 'call').yesNo).toBe('disabled');
  });

  it('the talk button stays available beside yes and no so the caller can answer by voice (US-14.4)', () => {
    const c = controlsOf(live({ readback, line: rbLine, talk: 'ready' }), 'call');
    expect(c.talk).toBe('ready');
  });
});

describe('toViewModel: the keypad screen (US-15)', () => {
  const open = (value: string, invalid = false): Partial<Live> => ({
    keypad: { open: true, value, invalid },
    typeNumberVisible: true,
  });

  it('shows the plus sign as a placeholder when the value is empty', () => {
    const s = screenOf(live(open('')), 'keypad');
    expect(s.display).toBe('+');
    expect(s.placeholder).toBe(true);
  });

  it('shows the typed value and no placeholder', () => {
    const s = screenOf(live(open('+992900000000')), 'keypad');
    expect(s.display).toBe('+992900000000');
    expect(s.placeholder).toBe(false);
  });

  it('shows number_invalid only when the number was rejected', () => {
    expect(screenOf(live(open('+9929', false)), 'keypad').invalidMsg).toBeNull();
    expect(screenOf(live(open('+9929', true)), 'keypad').invalidMsg).toBe(text('en', 'number_invalid'));
  });

  it('use-this-number needs a digit', () => {
    expect(controlsOf(live(open('')), 'keypad').submitEnabled).toBe(false);
    expect(controlsOf(live(open('+')), 'keypad').submitEnabled).toBe(false);
    expect(controlsOf(live(open('+9')), 'keypad').submitEnabled).toBe(true);
    expect(controlsOf(live(open('+9')), 'keypad').canSubmit).toBe(true);
    expect(controlsOf(live(open('+')), 'keypad').canSubmit).toBe(false);
  });

  it('use-this-number and no-number are disabled while a request is in flight or a line is active', () => {
    const busy = controlsOf(live({ ...open('+992900000000'), inFlight: turnInFlight }), 'keypad');
    expect(busy.submitEnabled).toBe(false);
    expect(busy.noNumberEnabled).toBe(false);
    const speaking = controlsOf(live({ ...open('+992900000000'), line: line(), lineActive: true }), 'keypad');
    expect(speaking.submitEnabled).toBe(false);
    expect(speaking.noNumberEnabled).toBe(false);
    const idle = controlsOf(live(open('+992900000000')), 'keypad');
    expect(idle.submitEnabled).toBe(true);
    expect(idle.noNumberEnabled).toBe(true);
  });
});

describe('toViewModel: live controls', () => {
  it('shows the talk button ready with the btn_talk label', () => {
    const c = controlsOf(live({ talk: 'ready', line: line() }), 'call');
    expect(c.talk).toBe('ready');
    expect(c.talkLabel).toBe(text('en', 'btn_talk'));
  });

  it('shows the held state and the release label while recording, so colour is not the only cue (US-21.5)', () => {
    const c = controlsOf(live({ talk: 'held' }), 'call');
    expect(c.talk).toBe('held');
    expect(c.talkLabel).toBe(text('en', 'btn_release'));
    expect(c.talkLabel).not.toBe(text('en', 'btn_talk'));
  });

  it('toggles the label for click-only use: talk, then release, then talk (US-12.8)', () => {
    const before = controlsOf(live({ talk: 'ready' }), 'call').talkLabel;
    const during = controlsOf(live({ talk: 'held' }), 'call').talkLabel;
    const after = controlsOf(live({ talk: 'ready' }), 'call').talkLabel;
    expect(before).toBe(text('en', 'btn_talk'));
    expect(during).toBe(text('en', 'btn_release'));
    expect(after).toBe(before);
  });

  it('does not offer a ready talk button while a line is active, a request is in flight, or the beep plays', () => {
    expect(controlsOf(live({ talk: 'ready', line: line(), lineActive: true }), 'call').talk).not.toBe('ready');
    expect(controlsOf(live({ talk: 'off', inFlight: turnInFlight }), 'call').talk).toBe('disabled');
    expect(controlsOf(live({ talk: 'stopping' }), 'call').talk).toBe('disabled');
    expect(controlsOf(live({ talk: 'arming' }), 'call').talk).not.toBe('ready');
  });

  it('shows Type the number only once the server has offered it, and Hang up for the whole live stage', () => {
    expect(controlsOf(live({ talk: 'ready', typeNumberVisible: false }), 'call').typeNumber).toBe(false);
    expect(controlsOf(live({ talk: 'ready', typeNumberVisible: true }), 'call').typeNumber).toBe(true);
    for (const l of [{}, { talk: 'held' }, { inFlight: turnInFlight }, { line: line(), lineActive: true }] as const) {
      expect(controlsOf(live(l), 'call').hangup).toBe(true);
    }
  });

  it('shows the hint in the language of the call, or none', () => {
    expect(controlsOf(live({ talk: 'ready' }), 'call').hint).toBeNull();
    expect(controlsOf(live({ talk: 'ready', hint: 'hold_hint' }), 'call').hint).toBe(text('en', 'hold_hint'));
    expect(controlsOf(live({ talk: 'ready', hint: 'send_failed' }), 'call').hint).toBe(text('en', 'send_failed'));
    expect(controlsOf(live({ talk: 'ready', hint: 'number_noted' }), 'call').hint).toBe(text('en', 'number_noted'));
    expect(controlsOf(live({ talk: 'ready', hint: 'hold_hint' }, { chromeLang: 'ru' }), 'call').hint).toBe(
      text('ru', 'hold_hint'),
    );
  });

  it('shows no counter, no timer and no verdict: a Haunt line looks like a normal one (US-18.3, US-18.4)', () => {
    const normal = live({ line: line({ style: 'normal' }), lineActive: true, hauntWait: false });
    const possessed = live({ line: line({ style: 'possessed' }), lineActive: true, hauntWait: true });
    expect(possessed).toEqual(normal);
  });

  it('is not changed by the style of the line in any phase', () => {
    for (const style of ['normal', 'possessed'] as const) {
      const a = live({ line: line({ style }), talk: 'ready' });
      const b = live({ line: line({ style: style === 'normal' ? 'possessed' : 'normal' }), talk: 'ready' });
      expect(a).toEqual(b);
    }
  });

  it('the voice-warning field is not model state: noVoice is null', () => {
    expect(live({ line: line(), lineActive: true }).noVoice).toBeNull();
    expect(toViewModel(introModel()).noVoice).toBeNull();
  });
});

// ---- intro (US-19.7, US-03, US-04, US-05.2) ----

describe('toViewModel: the intro screen', () => {
  it('shows the default page copy from PAGES', () => {
    const vm = toViewModel(introModel());
    const cfg = PAGES.default;
    expect(vm.pageLabel).toBe(text('en', cfg.tapeLabelKey));
    const s = screenOf(vm, 'intro');
    expect(s.title).toBe(text('en', cfg.titleKey));
    expect(s.sub).toBe(text('en', cfg.subKey));
  });

  it('page100 copy comes from PAGES, in every language', () => {
    const pages: readonly PageId[] = ['default', 'page100'];
    for (const page of pages) {
      for (const lang of LANGS) {
        const vm = toViewModel(introModel({ page, pickedLang: lang, chromeLang: lang }));
        const cfg = PAGES[page];
        expect(vm.pageLabel).toBe(text(lang, cfg.tapeLabelKey));
        const s = screenOf(vm, 'intro');
        expect(s.title).toBe(text(lang, cfg.titleKey));
        expect(s.sub).toBe(text(lang, cfg.subKey));
      }
    }
  });

  it('page100 changes the label, title and sub, and nothing else (US-04.4)', () => {
    const a = toViewModel(introModel({ page: 'default' }));
    const b = toViewModel(introModel({ page: 'page100' }));
    expect(b.pageLabel).not.toBe(a.pageLabel);
    expect(b.notices).toEqual(a.notices);
    expect(b.controls).toEqual(a.controls);
    expect(b.status).toBe(a.status);
    expect(b.reels).toBe(a.reels);
    expect(b.led).toBe(a.led);
  });

  it('the default copy has no car text (C-2)', () => {
    const vm = toViewModel(introModel());
    const s = screenOf(vm, 'intro');
    expect(`${vm.pageLabel} ${s.title} ${s.sub}`.toLowerCase()).not.toContain('car');
  });

  it('shows both notices and the privacy link, in the picked language, in the order of US-19.7', () => {
    for (const lang of LANGS) {
      const vm = toViewModel(introModel({ pickedLang: lang, chromeLang: lang }));
      expect(vm.notices).not.toBeNull();
      expect(vm.notices?.machine).toBe(text(lang, 'notice_machine'));
      expect(vm.notices?.recording).toBe(text(lang, 'notice'));
      expect(vm.notices?.number).toBe(text(lang, 'notice_number'));
      expect(vm.notices?.privacyLink).toBe(text(lang, 'privacy_link'));
      expect(Object.keys(vm.notices ?? {})).toEqual(['machine', 'recording', 'number', 'privacyLink']);
    }
  });

  it('the recording notice says no audio is stored and never claims nothing is recorded', () => {
    const rec = toViewModel(introModel()).notices?.recording ?? '';
    expect(rec).toContain('No audio is stored');
    expect(rec.toLowerCase()).not.toContain('nothing is recorded');
    expect(rec.toLowerCase()).not.toContain('nothing leaves your device');
  });

  it('shows three chips EN, RU, TJ with full names, and presses the picked one', () => {
    for (const picked of LANGS) {
      const c = controlsOf(toViewModel(introModel({ pickedLang: picked, chromeLang: picked })), 'intro');
      expect(c.langs.map((x) => x.lang)).toEqual(['en', 'ru', 'tg']);
      expect(c.langs.map((x) => x.label)).toEqual(['EN', 'RU', 'TJ']);
      expect(c.langs.map((x) => x.name)).toEqual(['English', 'Русский', 'Тоҷикӣ']);
      expect(c.langs.filter((x) => x.pressed).map((x) => x.lang)).toEqual([picked]);
    }
  });

  it('switches every visible string to the picked language at once (US-03.3)', () => {
    const en = toViewModel(introModel({ pickedLang: 'en', chromeLang: 'en' }));
    const ru = toViewModel(introModel({ pickedLang: 'ru', chromeLang: 'ru' }));
    expect(ru.lang).toBe('ru');
    expect(en.lang).toBe('en');
    expect(ru.pageLabel).not.toBe(en.pageLabel);
    expect(ru.notices?.recording).not.toBe(en.notices?.recording);
  });

  it('enables Call in a supported browser', () => {
    const vm = toViewModel(introModel());
    expect(controlsOf(vm, 'intro').callEnabled).toBe(true);
    expect(screenOf(vm, 'intro').problem).toBeNull();
  });

  it('disables Call and says cant_record when the browser cannot record', () => {
    for (const reason of ['insecure', 'no_mic_api', 'no_recorder', 'no_mime'] as const) {
      const vm = toViewModel(introModel({}, { support: { ok: false, reason } }));
      expect(controlsOf(vm, 'intro').callEnabled).toBe(false);
      expect(screenOf(vm, 'intro').problem).toBe(text('en', 'cant_record'));
    }
  });

  it('keeps Call enabled and says mic_blocked after a denied microphone', () => {
    const vm = toViewModel(introModel({}, { micBlocked: true }));
    expect(controlsOf(vm, 'intro').callEnabled).toBe(true);
    expect(screenOf(vm, 'intro').problem).toBe(text('en', 'mic_blocked'));
  });

  it('shows no recording-state text on the intro screen', () => {
    const vm = toViewModel(introModel());
    expect(vm.status).toBeNull();
    expect(vm.announce).toBeNull();
  });
});

describe('toViewModel: the Tajik note (US-03.5)', () => {
  const note = text('tg', 'tajik_note');

  it('shows on the intro screen when Tajik is picked', () => {
    const vm = toViewModel(introModel({ pickedLang: 'tg', chromeLang: 'tg' }));
    expect(vm.tajikNote).toBe(note);
  });

  it('is hidden on the intro screen for English and Russian', () => {
    expect(toViewModel(introModel({ pickedLang: 'en', chromeLang: 'en' })).tajikNote).toBeNull();
    expect(toViewModel(introModel({ pickedLang: 'ru', chromeLang: 'ru' })).tajikNote).toBeNull();
  });

  it('stays during a Tajik call, in every live phase', () => {
    const phases: readonly Partial<Live>[] = [
      { line: line({ lang: 'tg', text: 'Шумо кистед?' }), lineActive: true },
      { talk: 'ready' },
      { talk: 'held' },
      { inFlight: turnInFlight },
    ];
    for (const p of phases) expect(live(p, { pickedLang: 'tg', chromeLang: 'tg' }).tajikNote).toBe(note);
  });

  it('is absent during an English call', () => {
    expect(live({ talk: 'ready' }).tajikNote).toBeNull();
    expect(live({ line: line(), lineActive: true }).tajikNote).toBeNull();
  });

  it('follows the language of the latest machine line, not the picked chip', () => {
    expect(live({ talk: 'ready' }, { pickedLang: 'tg', chromeLang: 'ru' }).tajikNote).toBeNull();
    expect(live({ talk: 'ready' }, { pickedLang: 'en', chromeLang: 'tg' }).tajikNote).toBe(note);
  });

  it('the note does not claim the machine speaks Tajik aloud', () => {
    expect(text('en', 'tajik_note').toLowerCase()).toContain('no tajik voice');
  });
});

// ---- end screens (design 5.6, US-16, US-17) ----

describe('toViewModel: end screens', () => {
  const closing = line({ id: 9, text: 'Message recorded. Goodbye.' });

  it('done: the kept closing line, the page sub line, and Call again', () => {
    const vm = ended({ kind: 'done' }, { line: closing });
    const s = screenOf(vm, 'end');
    expect(s.text).toBe('Message recorded. Goodbye.');
    expect(s.lang).toBe('en');
    expect(s.sub).toBe(text('en', PAGES.default.endedSubKey));
    expect(s.number).toBeNull();
    expect(controlsOf(vm, 'end')).toEqual({ kind: 'end', callAgain: true, call: false });
  });

  it('done on page100: the station sub line', () => {
    const vm = ended({ kind: 'done' }, { line: closing }, { page: 'page100' });
    expect(screenOf(vm, 'end').sub).toBe(text('en', PAGES.page100.endedSubKey));
  });

  it('done: the end sub line promises nothing on the owner behalf (voice.md)', () => {
    for (const lang of LANGS) {
      for (const page of ['default', 'page100'] as const) {
        const vm = ended({ kind: 'done' }, { line: line({ lang, text: 'x' }) }, { page, chromeLang: lang });
        const sub = (screenOf(vm, 'end').sub ?? '').toLowerCase();
        expect(sub).not.toContain('will call');
        expect(sub).not.toContain('call you back');
      }
    }
  });

  it('done with a confirmed number: shows the number from the read-back', () => {
    const vm = ended({ kind: 'done' }, { line: closing, number: '+992 90 000 0000' });
    const s = screenOf(vm, 'end');
    expect(s.number).not.toBeNull();
    expect(s.number).toContain('+992 90 000 0000');
  });

  it('done without a confirmed number: no number line', () => {
    expect(screenOf(ended({ kind: 'done' }, { line: closing, number: null }), 'end').number).toBeNull();
  });

  it('hung_up: the hung_up text and Call again', () => {
    const vm = ended({ kind: 'hung_up' });
    const s = screenOf(vm, 'end');
    expect(s.text).toBe(text('en', 'hung_up'));
    expect(controlsOf(vm, 'end')).toEqual({ kind: 'end', callAgain: true, call: false });
  });

  it('hung_up in Russian and Tajik uses that language', () => {
    for (const lang of ['ru', 'tg'] as const) {
      const s = screenOf(ended({ kind: 'hung_up' }, {}, { chromeLang: lang }), 'end');
      expect(s.text).toBe(text(lang, 'hung_up'));
      expect(s.lang).toBe(lang);
    }
  });

  it('not_taking_calls: one line, no button, nothing else (US-17.1)', () => {
    const vm = ended({ kind: 'not_taking_calls' }, { line: line({ text: 'This line is not taking calls.' }) });
    const s = screenOf(vm, 'end');
    expect(s.text).toBe('This line is not taking calls.');
    expect(s.sub).toBeNull();
    expect(s.number).toBeNull();
    expect(controlsOf(vm, 'end')).toEqual({ kind: 'end', callAgain: false, call: false });
    expect(vm.reels).toBe('off');
    expect(vm.led).toBe('off');
  });

  it('not_taking_calls without a line from the server uses the table text', () => {
    const s = screenOf(ended({ kind: 'not_taking_calls' }), 'end');
    expect(s.text).toBe(text('en', 'not_taking_calls'));
    expect(s.sub).toBeNull();
  });

  it('not_taking_calls shows no number even if the model held one', () => {
    const s = screenOf(ended({ kind: 'not_taking_calls' }, { number: '+992 90 000 0000' }), 'end');
    expect(s.number).toBeNull();
  });

  it('not_taking_calls reveals nothing about a block, a rule or a reason', () => {
    for (const lang of LANGS) {
      const s = screenOf(ended({ kind: 'not_taking_calls' }, {}, { chromeLang: lang }), 'end');
      expect(s.text).toBe(text(lang, 'not_taking_calls'));
      expect(s.text.toLowerCase()).not.toMatch(/block|ignor|spam|scam|snooz/);
    }
  });

  it('out_of_tape: the machine line, no button, no retry (US-17.2)', () => {
    const vm = ended({ kind: 'out_of_tape' }, { line: line({ text: text('en', 'out_of_tape') }) });
    expect(screenOf(vm, 'end').text).toBe(text('en', 'out_of_tape'));
    expect(controlsOf(vm, 'end')).toEqual({ kind: 'end', callAgain: false, call: false });
  });

  it('out_of_tape without a line from the server uses the table text', () => {
    expect(screenOf(ended({ kind: 'out_of_tape' }), 'end').text).toBe(text('en', 'out_of_tape'));
  });

  it('rate_limited without a wait: too_many_calls only, no button (US-17.4)', () => {
    const vm = ended({ kind: 'rate_limited', waitMin: null });
    expect(screenOf(vm, 'end').text).toBe(text('en', 'too_many_calls'));
    expect(controlsOf(vm, 'end')).toEqual({ kind: 'end', callAgain: false, call: false });
  });

  it('rate_limited with a wait: too_many_calls plus the minutes', () => {
    const vm = ended({ kind: 'rate_limited', waitMin: 5 });
    const s = screenOf(vm, 'end');
    expect(s.text.startsWith(text('en', 'too_many_calls'))).toBe(true);
    expect(s.text).toContain('5');
    expect(controlsOf(vm, 'end')).toEqual({ kind: 'end', callAgain: false, call: false });
  });

  it('unavailable: the unavailable text and a Call button, not Call again (US-17.3)', () => {
    const vm = ended({ kind: 'unavailable' });
    expect(screenOf(vm, 'end').text).toBe(text('en', 'unavailable'));
    expect(controlsOf(vm, 'end')).toEqual({ kind: 'end', callAgain: false, call: true });
  });

  it('line_dropped: the line_dropped text and a Call button (US-17.5)', () => {
    const vm = ended({ kind: 'line_dropped' });
    expect(screenOf(vm, 'end').text).toBe(text('en', 'line_dropped'));
    expect(controlsOf(vm, 'end')).toEqual({ kind: 'end', callAgain: false, call: true });
  });

  it('every end screen stops the reels, turns the LED off and says the call has ended', () => {
    const screens: readonly EndScreen[] = [
      { kind: 'done' },
      { kind: 'hung_up' },
      { kind: 'not_taking_calls' },
      { kind: 'out_of_tape' },
      { kind: 'unavailable' },
      { kind: 'line_dropped' },
      { kind: 'rate_limited', waitMin: null },
      { kind: 'rate_limited', waitMin: 12 },
    ];
    for (const end of screens) {
      const vm = ended(end, { line: closing });
      expect(vm.reels).toBe('off');
      expect(vm.led).toBe('off');
      expect(vm.status).toBe(text('en', 'status_ended'));
    }
  });

  it('every end screen keeps the tape label, the notices and the privacy link (US-17.6)', () => {
    const screens: readonly EndScreen[] = [
      { kind: 'done' },
      { kind: 'hung_up' },
      { kind: 'not_taking_calls' },
      { kind: 'out_of_tape' },
      { kind: 'unavailable' },
      { kind: 'line_dropped' },
      { kind: 'rate_limited', waitMin: null },
    ];
    for (const end of screens) {
      const vm = ended(end);
      expect(vm.pageLabel).toBe(text('en', PAGES.default.tapeLabelKey));
      expect(vm.notices?.machine).toBe(text('en', 'notice_machine'));
      expect(vm.notices?.recording).toBe(text('en', 'notice'));
      expect(vm.notices?.privacyLink).toBe(text('en', 'privacy_link'));
    }
  });

  it('the end screens are built by the same view code: same screen kind for all of them (US-17.7)', () => {
    const kinds = (
      [
        { kind: 'done' },
        { kind: 'not_taking_calls' },
        { kind: 'out_of_tape' },
        { kind: 'unavailable' },
        { kind: 'line_dropped' },
        { kind: 'rate_limited', waitMin: null },
      ] as const
    ).map((end) => ended(end).screen.kind);
    expect(new Set(kinds)).toEqual(new Set(['end']));
  });

  it('error screens show no status number, no server message and no code', () => {
    const errors: readonly EndScreen[] = [
      { kind: 'unavailable' },
      { kind: 'line_dropped' },
      { kind: 'rate_limited', waitMin: null },
    ];
    for (const lang of LANGS) {
      for (const end of errors) {
        const s = screenOf(ended(end, {}, { chromeLang: lang }), 'end');
        expect(s.text).not.toMatch(/\d/);
        expect(s.text).not.toMatch(/\b(4\d\d|5\d\d)\b/);
        expect(s.sub).toBeNull();
        expect(s.number).toBeNull();
      }
      expect(screenOf(ended({ kind: 'unavailable' }, {}, { chromeLang: lang }), 'end').text).toBe(
        text(lang, 'unavailable'),
      );
      expect(screenOf(ended({ kind: 'line_dropped' }, {}, { chromeLang: lang }), 'end').text).toBe(
        text(lang, 'line_dropped'),
      );
    }
  });

  it('an error screen ignores a stale line and number held by the model', () => {
    const vm = ended({ kind: 'unavailable' }, { line: closing, number: '+992 90 000 0000' });
    const s = screenOf(vm, 'end');
    expect(s.text).toBe(text('en', 'unavailable'));
    expect(s.number).toBeNull();
  });
});

// ---- purity ----

describe('toViewModel: purity', () => {
  it('returns equal values for the same model, and does not change the model', () => {
    const m = liveModel({ line: line(), lineActive: true, readback: { display: '+992 90 000 0000', spoken: 'plus' } });
    const before = JSON.stringify(m);
    expect(toViewModel(m)).toEqual(toViewModel(m));
    expect(JSON.stringify(m)).toBe(before);
  });
});
