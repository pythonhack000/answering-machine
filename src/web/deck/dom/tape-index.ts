// The Tape_Index (Requirements 2.1, 2.2, 2.4, 2.7 to 2.12, 3.1, 10.1, 10.3 to 10.5).
//
// It draws the filter keys, the list of Tracks and the "More tape" key into one root element.
// It decides nothing: the shell passes the view in and gets the owner's taps back. `render`
// replaces everything in the root, so no stale row stays after a state change.
// All caller-derived text goes through `setText`, so markup stays text.

import { t } from '../../../shared/i18n/index';
import type { I18nKey } from '../../../shared/i18n/index';
import type { Lang, TrackSummary } from '../api/types';
import { pickCallerName } from '../view/caller-name';
import { ghostStack } from '../view/ghosts';
import type { FilterKey } from '../view/track-filter';
import { setText } from './render-text';

export interface TapeIndexView {
  readonly tracks: readonly TrackSummary[];
  readonly filter: FilterKey;
  readonly selectedId: string | null;
  readonly hasMore: boolean;
  readonly loading: boolean;
}

export interface TapeIndexDeps {
  readonly root: HTMLElement;
  readonly lang: Lang;
  readonly formatTime: (ms: number) => string;
  // When given, rows show the short time ("14:02" today, "29 Nov" before). Optional so the
  // full `formatTime` text is the fallback.
  readonly now?: () => number;
  readonly onFilter: (key: FilterKey) => void;
  readonly onSelect: (id: string) => void;
  readonly onMore: () => void;
}

export interface TapeIndex {
  render(view: TapeIndexView): void;
}

const FILTER_KEYS: readonly FilterKey[] = ['all', 'real', 'sales', 'scam', 'unsorted'];

const FILTER_TEXT: Readonly<Record<FilterKey, I18nKey>> = {
  all: 'deck_filter_all',
  real: 'deck_filter_real',
  sales: 'deck_filter_sales',
  scam: 'deck_filter_scam',
  unsorted: 'deck_filter_unsorted',
};

const KIND_TEXT: Readonly<Record<'REAL' | 'SALES' | 'SCAM' | 'UNCLASSIFIED', I18nKey>> = {
  REAL: 'deck_kind_real',
  SALES: 'deck_kind_sales',
  SCAM: 'deck_kind_scam',
  UNCLASSIFIED: 'deck_kind_unsorted',
};

// Class names follow docs/design/deck.html and src/web/deck/styles/machine.css.
function span(role: string, value: string, className = ''): HTMLSpanElement {
  const el = document.createElement('span');
  el.dataset['role'] = role;
  if (className !== '') el.className = className;
  setText(el, value);
  return el;
}

function marker(name: string, value: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.dataset['marker'] = name;
  if (name === 'unread') {
    // One element: `.track__unread` draws the diamond (and rotates it), so the word must not
    // be a visible child. It sits in a `.sr-only` span, which is 1px and clipped, so the
    // rotation cannot move it out of the row. Screen readers still hear "Unread".
    el.className = 'track__unread';
    const word = document.createElement('span');
    word.className = 'sr-only';
    setText(word, value);
    el.append(word);
  } else if (name === 'live') {
    // The LIVE Dymo label already shows and announces the word, so a second visible or
    // spoken "Live" would read "LIVE Live". The element stays for the row's data hooks.
    el.className = 'track__marker track__live sr-only';
    el.setAttribute('aria-hidden', 'true');
    setText(el, value);
  } else {
    el.className = `track__marker track__${name}`;
    setText(el, value);
  }
  return el;
}

// The Dymo strip: REAL, SALES and SCAM have their own look, Live and Sorting have no kind yet,
// and an unclassified brief is "Unsorted". The modifier is never a verdict on its own: the
// strip always carries its text word.
function dymoModifier(track: TrackSummary): string {
  if (track.status === 'live') return 'live';
  if (track.brief === null) return 'sorting';
  switch (track.brief.kind) {
    case 'REAL':
      return 'real';
    case 'SALES':
      return 'sales';
    case 'SCAM':
      return 'scam';
    case 'UNCLASSIFIED':
      return 'unsorted';
  }
}

const DATE_LOCALE: Readonly<Record<Lang, string>> = { en: 'en-GB', ru: 'ru-RU', tg: 'tg-TJ' };

function pad2(n: number): string {
  return n < 10 ? `0${String(n)}` : String(n);
}

function sameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
  );
}

// The short row time: "14:02" for a track made today, "29 Nov" for an older one, both in the
// owner's local time zone. Pure: the clock comes in as `nowMs`, nothing is read from the
// environment except the runtime's time zone, which is what "local" means here.
export function shortTrackTime(ms: number, nowMs: number, lang: Lang): string {
  const at = new Date(ms);
  if (Number.isNaN(at.getTime())) return '';
  if (sameLocalDay(at, new Date(nowMs))) return `${pad2(at.getHours())}:${pad2(at.getMinutes())}`;
  return at.toLocaleDateString(DATE_LOCALE[lang], { day: 'numeric', month: 'short' });
}

export function createTapeIndex(deps: TapeIndexDeps): TapeIndex {
  const { root, lang, formatTime, now, onFilter, onSelect, onMore } = deps;

  // The full date and time stays reachable: it is the title and the machine-readable datetime.
  // Without `now` there is no way to tell "today", so the row shows the full text as before.
  function timeCell(ms: number): HTMLTimeElement {
    const el = document.createElement('time');
    el.dataset['role'] = 'time';
    el.className = 'track__time';
    const full = formatTime(ms);
    const valid = !Number.isNaN(new Date(ms).getTime());
    if (valid) el.dateTime = new Date(ms).toISOString();
    el.title = full;
    setText(el, now === undefined ? full : shortTrackTime(ms, now(), lang));
    return el;
  }

  function filterKeys(active: FilterKey): HTMLElement {
    const group = document.createElement('div');
    group.className = 'filters';
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', t(lang, 'deck_filter_label'));
    for (const key of FILTER_KEYS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'key';
      button.dataset['filter'] = key;
      button.setAttribute('aria-pressed', key === active ? 'true' : 'false');
      setText(button, t(lang, FILTER_TEXT[key]));
      button.addEventListener('click', () => {
        onFilter(key);
      });
      group.append(button);
    }
    return group;
  }

  function labelText(track: TrackSummary): string {
    if (track.status === 'live') return t(lang, 'deck_marker_live');
    if (track.brief === null) return t(lang, 'deck_marker_sorting');
    return t(lang, KIND_TEXT[track.brief.kind]);
  }

  function trackButton(track: TrackSummary, selectedId: string | null): HTMLButtonElement {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'track';
    button.dataset['trackId'] = track.id;
    button.dataset['read'] = track.read ? 'true' : 'false';
    button.setAttribute('aria-pressed', track.id === selectedId ? 'true' : 'false');
    button.addEventListener('click', () => {
      onSelect(track.id);
    });

    const brief = track.brief;
    const modifier = dymoModifier(track);
    // Grid cells, as in the design: Dymo strip, who and line, time.
    button.append(span('label', labelText(track), `dymo dymo--${modifier}`));

    const who = document.createElement('span');
    who.className = 'track__who';

    if (track.status === 'live') who.append(marker('live', t(lang, 'deck_marker_live')));
    else if (track.status === 'classifying') {
      who.append(marker('sorting', t(lang, 'deck_marker_sorting')));
    }
    if (!track.read) who.append(marker('unread', t(lang, 'deck_marker_unread')));
    if (brief !== null && brief.haunted) {
      who.append(marker('haunted', t(lang, 'deck_marker_haunted')));
    }

    const named = pickCallerName(
      track.caller?.name ?? null,
      brief?.callerName ?? null,
      t(lang, 'deck_unknown_caller'),
    );
    const callerLine = named.heard ? `${named.from} (${t(lang, 'deck_heard_name')})` : named.from;
    who.append(span('caller', callerLine, named.heard ? 'track__heard' : ''));

    // `summary` is null for an unclassified brief (`Brief.summary: string | null`), so the
    // row simply has no summary line then. No placeholder text is invented.
    if (brief !== null && brief.summary !== null) {
      who.append(span('summary', brief.summary, 'track__line'));
    }

    if (track.repeatCount > 1) {
      who.append(
        span('call-count', t(lang, 'deck_call_n').replace('{n}', String(track.repeatCount)), 'track__line'),
      );
    }
    if (track.held && track.caller !== null && track.repeatCount > 1) {
      who.append(
        span(
          'repeat',
          t(lang, 'deck_repeat_busy')
            .replace('{name}', track.caller.name)
            .replace('{n}', String(track.repeatCount)),
          'track__line',
        ),
      );
    }
    button.append(who);
    button.append(timeCell(track.createdAt));
    return button;
  }

  function ghostButtons(
    track: TrackSummary,
    byId: ReadonlyMap<string, TrackSummary>,
  ): HTMLButtonElement[] {
    const ids = ghostStack(track.ghostIds, track.id, new Set(byId.keys()));
    const out: HTMLButtonElement[] = [];
    for (const id of ids) {
      const earlier = byId.get(id);
      if (earlier === undefined) continue;
      const ghost = document.createElement('button');
      ghost.type = 'button';
      ghost.className = 'ghost';
      // Depth 1 is the nearest ghost. The stylesheet moves each one further back (max 5).
      ghost.dataset['depth'] = String(out.length + 1);
      ghost.dataset['ghostId'] = id;
      setText(ghost, t(lang, 'deck_ghost_label').replace('{time}', formatTime(earlier.createdAt)));
      ghost.addEventListener('click', () => {
        onSelect(id);
      });
      out.push(ghost);
    }
    return out;
  }

  function render(view: TapeIndexView): void {
    const byId = new Map<string, TrackSummary>();
    for (const track of view.tracks) byId.set(track.id, track);

    const list = document.createElement('ul');
    list.className = 'tracks';
    list.dataset['role'] = 'list';
    list.setAttribute('aria-busy', view.loading ? 'true' : 'false');
    for (const track of view.tracks) {
      const row = document.createElement('li');
      const main = trackButton(track, view.selectedId);
      const ghosts = ghostButtons(track, byId);
      if (ghosts.length > 0) {
        const stack = document.createElement('div');
        stack.className = 'ghost-stack';
        stack.append(main, ...ghosts);
        row.append(stack);
      } else {
        row.append(main);
      }
      list.append(row);
    }

    const parts: HTMLElement[] = [filterKeys(view.filter), list];

    if (view.loading) {
      const line = document.createElement('p');
      line.className = 'tracks__empty';
      setText(line, t(lang, 'deck_tape_loading'));
      parts.push(line);
    } else if (view.tracks.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'tracks__empty';
      empty.dataset['role'] = 'empty';
      setText(empty, t(lang, 'deck_tape_empty'));
      parts.push(empty);
    }

    if (view.hasMore) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'key tracks__more';
      more.dataset['action'] = 'more';
      setText(more, t(lang, 'deck_tape_more'));
      more.addEventListener('click', () => {
        onMore();
      });
      parts.push(more);
    }

    root.replaceChildren(...parts);
  }

  return { render };
}
