// Clock adapter (design 11.1). No rule lives here: it only forwards to the browser.
// `now` is monotonic (performance.now), so a changed system clock cannot shorten a hold or a line.
// Timers use `window` so the ids are numbers, as the ClockPort type requires.

import type { ClockPort } from './ports';

export function createClock(): ClockPort {
  return {
    now: (): number => performance.now(),
    setTimeout: (f: () => void, ms: number): number => window.setTimeout(f, ms),
    clearTimeout: (id: number): void => {
      window.clearTimeout(id);
    },
  };
}
