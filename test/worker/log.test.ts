// @project core
import { describe, expect, it } from 'vitest';
import { makeLog } from '../../src/worker/log';

// W22 (US-05.1). The logger writes one JSON line per event: an event name and
// integer counts, nothing else. `makeLog(sink)` takes the sink as an argument
// so the test never touches `console` (only log.ts may, `lint:worker`).
//
// Contract pinned here, because the task text leaves it open:
// - the sink receives one string per call, the JSON text of the line, with no
//   newline inside it;
// - an event name outside `[a-z_]+` writes no line at all;
// - a count that is not an integer is dropped, the other counts still go out;
// - a count named `event` is dropped, so counts can never overwrite the name.

function setup() {
  const lines: string[] = [];
  const log = makeLog((line: string) => {
    lines.push(line);
  });
  return { lines, log };
}

function parse(line: string | undefined): Record<string, unknown> {
  expect(line).toBeDefined();
  return JSON.parse(line as string) as Record<string, unknown>;
}

describe('makeLog: shape of a line', () => {
  it('writes one JSON line with the event name only when there are no counts', () => {
    const { lines, log } = setup();
    log('turn');
    expect(lines).toHaveLength(1);
    expect(parse(lines[0])).toEqual({ event: 'turn' });
  });

  it('writes the event name and integer counts as flat fields', () => {
    const { lines, log } = setup();
    log('turn', { modelCalls: 1, audioMs: 7400 });
    expect(parse(lines[0])).toEqual({
      event: 'turn',
      modelCalls: 1,
      audioMs: 7400,
    });
  });

  it('writes a single line: no newline inside, one sink call per event', () => {
    const { lines, log } = setup();
    log('sweep', { ended: 3 });
    log('sweep', { ended: 0 });
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.includes('\n')).toBe(false);
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('keeps zero and negative integers', () => {
    const { lines, log } = setup();
    log('retention', { deleted: 0, delta: -2 });
    expect(parse(lines[0])).toEqual({ event: 'retention', deleted: 0, delta: -2 });
  });

  it('accepts an empty counts object', () => {
    const { lines, log } = setup();
    log('unhandled', {});
    expect(parse(lines[0])).toEqual({ event: 'unhandled' });
  });

  it('puts the event first in the line', () => {
    const { lines, log } = setup();
    log('turn', { modelCalls: 1 });
    expect(lines[0]?.startsWith('{"event":"turn"')).toBe(true);
  });
});

describe('makeLog: counts must be integers', () => {
  const BAD: ReadonlyArray<readonly [string, unknown]> = [
    ['a string', '3'],
    ['a numeric string', '1'],
    ['an object', { a: 1 }],
    ['an array', [1]],
    ['null', null],
    ['undefined', undefined],
    ['a boolean', true],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a bigint', 5n],
  ];

  for (const [name, value] of BAD) {
    it(`drops a count that is ${name}`, () => {
      const { lines, log } = setup();
      log('turn', { bad: value as never, good: 2 });
      expect(parse(lines[0])).toEqual({ event: 'turn', good: 2 });
    });
  }

  it('never lets a dropped value reach the line text', () => {
    const { lines, log } = setup();
    log('turn', { note: '+992900000000' as never });
    expect(lines[0]).not.toContain('992');
    expect(parse(lines[0])).toEqual({ event: 'turn' });
  });
});

describe('makeLog: event names are limited to [a-z_]+', () => {
  it('accepts lower-case letters and underscores', () => {
    const { lines, log } = setup();
    log('whisper_failed');
    log('bad_state');
    expect(lines.map((l) => parse(l)['event'])).toEqual([
      'whisper_failed',
      'bad_state',
    ]);
  });

  const BAD_NAMES = [
    '',
    'Turn',
    'turn2',
    'turn-ok',
    'turn ok',
    'turn\n{"event":"fake"}',
    '+992900000000',
    '{"a":1}',
    'turn.',
    'événement',
    'событие',
  ];

  for (const name of BAD_NAMES) {
    it(`writes no line for the event name ${JSON.stringify(name)}`, () => {
      const { lines, log } = setup();
      log(name, { n: 1 });
      expect(lines).toHaveLength(0);
    });
  }
});

describe('makeLog: no other field is accepted', () => {
  it('drops a count named event, so it cannot overwrite the event name', () => {
    const { lines, log } = setup();
    log('turn', { event: 9, n: 1 } as never);
    expect(parse(lines[0])).toEqual({ event: 'turn', n: 1 });
  });

  it('ignores extra arguments after the counts', () => {
    const { lines, log } = setup();
    (log as (...args: unknown[]) => void)('turn', { n: 1 }, 'transcript text', {
      phone: '+992 90 000 0000',
    });
    expect(parse(lines[0])).toEqual({ event: 'turn', n: 1 });
    expect(lines[0]).not.toContain('transcript');
    expect(lines[0]).not.toContain('992');
  });

  it('does not read inherited properties of the counts object', () => {
    const { lines, log } = setup();
    const counts = Object.create({ inherited: 5 }) as Record<string, number>;
    counts['own'] = 1;
    log('turn', counts);
    expect(parse(lines[0])).toEqual({ event: 'turn', own: 1 });
  });

  it('does not let a __proto__ key change the shape of the line', () => {
    const { lines, log } = setup();
    const counts = JSON.parse('{"__proto__": 1, "n": 2}') as Record<string, number>;
    log('turn', counts);
    const out = parse(lines[0]);
    expect(out['event']).toBe('turn');
    expect(Object.keys(out).every((k) => k === 'event' || k === 'n')).toBe(true);
  });

  it('writes only the event field and integer fields, for any mixed input', () => {
    const { lines, log } = setup();
    log('mixed', {
      a: 1,
      b: 'x' as never,
      c: { d: 1 } as never,
      e: 2,
    });
    const out = parse(lines[0]);
    expect(Object.keys(out).sort()).toEqual(['a', 'e', 'event']);
    for (const [key, value] of Object.entries(out)) {
      if (key !== 'event') expect(Number.isInteger(value)).toBe(true);
    }
  });
});

describe('makeLog: the sink', () => {
  it('does not throw when the counts object is missing', () => {
    const { log } = setup();
    expect(() => log('turn')).not.toThrow();
  });

  it('does not throw for an invalid name or invalid counts', () => {
    const { log } = setup();
    expect(() => log('Bad Name', null as never)).not.toThrow();
    expect(() => log('turn', 'oops' as never)).not.toThrow();
  });

  it('calls the sink once per accepted event and never for a rejected one', () => {
    let calls = 0;
    const log = makeLog(() => {
      calls += 1;
    });
    log('a');
    log('B');
    log('c', { n: 1 });
    expect(calls).toBe(2);
  });
});
