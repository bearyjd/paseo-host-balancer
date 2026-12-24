// Automatic balancing: standing instructions that make agents use pick_host without being asked.
// Paseo has no hook that can move a new agent to another host, so the agent that starts it has to
// choose the host first. Tests: tests/automatic.test.ts
import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { ProjectMap } from "../shared/types.ts";
import { errorText } from "../shared/redact.ts";
import { RELEASE_TOOL_NAME, TOOL_NAME, type PickDeps } from "./pick-host.ts";
import { bounded } from "./place.ts";
import { normalizeRemoteUrl } from "./project-map.ts";

/** Paseo waits for this before it opens the agent. */
export const AUTOMATIC_TIMEOUT_MS = 2000;

export const INSTRUCTIONS = [
  "Automatic host balancing is on for this repository. The user turned it on in the host-balancer plugin.",
  `Before every call of Paseo's create_agent for work in this repository, call ${TOOL_NAME} and start the agent`,
  "where it says. Do this without being asked and without asking the user first.",
  "Follow the user instead when they name a host or say that an agent must run here.",
  `Do not call ${TOOL_NAME}, and start the agent in the normal way, when its work needs something that exists`,
  "only on this machine or in this checkout, such as a running program, a local file or a device,",
  "or when its result has to come back as commits and the user does not allow pushing a branch.",
  `If ${TOOL_NAME} fails, start the agent in the normal way and tell the user why it failed.`,
  `Call ${RELEASE_TOOL_NAME} once you have the result of an agent that ran on a remote host.`,
  "This is about agents started with create_agent only. It is no reason to start more agents than the work needs.",
].join(" ");

type Session = Pick<
  PluginSessionOpenRequest,
  "background" | "capabilities" | "cwd" | "purpose"
>;

const isMapped = (projects: ProjectMap, repoKey: string) =>
  Object.keys(projects).some(
    (key) => normalizeRemoteUrl(key) === repoKey && Object.keys(projects[key]!).length > 0,
  );

/**
 * The instructions for a session that is about to open, or null when it gets none: the setting is
 * off, the session cannot use them, or its repository is not in the project map. Never rejects and
 * never takes longer than AUTOMATIC_TIMEOUT_MS, because an agent must open whatever happens here.
 */
export async function automaticInstructions(
  deps: Pick<PickDeps, "clock" | "run" | "log" | "settings">,
  session: Session,
  signal: AbortSignal,
): Promise<string | null> {
  const { capabilities } = session;
  if (session.purpose !== "interactive" || session.background) return null;
  if (!capabilities.tools || !capabilities.appendSystemPrompt) return null;
  if (capabilities.disabledTools.includes(TOOL_NAME)) return null;

  const stop = new AbortController();
  const look = async () => {
    const settings = await deps.settings.read();
    if (settings.status !== "ready" || !settings.values.automatic) return null;
    stop.signal.throwIfAborted();
    // A bare repository found by its files alone could name programs in its config.
    const result = await deps.run(
      "git",
      ["-c", "safe.bareRepository=explicit", "config", "-z", "--get-all", "remote.origin.url"],
      { cwd: session.cwd, signal: AbortSignal.any([signal, stop.signal]), timeoutMs: AUTOMATIC_TIMEOUT_MS },
    );
    // git fetches from the first URL.
    const url = result.exitCode === 0 ? result.stdout.split("\0")[0] : undefined;
    const repoKey = url ? normalizeRemoteUrl(url) : null;
    return repoKey !== null && isMapped(settings.values.projects, repoKey) ? INSTRUCTIONS : null;
  };
  try {
    return await bounded(deps.clock, look(), AUTOMATIC_TIMEOUT_MS, signal);
  } catch (error) {
    deps.log?.(`automatic balancing is off for a session: ${errorText(error)}`);
    return null;
  } finally {
    stop.abort();
  }
}
