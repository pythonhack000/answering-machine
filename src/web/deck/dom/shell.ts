// The Deck_Shell (Requirements 1.1, 1.8, 3.2, 3.3, 3.5 to 3.7, 6.1, 9.5, 9.14, 12.1 to 12.6,
// 12.8, 12.9, 13.3, 13.4, 13.6, 14.1, 17.6, 17.7).
//
// The composition root. It holds one `AppState`, passes every API reply through one wrapper
// (`request`) that handles a 401 once and a 429 without a retry, and calls the view functions
// on every render. It decides nothing about a Track: kinds, actions and danger state all come
// from `view/`. Caller-derived text only ever goes through the view modules and `setText`.

import type { Result } from '../../../core';
import type { PutCallerRequest } from '../../../shared/api';
import { renderSay, t } from '../../../shared/i18n/index';
import type { I18nKey } from '../../../shared/i18n/index';
import { PAGES } from '../../../shared/pages';
import { ghostStack } from '../view/ghosts';
import type { ApiClient, ApiError } from '../api/client';
import type { CallerRecord, Lang, Settings, TrackDetail, TrackSummary } from '../api/types';
import type { TapeSound } from '../sound/tape-sound';
import { pickCallerName } from '../view/caller-name';
import { dangerStateOf } from '../view/danger-state';
import { errorKeyFor } from '../view/error-map';
import { displayedHauntMs, formatHauntText } from '../view/haunt';
import type { CallerRequestBody, RuleFormValues } from '../view/rule-form';
import { buildSlipView } from '../view/slip';
import type { SlipView } from '../view/slip';
import { buildTracksQuery } from '../view/track-filter';
import type { FilterKey } from '../view/track-filter';
import { formatCounterDigits, unreadCount } from '../view/unread-count';
import { createCheckPanel } from './check-message-dom';
import { createLivePoller } from './live-poller';
import type { LivePoller } from './live-poller';
import { createPinGate } from './pin-gate';
import type { PinGate } from './pin-gate';
import { setText } from './render-text';
import { createCallersPanel, createRuleForm } from './rule-form-dom';
import type { CallersPanel, RuleForm } from './rule-form-dom';
import { createSettingsPanel } from './settings-dom';
import type { SettingsPanel } from './settings-dom';
import { createSlipView } from './slip-view';
import type { SlipClipboard, SlipViewDom } from './slip-view';
import { createTapeIndex } from './tape-index';
import type { TapeIndex } from './tape-index';

export interface SpeechPort {
  cancel(): void;
  getVoices(): readonly { readonly lang: string }[];
}

export interface DeckShellDeps {
  readonly root: HTMLElement;
  readonly doc: Document;
  readonly link: string;
  readonly api: ApiClient;
  readonly sound: TapeSound;
  readonly speech: SpeechPort | null;
  readonly now: () => number;
  readonly formatTime: (ms: number) => string;
  readonly confirm: (message: string) => boolean;
  readonly clipboard: SlipClipboard | null;
}

export interface DeckShell {
  start(): Promise<void>;
  stop(): void;
}

type Reply<T> = Result<T, ApiError>;
type Vars = Readonly<Record<string, string | number>>;
type RuleTarget = { readonly kind: 'track' } | { readonly kind: 'record'; readonly record: CallerRecord };

interface AppState {
  session: 'gate' | 'ready';
  lang: Lang;
  settings: Settings | null;
  tracks: readonly TrackSummary[];
  nextCursor: string | null;
  filter: FilterKey;
  selectedId: string | null;
  detail: TrackDetail | null;
  callers: readonly CallerRecord[];
  loading: boolean;
  soundOn: boolean;
  playing: boolean;
  playLines: readonly string[] | null;
  voiceNote: string;
  error: string;
  source: 'owner' | 'automatic';
  liveAt: number;
  // Bumped on every return to the gate and on stop, so a reply for an older session is dropped.
  epoch: number;
  selectSeq: number;
}

const DEFAULT_WAIT_SEC = 60;
const HISS_SCAM_MS = 4_000;
const HISS_MS = 1_800;
const TICK_MS = 1_000;
const GONE: Reply<never> = { ok: false, error: { code: 'network', retryAfterSec: null } };

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  role?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (role !== undefined) node.dataset['role'] = role;
  if (text !== undefined) setText(node, text);
  return node;
}

// A styled element: class names from the stylesheets (docs/design/deck.html), plus the
// `data-role` hook the tests and view modules use. Text only ever goes through `setText`.
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  role?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = h(tag, role, text);
  if (className !== '') node.className = className;
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

// The chewed tape from the design file. Hidden by CSS until a SCAM track is selected.
function chewedTape(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'chew');
  svg.setAttribute('viewBox', '0 0 330 80');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M0 10 C 40 60, 80 -10, 120 40 S 200 80, 240 20 S 300 70, 330 30');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', '#3a2a1a');
  path.setAttribute('stroke-width', '5');
  path.setAttribute('stroke-linecap', 'round');
  svg.append(path);
  return svg;
}

const childElements = (parent: Element): HTMLElement[] =>
  Array.from(parent.children).filter((c): c is HTMLElement => c instanceof HTMLElement);

const DYMO_MODIFIER = {
  REAL: 'dymo--real',
  SALES: 'dymo--sales',
  SCAM: 'dymo--scam',
  UNCLASSIFIED: 'dymo--unsorted',
} as const;

// The voice for Tajik is a Russian one (12.6).
const voiceLang = (lang: Lang): string => (lang === 'tg' ? 'ru' : lang);

export function createDeckShell(deps: DeckShellDeps): DeckShell {
  const { root, doc, link, api, sound, speech, now, formatTime, confirm, clipboard } = deps;
  const s: AppState = {
    session: 'gate', lang: 'en', settings: null, tracks: [], nextCursor: null, filter: 'all',
    selectedId: null, detail: null, callers: [], loading: false, soundOn: true, playing: false,
    playLines: null, voiceNote: '', error: '', source: 'automatic', liveAt: 0, epoch: 0, selectSeq: 0,
  };
  const blockedUntil = new Map<string, number>();
  let target: RuleTarget = { kind: 'track' };
  let gate: PinGate | null = null;
  let poller: LivePoller | null = null;
  let ticker: ReturnType<typeof setInterval> | null = null;
  let hissTimer: ReturnType<typeof setTimeout> | null = null;

  // Parts of the layout, created by `buildLayout`.
  let tape: TapeIndex | null = null;
  let slip: SlipViewDom | null = null;
  let ruleForm: RuleForm | null = null;
  let callersPanel: CallersPanel | null = null;
  let settingsPanel: SettingsPanel | null = null;
  let checkPanel: { render(): void } | null = null;
  const parts: Record<string, HTMLElement> = {};

  const look = (key: I18nKey, vars?: Vars): string => {
    let out = t(s.lang, key);
    for (const [name, value] of Object.entries(vars ?? {})) out = out.replace(`{${name}}`, String(value));
    return out;
  };
  const clunk = (): void => {
    if (s.soundOn) sound.clunk();
  };

  // ---- errors, the 401 wrapper and the 429 guard ----------------------------------------

  function fail(error: ApiError): void {
    s.error = look(errorKeyFor(error.code), { seconds: error.retryAfterSec ?? DEFAULT_WAIT_SEC });
  }

  // Returns null when the reply belongs to an older session or was a 401 (the gate is shown).
  async function request<T>(key: string, send: () => Promise<Reply<T>>): Promise<Reply<T> | null> {
    const until = blockedUntil.get(key);
    if (until !== undefined && now() < until) {
      return { ok: false, error: { code: 'rate_limited', retryAfterSec: Math.ceil((until - now()) / 1000) } };
    }
    const epoch = s.epoch;
    const result = await send();
    if (epoch !== s.epoch) return null;
    if (!result.ok) {
      if (result.error.code === 'unauthorized') {
        toGate();
        return null;
      }
      if (result.error.code === 'rate_limited') {
        blockedUntil.set(key, now() + (result.error.retryAfterSec ?? DEFAULT_WAIT_SEC) * 1000);
      }
    }
    return result;
  }

  const viaPanel = async <T>(key: string, send: () => Promise<Reply<T>>): Promise<Reply<T>> =>
    (await request(key, send)) ?? GONE;

  function stopTimers(): void {
    poller?.stop();
    poller = null;
    if (ticker !== null) clearInterval(ticker);
    ticker = null;
  }

  function toGate(): void {
    s.epoch += 1;
    s.session = 'gate';
    s.tracks = [];
    s.nextCursor = null;
    s.selectedId = null;
    s.detail = null;
    s.callers = [];
    s.error = '';
    stopPlayback();
    stopTimers();
    doc.body.dataset['state'] = 'real';
    root.classList.remove('desk');
    gate?.hide();
    gate = createPinGate({
      root,
      lang: s.lang,
      link,
      login: (l, pin) => api.login(l, pin),
      onSuccess: () => {
        void boot();
      },
    });
    gate.show();
  }

  // ---- playback and sound -----------------------------------------------------------------

  function stopPlayback(): void {
    if (hissTimer !== null) clearTimeout(hissTimer);
    hissTimer = null;
    // Skip, Close, Sound off, erase and logout all end up here, so one call stops the script.
    sound.stopScript();
    speech?.cancel();
    sound.stopHiss();
    s.playing = false;
    s.playLines = null;
    s.voiceNote = '';
  }

  function hissFor(ms: number, possessed: boolean, done: () => void): void {
    if (s.soundOn) sound.startHiss(possessed);
    hissTimer = setTimeout(() => {
      hissTimer = null;
      sound.stopHiss();
      done();
    }, ms);
  }

  function play(): void {
    const d = s.detail;
    if (d === null) return;
    stopPlayback();
    const scam = d.brief?.kind === 'SCAM';
    // Caller lines carry no language of their own, so they take the language of the machine line
    // before them (the call language), or of the first machine line when the caller spoke first.
    const sorted = [...d.lines].sort((a, b) => a.atMs - b.atMs);
    let callLang: Lang =
      sorted.flatMap((l) => (l.role === 'machine' ? [l.say.lang] : []))[0] ?? s.lang;
    const lines: { text: string; lang: Lang; role: 'machine' | 'caller' }[] = [];
    for (const l of sorted) {
      if (l.role === 'machine') {
        callLang = l.say.lang;
        const text = renderSay(l.say, s.lang, d.page);
        if (text !== '') lines.push({ text, lang: l.say.lang, role: 'machine' });
      } else {
        const text = l.text.trim();
        if (text !== '') lines.push({ text, lang: callLang, role: 'caller' });
      }
    }
    const labelled = (): string[] =>
      lines.map(
        (l) => `${look(l.role === 'caller' ? 'deck_transcript_caller' : 'deck_transcript_machine')}: ${l.text}`,
      );
    const voices = speech?.getVoices() ?? [];
    const hasVoice = (lang: Lang): boolean =>
      voices.some((v) => v.lang.replace(/_/g, '-').toLowerCase().startsWith(voiceLang(lang)));
    if (speech === null || !lines.every((l) => hasVoice(l.lang))) {
      s.voiceNote = look('deck_no_voice');
      s.playLines = labelled();
    } else if (!s.soundOn) {
      s.playLines = labelled();
    } else {
      s.playing = true;
      // The hiss runs for the whole script and stops when the last line ends.
      sound.startHiss(scam);
      sound.playScript(
        lines.map((l) => ({
          text: l.text,
          lang: voiceLang(l.lang) === 'en' ? 'en-US' : 'ru-RU',
          role: l.role,
        })),
        {
          possessed: scam,
          onDone: () => {
            sound.stopHiss();
            s.playing = false;
            render();
          },
        },
      );
    }
    render();
  }

  // ---- tracks -------------------------------------------------------------------------------

  async function markRead(id: string, read: boolean): Promise<void> {
    const r = await request('patchTrack', () => api.patchTrack(id, { read }));
    if (r === null) return;
    if (r.ok) s.tracks = s.tracks.map((x) => (x.id === id ? { ...x, read: r.value.read } : x));
    else fail(r.error);
    render();
  }

  async function selectTrack(id: string): Promise<void> {
    s.selectSeq += 1;
    const seq = s.selectSeq;
    s.error = '';
    stopPlayback();
    clunk();
    const r = await request('getTrack', () => api.getTrack(id));
    if (r === null || seq !== s.selectSeq) return;
    if (!r.ok) {
      fail(r.error);
      render();
      return;
    }
    s.selectedId = id;
    s.detail = r.value;
    s.source = 'owner';
    s.liveAt = now();
    const scam = r.value.brief?.kind === 'SCAM';
    hissFor(scam ? HISS_SCAM_MS : HISS_MS, scam, () => undefined);
    render();
    if (s.tracks.some((x) => x.id === id && !x.read)) await markRead(id, true);
  }

  // Closes the slip and returns focus to the row that opened it. Bumping `selectSeq` drops a
  // `getTrack` reply that is still in flight, so a late reply cannot reopen the slip.
  function closeSlip(): void {
    const id = s.selectedId;
    if (id === null) return;
    s.selectSeq += 1;
    s.selectedId = null;
    s.detail = null;
    s.error = '';
    stopPlayback();
    render();
    const rows = parts['tape']?.querySelectorAll<HTMLElement>('button[data-track-id]');
    Array.from(rows ?? [])
      .find((b) => b.dataset['trackId'] === id)
      ?.focus();
  }

  function onSelectTrack(id: string): void {
    if (id === s.selectedId) closeSlip();
    else void selectTrack(id);
  }

  async function loadList(filter: FilterKey): Promise<void> {
    s.error = '';
    const r = await request('listTracks', () => api.listTracks(buildTracksQuery(filter, null)));
    if (r === null) return;
    if (r.ok) {
      s.filter = filter;
      s.tracks = r.value.tracks;
      s.nextCursor = r.value.nextCursor;
    } else fail(r.error);
    s.loading = false;
    render();
  }

  async function loadMore(): Promise<void> {
    const cursor = s.nextCursor;
    if (cursor === null) return;
    const r = await request('listTracks', () => api.listTracks(buildTracksQuery(s.filter, cursor)));
    if (r === null) return;
    if (r.ok) {
      const seen = new Set(s.tracks.map((x) => x.id));
      s.tracks = [...s.tracks, ...r.value.tracks.filter((x) => !seen.has(x.id))];
      s.nextCursor = r.value.nextCursor;
    } else fail(r.error);
    render();
  }

  async function loadCallers(): Promise<void> {
    const r = await request('listCallers', () => api.listCallers());
    if (r === null || !r.ok) return;
    s.callers = r.value.callers;
    callersPanel?.render(s.callers);
  }

  function skip(): void {
    if (s.tracks.length === 0) return;
    const at = s.tracks.findIndex((x) => x.id === s.selectedId);
    const next = s.tracks[(at + 1) % s.tracks.length];
    if (next !== undefined) void selectTrack(next.id);
  }

  async function erase(): Promise<void> {
    const id = s.selectedId;
    const track = s.tracks.find((x) => x.id === id);
    if (id === null || track === undefined) return;
    const who = pickCallerName(
      track.caller?.name ?? null,
      track.brief?.callerName ?? null,
      look('deck_unknown_caller'),
    );
    if (!confirm(look('deck_erase_confirm', { caller: who.from, time: formatTime(track.createdAt) }))) return;
    const r = await request('deleteTrack', () => api.deleteTrack(id));
    if (r === null) return;
    if (!r.ok) {
      fail(r.error);
      render();
      return;
    }
    const at = s.tracks.findIndex((x) => x.id === id);
    s.tracks = s.tracks
      .filter((x) => x.id !== id)
      .map((x) => (x.ghostIds.includes(id) ? { ...x, ghostIds: x.ghostIds.filter((g) => g !== id) } : x));
    s.selectedId = null;
    s.detail = null;
    stopPlayback();
    render();
    const next = s.tracks[Math.min(at, s.tracks.length - 1)];
    if (next !== undefined) await selectTrack(next.id);
  }

  // ---- haunt and live -----------------------------------------------------------------------

  const announce = (key: I18nKey): void => {
    const region = parts['live'];
    if (region !== undefined) setText(region, look(key));
  };

  async function refreshTrack(id: string): Promise<void> {
    const r = await request('refresh', () => api.getTrack(id));
    if (r === null || !r.ok) return;
    s.tracks = s.tracks.map((x) => (x.id === id ? r.value : x));
    if (s.selectedId === id) s.detail = r.value;
    render();
  }

  async function haunt(action: 'start' | 'stop'): Promise<void> {
    const id = s.selectedId;
    if (id === null || s.detail?.status !== 'live') return; // 9.17
    const r = await request('haunt', () => api.haunt(id, action));
    if (r === null) return;
    if (!r.ok) {
      fail(r.error);
      if (r.error.code === 'not_live') void refreshTrack(id);
    } else if ('phase' in r.value && s.detail !== null) {
      const live = r.value;
      s.liveAt = now();
      s.detail = { ...s.detail, live };
      s.tracks = s.tracks.map((x) => (x.id === id ? { ...x, live } : x));
    }
    render();
  }

  function onLive(calls: readonly TrackSummary[]): void {
    const before = s.tracks;
    const incoming = new Map(calls.map((c) => [c.id, c]));
    const added = calls.filter((c) => !before.some((x) => x.id === c.id));
    s.tracks = [...added, ...before.map((x) => incoming.get(x.id) ?? x)];
    s.liveAt = now();
    const open = s.detail === null ? undefined : incoming.get(s.detail.id);
    if (s.detail !== null && open !== undefined) {
      s.detail = { ...s.detail, live: open.live, status: open.status };
    }
    // A Track that was live and is no longer returned is refreshed once (9.5).
    const ended = before.filter((x) => x.status === 'live' && !incoming.has(x.id));
    for (const gone of ended) void refreshTrack(gone.id);
    if (added.length > 0) announce('deck_announce_live');
    if (ended.some((x) => x.live?.phase === 'haunt')) announce('deck_announce_haunt_done');
    render();
  }

  // ---- rules, settings, check ---------------------------------------------------------------

  function openRule(initial: Partial<RuleFormValues>): void {
    const caller = s.tracks.find((x) => x.id === s.selectedId)?.caller ?? null;
    target = { kind: 'track' };
    ruleForm?.open({ name: caller?.name ?? '', ...initial });
  }

  async function saveRule(body: CallerRequestBody): Promise<Reply<unknown>> {
    if (target.kind === 'record') {
      const rec = target.record;
      // Only the changed fields go out (8.11).
      const diff: PutCallerRequest = {
        ...(body.name !== rec.name ? { name: body.name } : {}),
        ...(body.rule !== rec.rule ? { rule: body.rule } : {}),
        ...(body.snoozeFor !== undefined ? { snoozeFor: body.snoozeFor } : {}),
        ...(body.personalGreeting !== undefined && body.personalGreeting !== rec.personalGreeting
          ? { personalGreeting: body.personalGreeting }
          : {}),
        ...(body.hauntEnabled !== rec.hauntEnabled ? { hauntEnabled: body.hauntEnabled } : {}),
      };
      const r = await viaPanel('putCallerRecord', () => api.putCallerRecord(rec.id, diff));
      if (r.ok) void loadCallers();
      return r;
    }
    const id = s.selectedId;
    if (id === null) return GONE;
    const r = await viaPanel('putCaller', () => api.putCaller(id, body));
    if (r.ok) {
      const caller = { id: r.value.id, name: r.value.name };
      s.tracks = s.tracks.map((x) => (x.id === id ? { ...x, caller } : x));
      if (s.detail !== null) s.detail = { ...s.detail, caller };
      render();
      void loadCallers();
    }
    return r;
  }

  async function saveSettings(body: Parameters<ApiClient['putSettings']>[0]): Promise<Reply<Settings>> {
    const r = await viaPanel('putSettings', () => api.putSettings(body));
    if (r.ok) {
      s.settings = r.value;
      if (r.value.ownerLang !== s.lang) {
        // A new language redraws every string, so the layout is rebuilt after this reply.
        const next = r.value.ownerLang;
        queueMicrotask(() => {
          if (s.session !== 'ready') return;
          s.lang = next;
          doc.documentElement.lang = next;
          buildLayout();
          render();
        });
      }
    }
    return r;
  }

  async function eraseAll(): Promise<Reply<unknown>> {
    const r = await viaPanel('deleteAll', () => api.deleteAllTracks());
    if (r.ok) {
      stopPlayback();
      s.tracks = [];
      s.nextCursor = null;
      s.selectedId = null;
      s.detail = null;
      s.callers = [];
      callersPanel?.render([]);
      render();
    }
    return r;
  }

  async function checkText(text: string): Promise<Reply<unknown>> {
    const r = await viaPanel('check', () => api.checkMessage(text));
    if (r.ok) {
      s.tracks = [r.value, ...s.tracks.filter((x) => x.id !== r.value.id)];
      s.selectedId = r.value.id;
      s.detail = r.value;
      s.source = 'owner';
      clunk();
      render();
    }
    return r;
  }

  // ---- layout and render --------------------------------------------------------------------

  function key(action: string, label: I18nKey, onTap: () => void, toggle = false): HTMLButtonElement {
    const k = el('button', 'key', undefined, look(label));
    k.type = 'button';
    k.dataset['action'] = action;
    if (toggle) k.setAttribute('aria-pressed', 'false');
    k.addEventListener('click', () => {
      clunk();
      onTap();
    });
    return k;
  }

  // ---- styling hooks for the view modules -----------------------------------------------
  // The Tape_Index and the Slip write data-role hooks only. These two functions add the class
  // names and the few wrapper elements the stylesheets expect, after every render. They move
  // existing nodes (listeners and text stay) and write text only through `setText`.

  function dymoClass(track: TrackSummary | undefined): string {
    if (track === undefined || track.brief === null) return 'dymo--sorting';
    if (track.status === 'live') return 'dymo--live';
    return DYMO_MODIFIER[track.brief.kind];
  }

  function styleTape(region: HTMLElement): void {
    const group = region.querySelector<HTMLElement>('[role="group"]');
    group?.classList.add('filters');
    group?.querySelectorAll('button').forEach((b) => b.classList.add('key'));
    const list = region.querySelector<HTMLElement>('[data-role="list"]');
    if (list === null) return;
    list.classList.add('tracks');
    const byId = new Map(s.tracks.map((x) => [x.id, x]));

    for (const row of childElements(list)) {
      const button = row.querySelector<HTMLElement>('button[data-track-id]');
      if (button === null) continue;
      const track = byId.get(button.dataset['trackId'] ?? '');
      const kids = childElements(button);
      const label = kids.find((p) => p.dataset['role'] === 'label');
      const time = kids.find((p) => p.dataset['role'] === 'time');
      const who = el('span', 'track__who');
      for (const part of kids) {
        if (part === label || part === time) continue;
        const role = part.dataset['role'];
        if (role === 'summary' || role === 'call-count' || role === 'repeat') part.classList.add('track__line');
        if (role === 'caller' && track !== undefined) {
          const named = pickCallerName(
            track.caller?.name ?? null,
            track.brief?.callerName ?? null,
            look('deck_unknown_caller'),
          );
          if (named.heard) part.classList.add('track__heard');
        }
        if (part.dataset['marker'] === 'unread') {
          // A filled diamond for the eye; the word stays for assistive technology.
          const diamond = el('span', 'track__unread');
          diamond.setAttribute('aria-hidden', 'true');
          part.classList.add('sr-only');
          who.append(diamond);
        }
        who.append(part);
      }
      label?.classList.add('dymo', dymoClass(track));
      time?.classList.add('track__time');
      button.classList.add('track');
      button.dataset['read'] = button.querySelector('[data-marker="unread"]') === null ? 'true' : 'false';
      button.replaceChildren(...[label, who, time].filter((n): n is HTMLElement => n !== undefined));

      const ghosts = Array.from(row.querySelectorAll<HTMLElement>('button[data-ghost-id]'));
      if (ghosts.length > 0) row.classList.add('ghost-stack');
      ghosts.forEach((ghost, i) => {
        ghost.classList.add('ghost');
        ghost.dataset['depth'] = String(Math.min(i + 1, 5));
        const words = el('span', 'sr-only', undefined, ghost.textContent ?? '');
        ghost.replaceChildren(words);
      });
    }

    // Everything after the list (loading line, empty line, More tape) joins the list as items.
    for (const extra of childElements(region)) {
      if (extra === group || extra === list) continue;
      const item = document.createElement('li');
      if (extra.dataset['action'] === 'more') extra.classList.add('key', 'tracks__more');
      else extra.classList.add('tracks__empty');
      list.append(item);
      item.append(extra);
    }
  }

  function ghostLayer(count: number): HTMLElement {
    const layer = el('div', 'ghosts');
    layer.setAttribute('aria-hidden', 'true');
    layer.dataset['count'] = String(count);
    return layer;
  }

  function styleSlip(region: HTMLElement, ghostCount: number, fromHeard: boolean): void {
    const layer = ghostLayer(ghostCount);

    // The visible stamp sits in the ghost layer: slip.css makes every direct child of the slip
    // `position: relative`, which would pull a direct-child stamp out of its corner. The
    // original line stays as screen-reader text (17.3).
    const stamp = region.querySelector<HTMLElement>('[data-role="stamp"]');
    if (stamp !== null) {
      layer.append(el('div', 'stamp', undefined, stamp.textContent ?? ''));
      stamp.className = 'sr-only';
    }

    // From, Phone and Language become one definition list.
    const rows = ['from', 'phone', 'language']
      .map((r) => region.querySelector<HTMLElement>(`[data-role="${r}"]`))
      .filter((v): v is HTMLElement => v !== null);
    const first = rows[0]?.parentElement ?? null;
    // slip-view.ts already draws these rows as one dl. Rebuilding would read the first dt
    // as the label of every row, so only the heard class is applied.
    if (first !== null && first.tagName === 'DL') {
      const from = first.querySelector<HTMLElement>('[data-role="from"]');
      if (from !== null && fromHeard) from.classList.add('slip__heard');
    } else if (first !== null) {
      const dl = document.createElement('dl');
      for (const value of rows) {
        const row = value.parentElement;
        const dt = document.createElement('dt');
        setText(dt, row?.firstElementChild?.textContent ?? '');
        const dd = document.createElement('dd');
        if (value.dataset['role'] === 'from' && fromHeard) value.classList.add('slip__heard');
        dd.append(value);
        dl.append(dt, dd);
        if (row !== first) row?.remove();
      }
      first.replaceWith(dl);
    }

    region.querySelector('[data-role="reason"]')?.parentElement?.classList.add('reason');
    region.querySelector('[data-role="message"]')?.classList.add('slip__message');
    region.querySelector('[data-role="transcript-note"]')?.classList.add('slip__note');
    region.querySelector('[data-role="transcript"]')?.classList.add('transcript');
    region.querySelectorAll<HTMLElement>('[data-role="line"]').forEach((line) => {
      line.classList.add('transcript__line');
      line.dataset['side'] = line.dataset['speaker'] ?? 'caller';
    });
    region.querySelector('[data-action="transcript"]')?.classList.add('btn', 'btn--ghost');

    // Ticks become spans (the stylesheet's `.ticks > span`); the on/off word stays for readers.
    const tick = region.querySelector<HTMLElement>('[data-role="tick"]');
    const list = tick?.parentElement ?? null;
    if (list !== null) {
      const box = el('div', 'ticks');
      for (const item of childElements(list)) {
        const span = document.createElement('span');
        span.dataset['role'] = 'tick';
        const on = item.dataset['on'] === 'true';
        span.dataset['on'] = String(on);
        if (on) span.className = 'on';
        item.querySelector('[data-role="tick-state"]')?.classList.add('sr-only');
        span.append(...Array.from(item.childNodes));
        box.append(span);
      }
      list.replaceWith(box);
    }

    const actions = region.querySelector<HTMLElement>('[data-role="actions"]');
    actions?.classList.add('slip__actions');
    actions?.querySelectorAll<HTMLElement>('[data-action]').forEach((a) => {
      a.classList.add('btn', a.dataset['action'] === 'call_back' ? 'btn--call' : 'btn--ghost');
    });
    actions?.querySelector('[data-role="callback-number"]')?.classList.add('btn__number');
    region.querySelector('[data-role="status"]')?.classList.add('slip__status');

    // The Haunt controls and lines share one dashed box.
    const hauntRoles: Readonly<Record<string, string>> = {
      'haunt-counter': 'haunt__counter',
      'haunt-claimed-real': 'haunt__flag',
      'haunt-pending': 'haunt__status',
      'haunt-total': 'haunt__status',
    };
    const hauntParts = childElements(region).filter((c) => {
      const role = c.dataset['role'] ?? '';
      const action = c.dataset['action'] ?? '';
      return role in hauntRoles || action === 'haunt_start' || action === 'haunt_stop';
    });
    if (hauntParts.length > 0) {
      const box = el('div', 'haunt');
      for (const part of hauntParts) {
        const cls = hauntRoles[part.dataset['role'] ?? ''];
        if (cls !== undefined) part.classList.add(cls);
        else part.classList.add('btn', 'btn--ghost');
        box.append(part);
      }
      region.append(box);
    }

    region.prepend(layer);
  }

  function buildLayout(): void {
    // The counter: three digits, the LED and (for readers) the unread count.
    const digits = el('div', 'counter__digits', 'counter');
    for (let i = 0; i < 3; i += 1) digits.append(h('span', 'digit'));
    const led = el('span', 'led');
    led.setAttribute('aria-hidden', 'true');
    const counter = el('div', 'counter');
    counter.append(digits, led);

    // The cassette: label, two reels and the chewed tape.
    const tapeLabel = el('div', 'cassette__label', 'tape-label');
    const cassette = el('div', 'cassette');
    cassette.append(tapeLabel, el('div', 'reel'), el('div', 'reel'), chewedTape());
    const window_ = el('div', 'window');
    window_.append(cassette);
    const top = el('div', 'machine__top');
    top.append(window_, counter);

    const keys = el('div', 'keys');
    keys.append(
      key('play', 'deck_play', play, true),
      key('skip', 'deck_skip', skip),
      key('erase', 'deck_erase', () => {
        void erase();
      }),
    );
    const keysAux = el('div', 'keys');
    keysAux.append(
      key('name_rule', 'deck_name_and_rule', () => {
        if (s.selectedId !== null) openRule({});
      }),
      key(
        'sound',
        'deck_sound',
        () => {
          s.soundOn = !s.soundOn;
          if (!s.soundOn) stopPlayback();
          render();
        },
        true,
      ),
      key('logout', 'deck_logout', () => {
        void request('logout', () => api.logout()).then((r) => {
          if (r === null) return;
          if (r.ok) toGate();
          else {
            fail(r.error);
            render();
          }
        });
      }),
    );

    parts['counter'] = digits;
    parts['tape-label'] = tapeLabel;
    parts['keys'] = keys;
    parts['keys-aux'] = keysAux;
    parts['error-line'] = el('p', 'note', 'error-line');
    parts['voice-note'] = el('p', 'note', 'voice-note');
    parts['playing'] = el('p', 'note', 'playing');
    parts['playback-text'] = el('div', 'note', 'playback-text');
    parts['tape'] = h('div', 'tape');
    parts['slip'] = el('section', 'slip', 'slip');
    parts['rule'] = h('div', 'rule');
    parts['callers'] = h('div', 'callers');
    parts['settings'] = h('div', 'settings');
    parts['check'] = h('div', 'check');
    parts['live'] = el('div', 'sr-only', 'live');
    parts['live']?.setAttribute('aria-live', 'polite');
    for (const name of ['error-line', 'voice-note', 'playing', 'playback-text']) parts[name]?.setAttribute('hidden', '');

    const region = (name: string): HTMLElement => parts[name] ?? h('div', name);
    const machine = el('section', 'machine');
    machine.append(top, keys, keysAux, region('tape'));
    // The panels are forms with dark ink, so they sit on plastic like the machine.
    const drawer = el('section', 'machine');
    drawer.append(region('rule'), region('callers'), region('settings'), region('check'));

    root.classList.add('desk');
    root.replaceChildren(
      region('error-line'),
      region('voice-note'),
      region('playing'),
      region('playback-text'),
      machine,
      region('slip'),
      drawer,
      region('live'),
    );

    const lang = s.lang;
    tape = createTapeIndex({
      root: region('tape'),
      lang,
      formatTime,
      now,
      onFilter: (f) => {
        void loadList(f);
      },
      onSelect: onSelectTrack,
      onMore: () => {
        void loadMore();
      },
    });
    slip = createSlipView({
      root: region('slip'),
      lang,
      clipboard,
      onMarkRead: () => {
        const cur = s.tracks.find((x) => x.id === s.selectedId);
        if (cur !== undefined) void markRead(cur.id, !cur.read);
      },
      onBlock: () => {
        openRule({ rule: 'ignore' });
      },
      onHaunt: (a) => {
        void haunt(a);
      },
      onClose: closeSlip,
    });
    ruleForm = createRuleForm({ root: region('rule'), lang, onSave: saveRule, onCancel: () => undefined });
    callersPanel = createCallersPanel({
      root: region('callers'),
      lang,
      nowMs: now,
      formatTime,
      onUndo: async (id) => {
        const r = await viaPanel('deleteCaller', () => api.deleteCaller(id));
        if (r.ok) void loadCallers();
        return r;
      },
      onEdit: (record) => {
        target = { kind: 'record', record };
        ruleForm?.open({
          name: record.name,
          rule: record.rule,
          snoozeFor: null,
          personalGreeting: record.personalGreeting ?? '',
          hauntEnabled: record.hauntEnabled ?? false,
        });
      },
    });
    settingsPanel = createSettingsPanel({ root: region('settings'), lang, onSave: saveSettings, onEraseAll: eraseAll });
    checkPanel = createCheckPanel({ root: region('check'), lang, onCheck: checkText });
    if (s.settings !== null) settingsPanel.render(s.settings);
    checkPanel.render();
    callersPanel.render(s.callers);

    poller?.stop();
    poller = createLivePoller({
      doc,
      hasLive: () => s.tracks.some((x) => x.status === 'live') || (s.detail?.live ?? null) !== null,
      fetchLive: () => viaPanel('getLive', () => api.getLive()),
      onLive,
      onError: (e) => {
        fail(e);
        render();
      },
      beep: () => {
        if (s.soundOn) sound.beep();
      },
    });
  }

  // A live call has no Brief yet, so its slip is a plain placeholder with no actions.
  function pendingSlip(d: TrackDetail): SlipView {
    const who = pickCallerName(d.caller?.name ?? null, null, look('deck_unknown_caller'));
    const name = look(`deck_lang_${s.lang}`);
    return {
      from: who.from, fromHeard: false, phoneText: look('deck_phone_withheld'), telHref: null,
      languageText: look('deck_language_line', { caller: name, owner: name }), message: '',
      reasonLine: null, reasonFirst: false, ticks: [], transcriptNote: null, haunt: null,
      actions: [], dangerState: 'real', noLinkify: false,
    };
  }

  function slipModel(d: TrackDetail): Parameters<SlipViewDom['render']>[0] {
    let view = d.brief === null ? pendingSlip(d) : buildSlipView(d.brief, s.lang, look);
    // The owner's own name for the caller wins over the one the model heard (2.3).
    if (d.brief !== null && d.caller !== null) view = { ...view, from: d.caller.name, fromHeard: false };
    const live = d.live;
    const counterText =
      live !== null && live.phase === 'haunt'
        ? formatHauntText(displayedHauntMs(live.hauntMs, now() - s.liveAt), look)
        : '';
    return {
      trackId: d.id,
      slip: view,
      lines: d.lines,
      page: d.page,
      source: s.source,
      live,
      hauntEnabled: s.settings?.hauntEnabled ?? false,
      hauntCounterText: counterText,
    };
  }

  function render(): void {
    if (s.session !== 'ready' || tape === null || slip === null) return;
    const d = s.detail;
    doc.body.dataset['state'] = dangerStateOf(d?.brief?.kind ?? null, d?.status ?? null);
    tape.render({
      tracks: s.tracks,
      filter: s.filter,
      selectedId: s.selectedId,
      hasMore: s.nextCursor !== null,
      loading: s.loading,
    });
    const slipRegion = parts['slip'];
    if (slipRegion !== undefined) slipRegion.hidden = d === null;
    if (d === null) slipRegion?.replaceChildren(ghostLayer(0));
    else {
      const model = slipModel(d);
      slip.render(model);
      const own = s.tracks.find((x) => x.id === d.id);
      const ghosts = own === undefined ? [] : ghostStack(own.ghostIds, own.id, new Set(s.tracks.map((x) => x.id)));
      const region = parts['slip'];
      if (region !== undefined) styleSlip(region, ghosts.length, model.slip.fromHeard);
    }
    const tapeRegion = parts['tape'];
    if (tapeRegion !== undefined) styleTape(tapeRegion);
    const labelKey = PAGES[d?.page ?? 'default'].tapeLabelKey;
    const tapeLabel = parts['tape-label'];
    if (tapeLabel !== undefined) setText(tapeLabel, look(labelKey));
    s.source = 'automatic';

    const count = unreadCount(s.tracks);
    const digits = formatCounterDigits(count);
    const counter = parts['counter'];
    counter?.setAttribute('aria-label', look('deck_counter_label', { count }));
    counter?.querySelectorAll<HTMLElement>('[data-role="digit"]').forEach((digit, i) => {
      setText(digit, digits[i] ?? '0');
    });
    parts['keys-aux']?.querySelector('[data-action="sound"]')?.setAttribute('aria-pressed', String(s.soundOn));
    parts['keys']?.querySelector('[data-action="play"]')?.setAttribute('aria-pressed', String(s.playing));
    // Empty note lines are hidden so they do not take a row of the desk grid.
    const note = (name: string, value: string): void => {
      const node = parts[name];
      if (node === undefined) return;
      setText(node, value);
      node.hidden = value === '';
    };
    note('error-line', s.error);
    note('voice-note', s.voiceNote);
    note('playing', s.playing ? look('deck_playing') : '');
    const playback = parts['playback-text'];
    if (playback !== undefined) {
      playback.replaceChildren(...(s.playLines ?? []).map((text) => h('p', 'playback-line', text)));
      playback.hidden = s.playLines === null || s.playLines.length === 0;
    }

    // The Haunt counter is redrawn once per second while it is shown (9.13).
    const hauntShown = d?.live?.phase === 'haunt';
    if (hauntShown && ticker === null) ticker = setInterval(render, TICK_MS);
    else if (!hauntShown && ticker !== null) {
      clearInterval(ticker);
      ticker = null;
    }
    poller?.sync();
  }

  // ---- boot ---------------------------------------------------------------------------------

  async function boot(): Promise<void> {
    const r = await request('getSettings', () => api.getSettings());
    if (r === null) return;
    if (!r.ok) {
      fail(r.error);
      root.replaceChildren(h('p', 'error-line', s.error));
      return;
    }
    gate?.hide();
    s.settings = r.value;
    s.lang = r.value.ownerLang;
    s.session = 'ready';
    s.loading = true;
    doc.documentElement.lang = s.lang;
    buildLayout();
    render();
    await Promise.all([loadList('all'), loadCallers()]);
  }

  return {
    start: boot,
    stop(): void {
      s.epoch += 1;
      stopPlayback();
      stopTimers();
    },
  };
}
