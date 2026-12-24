// A clock whose time moves only when a test lets it.
import type { Clock } from "../shared/types.ts";

/**
 * Unless held, the earliest sleeper is woken once every pending callback has run, so a deadline
 * passes only for what answers nothing, however slow the machine. Held, only advance() moves time.
 */
export function controlledClock(options: { held?: boolean } = {}) {
  let now = Date.UTC(2030, 0, 1);
  const sleepers = new Set<{ at: number; wake: () => void }>();
  let scheduled = false;

  const wakeDue = () => {
    for (const sleeper of [...sleepers].sort((a, b) => a.at - b.at)) {
      if (sleeper.at > now) return;
      sleepers.delete(sleeper);
      sleeper.wake();
    }
  };
  const pump = () => {
    if (scheduled || clock.held || sleepers.size === 0) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (clock.held || sleepers.size === 0) return;
      now = Math.max(now, Math.min(...[...sleepers].map((sleeper) => sleeper.at)));
      wakeDue();
      pump();
    });
  };

  const clock = {
    held: options.held ?? false,
    now: () => now,
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        signal?.throwIfAborted();
        const sleeper = { at: now + ms, wake: resolve };
        sleepers.add(sleeper);
        signal?.addEventListener("abort", () => {
          sleepers.delete(sleeper);
          reject(signal.reason);
        });
        pump();
      }),
    advance(ms: number) {
      now += ms;
      wakeDue();
    },
  } satisfies Clock & Record<string, unknown>;
  return clock;
}
