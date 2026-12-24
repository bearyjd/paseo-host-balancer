// Several remote hosts at once, a cancel at every step of a start, and a plugin restart in the
// middle of one: the real choosing, placing, recording and recovery code against fake hosts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { ensureProbeWorkspace, runRemoteCommand } from "../server/load.ts";
import { startOnBestHost } from "../server/panel.ts";
import { createPickHostTool, type PickDeps, type PickResult } from "../server/pick-host.ts";
import { LONGEST_START_MS } from "../server/place.ts";
import { createRecentPlacements } from "../server/recent.ts";
import { createStartRecords } from "../server/records.ts";
import { createRecovery } from "../server/recover.ts";
import { createSettingsSchema } from "../shared/settings.ts";
import type { PaseoApi } from "../shared/types.ts";
import { controlledClock } from "./clock.ts";

const HEAD = "a".repeat(40);
const REPO = "https://example.com/owner/repo.git";

const roots: string[] = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

interface HostSpec {
  load1?: number;
  availableMb?: number;
  status?: string;
  version?: string;
  unmapped?: boolean;
  /** How the host goes wrong: while it is read, or in the fetch of a preparation. */
  broken?: "refused" | "silent" | "garbled" | "fetch";
}

interface Workspace {
  id: string;
  workspaceDirectory: string;
  metadata?: Record<string, unknown>;
}

interface Agent {
  id: string;
  workspaceId: string;
  status: string;
  archivedAt?: string;
  pendingPermissions: object[];
}

const never = () => new Promise<never>(() => {});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Waits, not for ever, so that a broken step fails the test instead of hanging the run. */
async function until(reached: () => boolean) {
  for (let i = 0; i < 1000 && !reached(); i += 1) await wait(1);
  assert.ok(reached(), "never reached");
}
const loadLines = ({ load1 = 0, availableMb = 8000 }: HostSpec) => [
  "HB1 cpus 8",
  `HB1 load1 ${load1}`,
  `HB1 MemTotal ${16000 * 1024}`,
  `HB1 MemAvailable ${availableMb * 1024}`,
  "HB1 SwapTotal 0",
  "HB1 SwapFree 0",
];

interface Options {
  local?: HostSpec;
  probeDeadlineMs?: number;
  /** Runs at every point a call reaches. */
  at?: (point: string) => unknown;
}

/** The local host "desk" and the remote hosts named by label, each with its own state. */
function fleet(specs: Record<string, HostSpec>, options: Options = {}) {
  const log: string[] = [];
  /** What a host was asked to create after the cancel. */
  const late: string[] = [];
  const terminals = { made: 0, killed: 0 };
  const clients = { opened: 0, disposed: 0 };
  const controller = new AbortController();
  const clock = controlledClock();
  /** While true every call to a host fails, as when the plugin's connections close. */
  const state = { down: false };
  const hosts = new Map(
    Object.entries(specs).map(([label, spec]) => [
      `srv-${label}`,
      { label, spec, workspaces: new Map<string, Workspace>(), agents: new Map<string, Agent>() },
    ]),
  );
  const localAgents = new Map<string, Agent>();

  const at = async (point: string) => {
    log.push(point);
    await options.at?.(point);
    if (state.down) throw new Error("connection closed");
  };
  const asked = (kind: string) => {
    if (controller.signal.aborted) late.push(kind);
  };

  const createAgent = (agents: Map<string, Agent>, workspaceId: string) => async (request: any) => {
    asked("agent");
    await at("creating agent");
    agents.set(request.agentId, { id: request.agentId, workspaceId, status: "running", pendingPermissions: [] });
    await at("agent");
    return { id: request.agentId, workspaceId };
  };

  const agentRef = (agents: Map<string, Agent>) => (id: string) => ({
    refresh: async () => {
      await at("find agent");
      const agent = agents.get(id);
      return agent ? { agent } : null;
    },
    archive: async () => {
      await at("archive agent");
      agents.get(id)!.archivedAt = "now";
      return { archivedAt: "now" };
    },
  });

  const page = <T>(entries: T[]) => ({ entries, pageInfo: { hasMore: false, nextCursor: null } });

  const remoteApi = (serverId: string) => {
    const host = hosts.get(serverId)!;
    return {
      dispose: async () => {
        clients.disposed += 1;
        await at("dispose");
      },
      agents: {
        ref: agentRef(host.agents),
        list: async (options: any) => {
          await at("list agents");
          const listed = [...host.agents.values()].filter((a) => options.filter?.includeArchived || !a.archivedAt);
          return page(listed.map((agent) => ({ agent })));
        },
      },
      workspaces: {
        list: async () => {
          await at("list");
          return page([...host.workspaces.values()]);
        },
        create: async (request: any) => {
          const kind = request.source.kind === "worktree" ? "worktree" : "probe";
          const id: string = request.workspaceId ?? "probe";
          asked(kind);
          await at(`creating ${kind}`);
          const directory = `/trees/${request.source.worktreeSlug ?? "probe"}`;
          host.workspaces.set(id, { id, workspaceDirectory: directory, metadata: request.metadata });
          await at(kind);
          return { id, agents: { create: createAgent(host.agents, id) }, setBaseBranch: async ({ baseRef }: { baseRef: string }) => ({ baseRef }) };
        },
        archive: async (id: string, ...rest: unknown[]) => {
          assert.deepEqual(rest, [], "an archive is never forced");
          await at("archive");
          host.workspaces.delete(id);
          for (const agent of host.agents.values()) if (agent.workspaceId === id) agent.archivedAt = "now";
          return { archivedAt: "now", error: null };
        },
      },
      terminals: {
        // The plugin's own have exited by the time of a later run, whether or not a kill arrived.
        list: async () => {
          await at("list terminals");
          return { entries: [] };
        },
        create: async (request: any) => {
          // The terminal that deletes the base branch is cleanup, so it may follow a cancel.
          if (!request.args[1].includes("update-ref --no-deref -d")) asked("terminal");
          terminals.made += 1;
          await at("terminal");
          const script: string = request.args[1];
          const marker = /HB-END-[0-9a-f]+/.exec(script)![0];
          const { broken } = host.spec;
          const lines = script.includes("HB1 cpus")
            ? broken === "garbled"
              ? ["nonsense"]
              : loadLines(host.spec)
            : script.includes("HB-ORIGIN")
              ? [`HB-ORIGIN ${REPO}`, "HB-PREFIX", "HB-SEED no"]
              : script.includes("rev-parse HEAD")
              ? [HEAD]
              : [];
          const exit = broken === "fetch" && script.includes("git fetch") ? 1 : 0;
          return {
            capture: async () => {
              await at("capture");
              if (broken === "silent") return never();
              return { lines: [...lines, "", `${marker} ${exit} .`] };
            },
            kill: async () => {
              terminals.killed += 1;
              await at("kill");
            },
          };
        },
      },
    };
  };

  const paseo = {
    hosts: {
      list: async () => {
        await at("hosts");
        return {
          self: { serverId: "srv-local", label: "desk" },
          hosts: [...hosts].map(([serverId, { label, spec }]) => ({
            registrationId: `reg-${label}`,
            serverId,
            label,
            status: spec.status ?? "online",
            version: spec.version ?? "0.22.1",
          })),
        };
      },
      client: async (serverId: string) => {
        await at("connect");
        if (hosts.get(serverId)!.spec.broken === "refused") throw new Error("no route to host");
        clients.opened += 1;
        return remoteApi(serverId);
      },
    },
    agents: { ref: agentRef(localAgents) },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => ({ workspaceDirectory: "/home/me/repo" }),
        agents: { create: createAgent(localAgents, id) },
      }),
    },
  } as unknown as PaseoApi;

  const git = (args: string[]) => {
    const command = args.slice(args.indexOf("--no-optional-locks") + 1).join(" ");
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    if (command === "rev-parse --is-inside-work-tree") return ok("true\n");
    if (command.startsWith("status")) return ok("");
    if (command.includes("ls-tree")) return ok("");
    if (command === "symbolic-ref -q HEAD") return ok("refs/heads/main\n");
    if (command.startsWith("rev-parse --verify")) return ok(`${HEAD}\n`);
    if (command.endsWith("branch.main.remote")) return ok("origin\0");
    if (command.endsWith("branch.main.merge")) return ok("refs/heads/main\0");
    if (command.endsWith("remote.origin.url")) return ok(`${REPO}\0`);
    if (command.startsWith("ls-remote")) return ok(`${HEAD}\trefs/heads/main\n`);
    return { exitCode: 1, stdout: "", stderr: "" };
  };

  const directory = mkdtempSync(join(tmpdir(), "hb-fleet-"));
  roots.push(directory);
  const records = createStartRecords(directory);
  const mapped = Object.entries(specs).filter(([, spec]) => !spec.unmapped);
  const projects = { [REPO]: Object.fromEntries(mapped.map(([label]) => [label, { path: "/srv/mapped/repo" }])) };
  const tuning = options.probeDeadlineMs ? { probeDeadlineMs: options.probeDeadlineMs } : {};
  const values = createSettingsSchema().parse({ projects, tuning });
  const deps: PickDeps = {
    records,
    settings: { read: async () => ({ status: "ready", revision: "r", values }) },
    recent: createRecentPlacements(clock),
    clock,
    run: async (command, args) =>
      command === "git"
        ? git([...args])
        : { exitCode: 0, stdout: loadLines(options.local ?? {}).join("\n"), stderr: "" },
    remote: runRemoteCommand,
    probeWorkspace: ensureProbeWorkspace,
  };
  const tool = createPickHostTool(deps);

  /** One start, by the agent tool or by the panel's button. */
  const start = async (via: "tool" | "panel") => {
    if (via === "panel") {
      const input = { requestId: "request-0001", workspaceId: "wks_panel", prompt: "task", provider: "claude/small" };
      const result = await startOnBestHost({ ...deps, paseo }, input, controller.signal);
      return { ok: result.ok, text: result.message, result: null };
    }
    const output = await tool.execute(
      {},
      {
        agent: { id: "caller", cwd: "/home/me/repo", workspaceId: "wks_caller" } as never,
        paseo,
        notifications: {} as never,
        signal: controller.signal,
      },
    );
    const result = output.structuredContent as PickResult;
    return { ok: result.ok, text: output.text!, result };
  };

  /** A later run of the plugin, reading the same records, late enough for every start to be over. */
  const restart = () => {
    state.down = false;
    clock.advance(LONGEST_START_MS);
    return createRecovery({ records: createStartRecords(directory), clock }).start(paseo);
  };

  const host = (label: string) => hosts.get(`srv-${label}`)!;
  const worktrees = () =>
    [...hosts.values()].flatMap((h) => [...h.workspaces.keys()].filter((id) => id !== "probe").map(() => h.label));
  const liveAgents = () =>
    [localAgents, ...[...hosts.values()].map((h) => h.agents)].flatMap((agents) =>
      [...agents.values()].filter((agent) => !agent.archivedAt),
    );
  const recent = () => ["srv-local", ...hosts.keys()].map((id) => deps.recent.count(id, 60_000));

  return { start, restart, clock, paseo, state, log, late, terminals, clients, controller, records, host, worktrees, liveAgents, recent };
}

const busy: Options = { local: { load1: 24 } };
/** "cedar" is the cheapest, and is neither first in the listing nor first by name. */
const three = (cedar: HostSpec = {}) => ({ anvil: { load1: 4 }, cedar, birch: { load1: 2 } });

test("of several remote hosts the cheapest wins, and only it gets a worktree", async () => {
  for (const via of ["tool", "panel"] as const) {
    const h = fleet(three(), busy);
    const { ok, text } = await h.start(via);

    assert.equal(ok, true, text);
    assert.match(text, /"cedar"|on cedar/);
    assert.deepEqual(h.worktrees(), ["cedar"], via);
    assert.equal(h.clients.opened, h.clients.disposed);
  }
});

test("a remote host that fails does not spoil the others", async () => {
  const cases: [HostSpec["broken"], RegExp][] = [
    ["refused", /cedar \(no load reading: no route to host \(while connecting\)\)/],
    ["silent", /cedar \(no load reading: no reading within 0\.3 s/],
    ["garbled", /cedar \(no load reading: load output is missing cpus/],
  ];
  for (const [broken, why] of cases) {
    const h = fleet(three({ broken }), { ...busy, probeDeadlineMs: 300 });
    const { ok, text } = await h.start("tool");

    assert.equal(ok, true, text);
    assert.match(text, /Picked "birch"/, broken);
    assert.match(text, why);
    assert.deepEqual(h.worktrees(), ["birch"], broken);
    assert.equal(h.clients.opened, h.clients.disposed, broken);
  }
});

test("when the chosen host fails in preparation, no other host is used", async () => {
  const h = fleet(three({ broken: "fetch" }), busy);
  const { ok, text } = await h.start("tool");

  assert.equal(ok, false);
  assert.match(text, /"cedar" was picked, and pick_host does not try another host/);
  assert.deepEqual(h.worktrees(), []);
});

test("when every host is refused, every one is named with its reason", async () => {
  const specs: Record<string, HostSpec> = {
    anvil: { status: "offline" },
    birch: { version: "0.21.5" },
    cedar: { broken: "refused" },
    dune: { availableMb: 200 },
    elm: { unmapped: true },
  };
  for (const via of ["tool", "panel"] as const) {
    const h = fleet(specs, { local: { availableMb: 100 } });
    const { ok, text } = await h.start(via);

    assert.equal(ok, false);
    assert.match(text, /no host qualifies/);
    for (const why of [
      /desk \(100 MB available/,
      /anvil \(the host is offline\)/,
      /birch \(its Paseo daemon is 0\.21\.5/,
      /cedar \(no load reading: no route to host/,
      /dune \(200 MB available/,
      /elm \(the project map has no path/,
    ]) {
      assert.match(text, why, via);
    }
    assert.deepEqual([h.worktrees(), h.liveAgents()], [[], []]);
  }
});

test("a cancel at any step of a start leaves no worktree, agent, terminal, client or record", async () => {
  // The panel's button also creates the agent, on a remote host or on the local one.
  const cases: ["tool" | "panel", Options, string[]][] = [
    ["tool", busy, ["probe", "worktree", "terminal"]],
    ["panel", busy, ["probe", "worktree", "terminal", "agent"]],
    ["panel", {}, ["agent"]],
  ];
  for (const [via, options, creations] of cases) {
    const clean = fleet(three(), options);
    assert.equal((await clean.start(via)).ok, true);
    for (const point of creations) assert.ok(clean.log.includes(point), `${via} never reached ${point}`);

    for (let stop = 0; stop < clean.log.length; stop += 1) {
      let seen = 0;
      const h: ReturnType<typeof fleet> = fleet(three(), {
        ...options,
        at: () => {
          if (seen++ === stop) h.controller.abort(new Error("stop"));
        },
      });
      const { ok } = await h.start(via);
      await wait(10);
      const where = `${via}, cancelled at point ${stop} (${clean.log[stop]})`;
      assert.deepEqual(h.late, [], where);
      assert.equal(h.terminals.killed, h.terminals.made, where);
      assert.equal(h.clients.disposed, h.clients.opened, where);
      assert.deepEqual(h.records.list(), [], where);
      if (ok) {
        // Only a cancel that arrives after the last check may still succeed.
        assert.equal(clean.log[stop], "dispose", where);
      } else {
        assert.deepEqual([h.worktrees(), h.liveAgents()], [[], []], where);
        assert.deepEqual(h.recent(), [0, 0, 0, 0], where);
      }
    }
  }
});

test("after a restart in the middle of a start, the next run archives only what never got to an agent", async () => {
  for (const via of ["tool", "panel"] as const) {
    const clean = fleet(three(), busy);
    await clean.start(via);
    const first = clean.log.indexOf("creating worktree");
    assert.ok(first > 0);
    let withAgent = 0;

    for (let stop = first; stop < clean.log.length; stop += 1) {
      let seen = 0;
      const h: ReturnType<typeof fleet> = fleet(three(), {
        ...busy,
        at: () => {
          if (seen++ === stop) h.state.down = true;
        },
      });
      const users = { id: "wks_user", workspaceDirectory: "/home/me/project" };
      h.host("cedar").workspaces.set(users.id, users);
      const { ok } = await h.start(via);
      const where = `${via}, restarted at point ${stop} (${clean.log[stop]})`;
      const made = () => h.worktrees().length - 1;
      const untouched = () => {
        assert.ok(h.host("cedar").workspaces.has("probe"), where);
        assert.ok(h.host("cedar").workspaces.has(users.id), where);
      };

      if (ok) {
        // Handed over before the connections closed: it stays.
        assert.deepEqual(h.records.list(), [], where);
        await h.restart();
        assert.equal(made(), 1, where);
        untouched();
        continue;
      }
      assert.equal(h.records.list().length, 1, where);
      const [left] = h.records.list();
      await h.restart();
      if (left!.agentId) {
        // The start reached its agent, which the host may or may not have made.
        withAgent += 1;
        assert.deepEqual([made(), h.records.list()], [1, [left]], where);
        const [agent] = h.liveAgents();
        if (agent) {
          for (const status of ["running", "idle", "closed"]) {
            agent.status = status;
            await h.restart();
            assert.deepEqual([made(), agent.archivedAt, h.records.list().length], [1, undefined, 1], where);
          }
          agent.archivedAt = "now";
          await h.restart();
          assert.deepEqual([made(), h.records.list()], [1, [left]], where);
        }
        // The user archives the workspace, and the next run drops the record.
        h.host(left!.serverId.slice("srv-".length)).workspaces.delete(left!.workspaceId);
        await h.restart();
      }
      assert.deepEqual([made(), h.liveAgents(), h.records.list()], [0, [], []], where);
      untouched();
    }
    assert.equal(withAgent > 0, via === "panel");
  }
});

test("a start the old run completes while the next run waits for it to age is left alone", async () => {
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  const h = fleet(three(), { ...busy, at: (point) => (point === "worktree" ? held : undefined) });
  // Held: the start in flight has deadlines of its own, which must not pass.
  h.clock.held = true;
  const starting = h.start("tool");
  await until(() => h.log.includes("worktree"));

  const recovering = createRecovery({ records: h.records, clock: h.clock }).start(h.paseo);
  try {
    await wait(10);
    answer();
    assert.equal((await starting).ok, true);
    h.clock.advance(LONGEST_START_MS);
    await recovering;
  } finally {
    // Also after a failure, or the start in flight would keep the run alive.
    answer();
  }

  assert.deepEqual(h.worktrees(), ["cedar"]);
  assert.ok(!h.log.includes("archive"));
});

test("after a restart, a host that cannot be reached does not stop another host being cleaned up", async () => {
  const h: ReturnType<typeof fleet> = fleet(three(), {
    ...busy,
    at: (point) => {
      if (point === "worktree") h.state.down = true;
    },
  });
  await h.start("tool");
  h.state.down = false;
  h.host("cedar").spec.load1 = 30;
  await h.start("tool");
  assert.deepEqual(h.worktrees().sort(), ["birch", "cedar"]);

  // The host of the record that the next run reads first, so that the other one comes after it.
  const [first] = h.records.list();
  const label = first!.serverId.slice("srv-".length);
  h.host(label).spec.broken = "refused";
  await h.restart();
  assert.deepEqual(h.worktrees(), [label]);
  assert.deepEqual(h.records.list(), [first]);
});
