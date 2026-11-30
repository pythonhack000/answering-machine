// @project core
import { describe, expect, it } from 'vitest';
import { voiceFamily, voiceHash } from '../../src/shared/voice-hash';

describe('voiceHash', () => {
  it('gives the same 16 hex chars for the same input', async () => {
    const a = await voiceHash('en', 'Message recorded. Goodbye.');
    const b = await voiceHash('en', 'Message recorded. Goodbye.');
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it('changes with the voice family', async () => {
    const en = await voiceHash('en', 'Goodbye.');
    const ru = await voiceHash('ru', 'Goodbye.');
    expect(en).not.toBe(ru);
  });

  it('changes with the text', async () => {
    const a = await voiceHash('en', 'Goodbye.');
    const b = await voiceHash('en', 'Goodbye');
    expect(a).not.toBe(b);
  });

  it('ignores surrounding spaces', async () => {
    const plain = await voiceHash('ru', 'До свидания.');
    const padded = await voiceHash('ru', '  \n До свидания. \t ');
    expect(padded).toBe(plain);
  });
});

describe('voiceFamily', () => {
  it('keeps en as en', () => {
    expect(voiceFamily('en')).toBe('en');
  });

  it('maps ru to ru', () => {
    expect(voiceFamily('ru')).toBe('ru');
  });

  it('maps tg to the ru family', () => {
    expect(voiceFamily('tg')).toBe('ru');
  });
});
