// @project core
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { llamaNeurons, whisperNeurons } from '../../src/worker/neurons';

// W32 (US-07.5, design 3 table, O-11). Pins the shape of the Neuron estimates
// in neurons.ts (W33):
//
//   whisperNeurons(audioMs: number): number
//   llamaNeurons(inChars: number, outChars: number): number
//
// The prices are recalled, not verified (O-11), so the bands below are the
// design's working numbers with room for the safety margin. They check that
// the daily budget stays visible, not the exact price.

const WHISPER_PER_MIN = 46.63;

// Typical sizes from design 3, in tokens, converted at 3 characters per token
// (the same `ceil(chars / 3)` the estimate uses).
const CHARS_PER_TOKEN = 3;
const chars = (tokens: number): number => tokens * CHARS_PER_TOKEN;

describe('whisperNeurons', () => {
  it('is 0 for zero milliseconds', () => {
    expect(whisperNeurons(0)).toBe(0);
  });

  it('charges about 46.63 per minute, times the safety margin', () => {
    const perMinute = whisperNeurons(60_000);
    const ratio = perMinute / WHISPER_PER_MIN;
    // The margin errs high, and is small. 1.0 would mean no margin at all.
    expect(ratio).toBeGreaterThan(1);
    expect(ratio).toBeLessThanOrEqual(1.25);
  });

  it('is linear in duration', () => {
    expect(whisperNeurons(120_000)).toBeCloseTo(2 * whisperNeurons(60_000), 9);
    expect(whisperNeurons(30_000)).toBeCloseTo(whisperNeurons(60_000) / 2, 9);
  });

  it('is monotonic in duration', () => {
    let prev = -1;
    for (const ms of [0, 1, 500, 12_000, 60_000, 600_000]) {
      const n = whisperNeurons(ms);
      expect(n).toBeGreaterThan(prev);
      prev = n;
    }
  });

  it('puts one 12 s caller turn near 11 Neurons', () => {
    const n = whisperNeurons(12_000);
    expect(n).toBeGreaterThan(8);
    expect(n).toBeLessThan(14);
  });
});

describe('llamaNeurons', () => {
  it('is 0 for no input and no output', () => {
    expect(llamaNeurons(0, 0)).toBe(0);
  });

  it('is monotonic in input size', () => {
    let prev = -1;
    for (const inChars of [0, 1, 3, 4, 300, 3_000, 30_000]) {
      const n = llamaNeurons(inChars, 100);
      expect(n).toBeGreaterThanOrEqual(prev);
      prev = n;
    }
    expect(llamaNeurons(3_000, 100)).toBeGreaterThan(llamaNeurons(300, 100));
  });

  it('is monotonic in output size', () => {
    let prev = -1;
    for (const outChars of [0, 1, 3, 4, 300, 3_000, 30_000]) {
      const n = llamaNeurons(100, outChars);
      expect(n).toBeGreaterThanOrEqual(prev);
      prev = n;
    }
    expect(llamaNeurons(100, 3_000)).toBeGreaterThan(llamaNeurons(100, 300));
  });

  it('charges output tokens more than input tokens', () => {
    expect(llamaNeurons(0, 3_000)).toBeGreaterThan(llamaNeurons(3_000, 0));
  });

  it('uses ceil(chars / 3): 1 to 3 characters cost one token, 4 costs two', () => {
    expect(llamaNeurons(1, 0)).toBe(llamaNeurons(3, 0));
    expect(llamaNeurons(4, 0)).toBe(llamaNeurons(6, 0));
    expect(llamaNeurons(4, 0)).toBeGreaterThan(llamaNeurons(3, 0));
    expect(llamaNeurons(0, 1)).toBe(llamaNeurons(0, 3));
    expect(llamaNeurons(0, 4)).toBeGreaterThan(llamaNeurons(0, 3));
    // Two tokens cost twice one token.
    expect(llamaNeurons(6, 0)).toBeCloseTo(2 * llamaNeurons(3, 0), 9);
    expect(llamaNeurons(0, 6)).toBeCloseTo(2 * llamaNeurons(0, 3), 9);
  });

  // Llama 3.3 70B: about 40.3 Neurons (700 in, 80 out, with the 1.15 margin).
  it('puts a typical screening turn (700 in, 80 out) between 30 and 50', () => {
    const n = llamaNeurons(chars(700), chars(80));
    expect(n).toBeGreaterThanOrEqual(30);
    expect(n).toBeLessThanOrEqual(50);
  });

  // About 93.1 Neurons (1 500 in, 200 out, with the 1.15 margin).
  it('puts a typical classifier (1 500 in, 200 out) between 70 and 120', () => {
    const n = llamaNeurons(chars(1_500), chars(200));
    expect(n).toBeGreaterThanOrEqual(70);
    expect(n).toBeLessThanOrEqual(120);
  });
});

describe('a 10 minute Haunt', () => {
  it('costs under 1 500 Neurons for 40 turns of Whisper plus a Haunt model turn', () => {
    // Design 3: Haunt turn about 350 in, 50 out; Whisper for a 12 s caller turn.
    const perTurn = whisperNeurons(12_000) + llamaNeurons(chars(350), chars(50));
    const total = 40 * perTurn;
    expect(total).toBeGreaterThan(0);
    expect(total).toBeLessThan(1_500);
  });

  it('stays under 1 700 even with a 20 s upload on every one of the 40 turns', () => {
    // About 17.9 (Whisper) + 22.5 (70B Haunt turn) = 40.4 per turn, 1 615 in
    // total. That is about 16% of the 10 000 Neuron daily allowance.
    const perTurn = whisperNeurons(20_000) + llamaNeurons(chars(350), chars(50));
    expect(40 * perTurn).toBeLessThan(1_700);
  });
});

describe('constants', () => {
  it('carry a dated source comment in neurons.ts', () => {
    const file = fileURLToPath(new URL('../../src/worker/neurons.ts', import.meta.url));
    const text = readFileSync(file, 'utf8');
    // "Source: ... 2026-11-29 ..." as in design 3 (the date moves when the
    // smoke script re-checks the prices).
    expect(text).toMatch(/Source:[^\n]*\b\d{4}-\d{2}-\d{2}\b/);
    // Every price constant is named, so a grep finds what the comment covers.
    expect(text).toMatch(/46\.63/);
    expect(text).toMatch(/26[_,]?668/);
    expect(text).toMatch(/204[_,]?805/);
  });
});
