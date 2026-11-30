// DOM glue (design 9, 11.2). Maps browser events to model inputs and holds no rule.
//
// The talk-button gesture logic is `stepHold` (input/hold.ts) and the keypad value logic is
// `pressKey` (input/keypad.ts, run by the reducer). This file only translates events into
// `HoldEvent` or `Input` values and dispatches the result. It is covered by the manual device
// checklist, by `tsc` and by the grep tests, not by a unit test (open point C-5).
//
// Element ids this module expects (P110 must provide them, with the ones listed in dom.ts):
//   #btn-call, #btn-call-end, #btn-call-again, #btn-talk, #btn-type-number, #btn-yes, #btn-no,
//   #btn-hangup, #btn-use-number, #btn-no-number, #btn-back
//   #chips holding <button data-lang="en|ru|tg">
//   #keypad holding <button data-key="0".."9" | "+" | "back">

import type { Lang } from '../../core';
import { stepHold } from '../input/hold';
import type { HoldEvent, HoldIntent, HoldState } from '../input/hold';
import { keyFromKeyboard } from '../input/keypad';
import type { PadKey } from '../input/keypad';
import type { Input, Model } from '../model/types';

export interface EventsEnv {
  readonly doc: Document;
  readonly win: Window;
  readonly dispatch: (input: Input) => void;
  readonly model: () => Model;
  /** Monotonic clock in ms (performance.now), for hold durations. */
  readonly now: () => number;
  /** Resumes the audio context after the page was hidden. Idempotent. */
  readonly unlockSound: () => void;
  /** Reloads the page. Used when it is restored from the back-forward cache. */
  readonly reload: () => void;
}

const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];
const PAD_KEYS: readonly string[] = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '+', 'back'];

function isLang(v: string | null): v is Lang {
  return v !== null && (LANGS as readonly string[]).includes(v);
}

function isPadKey(v: string | null): v is PadKey {
  return v !== null && PAD_KEYS.includes(v);
}

function isHoldKey(key: string): boolean {
  return key === ' ' || key === 'Enter';
}

/**
 * Attaches every listener of the call page. Returns a function that removes them all.
 * Nothing here activates the microphone, sound or speech: those run only from commands the
 * reducer emits after a tap.
 */
export function attachEvents(env: EventsEnv): () => void {
  const { doc, win, dispatch } = env;
  const detach: (() => void)[] = [];

  function on<K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    handler: (e: HTMLElementEventMap[K]) => void,
  ): void {
    target.addEventListener(type, handler);
    detach.push(() => target.removeEventListener(type, handler));
  }

  function onDoc<K extends keyof DocumentEventMap>(
    type: K,
    handler: (e: DocumentEventMap[K]) => void,
    options?: AddEventListenerOptions,
  ): void {
    doc.addEventListener(type, handler, options);
    detach.push(() => doc.removeEventListener(type, handler, options));
  }

  function onWin<K extends keyof WindowEventMap>(type: K, handler: (e: WindowEventMap[K]) => void): void {
    win.addEventListener(type, handler);
    detach.push(() => win.removeEventListener(type, handler));
  }

  // A missing element is a programmer error (index.html and this list disagree), so it throws.
  function byId(id: string): HTMLElement {
    const el = doc.getElementById(id);
    if (el === null) throw new Error(`missing element #${id}`);
    return el;
  }

  function liveStage(): Extract<Model['stage'], { tag: 'live' }> | null {
    const stage = env.model().stage;
    return stage.tag === 'live' ? stage : null;
  }

  const isHeld = (): boolean => liveStage()?.live.talk === 'held';
  const isRecording = (): boolean => {
    const talk = liveStage()?.live.talk;
    return talk === 'held' || talk === 'stopping';
  };
  const keypadOpen = (): boolean => liveStage()?.live.keypad.open === true;

  // ---- talk button: pointer, key and click into the hold reducer -----------------------------

  let hold: HoldState = { tag: 'idle', lastSequenceEndMs: null };

  function applyIntent(intent: HoldIntent): void {
    switch (intent.tag) {
      case 'press':
        dispatch({ tag: 'press' });
        // A toggle the model refused (not the caller's turn) must not leave the next click out of
        // phase, where it would be read as the release of a press that never happened.
        if (hold.tag === 'toggled' && !isHeld()) hold = { tag: 'idle', lastSequenceEndMs: null };
        return;
      case 'release':
        dispatch({ tag: 'release', heldMs: intent.heldMs });
        return;
      case 'cancel':
        dispatch({ tag: 'recording_cancelled' });
        return;
    }
  }

  function feed(e: HoldEvent): void {
    const out = stepHold(hold, e);
    hold = out.state;
    for (const intent of out.intents) applyIntent(intent);
  }

  const talk = byId('btn-talk');

  on(talk, 'pointerdown', (e) => {
    if (!e.isPrimary || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    // Capture keeps the sequence on this button when a thumb drifts off it (US-12.6).
    try {
      talk.setPointerCapture(e.pointerId);
    } catch {
      // A pointer that is already gone has nothing to capture. The sequence still works.
    }
    feed({ tag: 'pointerdown', id: e.pointerId, nowMs: env.now() });
  });
  on(talk, 'pointerup', (e) => {
    feed({ tag: 'pointerup', id: e.pointerId, nowMs: env.now() });
  });
  on(talk, 'pointercancel', (e) => {
    feed({ tag: 'pointercancel', id: e.pointerId });
  });
  on(talk, 'keydown', (e) => {
    if (!isHoldKey(e.key)) return;
    // Stops the browser firing its own click, and stops Space scrolling the page.
    e.preventDefault();
    feed({ tag: 'keydown', key: e.key, repeat: e.repeat, nowMs: env.now() });
  });
  on(talk, 'keyup', (e) => {
    if (!isHoldKey(e.key)) return;
    e.preventDefault();
    feed({ tag: 'keyup', key: e.key, nowMs: env.now() });
  });
  on(talk, 'click', (e) => {
    e.preventDefault();
    feed({ tag: 'click', nowMs: env.now() });
  });
  // The long-press menu would end the pointer sequence on iOS and Android (US-12.9).
  on(talk, 'contextmenu', (e) => {
    e.preventDefault();
  });

  // ---- plain buttons --------------------------------------------------------------------------

  // Call must dispatch inside the tap handler, with nothing awaited before it, so the sound,
  // speech and microphone unlocks keep the user gesture (US-05.3). `dispatch` is synchronous.
  for (const id of ['btn-call', 'btn-call-end', 'btn-call-again']) {
    on(byId(id), 'click', () => dispatch({ tag: 'call_tapped' }));
  }
  on(byId('btn-type-number'), 'click', () => dispatch({ tag: 'keypad_open' }));
  on(byId('btn-yes'), 'click', () => dispatch({ tag: 'confirm', answer: 'yes' }));
  on(byId('btn-no'), 'click', () => dispatch({ tag: 'confirm', answer: 'no' }));
  on(byId('btn-hangup'), 'click', () => dispatch({ tag: 'hangup_tapped' }));
  on(byId('btn-use-number'), 'click', () => dispatch({ tag: 'keypad_submit' }));
  on(byId('btn-no-number'), 'click', () => dispatch({ tag: 'no_number' }));
  on(byId('btn-back'), 'click', () => dispatch({ tag: 'keypad_back' }));

  // Language chips and keypad keys use one delegated listener each, so no element is created or
  // wired from a string.
  on(byId('chips'), 'click', (e) => {
    const chip = e.target instanceof Element ? e.target.closest('[data-lang]') : null;
    const lang = chip === null ? null : chip.getAttribute('data-lang');
    if (isLang(lang)) dispatch({ tag: 'lang_picked', lang });
  });
  on(byId('keypad'), 'click', (e) => {
    const key = e.target instanceof Element ? e.target.closest('[data-key]') : null;
    const value = key === null ? null : key.getAttribute('data-key');
    if (isPadKey(value)) dispatch({ tag: 'keypad_key', key: value });
  });

  // ---- document: interaction, physical keypad, visibility -------------------------------------

  // These only re-arm the idle timer (US-16.8). They are passive and never block scrolling.
  onDoc('pointerdown', () => dispatch({ tag: 'interaction' }), { passive: true });
  onDoc('touchstart', () => dispatch({ tag: 'interaction' }), { passive: true });

  onDoc('keydown', (e) => {
    dispatch({ tag: 'interaction' });
    if (!keypadOpen()) return;
    const key = keyFromKeyboard(e);
    if (key === null) return;
    e.preventDefault();
    dispatch({ tag: 'keypad_key', key });
  });

  onDoc('visibilitychange', () => {
    if (doc.visibilityState === 'hidden') {
      // A permission prompt or an app switch hides the page. A recording must not carry on
      // unseen (US-12.12). The call itself is not hung up here (US-16.7).
      if (isRecording()) {
        feed({ tag: 'abort' });
        dispatch({ tag: 'recording_cancelled' });
      }
    } else {
      // iOS can suspend the audio context while the page is hidden.
      env.unlockSound();
    }
  });

  // A lost focus ends a hold the same way, so a pointerup that never arrives cannot leave the
  // microphone hot.
  onWin('blur', () => {
    if (hold.tag !== 'idle') feed({ tag: 'abort' });
  });

  onWin('pagehide', () => dispatch({ tag: 'pagehide' }));

  // A page restored from the back-forward cache has a dead call and stale state.
  onWin('pageshow', (e) => {
    if (e.persisted) env.reload();
  });

  // ---- reduced motion -------------------------------------------------------------------------

  const motion = win.matchMedia('(prefers-reduced-motion: reduce)');
  const onMotion = (e: MediaQueryListEvent): void => dispatch({ tag: 'reduced_motion', value: e.matches });
  motion.addEventListener('change', onMotion);
  detach.push(() => motion.removeEventListener('change', onMotion));

  return () => {
    for (const fn of detach.splice(0)) fn();
  };
}
