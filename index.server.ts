import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ensureProbeWorkspace, runRemoteCommand } from "./server/load.ts";
import { createStartJobs, readOverview } from "./server/panel.ts";
import { createPickHostTool, createReleaseHostTool } from "./server/pick-host.ts";
import { createRecentPlacements } from "./server/recent.ts";
import { runCommand, systemClock } from "./server/system.ts";
import { overviewRpc, startRpc, startStatusRpc } from "./shared/rpc.ts";
import { createSettingsDefinition } from "./shared/settings.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(createSettingsDefinition());
  // One for the life of the plugin, so that every agent's calls count the same placements.
  const deps = {
    settings,
    recent: createRecentPlacements(systemClock),
    clock: systemClock,
    run: runCommand,
    remote: runRemoteCommand,
    probeWorkspace: ensureProbeWorkspace,
    log: (line: string) => console.log(line),
  };
  const tools = [createPickHostTool(deps), createReleaseHostTool(deps)];
  server.addHook("agent.open.before", async ({ request }) => {
    if (request.purpose !== "interactive") return;
    return { ...request, tools: [...request.tools, ...tools] };
  });
  // The app panel. Only the start request starts anything, and the panel sends it on a press.
  const jobs = createStartJobs();
  server.handle(overviewRpc, ({ workspaceId }, { paseo }) =>
    // Within the 30 s the daemon gives a plugin request.
    readOverview({ ...deps, paseo }, workspaceId, AbortSignal.timeout(25_000)),
  );
  server.handle(startRpc, (input, { paseo }) => jobs.start({ ...deps, paseo }, input));
  server.handle(startStatusRpc, ({ requestId }) => jobs.status(requestId));
  return () => jobs.stop();
}
