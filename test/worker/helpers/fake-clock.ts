// A controllable clock for tests. Worker code takes `now` as an injected
// function, so tests move time by hand instead of reading the real clock.

export interface FakeClock {
  /** Current time in integer milliseconds UTC. Pass `clock.now` as `deps.now`. */
  now(): number;
  /** Moves time forward by `ms`. Negative or non-finite values throw: time does not run backwards by accident. */
  advance(ms: number): void;
  /** Sets the time to `ms`. Use it to jump to a fixed instant, including backwards on purpose. */
  set(ms: number): void;
}

function assertTime(value: number, what: string): void {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`fake clock: ${what} must be a finite integer, got ${String(value)}`);
  }
}

export function createFakeClock(startMs = 1_700_000_000_000): FakeClock {
  assertTime(startMs, 'start');
  let current = startMs;
  return {
    now: () => current,
    advance(ms: number): void {
      assertTime(ms, 'advance');
      if (ms < 0) throw new Error(`fake clock: advance must not be negative, got ${String(ms)}`);
      current += ms;
    },
    set(ms: number): void {
      assertTime(ms, 'set');
      current = ms;
    },
  };
}
