// @project core
// tsconfig `types` lists only the Workers types, so pull in Node's here: this
// guard reads `src/worker/` from disk and runs under Node, never in the Worker.
/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guard (US-32.5, design 11.5): the Worker's outbound calls are limited to two
// places.
//   1. The ASSETS binding, in `routes/deck-page.ts`. No hostname literal.
//   2. ElevenLabs text to speech, a deliberate second exception, in
//      `tts-eleven.ts` only. That file may call the injected fetch function and
//      may hold exactly one origin literal, `https://api.elevenlabs.io`.
// Every other file has no `fetch(` and no hostname literal.

const WORKER_DIR = fileURLToPath(new URL('../../src/worker', import.meta.url));
const FETCH_ALLOWED = ['routes/deck-page.ts', 'tts-eleven.ts'] as const;
const ELEVEN_FILE = 'tts-eleven.ts';
const ELEVEN_ORIGIN = 'https://api.elevenlabs.io';

const FETCH_CALL = 'fetch(';
const HOSTNAME_LITERALS = ['http://', 'https://'] as const;

// An origin literal ends at a quote, a backtick, a slash, whitespace or the end
// of the text. Anything else (a dot, a dash, a letter, `@`, `:`) would make it a
// different host, such as `api.elevenlabs.io.evil.example`.
const ORIGIN_END = /^(?:$|["'`/\s])/;

function listFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    // `src/worker/` does not exist until the first Worker task lands.
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  }
  const out: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(path));
    else if (entry.isFile()) out.push(path);
  }
  return out.sort();
}

export interface Violation {
  readonly file: string;
  readonly rule: 'fetch' | 'hostname';
  readonly detail: string;
}

// True when every `https://` in the text is exactly the ElevenLabs origin.
function onlyElevenOrigin(text: string): boolean {
  let from = 0;
  for (;;) {
    const at = text.indexOf('https://', from);
    if (at === -1) return true;
    if (!text.startsWith(ELEVEN_ORIGIN, at)) return false;
    if (!ORIGIN_END.test(text.slice(at + ELEVEN_ORIGIN.length))) return false;
    from = at + ELEVEN_ORIGIN.length;
  }
}

// `file` is relative to `src/worker/`, with forward slashes.
export function findViolations(file: string, text: string): Violation[] {
  const found: Violation[] = [];
  if (!(FETCH_ALLOWED as readonly string[]).includes(file) && text.includes(FETCH_CALL)) {
    found.push({ file, rule: 'fetch', detail: FETCH_CALL });
  }
  for (const literal of HOSTNAME_LITERALS) {
    if (!text.includes(literal)) continue;
    // Only `https://` in tts-eleven.ts, and only the one origin, is exempt.
    if (file === ELEVEN_FILE && literal === 'https://' && onlyElevenOrigin(text)) continue;
    found.push({ file, rule: 'hostname', detail: literal });
  }
  return found;
}

describe('src/worker network guard', () => {
  it('has no fetch( outside the two allowed files and no hostname literal outside the ElevenLabs origin', () => {
    const violations: Violation[] = [];
    for (const path of listFiles(WORKER_DIR)) {
      const rel = relative(WORKER_DIR, path).split(sep).join('/');
      violations.push(...findViolations(rel, readFileSync(path, 'utf8')));
    }
    expect(violations).toEqual([]);
  });

  describe('detector', () => {
    it('flags fetch( in any file except routes/deck-page.ts and tts-eleven.ts', () => {
      expect(findViolations('ai.ts', 'await fetch(url)')).toEqual([
        { file: 'ai.ts', rule: 'fetch', detail: 'fetch(' },
      ]);
      expect(findViolations('routes/call-turn.ts', 'deps.assets.fetch(r)')).toHaveLength(1);
      expect(findViolations('routes/deck-page.ts', 'deps.assets.fetch(r)')).toEqual([]);
      expect(findViolations('tts-eleven.ts', 'await fetch(url)')).toEqual([]);
    });

    it('flags http:// and https:// in every file except the ElevenLabs origin in tts-eleven.ts', () => {
      expect(findViolations('log.ts', 'const u = "http://x"')).toHaveLength(1);
      expect(findViolations('routes/deck-page.ts', 'const u = "https://x"')).toEqual([
        { file: 'routes/deck-page.ts', rule: 'hostname', detail: 'https://' },
      ]);
      // The origin is not allowed anywhere else, even in an allowed-fetch file.
      expect(findViolations('routes/deck-page.ts', `const u = '${ELEVEN_ORIGIN}'`)).toHaveLength(1);
      expect(findViolations('ai.ts', `const u = '${ELEVEN_ORIGIN}'`)).toHaveLength(1);
    });

    it('lets tts-eleven.ts hold exactly the ElevenLabs origin', () => {
      expect(findViolations('tts-eleven.ts', `export const O = '${ELEVEN_ORIGIN}';`)).toEqual([]);
      expect(findViolations('tts-eleven.ts', `const a = "${ELEVEN_ORIGIN}"; const b = \`${ELEVEN_ORIGIN}/v1/x\`;`)).toEqual([]);
    });

    it('rejects any other origin, look-alike or plain http in tts-eleven.ts', () => {
      const bad = [
        'https://example.com',
        'https://api.elevenlabs.io.evil.example',
        'https://api.elevenlabs.io@evil.example',
        'https://api.elevenlabs.io:8443',
        'https://api.elevenlabs.iox',
        'https://eu.api.elevenlabs.io',
        'http://api.elevenlabs.io',
      ];
      for (const literal of bad) {
        expect(findViolations('tts-eleven.ts', `const u = '${literal}';`), literal).not.toEqual([]);
      }
      // A good origin does not excuse a second, bad one in the same file.
      expect(
        findViolations('tts-eleven.ts', `'${ELEVEN_ORIGIN}' + 'https://example.com'`),
      ).toEqual([{ file: 'tts-eleven.ts', rule: 'hostname', detail: 'https://' }]);
    });

    it('accepts text with neither', () => {
      expect(findViolations('env.ts', 'export const fetchLimit = 3; // fetch is banned')).toEqual([]);
    });
  });
});
