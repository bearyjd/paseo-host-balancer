// Creating the worktree and the agent, and cleaning up. Owned by builder "place".
// Tests: tests/place.test.ts
//
// Rules for every function here:
// - The signal is checked right before each workspace, terminal and agent is created (the
//   worktree is created with its workspace). Something whose creation resolves after a cancel is
//   archived.
// - A remote client comes from deps.paseo.hosts.client(serverId) and is disposed in finally.
//   deps.paseo itself is never disposed.
// - A create that rejects may still have created something (seen on 0.22.1, see
//   prototype/RESULTS.md). The ids are chosen here before creating, so that cleanup can look for
//   them.
// - What a call creates on a remote host is recorded on disk before the request, and the record is
//   cleared when the call succeeds or its cleanup does. server/recover.ts reads what is left.
// - On any failure, only what this call created is archived, and whatever could not be is
//   reported. Never the existing checkout, never the probe workspace. The local branch of a new
//   worktree stays behind in the mapped checkout.
// - Failures and cancellation are returned as PlacementFailure with the per-step report, not
//   thrown.
import { randomBytes, randomUUID } from "node:crypto";
import type {
  AgentAddress,
  AgentSpec,
  CleanupReport,
  Clock,
  CreatedResource,
  LeftBehind,
  LocalPlacementInput,
  PaseoApi,
  PlaceDeps,
  PlacementFailure,
  PlacementResult,
  PrepareInput,
  PrepareResult,
  RemoteCommand,
  RemotePlacementInput,
  StartRecord,
  StepReport,
} from "../shared/types.ts";
import { releaseClient } from "./load.ts";
import { systemClock } from "./system.ts";

type WorkspaceHandle = Awaited<ReturnType<PaseoApi["workspaces"]["create"]>>;
type Unverified = CleanupReport["failed"][number];

interface ArchiveResult {
  archivedAt?: string | null;
  error?: string | null;
  warnings?: { message: string }[];
  directoryLeftBehind?: { path: string; reason: string } | undefined;
}

/** Workspace metadata key naming the agent a worktree was prepared for. */
export const PREPARED_KEY = "host-balancer.preparedFor";
/** Workspace metadata key holding the nonce of the start that made a worktree. */
export const NONCE_KEY = "host-balancer.nonce";
/** Every worktree and branch made here starts with this. */
export const WORKTREE_PREFIX = "hb-";

export const CONNECT_TIMEOUT_MS = 15_000;
const FETCH_DEADLINE_MS = 60_000;
/** Before the one retry of a failed fetch: another process may hold the refs. */
const FETCH_RETRY_MS = 1000;
const VERIFY_DEADLINE_MS = 15_000;
const CREATE_TIMEOUT_MS = 120_000;
/** How long a cancelled call still waits for a create in flight, so it can be archived. */
const CANCEL_GRACE_MS = 10_000;
export const CLEANUP_TIMEOUT_MS = 30_000;
/**
 * The longest a start can take from its first record: both creates, each with its cancel grace and
 * lookup, the HEAD check, both archives, and a minute to spare.
 */
export const LONGEST_START_MS =
  2 * (CREATE_TIMEOUT_MS + CANCEL_GRACE_MS + CLEANUP_TIMEOUT_MS) +
  VERIFY_DEADLINE_MS +
  2 * CLEANUP_TIMEOUT_MS +
  60_000;

// Fixed scripts: nothing is interpolated. A terminal is a TTY, so both git and ssh are told not
// to prompt. No `exit` or `exec`, which would skip the runner's end marker.
const FETCH_SCRIPT = [
  'if [ -z "$GIT_SSH_COMMAND$GIT_SSH" ] && ! git config --get core.sshCommand >/dev/null; then',
  "  export GIT_SSH_COMMAND='ssh -oBatchMode=yes'",
  "fi",
  // Every branch: a single-branch clone would otherwise never get the caller's commit. Pruned,
  // or a deleted branch "a" blocks every later fetch of a branch "a/b".
  "GIT_TERMINAL_PROMPT=0 git fetch --quiet --prune origin '+refs/heads/*:refs/remotes/origin/*'",
].join("\n");
const VERIFY_SCRIPT = "git rev-parse HEAD";

class Unsettled extends Error {}
/** A remote command that ran and failed. */
class NonZeroExit extends Error {}

/**
 * Waits for work for at most limitMs, or graceMs after a cancel. Past that it rejects with
 * Unsettled; the work itself cannot be stopped.
 */
export async function bounded<T>(
  clock: Clock,
  work: Promise<T>,
  limitMs: number,
  signal?: AbortSignal,
  graceMs = 0,
): Promise<T> {
  const timers = new AbortController();
  const giveUp = new Promise<never>((_, reject) => {
    const after = (ms: number, why: string) =>
      void clock.sleep(ms, timers.signal).then(
        () => reject(new Unsettled(why)),
        () => {},
      );
    after(limitMs, `no answer within ${limitMs} ms`);
    const cancelled = () => after(graceMs, "cancelled before the host answered");
    if (signal?.aborted) cancelled();
    else signal?.addEventListener("abort", cancelled, { once: true, signal: timers.signal });
  });
  try {
    return await Promise.race([work, giveUp]);
  } finally {
    timers.abort();
  }
}

/** The last fetch queued for each mapped checkout. */
const fetchTurns = new Map<string, Promise<void>>();

/**
 * Runs work when every earlier call with the same key has finished: concurrent fetches in one
 * checkout fail each other with "cannot lock ref". A cancel ends the wait, not the work, which
 * handles its own.
 */
async function inTurn<T>(key: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const previous = fetchTurns.get(key) ?? Promise.resolve();
  let finish = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  const tail = previous.then(() => done);
  fetchTurns.set(key, tail);
  let stopWaiting = () => {};
  try {
    signal.throwIfAborted();
    await Promise.race([
      previous,
      new Promise<never>((_, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        stopWaiting = () => signal.removeEventListener("abort", abort);
      }),
    ]);
    stopWaiting();
    signal.throwIfAborted();
    return await work();
  } finally {
    stopWaiting();
    finish();
    void tail.then(() => {
      if (fetchTurns.get(key) === tail) fetchTurns.delete(key);
    });
  }
}

/** Error text for a report. A git error may repeat a URL with a password or token in it. */
export function describe(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/'"]*@/gi, "$1");
}

async function step<T>(
  clock: Clock,
  steps: StepReport[],
  name: string,
  work: () => Promise<T>,
): Promise<T> {
  const started = clock.now();
  try {
    const value = await work();
    steps.push({ step: name, ok: true, ms: clock.now() - started });
    return value;
  } catch (error) {
    steps.push({ step: name, ok: false, ms: clock.now() - started, error: describe(error) });
    throw error;
  }
}

/** What one call has made so far. */
interface Ledger {
  steps: StepReport[];
  created: CreatedResource[];
  /** Possibly created, but cleanup could not find out. */
  unverified: Unverified[];
  /** The record on disk of what this call creates on a remote host. */
  record?: StartRecord;
  /** A workspace create rejected and none was listed: the host may still be making it. */
  unlisted?: boolean;
}

const newLedger = (): Ledger => ({ steps: [], created: [], unverified: [] });

/** Saves the ledger's record. A start goes on without one: the disk must not stop all work. */
function keepRecord(deps: Pick<PlaceDeps, "records" | "log">, ledger: Ledger, record: StartRecord) {
  try {
    deps.records.save(record);
    ledger.record = record;
  } catch (error) {
    deps.log?.(`could not record the start ${record.nonce} on server ${record.serverId}: ${describe(error)}`);
  }
}

/**
 * Clears the record of a start that is complete. Throws when the disk refuses, and the caller
 * then fails the start: a workspace handed out with its record still there could be archived by
 * a later run of the plugin.
 */
function completeRecord(deps: Pick<PlaceDeps, "records">, ledger: Ledger) {
  if (ledger.record) deps.records.remove(ledger.record.nonce);
}

async function fail(
  deps: Pick<PlaceDeps, "clock" | "log" | "records">,
  api: PaseoApi | null,
  ledger: Ledger,
  error: unknown,
  signal: AbortSignal,
): Promise<PlacementFailure> {
  const { clock } = deps;
  // Read before cleanup: a cancel that arrives during it did not cause this failure.
  const cancelled = signal.aborted;
  // Cleanup deliberately ignores the signal: a cancelled call still has to clean up.
  const cleanup =
    api && ledger.created.length > 0
      ? await archiveCreated(api, ledger.created, clock)
      : { archived: [], failed: [] };
  cleanup.failed.push(...ledger.unverified);
  if (cleanup.failed.length === 0 && !ledger.unlisted) {
    try {
      completeRecord(deps, ledger);
    } catch (why) {
      deps.log?.(`could not clear the record of the start ${ledger.record?.nonce}: ${describe(why)}`);
    }
  }
  // Logged because a cancelled call's answer reaches nobody.
  for (const { kind, id, serverId, error: why } of cleanup.failed) {
    deps.log?.(`COULD NOT ARCHIVE ${kind} ${id} on server ${serverId}: ${why}`);
  }
  for (const { id, serverId, path, reason } of cleanup.leftBehind ?? []) {
    deps.log?.(`directory left behind by workspace ${id} on server ${serverId}: ${path} (${reason})`);
  }
  return {
    ok: false,
    error: cancelled ? "cancelled" : describe(error),
    cancelled,
    steps: ledger.steps,
    cleanup,
  };
}

/**
 * Runs body with a client for serverId, and disposes it whatever happens. The answer does not
 * wait for the dispose: the daemon throws away the answer of a call cancelled meanwhile, and
 * whatever that answer named would be left on the host.
 */
async function onHost<T>(
  deps: PlaceDeps,
  serverId: string,
  ledger: Ledger,
  signal: AbortSignal,
  body: (api: PaseoApi) => Promise<T>,
): Promise<T | PlacementFailure> {
  let api: PaseoApi | null = null;
  try {
    try {
      api = await step(deps.clock, ledger.steps, "connect", async () => {
        signal.throwIfAborted();
        const connecting = deps.paseo.hosts.client(serverId);
        try {
          return await bounded(deps.clock, connecting, CONNECT_TIMEOUT_MS, signal);
        } catch (error) {
          // A client that arrives after we stopped waiting is still ours to dispose.
          void connecting.then((late) => late.dispose()).catch(() => {});
          throw error;
        }
      });
      return await body(api);
    } catch (error) {
      return await fail(deps, api, ledger, error, signal);
    }
  } finally {
    // After any terminal that is still to be killed through this client.
    if (api) void releaseClient(api, deps.clock, deps.clock.now() + CLEANUP_TIMEOUT_MS);
  }
}

/**
 * Looks for a workspace a failed create may have left: by the chosen id, or by the random
 * worktree directory name in case the host did not keep the id.
 */
async function findWorkspace(api: PaseoApi, workspaceId: string, slug: string): Promise<string[]> {
  const entries = await listWorkspaces(api);
  return entries
    .filter((entry) => entry.id === workspaceId || entry.workspaceDirectory?.split("/").pop() === slug)
    .map((entry) => entry.id);
}

/** Every workspace on the host `api` talks to, the background ones too. */
export async function listWorkspaces(api: PaseoApi) {
  const entries = [];
  let cursor: string | undefined;
  do {
    const page = await api.workspaces.list({
      filter: { includeBackground: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    entries.push(...page.entries);
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return entries;
}

/** Runs one create. When it rejects, records what it may have left, then rethrows. */
async function creating<T>(
  clock: Clock,
  ledger: Ledger,
  wanted: CreatedResource,
  signal: AbortSignal,
  create: () => Promise<T>,
  find: () => Promise<string[]>,
): Promise<T> {
  signal.throwIfAborted();
  try {
    return await bounded(clock, create(), CREATE_TIMEOUT_MS, signal, CANCEL_GRACE_MS);
  } catch (error) {
    try {
      const ids = await bounded(clock, find(), CLEANUP_TIMEOUT_MS);
      ledger.created.push(...ids.map((id) => ({ ...wanted, id })));
      // Its record stays for a later run. An agent needs none of this: it goes with its workspace.
      if (ids.length === 0 && wanted.kind === "workspace") ledger.unlisted = true;
      if (ids.length === 0 && error instanceof Unsettled) {
        ledger.unverified.push({ ...wanted, error: "still being created; it may appear later" });
      }
    } catch (lookup) {
      const why = `could not check whether it was created: ${describe(lookup)}`;
      ledger.unverified.push({ ...wanted, error: why });
    }
    throw error;
  }
}

async function findAgent(
  api: PaseoApi,
  agentId: string,
  inWorkspace: (workspaceId: string | undefined) => void,
): Promise<string[]> {
  try {
    const found = await api.agents.ref(agentId).refresh();
    if (!found) return [];
    inWorkspace(found.agent.workspaceId);
    return [agentId];
  } catch (error) {
    // Only an answer about this agent proves it is absent: "host not found" does not.
    const text = describe(error);
    if (/not found/i.test(text) && (/agent/i.test(text) || text.includes(agentId))) return [];
    throw error;
  }
}

/** Fetch, worktree and HEAD check, on an open client. Throws on failure. */
async function prepareOn(
  deps: PlaceDeps,
  api: PaseoApi,
  input: PrepareInput,
  ledger: Ledger,
  signal: AbortSignal,
): Promise<WorkspaceHandle> {
  const { target, repo } = input;
  const { serverId } = target.host;
  const { clock } = deps;

  async function remoteCommand(workspaceId: string, command: RemoteCommand, budgetMs: number) {
    signal.throwIfAborted();
    const result = await deps.remote(api, workspaceId, command, {
      clock,
      signal,
      deadlineAt: clock.now() + budgetMs,
    });
    // The output is not reported: git may print a URL with credentials.
    if (result.exitCode !== 0) throw new NonZeroExit(`${command.name} exited with ${result.exitCode}`);
    return result.lines;
  }

  if (input.fetchFirst) {
    await step(clock, ledger.steps, "fetch", async () => {
      signal.throwIfAborted();
      const probeId = await bounded(
        clock,
        deps.probeWorkspace(api, serverId, target.path, signal),
        CREATE_TIMEOUT_MS,
        signal,
        CANCEL_GRACE_MS,
      );
      const fetch = () =>
        remoteCommand(
          probeId,
          { name: "host-balancer fetch", script: FETCH_SCRIPT, cwd: target.path },
          FETCH_DEADLINE_MS,
        );
      // Each caller fetches for itself: a fetch already running may be older than its commit.
      await inTurn(`${serverId}\0${target.path}`, signal, async () => {
        try {
          await fetch();
        } catch (error) {
          if (!(error instanceof NonZeroExit)) throw error;
          // Once more, for a process outside this plugin that was fetching the same checkout.
          await clock.sleep(FETCH_RETRY_MS, signal);
          await fetch();
        }
      });
    });
  }

  const workspace = await step(clock, ledger.steps, "worktree", async () => {
    const id = `wks_${randomBytes(8).toString("hex")}`;
    const unique = `${WORKTREE_PREFIX}${randomBytes(6).toString("hex")}`;
    const wanted: CreatedResource = { kind: "workspace", id, serverId };
    deps.log?.(`creating workspace ${id} (worktree ${unique}) on server ${serverId}`);
    const handle = await creating(
      clock,
      ledger,
      wanted,
      signal,
      () => {
        keepRecord(deps, ledger, { nonce: unique, serverId, workspaceId: id, at: clock.now() });
        return api.workspaces.create({
          workspaceId: id,
          // From the commit itself: "checkout" of a branch name can give a stale local copy.
          source: {
            kind: "worktree",
            cwd: target.path,
            action: "branch-off",
            refName: repo.head,
            branchName: unique,
            worktreeSlug: unique,
          },
          title: input.title ?? `host-balancer: ${repo.branch}`,
          metadata: {
            [NONCE_KEY]: unique,
            ...(input.preparedFor === undefined ? {} : { [PREPARED_KEY]: input.preparedFor }),
          },
        });
      },
      () => findWorkspace(api, id, unique),
    );
    ledger.created.push({ ...wanted, id: handle.id });
    return handle;
  });

  await step(clock, ledger.steps, "verify", async () => {
    const lines = await remoteCommand(
      workspace.id,
      { name: "host-balancer verify", script: VERIFY_SCRIPT },
      VERIFY_DEADLINE_MS,
    );
    const commits = lines.map((line) => line.trim()).filter((line) => /^[0-9a-f]{40,64}$/.test(line));
    if (commits.length !== 1 || commits[0] !== repo.head) {
      throw new Error(
        `the new worktree is at ${commits.join(", ") || "an unreadable commit"}, not ${repo.head}`,
      );
    }
    signal.throwIfAborted();
  });
  return workspace;
}

/**
 * The fetch (when fetchFirst), then a new worktree workspace at the pushed commit repo.head, made
 * from the mapped checkout on a branch of its own, then a fixed `git rev-parse HEAD` in it, which
 * must equal repo.head. Never uses the existing checkout as the agent's workspace. Without
 * fetchFirst the create fails when the checkout does not have the commit yet. Starts no agent, so
 * it also serves a tool that only picks a host.
 */
export async function prepareRemote(
  deps: PlaceDeps,
  input: PrepareInput,
  signal: AbortSignal,
): Promise<PrepareResult> {
  const ledger = newLedger();
  const { serverId } = input.target.host;
  return onHost(deps, serverId, ledger, signal, async (api) => {
    const workspace = await prepareOn(deps, api, input, ledger, signal);
    completeRecord(deps, ledger);
    return {
      ok: true as const,
      serverId,
      workspaceId: workspace.id,
      head: input.repo.head,
      steps: ledger.steps,
    };
  });
}

/** Creates the agent through create, which is the workspace's or the daemon's. */
async function startAgent(
  deps: Pick<PlaceDeps, "clock" | "log" | "records">,
  api: PaseoApi,
  ledger: Ledger,
  serverId: string,
  signal: AbortSignal,
  spec: AgentSpec,
  parent: AgentAddress | undefined,
  create: (options: {
    agentId: string;
    config: { provider: string; modeId?: string };
    title?: string;
    prompt: string;
    parent?: AgentAddress;
  }) => ReturnType<PaseoApi["agents"]["create"]>,
  /** Told the agent's workspace, for a create that may have made one itself. */
  inWorkspace: (workspaceId: string | undefined) => void = () => {},
) {
  const { clock } = deps;
  return step(clock, ledger.steps, "agent", async () => {
    const agentId = randomUUID();
    const wanted: CreatedResource = { kind: "agent", id: agentId, serverId };
    deps.log?.(`creating agent ${agentId} on server ${serverId}`);
    const agent = await creating(
      clock,
      ledger,
      wanted,
      signal,
      () => {
        // Only a remote start has a record.
        if (ledger.record) keepRecord(deps, ledger, { ...ledger.record, agentId });
        return create({
          agentId,
          config: {
            provider: spec.provider,
            ...(spec.modeId === undefined ? {} : { modeId: spec.modeId }),
          },
          ...(spec.title === undefined ? {} : { title: spec.title }),
          prompt: spec.prompt,
          ...(parent ? { parent } : {}),
        });
      },
      () => findAgent(api, agentId, inWorkspace),
    );
    ledger.created.push({ ...wanted, id: agent.id });
    inWorkspace(agent.workspaceId ?? undefined);
    signal.throwIfAborted();
    return agent;
  });
}

/** prepareRemote, then the agent in that workspace, on one client. */
export async function placeRemote(
  deps: PlaceDeps,
  input: RemotePlacementInput,
  signal: AbortSignal,
): Promise<PlacementResult> {
  const ledger = newLedger();
  const { serverId } = input.target.host;
  return onHost(deps, serverId, ledger, signal, async (api) => {
    const workspace = await prepareOn(deps, api, input, ledger, signal);
    const agent = await startAgent(
      deps,
      api,
      ledger,
      serverId,
      signal,
      input.agent,
      input.parent,
      (options) => workspace.agents.create(options),
    );
    completeRecord(deps, ledger);
    return {
      ok: true as const,
      serverId,
      workspaceId: workspace.id,
      agentId: agent.id,
      steps: ledger.steps,
    };
  });
}

/**
 * The agent in the caller's own workspace (or cwd when it has none). Creates no worktree, and on
 * failure archives only the agent. Without a workspaceId the host may make a workspace for the
 * agent; a failure reports it.
 */
export async function placeLocal(
  deps: PlaceDeps,
  input: LocalPlacementInput,
  signal: AbortSignal,
): Promise<PlacementResult> {
  const ledger = newLedger();
  const { paseo, clock } = deps;
  const { serverId, workspaceId, cwd } = input;
  try {
    const agent = await startAgent(
      deps,
      paseo,
      ledger,
      serverId,
      signal,
      input.agent,
      input.parent,
      (options) =>
        workspaceId === null
          ? paseo.agents.create({ ...options, cwd })
          : paseo.workspaces.ref(workspaceId).agents.create(options),
      (made) => {
        // Without a workspace of the caller's, the host may have made one. It may as well have
        // reused one of the user's, so it is reported and not archived.
        if (workspaceId !== null || !made) return;
        const error = "may have been created with the agent; not archived";
        ledger.unverified.push({ kind: "workspace", id: made, serverId, error });
      },
    );
    return {
      ok: true,
      serverId,
      workspaceId: workspaceId ?? agent.workspaceId ?? "",
      agentId: agent.id,
      steps: ledger.steps,
    };
  } catch (error) {
    return fail(deps, paseo, ledger, error, signal);
  }
}

/**
 * Archives agents, then workspaces, on the host `api` talks to. Tries every one and never
 * throws. An archive result with an error, or with no archivedAt, counts as failed. Archiving is
 * never forced, so a workspace holding work is reported instead of destroyed.
 */
export async function archiveCreated(
  api: PaseoApi,
  created: readonly CreatedResource[],
  clock: Clock = systemClock,
): Promise<CleanupReport> {
  const report: CleanupReport = { archived: [], failed: [] };
  const agentsFirst = [...created].sort(
    (a, b) => Number(a.kind !== "agent") - Number(b.kind !== "agent"),
  );
  for (const resource of agentsFirst) {
    try {
      const work: Promise<ArchiveResult> =
        resource.kind === "agent"
          ? api.agents.ref(resource.id).archive()
          : api.workspaces.archive(resource.id);
      const result = await bounded(clock, work, CLEANUP_TIMEOUT_MS);
      if (result.error || !result.archivedAt) {
        const why = [result.error, ...(result.warnings ?? []).map((warning) => warning.message)];
        // The host's error is usually the first warning again.
        throw new Error([...new Set(why.filter(Boolean))].join("; ") || "the host did not archive it");
      }
      report.archived.push(resource);
      if (result.directoryLeftBehind) {
        const { id, serverId } = resource;
        (report.leftBehind ??= []).push({ id, serverId, ...result.directoryLeftBehind });
      }
    } catch (error) {
      report.failed.push({ ...resource, error: describe(error) });
    }
  }
  return report;
}

async function findPrepared(api: PaseoApi, workspaceId: string) {
  let cursor: string | undefined;
  do {
    const page = await api.workspaces.list({
      filter: { includeBackground: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    const found = page.entries.find((entry) => entry.id === workspaceId);
    if (found) return found;
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return undefined;
}

export interface ReleaseInput {
  serverId: string;
  workspaceId: string;
  /** The calling agent, from the daemon's context. Never from tool input. */
  callerId: string;
}

export type ReleaseResult =
  | { ok: true; steps: StepReport[]; leftBehind: LeftBehind[] }
  | PlacementFailure;

/**
 * Archives one worktree workspace that was prepared for this caller, with the agents in it.
 * Anything else, such as the probe workspace or a workspace of the user's, is refused. Never
 * forced: the host refuses when an agent is still running there or a file is not committed.
 * Commits that were not pushed stay on the worktree's branch in the mapped checkout.
 */
export async function releaseRemote(
  deps: PlaceDeps,
  input: ReleaseInput,
  signal: AbortSignal,
): Promise<ReleaseResult> {
  const ledger = newLedger();
  const { serverId, workspaceId, callerId } = input;
  const { clock } = deps;
  return onHost(deps, serverId, ledger, signal, async (api) => {
    await step(clock, ledger.steps, "find", async () => {
      const found = await bounded(clock, findPrepared(api, workspaceId), CLEANUP_TIMEOUT_MS, signal);
      if (!found) throw new Error("that host has no active workspace with this id");
      const directory = found.workspaceDirectory?.split("/").pop() ?? "";
      if (found.metadata?.[PREPARED_KEY] !== callerId || !directory.startsWith(WORKTREE_PREFIX)) {
        throw new Error("pick_host did not prepare that workspace for you, so it is left alone");
      }
    });
    const leftBehind = await step(clock, ledger.steps, "archive", async () => {
      signal.throwIfAborted();
      const wanted: CreatedResource = { kind: "workspace", id: workspaceId, serverId };
      const report = await archiveCreated(api, [wanted], clock);
      const [refused] = report.failed;
      if (refused) throw new Error(refused.error);
      return report.leftBehind ?? [];
    });
    return { ok: true as const, steps: ledger.steps, leftBehind };
  });
}
