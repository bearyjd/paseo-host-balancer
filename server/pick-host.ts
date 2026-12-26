// The pick_host tool: chooses the host for a new agent and prepares its workspace there. It starts
// no agent, because an agent the plugin creates on another host does not report back to its
// caller. The caller starts it with Paseo's own create_agent. Tests: tests/pick-host.test.ts
import { defineAgentTool, type PluginSettings } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  TASK_WEIGHT,
  type BalancerSettings,
  type Choice,
  type Deps,
  type Exclusion,
  type GitSafety,
  type HostReading,
  type HostRef,
  type LeftBehind,
  type MappedPath,
  type PaseoApi,
  type PlaceDeps,
  type PrepareResult,
  type PushedRepo,
  type RecentPlacements,
  type RemoteTarget,
  type SpawnResult,
  type StepReport,
  type TaskSize,
} from "../shared/types.ts";
import type { createSettingsSchema } from "../shared/settings.ts";
import { errorText } from "../shared/redact.ts";
import { checkGitSafety, projectProblems } from "./git-safety.ts";
import { countRunning, providerProblem, readLocalLoad, readRemoteLoad } from "./load.ts";
import { bounded, prepareRemote, releaseRemote } from "./place.ts";
import { canArchiveSafely, localExclusion, probeTargets, selectRemoteTargets } from "./project-map.ts";
import { chooseHost } from "./score.ts";

export const TOOL_NAME = "pick_host";
export const RELEASE_TOOL_NAME = "release_host";
/** Listing hosts asks the daemon only, so it has a short limit of its own. */
export const LIST_HOSTS_TIMEOUT_MS = 10_000;
/** For what a host is asked besides its load. */
const ASK_LIMIT_MS = 2000;

export async function listHosts(clock: Deps["clock"], paseo: Deps["paseo"], signal: AbortSignal) {
  try {
    return await bounded(clock, paseo.hosts.list(), LIST_HOSTS_TIMEOUT_MS, signal);
  } catch (error) {
    throw new Error(`listing the hosts failed: ${errorText(error)}`);
  }
}

const DESCRIPTION = [
  "Choose which host (computer) a new agent should run on, by current load, and prepare a workspace there.",
  "Use this FIRST whenever you are about to start, spawn, delegate to or hand off to another agent for work",
  "in this git repository, and when asked to balance load or to run something on another or less busy machine.",
  "It compares CPU load, memory and swap on this host and on the connected hosts that have this repository,",
  "and on a remote host makes a fresh git worktree at your current commit.",
  "It does not start the agent: it returns serverId and workspaceId to pass to Paseo's create_agent.",
  "A remote host can be picked only when your working tree is clean and HEAD is pushed.",
  "A repository whose paseo.json runs commands for a worktree is refused for a host unless the user",
  "allowed it there with allowScripts in the project map. Do not change that setting yourself.",
  "Host balancing instructions you were given may list exceptions; those come first.",
  "Set dryRun to see which host would be picked without preparing anything.",
  "When the agent you started on a remote host is done, call release_host.",
].join(" ");

const RELEASE_DESCRIPTION = [
  "Clean up after pick_host: archive the workspace it prepared for you on a remote host, with the finished agent in it.",
  "Call this once you have the result of the agent you started there.",
  "Paseo's archive_workspace works only on this host, so use this for a workspace on another one.",
  "Archiving runs the worktree.teardown commands of the paseo.json in that worktree on that host.",
  "It refuses any workspace pick_host did not prepare for you. It never forces: if an agent is still running",
  "there or a file is not committed, nothing is changed and it says why.",
  "Commits that were not pushed stay only on that host, so have the agent push what you need first.",
].join(" ");

const releaseSchema = z.strictObject({
  serverId: z.string().min(1).max(200).describe("serverId that pick_host returned."),
  workspaceId: z.string().min(1).max(200).describe("workspaceId that pick_host returned."),
});

const inputSchema = z.strictObject({
  needs: z
    .array(z.string().trim().min(1).max(40))
    .max(20)
    .default(() => [])
    .describe("Build tools the host must have, as named in the project map, for example node or docker."),
  size: z
    .enum(["small", "normal", "large"])
    .default("normal")
    .describe("How much CPU work the task is: small only reads or answers, large runs long builds or test suites."),
  dryRun: z.boolean().default(false).describe("Only say which host would be picked."),
  title: z.string().trim().min(1).max(60).optional().describe("Title for a workspace made on a remote host."),
});

export type PickInput = z.output<typeof inputSchema>;

export type SettingsReader = Pick<PluginSettings<ReturnType<typeof createSettingsSchema>>, "read">;

/** What one plugin instance keeps. The daemon API comes with each call. */
export interface PickDeps extends Omit<PlaceDeps, "paseo"> {
  settings: SettingsReader;
  recent: RecentPlacements;
}

/** The calling agent, as the daemon describes it. Nothing here is tool input. */
export interface Caller {
  id: string;
  cwd: string;
  workspaceId: string | null;
}

export interface PickResult extends SpawnResult {
  /** Where to start the agent. Null for a dry run, a failure and when nothing was chosen. */
  target: { serverId: string; workspaceId: string | null } | null;
  /** Steps before preparation. Preparation reports its own in `placement`. */
  steps: StepReport[];
  /** Wall time of the whole call, and of choosing alone. */
  ms: { choice: number; total: number };
}

export interface Decision {
  choice: Choice;
  safety: GitSafety;
  /** The chosen remote host and its mapped path. Null for the local host. */
  target: RemoteTarget | null;
  /** Takes the recorded placement back, when nothing was started. */
  release: () => void;
  /** Says that the recorded start ended, well or not. */
  ended: () => void;
  /** Every host that was read, including the ones `readAll` added. */
  readings: HostReading[];
}

async function timed<T>(deps: Pick<Deps, "clock">, steps: StepReport[], step: string, work: () => Promise<T>) {
  const started = deps.clock.now();
  try {
    const value = await work();
    steps.push({ step, ok: true, ms: deps.clock.now() - started });
    return value;
  } catch (error) {
    steps.push({ step, ok: false, ms: deps.clock.now() - started, error: errorText(error) });
    throw error;
  }
}

const hostName = (host: HostRef) => (host.isLocal ? "the local host" : `"${host.label || host.serverId}"`);

/**
 * Reads the load of every eligible host and chooses one. With `record`, the choice is counted as a
 * recent placement in the same synchronous step, so calls made at once do not all pick one host.
 */
export async function decideHost(
  deps: PickDeps & Pick<Deps, "paseo">,
  // readAll also reads mapped hosts that may not take this repo now, to show their load. Their
  // readings never reach the choice.
  query: {
    cwd: string;
    needs: readonly string[];
    record: boolean;
    readAll?: boolean;
    size?: TaskSize | undefined;
    /** Only a host where this provider can be used. */
    provider?: string | undefined;
    /** serverId of the one host to use. */
    pin?: string | undefined;
    limit: "firm" | "soft";
    /** cwd is a project, whose work gets a new worktree also on this host. */
    project?: boolean;
    /** The call comes from an agent on this host, which does not count towards its limit. */
    fromAgent?: boolean;
  },
  settings: BalancerSettings,
  signal: AbortSignal,
  steps: StepReport[] = [],
): Promise<Decision> {
  const { projects, tuning } = settings;
  const deadlineMs = tuning.probeDeadlineMs;
  signal.throwIfAborted();
  const [directory, safety, problems] = await Promise.all([
    timed(deps, steps, "hosts", () => listHosts(deps.clock, deps.paseo, signal)),
    timed(deps, steps, "git", () => checkGitSafety(deps, query.cwd, signal)),
    query.project ? projectProblems(deps, query.cwd, signal) : { local: null, remote: null },
  ]);
  signal.throwIfAborted();

  const needs = query.needs;
  const { targets: allowed, excluded: refused } = selectRemoteTargets({ projects, directory, needs, safety });
  const unfit = problems.remote === null ? [] : allowed;
  const targets = problems.remote === null ? allowed : [];
  const excluded: Exclusion[] = [
    ...refused,
    ...unfit.map(({ host }) => {
      const { serverId } = host;
      return { host: host.label || serverId, serverId, code: "git-unsafe" as const, message: problems.remote! };
    }),
  ];
  const repoKey = safety.ok ? safety.repo.repoKey : safety.repoKey;
  const { self } = directory;
  const barred: Exclusion | null =
    problems.local === null
      ? localExclusion({ projects, directory, needs, repoKey })
      : { host: self.label || self.serverId, serverId: self.serverId, code: "git-unsafe", message: problems.local };
  const local: HostRef = {
    serverId: directory.self.serverId,
    label: directory.self.label,
    isLocal: true,
  };

  const probe = async (host: HostRef, path: MappedPath | null): Promise<HostReading> => {
    const options = { signal, deadlineMs };
    let running: number | null = null;
    let noProvider: string | null = null;
    // Neither is needed to choose, so a host that does not answer them in time is judged without.
    const ask = async (api: PaseoApi) => {
      const limitMs = Math.min(deadlineMs, ASK_LIMIT_MS);
      const soon = <T>(work: () => Promise<T>) =>
        bounded(deps.clock, Promise.resolve().then(work), limitMs, signal).catch(() => null);
      // Each is kept as it arrives: the probe's deadline may cut off the other.
      await Promise.all([
        soon(() => countRunning(api)).then((count) => void (running = count?.running ?? null)),
        query.provider === undefined ? null : soon(() => providerProblem(api, query.provider!)).then((why) => void (noProvider = why)),
      ]);
    };
    const [reading] =
      path === null
        ? await Promise.all([readLocalLoad(deps, options), ask(deps.paseo)])
        : [await readRemoteLoad(deps, { serverId: host.serverId, path }, { ...options, also: ask })];
    const step = `load ${host.isLocal ? "local" : host.label}`;
    steps.push({ step, ok: reading.ok, ms: reading.ms, ...(reading.ok ? {} : { error: reading.reason }) });
    return { host, reading, running, noProvider };
  };
  /** A start only needs the host it was told to use. */
  const wanted = (serverId: string) => query.readAll || query.pin === undefined || serverId === query.pin;
  const askedAt = deps.clock.now();
  const others = query.readAll
    ? probeTargets({ projects, directory }).filter(
        (other) => !targets.some((target) => target.host.serverId === other.host.serverId),
      )
    : [];
  const [read, unranked] = await Promise.all([
    Promise.all([
      ...(barred || !wanted(local.serverId) ? [] : [probe(local, null)]),
      ...targets.filter((target) => wanted(target.host.serverId)).map((target) => probe(target.host, target.path)),
    ]),
    Promise.all([
      ...(barred && query.readAll ? [probe(local, null)] : []),
      ...others.map((other) => probe(other.host, other.path)),
    ]),
  ]);
  signal.throwIfAborted();

  const skipped: Exclusion[] = barred ? [barred, ...excluded] : excluded;
  // No await from here to record() and begin().
  const counted = (one: HostReading): HostReading => {
    const starting = deps.recent.starting(one.host.serverId, askedAt);
    const listed = one.running == null ? null : Math.max(0, one.running - (query.fromAgent && one.host.isLocal ? 1 : 0));
    return { ...one, running: listed === null && starting === 0 ? null : (listed ?? 0) + starting };
  };
  const readings = read.map(counted);
  const weight = TASK_WEIGHT[query.size ?? "normal"];
  const window = tuning.recentWindowMs;
  const choice = chooseHost(
    readings,
    (serverId) => deps.recent.count(serverId, window),
    tuning,
    skipped,
    {
      // Earlier placements count by their own size. A task larger than normal also counts itself, so
      // that it leans towards the host with more CPUs.
      extra: (id) => deps.recent.weight(id, window) - deps.recent.count(id, window) + Math.max(0, weight - 1),
      limit: query.limit,
      pin: query.pin,
    },
  );
  const chosen = choice.chosen?.host;
  const release = chosen && query.record ? deps.recent.record(chosen.serverId, weight) : () => {};
  const ended = chosen && query.record && query.limit === "firm" ? deps.recent.begin(chosen.serverId) : () => {};
  const target =
    chosen && !chosen.isLocal ? (targets.find((t) => t.host.serverId === chosen.serverId) ?? null) : null;
  return { choice, safety, target, release, ended, readings: [...readings, ...unranked.map(counted)] };
}

/**
 * Reading the hosts takes seconds, in which the user or another agent may save a file or commit.
 * Run right before a remote start: throws unless the work is still what the choice was made for.
 */
export async function recheckSafety(
  deps: Pick<Deps, "run">,
  cwd: string,
  repo: PushedRepo,
  signal: AbortSignal,
): Promise<void> {
  const now = await checkGitSafety(deps, cwd, signal);
  if (!now.ok) {
    const problems = now.problems.map((problem) => problem.message).join("; ");
    throw new Error(`the work changed while the hosts were read: ${problems}`);
  }
  const { repoKey, branch, head } = now.repo;
  if (repoKey !== repo.repoKey || branch !== repo.branch || head !== repo.head) {
    throw new Error("the checked-out commit or branch changed while the hosts were read");
  }
}

function describeRanked(choice: Choice): string {
  return choice.ranked
    .map(({ host, load, recent, cost }) => {
      const used = `${load.load1} load on ${load.cpus} CPUs, ${Math.round(load.memAvailableMb / 1024)} GB free`;
      const extra = recent > 0 ? `, ${recent} recent placement(s)` : "";
      return `${hostName(host)}: cost ${cost.toFixed(2)} (${used}${extra})`;
    })
    .join("; ");
}

const MODE_NOTE =
  "Unattended work may stop at an approval that nobody sees. The mode is the user's choice: " +
  "set settings.modeId to the mode the user chose, or leave settings out if they chose none.";

function createAgentStep(serverId: string | null, workspaceId: string | null): string {
  const call = {
    ...(serverId === null ? {} : { serverId }),
    ...(workspaceId === null ? {} : { workspaceId }),
    provider: "<provider/model>",
    title: "<short title>",
    initialPrompt: "<the whole task; the agent does not see this conversation>",
    settings: { modeId: "<mode the user chose>" },
  };
  return `Next step: call Paseo's create_agent with ${JSON.stringify(call)}. ${MODE_NOTE}`;
}

const leftBehindText = ({ path, reason }: LeftBehind) =>
  `The host archived the workspace but left its directory ${path} on disk, tell the user: ${reason}.`;

export function failureText(placement: Extract<PrepareResult, { ok: false }>): string {
  const steps = placement.steps
    .map((s) => `${s.step} ${s.ok ? "ok" : `failed (${s.error})`} in ${s.ms} ms`)
    .join("; ");
  const { archived, failed } = placement.cleanup;
  const removed = archived.map((r) => `${r.kind} ${r.id}`).join(", ");
  const left = failed.map((r) => `${r.kind} ${r.id} on server ${r.serverId}: ${r.error}`).join("; ");
  return [
    `Preparing the workspace failed: ${placement.error}.`,
    `Steps: ${steps}.`,
    removed ? `Archived: ${removed}.` : "",
    ...(placement.cleanup.leftBehind ?? []).map(leftBehindText),
    left ? `COULD NOT ARCHIVE, tell the user: ${left}.` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** What holds for the other hosts when the picked remote one fell through. INSTRUCTIONS in automatic.ts names NOT_HERE. */
const NOT_HERE = "do not start the agent on this host";
function othersText({ chosen, ranked }: Choice): string {
  if (ranked.some(({ host }) => host.isLocal)) return "This host qualifies as well.";
  const others = ranked.filter((scored) => scored !== chosen).map(({ host }) => hostName(host));
  const also = others.length > 0 ? ` ${others.join(", ")} qualified as well.` : "";
  return `This host does not qualify, so ${NOT_HERE}: tell the user why, and ask.${also}`;
}

/** Never throws: every failure is a result with ok false, and nothing falls back to the local host. */
export async function pickHost(
  deps: PickDeps & Pick<Deps, "paseo">,
  input: PickInput,
  caller: Caller,
  signal: AbortSignal,
): Promise<PickResult> {
  const { clock } = deps;
  const started = clock.now();
  const steps: StepReport[] = [];
  const { dryRun } = input;
  let chosenAt: number | null = null;
  let release = () => {};
  let made: Choice | null = null;

  const finish = (
    ok: boolean,
    message: string,
    choice: Choice | null = null,
    placement: PrepareResult | null = null,
    target: PickResult["target"] = null,
  ): PickResult => {
    const now = clock.now();
    const ms = { choice: (chosenAt ?? now) - started, total: now - started };
    const chosen = choice?.chosen?.host;
    deps.log?.(
      `pick_host ok=${ok} dryRun=${dryRun} chosen=${chosen ? (chosen.isLocal ? "local" : chosen.label) : "none"} ` +
        `choiceMs=${ms.choice} totalMs=${ms.total} ` +
        [...steps, ...(placement?.steps ?? [])].map((s) => `[${s.step} ${s.ok ? "ok" : "failed"} ${s.ms}ms]`).join(""),
    );
    return { ok, dryRun, message, choice, placement, target, steps, ms };
  };

  try {
    signal.throwIfAborted();
    const settings = await timed(deps, steps, "settings", () => deps.settings.read());
    if (settings.status !== "ready") {
      return finish(false, `Nothing was started: the host balancer settings are invalid: ${settings.error}`);
    }

    const query = { cwd: caller.cwd, needs: input.needs, record: !dryRun, size: input.size, limit: "soft" as const, fromAgent: true };
    const decision = await decideHost(deps, query, settings.values, signal, steps);
    release = decision.release;
    chosenAt = clock.now();
    const { choice, safety, target } = decision;
    if (!choice.chosen) return finish(false, choice.reason, choice);
    made = choice;

    const { host } = choice.chosen;
    const costs = `Costs, lowest wins: ${describeRanked(choice)}.`;
    if (dryRun) {
      const message = [`Dry run: would pick ${hostName(host)}. Nothing was prepared.`, choice.reason, costs];
      return finish(true, message.join("\n"), choice);
    }

    if (host.isLocal) {
      const message = [
        `Picked the local host.`,
        choice.reason,
        costs,
        `serverId: ${host.serverId}`,
        `workspaceId: ${caller.workspaceId ?? "(none)"}`,
        createAgentStep(null, caller.workspaceId),
        "The agent will work in your own checkout: give it files or a task that will not collide with yours.",
      ];
      const picked = { serverId: host.serverId, workspaceId: caller.workspaceId };
      return finish(true, message.join("\n"), choice, null, picked);
    }

    // A remote host is only ever a target when the safety check passed.
    if (!target || !safety.ok) throw new Error("the chosen host has no mapped path or pushed commit");
    await timed(deps, steps, "git again", () => recheckSafety(deps, caller.cwd, safety.repo, signal));
    signal.throwIfAborted();
    const placement = await prepareRemote(
      { ...deps, paseo: deps.paseo },
      {
        target,
        repo: safety.repo,
        fetchFirst: true,
        preparedFor: caller.id,
        ...(input.title === undefined ? {} : { title: input.title }),
      },
      signal,
    );
    if (!placement.ok) {
      release();
      const message = [
        `Nothing was started. ${hostName(host)} was picked, and pick_host does not try another host by itself.`,
        choice.reason,
        failureText(placement),
        othersText(choice),
      ];
      return finish(false, message.join("\n"), choice, placement);
    }

    const message = [
      `Picked ${hostName(host)} and prepared a workspace on it.`,
      choice.reason,
      costs,
      `serverId: ${placement.serverId}`,
      `workspaceId: ${placement.workspaceId}`,
      createAgentStep(placement.serverId, placement.workspaceId),
      `The workspace is a new git worktree at commit ${placement.head}, on a new branch with no upstream: ` +
        "tell the agent to push its work to a branch if you need it back.",
      "The workspace stays until it is archived. When the agent is done and you have its result, or if it could not be started, call " +
        `release_host with ${JSON.stringify({ serverId: placement.serverId, workspaceId: placement.workspaceId })}.`,
    ];
    const picked = { serverId: placement.serverId, workspaceId: placement.workspaceId };
    return finish(true, message.join("\n"), choice, placement, picked);
  } catch (error) {
    release();
    const why = signal.aborted ? "the call was cancelled" : errorText(error);
    return finish(false, [`Nothing was started: ${why}.`, ...(made ? [made.reason, othersText(made)] : [])].join("\n"));
  }
}

/** The tool Paseo attaches to agent sessions. */
export function createPickHostTool(deps: PickDeps, onPick: (agentId: string) => void = () => {}) {
  return defineAgentTool({
    name: TOOL_NAME,
    title: "Pick a host for a new agent",
    description: DESCRIPTION,
    input: inputSchema,
    async execute(input, { agent, paseo, signal }) {
      // Parsed again so that the defaults and the refusal of unknown keys do not depend on the host.
      const parsed = inputSchema.safeParse(input);
      if (!parsed.success) {
        return { text: `Nothing was started: invalid input: ${parsed.error.message}`, isError: true };
      }
      const caller = { id: agent.id, cwd: agent.cwd, workspaceId: agent.workspaceId };
      if (!parsed.data.dryRun) onPick(agent.id);
      const result = await pickHost({ ...deps, paseo }, parsed.data, caller, signal);
      const ids = result.target?.workspaceId ? result.target : {};
      // The ids at the top too: a caller that reads them by create_agent's names would else call pick_host again.
      return { text: result.message, structuredContent: { ...result, ...ids }, isError: !result.ok };
    },
  });
}

/** The tool that archives what pick_host prepared on a remote host. */
export function createReleaseHostTool(deps: PickDeps) {
  return defineAgentTool({
    name: RELEASE_TOOL_NAME,
    title: "Release a prepared host workspace",
    description: RELEASE_DESCRIPTION,
    input: releaseSchema,
    async execute(input, { agent, paseo, signal }) {
      const refuse = (why: string) => ({ text: `Nothing was archived: ${why}`, isError: true });
      const parsed = releaseSchema.safeParse(input);
      if (!parsed.success) return refuse(`invalid input: ${parsed.error.message}`);
      const { serverId, workspaceId } = parsed.data;
      try {
        signal.throwIfAborted();
        const directory = await listHosts(deps.clock, paseo, signal);
        if (serverId === directory.self.serverId) {
          return refuse("pick_host prepares no workspace on the local host.");
        }
        const entries = directory.hosts.filter((host) => host.serverId === serverId);
        if (entries.length === 0) {
          return refuse("no connected host has that serverId.");
        }
        if (!entries.some((host) => canArchiveSafely(host.version))) {
          return refuse("that host's Paseo daemon is not known to be 0.22 or later, so archive the workspace there.");
        }
        signal.throwIfAborted();
        const result = await releaseRemote({ ...deps, paseo }, { serverId, workspaceId, callerId: agent.id }, signal);
        deps.log?.(`release_host ok=${result.ok}`);
        if (!result.ok) return refuse(`${result.error.replace(/\.+$/, "")}.`);
        // No structuredContent: an agent may be shown that in place of the text.
        const left = result.leftBehind.map(leftBehindText);
        return { text: [`Archived workspace ${workspaceId} and the agents in it.`, ...left].join("\n") };
      } catch (error) {
        return refuse(signal.aborted ? "the call was cancelled." : `${errorText(error)}.`);
      }
    },
  });
}
