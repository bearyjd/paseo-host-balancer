// Cost and choice. Pure: no I/O and no clock. Owned by builder "choose". Tests: tests/score.test.ts
import type { Choice, Exclusion, HostLoad, HostReading, HostRef, ScoredHost, Tuning } from "../shared/types.ts";

/** Absorbs rounding error, so that a difference equal to localPreference stays equal. */
const EPSILON = 1e-9;

/**
 * (load1 + recent * recentPlacementLoad) / cpus
 *   + memoryWeight * (1 - memAvailableMb / memTotalMb)
 *   + swapWeight * (1 - swapFreeMb / swapTotalMb)
 * A host with no swap has a swap share of 0. Lower is better.
 */
export function costOf(load: HostLoad, recent: number, tuning: Tuning): number {
  const cpu = (load.load1 + recent * tuning.recentPlacementLoad) / load.cpus;
  const memory = 1 - load.memAvailableMb / load.memTotalMb;
  const swap = load.swapTotalMb > 0 ? 1 - load.swapFreeMb / load.swapTotalMb : 0;
  return cpu + tuning.memoryWeight * memory + tuning.swapWeight * swap;
}

const hostName = (host: HostRef) => host.label || host.serverId;

const compareText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function cheapestFirst(a: ScoredHost, b: ScoredHost): number {
  return (
    a.cost - b.cost ||
    compareText(a.host.label, b.host.label) ||
    compareText(a.host.serverId, b.host.serverId)
  );
}

function explain(chosen: ScoredHost, ranked: readonly ScoredHost[], tuning: Tuning): string {
  const shown = (scored: ScoredHost) =>
    `${scored.host.isLocal ? "the local host" : hostName(scored.host)} (cost ${scored.cost.toFixed(2)})`;
  const local = ranked.find((scored) => scored.host.isLocal);
  const remote = ranked.find((scored) => !scored.host.isLocal);
  if (!chosen.host.isLocal) {
    if (!local) return `Chose ${shown(chosen)}, the cheapest qualifying remote host.`;
    return `Chose ${shown(chosen)}: it is cheaper than ${shown(local)} by more than ${tuning.localPreference}.`;
  }
  if (!remote) return `Chose ${shown(chosen)}; no remote host qualifies.`;
  if (remote.cost < chosen.cost) {
    return `Chose ${shown(chosen)}: ${shown(remote)} is not cheaper by more than ${tuning.localPreference}.`;
  }
  return `Chose ${shown(chosen)}; the cheapest remote host is ${shown(remote)}.`;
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
  const skipped: Exclusion[] = [...excluded];
  const ranked: ScoredHost[] = [];
  for (const { host, reading } of readings) {
    const skip = (code: Exclusion["code"], message: string) =>
      skipped.push({ host: hostName(host), serverId: host.serverId, code, message });
    if (!reading.ok) {
      skip("no-reading", `no load reading: ${reading.reason}`);
    } else if (reading.load.memAvailableMb < tuning.minAvailableMb) {
      skip("low-memory", `${reading.load.memAvailableMb} MB available, under the ${tuning.minAvailableMb} MB limit`);
    } else {
      const recent = recentCount(host.serverId);
      ranked.push({ host, load: reading.load, recent, cost: costOf(reading.load, recent, tuning) });
    }
  }
  ranked.sort(cheapestFirst);

  const local = ranked.find((scored) => scored.host.isLocal);
  const remote = ranked.find((scored) => !scored.host.isLocal);
  const remoteWins = remote && (!local || local.cost - remote.cost > tuning.localPreference + EPSILON);
  const chosen = (remoteWins ? remote : local) ?? null;

  const names = skipped.map((e) => `${e.host} (${e.message.replace(/\.+$/, "")})`).join("; ");
  const why = chosen ? explain(chosen, ranked, tuning) : "Nothing was started: no host qualifies.";
  const reason = names ? `${why} Skipped ${names}.` : why;
  return { chosen, reason, ranked, excluded: skipped };
}
