// DOM glue (design 11.3). Applies a ViewModel to the static elements of index.html and holds no
// rule. It writes only `textContent`, the attributes `hidden`, `disabled`, `aria-pressed`,
// `aria-label`, `lang`, `data-reels`, `data-led`, `data-phase`, and class names. It never builds
// markup from a string and never creates elements: every screen and button already exists in
// index.html and is toggled with `hidden`.
//
// Element ids this module expects (P110 must provide them):
//   #phone (data-reels, data-led, data-phase), #tape
//   #screen (tabindex="-1"), blocks #screen-intro, #screen-line, #screen-readback, #screen-keypad,
//   #screen-end, with #intro-title, #intro-sub, #intro-problem, #line, #line-clip, #rb-sentence,
//   #rb-number, #rb-spoken, #kp-display, #kp-invalid, #end-text, #end-sub, #end-number
//   #notices with #notice-machine, #notice-recording, #notice-number, #privacy-link
//   #tajik-note, #no-voice, #status (status live region), #announce-line (line live region)
//   #controls with panels #controls-intro, #controls-call, #controls-keypad, #controls-end
//   #chips holding <button data-lang="en|ru|tg">, #btn-call
//   #btn-talk, #btn-type-number, #yesno with #btn-yes and #btn-no, #btn-hangup, #hint
//   #btn-use-number, #btn-no-number, #btn-back
//   #btn-call-again, #btn-call-end

import type { Lang } from '../../core';
import { t } from '../../shared/i18n/index';
import type { I18nKey } from '../../shared/i18n/index';
import type { DomPort } from '../io/ports';
import type { ViewModel } from '../model/view-model';
import { createAnnouncer } from './announce';

export interface DomHandle extends DomPort {
  /** The element the typing animator writes into. */
  readonly lineElement: HTMLElement;
  /** True when the current line should appear whole (view-model `typed: 'full'`). */
  isFull(): boolean;
}

type ScreenKind = ViewModel['screen']['kind'];
type ControlsKind = ViewModel['controls']['kind'];

const SCREEN_BLOCKS: Readonly<Record<ScreenKind, string>> = {
  intro: 'screen-intro',
  line: 'screen-line',
  readback: 'screen-readback',
  keypad: 'screen-keypad',
  end: 'screen-end',
};

const CONTROL_PANELS: Readonly<Record<ControlsKind, string>> = {
  intro: 'controls-intro',
  call: 'controls-call',
  keypad: 'controls-keypad',
  end: 'controls-end',
};

// Static button labels that come from the table in the language of the view-model.
const BUTTON_LABELS: readonly (readonly [string, I18nKey])[] = [
  ['btn-call', 'btn_call'],
  ['btn-type-number', 'btn_type_number'],
  ['btn-yes', 'btn_yes'],
  ['btn-no', 'btn_no'],
  ['btn-hangup', 'btn_hangup'],
  ['btn-use-number', 'btn_use_number'],
  ['btn-no-number', 'btn_no_number'],
  ['btn-back', 'btn_back'],
  ['btn-call-again', 'btn_call_again'],
  ['btn-call-end', 'btn_call'],
];

// A missing element is a programmer error (index.html and this list disagree), so it throws.
function byId(doc: Document, id: string): HTMLElement {
  const el = doc.getElementById(id);
  if (el === null) throw new Error(`missing element #${id}`);
  return el;
}

// Writes only when the text changed, so a typing animation or a selection is not disturbed.
function setText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

function setLang(el: HTMLElement, lang: Lang): void {
  if (el.getAttribute('lang') !== lang) el.setAttribute('lang', lang);
}

export function createDom(doc: Document): DomHandle {
  const phone = byId(doc, 'phone');
  const tape = byId(doc, 'tape');
  const screen = byId(doc, 'screen');
  const line = byId(doc, 'line');
  const lineClip = byId(doc, 'line-clip');
  const noVoice = byId(doc, 'no-voice');
  const tajikNote = byId(doc, 'tajik-note');
  const notices = byId(doc, 'notices');
  const controls = byId(doc, 'controls');

  const blocks = Object.fromEntries(
    (Object.keys(SCREEN_BLOCKS) as ScreenKind[]).map((k) => [k, byId(doc, SCREEN_BLOCKS[k])]),
  ) as Record<ScreenKind, HTMLElement>;
  const panels = Object.fromEntries(
    (Object.keys(CONTROL_PANELS) as ControlsKind[]).map((k) => [k, byId(doc, CONTROL_PANELS[k])]),
  ) as Record<ControlsKind, HTMLElement>;

  const introTitle = byId(doc, 'intro-title');
  const introSub = byId(doc, 'intro-sub');
  const introProblem = byId(doc, 'intro-problem');
  const rbSentence = byId(doc, 'rb-sentence');
  const rbNumber = byId(doc, 'rb-number');
  const rbSpoken = byId(doc, 'rb-spoken');
  const kpDisplay = byId(doc, 'kp-display');
  const kpInvalid = byId(doc, 'kp-invalid');
  const endText = byId(doc, 'end-text');
  const endSub = byId(doc, 'end-sub');
  const endNumber = byId(doc, 'end-number');

  const noticeMachine = byId(doc, 'notice-machine');
  const noticeRecording = byId(doc, 'notice-recording');
  const noticeNumber = byId(doc, 'notice-number');
  const privacyLink = byId(doc, 'privacy-link');

  const btnCall = byId(doc, 'btn-call') as HTMLButtonElement;
  const btnTalk = byId(doc, 'btn-talk') as HTMLButtonElement;
  const btnTypeNumber = byId(doc, 'btn-type-number');
  const yesNo = byId(doc, 'yesno');
  const btnYes = byId(doc, 'btn-yes') as HTMLButtonElement;
  const btnNo = byId(doc, 'btn-no') as HTMLButtonElement;
  const btnHangup = byId(doc, 'btn-hangup');
  const hint = byId(doc, 'hint');
  const btnUse = byId(doc, 'btn-use-number') as HTMLButtonElement;
  const btnNoNumber = byId(doc, 'btn-no-number') as HTMLButtonElement;
  const btnCallAgain = byId(doc, 'btn-call-again');
  const btnCallEnd = byId(doc, 'btn-call-end');

  // The recording notice holds the #notice-number span, so its own text goes into the first text
  // node. Writing textContent on the paragraph would delete the span. The `notice` key starts
  // with the machine sentence, which #notice-machine already shows, so that prefix is cut.
  function setRecordingText(recording: string, machine: string): void {
    let text = recording;
    if (machine !== '' && text.startsWith(machine)) text = text.slice(machine.length);
    text = text.trim();
    let node: Node | null = null;
    for (const child of Array.from(noticeRecording.childNodes)) {
      if (child.nodeType === 3) {
        node = child;
        break;
      }
    }
    if (node === null) {
      node = doc.createTextNode('');
      noticeRecording.insertBefore(node, noticeRecording.firstChild);
    }
    const next = text === '' ? '' : `${text} `;
    if (node.nodeValue !== next) node.nodeValue = next;
  }

  const labelled = BUTTON_LABELS.map(([id, key]) => ({ el: byId(doc, id), key }));
  const chips = Array.from(byId(doc, 'chips').querySelectorAll<HTMLElement>('[data-lang]'));

  const announcer = createAnnouncer({ line: byId(doc, 'announce-line'), status: byId(doc, 'status') });

  let last: ViewModel | null = null;
  let lastLineId: number | null = null;
  let lastScreenKind: ScreenKind | null = null;
  let lastControlsKind: ControlsKind | null = null;
  let lastFocus: ViewModel['focus'] = null;

  function applyScreen(vm: ViewModel): void {
    const s = vm.screen;
    for (const kind of Object.keys(blocks) as ScreenKind[]) blocks[kind].hidden = kind !== s.kind;

    switch (s.kind) {
      case 'intro':
        setText(introTitle, s.title);
        setText(introSub, s.sub);
        setText(introProblem, s.problem ?? '');
        introProblem.hidden = s.problem === null;
        break;
      case 'line': {
        const fresh = lastScreenKind !== 'line' || lastLineId !== s.id;
        setLang(line, s.lang);
        lineClip.hidden = !s.clipPlaying;
        setText(lineClip, s.clipPlaying ? t(vm.lang, 'greeting_clip_playing') : '');
        // While the owner's clip plays the greeting words are not shown (C-8). A clip that falls
        // back to text is written by the animator, which starts after this call.
        if (s.clipPlaying) {
          if (fresh) line.textContent = '';
        } else if (s.typed === 'full') {
          setText(line, s.text);
        } else if (fresh) {
          // The animator writes the typed prefix from here on.
          line.textContent = '';
        }
        lastLineId = s.id;
        break;
      }
      case 'readback':
        setLang(rbSentence, s.lang);
        setLang(rbSpoken, s.lang);
        setText(rbSentence, s.sentence);
        setText(rbNumber, s.display);
        setText(rbSpoken, s.spoken);
        lastLineId = s.id;
        break;
      case 'keypad':
        setText(kpDisplay, s.display);
        kpDisplay.classList.toggle('is-placeholder', s.placeholder);
        setText(kpInvalid, s.invalidMsg ?? '');
        kpInvalid.hidden = s.invalidMsg === null;
        break;
      case 'end':
        setLang(endText, s.lang);
        setText(endText, s.text);
        setText(endSub, s.sub ?? '');
        endSub.hidden = s.sub === null;
        setText(endNumber, s.number ?? '');
        endNumber.hidden = s.number === null;
        break;
    }
    lastScreenKind = s.kind;
  }

  function applyControls(vm: ViewModel): void {
    const c = vm.controls;
    for (const kind of Object.keys(panels) as ControlsKind[]) panels[kind].hidden = kind !== c.kind;

    // The level meter animates while the talk button is held (CSS keys off this class).
    controls.classList.toggle('is-talking', c.kind === 'call' && c.talk === 'held');

    switch (c.kind) {
      case 'intro':
        btnCall.disabled = !c.callEnabled;
        for (const chip of chips) {
          const entry = c.langs.find((l) => l.lang === chip.getAttribute('data-lang'));
          if (entry === undefined) continue;
          setText(chip, entry.label);
          chip.setAttribute('aria-label', entry.name);
          chip.setAttribute('lang', entry.lang);
          chip.setAttribute('aria-pressed', String(entry.pressed));
        }
        break;
      case 'call':
        btnTalk.hidden = c.talk === 'hidden';
        btnTalk.disabled = c.talk !== 'ready' && c.talk !== 'held';
        btnTalk.setAttribute('aria-pressed', String(c.talk === 'held'));
        btnTalk.classList.toggle('is-held', c.talk === 'held');
        setText(btnTalk, c.talkLabel);
        btnTypeNumber.hidden = !c.typeNumber;
        yesNo.hidden = c.yesNo === 'hidden';
        btnYes.disabled = c.yesNo !== 'enabled';
        btnNo.disabled = c.yesNo !== 'enabled';
        btnHangup.hidden = !c.hangup;
        setText(hint, c.hint ?? '');
        hint.hidden = c.hint === null;
        break;
      case 'keypad':
        btnUse.disabled = !c.submitEnabled;
        btnNoNumber.disabled = !c.noNumberEnabled;
        break;
      case 'end':
        btnCallAgain.hidden = !c.callAgain;
        btnCallEnd.hidden = !c.call;
        break;
    }
  }

  function applyChrome(vm: ViewModel): void {
    doc.documentElement.setAttribute('lang', vm.lang);
    if (doc.title !== vm.pageLabel) doc.title = vm.pageLabel;
    setText(tape, vm.pageLabel);
    phone.setAttribute('data-reels', vm.reels);
    phone.setAttribute('data-led', vm.led);
    phone.setAttribute('data-phase', vm.phase);

    for (const { el, key } of labelled) setText(el, t(vm.lang, key));

    // The talk button is set here too, so its text follows the language even while the call
    // panel is hidden. The call panel writes the same table text again from the view-model.
    setText(btnTalk, t(vm.lang, vm.controls.kind === 'call' && vm.controls.talk === 'held' ? 'btn_release' : 'btn_talk'));
    // No i18n key exists for the Backspace key label. It stays the English text from index.html.

    if (vm.notices === null) {
      notices.hidden = true;
    } else {
      notices.hidden = false;
      setText(noticeMachine, vm.notices.machine);
      setRecordingText(vm.notices.recording, vm.notices.machine);
      setText(noticeNumber, vm.notices.number);
      setText(privacyLink, vm.notices.privacyLink);
    }

    tajikNote.hidden = vm.tajikNote === null;
    setLang(tajikNote, 'tg');
    setText(tajikNote, vm.tajikNote ?? '');
    // Large on the intro screen, small during a call (US-03.5).
    tajikNote.classList.toggle('is-small', vm.phase !== 'intro' && vm.phase !== 'connecting');
  }

  function apply(vm: ViewModel): void {
    applyChrome(vm);
    applyScreen(vm);
    applyControls(vm);
    announcer.update(vm);

    // Focus moves to #screen when the stage changes, so keyboard and screen-reader focus is not
    // lost when the button that had it disappears.
    const stageChanged = lastControlsKind !== null && lastControlsKind !== vm.controls.kind;
    const newFocus = vm.focus === 'screen' && lastFocus !== 'screen';
    if (stageChanged || newFocus) screen.focus({ preventScroll: true });
    lastFocus = vm.focus;
    lastControlsKind = vm.controls.kind;
    last = vm;
  }

  function setNoVoice(lang: Lang | null): void {
    if (lang === null) {
      noVoice.hidden = true;
      setText(noVoice, '');
      return;
    }
    setLang(noVoice, lang);
    setText(noVoice, t(lang, 'no_voice'));
    noVoice.hidden = false;
  }

  function isFull(): boolean {
    return last !== null && last.screen.kind === 'line' && last.screen.typed === 'full';
  }

  return { apply, setNoVoice, lineElement: line, isFull };
}
