import { describe, expect, it } from 'vitest';
import { initialModel } from '../../src/call/model/initial';
import type { BootParams } from '../../src/call/model/initial';
import type { Support } from '../../src/call/model/types';

const OK: Support = { ok: true };

const boot = (overrides: Partial<BootParams> = {}): BootParams => ({
  pickedLang: 'en',
  page: 'default',
  support: OK,
  reducedMotion: false,
  ...overrides,
});

describe('initialModel', () => {
  it('starts on the intro stage with the given support and the mic not blocked', () => {
    const m = initialModel(boot());
    expect(m.stage).toEqual({ tag: 'intro', support: OK, micBlocked: false });
  });

  it('carries an unsupported browser into the intro stage unchanged', () => {
    const support: Support = { ok: false, reason: 'no_recorder' };
    const m = initialModel(boot({ support }));
    expect(m.stage).toEqual({ tag: 'intro', support, micBlocked: false });
  });

  it('sets chromeLang equal to pickedLang', () => {
    for (const lang of ['en', 'ru', 'tg'] as const) {
      const m = initialModel(boot({ pickedLang: lang }));
      expect(m.pickedLang).toBe(lang);
      expect(m.chromeLang).toBe(lang);
    }
  });

  it('keeps the page', () => {
    expect(initialModel(boot({ page: 'default' })).page).toBe('default');
    expect(initialModel(boot({ page: 'page100' })).page).toBe('page100');
  });

  it('keeps reducedMotion', () => {
    expect(initialModel(boot({ reducedMotion: true })).reducedMotion).toBe(true);
    expect(initialModel(boot({ reducedMotion: false })).reducedMotion).toBe(false);
  });

  it('starts the line counter at 0', () => {
    expect(initialModel(boot()).nextLineId).toBe(0);
  });

  it('survives a JSON round trip unchanged', () => {
    const variants: BootParams[] = [
      boot(),
      boot({ pickedLang: 'tg', page: 'page100', reducedMotion: true }),
      boot({ pickedLang: 'ru', support: { ok: false, reason: 'insecure' } }),
    ];
    for (const b of variants) {
      const m = initialModel(b);
      expect(JSON.parse(JSON.stringify(m))).toEqual(m);
    }
  });
});
