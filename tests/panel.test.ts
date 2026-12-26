// The app panel's server half against fake hosts: the real probe, choice and placement code, with
// only the daemon API, git and the local shell replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureProbeWorkspace, runRemoteCommand } from "../server/load.ts";
import {
  createOverviewJobs,
  createStartJobs,
  OVERVIEW_LIMIT_MS,
  readOverview,
  startOnBestHost,
} from "../server/panel.ts";
import type { PickDeps } from "../server/pick-host.ts";
import { createRecentPlacements } from "../server/recent.ts";
import { systemClock } from "../server/system.ts";
import { startRpc } from "../shared/rpc.ts";
import { createSettingsSchema, MAX_PROBE_DEADLINE_MS } from "../shared/settings.ts";
import type { PaseoApi } from "../shared/types.ts";

const HEAD = "a".repeat(40);
const REPO = "https://example.com/owner/repo.git";

interface Options {
  localLoad?: number;
  remoteAvailableMb?: number;
  remoteLocalAvailableMb?: number;
  status?: string;
  /** `git status` from the second look on. */
  laterStatus?: string;
  remotes?: { serverId: string | null; label: string | null; status?: string }[];
  /** The remote host never answers a connection. */
  unreachable?: boolean;
  /** The remote host refuses to create an agent. */
  agentFails?: boolean;
  probeDeadlineMs?: number;
  /** Agents running there, by host. */
  running?: { local?: number; remote?: number };
  /** The remote host has only this provider. */
  remoteProvider?: string;
  /** The project is this directory of its repository. */
  prefix?: string;
  /** The project's checkout is on no branch. */
  detached?: boolean;
}

const running = (count = 0) => ({
  list: async () => ({
    entries: Array.from({ length: count }, () => ({ agent: { status: "running" } })),
    pageInfo: { hasMore: false },
  }),
});
const providers = (provider = "claude") => ({ listAvailable: async () => ({ providers: [{ provider, available: true }] }) });

const loadLines = (load1: number, availableMb: number) => [
  "HB1 cpus 8",
  `HB1 load1 ${load1}`,
  `HB1 MemTotal ${16000 * 1024}`,
  `HB1 MemAvailable ${availableMb * 1024}`,
  "HB1 SwapTotal 0",
  "HB1 SwapFree 0",
];

function harness(options: Options = {}) {
  const agents: { host: string; workspaceId: string; request: any }[] = [];
  const worktrees: string[] = [];
  const archived: string[] = [];
  const localWorktrees: any[] = [];
  const clients = { opened: 0, disposed: 0 };
  const workspaces = new Map<string, any>();

  const createAgent = (host: string, workspaceId: string) => async (request: any) => {
    if (options.agentFails && host === "remote") throw new Error("the provider is not installed");
    agents.push({ host, workspaceId, request });
    return { id: request.agentId, workspaceId };
  };

  const remoteApi = () => ({
    dispose: async () => void (clients.disposed += 1),
    agents: { ref: () => ({ refresh: async () => null }), ...running(options.running?.remote) },
    providers: providers(options.remoteProvider),
    workspaces: {
      list: async () => ({ entries: [...workspaces.values()], pageInfo: { hasMore: false, nextCursor: null } }),
      create: async (request: any) => {
        const worktree = request.source.kind === "worktree";
        const id = request.workspaceId ?? "probe";
        if (worktree) worktrees.push(id);
        workspaces.set(id, {
          id,
          title: request.title,
          metadata: request.metadata,
          workspaceDirectory: `/trees/${request.source.worktreeSlug ?? "probe"}`,
        });
        return { id, agents: { create: createAgent("remote", id) }, setBaseBranch: async ({ baseRef }: { baseRef: string }) => ({ baseRef }) };
      },
      archive: async (id: string) => {
        archived.push(id);
        workspaces.delete(id);
        return { archivedAt: "now", error: null };
      },
    },
    terminals: {
      create: async (request: any) => {
        const script: string = request.args[1];
        const marker = /HB-END-[0-9a-f]+/.exec(script)![0];
        const lines = script.includes("HB1 cpus")
          ? loadLines(0, options.remoteAvailableMb ?? 8000)
          : script.includes("HB-ORIGIN")
            ? [`HB-ORIGIN ${REPO}`, "HB-PREFIX", "HB-SEED no"]
            : script.includes("rev-parse")
            ? [HEAD]
            : [];
        return { capture: async () => ({ lines: [...lines, "", `${marker} 0 .`] }), kill: async () => {} };
      },
    },
  });

  const remotes = options.remotes ?? [{ serverId: "srv-remote", label: "tower" }];
  const paseo = {
    hosts: {
      list: async () => ({
        self: { serverId: "srv-local", label: "desk" },
        hosts: remotes.map((host, i) => ({ registrationId: `reg-${i}`, status: "online", version: "0.22.1", ...host })),
      }),
      client: async () => {
        clients.opened += 1;
        if (options.unreachable) return new Promise(() => {});
        return remoteApi();
      },
    },
    agents: running(options.running?.local),
    providers: providers(),
    projects: {
      list: async () => ({
        projects: [
          { projectId: "prj_repo", projectKind: "git", projectRootPath: "/home/me/repo" },
          { projectId: "prj_notes", projectKind: "directory", projectRootPath: "/home/me/notes" },
        ],
      }),
    },
    workspaces: {
      create: async (request: any) => {
        localWorktrees.push(request);
        return { id: request.workspaceId, agents: { create: createAgent("local", request.workspaceId) } };
      },
      ref: (id: string) => ({
        refresh: async () => (id === "wks_panel" ? { workspaceDirectory: "/home/me/repo" } : null),
        agents: { create: createAgent("local", id) },
      }),
    },
  } as unknown as PaseoApi;

  let looks = 0;
  const git = (args: string[]) => {
    const command = args.slice(args.indexOf("--no-optional-locks") + 1).join(" ");
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    if (command === "rev-parse --is-inside-work-tree") {
      looks += 1;
      return ok("true\n");
    }
    if (command === "rev-parse --show-prefix") return ok(`${options.prefix ?? ""}\n`);
    if (command.startsWith("status")) {
      return ok((looks > 1 ? options.laterStatus : undefined) ?? options.status ?? "");
    }
    if (command === "symbolic-ref -q HEAD") return options.detached ? { exitCode: 1, stdout: "", stderr: "" } : ok("refs/heads/main\n");
    if (command.startsWith("rev-parse --verify")) return ok(`${HEAD}\n`);
    if (command.endsWith("branch.main.remote")) return ok("origin\0");
    if (command.endsWith("branch.main.merge")) return ok("refs/heads/main\0");
    if (command.endsWith("remote.origin.url")) return ok(`${REPO}\0`);
    if (command.includes("ls-tree")) return ok("");
    if (command.includes("cat-file")) return ok("");
    if (command.startsWith("ls-remote")) return ok(`${HEAD}\trefs/heads/main\n`);
    return { exitCode: 1, stdout: "", stderr: "" };
  };

  const schema = createSettingsSchema();
  const deps: PickDeps = {
    records: { save() {}, remove() {}, list: () => [] },
    settings: {
      read: async () => ({
        status: "ready",
        revision: "r",
        values: schema.parse({
          projects: { [REPO]: { tower: { path: "/srv/mapped/repo" } } },
          tuning: options.probeDeadlineMs ? { probeDeadlineMs: options.probeDeadlineMs } : {},
        }),
      }),
    },
    recent: createRecentPlacements(systemClock),
    clock: systemClock,
    run: async (command, args) =>
      command === "git"
        ? git([...args])
        : {
            exitCode: 0,
            stdout: loadLines(options.localLoad ?? 0, options.remoteLocalAvailableMb ?? 8000).join("\n"),
            stderr: "",
          },
    remote: runRemoteCommand,
    probeWorkspace: ensureProbeWorkspace,
  };
  return { deps: { ...deps, paseo }, agents, worktrees, localWorktrees, archived, clients };
}

const signal = () => new AbortController().signal;
const press = (more: object = {}) => ({
  requestId: "request-0001",
  workspaceId: "wks_panel",
  prompt: "do the task",
  provider: "claude/small",
  ...more,
});
/** A remote host that is clearly cheaper than the local one. */
const busy = { localLoad: 24 };

async function overviewOf(options: Options) {
  const h = harness(options);
  const overview = await readOverview(h.deps, { workspaceId: "wks_panel" }, signal());
  assert.ok(overview.ok, overview.ok ? "" : overview.error);
  return { h, overview, row: (name: string) => overview.hosts.find((host) => host.name === name)! };
}

test("the overview lists every host with its load and creates nothing", async () => {
  const { h, overview, row } = await overviewOf(busy);

  assert.deepEqual(overview.hosts.map((host) => [host.name, host.isLocal]), [["desk", true], ["tower", false]]);
  assert.equal(row("desk").load!.load1, 24);
  assert.equal(row("tower").load!.memAvailableMb, 8000);
  assert.equal(row("tower").cost, 0.25);
  assert.equal(row("tower").reason, null);
  assert.equal(overview.picked, "tower");
  assert.deepEqual([h.agents.length, h.worktrees.length], [0, 0]);
  assert.equal(h.deps.recent.count("srv-remote", 60_000), 0);
  assert.equal(h.clients.opened, h.clients.disposed);
});

test("a host that may not take this repo still shows its numbers and why", async () => {
  const { overview, row } = await overviewOf({ ...busy, status: " M file.ts\0" });

  assert.equal(row("tower").load!.cpus, 8);
  assert.match(row("tower").reason!, /uncommitted|changes|dirty/i);
  assert.equal(overview.picked, "the local host");
});

test("offline and never-connected hosts are listed with their reason", async () => {
  const { row } = await overviewOf({
    remotes: [
      { serverId: "srv-off", label: "attic", status: "offline" },
      { serverId: null, label: "new" },
    ],
  });

  assert.equal(row("attic").load, null);
  assert.match(row("attic").reason!, /offline/);
  assert.match(row("new").reason!, /never connected/);
});

test("an unreachable host is named with the deadline it missed", async () => {
  const { overview, row } = await overviewOf({ unreachable: true, probeDeadlineMs: 100 });

  assert.equal(row("tower").load, null);
  assert.match(row("tower").reason!, /no reading within 0\.1 s/);
  assert.equal(overview.picked, "the local host");
});

test("a host short of memory keeps its numbers and says so", async () => {
  const { row } = await overviewOf({ remoteAvailableMb: 1000 });

  assert.equal(row("tower").load!.memAvailableMb, 1000);
  assert.match(row("tower").reason!, /under the 2048 MB limit/);
});

test("the overview refuses a workspace this host does not have", async () => {
  const overview = await readOverview(harness().deps, { workspaceId: "wks_other" }, signal());

  assert.deepEqual(overview, { ok: false, error: "this host has no workspace with that id" });
});

test("a press on a clearly cheaper remote host starts the agent in a new worktree there", async () => {
  const h = harness(busy);
  const result = await startOnBestHost(h.deps, press({ modeId: "plan" }), signal());

  assert.equal(result.ok, true, result.message);
  assert.equal(h.agents.length, 1);
  const [{ host, workspaceId, request }] = h.agents as [(typeof h.agents)[number]];
  assert.equal(host, "remote");
  assert.deepEqual(h.worktrees, [workspaceId]);
  assert.equal(request.prompt, "do the task");
  assert.deepEqual(request.config, { provider: "claude/small", modeId: "plan" });
  assert.equal(request.parent, undefined);
  assert.deepEqual(result.agent, {
    serverId: "srv-remote",
    workspaceId,
    agentId: request.agentId,
    host: "tower",
    isLocal: false,
  });
  assert.equal(h.deps.recent.count("srv-remote", 60_000), 1);
  assert.equal(h.clients.opened, h.clients.disposed);
});

test("a press that picks the local host starts the agent in the panel's workspace", async () => {
  const h = harness();
  const result = await startOnBestHost(h.deps, press(), signal());

  assert.equal(result.ok, true, result.message);
  assert.deepEqual(h.agents.map((a) => [a.host, a.workspaceId]), [["local", "wks_panel"]]);
  assert.equal(h.worktrees.length, 0);
  assert.equal(result.agent!.isLocal, true);
});

test("when no host qualifies nothing starts and the reasons are returned", async () => {
  const h = harness({ remoteAvailableMb: 1000, remoteLocalAvailableMb: 1000 });
  const result = await startOnBestHost(h.deps, press(), signal());

  assert.equal(result.ok, false);
  assert.match(result.message, /no host qualifies.*under the 2048 MB limit/);
  assert.equal(result.agent, null);
  assert.deepEqual([h.agents.length, h.worktrees.length], [0, 0]);
});

test("a remote failure archives the worktree and never falls back to the local host", async () => {
  const h = harness({ ...busy, agentFails: true });
  const result = await startOnBestHost(h.deps, press(), signal());

  assert.equal(result.ok, false);
  assert.match(result.message, /Nothing was started\. tower was picked/);
  assert.match(result.message, /the provider is not installed/);
  assert.equal(h.agents.length, 0);
  assert.deepEqual(h.archived, h.worktrees);
  assert.equal(h.deps.recent.count("srv-remote", 60_000), 0);
});

test("work saved while the hosts were read stops a remote start", async () => {
  const h = harness({ ...busy, laterStatus: " M file.ts\0" });
  const result = await startOnBestHost(h.deps, press(), signal());

  assert.equal(result.ok, false);
  assert.match(result.message, /the work changed while the hosts were read/);
  assert.deepEqual([h.agents.length, h.worktrees.length], [0, 0]);
  assert.equal(h.deps.recent.count("srv-remote", 60_000), 0);
});

async function settled(jobs: ReturnType<typeof createStartJobs>, requestId: string) {
  for (;;) {
    const status = jobs.status(requestId);
    if (status.state !== "running") return status;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("one request id starts one agent, however often it arrives", async () => {
  const h = harness();
  const jobs = createStartJobs();
  jobs.start(h.deps, press());
  jobs.start(h.deps, press());
  const status = await settled(jobs, "request-0001");
  jobs.start(h.deps, press());

  assert.equal(status.state, "done");
  assert.equal(h.agents.length, 1);
  assert.deepEqual(jobs.status("request-0002"), { state: "unknown" });
});

test("stopping the plugin cancels a start, which then creates nothing", async () => {
  const h = harness(busy);
  const jobs = createStartJobs();
  jobs.start(h.deps, press());
  jobs.stop();
  const status = await settled(jobs, "request-0001");

  assert.equal(status.state === "done" && status.result.ok, false);
  assert.deepEqual([h.agents.length, h.worktrees.length], [0, 0]);
});

test("a start takes no path and needs a provider and model", () => {
  assert.equal(startRpc.input.safeParse(press()).success, true);
  assert.equal(startRpc.input.safeParse(press({ cwd: "/etc" })).success, false);
  assert.equal(startRpc.input.safeParse(press({ provider: "claude" })).success, false);
  assert.equal(startRpc.input.safeParse(press({ prompt: "  " })).success, false);
});

/** A clock whose waits pass 200 times faster, so that the real limits can be run into. */
const fastClock = { now: systemClock.now, sleep: (ms: number, s?: AbortSignal) => systemClock.sleep(ms / 200, s) };

test("the longest probe deadline fits inside the overview's limit", async () => {
  assert.ok(OVERVIEW_LIMIT_MS > MAX_PROBE_DEADLINE_MS);
  const h = harness({ unreachable: true, probeDeadlineMs: MAX_PROBE_DEADLINE_MS });
  const overview = await readOverview({ ...h.deps, clock: fastClock }, { workspaceId: "wks_panel" }, signal());

  assert.ok(overview.ok, overview.ok ? "" : overview.error);
  assert.match(overview.hosts.find((host) => host.name === "tower")!.reason!, /no reading within 60 s/);
});

test("an overview slower than one request is finished by asking again", async () => {
  const h = harness({ unreachable: true, probeDeadlineMs: 150 });
  const jobs = createOverviewJobs({ waitMs: 20 });
  const input = { requestId: "overview-0001", workspaceId: "wks_panel" };
  const first = await jobs.read(h.deps, input);
  assert.deepEqual(first, { ok: false, error: "still reading the hosts", pending: true });

  let overview = await jobs.read(h.deps, input);
  while (!overview.ok && overview.pending) overview = await jobs.read(h.deps, input);
  assert.ok(overview.ok, overview.ok ? "" : overview.error);
  assert.equal(h.clients.opened, 1, "one read, however often it is asked for");
  // Delivered, so the same id reads again.
  await jobs.read(h.deps, input);
  assert.equal(h.clients.opened, 2);
  jobs.stop();
});

test("an overview nobody comes back for is dropped", async () => {
  const h = harness({ unreachable: true, probeDeadlineMs: 50 });
  const jobs = createOverviewJobs({ waitMs: 1, keepMs: 1 });
  const input = { requestId: "overview-0002", workspaceId: "wks_panel" };
  await jobs.read(h.deps, input);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await jobs.read(h.deps, input);
  assert.equal(h.clients.opened, 2);
  jobs.stop();
});

test("a lookup the daemon never answers ends at the overview's limit", { timeout: 5000 }, async () => {
  const h = harness();
  let answer = (_: object) => {};
  const paseo = {
    ...h.deps.paseo,
    workspaces: { ref: () => ({ refresh: () => new Promise((resolve) => (answer = resolve)) }) },
  } as unknown as PaseoApi;
  const overview = await readOverview({ ...h.deps, paseo }, { workspaceId: "wks_panel" }, signal(), 20);

  assert.deepEqual(overview, { ok: false, error: "reading the hosts took too long" });
  // An answer that comes too late starts no probe.
  answer({ workspaceDirectory: "/home/me/repo" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.clients.opened, 0);
});

test("stopping the plugin ends an overview that is still being read", { timeout: 5000 }, async () => {
  const h = harness({ unreachable: true, probeDeadlineMs: MAX_PROBE_DEADLINE_MS });
  const jobs = createOverviewJobs({ waitMs: 20 });
  const input = { requestId: "overview-0003", workspaceId: "wks_panel" };
  await jobs.read(h.deps, input);
  jobs.stop();

  assert.deepEqual(await jobs.read(h.deps, input), { ok: false, error: "reading the hosts took too long" });
});

test("a secret in the host connection's error does not reach the panel", async () => {
  const h = harness();
  h.deps.paseo.workspaces.ref = () => {
    throw new Error("cannot open tcp://tower:6767?password=hunter2");
  };
  const overview = await readOverview(h.deps, { workspaceId: "wks_panel" }, signal());
  const start = await startOnBestHost(h.deps, press(), signal());

  assert.match(JSON.stringify([overview, start]), /redacted/);
  assert.doesNotMatch(JSON.stringify([overview, start]), /hunter2/);
});

test("a start pushed out by newer ones has no known outcome", async () => {
  const h = harness();
  const jobs = createStartJobs();
  for (let i = 0; i <= 50; i += 1) {
    const requestId = `request-${String(i).padStart(4, "0")}`;
    jobs.start(h.deps, press({ requestId }));
    await settled(jobs, requestId);
  }

  assert.deepEqual(jobs.status("request-0000"), { state: "unknown" });
  assert.equal(jobs.status("request-0001").state, "done");
});

// ---------------------------------------------------------------------------------------------
// A task for a project, from the New task form

const task = (more: object = {}) => {
  const { workspaceId: _, ...rest } = press();
  return { ...rest, projectId: "prj_repo", ...more };
};

test("a project's task on this host gets a new worktree of its checked-out branch", async () => {
  const h = harness();
  const result = await startOnBestHost(h.deps, task({ prompt: "Fix the tests\nand more" }), signal());
  assert.equal(result.ok, true, result.message);
  const [request] = h.localWorktrees;
  assert.equal(request.title, "Fix the tests");
  assert.deepEqual([request.source.kind, request.source.action, request.source.cwd], ["worktree", "branch-off", "/home/me/repo"]);
  assert.equal(request.source.refName, "refs/heads/main");
  assert.deepEqual(h.agents.map((a) => [a.host, a.workspaceId]), [["local", request.workspaceId]]);
  assert.match(result.message, /without uncommitted changes/);
});

test("a project's task goes to a cheaper remote host under its own title", async () => {
  const h = harness(busy);
  const result = await startOnBestHost(h.deps, task(), signal());
  assert.equal(result.agent?.host, "tower", result.message);
  assert.deepEqual([h.localWorktrees.length, h.worktrees.length], [0, 1]);
});

test("a project without a branch, a folder that is no git project and an unknown id start nothing", async () => {
  for (const [options, more, why] of [
    [{ detached: true }, {}, /on no branch/],
    [{}, { projectId: "prj_notes" }, /no git project with that id/],
    [{}, { projectId: "prj_gone" }, /no git project with that id/],
  ] as const) {
    const h = harness(options);
    const result = await startOnBestHost(h.deps, task(more), signal());
    assert.equal(result.ok, false);
    assert.match(result.message, why);
    assert.deepEqual([h.agents.length, h.localWorktrees.length, h.worktrees.length], [0, 0, 0]);
  }
});

test("a pinned host is used though it costs more and is full, and never swapped for another", async () => {
  const pinned = harness({ ...busy, running: { local: 9 } });
  const here = await startOnBestHost(pinned.deps, task({ pin: "srv-local" }), signal());
  assert.equal(here.agent?.isLocal, true, here.message);

  const dirty = harness({ status: " M file.ts\0" });
  const there = await startOnBestHost(dirty.deps, task({ pin: "srv-remote" }), signal());
  assert.equal(there.ok, false);
  assert.match(there.message, /the host you chose does not qualify/);
  assert.deepEqual([dirty.agents.length, dirty.localWorktrees.length], [0, 0]);
});

test("full hosts take nothing from the dashboard, and the overview says why", async () => {
  const options = { running: { local: 2, remote: 2 } };
  const h = harness(options);
  const result = await startOnBestHost(h.deps, task(), signal());
  assert.equal(result.ok, false);
  assert.match(result.message, /the limit for 8 CPUs is 2/);

  const { overview, row } = await overviewOf(options);
  assert.equal(overview.pickedId, null);
  assert.deepEqual([row("tower").running, row("tower").limit], [2, 2]);
  assert.match(row("desk").reason!, /2 agent\(s\) running/);
});

test("a host without the task's provider is passed over", async () => {
  const h = harness({ ...busy, remoteProvider: "codex" });
  const result = await startOnBestHost(h.deps, task(), signal());
  assert.equal(result.agent?.isLocal, true, result.message);
  assert.match(result.message, /"claude" is not set up there/);
});

test("a large task counts for more than a small one afterwards", async () => {
  for (const [size, weight] of [["small", 0.5], ["large", 3]] as const) {
    const h = harness();
    assert.equal((await startOnBestHost(h.deps, task({ size }), signal())).ok, true);
    assert.equal(h.deps.recent.weight("srv-local", 60_000), weight);
  }
});

test("a start takes a workspace or a project, never both or neither", () => {
  assert.equal(startRpc.input.safeParse(task()).success, true);
  assert.equal(startRpc.input.safeParse(press({ projectId: "prj_repo" })).success, false);
  assert.equal(startRpc.input.safeParse(task({ projectId: undefined })).success, false);
});

test("the starts are listed newest first, with their outcome once they have one", async () => {
  const h = harness();
  const jobs = createStartJobs();
  jobs.start(h.deps, task({ prompt: "x".repeat(80) }));
  await settled(jobs, "request-0001");
  jobs.start(h.deps, press({ requestId: "request-0002" }));
  const [second, first] = jobs.list(systemClock);
  assert.deepEqual([second!.requestId, second!.workspaceId, second!.result], ["request-0002", "wks_panel", null]);
  assert.deepEqual([first!.projectId, first!.title.length, first!.result!.ok], ["prj_repo", 60, true]);
  await settled(jobs, "request-0002");
});

test("a project below the top of its repository stays on this host, and the overview says why", async () => {
  const h = harness({ ...busy, prefix: "packages/api/" });
  const overview = await readOverview(h.deps, { projectId: "prj_repo" }, signal());
  assert.ok(overview.ok);
  assert.equal(overview.pickedId, "srv-local");
  assert.match(overview.hosts.find((host) => host.name === "tower")!.reason!, /directory inside its repository/);
  assert.equal((await startOnBestHost(h.deps, task(), signal())).agent?.isLocal, true);
});

test("the overview does not promise a start from a checkout on no branch", async () => {
  const overview = await readOverview(harness({ detached: true }).deps, { projectId: "prj_repo" }, signal());
  assert.ok(overview.ok);
  assert.equal(overview.pickedId, null);
  assert.match(overview.hosts.find((host) => host.isLocal)!.reason!, /on no branch/);
});

test("choosing one host still shows why another cannot take the task, and a start asks only the chosen one", async () => {
  const h = harness({ running: { remote: 2 } });
  const overview = await readOverview(h.deps, { projectId: "prj_repo", pin: "srv-local" }, signal());
  assert.ok(overview.ok);
  assert.match(overview.hosts.find((host) => host.name === "tower")!.reason!, /limit for 8 CPUs is 2/);
  const { opened } = h.clients;
  assert.equal((await startOnBestHost(h.deps, task({ pin: "srv-local" }), signal())).ok, true);
  assert.equal(h.clients.opened, opened);
});

test("starts sent together stay within the limit", async () => {
  const h = harness({ remotes: [] });
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => startOnBestHost(h.deps, task(), signal())));
  assert.equal(results.filter((result) => result.ok).length, 2, "8 CPUs take two agents");
  assert.equal(h.agents.length, 2);
});

test("a start that failed may be sent again under its id", async () => {
  const options: Options = { running: { local: 2 }, remotes: [] };
  const h = harness(options);
  const jobs = createStartJobs();
  jobs.start(h.deps, task());
  const first = await settled(jobs, "request-0001");
  assert.equal(first.state === "done" && first.result.ok, false);
  Object.assign(h.deps.paseo, { agents: running(0) });
  jobs.start(h.deps, task());
  const second = await settled(jobs, "request-0001");
  assert.equal(second.state === "done" && second.result.ok, true);
  assert.equal(h.agents.length, 1);
});

test("a large task's own load is in the cost shown", async () => {
  const about = { projectId: "prj_repo" };
  const cost = async (size: "normal" | "large") => {
    const overview = await readOverview(harness().deps, { ...about, size }, signal());
    assert.ok(overview.ok);
    return overview.hosts.find((host) => host.name === "tower")!.cost!;
  };
  assert.equal((await cost("large")) - (await cost("normal")), (2 * 2) / 8);
});
