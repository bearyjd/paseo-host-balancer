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

/** What one task adds to the rules. */
export interface TaskRules {
  /** Load units a host's cost gets besides its number of recent placements. */
  extra?: (serverId: string) => number;
  /** Take this host if it qualifies, whatever its cost and number of agents, or none. */
  pin?: string | undefined;
  /**
   * What the agent limit does. firm: a full host takes nothing. soft: it is passed over only while
   * another qualifying host is not full. Absent: it is not looked at.
   */
  limit?: "firm" | "soft";
}

/** How many agents may run on a host at once. Null for no limit. */
export const agentLimit = (cpus: number, tuning: Tuning): number | null =>
  tuning.cpusPerAgent > 0 ? Math.max(1, Math.floor(cpus / tuning.cpusPerAgent)) : null;

/**
 * Excludes a failed reading ("no-reading") and a host with less than minAvailableMb available
 * ("low-memory"), and returns those together with `excluded`. Ranks the rest by cost. The local
 * host wins unless the cheapest remote host is cheaper by more than localPreference; when the
 * local host does not qualify, the cheapest remote host wins. Equal remote costs are settled by
 * label so the answer is stable. chosen is null when no host qualifies, and reason then says why.
 * reason names every excluded host. `rules` adds what one task asks for.
 */
export function chooseHost(
  readings: readonly HostReading[],
  recentCount: (serverId: string) => number,
  tuning: Tuning,
  excluded: readonly Exclusion[],
  rules: TaskRules = {},
): Choice {
  const { pin, limit, extra = () => 0 } = rules;
  const skipped: Exclusion[] = [...excluded];
  const open: ScoredHost[] = [];
  const full: { scored: ScoredHost; message: string }[] = [];
  const skip = (host: HostRef, code: Exclusion["code"], message: string) =>
    skipped.push({ host: hostName(host), serverId: host.serverId, code, message });
  for (const { host, reading, running, noProvider } of readings) {
    if (!reading.ok) {
      skip(host, "no-reading", `no load reading: ${reading.reason}`);
    } else if (reading.load.memAvailableMb < tuning.minAvailableMb) {
      skip(host, "low-memory", `${reading.load.memAvailableMb} MB available, under the ${tuning.minAvailableMb} MB limit`);
    } else if (noProvider) {
      skip(host, "no-provider", noProvider);
    } else {
      const { load } = reading;
      const recent = recentCount(host.serverId);
      const scored = { host, load, recent, cost: costOf(load, recent + extra(host.serverId), tuning) };
      const most = agentLimit(load.cpus, tuning);
      const pinned = host.serverId === pin;
      if (limit && !pinned && most !== null && running != null && running >= most) {
        full.push({ scored, message: `${running} agent(s) running, and the limit for ${load.cpus} CPUs is ${most}` });
      } else if (pin !== undefined && !pinned) {
        skip(host, "not-pinned", "another host was asked for");
      } else open.push(scored);
    }
  }
  // With every qualifying host full, a soft limit gives way.
  const passed = limit === "soft" && pin === undefined && open.length === 0;
  if (!passed) for (const { scored, message } of full) skip(scored.host, "agent-limit", message);
  const ranked = passed ? full.map(({ scored }) => scored) : open;
  ranked.sort(cheapestFirst);

  const local = ranked.find((scored) => scored.host.isLocal);
  const remote = ranked.find((scored) => !scored.host.isLocal);
  const remoteWins = remote && (!local || local.cost - remote.cost > tuning.localPreference + EPSILON);
  const chosen = (remoteWins ? remote : local) ?? null;

  // The hosts passed over for the one asked for need no reason.
  const told = pin === undefined ? skipped : skipped.filter((e) => e.serverId === pin);
  const names = told.map((e) => `${e.host} (${e.message.replace(/\.+$/, "")})`).join("; ");
  const unknown = pin !== undefined && !chosen && !skipped.some((e) => e.serverId === pin);
  const refused = unknown ? "the host you chose is not connected" : "the host you chose does not qualify";
  const nothing = `Nothing was started: ${pin === undefined ? "no host qualifies" : refused}.`;
  const why = !chosen
    ? nothing
    : pin === undefined
      ? explain(chosen, ranked, tuning)
      : `Chose ${chosen.host.isLocal ? "the local host" : hostName(chosen.host)} (cost ${chosen.cost.toFixed(2)}), as you asked.`;
  const reason = names ? `${why} Skipped ${names}.` : why;
  return { chosen, reason, ranked, excluded: skipped };
}
