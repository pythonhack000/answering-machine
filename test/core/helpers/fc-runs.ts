const DEFAULT_RUNS = 300;

// Read from the environment at run time: vitest 4 does not apply `define` to
// test files inside projects, so a compile-time global is not available.
function readRuns(): number {
  const g = globalThis as { process?: { env?: Record<string, string | undefined> } };
  const raw = g.process?.env?.['FC_RUNS'];
  if (raw === undefined || raw.trim() === '') return DEFAULT_RUNS;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_RUNS;
}

export const RUNS: number = readRuns();
