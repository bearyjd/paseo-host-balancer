import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ensureProbeWorkspace, runRemoteCommand } from "./server/load.ts";
import { createStartJobs, readOverview } from "./server/panel.ts";
import { createPickHostTool, createReleaseHostTool } from "./server/pick-host.ts";
import { createRecentPlacements } from "./server/recent.ts";
import { createStartRecords, defaultRecordsDirectory } from "./server/records.ts";
import { createRecovery } from "./server/recover.ts";
import { runCommand, systemClock } from "./server/system.ts";
import { overviewRpc, startRpc, startStatusRpc } from "./shared/rpc.ts";
import { createSettingsDefinition } from "./shared/settings.ts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(createSettingsDefinition());
  const log = (line: string) => console.log(line);
  const records = createStartRecords(defaultRecordsDirectory(), log);
  // Archives what an earlier run left. Called first wherever the daemon hands the plugin its API.
  const recovery = createRecovery({ records, clock: systemClock, log });
  // One for the life of the plugin, so that every agent's calls count the same placements.
  const deps = {
    settings,
    recent: createRecentPlacements(systemClock),
    clock: systemClock,
    run: runCommand,
    remote: runRemoteCommand,
    probeWorkspace: ensureProbeWorkspace,
    records,
    log,
  };
  const tools = [createPickHostTool(deps), createReleaseHostTool(deps)];
  server.addHook("agent.turn.before", async (_, { paseo }) => void recovery.start(paseo));
  server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    void recovery.start(paseo);
    if (request.purpose !== "interactive") return;
    return { ...request, tools: [...request.tools, ...tools] };
  });
  // The app panel. Only the start request starts anything, and the panel sends it on a press.
  const jobs = createStartJobs();
  server.handle(overviewRpc, ({ workspaceId }, { paseo }) => {
    void recovery.start(paseo);
    // Within the 30 s the daemon gives a plugin request.
    return readOverview({ ...deps, paseo }, workspaceId, AbortSignal.timeout(25_000));
  });
  server.handle(startRpc, (input, { paseo }) => {
    void recovery.start(paseo);
    return jobs.start({ ...deps, paseo }, input);
  });
  server.handle(startStatusRpc, ({ requestId }) => jobs.status(requestId));
  return () => {
    recovery.stop();
    jobs.stop();
  };
}
