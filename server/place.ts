// Creating the worktree and the agent, and cleaning up. Owned by builder "place".
// Tests: tests/place.test.ts
//
// Rules for every function here:
// - Check the signal right before each workspace, terminal and agent is created (the worktree is
//   created with its workspace). Something whose creation resolves after a cancel is archived.
// - A remote client comes from deps.paseo.hosts.client(serverId) and is disposed in finally.
//   deps.paseo itself is never disposed.
// - A create that rejects may still have created something (seen on 0.22.1, see
//   prototype/RESULTS.md). Choose workspaceId and agentId before creating (both create calls
//   accept them), so that cleanup can look for that id and archive it. Not yet verified that a
//   host honours a supplied id; the live stage has to confirm it.
// - On any failure, archive only what this call created, and report what could not be archived.
//   Never the existing checkout, never the probe workspace.
// - Failures and cancellation are returned as PlacementFailure with the per-step report, not
//   thrown.
import type {
  CleanupReport,
  CreatedResource,
  LocalPlacementInput,
  PaseoApi,
  PlaceDeps,
  PlacementResult,
  PrepareInput,
  PrepareResult,
  RemotePlacementInput,
} from "../shared/types.ts";

/**
 * The fetch (when fetchFirst), then a new worktree workspace of repo.branch made from the mapped
 * checkout, then a fixed `git rev-parse HEAD` in it through deps.remote, which must equal
 * repo.head. Never uses the existing checkout as the agent's workspace. The fetch runs through
 * deps.remote in the probe workspace (deps.probeWorkspace) with cwd set to target.path. Note that
 * the mapped checkout may have the same branch checked out, or an older local copy of it.
 * Starts no agent, so it also serves a tool that only picks a host.
 */
export async function prepareRemote(
  deps: PlaceDeps,
  input: PrepareInput,
  signal: AbortSignal,
): Promise<PrepareResult> {
  throw new Error("not implemented");
}

/** prepareRemote, then the agent in that workspace, on one client. */
export async function placeRemote(
  deps: PlaceDeps,
  input: RemotePlacementInput,
  signal: AbortSignal,
): Promise<PlacementResult> {
  throw new Error("not implemented");
}

/**
 * The agent in the caller's own workspace (or cwd when it has none). Creates no worktree, and on
 * failure never archives the caller's workspace.
 */
export async function placeLocal(
  deps: PlaceDeps,
  input: LocalPlacementInput,
  signal: AbortSignal,
): Promise<PlacementResult> {
  throw new Error("not implemented");
}

/**
 * Archives agents, then workspaces, on the host `api` talks to. Tries every one and never
 * throws. An archive result with an error, or with no archivedAt, counts as failed.
 */
export async function archiveCreated(
  api: PaseoApi,
  created: readonly CreatedResource[],
): Promise<CleanupReport> {
  throw new Error("not implemented");
}
