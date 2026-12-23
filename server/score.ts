// Cost and choice. Pure: no I/O and no clock. Owned by builder "choose". Tests: tests/score.test.ts
import type { Choice, Exclusion, HostLoad, HostReading, Tuning } from "../shared/types.ts";

/**
 * (load1 + recent * recentPlacementLoad) / cpus
 *   + memoryWeight * (1 - memAvailableMb / memTotalMb)
 *   + swapWeight * (1 - swapFreeMb / swapTotalMb)
 * A host with no swap has a swap share of 0. Lower is better.
 */
export function costOf(load: HostLoad, recent: number, tuning: Tuning): number {
  throw new Error("not implemented");
}

/**
 * Excludes a failed reading ("no-reading") and a host with less than minAvailableMb available
 * ("low-memory"), and returns those together with `excluded`. Ranks the rest by cost. The local
 * host wins unless the cheapest remote host is cheaper by more than localPreference; when the
 * local host does not qualify, the cheapest remote host wins. Equal remote costs are settled by
 * label so the answer is stable. chosen is null when no host qualifies, and reason then says why.
 * reason names every excluded host.
 */
export function chooseHost(
  readings: readonly HostReading[],
  recentCount: (serverId: string) => number,
  tuning: Tuning,
  excluded: readonly Exclusion[],
): Choice {
  throw new Error("not implemented");
}
