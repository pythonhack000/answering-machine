// P89: the typing animator (design 11.3). Tests only; src/call/ui/animator.ts (P90) makes them pass.
//
// Contract this test expects from the implementation (P90):
//   createAnimator(env): AnimatorPort    (start(id, text, onTyped) and stop(), as in io/ports.ts)
//   env = {
//     element:      { textContent: string | null }       // the only thing the animator writes to
//     now():        number                               // fake clock, ms
//     isFull():     boolean                              // true: write everything at once (typed: 'full')
//     requestFrame: ((cb: () => void) => number) | null  // null means no requestAnimationFrame
//     cancelFrame:  (id: number) => void
//     setInterval:  (cb: () => void, ms: number) => number   // fallback, called with TYPE_MS_PER_CHAR
//     clearInterval:(id: number) => void
//   }
// The text on screen at any moment is typedPrefix(text, env.now() - startMs, TYPE_MS_PER_CHAR).
import { describe, expect, it } from 'vitest';
import { TYPE_MS_PER_CHAR } from '../../src/call/constants';
import { typedPrefix } from '../../src/call/speech/line';
import { createAnimator } from '../../src/call/ui/animator';

interface FakeElement {
  textContent: string | null;
  /** Every value ever assigned to `textContent`, in order, typed as unknown on purpose. */
  readonly writes: unknown[];
}

function createFakeElement(): FakeElement {
  const writes: unknown[] = [];
  let current: string | null = '';
  return {
    writes,
    get textContent(): string | null {
      return current;
    },
    set textContent(value: string | null) {
      writes.push(value);
      current = value;
    },
  };
}

interface IntervalEntry {
  readonly fn: () => void;
  readonly every: number;
  next: number;
}

interface Harness {
  readonly element: FakeElement;
  readonly env: Parameters<typeof createAnimator>[0];
  now(): number;
  /** Moves time forward in `step` ms slices. Runs due frames and intervals at each slice. */
  advance(totalMs: number, step?: number): void;
  setFull(value: boolean): void;
  pendingFrames(): number;
  pendingIntervals(): number;
  readonly intervalDelays: number[];
}

function createHarness(opts: { frames: boolean; full?: boolean }): Harness {
  let nowMs = 5000;
  let nextId = 1;
  let full = opts.full ?? false;
  const frames = new Map<number, () => void>();
  const intervals = new Map<number, IntervalEntry>();
  const intervalDelays: number[] = [];
  const element = createFakeElement();

  const env: Harness['env'] = {
    element,
    now: () => nowMs,
    isFull: () => full,
    requestFrame: opts.frames
      ? (cb: () => void): number => {
          const id = nextId;
          nextId += 1;
          frames.set(id, cb);
          return id;
        }
      : null,
    cancelFrame: (id: number): void => void frames.delete(id),
    setInterval: (fn: () => void, ms: number): number => {
      const id = nextId;
      nextId += 1;
      intervalDelays.push(ms);
      intervals.set(id, { fn, every: ms, next: nowMs + ms });
      return id;
    },
    clearInterval: (id: number): void => void intervals.delete(id),
  };

  return {
    element,
    env,
    now: () => nowMs,
    advance(totalMs, step = 16) {
      let left = totalMs;
      while (left > 0) {
        const slice = Math.min(step, left);
        left -= slice;
        nowMs += slice;
        const due = Array.from(frames.entries());
        frames.clear();
        for (const [, cb] of due) cb();
        for (const [id, entry] of Array.from(intervals.entries())) {
          if (intervals.has(id) && nowMs >= entry.next) {
            entry.next += entry.every;
            entry.fn();
          }
        }
      }
    },
    setFull(value) {
      full = value;
    },
    pendingFrames: () => frames.size,
    pendingIntervals: () => intervals.size,
    intervalDelays,
  };
}

const TEXT = 'Who is calling, please?';
const FULL_TIME = Array.from(TEXT).length * TYPE_MS_PER_CHAR;

describe('animator with requestAnimationFrame', () => {
  it('shows typedPrefix(text, now - start) after every frame', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    const startedAt = h.now();
    animator.start(1, TEXT, () => undefined);
    for (let i = 0; i < 80; i += 1) {
      h.advance(16);
      expect(h.element.textContent).toBe(typedPrefix(TEXT, h.now() - startedAt, TYPE_MS_PER_CHAR));
    }
  });

  it('ends with exactly the input text', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    animator.start(1, TEXT, () => undefined);
    h.advance(FULL_TIME + 200);
    expect(h.element.textContent).toBe(TEXT);
  });

  it('fires onTyped once, after the last character, and then schedules nothing', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    let typed = 0;
    let textWhenTyped: string | null = null;
    animator.start(1, TEXT, () => {
      typed += 1;
      textWhenTyped = h.element.textContent;
    });
    h.advance(FULL_TIME - 40);
    expect(typed).toBe(0);
    h.advance(FULL_TIME * 3);
    expect(typed).toBe(1);
    expect(textWhenTyped).toBe(TEXT);
    expect(h.pendingFrames()).toBe(0);
  });

  it('follows elapsed wall time, so one late frame shows the whole line', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    let typed = 0;
    animator.start(1, TEXT, () => void (typed += 1));
    h.advance(60_000, 60_000);
    expect(h.element.textContent).toBe(TEXT);
    expect(typed).toBe(1);
  });

  it('types an empty line as done: empty text, onTyped once', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    let typed = 0;
    animator.start(1, '', () => void (typed += 1));
    h.advance(500);
    expect(h.element.textContent).toBe('');
    expect(typed).toBe(1);
  });
});

describe('animator with the interval fallback', () => {
  it('uses TYPE_MS_PER_CHAR as the interval when there is no requestAnimationFrame', () => {
    const h = createHarness({ frames: false });
    const animator = createAnimator(h.env);
    animator.start(1, TEXT, () => undefined);
    expect(h.intervalDelays).toEqual([TYPE_MS_PER_CHAR]);
  });

  it('shows typedPrefix(text, now - start) at every interval tick', () => {
    const h = createHarness({ frames: false });
    const animator = createAnimator(h.env);
    const startedAt = h.now();
    animator.start(1, TEXT, () => undefined);
    for (let i = 0; i < 40; i += 1) {
      h.advance(TYPE_MS_PER_CHAR, TYPE_MS_PER_CHAR);
      expect(h.element.textContent).toBe(typedPrefix(TEXT, h.now() - startedAt, TYPE_MS_PER_CHAR));
    }
  });

  it('ends with the input text, fires onTyped once and clears the interval', () => {
    const h = createHarness({ frames: false });
    const animator = createAnimator(h.env);
    let typed = 0;
    animator.start(1, TEXT, () => void (typed += 1));
    h.advance(FULL_TIME * 3, TYPE_MS_PER_CHAR);
    expect(h.element.textContent).toBe(TEXT);
    expect(typed).toBe(1);
    expect(h.pendingIntervals()).toBe(0);
  });
});

describe('animator in full mode (typed: full)', () => {
  it('writes the whole text and fires onTyped at once, with no frame or interval', () => {
    const h = createHarness({ frames: true, full: true });
    const animator = createAnimator(h.env);
    let typed = 0;
    animator.start(1, TEXT, () => void (typed += 1));
    expect(h.element.textContent).toBe(TEXT);
    expect(typed).toBe(1);
    expect(h.pendingFrames()).toBe(0);
    expect(h.pendingIntervals()).toBe(0);
    h.advance(5000);
    expect(typed).toBe(1);
  });

  it('does the same without requestAnimationFrame', () => {
    const h = createHarness({ frames: false, full: true });
    const animator = createAnimator(h.env);
    let typed = 0;
    animator.start(1, TEXT, () => void (typed += 1));
    expect(h.element.textContent).toBe(TEXT);
    expect(typed).toBe(1);
    expect(h.pendingIntervals()).toBe(0);
  });
});

describe('stop and restart', () => {
  it('stop cancels typing: no more writes and no onTyped', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    let typed = 0;
    animator.start(1, TEXT, () => void (typed += 1));
    h.advance(160);
    const before = h.element.textContent;
    const writesBefore = h.element.writes.length;
    animator.stop();
    expect(h.pendingFrames()).toBe(0);
    h.advance(FULL_TIME * 2);
    expect(h.element.textContent).toBe(before);
    expect(h.element.writes.length).toBe(writesBefore);
    expect(typed).toBe(0);
  });

  it('stop clears the interval in the fallback path', () => {
    const h = createHarness({ frames: false });
    const animator = createAnimator(h.env);
    let typed = 0;
    animator.start(1, TEXT, () => void (typed += 1));
    h.advance(TYPE_MS_PER_CHAR * 3, TYPE_MS_PER_CHAR);
    animator.stop();
    expect(h.pendingIntervals()).toBe(0);
    h.advance(FULL_TIME * 2, TYPE_MS_PER_CHAR);
    expect(typed).toBe(0);
  });

  it('stop is safe before any start and when called twice', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    expect(() => {
      animator.stop();
      animator.stop();
    }).not.toThrow();
    animator.start(1, TEXT, () => undefined);
    expect(() => {
      animator.stop();
      animator.stop();
    }).not.toThrow();
  });

  it('stop after the line finished does nothing harmful and onTyped stays at one call', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    let typed = 0;
    animator.start(1, TEXT, () => void (typed += 1));
    h.advance(FULL_TIME + 100);
    animator.stop();
    h.advance(1000);
    expect(typed).toBe(1);
    expect(h.element.textContent).toBe(TEXT);
  });

  it('a new start replaces the old line: the old onTyped never fires', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    let first = 0;
    let second = 0;
    animator.start(1, 'First line here.', () => void (first += 1));
    h.advance(100);
    animator.start(2, 'Next.', () => void (second += 1));
    h.advance(10_000);
    expect(first).toBe(0);
    expect(second).toBe(1);
    expect(h.element.textContent).toBe('Next.');
  });

  it('a new start begins from an empty prefix, measured from its own start time', () => {
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    animator.start(1, TEXT, () => undefined);
    h.advance(400);
    animator.start(2, 'Hello there.', () => undefined);
    const startedAt = h.now();
    h.advance(16);
    expect(h.element.textContent).toBe(typedPrefix('Hello there.', h.now() - startedAt, TYPE_MS_PER_CHAR));
  });
});

describe('what the element receives', () => {
  const nasty = [
    '<img src=x onerror=alert(1)>',
    '<b>bold</b> & "quotes"',
    'tab\tnewline\nnull\u0000bell\u0007',
    'emoji 🙂 and pair \u{1F4DE} end',
    'Тоҷикӣ: ӣ ӯ қ ғ ҳ ҷ',
    '__proto__ constructor',
  ];

  it('is only ever a string, written through textContent', () => {
    for (const text of nasty) {
      const h = createHarness({ frames: true });
      const animator = createAnimator(h.env);
      animator.start(1, text, () => undefined);
      h.advance(text.length * TYPE_MS_PER_CHAR + 500);
      expect(h.element.writes.length).toBeGreaterThan(0);
      for (const w of h.element.writes) expect(typeof w).toBe('string');
    }
  });

  it('ends with the input unchanged, markup and control characters included', () => {
    for (const text of nasty) {
      const h = createHarness({ frames: true });
      const animator = createAnimator(h.env);
      animator.start(1, text, () => undefined);
      h.advance(text.length * TYPE_MS_PER_CHAR + 500);
      expect(h.element.textContent).toBe(text);
    }
  });

  it('never splits a surrogate pair while typing', () => {
    const text = 'a\u{1F4DE}b\u{1F600}c';
    const h = createHarness({ frames: true });
    const animator = createAnimator(h.env);
    animator.start(1, text, () => undefined);
    h.advance(text.length * TYPE_MS_PER_CHAR + 500, 7);
    for (const w of h.element.writes) {
      expect(typeof w).toBe('string');
      // A lone surrogate would show up as a replacement after a UTF-8 round trip.
      const s = w as string;
      expect(new TextDecoder().decode(new TextEncoder().encode(s))).toBe(s);
    }
  });

  it('writes the same string for full mode, as a string', () => {
    const h = createHarness({ frames: true, full: true });
    const animator = createAnimator(h.env);
    animator.start(1, nasty[0] ?? '', () => undefined);
    expect(h.element.writes.every((w) => typeof w === 'string')).toBe(true);
    expect(h.element.textContent).toBe(nasty[0]);
  });
});
