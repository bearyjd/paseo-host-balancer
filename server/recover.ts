// Archiving what an earlier run of the plugin left on remote hosts. Tests: tests/recover.test.ts
//
// Archiving the wrong thing is worse than leaving something behind. Only a workspace that carries
// the record's nonce is archived, with no agent in it, archived or not, and no live terminal,
// and never by force. In every other case the record is kept and the reason logged.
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
  stillListed,
  WORKTREE_PREFIX,
} from "./place.ts";
import { canArchiveSafely } from "./project-map.ts";

/** The waits between tries of a host that is not connected. After the last, the next run tries. */
export const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 960_000];

interface RecoveryDeps {
  records: StartRecords;
  clock: Clock;
  log?: (line: string) => void;
}

async function listAgents(api: PaseoApi) {
  const agents = [];
  let cursor: string | undefined;
  do {
    const page = await api.agents.list({
      includeBackground: true,
      // Without this the daemon leaves archived agents out.
      filter: { includeArchived: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    agents.push(...page.entries.map((entry) => entry.agent));
    cursor = page.pageInfo.nextCursor ?? undefined;
  } while (cursor);
  return agents;
}

/**
 * Resolves, with what to log, when the record can be cleared. Throws the reason why it has to stay.
 */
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
    return `nothing is left of the start ${nonce} on server ${serverId}`;
  }
  const [workspace] = matches;
  if (matches.length > 1 || !workspace) throw new Error("more than one workspace carries its nonce");

  // Archiving removes the directory, ignored files too. Nothing the daemon reports shows that nobody
  // has used an agent or its workspace, also after the agent is archived, so any agent keeps it.
  const agents = await bounded(clock, listAgents(api), CLEANUP_TIMEOUT_MS, signal);
  const kept = agents.find((agent) => agent.workspaceId === workspace.id);
  if (kept) {
    throw new Error(`an agent is in it (${kept.status}), and the host cannot show that nobody has used it`);
  }
  // The daemon does not list an agent whose provider is not registered.
  if (record.agentId && !agents.some((agent) => agent.id === record.agentId)) {
    throw new Error(`the host does not list its agent ${record.agentId}, which may still be in it`);
  }

  // Archiving kills the workspace's terminals and removes the directory another one may be in.
  const scopes = [{ workspaceId: workspace.id }, { cwd: workspace.workspaceDirectory! }];
  for (const scope of scopes) {
    let live: number;
    try {
      const listed = await bounded(clock, api.terminals.list(scope), CLEANUP_TIMEOUT_MS, signal);
      live = listed.entries.length;
    } catch (error) {
      throw new Error(`its terminals could not be checked: ${describe(error)}`);
    }
    if (live > 0) throw new Error("it has a live terminal");
  }
  signal.throwIfAborted();
  const report = await archiveCreated(api, [{ kind: "workspace", id: workspace.id, serverId }], clock);
  const [refused] = report.failed;
  if (refused) throw new Error(refused.error);
  for (const { path, reason } of report.leftBehind ?? []) {
    log?.(`directory left behind by workspace ${workspace.id} on server ${serverId}: ${path} (${reason})`);
  }
  return `archived workspace ${workspace.id} on server ${serverId}, left by an unfinished start`;
}

/** Tries each record once. Returns the nonces of those whose host is not connected. Never throws. */
async function sweep(deps: RecoveryDeps, paseo: PaseoApi, records: StartRecord[], signal: AbortSignal) {
  const { clock, log } = deps;
  const keep = ({ nonce, workspaceId, serverId }: StartRecord, error: unknown) =>
    log?.(`left alone: workspace ${workspaceId} (start ${nonce}) on server ${serverId}: ${describe(error)}`);
  const unreached = new Set<string>();
  for (const serverId of new Set(records.map((record) => record.serverId))) {
    const here = records.filter((record) => record.serverId === serverId);
    let api: PaseoApi | undefined;
    // Whether a failure may be only that the host is not connected yet, so that trying again helps.
    // Nothing after the connect reaches the catch below.
    let notConnected = true;
    try {
      const { hosts } = await bounded(clock, paseo.hosts.list(), CONNECT_TIMEOUT_MS, signal);
      // Before 0.22, archiving a workspace stops the agents still running in it.
      const online = hosts.filter((host) => host.serverId === serverId && host.status === "online");
      const safe = online.some((host) => canArchiveSafely(host.version));
      notConnected = online.length === 0;
      if (!safe) throw new Error("the host is not online, or its daemon is not known to be 0.22 or later");
      signal.throwIfAborted();
      notConnected = true;
      const connecting = paseo.hosts.client(serverId);
      try {
        api = await bounded(clock, connecting, CONNECT_TIMEOUT_MS, signal);
      } catch (error) {
        void connecting.then((late) => late.dispose()).catch(() => {});
        throw error;
      }
      for (const record of here) {
        try {
          const done = await recover(deps, api, record, signal);
          // A host that could not save an archive may still report success, so it is asked again.
          if (await bounded(clock, stillListed(api, record), CLEANUP_TIMEOUT_MS, signal)) {
            throw new Error("the host still lists it");
          }
          deps.records.remove(record.nonce);
          log?.(done);
        } catch (error) {
          keep(record, error);
        }
      }
    } catch (error) {
      for (const record of here) keep(record, error);
      if (notConnected) for (const record of here) unreached.add(record.nonce);
    } finally {
      if (api) void releaseClient(api, clock, clock.now() + CLEANUP_TIMEOUT_MS);
    }
  }
  return unreached;
}

/**
 * The daemon gives a plugin no API when it starts, only with a hook, a tool call or a request
 * from the app. A tool call always follows the hook that attached the tool, so start() is called
 * from the hooks and the app's requests, and only the first call does anything.
 * It must be called before that call creates anything: the records on disk at that moment are the
 * ones left over. Each is tried when it is old enough that no start can still be making it, and
 * again after each of RETRY_DELAYS_MS while its host is not connected.
 */
export function createRecovery(deps: RecoveryDeps) {
  const stopped = new AbortController();
  let done: Promise<void> | undefined;

  async function run(paseo: PaseoApi, leftover: Set<string>) {
    const { clock } = deps;
    const retries = new Map<string, { tried: number; notBefore: number }>();
    const dueAt = ({ nonce, at }: StartRecord) =>
      Math.max(at + LONGEST_START_MS, retries.get(nonce)?.notBefore ?? 0);
    while (leftover.size > 0 && !stopped.signal.aborted) {
      // Read again: the run that made a record may have cleared it since.
      const waiting = deps.records.list().filter((record) => leftover.has(record.nonce));
      if (waiting.length === 0) return;
      const due = waiting.filter((record) => clock.now() >= dueAt(record));
      if (due.length === 0) {
        const next = Math.min(...waiting.map((record) => dueAt(record) - clock.now()));
        await clock.sleep(Math.min(next, LONGEST_START_MS), stopped.signal);
        continue;
      }
      const unreached = await sweep(deps, paseo, due, stopped.signal);
      for (const { nonce } of due) {
        const tried = retries.get(nonce)?.tried ?? 0;
        const delay = unreached.has(nonce) ? RETRY_DELAYS_MS[tried] : undefined;
        if (delay === undefined) leftover.delete(nonce);
        else retries.set(nonce, { tried: tried + 1, notBefore: clock.now() + delay });
      }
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
