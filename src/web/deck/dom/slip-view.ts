// The Slip (Requirements 4.1, 4.7 to 4.10, 4.13, 5.2 to 5.5, 9.6 to 9.9).
//
// It draws a `SlipView` and decides nothing: the actions come from `slip.actions` and no
// others (DD2), and the Haunt keys come from `live` and `hauntEnabled`. All caller-derived
// text goes through `setText`, so markup stays text. The only anchor is the Call back link
// built from the SlipView's own action, so a link or number in caller text is never made
// tappable (4.10). `render` replaces everything in the root.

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
}

export interface SlipViewDeps {
  readonly root: HTMLElement;
  readonly lang: Lang;
  readonly clipboard: SlipClipboard | null;
  readonly onMarkRead: () => void;
  readonly onBlock: () => void;
  readonly onHaunt: (action: 'start' | 'stop') => void;
}

export interface SlipViewDom {
  render(model: SlipModel): void;
}

// How long "Copied" stays on the status line.
const COPIED_MS = 3_000;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  role: string | null,
  value: string | null,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (role !== null) node.dataset['role'] = role;
  if (value !== null) setText(node, value);
  return node;
}

function button(action: string, label: string, onClick: () => void): HTMLButtonElement {
  const key = el('button', null, label);
  key.type = 'button';
  key.dataset['action'] = action;
  key.addEventListener('click', onClick);
  return key;
}

export function createSlipView(deps: SlipViewDeps): SlipViewDom {
  const { root, lang, clipboard, onMarkRead, onBlock, onHaunt } = deps;
  const text = (key: I18nKey): string => t(lang, key);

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
      target = el('span', 'copy-number', number);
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

  function field(labelKey: I18nKey, role: string, value: string): HTMLElement {
    const row = el('p', null, null);
    row.append(el('span', null, text(labelKey)), ' ', el('span', role, value));
    return row;
  }

  function ticks(slip: SlipView): HTMLElement {
    const list = el('ul', null, null);
    for (const tick of slip.ticks) {
      const item = el('li', 'tick', null);
      item.dataset['on'] = tick.on ? 'true' : 'false';
      item.append(
        el('span', 'tick-label', text(tick.labelKey)),
        ' ',
        el('span', 'tick-state', text(tick.on ? 'deck_tick_on' : 'deck_tick_off')),
      );
      list.append(item);
    }
    return list;
  }

  function lineNode(line: TranscriptLine, page: PageId): HTMLElement | null {
    const caller = line.role === 'caller';
    const body = caller ? line.text : renderSay(line.say, lang, page);
    if (body === '') return null;
    const row = el('p', 'line', null);
    row.dataset['speaker'] = caller ? 'caller' : 'machine';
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
      wrap.append(el('p', 'transcript-note', model.slip.transcriptNote));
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
      const list = el('div', 'transcript', null);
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
    const box = el('div', 'actions', null);
    for (const action of slip.actions) {
      if (action.kind === 'call_back') {
        const link = document.createElement('a');
        link.dataset['action'] = 'call_back';
        link.setAttribute('href', action.href);
        link.append(`${text('deck_call_back')} `, el('span', 'callback-number', action.numberText));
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

  function haunt(model: SlipModel): HTMLElement[] {
    const out: HTMLElement[] = [];
    const live = model.live;
    if (live !== null) {
      if (live.phase === 'haunt') {
        out.push(el('p', 'haunt-counter', model.hauntCounterText));
        out.push(
          live.pendingOwnerCommand === 'stop'
            ? el('p', 'haunt-pending', text('deck_haunt_stop_requested'))
            : button('haunt_stop', text('deck_haunt_stop'), () => {
                onHaunt('stop');
              }),
        );
      } else if (live.pendingOwnerCommand === 'haunt') {
        out.push(el('p', 'haunt-pending', text('deck_haunt_requested')));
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
      out.push(el('p', 'haunt-total', done.totalText));
      if (done.claimedRealWhileHaunted) {
        out.push(el('p', 'haunt-claimed-real', text('deck_haunt_claimed_real')));
      }
    }
    return out;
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

    const from = slip.fromHeard ? `${slip.from} (${text('deck_heard_name')})` : slip.from;
    const reason = slip.reasonLine === null ? null : field('deck_slip_reason', 'reason', slip.reasonLine);
    const message = el('p', 'message', slip.message);

    statusEl = el('p', 'status', statusText);

    const parts: HTMLElement[] = [heading];
    if (slip.dangerState === 'scam') parts.push(el('p', 'stamp', text('deck_stamp')));
    // A SCAM slip leads with the reason (5.x), so it comes before the message.
    if (reason !== null && slip.reasonFirst) parts.push(reason);
    parts.push(
      field('deck_slip_from', 'from', from),
      field('deck_slip_phone', 'phone', slip.phoneText),
      field('deck_slip_language', 'language', slip.languageText),
      message,
    );
    if (reason !== null && !slip.reasonFirst) parts.push(reason);
    parts.push(ticks(slip), transcript(model), actions(slip), statusEl, ...haunt(model));

    root.replaceChildren(...parts);
    root.setAttribute('aria-live', 'polite');
    focusSlipHeading(heading, model.source);
  }

  return { render };
}
