// Offline check that the pre-rendered voice files match the fixed machine lines.
// Run: npx vite-node tools/check-voice-manifest.ts
//
// Reports (1) every fixed line with no public/voice/<hash>.mp3 and (2) every hash in
// the manifest with no file. No network call, no key. Exits 1 when anything is missing.
//
// The line list mirrors buildLines() in tools/prerender-voice.ts. That function is not
// exported and importing the file would run its main(), so the minimum is duplicated
// here. Keep the two in step.

import { existsSync } from 'node:fs';

import type { Lang, TemplateKey } from '../src/core/types';
// Import the directory index explicitly. A bare '../src/shared/i18n' resolves to the stale
// single-file table src/shared/i18n.ts before it tries the src/shared/i18n/ directory, so
// the check was reading the old strings and never saw the changed Russian lines.
import { I18N, STALL_COUNT } from '../src/shared/i18n/index';
import type { I18nKey } from '../src/shared/i18n/index';
import { PAGES } from '../src/shared/pages';
import { voiceFamily, voiceHash } from '../src/shared/voice-hash';
import { PRERENDERED } from '../src/shared/voice-manifest';

const OUT_DIR = 'public/voice';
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

// Lines with a digit or a placeholder are never pre-rendered.
const HAS_DIGIT = /\p{Nd}/u;

interface Line {
  readonly lang: Lang;
  readonly key: string;
  readonly text: string;
  readonly hash: string;
}

const fileFor = (hash: string): string => `${OUT_DIR}/${hash}.mp3`;

async function buildLines(): Promise<Line[]> {
  const seen = new Set<string>();
  const lines: Line[] = [];
  const add = async (lang: Lang, key: I18nKey): Promise<void> => {
    const text = (I18N[lang] as Readonly<Record<string, string | undefined>>)[key]?.trim();
    if (text === undefined || text === '') return;
    if (HAS_DIGIT.test(text) || text.includes('{')) return;
    const hash = await voiceHash(voiceFamily(lang), text);
    if (seen.has(hash)) return;
    seen.add(hash);
    lines.push({ lang, key, text, hash });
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

async function main(): Promise<void> {
  const lines = await buildLines();
  const missingLines = lines.filter((l) => !existsSync(fileFor(l.hash)));
  const missingHashes = [...PRERENDERED].filter((h) => !existsSync(fileFor(h))).sort();

  console.log(`Fixed lines: ${lines.length}. Manifest hashes: ${PRERENDERED.size}.`);

  if (missingLines.length > 0) {
    console.log(`\nLines with no file in ${OUT_DIR}/ (${missingLines.length}):`);
    for (const l of missingLines) {
      console.log(`  [${l.lang}] ${l.key} (${l.hash}): ${l.text}`);
    }
  }
  if (missingHashes.length > 0) {
    console.log(`\nManifest hashes with no file in ${OUT_DIR}/ (${missingHashes.length}):`);
    for (const h of missingHashes) console.log(`  ${h}`);
  }

  if (missingLines.length === 0 && missingHashes.length === 0) {
    console.log('OK: every line and every manifest hash has a file.');
    return;
  }
  console.log('\nRun tools/prerender-voice.ts to render the missing files and rewrite the manifest.');
  process.exitCode = 1;
}

main().catch(() => {
  console.error('check-voice-manifest failed.');
  process.exit(1);
});
