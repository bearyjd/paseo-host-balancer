import { randomUUID } from "node:crypto";
import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { readLoad } from "./server/load";

type Outcome = { ok: boolean; ms: number; value?: unknown; error?: string };

async function step(run: () => Promise<unknown>): Promise<Outcome> {
  const start = Date.now();
  try {
    return { ok: true, value: await run(), ms: Date.now() - start };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), ms: Date.now() - start };
  }
}

const probe = defineAgentTool({
  name: "balancer_probe",
  title: "Host balancer probe",
  description:
    "Milestone 0 probe. Lists connected hosts, reads the load of the host with the given label and, when createAgent is true, starts a trivial agent there. Returns a nonce.",
  input: z.object({
    label: z.string().describe("Label of the connected host to probe"),
    path: z.string().startsWith("/").describe("Existing directory on that host to use as the workspace"),
    createAgent: z.boolean().describe("Also create a trivial agent on that host"),
    provider: z.string().default("claude/claude-haiku-5-5").describe("provider/model for the remote agent"),
  }),
  async execute({ label, path, createAgent, provider }, { agent, paseo, signal }) {
    const nonce = randomUUID();
    const report: Record<string, unknown> = { nonce, calledBy: agent.provider };
    // The nonce also goes to the plugin log, so a reply can be checked against a real call.
    console.log(`probe nonce=${nonce} caller=${agent.provider} createAgent=${createAgent}`);

    const directory = await paseo.hosts.list();
    report.hosts = directory.hosts.map((h) => ({ label: h.label, status: h.status, version: h.version }));
    const target = directory.hosts.find((h) => h.label === label);
    if (!target?.serverId || target.status !== "online") {
      report.error = `host ${label} is not online`;
      return { text: JSON.stringify(report), isError: true };
    }

    const remote = await paseo.hosts.client(target.serverId);
    let workspaceId: string | undefined;
    report.workspace = await step(async () => {
      const workspace = await remote.workspaces.create({
        // "managed_directory" returns an error on 0.22.1 because the client a plugin gets
        // does not advertise projectless_workspaces, yet the workspace is still created.
        source: { kind: "directory", path },
        title: "host-balancer m0",
        background: true,
      });
      workspaceId = workspace.id;
      return workspace.id;
    });
    if (workspaceId) {
      const id = workspaceId;
      report.load = await step(() => readLoad(remote, id, signal));
      if (createAgent) {
        report.agent = await step(async () => {
          const created = await remote.workspaces.ref(id).agents.create({
            config: { provider },
            title: "host-balancer m0",
            prompt: `Reply with exactly this and nothing else, using no tools: ${nonce}`,
          });
          return { id: created.id, workspaceId: created.workspaceId };
        });
      }
    }
    // The workspace is left for outside verification; it is archived by hand afterwards.
    console.log(`probe result=${JSON.stringify(report)}`);
    return { text: JSON.stringify(report, null, 2), structuredContent: report };
  },
});

export default function contribute(server: PluginServerContext) {
  server.addHook("agent.open.before", async ({ request }) => {
    console.log(`open provider=${request.provider} purpose=${request.purpose} tools=${request.capabilities?.tools}`);
    if (request.purpose !== "interactive") return;
    return { ...request, tools: [...request.tools, probe] };
  });
  return () => {};
}
