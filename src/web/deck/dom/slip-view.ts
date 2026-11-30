// The Slip (Requirements 4.1, 4.7 to 4.10, 4.13, 5.2 to 5.5, 9.6 to 9.9).
//
// It draws a `SlipView` and decides nothing: the actions come from `slip.actions` and no
// others (DD2), and the Haunt keys come from `live` and `hauntEnabled`. All caller-derived
// text goes through `setText`, so markup stays text. The only anchor is the Call back link
// built from the SlipView's own action, so a link or number in caller text is never made
// tappable (4.10). `render` replaces everything in the root.
//
// Markup and class names follow docs/design/deck.html and src/web/deck/styles/slip.css:
// `section.slip` > `.ghosts`, `h2`, `.reason`, `dl`, `.slip__message`, `.ticks`,
// `.slip__actions`, `.stamp`. The `data-role` and `data-action` hooks stay for tests and
// for the shell; the classes are what the stylesheets select.

import { renderSay, t } from '../../../shared/i18n/index';
import type { I18nKey } from '../../../shared/i18n/index';
import type { PageId } from '../../../shared/pages';
import type { LiveInfo, TranscriptLine } from '../../../shared/api';
import type { Lang } from '../api/types';
import type { SlipView } from '../view/slip';
import { focusSlipHeading } from './focus';
import type { SelectionSource } from './focus';
import { setText } from './render-text';

export interface SlipClipboard {
  writeText(text: string): Promise<void>;
}

export interface SlipModel {
  readonly trackId: string;
  readonly slip: SlipView;
  readonly lines: readonly TranscriptLine[];
  readonly page: PageId;
  readonly source: SelectionSource;
  readonly live: LiveInfo | null;
  readonly hauntEnabled: boolean;
  readonly hauntCounterText: string;
  // Number of earlier tracks from the same device, 0 to 5. Drives the blurred ghost copies
  // behind a SCAM slip (`.ghosts[data-count]`). Absent means none.
  readonly ghostCount?: number;
}

export interface SlipViewDeps {
  readonly root: HTMLElement;
  readonly lang: Lang;
  readonly clipboard: SlipClipboard | null;
  readonly onMarkRead: () => void;
  readonly onBlock: () => void;
  readonly onHaunt: (action: 'start' | 'stop') => void;
  // Called by the Close control and by Escape inside the slip. Optional so the shell and
  // existing callers keep compiling until the shell passes it; without it, no Close
  // control is drawn.
  readonly onClose?: () => void;
}

export interface SlipViewDom {
  render(model: SlipModel): void;
}

// How long "Copied" stays on the status line.
const COPIED_MS = 3_000;
const MAX_GHOSTS = 5;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  role: string | null,
  value: string | null,
  className: string | null = null,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (role !== null) node.dataset['role'] = role;
  if (className !== null) node.className = className;
  if (value !== null) setText(node, value);
  return node;
}

function button(action: string, label: string, onClick: () => void): HTMLButtonElement {
  const key = el('button', null, label, 'btn btn--ghost');
  key.type = 'button';
  key.dataset['action'] = action;
  key.addEventListener('click', onClick);
  return key;
}

export function createSlipView(deps: SlipViewDeps): SlipViewDom {
  const { root, lang, clipboard, onMarkRead, onBlock, onHaunt, onClose } = deps;
  const text = (key: I18nKey): string => t(lang, key);

  // `root` survives every render, so one listener covers Escape for the slip's lifetime.
  if (onClose !== undefined) {
    root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    });
  }

  // No `deck_slip_close` key exists yet, so the label is fixed: a visible x with an
  // English aria-label. TODO: move both into the i18n table (en, ru, tg) and use the key.
  function closeControl(close: () => void): HTMLButtonElement {
    const key = el('button', 'close', '×', 'btn btn--ghost slip__close');
    key.type = 'button';
    key.dataset['action'] = 'close';
    key.setAttribute('aria-label', 'Close');
    key.addEventListener('click', close);
    return key;
  }

  // State that outlives one render: the transcript stays open for the same track, and the
  // status line keeps its text through an automatic refresh.
  let openTrackId: string | null = null;
  let transcriptOpen = false;
  let statusText = '';
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  let statusEl: HTMLElement | null = null;

  function setStatus(value: string, clearAfterMs: number | null): void {
    if (statusTimer !== undefined) clearTimeout(statusTimer);
    statusTimer = undefined;
    statusText = value;
    if (statusEl !== null) setText(statusEl, value);
    if (clearAfterMs !== null) {
      statusTimer = setTimeout(() => {
        statusTimer = undefined;
        statusText = '';
        if (statusEl !== null) setText(statusEl, '');
      }, clearAfterMs);
    }
  }

  function selectNode(node: HTMLElement): void {
    const selection = window.getSelection();
    if (selection === null) return;
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
  }

  // Selects the number so the owner can copy it by hand (5.4).
  function showManualFallback(number: string): void {
    let target = root.querySelector<HTMLElement>('[data-role="callback-number"]');
    if (target === null) {
      target = el('span', 'copy-number', number, 'btn__number');
      root.querySelector('[data-role="actions"]')?.append(target);
    }
    selectNode(target);
    setStatus(text('deck_copy_manual'), null);
  }

  function copyNumber(number: string): void {
    if (clipboard === null) {
      showManualFallback(number);
      return;
    }
    let pending: Promise<void>;
    try {
      pending = Promise.resolve(clipboard.writeText(number));
    } catch {
      showManualFallback(number);
      return;
    }
    pending.then(
      () => {
        setStatus(text('deck_copied'), COPIED_MS);
      },
      () => {
        showManualFallback(number);
      },
    );
  }

  // From, Phone and Language are a definition list, as in the design reference.
  function fields(slip: SlipView): HTMLElement {
    const list = el('dl', null, null);
    const from = slip.fromHeard ? `${slip.from} (${text('deck_heard_name')})` : slip.from;
    const rows: ReadonlyArray<readonly [I18nKey, string, string, string | null]> = [
      ['deck_slip_from', 'from', from, slip.fromHeard ? 'slip__heard' : null],
      ['deck_slip_phone', 'phone', slip.phoneText, null],
      ['deck_slip_language', 'language', slip.languageText, null],
    ];
    for (const [labelKey, role, value, className] of rows) {
      list.append(el('dt', null, text(labelKey)), el('dd', role, value, className));
    }
    return list;
  }

  // Each tick is a span: `.ticks > span::before` draws the box, `.on` fills it. The state
  // is also in words for assistive technology, so it never rests on the glyph alone.
  function ticks(slip: SlipView): HTMLElement {
    const list = el('div', null, null, 'ticks');
    for (const tick of slip.ticks) {
      const item = el('span', 'tick', null, tick.on ? 'on' : null);
      item.dataset['on'] = tick.on ? 'true' : 'false';
      item.append(
        el('span', 'tick-label', text(tick.labelKey)),
        ' ',
        el('span', 'tick-state', text(tick.on ? 'deck_tick_on' : 'deck_tick_off'), 'sr-only'),
      );
      list.append(item);
    }
    return list;
  }

  function lineNode(line: TranscriptLine, page: PageId): HTMLElement | null {
    const caller = line.role === 'caller';
    const body = caller ? line.text : renderSay(line.say, lang, page);
    if (body === '') return null;
    const row = el('p', 'line', null, 'transcript__line');
    row.dataset['speaker'] = caller ? 'caller' : 'machine';
    row.dataset['side'] = caller ? 'caller' : 'machine';
    row.append(
      el('span', 'speaker', text(caller ? 'deck_transcript_caller' : 'deck_transcript_machine')),
      ' ',
      el('span', 'line-text', body),
    );
    return row;
  }

  function transcript(model: SlipModel): HTMLElement {
    const wrap = el('div', 'transcript-wrap', null);
    if (model.slip.transcriptNote !== null) {
      wrap.append(el('p', 'transcript-note', model.slip.transcriptNote, 'slip__note'));
    }
    const toggle = button('transcript', '', () => {
      transcriptOpen = !transcriptOpen;
      paint();
    });
    const body = el('div', 'transcript-body', null);
    wrap.append(toggle, body);

    function paint(): void {
      setText(toggle, text(transcriptOpen ? 'deck_transcript_hide' : 'deck_transcript_show'));
      toggle.setAttribute('aria-expanded', transcriptOpen ? 'true' : 'false');
      if (!transcriptOpen) {
        body.replaceChildren();
        return;
      }
      const list = el('div', 'transcript', null, 'transcript');
      const sorted = [...model.lines].sort((a, b) => a.atMs - b.atMs);
      for (const line of sorted) {
        const node = lineNode(line, model.page);
        if (node !== null) list.append(node);
      }
      body.replaceChildren(list);
    }
    paint();
    return wrap;
  }

  function actions(slip: SlipView): HTMLElement {
    const box = el('div', 'actions', null, 'slip__actions');
    for (const action of slip.actions) {
      if (action.kind === 'call_back') {
        const link = el('a', null, null, 'btn btn--call');
        link.dataset['action'] = 'call_back';
        link.setAttribute('href', action.href);
        link.append(`${text('deck_call_back')} `, el('span', 'callback-number', action.numberText, 'btn__number'));
        box.append(link);
      } else if (action.kind === 'copy_number') {
        box.append(button('copy', text('deck_copy_number'), () => {
          copyNumber(action.number);
        }));
      } else if (action.kind === 'mark_read') {
        box.append(button('mark_read', text('deck_mark_read'), onMarkRead));
      } else {
        box.append(button('block', text('deck_block_caller'), onBlock));
      }
    }
    return box;
  }

  // The dashed Haunt box. It is drawn only when there is something to show in it.
  function haunt(model: SlipModel): HTMLElement | null {
    const out: HTMLElement[] = [];
    const live = model.live;
    if (live !== null) {
      if (live.phase === 'haunt') {
        out.push(el('p', 'haunt-counter', model.hauntCounterText, 'haunt__counter'));
        out.push(
          live.pendingOwnerCommand === 'stop'
            ? el('p', 'haunt-pending', text('deck_haunt_stop_requested'), 'haunt__status')
            : button('haunt_stop', text('deck_haunt_stop'), () => {
                onHaunt('stop');
              }),
        );
      } else if (live.pendingOwnerCommand === 'haunt') {
        out.push(el('p', 'haunt-pending', text('deck_haunt_requested'), 'haunt__status'));
      } else if (model.hauntEnabled) {
        out.push(
          button('haunt_start', text('deck_haunt_start'), () => {
            onHaunt('start');
          }),
        );
      }
    }
    const done = model.slip.haunt;
    if (done !== null) {
      out.push(el('p', 'haunt-total', done.totalText, 'haunt__status'));
      if (done.claimedRealWhileHaunted) {
        out.push(el('p', 'haunt-claimed-real', text('deck_haunt_claimed_real'), 'haunt__flag'));
      }
    }
    if (out.length === 0) return null;
    const box = el('div', 'haunt', null, 'haunt');
    box.append(...out);
    return box;
  }

  function ghosts(count: number | undefined): HTMLElement {
    const safe = Math.min(Math.max(Math.trunc(count ?? 0), 0), MAX_GHOSTS);
    const layer = el('div', 'ghosts', null, 'ghosts');
    layer.setAttribute('aria-hidden', 'true');
    layer.dataset['count'] = String(Number.isFinite(safe) ? safe : 0);
    return layer;
  }

  function render(model: SlipModel): void {
    if (model.trackId !== openTrackId) {
      openTrackId = model.trackId;
      transcriptOpen = false;
      setStatus('', null);
    }
    const { slip } = model;

    const heading = el('h2', 'heading', text('deck_slip_title'));
    heading.setAttribute('tabindex', '-1');

    // The reason box keeps only the reason text, so it stays a plain black-on-white line.
    const reason = slip.reasonLine === null ? null : el('p', 'reason', slip.reasonLine, 'reason');
    const message = el('p', 'message', slip.message, 'slip__message');

    statusEl = el('p', 'status', statusText, 'slip__status');

    const scam = slip.dangerState === 'scam';
    const parts: HTMLElement[] = [ghosts(model.ghostCount)];
    if (onClose !== undefined) parts.push(closeControl(onClose));
    parts.push(heading);
    // A SCAM slip leads with the reason (5.x), so it comes before the message.
    if (reason !== null && slip.reasonFirst) parts.push(reason);
    parts.push(fields(slip), message);
    if (reason !== null && !slip.reasonFirst) parts.push(reason);
    parts.push(ticks(slip), transcript(model), actions(slip), statusEl);
    const hauntBox = haunt(model);
    if (hauntBox !== null) parts.push(hauntBox);
    if (scam) {
      const stamp = el('div', 'stamp', text('deck_stamp'), 'stamp');
      // The stamp is decorative; the same words are read from the screen-reader line.
      stamp.setAttribute('aria-hidden', 'true');
      parts.push(stamp, el('p', null, text('deck_stamp'), 'sr-only'));
    }

    root.classList.add('slip');
    root.replaceChildren(...parts);
    root.setAttribute('aria-live', 'polite');
    focusSlipHeading(heading, model.source);
  }

  return { render };
}
