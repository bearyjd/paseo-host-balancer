// Automatic balancing: standing instructions that make agents use pick_host without being asked, and
// one refusal as a reminder for an agent that does not. Paseo has no hook that can move a new agent
// to another host, so the agent that starts it has to choose the host first. Tests: tests/automatic.test.ts
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { ProjectMap } from "../shared/types.ts";
import { errorText } from "../shared/redact.ts";
import { RELEASE_TOOL_NAME, TOOL_NAME, type PickDeps } from "./pick-host.ts";
import { bounded } from "./place.ts";
import { normalizeRemoteUrl } from "./project-map.ts";

/** Paseo waits for this before it opens the agent. */
export const AUTOMATIC_TIMEOUT_MS = 2000;

export const INSTRUCTIONS = [
  "# Host balancing (turned on by the user for this repository)",
  `Every call of Paseo's create_agent needs a call of ${TOOL_NAME} right before it. ${TOOL_NAME} returns the`,
  "serverId and workspaceId to pass to create_agent. This holds for small tasks too, and when the user, a skill or",
  "a tool description tells you to use create_agent and does not mention hosts. Do not ask the user first.",
  "",
  `Exceptions, in which you start the agent without ${TOOL_NAME}:`,
  "- The user names a host, or says that the agent must run here.",
  "- The work needs something only this machine or this checkout has, such as a running program, a local file or a device.",
  "- The result has to come back as commits, and the user does not allow pushing a branch.",
  `- ${TOOL_NAME} failed. Then start the agent in the normal way and tell the user why it failed.`,
  "",
  `Call ${RELEASE_TOOL_NAME} once you have the result of an agent that ran on a remote host.`,
  "None of this is a reason to start more agents than the work needs.",
].join("\n");

/** Paseo returns this text to the agent that called create_agent. */
export const REMINDER = [
  `no agent was started, because automatic host balancing is on here and you did not call ${TOOL_NAME} first.`,
  `Call ${TOOL_NAME} now, then create_agent with the serverId and workspaceId it returns.`,
  `Files of this repository are no reason to skip it: ${TOOL_NAME} only picks a host that has your commit.`,
  "Only if the user wants the agent on this host, or it needs a program, a device or a file outside the repository",
  "that only this host has, call create_agent again as before. It will not be refused again.",
].join(" ");

/** After a pick or a reminder, an agent is not reminded for this long. */
export const REMINDER_PAUSE_MS = 30 * 60_000;

const PARENT_LABEL = "paseo.parent-agent-id";

type Session = Pick<
  PluginSessionOpenRequest,
  "agentId" | "background" | "capabilities" | "cwd" | "labels" | "purpose" | "reason"
>;

const isMapped = (projects: ProjectMap, repoKey: string) =>
  Object.keys(projects).some(
    (key) => normalizeRemoteUrl(key) === repoKey && Object.keys(projects[key]!).length > 0,
  );

function canFollow({ capabilities }: Session): boolean {
  const { tools, appendSystemPrompt, disabledTools } = capabilities;
  return tools && appendSystemPrompt && !disabledTools.includes(TOOL_NAME);
}

/**
 * Whether the setting is on and the repository in cwd is in the project map. Never rejects and
 * never takes longer than AUTOMATIC_TIMEOUT_MS: an agent must open whatever happens here.
 */
async function isOn(
  deps: Pick<PickDeps, "clock" | "run" | "log" | "settings">,
  cwd: string,
  signal: AbortSignal,
): Promise<boolean> {
  const stop = new AbortController();
  const look = async () => {
    const settings = await deps.settings.read();
    if (settings.status !== "ready" || !settings.values.automatic) return false;
    stop.signal.throwIfAborted();
    // A bare repository found by its files alone could name programs in its config.
    const result = await deps.run(
      "git",
      ["-c", "safe.bareRepository=explicit", "config", "-z", "--get-all", "remote.origin.url"],
      { cwd, signal: AbortSignal.any([signal, stop.signal]), timeoutMs: AUTOMATIC_TIMEOUT_MS },
    );
    // git fetches from the first URL.
    const url = result.exitCode === 0 ? result.stdout.split("\0")[0] : undefined;
    const repoKey = url ? normalizeRemoteUrl(url) : null;
    return repoKey !== null && isMapped(settings.values.projects, repoKey);
  };
  try {
    return await bounded(deps.clock, look(), AUTOMATIC_TIMEOUT_MS, signal);
  } catch (error) {
    deps.log?.(`automatic balancing is off for a session: ${errorText(error)}`);
    return false;
  } finally {
    stop.abort();
  }
}

/** One for the life of the plugin. */
export function createAutomatic(deps: Pick<PickDeps, "clock" | "run" | "log" | "settings">) {
  /** Agents that were given the instructions, and when each last picked a host or was reminded. */
  const told = new Map<string, number>();
  return {
    /** The agent called pick_host. */
    picked(agentId: string): void {
      if (told.has(agentId)) told.set(agentId, deps.clock.now());
    },
    forget: (agentId: string): void => void told.delete(agentId),
    /**
     * For a session that is about to open: the instructions to add, or null. Throws REMINDER, which
     * makes the start fail, for a new agent whose parent has the instructions and did not follow
     * them. An agent without a parent, such as one the user starts, is never refused.
     */
    async open(session: Session, signal: AbortSignal): Promise<string | null> {
      if (session.purpose !== "interactive" || session.background) return null;
      const parent = session.reason === "create" ? session.labels[PARENT_LABEL] : undefined;
      const follows = canFollow(session);
      if (!follows && (parent === undefined || !told.has(parent))) return null;
      if (!(await isOn(deps, session.cwd, signal))) return null;
      const last = parent === undefined ? undefined : told.get(parent);
      if (parent !== undefined && last !== undefined && deps.clock.now() - last >= REMINDER_PAUSE_MS) {
        told.set(parent, deps.clock.now());
        deps.log?.(`automatic balancing: reminded agent ${parent} to call ${TOOL_NAME}`);
        throw new Error(REMINDER);
      }
      if (!follows) return null;
      if (!told.has(session.agentId)) told.set(session.agentId, -Infinity);
      return INSTRUCTIONS;
    },
  };
}
