// Typing animation for one machine line (design 11.3).
// The text on screen at any moment is typedPrefix(text, now - start), so a throttled
// background tab or one late frame jumps ahead instead of drifting. The element only
// ever receives a string, through textContent.
import { TYPE_MS_PER_CHAR } from '../constants';
import type { AnimatorPort } from '../io/ports';
import { typedPrefix } from '../speech/line';

export interface AnimatorEnv {
  /** The only thing the animator writes to. */
  readonly element: { textContent: string | null };
  readonly now: () => number;
  /** True when the whole line should appear at once (view-model `typed: 'full'`). */
  readonly isFull: () => boolean;
  /** `null` means there is no requestAnimationFrame, so the interval fallback is used. */
  readonly requestFrame: ((cb: () => void) => number) | null;
  readonly cancelFrame: (id: number) => void;
  readonly setInterval: (cb: () => void, ms: number) => number;
  readonly clearInterval: (id: number) => void;
}

export function createAnimator(env: AnimatorEnv): AnimatorPort {
  let frameId: number | null = null;
  let intervalId: number | null = null;
  // Bumped by every start and stop, so a callback of an old line can tell it is stale.
  let generation = 0;

  function clearTimers(): void {
    if (frameId !== null) {
      env.cancelFrame(frameId);
      frameId = null;
    }
    if (intervalId !== null) {
      env.clearInterval(intervalId);
      intervalId = null;
    }
  }

  function stop(): void {
    generation += 1;
    clearTimers();
  }

  function start(_id: number, text: string, onTyped: () => void): void {
    stop();
    const mine = generation;

    if (env.isFull()) {
      env.element.textContent = text;
      onTyped();
      return;
    }

    const startedAt = env.now();
    env.element.textContent = '';

    // Returns true when the line is complete and onTyped has been called.
    const tick = (): boolean => {
      if (mine !== generation) return true;
      const shown = typedPrefix(text, env.now() - startedAt, TYPE_MS_PER_CHAR);
      env.element.textContent = shown;
      if (shown !== text) return false;
      clearTimers();
      onTyped();
      return true;
    };

    if (env.requestFrame === null) {
      intervalId = env.setInterval(() => {
        tick();
      }, TYPE_MS_PER_CHAR);
      return;
    }

    const request = env.requestFrame;
    const onFrame = (): void => {
      frameId = null;
      if (tick()) return;
      frameId = request(onFrame);
    };
    frameId = request(onFrame);
  }

  return { start, stop };
}
