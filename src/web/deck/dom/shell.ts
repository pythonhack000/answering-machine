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
    const lines: { text: string; lang: Lang }[] = [];
    for (const l of [...d.lines].sort((a, b) => a.atMs - b.atMs)) {
      if (l.role !== 'machine') continue;
      const text = renderSay(l.say, s.lang, d.page);
      if (text !== '') lines.push({ text, lang: l.say.lang });
    }
    const voices = speech?.getVoices() ?? [];
    const hasVoice = (lang: Lang): boolean =>
      voices.some((v) => v.lang.toLowerCase().startsWith(voiceLang(lang)));
    if (speech === null || !lines.every((l) => hasVoice(l.lang))) {
      s.voiceNote = look('deck_no_voice');
      s.playLines = lines.map((l) => l.text);
    } else if (!s.soundOn) {
      s.playLines = lines.map((l) => l.text);
    } else {
      for (const l of lines) sound.say(l.text, { possessed: scam, lang: voiceLang(l.lang) });
      const chars = lines.reduce((n, l) => n + l.text.length, 0);
      s.playing = true;
      // `say` gives no end event, so the reels run for an estimate of the speaking time.
      hissFor((400 * lines.length + chars * 70) * (scam ? 1.5 : 1), scam, () => {
        s.playing = false;
        render();
      });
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
    const k = h('button', undefined, look(label));
    k.type = 'button';
    k.dataset['action'] = action;
    if (toggle) k.setAttribute('aria-pressed', 'false');
    k.addEventListener('click', () => {
      clunk();
      onTap();
    });
    return k;
  }

  function buildLayout(): void {
    const counter = h('div', 'counter');
    for (let i = 0; i < 3; i += 1) counter.append(h('span', 'digit'));
    const header = h('div', 'header');
    header.append(
      counter,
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
    const keys = h('div', 'keys');
    keys.append(
      key('play', 'deck_play', play, true),
      key('skip', 'deck_skip', skip),
      key('erase', 'deck_erase', () => {
        void erase();
      }),
      key('name_rule', 'deck_name_and_rule', () => {
        if (s.selectedId !== null) openRule({});
      }),
    );
    parts['header'] = header;
    parts['keys'] = keys;
    for (const name of ['error-line', 'playing', 'voice-note', 'playback-text', 'tape', 'slip', 'rule', 'callers', 'settings', 'check', 'live']) {
      parts[name] = name === 'error-line' || name === 'voice-note' || name === 'playing' ? h('p', name) : h('div', name);
    }
    const order = ['header', 'error-line', 'keys', 'playing', 'voice-note', 'playback-text', 'tape', 'slip', 'rule', 'callers', 'settings', 'check', 'live'];
    const region = (name: string): HTMLElement => parts[name] ?? h('div', name);
    parts['live']?.setAttribute('aria-live', 'polite');
    root.replaceChildren(...order.map(region));

    const lang = s.lang;
    tape = createTapeIndex({
      root: region('tape'),
      lang,
      formatTime,
      onFilter: (f) => {
        void loadList(f);
      },
      onSelect: (id) => {
        void selectTrack(id);
      },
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
    if (d === null) parts['slip']?.replaceChildren();
    else slip.render(slipModel(d));
    s.source = 'automatic';

    const count = unreadCount(s.tracks);
    const digits = formatCounterDigits(count);
    const header = parts['header'];
    header?.querySelector('[data-role="counter"]')?.setAttribute('aria-label', look('deck_counter_label', { count }));
    header?.querySelectorAll<HTMLElement>('[data-role="digit"]').forEach((el, i) => {
      setText(el, digits[i] ?? '0');
    });
    header?.querySelector('[data-action="sound"]')?.setAttribute('aria-pressed', String(s.soundOn));
    parts['keys']?.querySelector('[data-action="play"]')?.setAttribute('aria-pressed', String(s.playing));
    const line = parts['error-line'];
    if (line !== undefined) setText(line, s.error);
    const note = parts['voice-note'];
    if (note !== undefined) setText(note, s.voiceNote);
    const playing = parts['playing'];
    if (playing !== undefined) setText(playing, s.playing ? look('deck_playing') : '');
    parts['playback-text']?.replaceChildren(...(s.playLines ?? []).map((text) => h('p', 'playback-line', text)));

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
