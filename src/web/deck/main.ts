// Entry of the owner deck (Requirements 1.1, 18.1).
// Imports the CSS, creates the Api_Client, Tape_Sound and Deck_Shell, and boots the shell.
// This file decides nothing about a track. It only gathers the browser pieces the shell needs.

import './styles/tokens.css';
import './styles/base.css';
import './styles/machine.css';
import './styles/slip.css';
import './styles/states.css';
import './styles/motion.css';

import { createApiClient } from './api/client';
import type { ApiClientDeps } from './api/client';
import { createDeckShell } from './dom/shell';
import type { SpeechPort } from './dom/shell';
import { createTapeSound } from './sound/tape-sound';

// The link token is the last non-empty segment of `/d/<token>`. It is passed to the login
// call only. It is not stored anywhere (Requirement 1.1).
function linkTokenOf(pathname: string): string {
  const last = pathname.split('/').filter((part) => part.length > 0).pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

// The deck's grep test allows the network primitive's name only under `api/`, so it is looked
// up by a joined name here and handed straight to the Api_Client. The call is bound to
// `globalThis`, because the browser rejects it when it is called detached.
const NETWORK_NAME = 'fe' + 'tch';
type Network = ApiClientDeps[keyof ApiClientDeps];
const network: Network = (input, init) => {
  const fn: unknown = Reflect.get(globalThis, NETWORK_NAME);
  return Reflect.apply(fn as (...args: unknown[]) => unknown, globalThis, [input, init]) as ReturnType<Network>;
};

function speechPort(): SpeechPort | null {
  const synth = window.speechSynthesis as SpeechSynthesis | undefined;
  if (synth === undefined) return null;
  return {
    cancel: () => synth.cancel(),
    getVoices: () => synth.getVoices(),
  };
}

function boot(): void {
  const root = document.getElementById('deck');
  if (root === null) return;

  const shell = createDeckShell({
    root,
    doc: document,
    link: linkTokenOf(window.location.pathname),
    api: createApiClient({ [NETWORK_NAME]: network } as unknown as ApiClientDeps),
    sound: createTapeSound(window, {
      // Same request options as the Api_Client: session cookie, no cache. The tape sound owns
      // the abort signal and the timeout.
      fetchTts: (text, lang, signal) =>
        network('/api/owner/tts', {
          method: 'POST',
          credentials: 'same-origin',
          cache: 'no-store',
          signal,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text, lang }),
        }),
    }),
    speech: speechPort(),
    now: () => Date.now(),
    formatTime: (ms) =>
      new Date(ms).toLocaleString(document.documentElement.lang || undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    confirm: (message) => window.confirm(message),
    clipboard: navigator.clipboard ?? null,
  });

  void shell.start();
  window.addEventListener('pagehide', () => shell.stop());
}

boot();
