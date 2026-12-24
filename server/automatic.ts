// Automatic balancing: standing instructions that make agents use pick_host without being asked, and
// one refusal as a reminder for an agent that does not. Paseo has no hook that can move a new agent
// to another host, so the agent that starts it has to choose the host first. Tests: tests/automatic.test.ts
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { PaseoApi, ProjectMap } from "../shared/types.ts";
import { errorText } from "../shared/redact.ts";
import { findRepoKey } from "./git-safety.ts";
import { RELEASE_TOOL_NAME, TOOL_NAME, type PickDeps } from "./pick-host.ts";
import { bounded, findAgent } from "./place.ts";
import { normalizeRemoteUrl } from "./project-map.ts";

/** Paseo waits for this before it opens the agent. */
export const AUTOMATIC_TIMEOUT_MS = 2000;
/** Asking the daemon about one agent is quick, or something is wrong. */
const NEW_AGENT_TIMEOUT_MS = 1000;

export const INSTRUCTIONS = [
  "# Host balancing (turned on by the user for this repository)",
  `Every call of Paseo's create_agent needs a call of ${TOOL_NAME} right before it. ${TOOL_NAME} returns the`,
  "serverId and workspaceId to pass to create_agent. This holds for small tasks too, and when the user, a skill or",
  "a tool description tells you to use create_agent and does not mention hosts. Do not ask the user first.",
  "",
  `Exceptions, in which you start the agent without ${TOOL_NAME}:`,
  "- The user names a host, or says that the agent must run here.",
  "- The agent is to run in a workspace or worktree that you or the user chose or made for it, or in another repository.",
  "- The work needs something only this machine or this checkout has, such as a running program, a device or a file git ignores.",
  "- The result is changed files or commits that the user will want here, and the user has not said that pushing a branch is fine. On another host they stay there.",
  `- ${TOOL_NAME} failed. Then start the agent in the normal way and tell the user why it failed. But if it says that no host qualifies, or not to start the agent on this host, start nothing: tell the user why, and ask.`,
  "",
  `Call ${RELEASE_TOOL_NAME} once you have the result of an agent that ran on a remote host, or if create_agent failed there.`,
  "None of this is a reason to start more agents than the work needs.",
].join("\n");

/** Paseo returns this text to the agent that called create_agent. */
export const REMINDER = [
  `no agent was started. Automatic host balancing is on here, and ${TOOL_NAME} has not run for you.`,
  `Call ${TOOL_NAME} now, then create_agent with the serverId and workspaceId it returns.`,
  `For work that only reads, committed files are no reason to skip it: ${TOOL_NAME} only picks a host that has your commit.`,
  "Only if one of the exceptions in your host balancing instructions applies, call create_agent again as before.",
  "It will not be refused again.",
].join(" ");

const PARENT_LABEL = "paseo.parent-agent-id";

type Session = Pick<
  PluginSessionOpenRequest,
  "agentId" | "background" | "capabilities" | "cwd" | "labels" | "purpose" | "reason" | "workspaceId"
>;

const isMapped = (projects: ProjectMap, repoKey: string) =>
  Object.keys(projects).some(
    (key) => normalizeRemoteUrl(key) === repoKey && Object.keys(projects[key]!).length > 0,
  );

function canFollow({ capabilities }: Session): boolean {
  const { tools, appendSystemPrompt, disabledTools } = capabilities;
  // Without release_host, what pick_host makes on a remote host could not be cleaned up.
  return tools && appendSystemPrompt && ![TOOL_NAME, RELEASE_TOOL_NAME, "create_agent"].some((name) => disabledTools.includes(name));
}

/** One for the life of the plugin. */
export function createAutomatic(deps: Pick<PickDeps, "clock" | "run" | "log" | "settings">) {
  /**
   * New agents that were given the instructions, have not called pick_host and were not reminded,
   * with the workspace each is in. An agent opened again is not added: what it did before is not
   * known here.
   */
  const unproven = new Map<string, string | null>();

  /** Whether the setting is on and the repository in cwd is in the project map. */
  async function isOn(cwd: string, signal: AbortSignal): Promise<boolean> {
    const settings = await deps.settings.read();
    if (settings.status !== "ready" || !settings.values.automatic) return false;
    const repoKey = await findRepoKey(deps, cwd, signal);
    return repoKey !== null && isMapped(settings.values.projects, repoKey);
  }

  /** Paseo also says "create" when the user switches the provider of an agent, or opens a stored one. */
  async function isNew(paseo: PaseoApi, { reason, agentId }: Session, signal: AbortSignal): Promise<boolean> {
    if (reason !== "create") return false;
    try {
      return (await bounded(deps.clock, findAgent(paseo, agentId), NEW_AGENT_TIMEOUT_MS, signal)).length === 0;
    } catch (error) {
      deps.log?.(`could not tell whether an agent is new: ${errorText(error)}`);
      return false;
    }
  }

  /** The parent to remind when this is a new agent. In a workspace of its own, somebody chose where it runs. */
  function toRemind({ labels, workspaceId }: Session): string | null {
    const parent = labels[PARENT_LABEL];
    if (parent === undefined || workspaceId === null) return null;
    return unproven.get(parent) === workspaceId ? parent : null;
  }

  return {
    /** The agent called pick_host. */
    picked: (agentId: string): void => void unproven.delete(agentId),
    forget: (agentId: string): void => void unproven.delete(agentId),
    /**
     * For a session that is about to open: the instructions to add, or null. Throws REMINDER, which
     * makes the start fail, once for each agent that has the instructions and starts another in its
     * own workspace without a pick_host call. An agent the user starts has no parent and is never
     * refused. When the settings or git fail, or take longer than AUTOMATIC_TIMEOUT_MS, the session
     * opens without instructions. When the daemon does not say whether the agent is new, in
     * NEW_AGENT_TIMEOUT_MS, the agent counts as not new.
     */
    async open(session: Session, paseo: PaseoApi, signal: AbortSignal): Promise<string | null> {
      if (session.purpose !== "interactive" || session.background) return null;
      // Whatever opens now, what was known about this agent no longer holds.
      unproven.delete(session.agentId);
      const follows = canFollow(session);
      if (!follows && toRemind(session) === null) return null;
      const stop = new AbortController();
      const both = AbortSignal.any([signal, stop.signal]);
      let on = false;
      let fresh = false;
      try {
        on = await bounded(deps.clock, isOn(session.cwd, both), AUTOMATIC_TIMEOUT_MS, signal);
        // Only now: with the setting off, no open waits for the daemon.
        fresh = on && (await isNew(paseo, session, signal));
      } catch (error) {
        deps.log?.(`could not tell whether automatic balancing applies to a session: ${errorText(error)}`);
      } finally {
        stop.abort();
      }
      // Asked only now: of two starts at once, one is refused, and the parent may have picked meanwhile.
      const parent = toRemind(session);
      if (on && fresh && parent !== null) {
        unproven.delete(parent);
        deps.log?.(`automatic balancing: reminded agent ${parent} to call ${TOOL_NAME}`);
        throw new Error(REMINDER);
      }
      if (!on || !follows) return null;
      if (fresh) unproven.set(session.agentId, session.workspaceId);
      return INSTRUCTIONS;
    },
  };
}
