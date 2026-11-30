// P91: the two polite live regions (US-08.6, US-21.3). Tests only; src/call/ui/announce.ts (P92)
// makes them pass.
//
// Contract this test expects from the implementation (P92):
//   createAnnouncer(env): Announcer
//   Announcer = { update(vm: ViewModel): void }     // called after every view-model change
//   env = {
//     line:   AnnounceRegion     // visually hidden aria-live="polite", the full machine line
//     status: AnnounceRegion     // second aria-live="polite" region: status text and errors
//   }
//   AnnounceRegion = {
//     textContent: string | null
//     setAttribute(name: string, value: string): void
//     removeAttribute(name: string): void
//   }
//
// Rules:
//   - line: vm.announce is { lineId, text }. The text is written once, when lineId differs from the
//     last lineId written. Any other update (same id, announce null) writes nothing to the line region.
//   - status: normally vm.status. On an error end screen (vm.controls is { kind: 'end', call: true },
//     which is exactly `unavailable` and `line_dropped`) it is vm.screen.text instead, and the
//     region gets role="alert". On every other update role is absent. The status text is written
//     only when it changes, so a polite region does not repeat itself.
//   - Neither region ever receives anything but a string through textContent.
import { describe, expect, it } from 'vitest';
import type { ViewModel } from '../../src/call/model/view-model';
import { createAnnouncer } from '../../src/call/ui/announce';

interface FakeRegion {
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  /** Every value ever assigned to textContent, typed unknown on purpose. */
  readonly writes: unknown[];
  readonly attrs: Map<string, string>;
  /** Every role value ever set, in order. */
  readonly roleSets: string[];
}

function createRegion(): FakeRegion {
  const writes: unknown[] = [];
  const attrs = new Map<string, string>();
  const roleSets: string[] = [];
  let current: string | null = '';
  return {
    writes,
    attrs,
    roleSets,
    get textContent(): string | null {
      return current;
    },
    set textContent(value: string | null) {
      writes.push(value);
      current = value;
    },
    setAttribute(name: string, value: string): void {
      if (name === 'role') roleSets.push(value);
      attrs.set(name, value);
    },
    removeAttribute(name: string): void {
      attrs.delete(name);
    },
  };
}

function setup(): { line: FakeRegion; status: FakeRegion; update: (vm: ViewModel) => void } {
  const line = createRegion();
  const status = createRegion();
  const announcer = createAnnouncer({ line, status });
  return { line, status, update: (vm) => announcer.update(vm) };
}

const NOTICES = {
  machine: 'You are talking to an automated answering machine.',
  recording: 'What you say is kept as text for the owner. No audio is stored.',
  number: 'The owner may keep the number you confirm.',
  privacyLink: 'Privacy',
};

function liveVm(over: {
  announce?: ViewModel['announce'];
  status?: string | null;
  text?: string;
}): ViewModel {
  return {
    lang: 'en',
    phase: 'speaking',
    pageLabel: 'Answering machine',
    reels: 'on',
    led: 'blink',
    status: over.status === undefined ? 'The machine is speaking.' : over.status,
    screen: {
      kind: 'line',
      id: 1,
      text: over.text ?? 'Who is calling, please?',
      lang: 'en',
      typed: 'animate',
      clipPlaying: false,
    },
    controls: {
      kind: 'call',
      talk: 'disabled',
      talkLabel: 'Hold to talk',
      typeNumber: false,
      yesNo: 'hidden',
      hangup: true,
      hint: null,
    },
    notices: null,
    tajikNote: null,
    noVoice: null,
    announce: over.announce === undefined ? null : over.announce,
    focus: null,
  };
}

type EndFlavour = 'done' | 'hung_up' | 'not_taking_calls' | 'out_of_tape' | 'rate_limited' | 'unavailable' | 'line_dropped';

const END_TEXT: Record<EndFlavour, string> = {
  done: 'Message recorded. Goodbye.',
  hung_up: 'Call ended.',
  not_taking_calls: 'This line is not taking calls.',
  out_of_tape: 'The machine is out of tape for today. Please try again tomorrow.',
  rate_limited: 'Too many calls from this connection. Please try again later.',
  unavailable: 'The machine is not answering right now. Please try again later.',
  line_dropped: 'The line dropped. Please call again.',
};

// Mirrors design 5.6: only `unavailable` and `line_dropped` offer a plain Call button.
function endVm(kind: EndFlavour): ViewModel {
  const errorScreen = kind === 'unavailable' || kind === 'line_dropped';
  return {
    lang: 'en',
    phase: 'ended',
    pageLabel: 'Answering machine',
    reels: 'off',
    led: 'off',
    status: 'The call has ended.',
    screen: { kind: 'end', text: END_TEXT[kind], lang: 'en', sub: null, number: null },
    controls: { kind: 'end', callAgain: kind === 'done' || kind === 'hung_up', call: errorScreen },
    notices: NOTICES,
    tajikNote: null,
    noVoice: null,
    announce: null,
    focus: 'screen',
  };
}

describe('line region', () => {
  it('writes the full line once when the lineId first appears', () => {
    const { line, update } = setup();
    update(liveVm({ announce: { lineId: 1, text: 'Who is calling, please?' } }));
    expect(line.writes).toEqual(['Who is calling, please?']);
    expect(line.textContent).toBe('Who is calling, please?');
  });

  it('does not write again for further updates with the same lineId', () => {
    const { line, update } = setup();
    const announce = { lineId: 1, text: 'Who is calling, please?' };
    update(liveVm({ announce }));
    update(liveVm({ announce }));
    update(liveVm({ announce, status: 'Your turn. Speak after the beep.' }));
    update(liveVm({ announce, text: 'a different typed prefix' }));
    expect(line.writes).toHaveLength(1);
  });

  it('writes again only when lineId changes, and writes the whole new line', () => {
    const { line, update } = setup();
    update(liveVm({ announce: { lineId: 1, text: 'First line.' } }));
    update(liveVm({ announce: { lineId: 1, text: 'First line.' } }));
    update(liveVm({ announce: { lineId: 2, text: 'Second line, in full.' } }));
    update(liveVm({ announce: { lineId: 2, text: 'Second line, in full.' } }));
    update(liveVm({ announce: { lineId: 3, text: 'Third.' } }));
    expect(line.writes).toEqual(['First line.', 'Second line, in full.', 'Third.']);
  });

  it('does not write the text of a line that is the same id with different text', () => {
    const { line, update } = setup();
    update(liveVm({ announce: { lineId: 4, text: 'Original.' } }));
    update(liveVm({ announce: { lineId: 4, text: 'Changed.' } }));
    expect(line.writes).toEqual(['Original.']);
  });

  it('writes nothing while announce is null', () => {
    const { line, update } = setup();
    update(liveVm({ announce: null }));
    update(liveVm({ announce: null, status: 'Your turn. Speak after the beep.' }));
    update(endVm('done'));
    expect(line.writes).toHaveLength(0);
  });

  it('does not rewrite a line when announce goes to null and back to the same id', () => {
    const { line, update } = setup();
    const announce = { lineId: 7, text: 'Is that right?' };
    update(liveVm({ announce }));
    update(liveVm({ announce: null }));
    update(liveVm({ announce }));
    expect(line.writes).toEqual(['Is that right?']);
  });

  it('never gets a role or any other attribute', () => {
    const { line, update } = setup();
    update(liveVm({ announce: { lineId: 1, text: 'Hello.' } }));
    update(endVm('unavailable'));
    update(endVm('line_dropped'));
    expect(line.roleSets).toEqual([]);
    expect(line.attrs.has('role')).toBe(false);
  });

  it('keeps markup and control characters as plain text', () => {
    const { line, update } = setup();
    const text = '<img src=x onerror=alert(1)> & "q"\tline\nbreak\u0000';
    update(liveVm({ announce: { lineId: 1, text } }));
    expect(line.textContent).toBe(text);
    for (const w of line.writes) expect(typeof w).toBe('string');
  });

  it('keeps the Tajik and Russian text unchanged', () => {
    const { line, update } = setup();
    update(liveVm({ announce: { lineId: 1, text: 'Тоҷикӣ: ӣ ӯ қ ғ ҳ ҷ' } }));
    update(liveVm({ announce: { lineId: 2, text: 'Кто звонит?' } }));
    expect(line.writes).toEqual(['Тоҷикӣ: ӣ ӯ қ ғ ҳ ҷ', 'Кто звонит?']);
  });
});

describe('status region', () => {
  it('receives the status text, not the line', () => {
    const { line, status, update } = setup();
    update(liveVm({ announce: { lineId: 1, text: 'Who is calling, please?' }, status: 'The machine is speaking.' }));
    expect(status.textContent).toBe('The machine is speaking.');
    expect(status.writes).not.toContain('Who is calling, please?');
    expect(line.writes).not.toContain('The machine is speaking.');
  });

  it('writes a status only when it changes', () => {
    const { status, update } = setup();
    update(liveVm({ status: 'The machine is speaking.' }));
    update(liveVm({ status: 'The machine is speaking.' }));
    update(liveVm({ status: 'Your turn. Speak after the beep.' }));
    update(liveVm({ status: 'Your turn. Speak after the beep.' }));
    update(liveVm({ status: 'One moment.' }));
    expect(status.writes).toEqual(['The machine is speaking.', 'Your turn. Speak after the beep.', 'One moment.']);
  });

  it('is independent of the line region: a new line with the same status writes only the line', () => {
    const { line, status, update } = setup();
    update(liveVm({ announce: { lineId: 1, text: 'One.' }, status: 'The machine is speaking.' }));
    update(liveVm({ announce: { lineId: 2, text: 'Two.' }, status: 'The machine is speaking.' }));
    expect(line.writes).toEqual(['One.', 'Two.']);
    expect(status.writes).toEqual(['The machine is speaking.']);
  });

  it('writes nothing for a null status on the intro screen, and does not set a role', () => {
    const { status, update } = setup();
    update(liveVm({ status: null }));
    expect(status.writes.every((w) => w === '')).toBe(true);
    expect(status.textContent === '' || status.textContent === null).toBe(true);
    expect(status.roleSets).toEqual([]);
  });

  it('only ever receives strings (an empty string for a null status is allowed)', () => {
    const { status, update } = setup();
    update(liveVm({ status: 'One moment.' }));
    update(liveVm({ status: null }));
    for (const w of status.writes) expect(typeof w).toBe('string');
  });

  it('has no role during an ordinary call', () => {
    const { status, update } = setup();
    update(liveVm({ status: 'The machine is speaking.' }));
    update(liveVm({ status: 'One moment.' }));
    expect(status.roleSets).toEqual([]);
    expect(status.attrs.has('role')).toBe(false);
  });
});

describe('role="alert"', () => {
  it.each(['unavailable', 'line_dropped'] as const)('is set for the %s end screen', (kind) => {
    const { status, update } = setup();
    update(endVm(kind));
    expect(status.attrs.get('role')).toBe('alert');
    expect(status.textContent).toBe(END_TEXT[kind]);
  });

  it.each(['done', 'hung_up', 'not_taking_calls', 'out_of_tape', 'rate_limited'] as const)(
    'is not set for the %s end screen',
    (kind) => {
      const { status, update } = setup();
      update(endVm(kind));
      expect(status.roleSets).toEqual([]);
      expect(status.attrs.has('role')).toBe(false);
      expect(status.textContent).toBe('The call has ended.');
    },
  );

  it('is not set during a call or on an intro-style view-model', () => {
    const { status, update } = setup();
    update(liveVm({ status: 'One moment.' }));
    expect(status.roleSets).toEqual([]);
  });

  it('is removed again when the view-model leaves the error screen', () => {
    const { status, update } = setup();
    update(endVm('unavailable'));
    expect(status.attrs.get('role')).toBe('alert');
    update(liveVm({ status: 'Connecting.' }));
    expect(status.attrs.has('role')).toBe(false);
    expect(status.textContent).toBe('Connecting.');
  });

  it('is not set a second time while the same error screen stays', () => {
    const { status, update } = setup();
    update(endVm('line_dropped'));
    update(endVm('line_dropped'));
    update(endVm('line_dropped'));
    expect(status.roleSets.length).toBeLessThanOrEqual(1);
    expect(status.writes.filter((w) => w === END_TEXT.line_dropped)).toHaveLength(1);
    expect(status.attrs.get('role')).toBe('alert');
  });

  it('is announced with the error text, not the generic ended status', () => {
    const { status, update } = setup();
    update(endVm('unavailable'));
    expect(status.writes).not.toContain('The call has ended.');
    expect(status.writes).toContain(END_TEXT.unavailable);
  });

  it('never appears on the line region, even on an error screen', () => {
    const { line, update } = setup();
    update(endVm('unavailable'));
    expect(line.attrs.has('role')).toBe(false);
    expect(line.writes).toHaveLength(0);
  });
});
