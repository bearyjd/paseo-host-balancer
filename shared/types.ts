// Types shared by every module. Only types and plain data live here, so that client code can
// import this file: no node: imports and nothing from "@getpaseo/plugin/server".
import type { HostDirectory, PaseoApi } from "@getpaseo/client";
import type { AgentAddress } from "@getpaseo/protocol/addresses";

export type { AgentAddress, HostDirectory, PaseoApi };

// ---------------------------------------------------------------------------------------------
// Injected dependencies

export interface Clock {
  /** Milliseconds since the epoch. */
  now(): number;
  /** Resolves after ms. Rejects with signal.reason when the signal is or becomes aborted. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  cwd?: string;
  /** Added to the daemon's environment. */
  env?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/**
 * Runs a program on the daemon's own host, without a shell. A non-zero exit resolves. A program
 * that cannot start, a timeout, an abort or too much output rejects.
 */
export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export interface Deps {
  /** The daemon's own API. Never dispose it; dispose only clients opened with hosts.client(). */
  paseo: PaseoApi;
  clock: Clock;
  run: CommandRunner;
}

declare const mappedPath: unique symbol;

/**
 * An absolute path on a remote host that came from the project map. Only server/project-map.ts
 * makes one. A path from a tool caller is never turned into one.
 */
export type MappedPath = string & { readonly [mappedPath]: true };

/** A fixed shell script for a remote terminal. Nothing from a caller is ever interpolated. */
export interface RemoteCommand {
  /** Terminal name. */
  name: string;
  script: string;
  /** Working directory. Defaults to the workspace directory. */
  cwd?: MappedPath;
}

export interface RemoteCommandResult {
  exitCode: number;
  /** Output lines, without the end marker the runner adds. */
  lines: string[];
}

/**
 * Runs one fixed command in a terminal of a workspace on the host `api` talks to. Resolves on a
 * non-zero exit. Rejects at the deadline or on cancel. The terminal is killed before it settles,
 * inside the same deadline. Implemented by server/load.ts.
 */
export type RemoteCommandRunner = (
  api: PaseoApi,
  workspaceId: string,
  command: RemoteCommand,
  options: { clock: Clock; signal: AbortSignal; deadlineAt: number },
) => Promise<RemoteCommandResult>;

/**
 * Returns the id of the one reused probe workspace on a host, creating it at `path` only when the
 * host has none. Implemented by server/load.ts.
 */
export type ProbeWorkspaceProvider = (
  api: PaseoApi,
  serverId: string,
  path: MappedPath,
  signal: AbortSignal,
) => Promise<string>;

/** What one start is creating on a remote host. IDs and a time only. */
export interface StartRecord {
  /** The worktree's slug, also put in the workspace's metadata. */
  nonce: string;
  serverId: string;
  /** The id chosen for the workspace before the create request. */
  workspaceId: string;
  /** The id chosen for the agent, once its create request is made. */
  agentId?: string | undefined;
  /** When the workspace's create request was made. */
  at: number;
}

/** Kept on disk. Implemented by server/records.ts. */
export interface StartRecords {
  save(record: StartRecord): void;
  remove(nonce: string): void;
  list(): StartRecord[];
}

export interface PlaceDeps extends Deps {
  records: StartRecords;
  remote: RemoteCommandRunner;
  probeWorkspace: ProbeWorkspaceProvider;
  /** The plugin log, the only record that survives a cancelled call or a stopping plugin. */
  log?: (line: string) => void;
}

// ---------------------------------------------------------------------------------------------
// Settings

/** Every number from the placement rules. */
export interface Tuning {
  /** Cost added per unit of used memory share (0 to 1). */
  memoryWeight: number;
  /** Cost added per unit of used swap share (0 to 1). */
  swapWeight: number;
  /** Load added to a host for each recent placement, before dividing by its CPUs. */
  recentPlacementLoad: number;
  /** How long a placement counts as recent. */
  recentWindowMs: number;
  /** The local host wins unless a remote host is cheaper by more than this. */
  localPreference: number;
  /** A host with less available memory than this is skipped. */
  minAvailableMb: number;
  /** One deadline for a whole load probe of one host. */
  probeDeadlineMs: number;
  /** A host is full with one running agent for each of this many CPUs. 0 means no limit. */
  cpusPerAgent: number;
}

/** How much work a task is expected to be, as a multiple of recentPlacementLoad. */
export const TASK_WEIGHT = Object.freeze({ small: 0.5, normal: 1, large: 3 });
export type TaskSize = keyof typeof TASK_WEIGHT;

export const DEFAULT_TUNING: Readonly<Tuning> = Object.freeze({
  memoryWeight: 0.5,
  swapWeight: 0.25,
  recentPlacementLoad: 2,
  recentWindowMs: 120_000,
  localPreference: 0.25,
  minAvailableMb: 2048,
  probeDeadlineMs: 5000,
  cpusPerAgent: 4,
});

export interface ProjectHost {
  /** Absolute path of the existing checkout on that host. */
  path: string;
  /** Build tools present there, as free-form names matched exactly against a request's needs. */
  tools: string[];
  /** Let paseo.json commands run on this host. Absent means no. */
  allowScripts?: boolean | undefined;
}

/** Repo remote URL, then host label. */
export type ProjectMap = Record<string, Record<string, ProjectHost>>;

export interface BalancerSettings {
  /** Tell every agent in a mapped repository to use pick_host by itself. */
  automatic: boolean;
  projects: ProjectMap;
  tuning: Tuning;
}

// ---------------------------------------------------------------------------------------------
// Hosts, load and choice

export interface HostRef {
  serverId: string;
  /** Empty when the host has no label. */
  label: string;
  isLocal: boolean;
}

export interface RemoteTarget {
  host: HostRef;
  path: MappedPath;
  allowScripts?: boolean | undefined;
}

export interface HostLoad {
  cpus: number;
  load1: number;
  memTotalMb: number;
  memAvailableMb: number;
  swapTotalMb: number;
  swapFreeMb: number;
  /** "some avg10" from /proc/pressure/{cpu,memory,io}, when the host has it. Not scored yet. */
  cpuPressure?: number;
  memPressure?: number;
  ioPressure?: number;
}

export type LoadReading =
  | { ok: true; load: HostLoad; ms: number }
  | { ok: false; reason: string; ms: number };

export interface HostReading {
  host: HostRef;
  reading: LoadReading;
  /** Agents running or starting there. Null or absent when not known. */
  running?: number | null;
  /** Why the wanted provider cannot be used there. Null or absent when it can, or is not known. */
  noProvider?: string | null;
}

export type ExclusionCode =
  | "offline"
  | "ambiguous-label"
  | "old-daemon"
  | "git-unsafe"
  | "not-mapped"
  | "missing-tools"
  | "scripts-not-allowed"
  | "no-reading"
  | "low-memory"
  | "no-provider"
  | "agent-limit"
  /** Another host was asked for by name. */
  | "not-pinned";

/** Why a host was not considered. Every excluded host is named in the answer. */
export interface Exclusion {
  /** The label, or the serverId when there is no label. */
  host: string;
  serverId: string | null;
  code: ExclusionCode;
  message: string;
}

export interface ScoredHost {
  host: HostRef;
  load: HostLoad;
  /** Recent placements counted into the cost. */
  recent: number;
  cost: number;
}

/** When chosen is null nothing may be started: there is no silent fallback to the local host. */
export interface Choice {
  chosen: ScoredHost | null;
  /** One or two sentences for the person or agent who asked. */
  reason: string;
  /** Qualifying hosts, cheapest first. */
  ranked: ScoredHost[];
  excluded: Exclusion[];
}

export interface RecentPlacements {
  /** Placements on this host younger than windowMs. */
  count(serverId: string, windowMs: number): number;
  /** The same placements, each counted by its task's weight. */
  weight(serverId: string, windowMs: number): number;
  /** How long ago each placement kept for this host was made, newest first. At most an hour. */
  ages(serverId: string): number[];
  /** Records one placement now. The returned function takes it back, once, if nothing started. */
  record(serverId: string, weight?: number): () => void;
  /** Marks a start on this host as under way. The returned function says that it ended. */
  begin(serverId: string): () => void;
  /**
   * Starts under way there, and those that ended at `since` or later: a list of agents asked for at
   * `since` may lack their agents.
   */
  starting(serverId: string, since: number): number;
}

// ---------------------------------------------------------------------------------------------
// Git safety

export type GitProblemCode =
  | "not-a-repository"
  | "detached-head"
  | "dirty"
  | "untracked"
  | "no-upstream"
  | "not-pushed"
  | "remote-unreachable"
  /** The upstream remote URL has no repo key, such as a local path. */
  | "unsupported-remote";

export interface GitProblem {
  code: GitProblemCode;
  message: string;
}

export interface PushedRepo {
  /** normalizeRemoteUrl() of the upstream remote: no scheme and no credentials. */
  repoKey: string;
  /** Branch name on the remote, without refs/heads/. */
  branch: string;
  /**
   * Full commit id of the local HEAD. It need not be the tip of that branch, and after a force push
   * that was not fetched here it can be on another branch of the remote only.
   */
  head: string;
  /**
   * paseo.json at the root of head. `runs` says why it would run something, else it is null.
   * `remedy` replaces the advice to allow scripts, where that is not the fix.
   */
  paseoJson: { present: boolean; runs: string | null; remedy?: string };
}

/** A failure here excludes remote hosts only; the local host stays eligible. */
export type GitSafety =
  | { ok: true; repo: PushedRepo }
  | { ok: false; repoKey: string | null; problems: GitProblem[] };

// ---------------------------------------------------------------------------------------------
// Placement

export interface SpawnRequest {
  prompt: string;
  /** provider/model */
  provider: string;
  modeId?: string;
  title?: string;
  /** Tools the host must have. */
  needs: string[];
  /** Do everything except create a worktree or an agent. */
  dryRun: boolean;
}

export type AgentSpec = Pick<SpawnRequest, "prompt" | "provider" | "modeId" | "title">;

export interface StepReport {
  step: string;
  ok: boolean;
  ms: number;
  detail?: string;
  error?: string;
}

/** Something a call created and may have to archive. The reused probe workspace is not one. */
export interface CreatedResource {
  kind: "workspace" | "agent";
  id: string;
  serverId: string;
}

/** A directory the host could not remove while archiving its workspace. */
export interface LeftBehind {
  id: string;
  serverId: string;
  path: string;
  reason: string;
}

export interface CleanupReport {
  archived: CreatedResource[];
  failed: (CreatedResource & { error: string })[];
  leftBehind?: LeftBehind[];
}

export interface PlacementFailure {
  ok: false;
  error: string;
  cancelled: boolean;
  steps: StepReport[];
  cleanup: CleanupReport;
}

export interface PrepareInput {
  target: RemoteTarget;
  repo: PushedRepo;
  title?: string;
  /** Run the fixed `git fetch origin` in the mapped checkout before creating the worktree. */
  fetchFirst: boolean;
  /** The calling agent. Recorded on the workspace, so that only this agent may release it. */
  preparedFor?: string;
}

export interface RemotePlacementInput extends PrepareInput {
  agent: AgentSpec;
  /** The calling agent, when the new agent should belong to it. */
  parent?: AgentAddress;
}

/** A start on this host in a worktree of its own, for a task that no workspace asked for. */
export interface LocalWorktreeInput {
  serverId: string;
  /** The project's checkout, from the daemon. */
  cwd: string;
  /** Full ref of the branch to start from. */
  baseRef: string;
  title: string;
  agent: AgentSpec;
}

export interface LocalPlacementInput {
  serverId: string;
  /** The caller's own workspace, from the daemon's agent context. Never from tool input. */
  workspaceId: string | null;
  /** The caller's own directory, used only when it has no workspace. */
  cwd: string;
  agent: AgentSpec;
  parent?: AgentAddress;
}

export type PrepareResult =
  | { ok: true; serverId: string; workspaceId: string; head: string; steps: StepReport[] }
  | PlacementFailure;

export type PlacementResult =
  | { ok: true; serverId: string; workspaceId: string; agentId: string; steps: StepReport[] }
  | PlacementFailure;

/** What the tool and the app button report. When ok is false the tool returns isError: true. */
export interface SpawnResult {
  ok: boolean;
  dryRun: boolean;
  message: string;
  choice: Choice | null;
  /** Null for a dry run and when nothing was chosen. */
  placement: PlacementResult | PrepareResult | null;
}
