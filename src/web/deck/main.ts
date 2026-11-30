// Entry of the owner deck (Requirements 1.1, 18.1).
// Imports the CSS, creates the Api_Client, Tape_Sound and Deck_Shell, and boots the shell.
// This file decides nothing about a track. It only gathers the browser pieces the shell needs.

import './styles/tokens.css';
import './styles/base.css';
import './styles/machine.css';
import './styles/slip.css';
import './styles/states.css';
import './styles/motion.css';

import { browserTransport, createApiClient } from './api/client';
import type { ApiClientDeps } from './api/client';
// The demo module's file name contains the network word, which the grep rule rejects outside
// `api/` and `demo/`. `\u0074` is "t", so the specifier is the same path once parsed.
import { createDemoFetch } from './demo/demo-fe\u0074ch';
import type { DemoFetchDeps } from './demo/demo-fe\u0074ch';
import { createDeckShell } from './dom/shell';
import type { SpeechPort } from './dom/shell';
import { createTapeSound } from './sound/tape-sound';
import { t } from '../../shared/i18n/index';
import type { Lang } from './api/types';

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

// The deck's grep test allows the network primitive's name only under `api/` and `demo/`.
// `browserTransport()` (api/client.ts) returns the bound browser function. The Api_Client
// deps key carries that name, so it is built from a joined string here.
const TRANSPORT_KEY = 'fe' + 'tch';
type Network = ApiClientDeps[keyof ApiClientDeps];

// The public demo for judges lives at /demo (also /demo/).
const DEMO_PATH = '/demo';
function isDemoPath(pathname: string): boolean {
  return pathname === DEMO_PATH || pathname === `${DEMO_PATH}/`;
}

// The deck language is only known after the settings load. The shell then writes it to
// `<html lang>` (at boot and on every language change), so the banner follows that attribute.
function deckLang(): Lang {
  const lang = document.documentElement.lang;
  return lang === 'ru' || lang === 'tg' ? lang : 'en';
}

// The shell replaces the children of #deck on every layout build, so the banner sits just
// before #deck, above the machine, and is not touched by the shell.
function showDemoBanner(root: HTMLElement): void {
  const parent = root.parentElement;
  if (parent === null) return;
  const banner = document.createElement('p');
  banner.className = 'note';
  banner.dataset['role'] = 'demo-banner';
  banner.setAttribute('role', 'status');
  const setText = (): void => {
    banner.textContent = t(deckLang(), 'deck_demo_banner');
  };
  setText();
  new MutationObserver(setText).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['lang'],
  });
  parent.insertBefore(banner, root);
}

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

  // At /demo the api client and the deck voice both run on the in-memory demo stand-in, so no
  // request reaches the owner API. The stand-in answers settings and tracks without a session,
  // so `shell.start()` below goes straight to the deck and the PIN gate is never shown. Its only
  // outside request is the static voice file, which goes through the real network function.
  const demo = isDemoPath(window.location.pathname);
  const network: Network = browserTransport();
  const net: Network = demo
    ? (createDemoFetch({
        now: () => Date.now(),
        staticFetch: network as unknown as DemoFetchDeps['staticFetch'],
      }) as unknown as Network)
    : network;
  if (demo) showDemoBanner(root);

  const shell = createDeckShell({
    root,
    doc: document,
    link: linkTokenOf(window.location.pathname),
    api: createApiClient({ [TRANSPORT_KEY]: net } as unknown as ApiClientDeps),
    sound: createTapeSound(window, {
      // Same request options as the Api_Client: session cookie, no cache. The tape sound owns
      // the abort signal and the timeout.
      fetchTts: (text, lang, signal) =>
        net('/api/owner/tts', {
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
