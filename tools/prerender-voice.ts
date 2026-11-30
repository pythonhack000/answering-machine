// Pre-renders every fixed machine line as an MP3 under public/voice/<hash>.mp3, so the
// lines cost no quota and play instantly. Run: npx vite-node tools/prerender-voice.ts
//
// Env: ELEVEN_KEY_FILE (path to a file holding the ElevenLabs key; used for en, ru and
// tg), CF_ACCOUNT and CF_TOKEN (Workers AI Aura luna, the English fallback when
// ElevenLabs returns nothing). Neither key nor token is printed.
// English order: ElevenLabs, then Aura luna, then the browser voice at run time.
// Russian and Tajik: ElevenLabs, then the browser voice.
// Lines with a digit or a '{' placeholder are never pre-rendered, so none is ever sent
// to ElevenLabs (the browser voice, or Aura at run time for English, speaks them).
// Re-running skips files that already exist. --force-family=en (or ru) re-renders that
// family even when files exist; a failed re-render keeps the old file.

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

import type { Lang, TemplateKey } from '../src/core/types';
import { I18N, STALL_COUNT } from '../src/shared/i18n';
import type { I18nKey } from '../src/shared/i18n';
import { PAGES } from '../src/shared/pages';
import { voiceFamily, voiceHash } from '../src/shared/voice-hash';
import type { VoiceFamily } from '../src/shared/voice-hash';
import { TTS_MODEL, TTS_SPEAKER } from '../src/worker/tts';
import {
  ELEVEN_FORMAT,
  ELEVEN_MODEL,
  ELEVEN_ORIGIN,
  ELEVEN_VOICE_ID,
} from '../src/worker/tts-eleven';

const OUT_DIR = 'public/voice';
const MANIFEST = 'src/shared/voice-manifest.ts';
const PAUSE_MS = 300;
const RETRY_MS = 3000;
const LANGS: readonly Lang[] = ['en', 'ru', 'tg'];

// A Record forces this list to cover every TemplateKey at compile time.
const TEMPLATE_KEYS_RECORD: Record<TemplateKey, true> = {
  greeting: true,
  didnt_catch: true,
  ask_who: true,
  ask_reason: true,
  ask_more: true,
  ask_number: true,
  readback: true,
  readback_retry: true,
  closing: true,
  not_secrets: true,
  i_am_machine: true,
  cant_answer: true,
  emergency: true,
  snoozed: true,
  heard_before: true,
  haunt_drop: true,
  haunt_end: true,
  out_of_tape: true,
  not_taking_calls: true,
};
const TEMPLATE_KEYS = Object.keys(TEMPLATE_KEYS_RECORD) as TemplateKey[];

// The digit rule: a line with a digit is dropped here, so it never reaches ElevenLabs.
const HAS_DIGIT = /\p{Nd}/u;

interface Line {
  readonly family: VoiceFamily;
  readonly text: string;
  readonly hash: string;
}

function parseForce(): VoiceFamily | null {
  const arg = process.argv.slice(2).find((a) => a.startsWith('--force-family'));
  if (arg === undefined) return null;
  const value = arg.split('=')[1];
  if (value === 'en' || value === 'ru') return value;
  console.error('--force-family must be en or ru.');
  process.exit(1);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function envOrExit(name: string): string {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') {
    console.error(`Missing environment variable ${name}.`);
    process.exit(1);
  }
  return v.trim();
}

async function buildLines(): Promise<Line[]> {
  const seen = new Set<string>();
  const lines: Line[] = [];
  const add = async (lang: Lang, key: I18nKey): Promise<void> => {
    const text = (I18N[lang] as Readonly<Record<string, string | undefined>>)[key]?.trim();
    if (text === undefined || text === '') return;
    if (HAS_DIGIT.test(text) || text.includes('{')) return;
    const family = voiceFamily(lang);
    const hash = await voiceHash(family, text);
    if (seen.has(hash)) return;
    seen.add(hash);
    lines.push({ family, text, hash });
  };
  for (const lang of LANGS) {
    for (const key of TEMPLATE_KEYS) {
      if (key === 'greeting') {
        for (const page of Object.values(PAGES)) await add(lang, page.greetingKey);
      } else {
        await add(lang, key);
      }
    }
    for (let i = 0; i < STALL_COUNT; i += 1) await add(lang, `stall_${i}` as I18nKey);
  }
  return lines;
}

// Workers AI Aura luna, the English fallback. Returns MP3 bytes, 'rate' on HTTP 429, or
// null on any other failure.
async function renderAura(
  account: string,
  token: string,
  text: string,
): Promise<Buffer | 'rate' | null> {
  const url = `https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${TTS_MODEL}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, speaker: TTS_SPEAKER }),
  });
  if (res.status === 429) return 'rate';
  if (res.status !== 200) {
    console.error(`  Workers AI answered HTTP ${res.status}.`);
    return null;
  }
  const type = (res.headers.get('Content-Type') ?? '').toLowerCase();
  if (type.startsWith('application/json')) {
    // Some API versions wrap the audio as base64 under result.audio.
    const body = (await res.json()) as { result?: { audio?: unknown } };
    const audio = body.result?.audio;
    return typeof audio === 'string' && audio !== '' ? Buffer.from(audio, 'base64') : null;
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  return bytes.length > 0 ? bytes : null;
}

// Same voice (Sarah) and model (eleven_flash_v2_5) for en, ru and tg.
async function renderEleven(key: string, text: string): Promise<Buffer | 'rate' | null> {
  const url = `${ELEVEN_ORIGIN}/v1/text-to-speech/${ELEVEN_VOICE_ID}?output_format=${ELEVEN_FORMAT}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'xi-api-key': key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
    body: JSON.stringify({ text, model_id: ELEVEN_MODEL }),
  });
  if (res.status === 429) return 'rate';
  if (res.status !== 200) {
    console.error(`  ElevenLabs answered HTTP ${res.status}.`);
    return null;
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  return bytes.length > 0 ? bytes : null;
}

// One call, one retry after a pause on HTTP 429. Any throw or failure gives null.
async function withRetry(
  call: () => Promise<Buffer | 'rate' | null>,
  count: () => void,
): Promise<Buffer | null> {
  let result: Buffer | 'rate' | null;
  try {
    count();
    result = await call();
    if (result === 'rate') {
      await sleep(RETRY_MS);
      count();
      result = await call();
    }
  } catch {
    result = null;
  }
  return result === 'rate' ? null : result;
}

async function main(): Promise<void> {
  const force = parseForce();
  const lines = await buildLines();
  await mkdir(OUT_DIR, { recursive: true });

  const pending = lines.filter(
    (l) => l.family === force || !existsSync(`${OUT_DIR}/${l.hash}.mp3`),
  );
  const needEn = pending.some((l) => l.family === 'en');
  const needRu = pending.some((l) => l.family === 'ru');

  // The ElevenLabs key is required for ru and tg. For en it is optional, because Aura
  // luna can stand in.
  const keyFile = (process.env['ELEVEN_KEY_FILE'] ?? '').trim();
  if (needRu && keyFile === '') envOrExit('ELEVEN_KEY_FILE');
  let elevenKey = '';
  if (keyFile !== '' && (needEn || needRu)) {
    elevenKey = (await readFile(keyFile, 'utf8')).trim();
    if (elevenKey === '') {
      console.error('The ELEVEN_KEY_FILE file is empty.');
      process.exit(1);
    }
  }
  const account = (process.env['CF_ACCOUNT'] ?? '').trim();
  const token = (process.env['CF_TOKEN'] ?? '').trim();
  const auraReady = account !== '' && token !== '';
  if (needEn && elevenKey === '' && !auraReady) {
    console.error('English needs ELEVEN_KEY_FILE, or CF_ACCOUNT and CF_TOKEN.');
    process.exit(1);
  }

  const rendered: Record<VoiceFamily, number> = { en: 0, ru: 0 };
  const chars: Record<VoiceFamily, number> = { en: 0, ru: 0 };
  let auraRendered = 0;
  let auraChars = 0;
  const failed: string[] = [];

  for (const line of pending) {
    const length = Array.from(line.text).length;
    let audio: Buffer | null = null;
    let viaAura = false;
    if (elevenKey !== '') {
      audio = await withRetry(
        () => renderEleven(elevenKey, line.text),
        () => {
          chars[line.family] += length;
        },
      );
    }
    // Only English falls back to Aura. ru and tg fall through to the browser voice.
    if (audio === null && line.family === 'en' && auraReady) {
      audio = await withRetry(
        () => renderAura(account, token, line.text),
        () => {
          auraChars += length;
        },
      );
      viaAura = audio !== null;
    }
    if (audio === null) {
      failed.push(line.hash);
      console.error(`Failed: ${line.family} ${line.hash}`);
    } else {
      await writeFile(`${OUT_DIR}/${line.hash}.mp3`, audio);
      if (viaAura) auraRendered += 1;
      else rendered[line.family] += 1;
    }
    await sleep(PAUSE_MS);
  }

  const have = lines.filter((l) => existsSync(`${OUT_DIR}/${l.hash}.mp3`)).map((l) => l.hash);
  const sorted = [...new Set(have)].sort();
  const manifest =
    `// GENERATED by tools/prerender-voice.ts. Do not edit by hand.\n` +
    `// Hashes of the fixed machine lines that have a file in public/voice/<hash>.mp3.\n\n` +
    `export const PRERENDERED: ReadonlySet<string> = new Set<string>([\n` +
    sorted.map((h) => `  '${h}',\n`).join('') +
    `]);\n`;
  await writeFile(MANIFEST, manifest);

  const total = (f: VoiceFamily): number => lines.filter((l) => l.family === f).length;
  console.log(`Lines: en ${total('en')}, ru ${total('ru')} (ru family covers ru and tg).`);
  console.log(
    `Rendered now with ElevenLabs: en ${rendered.en}, ru ${rendered.ru}. ` +
      `With Aura luna (en fallback): ${auraRendered}.`,
  );
  console.log(
    `Already on disk: ${lines.length - pending.length}. Failed: ${failed.length}.` +
      (force === null ? '' : ` Forced family: ${force}.`),
  );
  console.log(
    `Characters sent: ElevenLabs en ${chars.en}, ru ${chars.ru}, ` +
      `total ${chars.en + chars.ru}; Aura ${auraChars}.`,
  );
  console.log(`Manifest: ${sorted.length} hashes in ${MANIFEST}.`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch(() => {
  console.error('prerender-voice failed.');
  process.exit(1);
});
