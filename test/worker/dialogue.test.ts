// @project core
import { describe, expect, it } from 'vitest';
import type { DialogueLine, Lang, SpeakSpec } from '../../src/core';
import { renderSay } from '../../src/shared/i18n';
import type { Phase, StoredLine } from '../../src/worker/db/rows';
import { appendCaller, appendMachine, classifierTurns, forPrompt } from '../../src/worker/call/dialogue';

// W76 (US-32.3, US-11.8, US-17.1, design D6, D7, 6.7, 8.3). Pins the shape of
// call/dialogue.ts (W77). All four functions are pure and never change their input:
//
//   appendCaller(lines, text, lang, at, phase): StoredLine[]
//   appendMachine(lines, say, at, phase): StoredLine[]
//   forPrompt(lines, page): DialogueLine[]
//   classifierTurns(lines, page): DialogueLine[]
//
// appendCaller scrubs runs of 6 or more digits before the line is stored. That covers
// numerals (also in groups, "4111 1111 1111 1111") and spoken digit words in `lang`.
// Shorter runs stay. appendMachine stores the SpeakSpec as data, not rendered text.
//
// forPrompt returns the last 8 lines, in time order, as DialogueLine values. Machine lines are
// rendered with renderSay, so a `personal` greeting (the owner's own words) becomes the
// standard greeting. Every text is at most PROMPT_LINE_MAX (300) characters.
//
// classifierTurns keeps all `screen` lines and the last 6 `haunt` lines, in time order. The
// texts add up to at most 8 000 characters. If they do not fit, `haunt` lines are dropped
// oldest first, then the longest caller lines are bounded. Machine lines and the number of
// screen lines never change.

const PAGE = 'default' as const;
const CARD = '4111 1111 1111 1111';
const SPOKEN_EN = 'nine zero zero zero zero zero zero';
const SPOKEN_RU = 'девять ноль ноль ноль ноль ноль ноль';
const TOTAL_MAX = 8_000;
const PROMPT_LINE_MAX = 300;

const GREETING_EN: SpeakSpec = { kind: 'template', key: 'greeting', lang: 'en' };
const ASK_WHO_EN: SpeakSpec = { kind: 'template', key: 'ask_who', lang: 'en' };
const PERSONAL: SpeakSpec = { kind: 'personal', text: 'Mom, I am in class, I will call after four.', lang: 'en' };

function caller(t: string, at = 0, p: Phase = 'screen'): StoredLine {
  return { r: 'c', t, at, p };
}

function machine(say: SpeakSpec, at = 0, p: Phase = 'screen'): StoredLine {
  return { r: 'm', say, at, p };
}

function generated(text: string): SpeakSpec {
  return { kind: 'generated', text, lang: 'en' };
}

// Words only, so `bound` has a boundary to cut at.
function words(n: number, word = 'alpha'): string {
  return Array.from({ length: n }, () => word).join(' ');
}

function textsOf(turns: readonly DialogueLine[]): string[] {
  return turns.map((t) => t.text);
}

function totalLength(turns: readonly DialogueLine[]): number {
  return turns.reduce((sum, t) => sum + t.text.length, 0);
}

// No run of 6 or more digits is left, even when it is written in groups.
function hasNoLongDigitRun(text: string): boolean {
  return !/\d{6,}/.test(text.replace(/[\s\-.]/g, ''));
}

function storedText(line: StoredLine | undefined): string {
  if (line === undefined || line.r !== 'c') throw new Error('expected a caller line');
  return line.t;
}

describe('appendCaller: numerals', () => {
  it('stores a caller line with its time and phase', () => {
    const out = appendCaller([], 'I saw the listing', 'en', 1234, 'screen');
    expect(out).toEqual([{ r: 'c', t: 'I saw the listing', at: 1234, p: 'screen' }]);
  });

  it('replaces a run of 6 or more digits with [number]', () => {
    const out = appendCaller([], 'the code is 123456 thanks', 'en', 1, 'screen');
    const t = storedText(out[0]);
    expect(t).not.toContain('123456');
    expect(t).toContain('[number]');
    expect(t).toContain('thanks');
  });

  it('replaces a long run of 16 digits', () => {
    const t = storedText(appendCaller([], 'card 4111111111111111 ok', 'en', 1, 'screen')[0]);
    expect(t).not.toContain('4111111111111111');
    expect(t).toContain('[number]');
  });

  it('keeps digit runs shorter than 6', () => {
    const t = storedText(appendCaller([], 'I have 3 items, room 12345', 'en', 1, 'screen')[0]);
    expect(t).toBe('I have 3 items, room 12345');
  });

  it('removes a card number written in groups of four', () => {
    const t = storedText(appendCaller([], `my card is ${CARD} ok`, 'en', 1, 'screen')[0]);
    expect(t).not.toContain(CARD);
    expect(t).not.toContain('4111');
    expect(hasNoLongDigitRun(t)).toBe(true);
    expect(t).toContain('[number]');
  });

  it('works the same in the haunt phase', () => {
    const t = storedText(appendCaller([], 'pin 987654321', 'en', 1, 'haunt')[0]);
    expect(t).not.toContain('987654321');
  });
});

describe('appendCaller: spoken digits', () => {
  it('replaces 7 spoken digit words in English', () => {
    const t = storedText(appendCaller([], `hello ${SPOKEN_EN} thanks`, 'en', 1, 'screen')[0]);
    expect(t).not.toContain(SPOKEN_EN);
    expect(t).not.toContain('zero zero zero');
    expect(t).toContain('[number]');
    expect(t).toContain('hello');
    expect(t).toContain('thanks');
  });

  it('replaces 7 spoken digit words in Russian', () => {
    const t = storedText(appendCaller([], `здравствуйте ${SPOKEN_RU} спасибо`, 'ru', 1, 'screen')[0]);
    expect(t).not.toContain('ноль ноль ноль');
    expect(t).toContain('[number]');
    expect(t).toContain('спасибо');
  });

  it('keeps 5 spoken digit words', () => {
    const t = storedText(appendCaller([], 'one two three four five', 'en', 1, 'screen')[0]);
    expect(t).toBe('one two three four five');
  });

  it('removes numerals and spoken words in the same line', () => {
    const t = storedText(appendCaller([], `${CARD} and ${SPOKEN_EN}`, 'en', 1, 'screen')[0]);
    expect(t).not.toContain('4111');
    expect(t).not.toContain('zero zero');
  });
});

describe('appendCaller: immutability and order', () => {
  it('appends after the existing lines and leaves the input alone', () => {
    const before = [machine(GREETING_EN, 1), caller('first', 2)];
    const snapshot = JSON.stringify(before);
    const out = appendCaller(before, 'second', 'en', 3, 'screen');
    expect(JSON.stringify(before)).toBe(snapshot);
    expect(out).toHaveLength(3);
    expect(out.slice(0, 2)).toEqual(before);
    expect(out[2]).toEqual({ r: 'c', t: 'second', at: 3, p: 'screen' });
  });
});

describe('appendMachine', () => {
  it('stores the SpeakSpec as data, with time and phase', () => {
    const out = appendMachine([], ASK_WHO_EN, 50, 'screen');
    expect(out).toEqual([{ r: 'm', say: ASK_WHO_EN, at: 50, p: 'screen' }]);
  });

  it('stores generated text exactly as given', () => {
    const say = generated('Which company is this?');
    const out = appendMachine([], say, 1, 'screen');
    expect(out[0]).toEqual({ r: 'm', say, at: 1, p: 'screen' });
  });

  it('stores a stall spec and a haunt phase', () => {
    const say: SpeakSpec = { kind: 'stall', index: 3, lang: 'ru' };
    const out = appendMachine([], say, 9, 'haunt');
    expect(out).toEqual([{ r: 'm', say, at: 9, p: 'haunt' }]);
  });

  it('stores a personal greeting as it is, for the owner to read later', () => {
    const out = appendMachine([], PERSONAL, 1, 'screen');
    expect(out[0]).toEqual({ r: 'm', say: PERSONAL, at: 1, p: 'screen' });
  });

  it('appends after the existing lines and leaves the input alone', () => {
    const before = [caller('hello', 1)];
    const snapshot = JSON.stringify(before);
    const out = appendMachine(before, ASK_WHO_EN, 2, 'screen');
    expect(JSON.stringify(before)).toBe(snapshot);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual(before[0]);
  });
});

describe('forPrompt', () => {
  it('returns an empty list for no lines', () => {
    expect(forPrompt([], PAGE)).toEqual([]);
  });

  it('maps lines to roles and renders machine lines from the i18n table', () => {
    const lines = [machine(GREETING_EN, 1), caller('I want the car', 2), machine(generated('Which car?'), 3)];
    expect(forPrompt(lines, PAGE)).toEqual([
      { role: 'machine', text: renderSay(GREETING_EN, 'en', PAGE) },
      { role: 'caller', text: 'I want the car' },
      { role: 'machine', text: 'Which car?' },
    ]);
  });

  it('keeps at most the last 8 lines, in time order', () => {
    const lines = Array.from({ length: 12 }, (_, i) => caller(`line ${i}`, i));
    const out = forPrompt(lines, PAGE);
    expect(out).toHaveLength(8);
    expect(textsOf(out)).toEqual(['line 4', 'line 5', 'line 6', 'line 7', 'line 8', 'line 9', 'line 10', 'line 11']);
  });

  it('keeps all lines when there are 8 or fewer', () => {
    const lines = Array.from({ length: 8 }, (_, i) => caller(`line ${i}`, i));
    expect(forPrompt(lines, PAGE)).toHaveLength(8);
  });

  it('bounds every text', () => {
    const lines = [caller(words(400), 1), machine(generated(words(400)), 2)];
    const out = forPrompt(lines, PAGE);
    expect(out).toHaveLength(2);
    for (const turn of out) {
      expect(turn.text.length).toBeLessThanOrEqual(PROMPT_LINE_MAX);
      expect(turn.text.length).toBeGreaterThan(0);
    }
  });

  it('replaces a personal greeting with the standard greeting', () => {
    const out = forPrompt([machine(PERSONAL, 1), caller('hello', 2)], PAGE);
    const first = out[0];
    expect(first?.role).toBe('machine');
    expect(first?.text).toBe(renderSay(GREETING_EN, 'en', PAGE));
    expect(first?.text).not.toContain('Mom');
    expect(first?.text).not.toContain('class');
    expect(first?.text).not.toBe('');
  });

  it('never lets owner text through, in any line', () => {
    const lines = [machine(PERSONAL, 1), caller('a', 2), machine(ASK_WHO_EN, 3)];
    const joined = textsOf(forPrompt(lines, PAGE)).join('\n');
    expect(joined).not.toContain('in class');
  });

  it('does not change its input', () => {
    const lines = [machine(PERSONAL, 1), caller(words(400), 2)];
    const snapshot = JSON.stringify(lines);
    forPrompt(lines, PAGE);
    expect(JSON.stringify(lines)).toBe(snapshot);
  });
});

describe('classifierTurns: which lines go in', () => {
  it('returns an empty list for no lines', () => {
    expect(classifierTurns([], PAGE)).toEqual([]);
  });

  it('keeps every screen line, even more than 8', () => {
    const lines: StoredLine[] = [];
    for (let i = 0; i < 12; i += 1) lines.push(i % 2 === 0 ? machine(generated(`question ${i}`), i) : caller(`answer ${i}`, i));
    const out = classifierTurns(lines, PAGE);
    expect(out).toHaveLength(12);
    expect(textsOf(out)).toEqual(lines.map((l) => (l.r === 'c' ? l.t : `question ${lines.indexOf(l)}`)));
  });

  it('keeps all haunt lines when there are 6 or fewer', () => {
    const lines: StoredLine[] = [caller('screen one', 1), machine(ASK_WHO_EN, 2)];
    for (let i = 0; i < 6; i += 1) lines.push(caller(`haunt ${i}`, 10 + i, 'haunt'));
    const out = classifierTurns(lines, PAGE);
    expect(textsOf(out).filter((t) => t.startsWith('haunt'))).toHaveLength(6);
  });

  it('keeps only the last 6 haunt lines, in time order', () => {
    const lines: StoredLine[] = [caller('screen one', 1), caller('screen two', 2)];
    for (let i = 0; i < 10; i += 1) lines.push(caller(`haunt ${i}`, 10 + i, 'haunt'));
    const out = textsOf(classifierTurns(lines, PAGE));
    expect(out).toEqual(['screen one', 'screen two', 'haunt 4', 'haunt 5', 'haunt 6', 'haunt 7', 'haunt 8', 'haunt 9']);
  });

  it('counts haunt machine lines too when choosing the last 6', () => {
    const lines: StoredLine[] = [caller('screen one', 1)];
    for (let i = 0; i < 5; i += 1) {
      lines.push(machine(generated(`stall ${i}`), 10 + 2 * i, 'haunt'));
      lines.push(caller(`haunt ${i}`, 11 + 2 * i, 'haunt'));
    }
    const out = textsOf(classifierTurns(lines, PAGE));
    expect(out).toEqual(['screen one', 'stall 2', 'haunt 2', 'stall 3', 'haunt 3', 'stall 4', 'haunt 4']);
  });

  it('keeps the original order when screen and haunt lines interleave', () => {
    const lines: StoredLine[] = [
      caller('s1', 1),
      caller('h1', 2, 'haunt'),
      caller('s2', 3),
      caller('h2', 4, 'haunt'),
    ];
    expect(textsOf(classifierTurns(lines, PAGE))).toEqual(['s1', 'h1', 's2', 'h2']);
  });

  it('maps roles and renders machine lines', () => {
    const out = classifierTurns([machine(GREETING_EN, 1), caller('hello', 2)], PAGE);
    expect(out).toEqual([
      { role: 'machine', text: renderSay(GREETING_EN, 'en', PAGE) },
      { role: 'caller', text: 'hello' },
    ]);
  });

  it('replaces a personal greeting with the standard greeting', () => {
    const out = classifierTurns([machine(PERSONAL, 1), caller('hello', 2)], PAGE);
    expect(out[0]?.text).toBe(renderSay(GREETING_EN, 'en', PAGE));
    expect(textsOf(out).join('\n')).not.toContain('in class');
  });
});

describe('classifierTurns: the 8 000 character limit', () => {
  it('leaves a call that fits untouched', () => {
    const lines = [caller(words(100), 1), machine(generated('Which car?'), 2), caller(words(100), 3)];
    const out = classifierTurns(lines, PAGE);
    expect(out).toHaveLength(3);
    expect(out[0]?.text).toBe(words(100));
    expect(out[2]?.text).toBe(words(100));
  });

  it('drops haunt lines oldest first before it touches a screen line', () => {
    // Two screen lines of 2 399 characters: 4 798. Six haunt lines of 1 502: 9 012. The total
    // is 13 810, so haunt lines must go. Two of them fit (4 798 + 3 004 = 7 802).
    const screen = [caller(words(400), 1), caller(words(400), 2)];
    const haunt: StoredLine[] = [];
    for (let i = 0; i < 6; i += 1) haunt.push(caller(`h${i} ${words(300)}`, 10 + i, 'haunt'));
    const out = classifierTurns([...screen, ...haunt], PAGE);

    expect(totalLength(out)).toBeLessThanOrEqual(TOTAL_MAX);
    // Screen lines are untouched.
    expect(out[0]?.text).toBe(words(400));
    expect(out[1]?.text).toBe(words(400));
    // What is left of the haunt lines is the newest ones, in order, and they are not bounded.
    const kept = out.slice(2).map((t) => t.text);
    expect(kept.length).toBeLessThan(6);
    expect(kept.length).toBeGreaterThan(0);
    const newest = haunt.slice(haunt.length - kept.length).map((l) => (l.r === 'c' ? l.t : ''));
    expect(kept).toEqual(newest);
  });

  it('drops every haunt line when the screen lines alone use the space', () => {
    const screen = [caller(words(1500), 1), caller(words(300), 2)];
    const haunt = [caller('h0 late', 10, 'haunt'), caller('h1 later', 11, 'haunt')];
    const out = classifierTurns([...screen, ...haunt], PAGE);
    expect(totalLength(out)).toBeLessThanOrEqual(TOTAL_MAX);
    expect(textsOf(out).some((t) => t.startsWith('h0') || t.startsWith('h1'))).toBe(false);
  });

  it('bounds the longest caller line when screen lines alone are too long', () => {
    const long = words(2_000); // 9 999 characters
    const lines = [
      machine(ASK_WHO_EN, 1),
      caller('Tim', 2),
      machine(generated('What is it about?'), 3),
      caller(long, 4),
      machine(generated('Anything else?'), 5),
      caller('no', 6),
    ];
    const out = classifierTurns(lines, PAGE);

    expect(out).toHaveLength(6);
    expect(totalLength(out)).toBeLessThanOrEqual(TOTAL_MAX);
    // The short lines and all machine lines keep their text.
    expect(out[1]?.text).toBe('Tim');
    expect(out[5]?.text).toBe('no');
    expect(out[0]?.text).toBe(renderSay(ASK_WHO_EN, 'en', PAGE));
    expect(out[2]?.text).toBe('What is it about?');
    expect(out[4]?.text).toBe('Anything else?');
    // The long line is cut, not removed.
    const cut = out[3]?.text ?? '';
    expect(cut.length).toBeGreaterThan(0);
    expect(cut.length).toBeLessThan(long.length);
    expect(long.startsWith(cut)).toBe(true);
  });

  it('bounds several long caller lines until the total fits', () => {
    const lines: StoredLine[] = [];
    for (let i = 0; i < 6; i += 1) lines.push(caller(words(1_000), i));
    const out = classifierTurns(lines, PAGE);
    expect(out).toHaveLength(6);
    expect(totalLength(out)).toBeLessThanOrEqual(TOTAL_MAX);
    for (const turn of out) expect(turn.text.length).toBeGreaterThan(0);
  });

  it('does not touch machine lines while it bounds caller lines', () => {
    const say = generated(words(40));
    const lines = [machine(say, 1), caller(words(2_000), 2), caller(words(2_000), 3)];
    const out = classifierTurns(lines, PAGE);
    expect(out[0]?.text).toBe(words(40));
    expect(totalLength(out)).toBeLessThanOrEqual(TOTAL_MAX);
  });

  it('drops haunt lines first and only then bounds screen lines', () => {
    // Screen is 9 000 on its own. Haunt lines must all be gone and the screen bounded.
    const lines: StoredLine[] = [caller(words(1_800), 1), caller('short', 2)];
    for (let i = 0; i < 3; i += 1) lines.push(caller(`haunt ${i} ${words(100)}`, 10 + i, 'haunt'));
    const out = classifierTurns(lines, PAGE);
    expect(totalLength(out)).toBeLessThanOrEqual(TOTAL_MAX);
    expect(textsOf(out).some((t) => t.startsWith('haunt'))).toBe(false);
    expect(out[1]?.text).toBe('short');
  });

  it('does not change its input', () => {
    const lines = [caller(words(2_000), 1), caller(words(2_000), 2), caller(words(2_000), 3, 'haunt')];
    const snapshot = JSON.stringify(lines);
    classifierTurns(lines, PAGE);
    expect(JSON.stringify(lines)).toBe(snapshot);
  });
});

describe('secrets never reach a prompt or the classifier', () => {
  const langs: Lang[] = ['en', 'ru'];

  function build(lang: Lang, secret: string): StoredLine[] {
    let lines: StoredLine[] = appendMachine([], GREETING_EN, 1, 'screen');
    lines = appendCaller(lines, `my number is ${secret} thanks`, lang, 2, 'screen');
    lines = appendMachine(lines, ASK_WHO_EN, 3, 'screen');
    lines = appendCaller(lines, `and also ${secret}`, lang, 4, 'haunt');
    return lines;
  }

  function stored(lines: readonly StoredLine[]): string {
    return lines.map((l) => (l.r === 'c' ? l.t : '')).join('\n');
  }

  it('keeps the card number out of storage, forPrompt and classifierTurns', () => {
    const lines = build('en', CARD);
    const outputs = [stored(lines), textsOf(forPrompt(lines, PAGE)).join('\n'), textsOf(classifierTurns(lines, PAGE)).join('\n')];
    for (const text of outputs) {
      expect(text).not.toContain(CARD);
      expect(text).not.toContain('4111');
      expect(hasNoLongDigitRun(text)).toBe(true);
    }
  });

  it('keeps spoken zeros out of storage, forPrompt and classifierTurns', () => {
    const lines = build('en', SPOKEN_EN);
    const outputs = [stored(lines), textsOf(forPrompt(lines, PAGE)).join('\n'), textsOf(classifierTurns(lines, PAGE)).join('\n')];
    for (const text of outputs) {
      expect(text).not.toContain(SPOKEN_EN);
      expect(text).not.toContain('zero zero zero');
    }
  });

  it('keeps spoken Russian digits out of every output', () => {
    const lines = build('ru', SPOKEN_RU);
    const outputs = [stored(lines), textsOf(forPrompt(lines, PAGE)).join('\n'), textsOf(classifierTurns(lines, PAGE)).join('\n')];
    for (const text of outputs) expect(text).not.toContain('ноль ноль ноль');
  });

  it('holds for each supported call language', () => {
    for (const lang of langs) {
      const lines = build(lang, CARD);
      expect(textsOf(classifierTurns(lines, PAGE)).join('\n')).not.toContain('4111');
    }
  });
});
