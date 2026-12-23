// Load probing. Owned by builder "choose". Tests: tests/load.test.ts
// prototype/server/load.ts is the working starting point; its known defects are listed in
// prototype/RESULTS.md and must not be carried over.
import type {
  Deps,
  HostLoad,
  LoadReading,
  MappedPath,
  ProbeWorkspaceProvider,
  RemoteCommandRunner,
} from "../shared/types.ts";

/** Title that marks the one reused background workspace on each remote host. */
export const PROBE_WORKSPACE_TITLE = "host-balancer probe";

/**
 * Reads the fixed load script's output, taken from /proc. Returns megabytes, not kilobytes.
 * Throws when a required value is missing or is not a number. cpuPressure is optional.
 */
export function parseLoad(lines: readonly string[]): HostLoad {
  throw new Error("not implemented");
}

/**
 * See RemoteCommandRunner. The script runs with /bin/sh -c, followed by a marker line carrying
 * its exit code; the terminal must stay alive after the marker, because a finished terminal may
 * not be capturable. Check the signal right before creating the terminal. Every await, including
 * each capture and the kill, is bounded by deadlineAt. A terminal whose creation resolves after
 * the deadline or a cancel is still killed.
 */
export const runRemoteCommand: RemoteCommandRunner = async (api, workspaceId, command, options) => {
  throw new Error("not implemented");
};

/**
 * See ProbeWorkspaceProvider. Looks for a workspace titled PROBE_WORKSPACE_TITLE, whatever its
 * directory, reading every page of the list with includeBackground set (the 0.22.1 types have it
 * both at the top level and in filter; which one a host honours is not verified, and without it
 * every call may create another workspace); otherwise creates a background "directory"
 * workspace at path (never "managed_directory"). Concurrent calls for one serverId must not
 * create two. Check the signal right before creating. This workspace is never archived by a call.
 */
export const ensureProbeWorkspace: ProbeWorkspaceProvider = async (api, serverId, path, signal) => {
  throw new Error("not implemented");
};

/**
 * Reads the daemon's own host with deps.run; needs no workspace or terminal. Resolves with
 * ok: false on failure or after deadlineMs. Rejects only when the signal is aborted.
 */
export async function readLocalLoad(
  deps: Deps,
  options: { signal: AbortSignal; deadlineMs: number },
): Promise<LoadReading> {
  throw new Error("not implemented");
}

/**
 * Reads a remote host. Opens its own client with deps.paseo.hosts.client(serverId) and disposes
 * it in finally, including a client that arrives after the deadline. One deadline of deadlineMs
 * covers connecting, the probe workspace, the terminal, each capture and the cleanup. Resolves
 * with ok: false, and a reason fit for the answer, on failure or at the deadline. Rejects only
 * when the signal is aborted, and creates nothing after that.
 */
export async function readRemoteLoad(
  deps: Deps,
  target: { serverId: string; path: MappedPath },
  options: { signal: AbortSignal; deadlineMs: number },
): Promise<LoadReading> {
  throw new Error("not implemented");
}
