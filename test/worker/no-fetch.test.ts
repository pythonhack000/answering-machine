// @project core
// tsconfig `types` lists only the Workers types, so pull in Node's here: this
// guard reads `src/worker/` from disk and runs under Node, never in the Worker.
/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Guard (US-32.5, design 11.5): the only outbound call the Worker may make is
// through the ASSETS binding, in `routes/deck-page.ts`. Every other origin is
// out, so no `fetch(` elsewhere and no hostname literal anywhere.

const WORKER_DIR = fileURLToPath(new URL('../../src/worker', import.meta.url));
const FETCH_ALLOWED = 'routes/deck-page.ts';

const FETCH_CALL = 'fetch(';
const HOSTNAME_LITERALS = ['http://', 'https://'] as const;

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

// `file` is relative to `src/worker/`, with forward slashes.
export function findViolations(file: string, text: string): Violation[] {
  const found: Violation[] = [];
  if (file !== FETCH_ALLOWED && text.includes(FETCH_CALL)) {
    found.push({ file, rule: 'fetch', detail: FETCH_CALL });
  }
  for (const literal of HOSTNAME_LITERALS) {
    if (text.includes(literal)) {
      found.push({ file, rule: 'hostname', detail: literal });
    }
  }
  return found;
}

describe('src/worker network guard', () => {
  it('has no fetch( outside routes/deck-page.ts and no hostname literal', () => {
    const violations: Violation[] = [];
    for (const path of listFiles(WORKER_DIR)) {
      const rel = relative(WORKER_DIR, path).split(sep).join('/');
      violations.push(...findViolations(rel, readFileSync(path, 'utf8')));
    }
    expect(violations).toEqual([]);
  });

  describe('detector', () => {
    it('flags fetch( in any file except routes/deck-page.ts', () => {
      expect(findViolations('ai.ts', 'await fetch(url)')).toEqual([
        { file: 'ai.ts', rule: 'fetch', detail: 'fetch(' },
      ]);
      expect(findViolations('routes/call-turn.ts', 'deps.assets.fetch(r)')).toHaveLength(1);
      expect(findViolations('routes/deck-page.ts', 'deps.assets.fetch(r)')).toEqual([]);
    });

    it('flags http:// and https:// in every file, deck-page.ts included', () => {
      expect(findViolations('log.ts', 'const u = "http://x"')).toHaveLength(1);
      expect(findViolations('routes/deck-page.ts', 'const u = "https://x"')).toEqual([
        { file: 'routes/deck-page.ts', rule: 'hostname', detail: 'https://' },
      ]);
    });

    it('accepts text with neither', () => {
      expect(findViolations('env.ts', 'export const fetchLimit = 3; // fetch is banned')).toEqual([]);
    });
  });
});
