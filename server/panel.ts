// The server half of the app panel: the load of every host, and the "start on best host" button.
// Both use the same choosing and placing code as the pick_host tool. Tests: tests/panel.test.ts
import { errorText } from "../shared/redact.ts";
import { MAX_PROBE_DEADLINE_MS } from "../shared/settings.ts";
import type { Deps, HostRef, PlacementResult } from "../shared/types.ts";
import type { HostRow, Overview, StartResult, StartStatus } from "../shared/rpc.ts";
import { decideHost, failureText, recheckSafety, type PickDeps } from "./pick-host.ts";
import { bounded, placeLocal, placeRemote } from "./place.ts";
import { costOf } from "./score.ts";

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

const hostName = (host: HostRef) => (host.isLocal ? "the local host" : host.label || host.serverId);

/** The directory of a workspace, from the daemon. The panel never sends a path. */
async function workspaceDirectory(deps: PanelDeps, workspaceId: string): Promise<string> {
  const found = await deps.paseo.workspaces.ref(workspaceId).refresh();
  if (!found?.workspaceDirectory) throw new Error("this host has no workspace with that id");
  return found.workspaceDirectory;
}

async function readSettings(deps: PanelDeps) {
  const settings = await deps.settings.read();
  if (settings.status !== "ready") throw new Error(`the host balancer settings are invalid: ${settings.error}`);
  return settings.values;
}

/**
 * Every host with its load or the reason it has none. Starts nothing and records no placement.
 * Ends at limitMs even when the daemon never answers, and never throws.
 */
export async function readOverview(
  deps: PanelDeps,
  workspaceId: string,
  signal: AbortSignal,
  limitMs = OVERVIEW_LIMIT_MS,
): Promise<Overview> {
  const over = new AbortController();
  const work = overviewOf(deps, workspaceId, AbortSignal.any([signal, over.signal]));
  try {
    return await bounded(deps.clock, work, limitMs, signal);
  } catch {
    return { ok: false, error: "reading the hosts took too long" };
  } finally {
    over.abort();
  }
}

async function overviewOf(deps: PanelDeps, workspaceId: string, signal: AbortSignal): Promise<Overview> {
  try {
    const settings = await readSettings(deps);
    const cwd = await workspaceDirectory(deps, workspaceId);
    const query = { cwd, needs: [], record: false, readAll: true };
    const { choice, readings } = await decideHost(deps, query, settings, signal);
    const { tuning } = settings;

    const reasons = new Map<string, string>();
    for (const { serverId, message } of choice.excluded) {
      if (serverId) reasons.set(serverId, [reasons.get(serverId), message].filter(Boolean).join("; "));
    }
    const hosts: HostRow[] = readings.map(({ host, reading }) => {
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
        cost: load ? costOf(load, recent, tuning) : null,
        recent,
        reason,
      };
    });
    for (const { host, serverId, message } of choice.excluded) {
      if (serverId && readings.some((read) => read.host.serverId === serverId)) continue;
      hosts.push({ serverId, name: host, isLocal: false, load: null, cost: null, recent: 0, reason: message });
    }
    hosts.sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name));

    const picked = choice.chosen ? hostName(choice.chosen.host) : null;
    return { ok: true, hosts, picked, reason: choice.reason };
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
    async read(deps: PanelDeps, input: { requestId: string; workspaceId: string }): Promise<Overview> {
      const { requestId, workspaceId } = input;
      let job = jobs.get(requestId);
      if (!job) {
        job = readOverview(deps, workspaceId, stopped.signal);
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

export interface StartInput {
  requestId: string;
  workspaceId: string;
  prompt: string;
  provider: string;
  modeId?: string | undefined;
}

/** One press of the button. Never throws, and never falls back from the chosen host. */
export async function startOnBestHost(deps: PanelDeps, input: StartInput, signal: AbortSignal): Promise<StartResult> {
  const refused = (message: string): StartResult => ({ ok: false, message, agent: null });
  let release = () => {};
  try {
    signal.throwIfAborted();
    const settings = await readSettings(deps);
    const cwd = await workspaceDirectory(deps, input.workspaceId);
    const decision = await decideHost(deps, { cwd, needs: [], record: true }, settings, signal);
    release = decision.release;
    const { choice, safety, target } = decision;
    if (!choice.chosen) return refused(choice.reason);

    const { host } = choice.chosen;
    const agent = {
      prompt: input.prompt,
      provider: input.provider,
      ...(input.modeId === undefined ? {} : { modeId: input.modeId }),
    };
    signal.throwIfAborted();
    let placed: PlacementResult;
    if (host.isLocal) {
      const local = { serverId: host.serverId, workspaceId: input.workspaceId, cwd, agent };
      placed = await placeLocal(deps, local, signal);
    } else {
      // A remote host is only ever a target when the safety check passed.
      if (!target || !safety.ok) throw new Error("the chosen host has no mapped path or pushed commit");
      await recheckSafety(deps, cwd, safety.repo, signal);
      placed = await placeRemote(deps, { target, repo: safety.repo, fetchFirst: true, agent }, signal);
    }
    if (!placed.ok) {
      release();
      const why = [`Nothing was started. ${hostName(host)} was picked, and there is no fallback to another host.`];
      return refused([...why, choice.reason, failureText(placed)].join("\n"));
    }
    const where = host.isLocal
      ? "It works in this workspace's own checkout."
      : "It works in a new git worktree there; archive that workspace when you are done.";
    return {
      ok: true,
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
  }
}

/**
 * Runs each start outside the request that asked for it, because a plugin request times out long
 * before a remote placement can. A request id that is already known starts nothing again.
 */
export function createStartJobs(options: { deadlineMs?: number } = {}) {
  const { deadlineMs = START_DEADLINE_MS } = options;
  /** Null while running. In order of arrival. */
  const jobs = new Map<string, StartResult | null>();
  const stopped = new AbortController();

  function forgetOldest() {
    for (const [requestId, result] of jobs) {
      if (jobs.size <= KEPT_JOBS) return;
      if (result) jobs.delete(requestId);
    }
  }

  return {
    start(deps: PanelDeps, input: StartInput): { requestId: string } {
      const { requestId } = input;
      if (!jobs.has(requestId)) {
        jobs.set(requestId, null);
        const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(deadlineMs)]);
        void startOnBestHost(deps, input, signal).then((result) => {
          deps.log?.(`start ok=${result.ok}`);
          jobs.set(requestId, result);
          forgetOldest();
        });
      }
      return { requestId };
    },
    status(requestId: string): StartStatus {
      const result = jobs.get(requestId);
      if (result === undefined) return { state: "unknown" };
      return result === null ? { state: "running" } : { state: "done", result };
    },
    /** Cancels what is running: a cancelled start creates nothing more. */
    stop() {
      stopped.abort(new Error("the plugin is stopping"));
    },
  };
}
