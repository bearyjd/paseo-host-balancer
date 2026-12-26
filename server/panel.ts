// The server half of the app panel: the load of every host, and the "start on best host" button.
// Both use the same choosing and placing code as the pick_host tool. Tests: tests/panel.test.ts
import { errorText } from "../shared/redact.ts";
import { MAX_PROBE_DEADLINE_MS } from "../shared/settings.ts";
import type { Deps, HostRef, PlacementResult, TaskSize } from "../shared/types.ts";
import type { HostRow, Overview, StartEntry, StartResult, StartStatus } from "../shared/rpc.ts";
import { checkedOutBranch } from "./git-safety.ts";
import { decideHost, failureText, LIST_HOSTS_TIMEOUT_MS, recheckSafety, type PickDeps } from "./pick-host.ts";
import { bounded, placeLocal, placeLocalWorktree, placeRemote } from "./place.ts";
import { agentLimit, costOf } from "./score.ts";

type PanelDeps = PickDeps & Pick<Deps, "paseo">;

/** Finished starts kept so that the panel can still ask about them. */
const KEPT_JOBS = 50;
/** Longer than a fetch, a worktree and an agent creation together. */
const START_DEADLINE_MS = 6 * 60_000;
/** Longer than any probe deadline, with time for the settings, the workspace, the hosts and git. */
export const OVERVIEW_LIMIT_MS = MAX_PROBE_DEADLINE_MS + 30_000;
/** How long one overview request waits for its read. The daemon gives a plugin request 30 s. */
const OVERVIEW_WAIT_MS = 20_000;
/** A finished read that the panel did not come back for is dropped after this. */
const OVERVIEW_KEEP_MS = 60_000;

/** The first line of a task, short enough for a title. */
export function titleOf(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/)[0]!.trim();
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}...` : line;
}

const hostName = (host: HostRef) => (host.isLocal ? "the local host" : host.label || host.serverId);

/** What the app asks about or starts: one of the two ids. */
export interface Source {
  workspaceId?: string | undefined;
  projectId?: string | undefined;
}

export interface Wishes {
  size?: TaskSize | undefined;
  /** serverId of the one host to use. */
  pin?: string | undefined;
}

/** The directory of the work, from the daemon. The app never sends a path. */
async function directoryOf(deps: PanelDeps, { workspaceId, projectId }: Source, signal: AbortSignal): Promise<string> {
  if (projectId !== undefined) {
    const { projects } = await bounded(deps.clock, deps.paseo.projects.list(), LIST_HOSTS_TIMEOUT_MS, signal);
    const project = projects.find((one) => one.projectId === projectId);
    if (!project || project.projectKind !== "git") throw new Error("this host has no git project with that id");
    return project.projectRootPath;
  }
  if (workspaceId === undefined) throw new Error("no workspace and no project was given");
  const found = await bounded(deps.clock, deps.paseo.workspaces.ref(workspaceId).refresh(), LIST_HOSTS_TIMEOUT_MS, signal);
  if (!found?.workspaceDirectory) throw new Error("this host has no workspace with that id");
  return found.workspaceDirectory;
}

async function readSettings(deps: PanelDeps, signal: AbortSignal) {
  const settings = await bounded(deps.clock, deps.settings.read(), LIST_HOSTS_TIMEOUT_MS, signal);
  if (settings.status !== "ready") throw new Error(`the host balancer settings are invalid: ${settings.error}`);
  return settings.values;
}

export type OverviewInput = Source & Wishes & { provider?: string | undefined };

/**
 * Every host with its load or the reason it has none. Starts nothing and records no placement.
 * Ends at limitMs even when the daemon never answers, and never throws.
 */
export async function readOverview(
  deps: PanelDeps,
  about: OverviewInput,
  signal: AbortSignal,
  limitMs = OVERVIEW_LIMIT_MS,
): Promise<Overview> {
  const over = new AbortController();
  const work = overviewOf(deps, about, AbortSignal.any([signal, over.signal]));
  try {
    return await bounded(deps.clock, work, limitMs, signal);
  } catch {
    return { ok: false, error: "reading the hosts took too long" };
  } finally {
    over.abort();
  }
}

async function overviewOf(deps: PanelDeps, about: OverviewInput, signal: AbortSignal): Promise<Overview> {
  try {
    const settings = await readSettings(deps, signal);
    const cwd = await directoryOf(deps, about, signal);
    const provider = about.provider?.split("/")[0];
    const query = {
      ...{ cwd, needs: [], record: false, readAll: true, provider },
      ...{ size: about.size, pin: about.pin, limit: "firm" as const, project: about.projectId !== undefined },
    };
    const { choice, readings } = await decideHost(deps, query, settings, signal);
    const { tuning } = settings;

    const reasons = new Map<string, string>();
    for (const { serverId, code, message } of choice.excluded) {
      // Not being the host asked for says nothing about the host.
      if (serverId && code !== "not-pinned") reasons.set(serverId, [reasons.get(serverId), message].filter(Boolean).join("; "));
    }
    const ranked = new Map(choice.ranked.map(({ host, cost }) => [host.serverId, cost]));
    const hosts: HostRow[] = readings.map(({ host, reading, running }) => {
      const load = reading.ok ? reading.load : null;
      const recent = deps.recent.count(host.serverId, tuning.recentWindowMs);
      let reason = reasons.get(host.serverId) ?? null;
      // A host kept out for another reason was read too; say when that read failed.
      if (!reading.ok && !reason?.includes(reading.reason)) {
        reason = [reason, `no load reading: ${reading.reason}`].filter(Boolean).join("; ");
      }
      return {
        serverId: host.serverId,
        name: host.label || host.serverId,
        isLocal: host.isLocal,
        load,
        // For a host in the ranking, the cost it was ranked by: a large task counts there too.
        cost: ranked.get(host.serverId) ?? (load ? costOf(load, deps.recent.weight(host.serverId, tuning.recentWindowMs), tuning) : null),
        recent,
        reason,
        running: running ?? null,
        limit: load ? agentLimit(load.cpus, tuning) : null,
      };
    });
    for (const { host, serverId, message } of choice.excluded) {
      if (serverId && readings.some((read) => read.host.serverId === serverId)) continue;
      const unread = { load: null, cost: null, recent: 0, running: null, limit: null };
      hosts.push({ serverId, name: host, isLocal: false, ...unread, reason: message });
    }
    hosts.sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name));

    const picked = choice.chosen ? hostName(choice.chosen.host) : null;
    return { ok: true, hosts, picked, pickedId: choice.chosen?.host.serverId ?? null, reason: choice.reason };
  } catch (error) {
    return { ok: false, error: signal.aborted ? "reading the hosts took too long" : errorText(error) };
  }
}

/**
 * Runs each overview outside the requests that ask for it, because reading the hosts may take
 * longer than the daemon gives one request. Asking again with the same request id waits for the
 * same read.
 */
export function createOverviewJobs(options: { waitMs?: number; keepMs?: number } = {}) {
  const { waitMs = OVERVIEW_WAIT_MS, keepMs = OVERVIEW_KEEP_MS } = options;
  const jobs = new Map<string, Promise<Overview>>();
  const stopped = new AbortController();
  const pending: Overview = { ok: false, error: "still reading the hosts", pending: true };

  return {
    async read(deps: PanelDeps, input: OverviewInput & { requestId: string }): Promise<Overview> {
      const { requestId, ...about } = input;
      let job = jobs.get(requestId);
      if (!job) {
        job = readOverview(deps, about, stopped.signal);
        jobs.set(requestId, job);
        void job.then(() => setTimeout(() => jobs.delete(requestId), keepMs).unref());
      }
      const waited = new AbortController();
      const later = deps.clock.sleep(waitMs, waited.signal).then(
        () => pending,
        () => pending,
      );
      const overview = await Promise.race([job, later]);
      waited.abort();
      if (overview !== pending) jobs.delete(requestId);
      return overview;
    },
    /** Cancels what is still being read. */
    stop() {
      stopped.abort(new Error("the plugin is stopping"));
    },
  };
}

export interface StartInput extends Source, Wishes {
  requestId: string;
  prompt: string;
  provider: string;
  modeId?: string | undefined;
}

/** One press of the button. Never throws, and never falls back from the chosen host. */
export async function startOnBestHost(
  deps: PanelDeps,
  input: StartInput,
  signal: AbortSignal,
  /** Asked once a host is chosen, right before anything is created. False stops the start. */
  go: () => boolean = () => true,
): Promise<StartResult> {
  const refused = (message: string, state: StartResult["state"] = "failed"): StartResult => ({ ok: false, state, message, agent: null });
  let release = () => {};
  let ended = () => {};
  try {
    signal.throwIfAborted();
    const settings = await readSettings(deps, signal);
    const cwd = await directoryOf(deps, input, signal);
    const { size, pin } = input;
    const provider = input.provider.split("/")[0];
    const query = { cwd, needs: [], record: true, size, pin, provider, limit: "firm" as const, project: input.projectId !== undefined };
    const decision = await decideHost(deps, query, settings, signal);
    ({ release, ended } = decision);
    const { choice, safety, target } = decision;
    if (!choice.chosen) return refused(choice.reason, "no-host");

    const { host } = choice.chosen;
    const agent = {
      prompt: input.prompt,
      provider: input.provider,
      ...(input.modeId === undefined ? {} : { modeId: input.modeId }),
    };
    const title = titleOf(input.prompt);
    signal.throwIfAborted();
    // Checked again before anything exists: work saved while the hosts were read stops a remote start.
    if (!host.isLocal) {
      // A remote host is only ever a target when the safety check passed.
      if (!target || !safety.ok) throw new Error("the chosen host has no mapped path or pushed commit");
      await recheckSafety(deps, cwd, safety.repo, signal);
    }
    const baseRef = host.isLocal && input.workspaceId === undefined ? await checkedOutBranch(deps, cwd, signal) : "";
    signal.throwIfAborted();
    if (!go()) {
      release();
      return refused("Nothing was started: the task was taken back.", "no-host");
    }
    let placed: PlacementResult;
    if (host.isLocal && input.workspaceId === undefined) {
      placed = await placeLocalWorktree(deps, { serverId: host.serverId, cwd, baseRef, title, agent }, signal);
    } else if (host.isLocal) {
      const local = { serverId: host.serverId, workspaceId: input.workspaceId!, cwd, agent };
      placed = await placeLocal(deps, local, signal);
    } else {
      if (!target || !safety.ok) throw new Error("the chosen host has no mapped path or pushed commit");
      placed = await placeRemote(
        deps,
        { target, repo: safety.repo, fetchFirst: true, agent, ...(input.projectId === undefined ? {} : { title }) },
        signal,
      );
    }
    if (!placed.ok) {
      release();
      const why = [`Nothing was started. ${hostName(host)} was picked, and there is no fallback to another host.`];
      // What could not be archived may be a running agent.
      const state = placed.cleanup.failed.length > 0 ? "unknown" : "failed";
      return refused([...why, choice.reason, failureText(placed)].join("\n"), state);
    }
    const own = "It works in a new git worktree there; archive that workspace when you are done.";
    const where = !host.isLocal
      ? own
      : input.workspaceId === undefined
        ? `${own} The worktree starts at the last commit of the project's branch, without uncommitted changes.`
        : "It works in this workspace's own checkout.";
    return {
      ok: true,
      state: "started",
      message: [`Started an agent on ${hostName(host)}.`, choice.reason, where].join("\n"),
      agent: {
        serverId: placed.serverId,
        workspaceId: placed.workspaceId,
        agentId: placed.agentId,
        host: hostName(host),
        isLocal: host.isLocal,
      },
    };
  } catch (error) {
    release();
    return refused(`Nothing was started: ${signal.aborted ? "the start was cancelled or took too long" : errorText(error)}.`);
  } finally {
    ended();
  }
}

/**
 * Runs each start outside the request that asked for it, because a plugin request times out long
 * before a remote placement can. A request id that runs or has started an agent starts nothing again; one
 * whose start failed may be sent again.
 */
export function createStartJobs(options: { deadlineMs?: number } = {}) {
  const { deadlineMs = START_DEADLINE_MS } = options;
  /** In order of arrival. */
  const jobs = new Map<string, { input: StartInput; at: number; result: StartResult | null }>();
  const stopped = new AbortController();

  function forgetOldest() {
    for (const [requestId, { result }] of jobs) {
      if (jobs.size <= KEPT_JOBS) return;
      if (result) jobs.delete(requestId);
    }
  }

  return {
    start(deps: PanelDeps, input: StartInput): { requestId: string } {
      const { requestId } = input;
      if (jobs.get(requestId)?.result?.ok === false) jobs.delete(requestId);
      if (!jobs.has(requestId)) {
        const job = { input, at: deps.clock.now(), result: null as StartResult | null };
        jobs.set(requestId, job);
        const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(deadlineMs)]);
        void startOnBestHost(deps, input, signal).then((result) => {
          deps.log?.(`start ok=${result.ok}`);
          job.result = result;
          forgetOldest();
        });
      }
      return { requestId };
    },
    status(requestId: string): StartStatus {
      const job = jobs.get(requestId);
      if (!job) return { state: "unknown" };
      return job.result === null ? { state: "running" } : { state: "done", result: job.result };
    },
    /** Lists a start that was made elsewhere. */
    note(input: StartInput, result: StartResult, at: number) {
      jobs.delete(input.requestId);
      jobs.set(input.requestId, { input, at, result });
      forgetOldest();
    },
    /** Newest first. */
    list(clock: Deps["clock"]): StartEntry[] {
      return [...jobs]
        .map(([requestId, { input, at, result }]) => ({
          requestId,
          title: titleOf(input.prompt),
          workspaceId: input.workspaceId ?? null,
          projectId: input.projectId ?? null,
          ageMs: Math.max(0, clock.now() - at),
          result,
        }))
        .reverse();
    },
    /** Cancels what is running: a cancelled start creates nothing more. */
    stop() {
      stopped.abort(new Error("the plugin is stopping"));
    },
  };
}
