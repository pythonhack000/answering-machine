import { describe, expect, it } from 'vitest';
import { VOICE_STYLE } from '../../src/call/constants';
import {
  pickVoice,
  planUtterance,
  speechLang,
  type VoiceChoice,
  type VoiceInfo,
} from '../../src/call/speech/voices';

function voice(name: string, lang: string, o: { local?: boolean; isDefault?: boolean } = {}): VoiceInfo {
  return { name, lang, localService: o.local ?? false, isDefault: o.isDefault ?? false };
}

function chosen(choice: VoiceChoice): VoiceInfo {
  if (choice.tag !== 'voice') throw new Error(`expected a voice, got ${choice.tag}`);
  return choice.voice;
}

describe('speechLang', () => {
  it('maps en to en-US', () => {
    expect(speechLang('en')).toBe('en-US');
  });

  it('maps ru to ru-RU', () => {
    expect(speechLang('ru')).toBe('ru-RU');
  });

  it('maps tg to ru-RU, because no Tajik voice exists', () => {
    expect(speechLang('tg')).toBe('ru-RU');
  });
});

describe('pickVoice normalisation', () => {
  it('matches a ru_RU voice with an underscore (Android Chrome)', () => {
    const v = voice('Android Russian', 'ru_RU', { local: true });
    expect(chosen(pickVoice([v], 'ru'))).toBe(v);
  });

  it('matches an en_US voice with an underscore as an exact match', () => {
    const exact = voice('US', 'en_US', { local: true });
    const other = voice('GB', 'en-GB', { local: true });
    // Exact (en_US) beats subtag (en-GB) only if the underscore was normalised.
    expect(chosen(pickVoice([other, exact], 'en'))).toBe(exact);
  });

  it('ignores the case of the voice language', () => {
    const v = voice('Shouty', 'RU-ru');
    expect(chosen(pickVoice([v], 'ru'))).toBe(v);
  });

  it('ignores case and underscore together', () => {
    const v = voice('Mixed', 'EN_us', { local: true });
    expect(chosen(pickVoice([voice('GB', 'en-GB', { local: true }), v], 'en'))).toBe(v);
  });
});

describe('pickVoice preference order', () => {
  // Changed on purpose: local service now outranks network, after the novelty key.
  it('a local voice beats an equal network voice, in either list order', () => {
    const remote = voice('remote', 'ru-RU');
    const local = voice('local', 'ru-RU', { local: true });
    expect(chosen(pickVoice([remote, local], 'ru'))).toBe(local);
    expect(chosen(pickVoice([local, remote], 'ru'))).toBe(local);
  });

  it('a local voice of the same language beats a network voice of the exact locale', () => {
    const subtagLocal = voice('kz', 'ru-KZ', { local: true });
    const exactRemote = voice('ru', 'ru-RU');
    expect(chosen(pickVoice([subtagLocal, exactRemote], 'ru'))).toBe(subtagLocal);
  });

  it('exact locale beats same language', () => {
    const subtagLocal = voice('kz', 'ru-KZ', { local: true });
    const exactLocal = voice('ru', 'ru-RU', { local: true });
    expect(chosen(pickVoice([subtagLocal, exactLocal], 'ru'))).toBe(exactLocal);
  });

  it('exact locale beats same language when listed the other way round', () => {
    const subtagRemote = voice('gb', 'en-GB');
    const exactLocal = voice('us', 'en-US', { local: true });
    expect(chosen(pickVoice([subtagRemote, exactLocal], 'en'))).toBe(exactLocal);
  });

  it('falls back to a subtag remote voice when nothing better exists', () => {
    const v = voice('gb', 'en-GB');
    expect(chosen(pickVoice([voice('ru', 'ru-RU', { local: true }), v], 'en'))).toBe(v);
  });

  it('accepts a bare language code as a subtag match', () => {
    const v = voice('bare', 'en');
    expect(chosen(pickVoice([v], 'en'))).toBe(v);
  });

  it('the full order holds: quality, then exact locale, then default (all local)', () => {
    const plainDefault = voice('Plain', 'en-US', { local: true, isDefault: true });
    const plainExact = voice('Plain2', 'en-US', { local: true });
    const plainSubtag = voice('Plain3', 'en-GB', { local: true });
    const qualitySubtag = voice('Google UK English Female', 'en-GB', { local: true });
    const qualityExact = voice('Google US English', 'en-US', { local: true });
    const all = [plainSubtag, plainExact, plainDefault, qualitySubtag, qualityExact];
    expect(chosen(pickVoice(all, 'en'))).toBe(qualityExact);
    expect(chosen(pickVoice([plainSubtag, plainExact, plainDefault, qualitySubtag], 'en'))).toBe(
      qualitySubtag,
    );
    expect(chosen(pickVoice([plainSubtag, plainExact, plainDefault], 'en'))).toBe(plainDefault);
    expect(chosen(pickVoice([plainSubtag, plainExact], 'en'))).toBe(plainExact);
    expect(chosen(pickVoice([plainSubtag], 'en'))).toBe(plainSubtag);
  });
});

describe('pickVoice quality', () => {
  // Changed on purpose: the three tests below used to expect the network voice.
  it('local Milena beats the network Chrome Google voice for Russian', () => {
    const milena = voice('Milena', 'ru-RU', { local: true });
    const google = voice('Google русский', 'ru-RU');
    expect(chosen(pickVoice([milena, google], 'ru'))).toBe(milena);
    expect(chosen(pickVoice([google, milena], 'ru'))).toBe(milena);
  });

  it('local Samantha beats the network Google US English (the live Chrome macOS bug)', () => {
    const samantha = voice('Samantha', 'en-US', { local: true, isDefault: true });
    const google = voice('Google US English', 'en-US');
    expect(chosen(pickVoice([samantha, google], 'en'))).toBe(samantha);
    expect(chosen(pickVoice([google, samantha], 'en'))).toBe(samantha);
  });

  it('a local Google voice (Android) still beats other local voices', () => {
    const google = voice('Google US English', 'en-US', { local: true });
    const other = voice('Plain', 'en-US', { local: true, isDefault: true });
    expect(chosen(pickVoice([other, google], 'en'))).toBe(google);
  });

  it('local system voices beat Edge Natural network voices', () => {
    const svetlana = voice('Microsoft Svetlana Online (Natural) - Russian (Russia)', 'ru-RU');
    const irina = voice('Microsoft Irina - Russian (Russia)', 'ru-RU', { local: true });
    expect(chosen(pickVoice([irina, svetlana], 'ru'))).toBe(irina);
    const aria = voice('Microsoft Aria Online (Natural) - English (United States)', 'en-US');
    const zira = voice('Microsoft Zira - English (United States)', 'en-US', { local: true });
    expect(chosen(pickVoice([zira, aria], 'en'))).toBe(zira);
  });

  it('recognises Neural, Premium, Enhanced and Siri names', () => {
    for (const name of ['Foo Neural', 'Foo (Premium)', 'Foo (Enhanced)', 'Siri Voice 1']) {
      const good = voice(name, 'en-US', { local: true });
      const plain = voice('Plain', 'en-US', { local: true, isDefault: true });
      expect(chosen(pickVoice([plain, good], 'en'))).toBe(good);
    }
  });

  it('quality beats exact locale', () => {
    const plainExact = voice('Plain', 'en-US', { local: true });
    const googleUk = voice('Google UK English Female', 'en-GB', { local: true });
    expect(chosen(pickVoice([plainExact, googleUk], 'en'))).toBe(googleUk);
  });

  it('keeps Milena when it is the only Russian voice', () => {
    const milena = voice('Milena', 'ru-RU', { local: true });
    const list = [voice('Samantha', 'en-US', { local: true }), milena];
    expect(chosen(pickVoice(list, 'ru'))).toBe(milena);
    expect(chosen(pickVoice(list, 'tg'))).toBe(milena);
  });
});

describe('pickVoice novelty voices', () => {
  const novelty = [
    'Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Wobble', 'Eddy',
    'Flo', 'Fred', 'Good News', 'Grandma', 'Grandpa', 'Jester', 'Junior', 'Kathy', 'Organ',
    'Superstar', 'Ralph', 'Reed', 'Rocko', 'Sandy', 'Shelley', 'Trinoids', 'Whisper', 'Zarvox',
  ];

  it('never picks a novelty voice when Samantha fits, wherever it is listed', () => {
    const samantha = voice('Samantha', 'en-US', { local: true });
    for (const name of novelty) {
      const n = voice(name, 'en-US', { local: true, isDefault: true });
      expect(chosen(pickVoice([n, samantha], 'en'))).toBe(samantha);
      expect(chosen(pickVoice([samantha, n], 'en'))).toBe(samantha);
    }
  });

  it('never picks a novelty voice over a same-language voice of another locale', () => {
    const n = voice('Bubbles', 'en-US', { local: true });
    const gb = voice('Daniel', 'en-GB', { local: true });
    expect(chosen(pickVoice([n, gb], 'en'))).toBe(gb);
  });

  it('matches novelty names with a locale suffix and any case', () => {
    const n = voice('Eddy (English (US))', 'en-US', { local: true });
    const m = voice('BUBBLES', 'en-US', { local: true });
    const samantha = voice('Samantha', 'en-US', { local: true });
    expect(chosen(pickVoice([n, m, samantha], 'en'))).toBe(samantha);
  });

  it('does not treat a name that only contains a novelty word as novelty', () => {
    const v = voice('Alberta', 'en-US', { local: true });
    const other = voice('Zed', 'en-US', { local: true });
    expect(chosen(pickVoice([v, other], 'en'))).toBe(v);
  });

  it('still returns a novelty voice when it is the only fit', () => {
    const n = voice('Bubbles', 'en-US', { local: true });
    expect(chosen(pickVoice([voice('Milena', 'ru-RU', { local: true }), n], 'en'))).toBe(n);
  });

  it('a macOS-style English list resolves to a non-novelty voice', () => {
    const list = [...novelty, 'Samantha', 'Alex', 'Daniel'].map((n) =>
      voice(n, 'en-US', { local: true, isDefault: n === 'Albert' }),
    );
    const picked = chosen(pickVoice(list, 'en'));
    expect(novelty).not.toContain(picked.name);
    expect(picked.name).toBe('Samantha');
  });
});

describe('pickVoice ties', () => {
  it('isDefault wins a tie in the same tier', () => {
    const first = voice('first', 'en-US', { local: true });
    const def = voice('default', 'en-US', { local: true, isDefault: true });
    expect(chosen(pickVoice([first, def], 'en'))).toBe(def);
  });

  it('isDefault does not beat a better locale', () => {
    const defSubtag = voice('default', 'en-GB', { isDefault: true });
    const exact = voice('exact', 'en-US', { local: true });
    expect(chosen(pickVoice([defSubtag, exact], 'en'))).toBe(exact);
  });

  it('isDefault does not beat quality', () => {
    const def = voice('default', 'en-US', { local: true, isDefault: true });
    const google = voice('Google US English', 'en-US', { local: true });
    expect(chosen(pickVoice([def, google], 'en'))).toBe(google);
  });

  it('list order breaks the tie when no voice is the default', () => {
    const a = voice('a', 'ru-RU', { local: true });
    const b = voice('b', 'ru-RU', { local: true });
    expect(chosen(pickVoice([a, b], 'ru'))).toBe(a);
    expect(chosen(pickVoice([b, a], 'ru'))).toBe(b);
  });

  it('list order breaks the tie between two defaults', () => {
    const a = voice('a', 'ru-RU', { local: true, isDefault: true });
    const b = voice('b', 'ru-RU', { local: true, isDefault: true });
    expect(chosen(pickVoice([a, b], 'ru'))).toBe(a);
  });
});

describe('pickVoice with no usable voice', () => {
  it('gives engine_default for an empty list', () => {
    expect(pickVoice([], 'en')).toEqual({ tag: 'engine_default' });
    expect(pickVoice([], 'ru')).toEqual({ tag: 'engine_default' });
    expect(pickVoice([], 'tg')).toEqual({ tag: 'engine_default' });
  });

  it('gives none for a non-empty list with no match', () => {
    expect(pickVoice([voice('de', 'de-DE', { local: true })], 'en')).toEqual({ tag: 'none' });
    expect(pickVoice([voice('en', 'en-US', { local: true })], 'ru')).toEqual({ tag: 'none' });
  });

  it('does not treat a longer subtag as a match (english is not en)', () => {
    expect(pickVoice([voice('odd', 'eng-US')], 'en')).toEqual({ tag: 'none' });
  });
});

describe('pickVoice for Tajik', () => {
  it('gives tg a Russian voice', () => {
    const ru = voice('ru', 'ru-RU', { local: true });
    expect(chosen(pickVoice([voice('en', 'en-US', { local: true }), ru], 'tg'))).toBe(ru);
  });

  it('does not pick a Tajik voice for tg, because the page speaks Russian', () => {
    expect(pickVoice([voice('tg', 'tg-TJ', { local: true })], 'tg')).toEqual({ tag: 'none' });
  });

  it('gives engine_default for tg when the list is empty', () => {
    expect(pickVoice([], 'tg')).toEqual({ tag: 'engine_default' });
  });

  it('gives none for tg when there is no Russian voice', () => {
    expect(pickVoice([voice('en', 'en-US', { local: true })], 'tg')).toEqual({ tag: 'none' });
  });
});

describe('planUtterance', () => {
  const line = (over: Partial<{ text: string; lang: 'en' | 'ru' | 'tg'; style: 'normal' | 'possessed' }> = {}) => ({
    id: 1,
    text: over.text ?? 'Who is calling, please?',
    lang: over.lang ?? ('en' as const),
    style: over.style ?? ('normal' as const),
    clip: false,
  });
  const enVoice = voice('en', 'en-US', { local: true });
  const choice: VoiceChoice = { tag: 'voice', voice: enVoice };

  it('uses the normal rate and pitch for style normal', () => {
    const plan = planUtterance(line({ style: 'normal' }), choice);
    expect(plan?.rate).toBe(VOICE_STYLE.normal.rate);
    expect(plan?.pitch).toBe(VOICE_STYLE.normal.pitch);
  });

  it('uses the possessed rate and pitch for style possessed', () => {
    const plan = planUtterance(line({ style: 'possessed' }), choice);
    expect(plan?.rate).toBe(VOICE_STYLE.possessed.rate);
    expect(plan?.pitch).toBe(VOICE_STYLE.possessed.pitch);
  });

  it('style changes only rate and pitch', () => {
    const normal = planUtterance(line({ style: 'normal' }), choice);
    const possessed = planUtterance(line({ style: 'possessed' }), choice);
    expect(normal).not.toBeNull();
    expect(possessed).not.toBeNull();
    expect({ ...possessed, rate: 0, pitch: 0 }).toEqual({ ...normal, rate: 0, pitch: 0 });
  });

  it('returns null for a none choice', () => {
    expect(planUtterance(line(), { tag: 'none' })).toBeNull();
    expect(planUtterance(line({ style: 'possessed' }), { tag: 'none' })).toBeNull();
  });

  it('passes the text through unchanged', () => {
    const text = '  Hello <b>there</b>.  Digits: 1 2 3\nnext  ';
    expect(planUtterance(line({ text }), choice)?.text).toBe(text);
  });

  it('passes Tajik text through unchanged and speaks it as ru-RU', () => {
    const text = 'Шумо кистед? Ӣ ӯ қ ғ ҳ ҷ';
    const ru = voice('ru', 'ru-RU', { local: true });
    const plan = planUtterance(line({ text, lang: 'tg' }), { tag: 'voice', voice: ru });
    expect(plan?.text).toBe(text);
    expect(plan?.bcp47).toBe('ru-RU');
  });

  it('sets the BCP 47 tag from the line language', () => {
    expect(planUtterance(line({ lang: 'en' }), choice)?.bcp47).toBe('en-US');
    expect(planUtterance(line({ lang: 'ru' }), choice)?.bcp47).toBe('ru-RU');
  });

  it('carries the chosen voice', () => {
    expect(planUtterance(line(), choice)?.voice).toBe(enVoice);
  });

  it('plans with a null voice for engine_default', () => {
    const plan = planUtterance(line(), { tag: 'engine_default' });
    expect(plan).not.toBeNull();
    expect(plan?.voice).toBeNull();
    expect(plan?.bcp47).toBe('en-US');
  });
});
