// What the panel shows, as plain functions so that they can be tested without an app.
// Tests: tests/format.test.ts
import { OLD_MS, type AgentHost, type AgentRow, type FleetHost, type HostRow, type Overview } from "../shared/rpc.ts";

const gb = (mb: number) => (mb / 1024).toFixed(1);

export function hostTitle(row: Pick<HostRow, "name" | "serverId" | "isLocal">): string {
  if (!row.isLocal) return row.name;
  // A host without a label is named by its id, which says nothing to a reader.
  return row.name === row.serverId ? "Local host" : `Local host (${row.name})`;
}

/** One line for each reading, in the units /proc gives them in. Empty when there is none. */
export function loadLines(row: Pick<HostRow, "load" | "cost" | "recent">): string[] {
  const { load } = row;
  if (!load) return [];
  // Pressure first: it says how long work waited, which load average does not.
  const pressures = [
    ["CPU", load.cpuPressure],
    ["Memory", load.memPressure],
    ["I/O", load.ioPressure],
  ] as const;
  const lines = [
    ...pressures.flatMap(([name, value]) => (value === undefined ? [] : [`${name} pressure ${value.toFixed(2)}%`])),
    `Load ${load.load1.toFixed(2)} on ${load.cpus} CPUs`,
    `Memory ${gb(load.memAvailableMb)} of ${gb(load.memTotalMb)} GB available`,
    load.swapTotalMb > 0
      ? `Swap ${gb(load.swapTotalMb - load.swapFreeMb)} of ${gb(load.swapTotalMb)} GB used`
      : "No swap",
  ];
  if (row.cost !== null) {
    const recent = row.recent > 0 ? `, counting ${row.recent} recent start(s)` : "";
    lines.push(`Cost ${row.cost.toFixed(2)}${recent}`);
  }
  return lines;
}

/** The form's own check. The server checks again. */
export const isProviderModel = (text: string) => /^[^/\s]+\/\S+$/.test(text.trim());

/** Matches the request id the server accepts. */
export const newRequestId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10).padEnd(8, "0")}`;

/** Asks until the read is finished. Each ask waits on the server, so this does not spin. */
export async function finishedOverview(ask: () => Promise<Overview>, wanted: () => boolean): Promise<Overview> {
  let overview = await ask();
  while (!overview.ok && overview.pending && wanted()) overview = await ask();
  return overview;
}

const CHECK = "check the agents on every host before pressing again.";

/** While the status of a start whose request failed is not known either. */
export const unsettledSend = (sendError: string) =>
  `The start request failed: ${sendError}\nWhether it arrived is not known yet: ${CHECK}`;

/** For a start the plugin does not know. A request it refused never got there, so say why. */
export function unknownStart(sendError: string | undefined): string {
  if (sendError !== undefined) {
    // A request that failed may still have arrived, or be on its way.
    const why = "The plugin has no record of this start, but the request may still arrive";
    return `The start request failed: ${sendError}\n${why}: ${CHECK}`;
  }
  return (
    "The plugin has no record of this start, so its outcome is no longer known. " +
    `An agent may have been started: ${CHECK}`
  );
}

export function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

/** The age of a host's reading. sinceMs: since the answer arrived, by this device's own clock. */
export function readingAge(host: Pick<FleetHost, "ageMs">, sinceMs: number): { text: string; old: boolean } | null {
  if (host.ageMs === null) return null;
  const age = host.ageMs + Math.max(0, sinceMs);
  return age > OLD_MS
    ? { text: `Old reading, from ${ago(age)}`, old: true }
    : { text: `Read ${ago(age)}`, old: false };
}

/** Running agents and recent placements. */
export function activityLines(host: Pick<FleetHost, "agents" | "load" | "placedAgoMs">, sinceMs: number): string[] {
  const { agents } = host;
  // The hour is counted from now, not from when the answer was made.
  const placedAgoMs = host.placedAgoMs.filter((age) => age + Math.max(0, sinceMs) < 3_600_000);
  const lines: string[] = [];
  if (agents) lines.push(`Running agents: ${agents.running}${agents.more ? "+" : ""}`);
  else if (host.load) lines.push("Running agents: not known");
  const last = placedAgoMs[0];
  lines.push(
    last === undefined
      ? "No placements in the last hour"
      : `${placedAgoMs.length} placement(s) in the last hour, the last ${ago(last + Math.max(0, sinceMs))}`,
  );
  return lines;
}

export interface RankedRow {
  serverId: string;
  name: string;
  picked: boolean;
  usable: boolean;
  detail: string;
}

/** The hosts for one task: the one a start would take, then the others it could, then the rest with why not. */
export function hostOrder(overview: Extract<Overview, { ok: true }>): RankedRow[] {
  return overview.hosts
    .flatMap((host) => {
      if (host.serverId === null) return [];
      const picked = host.serverId === overview.pickedId;
      const { load, running, limit } = host;
      const facts = [
        host.cost === null ? "" : `cost ${host.cost.toFixed(2)}`,
        load ? `load ${load.load1.toFixed(1)} on ${load.cpus} CPUs` : "",
        load ? `${gb(load.memAvailableMb)} GB free` : "",
        running === null ? "" : `${running} agent(s) running${limit === null ? "" : `, limit ${limit}`}`,
      ].filter(Boolean);
      const detail = host.reason ? `Cannot take it: ${host.reason}` : facts.join(" \u00b7 ");
      return [{ serverId: host.serverId, name: hostTitle(host), picked, usable: host.reason === null, detail, cost: host.cost }];
    })
    .sort((a, b) =>
      Number(b.picked) - Number(a.picked) || Number(b.usable) - Number(a.usable) || (a.cost ?? Infinity) - (b.cost ?? Infinity) || 0,
    )
    .map(({ cost: _cost, ...row }) => row);
}

export interface ListedAgent extends AgentRow {
  host: string;
  serverId: string;
  isLocal: boolean;
  /** The row is the last one known of a host that is not followed now. */
  old: boolean;
}

const NEED_ORDER = ["approval", "error", "finished"];

/** Every agent once, under what it needs or does. Most urgent first, then the latest change first. */
export function groupAgents(hosts: readonly AgentHost[]): { title: string; agents: ListedAgent[] }[] {
  const all = hosts.flatMap((host) =>
    host.agents.map((agent) => ({
      ...agent,
      host: host.isLocal ? `${host.name} (this host)` : host.name,
      serverId: host.serverId,
      isLocal: host.isLocal,
      old: host.state !== "live",
    })),
  );
  const urgency = (agent: ListedAgent) => (agent.needs ? NEED_ORDER.indexOf(agent.needs) : 0);
  all.sort((a, b) => urgency(a) - urgency(b) || (a.ageMs ?? Infinity) - (b.ageMs ?? Infinity) || 0);
  const busy = (agent: ListedAgent) =>
    agent.status === "running" || agent.status === "starting" || agent.waitingOn > 0;
  return [
    { title: "Needs you", agents: all.filter((agent) => agent.needs) },
    { title: "Running", agents: all.filter((agent) => !agent.needs && busy(agent)) },
    { title: "Idle", agents: all.filter((agent) => !agent.needs && !busy(agent)) },
  ];
}

/** What an agent is doing or wants, in a word or two. */
export function agentState(agent: Pick<AgentRow, "needs" | "status" | "waitingOn">): string {
  if (agent.needs === "approval") return "Needs approval";
  if (agent.needs === "error" || agent.status === "error") return "Failed";
  if (agent.waitingOn > 0 && agent.status === "idle") return `Waiting on ${agent.waitingOn}`;
  if (agent.needs === "finished") return "Finished";
  if (agent.status === "starting") return "Starting";
  return agent.status === "running" ? "Running" : "Idle";
}

export function agentDetail(agent: ListedAgent, sinceMs: number): string {
  const age = agent.ageMs === null ? "" : ago(agent.ageMs + Math.max(0, sinceMs));
  return [agent.host, agent.project, agent.model, age].filter(Boolean).join(" \u00b7 ");
}

/** Said above the list for each host whose agents may be missing or out of date. */
export function agentTrouble(host: AgentHost, sinceMs: number): string | null {
  if (host.state === "connecting") return `${host.name}: asking for its agents...`;
  if (host.state === "live") return host.more ? `${host.name}: has more agents than are listed.` : null;
  const known =
    host.lostMs === null ? "Its agents are not known." : `Its agents are as of ${ago(host.lostMs + Math.max(0, sinceMs))}.`;
  return `${host.name}: ${host.error ?? "cannot be followed"}. ${known}`;
}
