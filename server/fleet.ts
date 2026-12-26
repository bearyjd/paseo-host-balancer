// The server half of the sidebar screen: every host side by side, whatever the repository.
// It keeps one reading for each host and has at most one probe of a host under way, however many
// screens ask and however often. It has no timer of its own: nobody asking means no probing.
// Tests: tests/fleet-screen.test.ts
import { errorText } from "../shared/redact.ts";
import type { Deps, HostDirectory, HostLoad, LoadReading, MappedPath, PaseoApi } from "../shared/types.ts";
import type { Fleet, FleetHost } from "../shared/rpc.ts";
import { readLocalLoad, readRemoteLoad } from "./load.ts";
import { LIST_HOSTS_TIMEOUT_MS, type PickDeps } from "./pick-host.ts";
import { bounded } from "./place.ts";
import { canArchiveSafely, knownHosts, probeTargets, unusableHost } from "./project-map.ts";
import { costOf } from "./score.ts";
import { OLD_MS } from "../shared/rpc.ts";

type FleetDeps = PickDeps & Pick<Deps, "paseo">;

/** A host read this recently is not read again. */
export const REREAD_MS = 8000;
/** A host whose read failed is left alone for longer: it may be hanging. */
export const RETRY_MS = 30_000;
/** How long one request waits for reads under way. The screen asks again while some are. */
const WAIT_MS = 4000;
/** One page of running agents. Beyond it the screen says there are more. */
const AGENT_PAGE = 200;
/** Text from a remote daemon that reaches the screen is cut here. */
const MAX_TEXT = 300;

/** For any text another daemon had a say in: redacted, then cut. */
export function shown(text: string): string {
  const clean = errorText(text);
  return clean.length > MAX_TEXT ? `${clean.slice(0, MAX_TEXT)}[cut]` : clean;
}

type Agents = NonNullable<FleetHost["agents"]>;

interface HostState {
  load: HostLoad | null;
  loadAt: number;
  agents: Agents | null;
  /** Why the latest read failed. */
  error: string | null;
  /** When the latest read ended. Null before the first. */
  endedAt: number | null;
  flight: Promise<void> | null;
}

/** Reads only, and returns a number: nothing else of another host's agents is kept. */
async function countRunning(api: PaseoApi): Promise<Agents> {
  const { entries, pageInfo } = await api.agents.list({
    includeBackground: true,
    filter: { statuses: ["running"], includeBackground: true },
    page: { limit: AGENT_PAGE },
  });
  const running = entries.filter((entry) => entry.agent.status === "running").length;
  // The reply is not validated on the way here, and one wrong type would refuse the whole answer.
  return { running: Math.min(running, AGENT_PAGE), more: pageInfo.hasMore === true || running > AGENT_PAGE };
}

/** A host as listed: what to read it with, or why it is not read. */
interface Listed {
  serverId: string;
  name: string;
  isLocal: boolean;
  /** Null for the local host. Meaningless when unread is set. */
  path: MappedPath | null;
  unread: string | null;
  unused: string | null;
}

/** Two hosts may share a label, and are told apart by another. */
export function remoteName(host: { serverId: string; labels: string[] }, shared: (label: string) => boolean): string {
  return host.labels.find((label) => !shared(label)) ?? host.labels[0] ?? host.serverId;
}

function listed(directory: HostDirectory, projects: Parameters<typeof probeTargets>[0]["projects"]) {
  const { remotes, unidentified, shared } = knownHosts(directory);
  const paths = new Map(probeTargets({ projects, directory }).map((target) => [target.host.serverId, target.path]));
  const self = directory.self;
  const hosts: Listed[] = [
    { serverId: self.serverId, name: self.label || self.serverId, isLocal: true, path: null, unread: null, unused: null },
  ];
  for (const host of remotes) {
    const path = paths.get(host.serverId) ?? null;
    const unusable = unusableHost(host, shared)?.[1] ?? null;
    let unread: string | null = null;
    if (!host.online) unread = `the host is ${host.status}`;
    // The probe workspace is found again by its metadata, which an older daemon is not known to keep:
    // asking such a host every few seconds could make a workspace each time.
    else if (!canArchiveSafely(host.version)) unread = unusable;
    else if (!path) {
      unread = host.labels.every(shared)
        ? (unusable ?? "the host has no label of its own")
        : "no project map entry has a path for this host, and reading its load needs one";
    }
    hosts.push({
      serverId: host.serverId,
      name: remoteName(host, shared),
      isLocal: false,
      path,
      unread,
      unused: unusable === unread ? null : unusable,
    });
  }
  return { hosts, unidentified };
}

export function createFleetMonitor(options: { waitMs?: number } = {}) {
  const { waitMs = WAIT_MS } = options;
  const states = new Map<string, HostState>();
  const stopped = new AbortController();
  let listing: Promise<HostDirectory> | null = null;
  let localCount: Promise<Agents> | null = null;

  function stateOf(serverId: string): HostState {
    let state = states.get(serverId);
    if (!state) {
      state = { load: null, loadAt: 0, agents: null, error: null, endedAt: null, flight: null };
      states.set(serverId, state);
    }
    return state;
  }

  /**
   * The daemon's own list cannot be cancelled, so while one that was given up on is out, no other is
   * asked for. Its late answer is not shown: it is older than the load beside it.
   */
  function countLocal(deps: FleetDeps): Promise<Agents | null> {
    if (localCount) return Promise.resolve(null);
    localCount = countRunning(deps.paseo).finally(() => void (localCount = null));
    return localCount;
  }

  async function probe(deps: FleetDeps, host: Listed, state: HostState, deadlineMs: number): Promise<void> {
    const signal = stopped.signal;
    let agents: Agents | null = null;
    // Kept as soon as it is read: counting the agents may take long, and the load is no newer for it.
    const keep = (load: HostLoad) => {
      state.load = load;
      state.loadAt = deps.clock.now();
      // The count from the last read is not as new as this load.
      state.agents = null;
      state.error = null;
    };
    let reading: LoadReading;
    try {
      if (host.path === null) {
        reading = await readLocalLoad(deps, { signal, deadlineMs });
        if (reading.ok) {
          keep(reading.load);
          agents = await bounded(deps.clock, countLocal(deps), deadlineMs, signal).catch(() => null);
        }
      } else {
        const target = { serverId: host.serverId, path: host.path };
        const also = async (api: PaseoApi, load: HostLoad) => {
          keep(load);
          agents = await countRunning(api);
        };
        reading = await readRemoteLoad(deps, target, { signal, deadlineMs, also });
      }
    } catch (error) {
      reading = { ok: false, reason: errorText(error), ms: 0 };
    }
    state.endedAt = deps.clock.now();
    if (reading.ok) state.agents = agents;
    else state.error = shown(reading.reason);
  }

  async function read(deps: FleetDeps): Promise<Fleet> {
    try {
      stopped.signal.throwIfAborted();
      const settings = await deps.settings.read();
      if (settings.status !== "ready") throw new Error(`the host balancer settings are invalid: ${settings.error}`);
      const { projects, tuning } = settings.values;
      // Kept until the daemon answers, however long that is: giving up on it does not cancel it.
      listing ??= deps.paseo.hosts.list().finally(() => void (listing = null));
      const directory = await bounded(deps.clock, listing, LIST_HOSTS_TIMEOUT_MS, stopped.signal);
      const { hosts, unidentified } = listed(directory, projects);

      // A host no longer listed is forgotten.
      for (const [serverId, state] of states) {
        if (!state.flight && !hosts.some((host) => host.serverId === serverId)) states.delete(serverId);
      }
      // No await between looking for a flight and setting it, so two requests start one probe.
      const flights: Promise<void>[] = [];
      for (const host of hosts) {
        if (host.unread !== null) continue;
        const state = stateOf(host.serverId);
        const wait = state.error === null ? REREAD_MS : RETRY_MS;
        if (!state.flight && (state.endedAt === null || deps.clock.now() - state.endedAt >= wait)) {
          state.flight = probe(deps, host, state, tuning.probeDeadlineMs)
            // Only a stopping plugin rejects a read.
            .catch(() => {})
            .finally(() => void (state.flight = null));
        }
        if (state.flight) flights.push(state.flight);
      }
      if (flights.length > 0) {
        const done = new AbortController();
        const later = deps.clock.sleep(waitMs, done.signal).catch(() => {});
        await Promise.race([Promise.all(flights), later]);
        done.abort();
      }

      const now = deps.clock.now();
      const rows: FleetHost[] = hosts.map((host) => {
        const state = states.get(host.serverId);
        const load = state?.load ?? null;
        const error = host.unread ?? state?.error ?? null;
        const recent = deps.recent.count(host.serverId, tuning.recentWindowMs);
        const low =
          load && !error && now - state!.loadAt <= OLD_MS && load.memAvailableMb < tuning.minAvailableMb
            ? `${load.memAvailableMb} MB available, under the ${tuning.minAvailableMb} MB limit`
            : null;
        // A setting can be large enough to overflow, and the answer's schema refuses Infinity.
        const current = load && !error && now - state!.loadAt <= OLD_MS;
        const cost = current ? costOf(load, recent, tuning) : null;
        const unused = [host.unused, low].filter(Boolean).join("; ");
        return {
          serverId: host.serverId.slice(0, MAX_TEXT),
          name: shown(host.name),
          isLocal: host.isLocal,
          load,
          ageMs: load ? Math.max(0, now - state!.loadAt) : null,
          cost: cost !== null && Number.isFinite(cost) ? cost : null,
          recent,
          unread: error === null ? null : shown(error),
          unused: unused ? shown(unused) : null,
          checking: !!state?.flight,
          agents: state?.agents ?? null,
          placedAgoMs: deps.recent.ages(host.serverId),
        };
      });
      for (const label of unidentified) {
        rows.push({
          serverId: null,
          name: shown(label || "unlabelled host"),
          isLocal: false,
          load: null,
          ageMs: null,
          cost: null,
          recent: 0,
          unread: "the host has never connected, so it has no server id",
          unused: null,
          checking: false,
          agents: null,
          placedAgoMs: [],
        });
      }
      rows.sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name));
      return { ok: true, hosts: rows };
    } catch (error) {
      return { ok: false, error: shown(errorText(error)) };
    }
  }

  return {
    read,
    /** Cancels what is being read; a cancelled probe creates nothing more. */
    stop() {
      stopped.abort(new Error("the plugin is stopping"));
    },
  };
}
