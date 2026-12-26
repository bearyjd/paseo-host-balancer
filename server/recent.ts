// Recent placements, in memory. Owned by builder "choose". Tests: tests/recent.test.ts
import { MAX_RECENT_WINDOW_MS } from "../shared/settings.ts";
import type { Clock, RecentPlacements } from "../shared/types.ts";

/**
 * One instance lives as long as the plugin. The caller must run chooseHost() and record() with
 * no await between them, so that calls made at the same time do not all pick one host, and must
 * call the returned release function when nothing was started. A dry run records nothing.
 */
export function createRecentPlacements(clock: Clock): RecentPlacements {
  const placements = new Set<{ serverId: string; at: number; weight: number }>();
  const within = (serverId: string, windowMs: number) => {
    const now = clock.now();
    return [...placements].filter((one) => one.serverId === serverId && now - one.at < windowMs);
  };
  const starts = new Set<{ serverId: string; ended: number | null }>();
  return {
    begin(serverId) {
      const start = { serverId, ended: null as number | null };
      starts.add(start);
      return () => void (start.ended ??= clock.now());
    },
    starting(serverId, since) {
      const now = clock.now();
      // No list of agents is waited for as long as this.
      for (const one of starts) if (one.ended !== null && now - one.ended > MAX_RECENT_WINDOW_MS) starts.delete(one);
      return [...starts].filter((one) => one.serverId === serverId && (one.ended === null || one.ended >= since)).length;
    },
    // Counting removes nothing: a later call may ask with a longer window.
    count: (serverId, windowMs) => within(serverId, windowMs).length,
    weight: (serverId, windowMs) => within(serverId, windowMs).reduce((sum, one) => sum + one.weight, 0),
    ages(serverId) {
      const now = clock.now();
      return [...placements]
        .filter((placement) => placement.serverId === serverId && now - placement.at < MAX_RECENT_WINDOW_MS)
        .map((placement) => now - placement.at)
        .sort((a, b) => a - b);
    },
    record(serverId, weight = 1) {
      const now = clock.now();
      for (const placement of placements) {
        if (now - placement.at >= MAX_RECENT_WINDOW_MS) placements.delete(placement);
      }
      const placement = { serverId, at: now, weight };
      placements.add(placement);
      // Deleting this one object makes a second call do nothing.
      return () => void placements.delete(placement);
    },
  };
}
