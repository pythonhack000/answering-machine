import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';
import {
  cloudflareTest,
  readD1Migrations,
} from '@cloudflare/vitest-pool-workers';

// Two projects (design 11.1):
//   core   Node. `test/core/**` plus the `(pure)` Worker tests.
//   worker Workers runtime through @cloudflare/vitest-pool-workers (O-10).
//          Runs the `(d1)` tests against a real SQLite-backed D1 with
//          `migrations/` applied by the setup file (W03).
//
// A `test/worker/**/*.test.ts` file picks its project with a first line
// comment: `// @project worker` or `// @project core`. Vitest cannot read file
// content when it matches `include`, so this config reads the first line of
// each file and builds the two include lists.

const FC_RUNS = Number(process.env.FC_RUNS ?? 300);
const define = { __FC_RUNS__: FC_RUNS };

// Deck tests that touch the DOM or Web Audio stubs (owner-deck design, Testing
// Strategy). The rest of test/web/deck runs in plain Node with the core project.
const DECK_DOM_GLOBS = [
  'test/web/deck/dom/**/*.test.ts',
  'test/web/deck/sound/**/*.test.ts',
];

const WORKER_TEST_DIR = 'test/worker';
const TAG = /^\/\/\s*@project\s+(core|worker)\s*$/;

function listTestFiles(dir: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out; // directory does not exist yet
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTestFiles(path));
    else if (entry.name.endsWith('.test.ts')) out.push(path);
  }
  return out;
}

const coreFiles: string[] = [];
const workerFiles: string[] = [];
for (const file of listTestFiles(WORKER_TEST_DIR).sort()) {
  const firstLine = (readFileSync(file, 'utf8').split('\n')[0] ?? '').trim();
  const match = TAG.exec(firstLine);
  // Fail loudly: a silently unrouted test is a test that never runs.
  if (match === null) {
    throw new Error(
      `${file}: first line must be "// @project core" or "// @project worker"`,
    );
  }
  (match[1] === 'worker' ? workerFiles : coreFiles).push(file);
}

// `migrations/` does not exist until W21. `readD1Migrations` throws ENOENT on a
// missing directory, which would fail every run, including the `core` project.
// An absent directory means no migrations to apply yet.
async function loadMigrations() {
  try {
    return await readD1Migrations('migrations');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  }
}

export default defineConfig(async () => {
  const migrations = await loadMigrations();

  return {
    define,
    test: {
      // Root-level: an empty project, such as `worker` before W20, must not fail the run.
      passWithNoTests: true,
      projects: [
        {
          define,
          test: {
            name: 'core',
            environment: 'node',
            include: [
              'test/core/**/*.test.ts',
              'test/shared/**/*.test.ts',
              ...coreFiles,
              'test/web/deck/**/*.test.ts',
            ],
            // dom and sound tests need a DOM, so the deck-dom project runs them.
            exclude: DECK_DOM_GLOBS,
          },
        },
        {
          define,
          test: {
            name: 'deck-dom',
            environment: 'jsdom',
            include: DECK_DOM_GLOBS,
          },
        },
        {
          define,
          plugins: [
            cloudflareTest({
              miniflare: {
                compatibilityDate: '2025-09-01',
                compatibilityFlags: ['nodejs_compat'],
                d1Databases: ['DB'],
                bindings: { TEST_MIGRATIONS: migrations },
                // `AI` is stubbed: tests never reach Workers AI (tech.md). Any
                // call that slips past the fake adapter gets a 501.
                serviceBindings: {
                  AI: () =>
                    new Response('Workers AI is not available in tests', {
                      status: 501,
                    }),
                },
              },
            }),
          ],
          test: {
            name: 'worker',
            include: workerFiles,
            setupFiles: ['test/worker/helpers/apply-migrations.ts'],
            // Property tests run many D1 round trips; under a full parallel run they passed alone
            // but hit the 5 s default. 30 s keeps a real hang visible.
            testTimeout: 30_000,
          },
        },
      ],
    },
  };
});
