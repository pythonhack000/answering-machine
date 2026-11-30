// Requirements 4.7, 4.8, 4.9, 4.10, 4.13, 5.2, 5.3, 5.4, 5.5, 5.12, 9.6, 9.7, 9.8, 9.9: the Slip.
//
// The module under test is `src/web/deck/dom/slip-view.ts` (task D53). This file fixes its
// contract:
//
//   createSlipView({ root, lang, clipboard, onMarkRead, onBlock, onHaunt }) -> { render(model) }
//
// - `root` is the element the Slip owns. `render(model)` replaces everything inside it and
//   sets `aria-live="polite"` on it (4.13).
// - `model` is `{ trackId, slip, lines, page, source, live, hauntEnabled, hauntCounterText }`.
//   `slip` is the `SlipView` from `buildSlipView`. The DOM layer decides nothing: it draws
//   the actions the SlipView lists and no others (DD2). `lines` is `TrackDetail.lines`.
//   `source` is `'owner'` when the owner selected the Track and `'automatic'` for a refresh.
//   `live` is `TrackDetail.live`. `hauntCounterText` is the formatted counter text, built by
//   the shell from its monotonic clock.
// - `clipboard` is `{ writeText(text) }` or `null` when the browser has none.
// - `onMarkRead()`, `onBlock()` and `onHaunt('start' | 'stop')` are the owner's taps.
// - The transcript is closed when a different `trackId` is rendered, and keeps its state when
//   the same `trackId` is rendered again.
//
// Selectors used here:
//   heading            [data-role="heading"]  (tabindex="-1", takes focus for an owner selection)
//   from / phone / language / message / reason   [data-role="from|phone|language|message|reason"]
//   ticks              [data-role="tick"] with [data-role="tick-label"] and [data-role="tick-state"]
//   transcript note    [data-role="transcript-note"]
//   transcript toggle  button[data-action="transcript"]  (carries aria-expanded)
//   transcript         [data-role="transcript"] with [data-role="line"][data-speaker="caller|machine"]
//   stamp              [data-role="stamp"]
//   Call back          a[data-action="call_back"], number text in [data-role="callback-number"]
//   Copy number        button[data-action="copy"]
//   Mark as read       button[data-action="mark_read"]
//   Block this caller  button[data-action="block"]
//   status line        [data-role="status"]  (copy confirmation and clipboard fallback)
//   Haunt keys         button[data-action="haunt_start"], button[data-action="haunt_stop"]
//   Haunt pending      [data-role="haunt-pending"]
//   Haunt counter      [data-role="haunt-counter"]
//   Haunt total        [data-role="haunt-total"], flag [data-role="haunt-claimed-real"]
//
// jsdom runs the DOM. All data is invented.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderSay } from '../../../../src/shared/i18n/index';
import { t } from '../../../../src/shared/i18n/index';
import type { I18nKey } from '../../../../src/shared/i18n/index';
import { asE164 } from '../../../../src/core/phone/e164';
import type { Brief, LiveInfo, PhoneStatus } from '../../../../src/web/deck/api/types';
import type { TranscriptLine } from '../../../../src/shared/api';
import { createSlipView } from '../../../../src/web/deck/dom/slip-view';
import { buildSlipView } from '../../../../src/web/deck/view/slip';
import type { SlipView } from '../../../../src/web/deck/view/slip';

const NUMBER = '+992900000000';

// `PhoneStatus.e164` is the branded `E164`, so the test number goes through the core
// validator like production data. `asE164` returns null for a bad string. If the fixture
// ever stops being valid, fail loudly here instead of casting.
const CONFIRMED_NUMBER = asE164(NUMBER);
if (CONFIRMED_NUMBER === null) {
  throw new Error(`test fixture ${NUMBER} is not a valid E.164 number`);
}
const CONFIRMED: PhoneStatus = { status: 'confirmed', e164: CONFIRMED_NUMBER };

function lookup(key: I18nKey, vars?: Readonly<Record<string, string | number>>): string {
  let out = t('en', key);
  for (const [name, value] of Object.entries(vars ?? {})) {
    out = out.split(`{${name}}`).join(String(value));
  }
  return out;
}

function brief(over: Partial<Brief> = {}): Brief {
  return {
    kind: 'REAL',
    confidence: 0.9,
    reason: 'Asked about the listing.',
    reasonKey: null,
    summary: 'Saw the listing and asked about the mileage.',
    callerName: 'Aziz',
    phone: CONFIRMED,
    callerLang: 'en',
    ownerLang: 'en',
    ticks: ['please_call'],
    urgent: false,
    callbackAllowed: true,
    doNotCallBack: false,
    phoneTappable: false,
    reasonFirst: false,
    transcriptMarker: null,
    haunted: false,
    hauntMs: null,
    claimedRealWhileHaunted: false,
    transcript: 'Caller: hello',
    ...over,
  };
}

function slipOf(over: Partial<Brief> = {}): SlipView {
  return buildSlipView(brief(over), 'en', lookup);
}

interface ModelState {
  trackId: string;
  slip: SlipView;
  lines: readonly TranscriptLine[];
  page: 'default' | 'page100';
  source: 'owner' | 'automatic';
  live: LiveInfo | null;
  hauntEnabled: boolean;
  hauntCounterText: string;
}

function modelOf(over: Partial<ModelState> = {}): ModelState {
  return {
    trackId: 'trk-1',
    slip: slipOf(),
    lines: [],
    page: 'default',
    source: 'automatic',
    live: null,
    hauntEnabled: true,
    hauntCounterText: '',
    ...over,
  };
}

function liveOf(over: Partial<LiveInfo> = {}): LiveInfo {
  return {
    phase: 'screening',
    hauntStartedAtMs: null,
    hauntMs: 0,
    serverNowMs: 1_700_000_000_000,
    pendingOwnerCommand: null,
    ...over,
  };
}

type Clipboard = { writeText: (text: string) => Promise<void> } | null;

function setup(clipboard: Clipboard = { writeText: () => Promise.resolve() }) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const onMarkRead = vi.fn<() => void>();
  const onBlock = vi.fn<() => void>();
  const onHaunt = vi.fn<(action: 'start' | 'stop') => void>();
  const slip = createSlipView({ root, lang: 'en', clipboard, onMarkRead, onBlock, onHaunt });
  return { root, slip, onMarkRead, onBlock, onHaunt };
}

function q(root: ParentNode, selector: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(selector);
}

function all(root: ParentNode, selector: string): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(selector));
}

function text(el: Element | null | undefined): string {
  return el?.textContent ?? '';
}

afterEach(() => {
  vi.useRealTimers();
  window.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

describe('Slip: caller text is written as text (4.9)', () => {
  const MARKUP = '<img src=x onerror=alert(1)><b>bold</b> & "quoted"';

  it('keeps markup in the message, reason and From line as text', () => {
    const h = setup();
    const slip = slipOf({ summary: MARKUP, reason: MARKUP, callerName: MARKUP });
    h.slip.render(modelOf({ slip }));
    expect(text(q(h.root, '[data-role="message"]'))).toBe(MARKUP);
    expect(text(q(h.root, '[data-role="reason"]'))).toBe(MARKUP);
    expect(text(q(h.root, '[data-role="from"]'))).toContain(MARKUP);
    expect(h.root.querySelector('img')).toBeNull();
    expect(h.root.querySelector('b')).toBeNull();
  });

  it('keeps markup in transcript lines as text', () => {
    const h = setup();
    const lines: TranscriptLine[] = [{ role: 'caller', text: MARKUP, atMs: 1 }];
    h.slip.render(modelOf({ lines }));
    q(h.root, 'button[data-action="transcript"]')?.click();
    expect(text(q(h.root, '[data-role="line"]'))).toContain(MARKUP);
    expect(h.root.querySelector('img')).toBeNull();
    expect(h.root.querySelector('b')).toBeNull();
  });
});

describe('Slip: no anchor or tel: for text in the message (4.10)', () => {
  const TEXT = 'Call me on +992 90 000 0000 or see https://example.invalid/pay and www.example.invalid';

  it('makes no anchor for a link or number in a SCAM slip', () => {
    const h = setup();
    const slip = slipOf({ kind: 'SCAM', summary: TEXT, reason: TEXT, callerName: TEXT, callbackAllowed: true });
    expect(slip.noLinkify).toBe(true);
    h.slip.render(modelOf({ slip }));
    expect(text(q(h.root, '[data-role="message"]'))).toBe(TEXT);
    expect(h.root.querySelectorAll('a').length).toBe(0);
    expect(h.root.querySelectorAll('[href]').length).toBe(0);
    expect(h.root.innerHTML).not.toContain('tel:');
  });

  it('makes no anchor for text in a transcript line', () => {
    const h = setup();
    const slip = slipOf({ kind: 'SALES' });
    const lines: TranscriptLine[] = [{ role: 'caller', text: TEXT, atMs: 1 }];
    h.slip.render(modelOf({ slip, lines }));
    q(h.root, 'button[data-action="transcript"]')?.click();
    expect(text(q(h.root, '[data-role="line"]'))).toContain(TEXT);
    expect(h.root.querySelectorAll('a').length).toBe(0);
  });

  it('makes only the Call back anchor on a REAL slip, never one for message text', () => {
    const h = setup();
    const slip = slipOf({ summary: TEXT });
    h.slip.render(modelOf({ slip }));
    const anchors = all(h.root, 'a');
    expect(anchors.length).toBe(1);
    expect(anchors[0]?.dataset['action']).toBe('call_back');
    expect(anchors[0]?.getAttribute('href')).toBe(`tel:${NUMBER}`);
    expect(q(h.root, '[data-role="message"]')?.querySelector('a')).toBeNull();
  });
});

describe('Slip: Call back and Copy number only when the SlipView lists them (5.2, 5.5, 5.12)', () => {
  it('shows both for a REAL slip with a confirmed number', () => {
    const h = setup();
    h.slip.render(modelOf());
    const call = q(h.root, 'a[data-action="call_back"]');
    expect(call).not.toBeNull();
    expect(call?.getAttribute('href')).toBe(`tel:${NUMBER}`);
    expect(text(call)).toContain(t('en', 'deck_call_back'));
    expect(text(q(call ?? h.root, '[data-role="callback-number"]'))).toBe(NUMBER);
    expect(text(q(h.root, 'button[data-action="copy"]'))).toBe(t('en', 'deck_copy_number'));
  });

  it('shows neither when the SlipView action list is empty, even if telHref is set', () => {
    const h = setup();
    const slip: SlipView = { ...slipOf(), actions: [] };
    expect(slip.telHref).not.toBeNull();
    h.slip.render(modelOf({ slip }));
    expect(q(h.root, 'a[data-action="call_back"]')).toBeNull();
    expect(q(h.root, 'button[data-action="copy"]')).toBeNull();
    expect(h.root.querySelectorAll('[href]').length).toBe(0);
  });

  it('shows neither for REAL when the caller refused a number', () => {
    const h = setup();
    h.slip.render(modelOf({ slip: slipOf({ phone: { status: 'refused' } }) }));
    expect(q(h.root, 'a[data-action="call_back"]')).toBeNull();
    expect(q(h.root, 'button[data-action="copy"]')).toBeNull();
  });

  it('shows neither for SALES, UNCLASSIFIED or SCAM, whatever the flags say', () => {
    for (const kind of ['SALES', 'UNCLASSIFIED', 'SCAM'] as const) {
      const h = setup();
      const slip = slipOf({ kind, callbackAllowed: true, phoneTappable: true, doNotCallBack: false });
      h.slip.render(modelOf({ slip }));
      expect(q(h.root, 'a[data-action="call_back"]')).toBeNull();
      expect(q(h.root, 'button[data-action="copy"]')).toBeNull();
      expect(h.root.innerHTML).not.toContain('tel:');
      document.body.replaceChildren();
    }
  });

  it('shows Mark as read for SALES and calls back the handler', () => {
    const h = setup();
    h.slip.render(modelOf({ slip: slipOf({ kind: 'SALES' }) }));
    const key = q(h.root, 'button[data-action="mark_read"]');
    expect(text(key)).toBe(t('en', 'deck_mark_read'));
    key?.click();
    expect(h.onMarkRead).toHaveBeenCalledTimes(1);
  });

  it('shows Block this caller for SCAM and calls back the handler', () => {
    const h = setup();
    h.slip.render(modelOf({ slip: slipOf({ kind: 'SCAM' }) }));
    const key = q(h.root, 'button[data-action="block"]');
    expect(text(key)).toBe(t('en', 'deck_block_caller'));
    key?.click();
    expect(h.onBlock).toHaveBeenCalledTimes(1);
    expect(q(h.root, 'button[data-action="mark_read"]')).toBeNull();
  });
});

describe('Slip: the stamp (5.5)', () => {
  it('shows "Do not call back" for SCAM', () => {
    const h = setup();
    h.slip.render(modelOf({ slip: slipOf({ kind: 'SCAM' }) }));
    expect(text(q(h.root, '[data-role="stamp"]'))).toBe(t('en', 'deck_stamp'));
  });

  it('shows no stamp for REAL, SALES or UNCLASSIFIED', () => {
    for (const kind of ['REAL', 'SALES', 'UNCLASSIFIED'] as const) {
      const h = setup();
      h.slip.render(modelOf({ slip: slipOf({ kind }) }));
      expect(q(h.root, '[data-role="stamp"]')).toBeNull();
      document.body.replaceChildren();
    }
  });
});

describe('Slip: Copy number and the clipboard fallback (5.3, 5.4)', () => {
  it('writes the E.164 number and shows a confirmation for 3 seconds', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    const h = setup({ writeText });
    h.slip.render(modelOf());
    q(h.root, 'button[data-action="copy"]')?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(writeText).toHaveBeenCalledWith(NUMBER);
    expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_copied'));
    await vi.advanceTimersByTimeAsync(2_900);
    expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_copied'));
    await vi.advanceTimersByTimeAsync(200);
    expect(text(q(h.root, '[data-role="status"]'))).toBe('');
  });

  it('selects the number and shows the fallback line when the write rejects', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.reject(new Error('denied')));
    const h = setup({ writeText });
    h.slip.render(modelOf());
    q(h.root, 'button[data-action="copy"]')?.click();
    await vi.waitFor(() => {
      expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_copy_manual'));
    });
    expect(window.getSelection()?.toString()).toBe(NUMBER);
    expect(text(q(h.root, '[data-role="status"]'))).not.toBe(t('en', 'deck_copied'));
  });

  it('selects the number and shows the fallback line when there is no clipboard', async () => {
    const h = setup(null);
    h.slip.render(modelOf());
    q(h.root, 'button[data-action="copy"]')?.click();
    await vi.waitFor(() => {
      expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_copy_manual'));
    });
    expect(window.getSelection()?.toString()).toBe(NUMBER);
  });

  it('selects the number and shows the fallback line when writeText throws at once', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>(() => {
      throw new Error('blocked');
    });
    const h = setup({ writeText });
    h.slip.render(modelOf());
    q(h.root, 'button[data-action="copy"]')?.click();
    await vi.waitFor(() => {
      expect(text(q(h.root, '[data-role="status"]'))).toBe(t('en', 'deck_copy_manual'));
    });
    expect(window.getSelection()?.toString()).toBe(NUMBER);
  });
});

describe('Slip: transcript toggle and the auto-transcribed note (4.7, 4.8)', () => {
  const LINES: readonly TranscriptLine[] = [
    { role: 'machine', say: { kind: 'template', key: 'ask_who', lang: 'en' }, atMs: 1 },
    { role: 'caller', text: 'This is Aziz about the car.', atMs: 2 },
    { role: 'machine', say: { kind: 'generated', text: 'Which car is it?', lang: 'en' }, atMs: 3 },
  ];

  it('starts closed, with the toggle labelled Show transcript', () => {
    const h = setup();
    h.slip.render(modelOf({ lines: LINES }));
    const toggle = q(h.root, 'button[data-action="transcript"]');
    expect(text(toggle)).toBe(t('en', 'deck_transcript_show'));
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(q(h.root, '[data-role="transcript"]')).toBeNull();
  });

  it('shows the lines in time order, machine lines rendered from their SpeakSpec', () => {
    const h = setup();
    h.slip.render(modelOf({ lines: LINES }));
    const toggle = q(h.root, 'button[data-action="transcript"]');
    toggle?.click();
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(text(toggle)).toBe(t('en', 'deck_transcript_hide'));
    const lines = all(h.root, '[data-role="line"]');
    expect(lines.map((l) => l.dataset['speaker'])).toEqual(['machine', 'caller', 'machine']);
    expect(text(lines[0])).toContain(renderSay(LINES[0] as never, 'en', 'default'));
    expect(text(lines[1])).toContain('This is Aziz about the car.');
    expect(text(lines[2])).toContain('Which car is it?');
  });

  it('sorts lines by time when they arrive out of order', () => {
    const h = setup();
    const shuffled = [LINES[2], LINES[0], LINES[1]] as TranscriptLine[];
    h.slip.render(modelOf({ lines: shuffled }));
    q(h.root, 'button[data-action="transcript"]')?.click();
    expect(all(h.root, '[data-role="line"]').map((l) => l.dataset['speaker'])).toEqual([
      'machine',
      'caller',
      'machine',
    ]);
  });

  it('hides the lines again on a second tap', () => {
    const h = setup();
    h.slip.render(modelOf({ lines: LINES }));
    const toggle = q(h.root, 'button[data-action="transcript"]');
    toggle?.click();
    toggle?.click();
    expect(q(h.root, '[data-role="transcript"]')).toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps the transcript open on a refresh of the same track and closes it for another', () => {
    const h = setup();
    h.slip.render(modelOf({ lines: LINES }));
    q(h.root, 'button[data-action="transcript"]')?.click();
    h.slip.render(modelOf({ lines: LINES }));
    expect(q(h.root, '[data-role="transcript"]')).not.toBeNull();
    h.slip.render(modelOf({ trackId: 'trk-2', lines: LINES }));
    expect(q(h.root, '[data-role="transcript"]')).toBeNull();
  });

  it('shows the auto-transcribed note in the owner language when the marker is set', () => {
    const h = setup();
    const slip = slipOf({ transcriptMarker: 'auto_transcribed_check_wording' });
    h.slip.render(modelOf({ slip, lines: LINES }));
    expect(text(q(h.root, '[data-role="transcript-note"]'))).toBe(t('en', 'deck_transcript_marker'));
  });

  it('shows no note when there is no marker', () => {
    const h = setup();
    h.slip.render(modelOf({ lines: LINES }));
    expect(q(h.root, '[data-role="transcript-note"]')).toBeNull();
  });

  it('shows a transcript toggle that works for an UNCLASSIFIED slip', () => {
    const h = setup();
    const slip = slipOf({ kind: 'UNCLASSIFIED', reason: null, reasonKey: 'could_not_classify', summary: null });
    h.slip.render(modelOf({ slip, lines: LINES }));
    expect(text(q(h.root, '[data-role="reason"]'))).toBe(t('en', 'deck_could_not_classify'));
    q(h.root, 'button[data-action="transcript"]')?.click();
    expect(all(h.root, '[data-role="line"]').length).toBe(3);
  });
});

describe('Slip: fields and ticks (4.3, 4.12 as drawn)', () => {
  it('draws From, Phone, Language and the message from the SlipView', () => {
    const h = setup();
    const slip = slipOf({ callerLang: 'ru' });
    h.slip.render(modelOf({ slip }));
    expect(text(q(h.root, '[data-role="from"]'))).toContain('Aziz');
    expect(text(q(h.root, '[data-role="phone"]'))).toBe(slip.phoneText);
    expect(text(q(h.root, '[data-role="language"]'))).toBe('Russian, brief in English');
    expect(text(q(h.root, '[data-role="message"]'))).toBe(slip.message);
  });

  it('shows the four ticks with a state in words, not by shape alone', () => {
    const h = setup();
    h.slip.render(modelOf({ slip: slipOf({ ticks: ['please_call'], urgent: true }) }));
    const ticks = all(h.root, '[data-role="tick"]');
    expect(ticks.map((el) => text(q(el, '[data-role="tick-label"]')))).toEqual([
      t('en', 'deck_tick_please_call'),
      t('en', 'deck_tick_will_call_again'),
      t('en', 'deck_tick_wants_to_meet'),
      t('en', 'deck_tick_urgent'),
    ]);
    expect(ticks.map((el) => text(q(el, '[data-role="tick-state"]')))).toEqual([
      t('en', 'deck_tick_on'),
      t('en', 'deck_tick_off'),
      t('en', 'deck_tick_off'),
      t('en', 'deck_tick_on'),
    ]);
  });
});

describe('Slip: Haunt keys and counter (9.6 to 9.9)', () => {
  it('shows "Haunt this caller" for a screening live call and sends start', () => {
    const h = setup();
    h.slip.render(modelOf({ live: liveOf({ phase: 'screening' }) }));
    const key = q(h.root, 'button[data-action="haunt_start"]');
    expect(text(key)).toBe(t('en', 'deck_haunt_start'));
    expect(q(h.root, 'button[data-action="haunt_stop"]')).toBeNull();
    key?.click();
    expect(h.onHaunt).toHaveBeenCalledWith('start');
  });

  it('hides "Haunt this caller" when Haunt is not allowed in settings (9.16)', () => {
    const h = setup();
    h.slip.render(modelOf({ live: liveOf({ phase: 'screening' }), hauntEnabled: false }));
    expect(q(h.root, 'button[data-action="haunt_start"]')).toBeNull();
  });

  it('shows "Haunt requested" in place of the key while the command is pending', () => {
    const h = setup();
    h.slip.render(modelOf({ live: liveOf({ phase: 'screening', pendingOwnerCommand: 'haunt' }) }));
    expect(text(q(h.root, '[data-role="haunt-pending"]'))).toBe(t('en', 'deck_haunt_requested'));
    expect(q(h.root, 'button[data-action="haunt_start"]')).toBeNull();
  });

  it('shows the counter and "Stop haunting" while the phase is haunt', () => {
    const h = setup();
    const counter = "You wasted 6:12 of a scammer's time";
    h.slip.render(modelOf({ live: liveOf({ phase: 'haunt', hauntMs: 372_000 }), hauntCounterText: counter }));
    expect(text(q(h.root, '[data-role="haunt-counter"]'))).toBe(counter);
    const key = q(h.root, 'button[data-action="haunt_stop"]');
    expect(text(key)).toBe(t('en', 'deck_haunt_stop'));
    expect(q(h.root, 'button[data-action="haunt_start"]')).toBeNull();
    key?.click();
    expect(h.onHaunt).toHaveBeenCalledWith('stop');
  });

  it('shows "Stop requested" in place of the stop key while the command is pending', () => {
    const h = setup();
    h.slip.render(
      modelOf({ live: liveOf({ phase: 'haunt', pendingOwnerCommand: 'stop' }), hauntCounterText: '0:10' }),
    );
    expect(text(q(h.root, '[data-role="haunt-pending"]'))).toBe(t('en', 'deck_haunt_stop_requested'));
    expect(q(h.root, 'button[data-action="haunt_stop"]')).toBeNull();
  });

  it('shows no Haunt key and no counter when the track is not live', () => {
    const h = setup();
    h.slip.render(modelOf({ live: null }));
    expect(q(h.root, 'button[data-action="haunt_start"]')).toBeNull();
    expect(q(h.root, 'button[data-action="haunt_stop"]')).toBeNull();
    expect(q(h.root, '[data-role="haunt-counter"]')).toBeNull();
    expect(q(h.root, '[data-role="haunt-pending"]')).toBeNull();
  });

  it('shows the final total and the claimed-real flag on a haunted slip', () => {
    const h = setup();
    const slip = slipOf({ kind: 'SCAM', haunted: true, hauntMs: 372_000, claimedRealWhileHaunted: true });
    h.slip.render(modelOf({ slip }));
    expect(text(q(h.root, '[data-role="haunt-total"]'))).toBe(slip.haunt?.totalText);
    expect(text(q(h.root, '[data-role="haunt-total"]'))).toContain('6:12');
    expect(text(q(h.root, '[data-role="haunt-claimed-real"]'))).toBe(t('en', 'deck_haunt_claimed_real'));
  });

  it('shows the total without the flag when the caller did not claim to be real', () => {
    const h = setup();
    const slip = slipOf({ kind: 'SCAM', haunted: true, hauntMs: 60_000 });
    h.slip.render(modelOf({ slip }));
    expect(q(h.root, '[data-role="haunt-total"]')).not.toBeNull();
    expect(q(h.root, '[data-role="haunt-claimed-real"]')).toBeNull();
  });

  it('shows no Haunt line on a slip that was not haunted', () => {
    const h = setup();
    h.slip.render(modelOf());
    expect(q(h.root, '[data-role="haunt-total"]')).toBeNull();
  });
});

describe('Slip: aria-live and focus (4.13)', () => {
  it('sets aria-live="polite" on the Slip root', () => {
    const h = setup();
    h.slip.render(modelOf());
    expect(h.root.getAttribute('aria-live')).toBe('polite');
  });

  it('draws the heading with the Slip title and keeps it out of the tab order', () => {
    const h = setup();
    h.slip.render(modelOf());
    const heading = q(h.root, '[data-role="heading"]');
    expect(text(heading)).toBe(t('en', 'deck_slip_title'));
    expect(heading?.getAttribute('tabindex')).toBe('-1');
  });

  it('moves focus to the heading when the owner selected the track', () => {
    const h = setup();
    h.slip.render(modelOf({ source: 'owner' }));
    expect(document.activeElement).toBe(q(h.root, '[data-role="heading"]'));
  });

  it('does not move focus on an automatic refresh', () => {
    const h = setup();
    const other = document.createElement('button');
    document.body.appendChild(other);
    other.focus();
    h.slip.render(modelOf({ source: 'automatic' }));
    expect(document.activeElement).toBe(other);
  });

  it('replaces the previous slip and leaves nothing stale behind', () => {
    const h = setup();
    h.slip.render(modelOf({ slip: slipOf({ kind: 'SCAM' }) }));
    h.slip.render(modelOf({ trackId: 'trk-2', slip: slipOf({ kind: 'SALES' }) }));
    expect(q(h.root, '[data-role="stamp"]')).toBeNull();
    expect(q(h.root, 'button[data-action="block"]')).toBeNull();
    expect(all(h.root, '[data-role="heading"]').length).toBe(1);
  });
});

describe('Slip: field labels (regression: all three labels once read From)', () => {
  it('labels the rows From, Phone and Language in English, each once', () => {
    const h = setup();
    h.slip.render(modelOf());
    const labels = all(h.root, 'dl dt').map((dt) => text(dt));
    expect(labels).toEqual(['From', 'Phone', 'Language']);
    for (const label of ['From', 'Phone', 'Language']) {
      expect(labels.filter((l) => l === label).length).toBe(1);
    }
  });
});

describe('Slip: Close button and Escape', () => {
  function setupWithClose() {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const onClose = vi.fn<() => void>();
    const slip = createSlipView({
      root,
      lang: 'en',
      clipboard: null,
      onMarkRead: vi.fn<() => void>(),
      onBlock: vi.fn<() => void>(),
      onHaunt: vi.fn<(action: 'start' | 'stop') => void>(),
      onClose,
    });
    slip.render(modelOf());
    return { root, onClose };
  }

  it('calls onClose when the Close button is clicked', () => {
    const h = setupWithClose();
    const close = q(h.root, 'button[data-action="close"]');
    expect(close).not.toBeNull();
    close?.click();
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when Escape is pressed inside the slip', () => {
    const h = setupWithClose();
    const heading = q(h.root, '[data-role="heading"]');
    heading?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it('does not call onClose for other keys', () => {
    const h = setupWithClose();
    q(h.root, '[data-role="heading"]')?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    expect(h.onClose).not.toHaveBeenCalled();
  });
});
