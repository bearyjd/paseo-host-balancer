// Archiving what an earlier run of the plugin left on remote hosts. Tests: tests/recover.test.ts
//
// Archiving the wrong thing is worse than leaving something behind. Only a workspace that carries
// the record's nonce is archived, with no agent in it that the record does not name or that is not
// finished, and never by force. In every other case the record is kept and the reason logged.
import type { Clock, PaseoApi, StartRecord, StartRecords } from "../shared/types.ts";
import { releaseClient } from "./load.ts";
import {
  archiveCreated,
  bounded,
  CLEANUP_TIMEOUT_MS,
  CONNECT_TIMEOUT_MS,
  describe,
  listWorkspaces,
  LONGEST_START_MS,
  NONCE_KEY,
  WORKTREE_PREFIX,
} from "./place.ts";
import { canArchiveSafely } from "./project-map.ts";

interface RecoveryDeps {
  records: StartRecords;
  clock: Clock;
  log?: (line: string) => void;
}

/** The statuses in which an agent is doing nothing. "initializing" and "running" are not. */
const FINISHED = ["idle", "error", "closed"];

async function listAgents(api: PaseoApi) {
  const agents = [];
  let cursor: string | undefined;
  do {
    const page = await api.agents.list({
      includeBackground: true,
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    agents.push(...page.entries.map((entry) => entry.agent));
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return agents;
}

/** Resolves when the record can be cleared. Throws the reason why it has to stay. */
async function recover(deps: RecoveryDeps, api: PaseoApi, record: StartRecord, signal: AbortSignal) {
  const { clock, log } = deps;
  const { nonce, serverId } = record;
  const entries = await bounded(clock, listWorkspaces(api), CLEANUP_TIMEOUT_MS, signal);
  const directory = (entry: (typeof entries)[number]) => entry.workspaceDirectory?.split("/").pop() ?? "";
  const matches = entries.filter(
    (entry) => entry.metadata?.[NONCE_KEY] === nonce && directory(entry).startsWith(WORKTREE_PREFIX),
  );
  if (matches.length === 0) {
    const resembles = entries.some(
      (entry) =>
        entry.id === record.workspaceId || directory(entry) === nonce || entry.metadata?.[NONCE_KEY] === nonce,
    );
    if (resembles) throw new Error("the host does not confirm that it is the workspace recorded");
    log?.(`nothing is left of the start ${nonce} on server ${serverId}`);
    return;
  }
  const [workspace] = matches;
  if (matches.length > 1 || !workspace) throw new Error("more than one workspace carries its nonce");

  // Archiving a workspace archives the agents in it, so each must be ours and finished.
  const agents = await bounded(clock, listAgents(api), CLEANUP_TIMEOUT_MS, signal);
  for (const agent of agents) {
    if (agent.workspaceId !== workspace.id || agent.archivedAt) continue;
    if (agent.id !== record.agentId) throw new Error("an agent that the record does not name is in it");
    // An idle agent may still wait on a background shell or on an agent it started. The daemon's
    // archive check does not look at this. A daemon that sends no waitingOn sends only the work.
    const work = agent.backgroundWork;
    const waitingOn = agent.waitingOn ?? work?.runningCount ?? work?.count ?? 0;
    if (!FINISHED.includes(agent.status) || agent.activeTurn || agent.pendingPermissions.length > 0 || waitingOn > 0) {
      throw new Error(`its agent is still at work (${agent.status})`);
    }
  }
  signal.throwIfAborted();
  const report = await archiveCreated(api, [{ kind: "workspace", id: workspace.id, serverId }], clock);
  const [refused] = report.failed;
  if (refused) throw new Error(refused.error);
  log?.(`archived workspace ${workspace.id} on server ${serverId}, left by an unfinished start`);
  for (const { path, reason } of report.leftBehind ?? []) {
    log?.(`directory left behind by workspace ${workspace.id} on server ${serverId}: ${path} (${reason})`);
  }
}

/** Tries each record once. Never throws. */
async function sweep(deps: RecoveryDeps, paseo: PaseoApi, records: StartRecord[], signal: AbortSignal) {
  const { clock, log } = deps;
  const keep = ({ nonce, workspaceId, serverId }: StartRecord, error: unknown) =>
    log?.(`left alone: workspace ${workspaceId} (start ${nonce}) on server ${serverId}: ${describe(error)}`);
  for (const serverId of new Set(records.map((record) => record.serverId))) {
    const here = records.filter((record) => record.serverId === serverId);
    let api: PaseoApi | undefined;
    try {
      const { hosts } = await bounded(clock, paseo.hosts.list(), CONNECT_TIMEOUT_MS, signal);
      // Before 0.22, archiving a workspace stops the agents still running in it.
      const safe = hosts.some(
        (host) => host.serverId === serverId && host.status === "online" && canArchiveSafely(host.version),
      );
      if (!safe) throw new Error("the host is not online, or its daemon is not known to be 0.22 or later");
      signal.throwIfAborted();
      const connecting = paseo.hosts.client(serverId);
      try {
        api = await bounded(clock, connecting, CONNECT_TIMEOUT_MS, signal);
      } catch (error) {
        void connecting.then((late) => late.dispose()).catch(() => {});
        throw error;
      }
      for (const record of here) {
        try {
          await recover(deps, api, record, signal);
          deps.records.remove(record.nonce);
        } catch (error) {
          keep(record, error);
        }
      }
    } catch (error) {
      for (const record of here) keep(record, error);
    } finally {
      if (api) void releaseClient(api, clock, clock.now() + CLEANUP_TIMEOUT_MS);
    }
  }
}

/**
 * The daemon gives a plugin no API when it starts, only with a hook, a tool call or a request
 * from the app. A tool call always follows the hook that attached the tool, so start() is called
 * from the hooks and the app's requests, and only the first call does anything.
 * It must be called before that call creates anything: the records on disk at that moment are the
 * ones left over. Each is tried once, when it is old enough that no start can still be making it.
 */
export function createRecovery(deps: RecoveryDeps) {
  const stopped = new AbortController();
  let done: Promise<void> | undefined;

  async function run(paseo: PaseoApi, leftover: Set<string>) {
    const { clock } = deps;
    while (leftover.size > 0 && !stopped.signal.aborted) {
      // Read again: the run that made a record may have cleared it since.
      const waiting = deps.records.list().filter((record) => leftover.has(record.nonce));
      if (waiting.length === 0) return;
      const due = waiting.filter((record) => clock.now() - record.at >= LONGEST_START_MS);
      if (due.length === 0) {
        const next = Math.min(...waiting.map((record) => record.at + LONGEST_START_MS - clock.now()));
        await clock.sleep(Math.min(next, LONGEST_START_MS), stopped.signal);
        continue;
      }
      await sweep(deps, paseo, due, stopped.signal);
      for (const record of due) leftover.delete(record.nonce);
    }
  }

  return {
    /** Returns at once and never throws. The promise is for tests. */
    start(paseo: PaseoApi): Promise<void> {
      if (done) return done;
      const leftover = new Set(deps.records.list().map((record) => record.nonce));
      // Deferred, so that nothing of this runs inside the caller's hook or request.
      done = Promise.resolve()
        .then(() => run(paseo, leftover))
        .catch((error) => {
          if (!stopped.signal.aborted) deps.log?.(`cleaning up leftovers failed: ${describe(error)}`);
        });
      return done;
    },
    stop() {
      stopped.abort(new Error("the plugin is stopping"));
    },
  };
}
