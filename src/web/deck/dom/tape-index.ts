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

function span(role: string, value: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.dataset['role'] = role;
  setText(el, value);
  return el;
}

function marker(name: string, value: string): HTMLSpanElement {
  const el = document.createElement('span');
  el.dataset['marker'] = name;
  setText(el, value);
  return el;
}

export function createTapeIndex(deps: TapeIndexDeps): TapeIndex {
  const { root, lang, formatTime, onFilter, onSelect, onMore } = deps;

  function filterKeys(active: FilterKey): HTMLElement {
    const group = document.createElement('div');
    group.setAttribute('role', 'group');
    group.setAttribute('aria-label', t(lang, 'deck_filter_label'));
    for (const key of FILTER_KEYS) {
      const button = document.createElement('button');
      button.type = 'button';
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
    button.dataset['trackId'] = track.id;
    button.setAttribute('aria-pressed', track.id === selectedId ? 'true' : 'false');
    button.addEventListener('click', () => {
      onSelect(track.id);
    });

    const brief = track.brief;
    button.append(span('label', labelText(track)));

    if (track.status === 'live') button.append(marker('live', t(lang, 'deck_marker_live')));
    else if (track.status === 'classifying') {
      button.append(marker('sorting', t(lang, 'deck_marker_sorting')));
    }
    if (!track.read) button.append(marker('unread', t(lang, 'deck_marker_unread')));
    if (brief !== null && brief.haunted) {
      button.append(marker('haunted', t(lang, 'deck_marker_haunted')));
    }

    const named = pickCallerName(
      track.caller?.name ?? null,
      brief?.callerName ?? null,
      t(lang, 'deck_unknown_caller'),
    );
    const callerLine = named.heard ? `${named.from} (${t(lang, 'deck_heard_name')})` : named.from;
    button.append(span('caller', callerLine));

    // `summary` is null for an unclassified brief (`Brief.summary: string | null`), so the
    // row simply has no summary line then. No placeholder text is invented.
    if (brief !== null && brief.summary !== null) {
      button.append(span('summary', brief.summary));
    }
    button.append(span('time', formatTime(track.createdAt)));

    if (track.repeatCount > 1) {
      button.append(span('call-count', t(lang, 'deck_call_n').replace('{n}', String(track.repeatCount))));
    }
    if (track.held && track.caller !== null && track.repeatCount > 1) {
      button.append(
        span(
          'repeat',
          t(lang, 'deck_repeat_busy')
            .replace('{name}', track.caller.name)
            .replace('{n}', String(track.repeatCount)),
        ),
      );
    }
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
    list.dataset['role'] = 'list';
    list.setAttribute('aria-busy', view.loading ? 'true' : 'false');
    for (const track of view.tracks) {
      const row = document.createElement('li');
      row.append(trackButton(track, view.selectedId), ...ghostButtons(track, byId));
      list.append(row);
    }

    const parts: HTMLElement[] = [filterKeys(view.filter), list];

    if (view.loading) {
      const line = document.createElement('p');
      setText(line, t(lang, 'deck_tape_loading'));
      parts.push(line);
    } else if (view.tracks.length === 0) {
      const empty = document.createElement('p');
      empty.dataset['role'] = 'empty';
      setText(empty, t(lang, 'deck_tape_empty'));
      parts.push(empty);
    }

    if (view.hasMore) {
      const more = document.createElement('button');
      more.type = 'button';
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
