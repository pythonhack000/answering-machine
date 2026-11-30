// Requirements 2.1, 2.2, 2.4, 2.7, 2.8, 2.9, 2.10, 2.11, 2.12, 8.13, 9.15, 10.1, 10.4, 10.5,
// 15.6, 17.8: the Tape_Index.
//
// The module under test is `src/web/deck/dom/tape-index.ts` (task D51). This file fixes its
// contract:
//
//   createTapeIndex({ root, lang, formatTime, onFilter, onSelect, onMore }) -> { render(view) }
//
// - `root` is the element the index owns. `render(view)` replaces everything inside it, so it
//   can be called after every state change and never leaves a stale row behind.
// - `view` is `{ tracks, filter, selectedId, hasMore, loading }`. `tracks` is shown in the
//   order given (2.1). `loading` is the first list request still pending (15.6).
// - `formatTime(ms)` turns `createdAt` into display text. The shell supplies it, so the index
//   reads no clock.
// - `onFilter(key)`, `onSelect(id)` and `onMore()` are the owner's taps. A Ghost_Track calls
//   `onSelect` with the id of the earlier Track (10.3).
//
// Selectors used here:
//   filter keys        button[data-filter="all|real|sales|scam|unsorted"]
//   list               [data-role="list"]  (carries aria-busy)
//   track button       button[data-track-id]  (one per Track, inside one li)
//   Dymo label         [data-role="label"]  (inside the track button)
//   caller line        [data-role="caller"]
//   summary            [data-role="summary"]
//   time               [data-role="time"]
//   markers            [data-marker="live|sorting|unread|haunted"]  (each with visible text)
//   call count         [data-role="call-count"]
//   repeat line        [data-role="repeat"]
//   ghost              button[data-ghost-id]  (a sibling of the track button, never inside it)
//   empty state        [data-role="empty"]
//   More tape key      button[data-action="more"]
//
// jsdom runs the DOM. All data is invented.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../../../../src/shared/i18n/index';
import type { TrackSummary } from '../../../../src/web/deck/api/types';
import { createTapeIndex, shortTrackTime } from '../../../../src/web/deck/dom/tape-index';
import type { FilterKey } from '../../../../src/web/deck/view/track-filter';

type WireBrief = NonNullable<TrackSummary['brief']>;

const FILTERS: readonly FilterKey[] = ['all', 'real', 'sales', 'scam', 'unsorted'];

function brief(over: Partial<WireBrief> = {}): WireBrief {
  return {
    kind: 'REAL',
    confidence: 0.9,
    reason: 'Asked about the listing.',
    reasonKey: null,
    summary: 'Saw the listing and asked about the mileage.',
    callerName: null,
    phone: { status: 'refused' },
    callerLang: 'en',
    ownerLang: 'en',
    ticks: [],
    urgent: false,
    callbackAllowed: false,
    doNotCallBack: false,
    phoneTappable: false,
    reasonFirst: false,
    transcriptMarker: null,
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
    ...over,
  };
}

function track(id: string, over: Partial<TrackSummary> = {}): TrackSummary {
  return {
    id,
    createdAt: 1_700_000_000_000,
    status: 'done',
    source: 'call',
    page: 'default',
    read: true,
    held: false,
    brief: brief(),
    flags: [],
    caller: null,
    repeatCount: 1,
    ghostIds: [],
    live: null,
    ...over,
  };
}

interface ViewState {
  tracks: readonly TrackSummary[];
  filter: FilterKey;
  selectedId: string | null;
  hasMore: boolean;
  loading: boolean;
}

function viewOf(over: Partial<ViewState> = {}): ViewState {
  return { tracks: [], filter: 'all', selectedId: null, hasMore: false, loading: false, ...over };
}

function setup(lang: 'en' | 'ru' | 'tg' = 'en') {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const onFilter = vi.fn<(key: FilterKey) => void>();
  const onSelect = vi.fn<(id: string) => void>();
  const onMore = vi.fn<() => void>();
  const index = createTapeIndex({
    root,
    lang,
    formatTime: (ms: number) => `at-${ms}`,
    onFilter,
    onSelect,
    onMore,
  });
  return { root, index, onFilter, onSelect, onMore };
}

function trackButtons(root: HTMLElement): HTMLButtonElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('button[data-track-id]'));
}

function rowOf(root: HTMLElement, id: string): HTMLElement {
  const button = root.querySelector<HTMLButtonElement>(`button[data-track-id="${id}"]`);
  const row = button?.closest('li');
  if (row === null || row === undefined) throw new Error(`no row for ${id}`);
  return row;
}

function text(el: Element | null | undefined): string {
  return el?.textContent ?? '';
}

afterEach(() => {
  document.body.replaceChildren();
});

describe('Tape_Index: one button per track (2.1, 2.12)', () => {
  it('lists the tracks in the order given', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('c'), track('a'), track('b')] }));
    expect(trackButtons(h.root).map((b) => b.dataset['trackId'])).toEqual(['c', 'a', 'b']);
  });

  it('draws exactly one native button per track, with type="button"', () => {
    const h = setup();
    const tracks = [track('a'), track('b', { ghostIds: ['a'] }), track('c', { status: 'live' })];
    h.index.render(viewOf({ tracks }));
    const buttons = trackButtons(h.root);
    expect(buttons.length).toBe(tracks.length);
    for (const b of buttons) {
      expect(b.tagName).toBe('BUTTON');
      expect(b.type).toBe('button');
    }
    for (const id of ['a', 'b', 'c']) {
      expect(rowOf(h.root, id).querySelectorAll('button[data-track-id]').length).toBe(1);
    }
  });

  it('never nests a button inside a track button', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a'), track('b', { ghostIds: ['a'] })] }));
    for (const b of trackButtons(h.root)) {
      expect(b.querySelector('button, a, [role="button"]')).toBeNull();
    }
  });

  it('marks the selected track with aria-pressed="true" and the others "false"', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a'), track('b')], selectedId: 'b' }));
    const pressed = Object.fromEntries(
      trackButtons(h.root).map((b) => [b.dataset['trackId'], b.getAttribute('aria-pressed')]),
    );
    expect(pressed).toEqual({ a: 'false', b: 'true' });
  });

  it('marks no track pressed when none is selected', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a')], selectedId: null }));
    expect(trackButtons(h.root)[0]?.getAttribute('aria-pressed')).toBe('false');
  });

  it('calls onSelect with the track id on a click', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a'), track('b')] }));
    trackButtons(h.root)[1]?.click();
    expect(h.onSelect).toHaveBeenCalledTimes(1);
    expect(h.onSelect).toHaveBeenCalledWith('b');
  });

  it('replaces the old rows on every render', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a'), track('b')] }));
    h.index.render(viewOf({ tracks: [track('b')] }));
    expect(trackButtons(h.root).map((b) => b.dataset['trackId'])).toEqual(['b']);
  });
});

describe('Tape_Index: what a track shows (2.2)', () => {
  it('shows the Dymo label, the caller line, the summary and the time', () => {
    const h = setup();
    h.index.render(
      viewOf({
        tracks: [
          track('a', {
            createdAt: 1_700_000_123_000,
            caller: { id: 'c1', name: 'Aziz' },
            brief: brief({ kind: 'SALES', summary: 'Offered a loan.' }),
          }),
        ],
      }),
    );
    const row = rowOf(h.root, 'a');
    expect(text(row.querySelector('[data-role="label"]'))).toBe(t('en', 'deck_kind_sales'));
    expect(text(row.querySelector('[data-role="caller"]'))).toContain('Aziz');
    expect(text(row.querySelector('[data-role="summary"]'))).toBe('Offered a loan.');
    expect(text(row.querySelector('[data-role="time"]'))).toBe('at-1700000123000');
  });

  it.each([
    ['REAL', 'deck_kind_real'],
    ['SALES', 'deck_kind_sales'],
    ['SCAM', 'deck_kind_scam'],
    ['UNCLASSIFIED', 'deck_kind_unsorted'],
  ] as const)('writes the %s label from the table', (kind, key) => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', { brief: brief({ kind }) })] }));
    expect(text(rowOf(h.root, 'a').querySelector('[data-role="label"]'))).toBe(t('en', key));
  });

  it('puts the label inside the track button, so it is part of its name', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a')] }));
    const button = trackButtons(h.root)[0];
    expect(button?.querySelector('[data-role="label"]')).not.toBeNull();
    expect(button?.querySelector('[data-role="summary"]')).not.toBeNull();
  });

  it('names the caller by the owner-given name, then the heard name, then "Unknown caller"', () => {
    const h = setup();
    h.index.render(
      viewOf({
        tracks: [
          track('a', { caller: { id: 'c1', name: 'Aziz' }, brief: brief({ callerName: 'Bob' }) }),
          track('b', { brief: brief({ callerName: 'Bob' }) }),
          track('c', { brief: brief({ callerName: null }) }),
        ],
      }),
    );
    const caller = (id: string): string => text(rowOf(h.root, id).querySelector('[data-role="caller"]'));
    expect(caller('a')).toContain('Aziz');
    expect(caller('a')).not.toContain('Bob');
    expect(caller('b')).toContain('Bob');
    expect(caller('b')).toContain(t('en', 'deck_heard_name'));
    expect(caller('c')).toContain(t('en', 'deck_unknown_caller'));
  });
});

describe('Tape_Index: filter keys (2.4)', () => {
  it('draws the five keys with the table labels', () => {
    const h = setup();
    h.index.render(viewOf());
    const keys = Array.from(h.root.querySelectorAll<HTMLButtonElement>('button[data-filter]'));
    expect(keys.map((k) => k.dataset['filter'])).toEqual([...FILTERS]);
    expect(keys.map((k) => k.textContent)).toEqual([
      t('en', 'deck_filter_all'),
      t('en', 'deck_filter_real'),
      t('en', 'deck_filter_sales'),
      t('en', 'deck_filter_scam'),
      t('en', 'deck_filter_unsorted'),
    ]);
    for (const k of keys) expect(k.type).toBe('button');
  });

  it.each(FILTERS)('marks only the "%s" key as aria-pressed="true" when it is active', (active) => {
    const h = setup();
    h.index.render(viewOf({ filter: active }));
    for (const key of Array.from(h.root.querySelectorAll<HTMLButtonElement>('button[data-filter]'))) {
      expect(key.getAttribute('aria-pressed')).toBe(key.dataset['filter'] === active ? 'true' : 'false');
    }
  });

  it('calls onFilter with the key on a click', () => {
    const h = setup();
    h.index.render(viewOf());
    h.root.querySelector<HTMLButtonElement>('button[data-filter="scam"]')?.click();
    expect(h.onFilter).toHaveBeenCalledTimes(1);
    expect(h.onFilter).toHaveBeenCalledWith('scam');
  });

  it('keeps the filter keys on screen when the list is empty or loading', () => {
    const h = setup();
    h.index.render(viewOf({ loading: true }));
    expect(h.root.querySelectorAll('button[data-filter]').length).toBe(5);
    h.index.render(viewOf({ filter: 'scam' }));
    expect(h.root.querySelectorAll('button[data-filter]').length).toBe(5);
  });
});

describe('Tape_Index: Live and Sorting (2.8, 2.9)', () => {
  it('shows a Live marker with text and no kind on a live track', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', { status: 'live', brief: null, read: false })] }));
    const row = rowOf(h.root, 'a');
    expect(text(row.querySelector('[data-marker="live"]'))).toBe(t('en', 'deck_marker_live'));
    expect(text(row.querySelector('[data-role="label"]'))).not.toMatch(
      new RegExp(
        ['real', 'sales', 'scam', 'unsorted'].map((k) => t('en', `deck_kind_${k}` as 'deck_kind_real')).join('|'),
      ),
    );
    expect(row.querySelector('[data-marker="sorting"]')).toBeNull();
  });

  it('shows a Sorting marker with text in place of a kind on a classifying track', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', { status: 'classifying', brief: null })] }));
    const row = rowOf(h.root, 'a');
    expect(text(row.querySelector('[data-marker="sorting"]'))).toBe(t('en', 'deck_marker_sorting'));
    expect(text(row.querySelector('[data-role="label"]'))).toBe(t('en', 'deck_marker_sorting'));
    expect(row.querySelector('[data-marker="live"]')).toBeNull();
  });

  it('shows neither marker on a finished track', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a')] }));
    const row = rowOf(h.root, 'a');
    expect(row.querySelector('[data-marker="live"]')).toBeNull();
    expect(row.querySelector('[data-marker="sorting"]')).toBeNull();
  });
});

describe('Tape_Index: unread marker (2.10)', () => {
  it('marks an unread track with visible text, not colour alone', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', { read: false })] }));
    const marker = rowOf(h.root, 'a').querySelector('[data-marker="unread"]');
    expect(text(marker)).toBe(t('en', 'deck_marker_unread'));
    expect(marker?.getAttribute('aria-hidden')).not.toBe('true');
  });

  it('shows no unread marker on a read track', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', { read: true })] }));
    expect(rowOf(h.root, 'a').querySelector('[data-marker="unread"]')).toBeNull();
  });
});

describe('Tape_Index: haunted mark (9.15)', () => {
  it('shows a haunted mark with text next to the kind', () => {
    const h = setup();
    h.index.render(
      viewOf({ tracks: [track('a', { brief: brief({ kind: 'SCAM', haunted: true, hauntMs: 372_000 }) })] }),
    );
    const row = rowOf(h.root, 'a');
    expect(text(row.querySelector('[data-marker="haunted"]'))).toBe(t('en', 'deck_marker_haunted'));
    expect(text(row.querySelector('[data-role="label"]'))).toBe(t('en', 'deck_kind_scam'));
  });

  it('shows no haunted mark on a track that was not haunted', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', { brief: brief({ kind: 'SCAM', haunted: false }) })] }));
    expect(rowOf(h.root, 'a').querySelector('[data-marker="haunted"]')).toBeNull();
  });
});

describe('Tape_Index: empty state (2.11)', () => {
  it('shows one line that says the tape is empty when there are no tracks', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [], filter: 'scam' }));
    const empty = h.root.querySelectorAll('[data-role="empty"]');
    expect(empty.length).toBe(1);
    expect(text(empty[0])).toBe(t('en', 'deck_tape_empty'));
    expect(trackButtons(h.root).length).toBe(0);
  });

  it('shows no empty line when there are tracks', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a')] }));
    expect(h.root.querySelector('[data-role="empty"]')).toBeNull();
  });

  it('shows no empty line while the first list is loading', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [], loading: true }));
    expect(h.root.querySelector('[data-role="empty"]')).toBeNull();
  });
});

describe('Tape_Index: loading (15.6)', () => {
  it('sets aria-busy="true" and shows the Rewinding text while loading', () => {
    const h = setup();
    h.index.render(viewOf({ loading: true }));
    const list = h.root.querySelector('[data-role="list"]');
    expect(list?.getAttribute('aria-busy')).toBe('true');
    expect(h.root.textContent).toContain(t('en', 'deck_tape_loading'));
  });

  it('sets aria-busy="false" and drops the Rewinding text when loaded', () => {
    const h = setup();
    h.index.render(viewOf({ loading: true }));
    h.index.render(viewOf({ tracks: [track('a')], loading: false }));
    const list = h.root.querySelector('[data-role="list"]');
    expect(list?.getAttribute('aria-busy')).toBe('false');
    expect(h.root.textContent).not.toContain(t('en', 'deck_tape_loading'));
  });
});

describe('Tape_Index: More tape (2.7)', () => {
  it('shows the key only when there is another page', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a')], hasMore: false }));
    expect(h.root.querySelector('button[data-action="more"]')).toBeNull();
    h.index.render(viewOf({ tracks: [track('a')], hasMore: true }));
    const key = h.root.querySelector<HTMLButtonElement>('button[data-action="more"]');
    expect(key?.textContent).toBe(t('en', 'deck_tape_more'));
    expect(key?.type).toBe('button');
  });

  it('calls onMore on a click', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a')], hasMore: true }));
    h.root.querySelector<HTMLButtonElement>('button[data-action="more"]')?.click();
    expect(h.onMore).toHaveBeenCalledTimes(1);
  });
});

describe('Tape_Index: repeat callers (10.5, 8.13)', () => {
  it('shows "Call {n}" text when repeatCount is above 1', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', { repeatCount: 3 })] }));
    expect(text(rowOf(h.root, 'a').querySelector('[data-role="call-count"]'))).toBe(
      t('en', 'deck_call_n').replace('{n}', '3'),
    );
  });

  it('shows no call count when repeatCount is 1', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', { repeatCount: 1 })] }));
    expect(rowOf(h.root, 'a').querySelector('[data-role="call-count"]')).toBeNull();
  });

  it('shows the "called n times while you were busy" line for a named, held caller', () => {
    const h = setup();
    h.index.render(
      viewOf({
        tracks: [track('a', { held: true, repeatCount: 2, caller: { id: 'c1', name: 'Aziz' } })],
      }),
    );
    expect(text(rowOf(h.root, 'a').querySelector('[data-role="repeat"]'))).toBe(
      t('en', 'deck_repeat_busy').replace('{name}', 'Aziz').replace('{n}', '2'),
    );
  });

  it.each([
    ['the track is not held', { held: false, repeatCount: 2, caller: { id: 'c1', name: 'Aziz' } }],
    ['the caller has no name', { held: true, repeatCount: 2, caller: null }],
    ['the caller called once', { held: true, repeatCount: 1, caller: { id: 'c1', name: 'Aziz' } }],
  ] as const)('shows no repeat line when %s', (_why, over) => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a', over)] }));
    expect(rowOf(h.root, 'a').querySelector('[data-role="repeat"]')).toBeNull();
  });
});

describe('Tape_Index: ghost stack (10.1, 10.4)', () => {
  it('draws one ghost per loaded earlier id, in the order given, each with accessible text', () => {
    const h = setup();
    h.index.render(
      viewOf({
        tracks: [
          track('new', { ghostIds: ['g2', 'g1'] }),
          track('g2', { createdAt: 1_700_000_200_000 }),
          track('g1', { createdAt: 1_700_000_100_000 }),
        ],
      }),
    );
    const ghosts = Array.from(
      rowOf(h.root, 'new').querySelectorAll<HTMLButtonElement>('button[data-ghost-id]'),
    );
    expect(ghosts.map((g) => g.dataset['ghostId'])).toEqual(['g2', 'g1']);
    expect(ghosts[0]?.textContent).toBe(t('en', 'deck_ghost_label').replace('{time}', 'at-1700000200000'));
    expect(ghosts[1]?.textContent).toBe(t('en', 'deck_ghost_label').replace('{time}', 'at-1700000100000'));
    for (const g of ghosts) {
      expect(g.type).toBe('button');
      expect(g.getAttribute('aria-hidden')).not.toBe('true');
    }
  });

  it('draws at most 5 ghosts', () => {
    const h = setup();
    const ids = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7'];
    h.index.render(viewOf({ tracks: [track('new', { ghostIds: ids }), ...ids.map((id) => track(id))] }));
    const ghosts = rowOf(h.root, 'new').querySelectorAll('button[data-ghost-id]');
    expect(ghosts.length).toBe(5);
  });

  it('skips ids that are not loaded and the track\'s own id', () => {
    const h = setup();
    h.index.render(
      viewOf({ tracks: [track('new', { ghostIds: ['missing', 'new', 'g1']}), track('g1')] }),
    );
    const ids = Array.from(rowOf(h.root, 'new').querySelectorAll<HTMLElement>('[data-ghost-id]')).map(
      (g) => g.dataset['ghostId'],
    );
    expect(ids).toEqual(['g1']);
  });

  it('draws no ghost on a track with no ghost ids', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('a')] }));
    expect(h.root.querySelector('[data-ghost-id]')).toBeNull();
  });

  it('selects the earlier track when a ghost is activated', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('new', { ghostIds: ['g1'] }), track('g1')] }));
    h.root.querySelector<HTMLButtonElement>('button[data-ghost-id="g1"]')?.click();
    expect(h.onSelect).toHaveBeenCalledTimes(1);
    expect(h.onSelect).toHaveBeenCalledWith('g1');
  });

  it('does not count ghosts as tracks', () => {
    const h = setup();
    h.index.render(viewOf({ tracks: [track('new', { ghostIds: ['g1'] }), track('g1')] }));
    expect(trackButtons(h.root).length).toBe(2);
  });
});

describe('Tape_Index: text from the table in every language', () => {
  it.each(['en', 'ru', 'tg'] as const)('uses the %s table for keys, markers and the empty line', (lang) => {
    const h = setup(lang);
    h.index.render(viewOf({ tracks: [], filter: 'all' }));
    expect(text(h.root.querySelector('button[data-filter="real"]'))).toBe(t(lang, 'deck_filter_real'));
    expect(text(h.root.querySelector('[data-role="empty"]'))).toBe(t(lang, 'deck_tape_empty'));
    h.index.render(viewOf({ tracks: [track('a', { read: false })], loading: false }));
    expect(text(rowOf(h.root, 'a').querySelector('[data-marker="unread"]'))).toBe(
      t(lang, 'deck_marker_unread'),
    );
  });
});

describe('shortTrackTime', () => {
  // Dates are built with local-time constructors and read back with local getters, so the
  // expected values hold in any time zone.
  const NOW = new Date(2026, 10, 30, 18, 30, 0).getTime();

  function two(n: number): string {
    return String(n).padStart(2, '0');
  }

  it('gives HH:MM for a time earlier today', () => {
    const at = new Date(2026, 10, 30, 9, 5, 0);
    expect(shortTrackTime(at.getTime(), NOW, 'en')).toBe(`${two(at.getHours())}:${two(at.getMinutes())}`);
    expect(shortTrackTime(at.getTime(), NOW, 'en')).toBe('09:05');
  });

  it('gives HH:MM for the same local day, at the start and the end of it', () => {
    for (const at of [new Date(2026, 10, 30, 0, 0, 0), new Date(2026, 10, 30, 23, 59, 59)]) {
      expect(shortTrackTime(at.getTime(), NOW, 'en')).toBe(`${two(at.getHours())}:${two(at.getMinutes())}`);
    }
  });

  it.each(['en', 'ru', 'tg'] as const)('gives a short day and month for an older day (%s)', (lang) => {
    const at = new Date(2026, 10, 29, 23, 59, 0);
    const locale = { en: 'en-GB', ru: 'ru-RU', tg: 'tg-TJ' }[lang];
    const expected = at.toLocaleDateString(locale, { day: 'numeric', month: 'short' });
    const got = shortTrackTime(at.getTime(), NOW, lang);
    expect(got).toBe(expected);
    expect(got).toContain(String(at.getDate()));
    expect(got).not.toMatch(/\d{1,2}:\d{2}/);
  });

  it('treats the day before as older even when it is less than 24 hours ago', () => {
    const now = new Date(2026, 10, 30, 0, 10, 0).getTime();
    const at = new Date(2026, 10, 29, 23, 50, 0);
    expect(shortTrackTime(at.getTime(), now, 'en')).toBe(
      at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }),
    );
  });

  it('gives an empty string for an invalid timestamp', () => {
    expect(shortTrackTime(Number.NaN, NOW, 'en')).toBe('');
    expect(shortTrackTime(Number.POSITIVE_INFINITY, NOW, 'en')).toBe('');
    expect(shortTrackTime(8.64e15 + 1, NOW, 'ru')).toBe('');
  });
});
