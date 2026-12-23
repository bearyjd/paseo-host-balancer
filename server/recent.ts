// Recent placements, in memory. Owned by builder "choose". Tests: tests/recent.test.ts
import type { Clock, RecentPlacements } from "../shared/types.ts";

/**
 * One instance lives as long as the plugin. The caller must run chooseHost() and record() with
 * no await between them, so that calls made at the same time do not all pick one host, and must
 * call the returned release function when nothing was started. A dry run records nothing.
 */
export function createRecentPlacements(clock: Clock): RecentPlacements {
  throw new Error("not implemented");
}
