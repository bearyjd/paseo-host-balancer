// The pick_host tool end to end against fake hosts: the real probe, choice and placement code,
// with only the daemon API, git and the local shell replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ensureProbeWorkspace, runRemoteCommand } from "../server/load.ts";
import {
  createPickHostTool,
  createReleaseHostTool,
  LIST_HOSTS_TIMEOUT_MS,
  type PickDeps,
  type PickResult,
} from "../server/pick-host.ts";
import { INSTRUCTIONS } from "../server/automatic.ts";
import { createRecentPlacements } from "../server/recent.ts";
import { createRecovery } from "../server/recover.ts";
import { systemClock } from "../server/system.ts";
import { createSettingsSchema } from "../shared/settings.ts";
import type { PaseoApi, StartRecord } from "../shared/types.ts";

const HEAD = "a".repeat(40);
const REPO = "https://example.com/owner/repo.git";
const MAPPED = "/srv/mapped/repo";

interface Load {
  load1?: number;
  availableMb?: number;
}

const loadLines = ({ load1 = 0, availableMb = 8000 }: Load) => [
  "HB1 cpus 8",
  `HB1 load1 ${load1}`,
  `HB1 MemTotal ${16000 * 1024}`,
  `HB1 MemAvailable ${availableMb * 1024}`,
  "HB1 SwapTotal 0",
  "HB1 SwapFree 0",
];

interface Options {
  remotes?: { serverId: string | null; label: string | null; status?: string; version?: string | undefined }[];
  local?: Load;
  remote?: Load;
  tuning?: object;
  projects?: object;
  /** `git status --porcelain -z` output. */
  status?: string;
  detached?: boolean;
  unpushed?: boolean;
  /** What git reports from its second look on. */
  later?: { status?: string; head?: string };
  /** The host archives but cannot remove the directory. */
  leftBehind?: boolean;
  /** The host refuses to archive, with this warning. */
  blocked?: string;
  /** The mapped checkout's origin. */
  origin?: string;
  /** paseo.json at HEAD. */
  paseoJson?: string;
  /** Commit the new worktree reports. */
  worktreeHead?: string;
  invalidSettings?: boolean;
  /** Stands in for the listing's own limit, so that a test need not wait for it. */
  listLimitMs?: number;
  /** Runs at every point a call reaches. May delay, throw or abort. */
  at?: (point: string) => unknown;
  /** Agents running on this host, the caller included. */
  running?: number;
}

const never = () => new Promise<never>(() => {});
const after = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function harness(options: Options = {}) {
  const log: string[] = [];
  const scripts: string[] = [];
  const clients = { opened: 0, disposed: 0 };
  /** Everything that was created, and whether the call was already cancelled. */
  const created: { kind: string; late: boolean; source?: any; cwd?: string }[] = [];
  const workspaces = new Map<string, { id: string; title?: string; workspaceDirectory: string; metadata?: object }>();
  const controller = new AbortController();
  const records = new Map<string, StartRecord>();
  const at = async (point: string) => {
    log.push(point);
    await options.at?.(point);
  };

  const remoteApi = (serverId: string) => ({
    dispose: async () => {
      clients.disposed += 1;
      await at(`dispose ${serverId}`);
    },
    workspaces: {
      list: async () => {
        await at("list");
        return { entries: [...workspaces.values()], pageInfo: { hasMore: false, nextCursor: null } };
      },
      create: async (request: any) => {
        const kind = request.source.kind === "worktree" ? "worktree" : "probe";
        created.push({ kind, late: controller.signal.aborted, source: request.source });
        const id = request.workspaceId ?? `probe-${serverId}`;
        const directory = request.source.worktreeSlug ?? "probe";
        workspaces.set(id, { id, title: request.title, workspaceDirectory: `/trees/${directory}`, metadata: request.metadata });
        await at(kind);
        return { id, setBaseBranch: async ({ baseRef }: { baseRef: string }) => ({ baseRef }) };
      },
      archive: async (id: string, ...rest: unknown[]) => {
        await at(`archive`);
        assert.deepEqual(rest, [], "an archive is never forced");
        if (options.blocked) {
          return { archivedAt: null, error: options.blocked, warnings: [{ message: options.blocked }] };
        }
        workspaces.delete(id);
        const left = options.leftBehind ? { directoryLeftBehind: { path: "/trees/x", reason: "busy" } } : {};
        return { archivedAt: "now", error: null, ...left };
      },
    },
    terminals: {
      create: async (request: any) => {
        // The terminal that deletes the base branch is cleanup, so it may follow a cancel.
        const drop = request.args[1].includes("update-ref --no-deref -d");
        created.push({ kind: "terminal", late: !drop && controller.signal.aborted, cwd: request.cwd });
        await at("terminal");
        const script: string = request.args[1];
        scripts.push(script);
        const marker = /HB-END-[0-9a-f]+/.exec(script)![0];
        const lines = script.includes("HB1 cpus")
          ? loadLines(options.remote ?? {})
          : script.includes("HB-ORIGIN")
            ? [`HB-ORIGIN ${options.origin ?? REPO}`, "HB-PREFIX", "HB-SEED no"]
            : script.includes("rev-parse")
            ? [options.worktreeHead ?? HEAD]
            : [];
        return {
          capture: async () => {
            await at("capture");
            return { lines: [...lines, "", `${marker} 0 .`] };
          },
          kill: async () => {
            await at("kill");
          },
        };
      },
    },
  });

  const remotes = options.remotes ?? [{ serverId: "srv-remote", label: "tower" }];
  const paseo = {
    agents: {
      list: async () => ({
        entries: Array.from({ length: options.running ?? 1 }, () => ({ agent: { status: "running" } })),
        pageInfo: { hasMore: false },
      }),
    },
    hosts: {
      list: async () => {
        await at("hosts");
        return {
          self: { serverId: "srv-local", label: "desk" },
          hosts: remotes.map((host, i) => ({ registrationId: `reg-${i}`, status: "online", version: "0.22.1", ...host })),
        };
      },
      client: async (serverId: string) => {
        clients.opened += 1;
        await at(`connect ${serverId}`);
        return remoteApi(serverId);
      },
    },
    dispose: async () => assert.fail("the daemon API must never be disposed"),
  } as unknown as PaseoApi;

  let looks = 0;
  const git = (args: string[]) => {
    const command = args.slice(args.indexOf("--no-optional-locks") + 1).join(" ");
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    const no = { exitCode: 1, stdout: "", stderr: "" };
    if (command === "rev-parse --is-inside-work-tree") {
      looks += 1;
      return ok("true\n");
    }
    const later = looks > 1 ? options.later : undefined;
    const head = later?.head ?? HEAD;
    if (command.startsWith("status")) return ok(later?.status ?? options.status ?? "");
    if (command === "symbolic-ref -q HEAD") return options.detached ? no : ok("refs/heads/main\n");
    if (command.startsWith("rev-parse --verify")) return ok(`${head}\n`);
    if (command.endsWith("branch.main.remote")) return ok("origin\0");
    if (command.endsWith("branch.main.merge")) return ok("refs/heads/main\0");
    if (command.endsWith("remote.origin.url")) return ok(`${REPO}\0`);
    if (command.includes("ls-tree")) return ok(options.paseoJson ? `100644 blob ${"c".repeat(40)}\tpaseo.json\0` : "");
    if (command.includes("cat-file")) return ok(options.paseoJson ?? "");
    if (command.startsWith("ls-remote")) {
      return ok(`${options.unpushed ? "b".repeat(40) : head}\trefs/heads/main\n`);
    }
    return no;
  };

  const settingsSchema = createSettingsSchema();
  const lines: string[] = [];
  const deps: PickDeps = {
    records: {
      save: (record) => void records.set(record.nonce, record),
      remove: (nonce) => void records.delete(nonce),
      list: () => [...records.values()],
    },
    settings: {
      read: async () => {
        await at("settings");
        if (options.invalidSettings) return { status: "invalid", revision: "r", error: "bad value" };
        const values = settingsSchema.parse({
          projects: options.projects ?? { [REPO]: { tower: { path: MAPPED } } },
          tuning: options.tuning ?? {},
        });
        return { status: "ready", revision: "r", values };
      },
    },
    recent: createRecentPlacements(systemClock),
    clock: {
      now: systemClock.now,
      sleep: (ms, signal) =>
        systemClock.sleep(ms === LIST_HOSTS_TIMEOUT_MS ? (options.listLimitMs ?? ms) : ms, signal),
    },
    run: async (command, args) => {
      if (command === "git") return git([...args]);
      await at("local load");
      return { exitCode: 0, stdout: loadLines(options.local ?? {}).join("\n"), stderr: "" };
    },
    remote: runRemoteCommand,
    probeWorkspace: ensureProbeWorkspace,
    log: (line) => lines.push(line),
  };
  const tool = createPickHostTool(deps);

  const call = async (input: object = {}, signal: AbortSignal = controller.signal) => {
    const output = await tool.execute(input, {
      agent: { id: "caller", cwd: "/home/me/repo", workspaceId: "wks_caller" } as never,
      paseo,
      notifications: {} as never,
      signal,
    });
    return { output, result: output.structuredContent as PickResult, text: output.text! };
  };

  const releaseTool = createReleaseHostTool(deps);
  const release = async (input: object, agentId = "caller") => {
    const output = await releaseTool.execute(input, {
      agent: { id: agentId, cwd: "/home/me/repo", workspaceId: "wks_caller" } as never,
      paseo,
      notifications: {} as never,
      signal: controller.signal,
    });
    return { output, text: output.text! };
  };

  const made = (kind: string) => created.filter((item) => item.kind === kind);
  const worktreesLeft = () => [...workspaces.keys()].filter((id) => !id.startsWith("probe-"));
  return { call, release, records, paseo, scripts, controller, log, lines, clients, created, made, workspaces, worktreesLeft, deps };
}

/** A remote host that is clearly cheaper than the local one. */
const busyLocal: Options = { local: { load1: 24 } };

const skippedCodes = (result: PickResult) => result.choice!.excluded.map((e) => [e.host, e.code]);

test("a remote pick prepares a worktree and returns where to call create_agent", async () => {
  const h = harness(busyLocal);
  const { output, result, text } = await h.call();

  assert.equal(output.isError, false);
  assert.equal(result.ok, true);
  assert.equal(result.target!.serverId, "srv-remote");
  const id = result.target!.workspaceId!;
  assert.partialDeepStrictEqual(output.structuredContent, { serverId: "srv-remote", workspaceId: id });
  assert.deepEqual(h.worktreesLeft(), [id]);
  assert.match(text, /Picked "tower"/);
  assert.match(text, /cheaper than the local host/);
  assert.ok(text.includes(`create_agent with {"serverId":"srv-remote","workspaceId":"${id}"`), text);
  assert.ok(text.includes("settings.modeId"));
  assert.equal(h.clients.opened, h.clients.disposed);
  assert.equal(h.made("probe").length, 1);
  assert.equal(h.made("worktree").length, 1);
  assert.match(h.lines.find((line) => line.startsWith("pick_host"))!, /pick_host ok=true .*chosen=tower choiceMs=\d+/);
});

test("the second call reuses the probe workspace", async () => {
  const h = harness(busyLocal);
  await h.call();
  await h.call();
  assert.equal(h.made("probe").length, 1);
});

test("a local pick returns the caller's own workspace and creates nothing", async () => {
  const h = harness();
  const { result, text } = await h.call();

  assert.equal(result.ok, true);
  assert.deepEqual(result.target, { serverId: "srv-local", workspaceId: "wks_caller" });
  assert.equal(h.made("worktree").length, 0);
  assert.ok(text.includes('create_agent with {"workspaceId":"wks_caller"'), text);
  assert.equal(h.deps.recent.count("srv-local", 60_000), 1);
});

test("a dry run names the choice, creates no worktree and records nothing", async () => {
  const h = harness(busyLocal);
  for (let i = 0; i < 3; i += 1) {
    const { result, text } = await h.call({ dryRun: true });
    assert.equal(result.ok, true);
    assert.equal(result.target, null);
    assert.equal(result.placement, null);
    assert.match(text, /Dry run: would pick "tower"/);
  }
  assert.equal(h.made("worktree").length, 0);
  assert.equal(h.deps.recent.count("srv-remote", 60_000), 0);
  assert.equal(h.clients.opened, h.clients.disposed);
});

test("hosts are addressed by serverId, and a label shared by two hosts is refused", async () => {
  const h = harness({
    ...busyLocal,
    remotes: [
      { serverId: "srv-a", label: "tower" },
      { serverId: "srv-b", label: "tower" },
    ],
  });
  const { result, text } = await h.call();

  assert.equal(result.target!.serverId, "srv-local");
  assert.deepEqual(skippedCodes(result), [
    ["tower", "ambiguous-label"],
    ["tower", "ambiguous-label"],
  ]);
  assert.match(text, /belongs to more than one host/);
  assert.equal(h.clients.opened, 0);
});

test("a dirty tree, an unpushed commit and a detached HEAD each refuse the remote host", async () => {
  const cases: [Options, RegExp][] = [
    [{ status: " M file\0" }, /uncommitted changes/],
    [{ status: "?? new\0" }, /untracked files/],
    [{ unpushed: true }, /HEAD could not be shown to be on the upstream branch/],
    [{ detached: true }, /HEAD is not on a branch/],
  ];
  for (const [options, why] of cases) {
    const h = harness({ ...busyLocal, ...options });
    const { result, text } = await h.call();
    assert.deepEqual(skippedCodes(result), [["tower", "git-unsafe"]]);
    assert.equal(result.target!.serverId, "srv-local");
    assert.match(text, why);
    assert.match(text, /Skipped tower/);
    assert.equal(h.clients.opened, 0, "no connection to a refused host");
  }
});

test("a repo missing from the map refuses the remote host", async () => {
  const h = harness({ ...busyLocal, projects: {} });
  const { result, text } = await h.call();
  assert.deepEqual(skippedCodes(result), [["tower", "not-mapped"]]);
  assert.match(text, /Skipped tower \(the project map has no path/);
  assert.equal(h.created.length, 0);
});

test("a needed tool excludes the local and the remote host alike", async () => {
  const projects = (local: string[], remote: string[]) => ({
    [REPO]: { desk: { path: "/home/me/repo", tools: local }, tower: { path: MAPPED, tools: remote } },
  });
  const there = harness({ projects: projects([], ["docker"]) });
  const first = await there.call({ needs: ["docker"] });
  assert.equal(first.result.target!.serverId, "srv-remote");
  assert.deepEqual(skippedCodes(first.result), [["desk", "missing-tools"]]);

  const here = harness({ ...busyLocal, projects: projects(["docker"], []) });
  const second = await here.call({ needs: ["docker"] });
  assert.equal(second.result.target!.serverId, "srv-local");
  assert.deepEqual(skippedCodes(second.result), [["tower", "missing-tools"]]);
});

test("a path from the caller is refused, and remote paths come only from the map", async () => {
  const refused = harness(busyLocal);
  for (const input of [{ path: "/etc" }, { cwd: "/etc" }]) {
    const { output, text } = await refused.call(input);
    assert.equal(output.isError, true);
    assert.match(text, /Nothing was started: invalid input/);
  }
  assert.deepEqual(refused.log, []);

  const h = harness(busyLocal);
  await h.call({ needs: [], title: "/etc" });
  assert.equal(h.made("probe")[0]!.source.path, MAPPED);
  assert.equal(h.made("worktree")[0]!.source.cwd, MAPPED);
  // The verify terminal runs in the new worktree itself, with no directory given.
  assert.deepEqual([...new Set(h.made("terminal").map((t) => t.cwd))].sort(), [MAPPED, undefined].sort());
});

test("five calls do not all pick one host, one after another or at once", async () => {
  const sequential = harness();
  const first: string[] = [];
  for (let i = 0; i < 5; i += 1) first.push((await sequential.call()).result.target!.serverId);
  assert.equal(new Set(first).size, 2, first.join());

  // Every remote reading arrives at the same moment, so the five choices happen back to back.
  let waiting = 0;
  let open = () => {};
  const together = new Promise<void>((resolve) => (open = resolve));
  const concurrent = harness({
    at: (point) => {
      if (point !== "capture" || waiting >= 5) return;
      if (++waiting === 5) open();
      return together;
    },
  });
  const results = await Promise.all(Array.from({ length: 5 }, () => concurrent.call()));
  const second = results.map((r) => r.result.target!.serverId);
  assert.equal(new Set(second).size, 2, second.join());
});

test("when no host qualifies nothing is started and every reason is given", async () => {
  const h = harness({ local: { availableMb: 100 }, remote: { availableMb: 200 } });
  const { output, result, text } = await h.call();
  assert.equal(output.isError, true);
  assert.equal(result.target, null);
  assert.match(text, /Nothing was started: no host qualifies/);
  assert.match(text, /desk \(100 MB available/);
  assert.match(text, /tower \(200 MB available/);
  assert.equal(h.made("worktree").length, 0);
});

test("a remote pick that falls through says whether this host qualifies", async () => {
  // The words at which the instructions of automatic balancing tell an agent to stop.
  assert.match(INSTRUCTIONS, /if it says that no host qualifies, or not to start the agent on this host, start nothing/);
  const failures: Options[] = [{ worktreeHead: "c".repeat(40) }, { later: { status: " M file\0" } }];
  for (const failure of failures) {
    const short = await harness({ local: { availableMb: 100 }, ...failure }).call();
    assert.equal(short.output.isError, true);
    assert.match(short.text, /100 MB available, under the 2048 MB limit/);
    assert.match(short.text, /This host does not qualify, so do not start the agent on this host: .*ask\.$/m);
    assert.doesNotMatch(short.text, /no host qualifies/);

    const busy = await harness({ ...busyLocal, ...failure }).call();
    assert.equal(busy.output.isError, true);
    assert.match(busy.text, /This host qualifies as well/);
    assert.doesNotMatch(busy.text, /do not start/);

    const remotes = ["attic", "tower"].map((label) => ({ serverId: `srv-${label}`, label }));
    const projects = { [REPO]: { attic: { path: MAPPED }, tower: { path: MAPPED } } };
    const two = await harness({ local: { availableMb: 100 }, remotes, projects, ...failure }).call();
    assert.match(two.text, /do not start the agent on this host: .*ask\. "(attic|tower)" qualified as well\./);
  }
});

test("a host that never connected is skipped by name", async () => {
  const h = harness({ remotes: [{ serverId: null, label: "gone", status: "connecting" }] });
  const { result, text } = await h.call();
  assert.deepEqual(skippedCodes(result), [["gone", "offline"]]);
  assert.match(text, /Skipped gone/);
});

test("a failed step returns isError with the step report, archives and records nothing", async () => {
  const h = harness({ ...busyLocal, worktreeHead: "c".repeat(40) });
  const { output, result, text } = await h.call();

  assert.equal(output.isError, true);
  assert.equal(result.ok, false);
  assert.equal(result.target, null);
  assert.match(text, /does not try another host by itself/);
  assert.match(text, /connect ok in \d+ ms; checkout ok in \d+ ms; fetch ok in \d+ ms; base ok in \d+ ms; worktree ok in \d+ ms; set base ok in \d+ ms; drop base ok in \d+ ms; verify failed/);
  assert.match(text, /Archived: workspace wks_/);
  assert.deepEqual(h.worktreesLeft(), []);
  assert.equal(h.deps.recent.count("srv-remote", 60_000), 0);
  assert.equal(h.clients.opened, h.clients.disposed);
});

test("invalid settings are an error and reach no host", async () => {
  const h = harness({ invalidSettings: true });
  const { output, text } = await h.call();
  assert.equal(output.isError, true);
  assert.match(text, /settings are invalid: bad value/);
  assert.deepEqual(h.log, ["settings"]);
});

test("a cancel at any point creates nothing more and leaves no worktree or client", async () => {
  const clean = harness(busyLocal);
  await clean.call();
  const points = clean.log.length;
  assert.ok(points > 12, clean.log.join());

  for (let stop = 0; stop < points; stop += 1) {
    let seen = 0;
    const h = harness({
      ...busyLocal,
      at: () => {
        if (seen++ === stop) h.controller.abort(new Error("stop"));
      },
    });
    const { result } = await h.call();
    await after(20);
    const where = `cancelled at point ${stop} (${clean.log[stop]})`;
    assert.deepEqual(h.created.filter((item) => item.late), [], where);
    assert.equal(h.clients.opened, h.clients.disposed, where);
    if (!result.ok) {
      assert.deepEqual(h.worktreesLeft(), [], where);
      assert.equal(h.deps.recent.count("srv-remote", 60_000), 0, where);
    } else {
      // Only a cancel that arrives after the last check may still succeed.
      assert.match(clean.log[stop]!, /^dispose/, where);
    }
  }
});

test("a call cancelled before it starts reaches no host", async () => {
  const h = harness(busyLocal);
  h.controller.abort();
  const { output, text } = await h.call();
  assert.equal(output.isError, true);
  assert.match(text, /cancelled/);
  assert.deepEqual(h.log, []);
});

test("one deadline covers a whole probe, and a silent host is skipped by name", async () => {
  // Each step is inside the deadline on its own; together they are not.
  const slow = harness({
    ...busyLocal,
    tuning: { probeDeadlineMs: 400 },
    at: async (point) => {
      if (point.startsWith("connect") || point === "list" || point === "capture") await after(180);
    },
  });
  const first = await slow.call();
  assert.deepEqual(skippedCodes(first.result), [["tower", "no-reading"]]);
  assert.match(first.text, /no reading within 0.4 s/);

  const silent = harness({
    ...busyLocal,
    tuning: { probeDeadlineMs: 400 },
    at: (point) => (point === "capture" ? never() : undefined),
  });
  const started = Date.now();
  const second = await silent.call();
  assert.ok(Date.now() - started < 1500, `${Date.now() - started} ms`);
  assert.equal(second.result.target!.serverId, "srv-local");
  assert.match(second.text, /Skipped tower \(no load reading: no reading within 0.4 s/);
  assert.equal(silent.clients.opened, silent.clients.disposed);
});

test("release_host archives the workspace pick_host prepared for this caller", async () => {
  const h = harness(busyLocal);
  const { result, text } = await h.call();
  const target = result.target!;
  assert.ok(text.includes(`release_host with ${JSON.stringify(target)}`), text);

  const released = await h.release(target);
  assert.equal(released.output.isError, undefined, released.text);
  assert.equal(released.output.structuredContent, undefined);
  assert.deepEqual(h.worktreesLeft(), []);
  assert.equal(h.workspaces.size, 1, "the probe workspace stays");
  assert.equal(h.clients.opened, h.clients.disposed);
});

test("release_host refuses anything it did not prepare for this caller", async () => {
  const h = harness(busyLocal);
  const target = (await h.call()).result.target!;
  const mine = target.workspaceId!;
  // A workspace of the user's on the remote host, and one that only copies the marker.
  h.workspaces.set("wks_user", { id: "wks_user", workspaceDirectory: "/home/me/project" });
  h.workspaces.set("wks_marked", {
    id: "wks_marked",
    workspaceDirectory: "/home/me/project",
    metadata: { "host-balancer.preparedFor": "caller" },
  });
  const cases: [object, string, RegExp][] = [
    [target, "another-agent", /did not prepare that workspace for you/],
    [{ ...target, workspaceId: "probe-srv-remote" }, "caller", /did not prepare that workspace/],
    [{ ...target, workspaceId: "wks_user" }, "caller", /did not prepare that workspace/],
    [{ ...target, workspaceId: "wks_marked" }, "caller", /did not prepare that workspace/],
    [{ ...target, workspaceId: "wks_none" }, "caller", /no active workspace/],
    [{ serverId: "srv-local", workspaceId: mine }, "caller", /no workspace on the local host/],
    [{ serverId: "srv-unknown", workspaceId: mine }, "caller", /no connected host/],
    [{ ...target, force: true }, "caller", /invalid input/],
  ];
  const before = [...h.workspaces.keys()];
  for (const [input, agentId, why] of cases) {
    const { output, text } = await h.release(input, agentId);
    assert.equal(output.isError, true, text);
    assert.match(text, why);
    assert.match(text, /^Nothing was archived/);
  }
  assert.deepEqual([...h.workspaces.keys()], before);
  assert.equal(h.log.filter((point) => point === "archive").length, 0);
  assert.equal(h.clients.opened, h.clients.disposed);
});

test("release_host reports a refused archive and does not force it", async () => {
  const h = harness({ ...busyLocal, blocked: "1 agent is still running and will be stopped." });
  const target = (await h.call()).result.target!;
  const { output, text } = await h.release(target);
  assert.equal(output.isError, true);
  assert.equal(text, "Nothing was archived: 1 agent is still running and will be stopped.");
  assert.deepEqual(h.worktreesLeft(), [target.workspaceId]);
  assert.equal(h.clients.opened, h.clients.disposed);
});

test("a cancelled release archives nothing", async () => {
  let cancel = false;
  const h: ReturnType<typeof harness> = harness({
    ...busyLocal,
    at: (point) => {
      if (cancel && point === "list") h.controller.abort();
    },
  });
  const target = (await h.call()).result.target!;
  cancel = true;
  const { output, text } = await h.release(target);
  assert.equal(output.isError, true);
  assert.match(text, /cancelled/);
  assert.deepEqual(h.worktreesLeft(), [target.workspaceId]);
  assert.equal(h.clients.opened, h.clients.disposed);
});

test("work saved or committed while the hosts were read stops a remote start", async () => {
  const cases: [Options["later"], RegExp][] = [
    [{ status: " M file\0" }, /the work changed while the hosts were read: .*uncommitted changes/],
    [{ head: "d".repeat(40) }, /commit or branch changed while the hosts were read/],
  ];
  for (const [later, why] of cases) {
    const h = harness({ ...busyLocal, later });
    const { output, text } = await h.call();
    assert.equal(output.isError, true);
    assert.match(text, why);
    assert.equal(h.made("worktree").length, 0);
    // Nothing started, so nothing counts as a recent placement.
    assert.equal(h.deps.recent.count("srv-remote", 60_000), 0);
    assert.equal(h.deps.recent.count("srv-local", 60_000), 0);
    assert.equal(h.clients.opened, h.clients.disposed);
  }
});

test("a remote daemon older than 0.22, or of unknown version, is not used", async () => {
  for (const version of ["0.21.5", undefined]) {
    const h = harness({ ...busyLocal, remotes: [{ serverId: "srv-remote", label: "tower", version }] });
    const { result, text } = await h.call();
    assert.deepEqual(skippedCodes(result), [["tower", "old-daemon"]]);
    assert.match(text, /0\.22 or later is needed/);
    assert.equal(h.clients.opened, 0);

    const released = await h.release({ serverId: "srv-remote", workspaceId: "wks_any" });
    assert.equal(released.output.isError, true);
    assert.match(released.text, /not known to be 0\.22 or later/);
    assert.equal(h.clients.opened, 0);
  }
});

test("release_host says when the host left the directory on disk", async () => {
  const h = harness({ ...busyLocal, leftBehind: true });
  const target = (await h.call()).result.target!;
  const { output, text } = await h.release(target);
  assert.equal(output.isError, undefined, text);
  assert.match(text, /^Archived workspace .*\n.*left its directory \/trees\/x on disk, tell the user: busy\./);
});

test("a terminal that arrives after a cancel is killed before the client is disposed", async () => {
  let terminals = 0;
  const h: ReturnType<typeof harness> = harness({
    ...busyLocal,
    at: async (point) => {
      // The second terminal is the fetch: the first one read the load.
      if (point !== "terminal" || ++terminals !== 2) return;
      h.controller.abort(new Error("stop"));
      await after(20);
    },
  });
  await h.call();
  await after(60);
  const fetch = h.log.lastIndexOf("terminal");
  const killed = h.log.indexOf("kill", fetch);
  assert.ok(killed > fetch, h.log.join());
  assert.ok(h.log.lastIndexOf("dispose srv-remote") > killed, h.log.join());
});

test("a workspace handed to a caller has no record left, and a later run of the plugin leaves it", async () => {
  const h = harness(busyLocal);
  const target = (await h.call()).result.target!;
  assert.deepEqual([...h.records.values()], []);

  const later = { now: () => Date.now() + 24 * 3_600_000, sleep: systemClock.sleep };
  await createRecovery({ records: h.deps.records, clock: later }).start(h.paseo);
  assert.deepEqual(h.worktreesLeft(), [target.workspaceId]);
  assert.equal(h.log.filter((point) => point === "archive").length, 0);
});

test("no answer of a failed connection or host listing carries its password", async () => {
  const fail = (point: string) => (at: string) => {
    if (at.startsWith(point)) throw new Error("cannot open tcp://tower:6767?password=hunter2");
  };
  for (const point of ["hosts", "connect"]) {
    const h = harness({ ...busyLocal, at: fail(point) });
    const { output, text } = await h.call();
    assert.match(JSON.stringify(output), /redacted/, point);
    assert.doesNotMatch(JSON.stringify([output, text, h.lines]), /hunter2/, point);
    const released = await h.release({ serverId: "srv-remote", workspaceId: "wks_x" });
    assert.doesNotMatch(released.text + h.lines.join(), /hunter2/, point);
  }
});

test("the answer names no permissive mode and leaves the mode to the user", async () => {
  for (const options of [busyLocal, {}]) {
    const { text } = await harness(options).call();
    assert.match(text, /may stop at an approval.*The mode is the user's choice/);
    assert.doesNotMatch(text, /\bauto\b|full-access/);
  }
});

test("listing hosts that never answers ends at its own limit", { timeout: 5000 }, async () => {
  const h = harness({ listLimitMs: 20, at: (point) => (point === "hosts" ? never() : undefined) });
  const { output, text } = await h.call();
  assert.equal(output.isError, true);
  assert.match(text, /listing the hosts failed: no answer within/);
  const released = await h.release({ serverId: "srv-remote", workspaceId: "wks_x" });
  assert.match(released.text, /Nothing was archived: listing the hosts failed/);
});

test("a chosen remote host with another repository mapped is an error, with no local fallback", async () => {
  const h = harness({ ...busyLocal, origin: "https://example.com/someone/else.git" });
  const { output, text, result } = await h.call();
  assert.equal(output.isError, true);
  assert.match(text, /origin of the mapped checkout on that host is not example\.com\/owner\/repo/);
  assert.equal(result.target, null);
  assert.deepEqual(h.made("worktree"), []);
  assert.equal(h.deps.recent.count("srv-remote", 60_000), 0);
});

test("a dry run and a local pick do not look at the mapped checkout", async () => {
  for (const [options, input] of [
    [busyLocal, { dryRun: true }],
    [{}, {}],
  ] as const) {
    const h = harness(options);
    assert.equal((await h.call(input)).result.ok, true);
    assert.ok(h.scripts.length > 0);
    assert.ok(!h.scripts.some((script) => script.includes("HB-ORIGIN")));
  }
});

test("a paseo.json with setup commands keeps work off a host that has not allowed them", async () => {
  const paseoJson = JSON.stringify({ worktree: { setup: "make" } });
  const refused = harness({ ...busyLocal, paseoJson });
  const first = await refused.call();
  assert.deepEqual(skippedCodes(first.result), [["tower", "scripts-not-allowed"]]);
  assert.match(first.text, /allowScripts/);
  assert.deepEqual(refused.made("worktree"), []);

  const projects = { [REPO]: { tower: { path: MAPPED, allowScripts: true } } };
  const allowed = harness({ ...busyLocal, paseoJson, projects });
  assert.equal((await allowed.call()).result.target?.serverId, "srv-remote");
  assert.equal(allowed.made("worktree").length, 1);
});

test("the calling agent does not make its own host full, and other agents do", async () => {
  // 8 CPUs with one agent for each 4: two besides the caller fill the host.
  const roomy = await harness({ running: 2 }).call();
  assert.equal(roomy.result.target!.serverId, "srv-local");
  assert.doesNotMatch(roomy.text, /the limit for/);
  const full = await harness({ running: 3 }).call();
  assert.equal(full.result.target!.serverId, "srv-remote");
  assert.match(full.text, /2 agent\(s\) running, and the limit for 8 CPUs is 2/);
});
