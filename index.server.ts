import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createAgentTracker } from "./server/agents.ts";
import { createAutomatic } from "./server/automatic.ts";
import { direct, draftHandoff } from "./server/direct.ts";
import { createFleetMonitor } from "./server/fleet.ts";
import { ensureProbeWorkspace, runRemoteCommand } from "./server/load.ts";
import { createOverviewJobs, createStartJobs, startOnBestHost } from "./server/panel.ts";
import { createPickHostTool, createReleaseHostTool } from "./server/pick-host.ts";
import { createQueue } from "./server/queue.ts";
import { createRecentPlacements } from "./server/recent.ts";
import { createStartRecords, defaultQueueFile, defaultRecordsDirectory } from "./server/records.ts";
import { createRecovery } from "./server/recover.ts";
import { findRepos } from "./server/repos.ts";
import { runCommand, systemClock } from "./server/system.ts";
import { readTaskOptions } from "./server/task-options.ts";
import { agentsRpc, directRpc, findReposRpc, fleetRpc, handoffRpc, overviewRpc, queueAddRpc, queueEditRpc, queueRpc, startRpc, startsRpc, startStatusRpc, taskOptionsRpc } from "./shared/rpc.ts";
import { createSettingsDefinition } from "./shared/settings.ts";
import type { PaseoApi } from "./shared/types.ts";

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
  const automatic = createAutomatic(deps);
  const jobs = createStartJobs();
  const queue = createQueue({
    file: defaultQueueFile(),
    clock: systemClock,
    log,
    start: (paseo, input, signal, go) => startOnBestHost({ ...deps, paseo }, input, signal, go),
    onResult: (input, result) => jobs.note(input, result, systemClock.now()),
  });
  // The daemon hands the plugin its API only here. What waited for it goes on.
  const reached = (paseo: PaseoApi) => {
    void recovery.start(paseo);
    queue.arm(paseo);
  };
  server.addHook("agent.turn.before", async (_, { paseo }) => reached(paseo));
  const tools = [createPickHostTool(deps, automatic.picked), createReleaseHostTool(deps)];
  server.addHook("agent.open.before", async ({ request }, { paseo, signal }) => {
    void recovery.start(paseo);
    if (request.purpose !== "interactive") return;
    const instructions = await automatic.open(request, paseo, signal);
    return {
      ...request,
      tools: [...request.tools, ...tools],
      ...(instructions === null
        ? {}
        : { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), instructions] }),
    };
  });
  server.addHook("agent.close.after", async ({ agent }) => automatic.forget(agent.id));
  // The app panel. Only the start request starts anything, and the panel sends it on a press.
  const overviews = createOverviewJobs();
  server.handle(overviewRpc, (input, { paseo }) => {
    void recovery.start(paseo);
    return overviews.read({ ...deps, paseo }, input);
  });
  // For the sidebar screen. It reads only, and only while somebody asks.
  const fleet = createFleetMonitor();
  server.handle(fleetRpc, (_, { paseo }) => {
    void recovery.start(paseo);
    return fleet.read({ ...deps, paseo });
  });
  // The agents of every host. It follows them only while somebody asks.
  const tracker = createAgentTracker();
  server.handle(agentsRpc, (_, { paseo }) => {
    void recovery.start(paseo);
    return tracker.read({ clock: systemClock, paseo });
  });
  // Acts on one agent, on a press in the dashboard.
  const stopping = new AbortController();
  server.handle(directRpc, (input, { paseo }) => direct({ clock: systemClock, paseo, log }, input, stopping.signal));
  server.handle(handoffRpc, ({ agentId }, { paseo }) => draftHandoff({ clock: systemClock, paseo, log }, agentId, stopping.signal));
  server.handle(queueRpc, (_, { paseo }) => {
    reached(paseo);
    return queue.list();
  });
  server.handle(queueAddRpc, ({ requestId, task }, { paseo }) => {
    reached(paseo);
    return queue.add(requestId, task);
  });
  server.handle(queueEditRpc, (edit, { paseo }) => {
    reached(paseo);
    return queue.edit(edit);
  });
  server.handle(startRpc, (input, { paseo }) => {
    void recovery.start(paseo);
    return jobs.start({ ...deps, paseo }, input);
  });
  // For the setup screen, which writes the settings itself. This only reads.
  server.handle(findReposRpc, (_, { paseo }) => {
    void recovery.start(paseo);
    return findRepos({ ...deps, paseo });
  });
  server.handle(startsRpc, () => ({ starts: jobs.list(systemClock) }));
  server.handle(taskOptionsRpc, (_, { paseo }) => readTaskOptions({ clock: systemClock, paseo }));
  server.handle(startStatusRpc, ({ requestId }) => jobs.status(requestId));
  return () => {
    recovery.stop();
    stopping.abort(new Error("the plugin is stopping"));
    jobs.stop();
    queue.stop();
    overviews.stop();
    fleet.stop();
    tracker.stop();
  };
}
