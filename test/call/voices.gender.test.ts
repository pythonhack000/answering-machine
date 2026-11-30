import { describe, expect, it } from 'vitest';
import { pickVoice, type VoiceChoice, type VoiceInfo } from '../../src/call/speech/voices';

function voice(name: string, lang: string, o: { local?: boolean; isDefault?: boolean } = {}): VoiceInfo {
  return { name, lang, localService: o.local ?? false, isDefault: o.isDefault ?? false };
}

function chosen(choice: VoiceChoice): VoiceInfo {
  if (choice.tag !== 'voice') throw new Error(`expected a voice, got ${choice.tag}`);
  return choice.voice;
}

describe('pickVoice prefers female voices', () => {
  it('picks Samantha (en-US) over Daniel (en-GB), in either list order', () => {
    const daniel = voice('Daniel', 'en-GB', { local: true });
    const samantha = voice('Samantha', 'en-US', { local: true });
    expect(chosen(pickVoice([daniel, samantha], 'en'))).toBe(samantha);
    expect(chosen(pickVoice([samantha, daniel], 'en'))).toBe(samantha);
  });

  it('picks Samantha over a default Daniel', () => {
    const daniel = voice('Daniel', 'en-GB', { local: true, isDefault: true });
    const samantha = voice('Samantha', 'en-US', { local: true });
    expect(chosen(pickVoice([daniel, samantha], 'en'))).toBe(samantha);
  });

  it('picks Google US English over Google UK English Male, in either list order', () => {
    const male = voice('Google UK English Male', 'en-GB');
    const us = voice('Google US English', 'en-US');
    expect(chosen(pickVoice([male, us], 'en'))).toBe(us);
    expect(chosen(pickVoice([us, male], 'en'))).toBe(us);
  });

  it('picks Milena over Yuri for Russian, in either list order', () => {
    const yuri = voice('Yuri', 'ru-RU', { local: true });
    const milena = voice('Milena', 'ru-RU', { local: true });
    expect(chosen(pickVoice([yuri, milena], 'ru'))).toBe(milena);
    expect(chosen(pickVoice([milena, yuri], 'ru'))).toBe(milena);
  });

  it('picks Milena over Yuri for Tajik, which is read with a Russian voice', () => {
    const yuri = voice('Yuri', 'ru-RU', { local: true });
    const milena = voice('Milena', 'ru-RU', { local: true });
    expect(chosen(pickVoice([yuri, milena], 'tg'))).toBe(milena);
  });

  it('a novelty female voice still loses to a normal male one, in either list order', () => {
    const daniel = voice('Daniel', 'en-GB', { local: true });
    for (const name of ['Kathy', 'Shelley', 'Sandy', 'Grandma']) {
      const novelty = voice(name, 'en-US', { local: true, isDefault: true });
      expect(chosen(pickVoice([novelty, daniel], 'en'))).toBe(daniel);
      expect(chosen(pickVoice([daniel, novelty], 'en'))).toBe(daniel);
    }
  });
});
