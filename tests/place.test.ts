// A fake daemon API that keeps what was created, so a test can ask what a call left behind.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { archiveCreated, placeLocal, placeRemote, prepareRemote } from "../server/place.ts";
import type {
  Clock,
  MappedPath,
  PaseoApi,
  PlaceDeps,
  PlacementFailure,
  RemoteCommand,
  RemotePlacementInput,
} from "../shared/types.ts";

const HEAD = "a".repeat(40);
const PATH = "/srv/repo" as MappedPath;

/** Real timers, a thousand times faster: a two minute limit passes in 120 ms. */
const clock: Clock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms / 1000);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    }),
};

const ORIGIN = "HB-ORIGIN git@example.com:owner/repo.git";
const CHECKOUT = [ORIGIN, "HB-PREFIX ", "HB-SEED no"];

interface Faults {
  /** Runs at each point the call reaches, with that point's name. May throw or never settle. */
  at?: (point: string) => unknown;
  /** The host ignores the id the caller chose. */
  ignoreIds?: boolean;
  /** The host names the worktree directory itself. */
  ownDirectoryNames?: boolean;
  verifyLines?: string[];
  /** What the mapped checkout reports about itself. */
  checkoutLines?: string[];
  fetchExit?: number;
  refsExit?: number;
  refsLines?: string[];
  archive?: (id: string) => object | undefined;
}

function harness(faults: Faults = {}) {
  const log: string[] = [];
  const workspaces = new Map<string, { id: string; workspaceDirectory: string }>();
  const agents = new Set<string>();
  const creates: { workspace: any[]; agent: any[] } = { workspace: [], agent: [] };
  const commands: { workspaceId: string; command: RemoteCommand }[] = [];
  const at = async (point: string) => {
    log.push(point);
    await faults.at?.(point);
  };
  let serial = 0;

  const createAgent = async (options: any) => {
    creates.agent.push(options);
    const id = faults.ignoreIds ? `agent-${++serial}` : options.agentId;
    // The host has it before the reply arrives.
    agents.add(id);
    await at("agent");
    return { id, workspaceId: "wks_implicit" };
  };

  const api = (name: string) => ({
    hosts: {
      client: async (serverId: string) => {
        await at(`connect ${serverId}`);
        return api("remote");
      },
    },
    dispose: async () => {
      await at(`dispose ${name}`);
    },
    workspaces: {
      create: async (options: any) => {
        creates.workspace.push(options);
        const id = faults.ignoreIds ? `wks_${++serial}` : options.workspaceId;
        workspaces.set(id, {
          id,
          workspaceDirectory: faults.ownDirectoryNames
            ? `/trees/${++serial}`
            : `/trees/${options.source.worktreeSlug}`,
        });
        await at("workspace");
        return { id, agents: { create: createAgent } };
      },
      list: async (options: any) => {
        await at("list");
        assert.equal(options.filter.includeBackground, true);
        // One entry a page, so that pagination is exercised.
        const all = [...workspaces.values()];
        const index = Number(options.page.cursor ?? 0);
        return {
          entries: all.slice(index, index + 1),
          pageInfo: { nextCursor: index + 1 < all.length ? String(index + 1) : null },
        };
      },
      archive: async (id: string) => {
        await at(`archive ${id}`);
        const refused = faults.archive?.(id);
        if (refused) return refused;
        workspaces.delete(id);
        return { archivedAt: "now", error: null };
      },
      ref: (id: string) => ({
        agents: {
          create: (options: any) => {
            log.push(`in ${id}`);
            return createAgent(options);
          },
        },
      }),
    },
    agents: {
      create: (options: any) => createAgent(options),
      ref: (id: string) => ({
        refresh: async () => {
          await at("refresh");
          if (!agents.has(id)) throw new Error(`Agent not found: ${id}`);
          return { agent: { workspaceId: "wks_implicit" } };
        },
        archive: async () => {
          await at(`archive ${id}`);
          agents.delete(id);
          return { archivedAt: "now" };
        },
      }),
    },
  });

  const paseo = api("daemon") as unknown as PaseoApi;
  const deps: PlaceDeps = {
    paseo,
    clock,
    run: () => Promise.reject(new Error("placement runs no local command")),
    probeWorkspace: async (_api, _serverId, path) => {
      await at("probe");
      assert.equal(path, PATH);
      return "wks_probe";
    },
    remote: async (_api, workspaceId, command) => {
      const kind = command.name.split(" ")[1]!;
      commands.push({ workspaceId, command });
      await at(kind);
      if (kind === "checkout") return { exitCode: 0, lines: faults.checkoutLines ?? CHECKOUT };
      if (kind === "refs") return { exitCode: faults.refsExit ?? 0, lines: faults.refsLines ?? ["HB-REFS"] };
      return kind === "fetch"
        ? { exitCode: faults.fetchExit ?? 0, lines: ["https://u:s3cret@example.com/o/r"] }
        : { exitCode: 0, lines: faults.verifyLines ?? [HEAD, ""] };
    },
  };
  return { deps, log, workspaces, agents, creates, commands };
}

const input: RemotePlacementInput = {
  target: { host: { serverId: "srv-1", label: "tower", isLocal: false }, path: PATH },
  repo: {
    repoKey: "example.com/owner/repo",
    branch: "main",
    head: HEAD,
    paseoJson: { present: false, runs: null },
  },
  fetchFirst: true,
  agent: { prompt: "do it", provider: "claude/some-model", modeId: "auto", title: "job" },
};

const run = (faults: Faults = {}, extra: Partial<RemotePlacementInput> = {}, signal?: AbortSignal) => {
  const h = harness(faults);
  const result = placeRemote(h.deps, { ...input, ...extra }, signal ?? new AbortController().signal);
  return { ...h, result };
};

const scriptOf = (h: ReturnType<typeof harness>, kind: string) =>
  h.commands.find((c) => c.command.name.endsWith(kind))!.command.script;

/** Nothing of this call's is left, and the client was disposed. */
function assertClean(h: ReturnType<typeof harness>) {
  assert.deepEqual([...h.workspaces.keys()], []);
  assert.deepEqual([...h.agents], []);
  if (h.log.includes("connect srv-1")) assert.ok(h.log.includes("dispose remote"), "disposed");
  assert.ok(!h.log.includes("dispose daemon"), "the daemon API is never disposed");
  assert.ok(!h.log.some((line) => line.includes("wks_probe")), "the probe workspace is left alone");
}

function failed(result: { ok: boolean }): PlacementFailure {
  assert.equal(result.ok, false);
  return result as PlacementFailure;
}

test("the fixed fetch brings a branch that a single-branch clone does not track", async () => {
  const h = run();
  await h.result;
  const root = mkdtempSync(join(tmpdir(), "hb-fetch-"));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
  try {
    git(root, "init", "-q", "-b", "main", "origin");
    const origin = join(root, "origin");
    git(origin, "commit", "-q", "--allow-empty", "-m", "one");
    git(root, "clone", "-q", "--single-branch", `file://${origin}`, "clone");
    git(origin, "checkout", "-q", "-b", "topic");
    git(origin, "commit", "-q", "--allow-empty", "-m", "two");
    const head = git(origin, "rev-parse", "HEAD");

    execFileSync("/bin/sh", ["-c", scriptOf(h, "fetch")], { cwd: join(root, "clone") });
    assert.equal(git(join(root, "clone"), "cat-file", "-t", head), "commit");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a remote placement: fetch, worktree from the commit, HEAD check, then the agent", async () => {
  const h = run({}, { parent: { serverId: "srv-local", agentId: "caller" } });
  const result = await h.result;
  assert.ok(result.ok);
  assert.deepEqual(h.log, [
    "connect srv-1",
    "probe",
    "checkout",
    "fetch",
    "refs",
    "workspace",
    "verify",
    "agent",
    "dispose remote",
  ]);

  const [, fetch, , verify] = h.commands;
  assert.equal(fetch!.workspaceId, "wks_probe");
  assert.equal(fetch!.command.cwd, PATH);
  assert.match(fetch!.command.script, /GIT_TERMINAL_PROMPT=0 git fetch --quiet --prune origin '\+refs\/heads\/\*:refs\/remotes\/origin\/\*'$/);
  assert.equal(verify!.workspaceId, result.workspaceId);
  assert.equal(verify!.command.cwd, undefined);
  assert.equal(verify!.command.script, "git rev-parse HEAD");

  const [workspace] = h.creates.workspace;
  assert.match(workspace.workspaceId, /^wks_[a-f0-9]{16}$/);
  assert.equal(result.workspaceId, workspace.workspaceId);
  assert.deepEqual(workspace.source, {
    kind: "worktree",
    cwd: PATH,
    action: "branch-off",
    refName: HEAD,
    branchName: workspace.source.worktreeSlug,
    worktreeSlug: workspace.source.worktreeSlug,
  });
  assert.match(workspace.source.worktreeSlug, /^hb-[a-f0-9]{12}$/);

  const [agent] = h.creates.agent;
  assert.deepEqual(agent, {
    agentId: result.agentId,
    config: { provider: "claude/some-model", modeId: "auto" },
    title: "job",
    prompt: "do it",
    parent: { serverId: "srv-local", agentId: "caller" },
  });
  assert.deepEqual(
    result.steps.map((s) => [s.step, s.ok]),
    [["connect", true], ["checkout", true], ["fetch", true], ["refs", true], ["worktree", true], ["verify", true], ["agent", true]],
  );
});

test("preparing creates no agent, and without fetchFirst fetches nothing", async () => {
  const h = harness();
  const result = await prepareRemote(
    h.deps,
    { ...input, fetchFirst: false },
    new AbortController().signal,
  );
  assert.ok(result.ok);
  assert.equal(result.head, HEAD);
  assert.equal(result.serverId, "srv-1");
  assert.deepEqual(h.log, ["connect srv-1", "probe", "checkout", "refs", "workspace", "verify", "dispose remote"]);
  assert.equal(h.creates.agent.length, 0);
});

test("a failed fetch creates nothing and keeps git's output out of the report", async () => {
  const h = run({ fetchExit: 128 });
  const result = failed(await h.result);
  assert.equal(h.creates.workspace.length, 0);
  assert.match(result.error, /fetch exited with 128/);
  assert.doesNotMatch(JSON.stringify(result), /s3cret/);
  assertClean(h);
});

test("errors are reported without credentials", async () => {
  const h = run({
    at: (point) => {
      if (point === "workspace") throw new Error("fatal: https://u:s3cret@example.com/o/r: denied");
    },
  });
  const result = failed(await h.result);
  assert.match(result.error, /https:\/\/example\.com\/o\/r: denied/);
  assert.doesNotMatch(JSON.stringify(result), /s3cret/);
});

test("a worktree at another commit gets no agent and is archived", async () => {
  for (const lines of [["b".repeat(40)], [], ["fatal: not a git repository"], [HEAD, HEAD]]) {
    const h = run({ verifyLines: lines });
    const result = failed(await h.result);
    assert.equal(h.creates.agent.length, 0, JSON.stringify(lines));
    assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["workspace"]);
    assert.deepEqual(result.cleanup.failed, []);
    assert.equal(result.cancelled, false);
    assertClean(h);
  }
});

for (const ignoreIds of [false, true]) {
  const which = ignoreIds ? "even when the host ignored the id" : "by the chosen id";

  test(`a create that rejects but made a workspace is found and archived, ${which}`, async () => {
    const h = run({
      ignoreIds,
      at: (point) => {
        if (point === "workspace") throw new Error("Projectless workspaces require a newer client");
      },
    });
    h.workspaces.set("wks_existing", { id: "wks_existing", workspaceDirectory: PATH });
    const result = failed(await h.result);
    assert.equal(result.cleanup.archived.length, 1);
    assert.deepEqual(result.cleanup.failed, []);
    // Only the new one: the existing checkout's workspace stays.
    assert.deepEqual([...h.workspaces.keys()], ["wks_existing"]);
  });
}

test("a leftover is found by its id when the host named the directory itself", async () => {
  const h = run({
    ownDirectoryNames: true,
    at: (point) => {
      if (point === "workspace") throw new Error("setup failed");
    },
  });
  assert.equal(failed(await h.result).cleanup.archived.length, 1);
  assertClean(h);
});

test("a create that rejects having made nothing reports nothing", async () => {
  const h = run({
    at: (point) => {
      if (point === "workspace") throw new Error("Base branch not found");
    },
  });
  const made = h.workspaces;
  made.set = () => made;
  const result = failed(await h.result);
  assert.deepEqual(result.cleanup, { archived: [], failed: [] });
  assert.equal(result.error, "Base branch not found");
});

test("when the lookup fails too, the possible leftover is reported", async () => {
  const h = run({
    at: (point) => {
      if (point === "workspace" || point === "list") throw new Error("connection lost");
    },
  });
  const result = failed(await h.result);
  assert.equal(result.cleanup.failed.length, 1);
  assert.equal(result.cleanup.failed[0]!.kind, "workspace");
  assert.match(result.cleanup.failed[0]!.error, /could not check/);
});

test("an agent create that rejects archives the agent, then the worktree", async () => {
  const h = run({
    at: (point) => {
      if (point === "agent") throw new Error("provider is not available");
    },
  });
  const result = failed(await h.result);
  assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["agent", "workspace"]);
  assert.equal(result.steps.at(-1)!.step, "agent");
  assert.equal(result.steps.at(-1)!.ok, false);
  assertClean(h);
});

test("an agent create that rejects having made nothing only archives the worktree", async () => {
  const h = run({
    at: (point) => {
      if (point === "agent") throw new Error("unknown mode");
    },
  });
  h.agents.add = () => h.agents;
  const result = failed(await h.result);
  assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["workspace"]);
  assert.deepEqual(result.cleanup.failed, []);
});

test("only an answer about the agent proves that it was not created", async () => {
  for (const answer of ["Host not found", "connection lost"]) {
    const h = run({
      at: (point) => {
        if (point === "agent") throw new Error("socket closed");
        if (point === "refresh") throw new Error(answer);
      },
    });
    const result = failed(await h.result);
    assert.deepEqual(result.cleanup.failed.map((r) => r.kind), ["agent"], answer);
    assert.match(result.cleanup.failed[0]!.error, /could not check/);
  }
});

test("a cancel during cleanup does not hide why the call failed", async () => {
  const controller = new AbortController();
  const h = run(
    { verifyLines: [], at: (p) => void (p.startsWith("archive") && controller.abort()) },
    {},
    controller.signal,
  );
  const result = failed(await h.result);
  assert.equal(result.cancelled, false);
  assert.match(result.error, /new worktree is at/);
});

test("an archive that does not happen is reported, with the host's warnings", async () => {
  for (const refusal of [
    { archivedAt: null, error: null, warnings: [{ message: "uncommitted changes" }] },
    { archivedAt: "now", error: "teardown failed" },
    { archivedAt: null, error: null },
  ]) {
    const h = run({ verifyLines: [], archive: () => refusal });
    const result = failed(await h.result);
    assert.deepEqual(result.cleanup.archived, []);
    assert.equal(result.cleanup.failed.length, 1);
    assert.match(result.cleanup.failed[0]!.error, /uncommitted changes|teardown failed|did not/);
  }
});

test("cancel before each creation means that creation never happens", async () => {
  // The point after which the signal aborts, and what must not be reached then.
  const cases = [
    ["connect srv-1", "probe"],
    ["probe", "checkout"],
    ["checkout", "fetch"],
    ["fetch", "refs"],
    ["refs", "workspace"],
    ["workspace", "verify"],
    ["verify", "agent"],
  ] as const;
  for (const [point, next] of cases) {
    const controller = new AbortController();
    const h = run(
      { at: (p) => void (p === point && controller.abort()) },
      {},
      controller.signal,
    );
    const result = failed(await h.result);
    assert.equal(result.cancelled, true, point);
    assert.ok(!h.log.includes(next), `${next} after cancel at ${point}`);
    assertClean(h);
  }
});

test("a call cancelled from the start does not even connect", async () => {
  const controller = new AbortController();
  controller.abort();
  const h = run({}, {}, controller.signal);
  assert.equal(failed(await h.result).cancelled, true);
  assert.deepEqual(h.log, []);
});

test("something whose creation resolves after a cancel is archived", async () => {
  for (const point of ["workspace", "agent"]) {
    const controller = new AbortController();
    const h = run(
      {
        at: async (p) => {
          if (p !== point) return;
          controller.abort();
          await new Promise((resolve) => setTimeout(resolve, 1));
        },
      },
      {},
      controller.signal,
    );
    const result = failed(await h.result);
    assert.equal(result.cancelled, true);
    assert.ok(result.cleanup.archived.some((r) => r.kind === point), point);
    assertClean(h);
  }
});

test("preparing that is cancelled during the HEAD check hands nothing back", async () => {
  const controller = new AbortController();
  const h = harness({ at: (p) => void (p === "verify" && controller.abort()) });
  const result = failed(await prepareRemote(h.deps, input, controller.signal));
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["workspace"]);
  assertClean(h);
});

test("the fetch script stops ssh prompting, unless an ssh command is configured", async (t) => {
  const h = harness();
  assert.ok((await prepareRemote(h.deps, input, new AbortController().signal)).ok);
  const script = scriptOf(h, "fetch");

  const root = mkdtempSync(join(tmpdir(), "hb-place-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen = join(root, "ssh-args");
  writeFileSync(join(root, "ssh"), `#!/bin/sh\necho "$@" >> '${seen}'\nexit 1\n`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${root}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  delete env.GIT_SSH_COMMAND;
  delete env.GIT_SSH;
  const repo = join(root, "repo");
  execFileSync("git", ["init", "-q", repo], { env });
  execFileSync("git", ["remote", "add", "origin", "ssh://git@example.com/o/r"], { cwd: repo, env });
  const sshArgs = () => {
    rmSync(seen, { force: true });
    // The fake ssh fails, so the fetch does.
    assert.throws(() => execFileSync("/bin/sh", ["-c", script], { cwd: repo, env, stdio: "pipe" }));
    return readFileSync(seen, "utf8");
  };

  assert.match(sshArgs(), /-oBatchMode=yes/);
  execFileSync("git", ["config", "core.sshCommand", "ssh -v"], { cwd: repo, env });
  assert.doesNotMatch(sshArgs(), /BatchMode/);
});

test("the fixed scripts do their job under a real /bin/sh", async (t) => {
  for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
  const root = mkdtempSync(join(tmpdir(), "hb-place-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const sh = (cwd: string, script: string) =>
    execFileSync("/bin/sh", ["-c", script], { cwd, env, encoding: "utf8" }).trim();
  sh(
    root,
    "git init -q -b main one && cd one && git commit -q --allow-empty -m first && " +
      "cd .. && git clone -q one mapped && cd one && git commit -q --allow-empty -m second",
  );
  const head = sh(join(root, "one"), "git rev-parse HEAD");

  const h = harness();
  assert.ok((await prepareRemote(h.deps, input, new AbortController().signal)).ok);
  const [fetch, verify] = [scriptOf(h, "fetch"), scriptOf(h, "verify")];
  const mapped = join(root, "mapped");
  assert.throws(() => sh(mapped, `git cat-file -e ${head} 2>/dev/null`));
  sh(mapped, fetch!);
  sh(mapped, `git cat-file -e ${head}`);
  assert.equal(sh(join(root, "one"), verify!), head);
});

const never = () => new Promise<void>(() => {});

test("a create that never settles does not hang the call, and is reported", async () => {
  for (const cancel of [true, false]) {
    const controller = new AbortController();
    const h = run(
      {
        at: (p) => {
          if (p !== "workspace") return;
          if (cancel) controller.abort();
          return never();
        },
      },
      {},
      controller.signal,
    );
    h.workspaces.set = () => h.workspaces;
    const result = failed(await h.result);
    assert.equal(result.cancelled, cancel);
    assert.match(result.cleanup.failed[0]!.error, /may appear later/);
    assert.ok(h.log.includes("dispose remote"));
  }
});

test("a connection, probe or archive that never settles does not hang the call", async () => {
  for (const point of ["connect srv-1", "probe"]) {
    const h = run({ at: (p) => (p === point ? never() : undefined) });
    assert.match(failed(await h.result).error, /no answer within/);
    assert.equal(h.creates.workspace.length, 0);
  }
  const h = run({ verifyLines: [], at: (p) => (p.startsWith("archive") ? never() : undefined) });
  const result = failed(await h.result);
  assert.match(result.cleanup.failed[0]!.error, /no answer within/);
  assert.ok(h.log.includes("dispose remote"));
});

test("a client that arrives after we stopped waiting is disposed", async () => {
  const h = run({
    at: (p) => (p.startsWith("connect") ? new Promise((r) => setTimeout(r, 40)) : undefined),
  });
  failed(await h.result);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(h.log.includes("dispose remote"));
});

test("a dispose that never settles does not hang the call", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = run({ at: (p) => (p === "dispose remote" ? never() : undefined) });
  assert.equal((await h.result).ok, true);
});

test("a failing dispose does not replace the result", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = run({
    at: (p) => {
      if (p === "dispose remote") throw new Error("release failed");
    },
  });
  assert.equal((await h.result).ok, true);
});

test("a connection that fails is a failure, not a throw", async () => {
  const h = run({
    at: (p) => {
      if (p.startsWith("connect")) throw new Error("routing limit");
    },
  });
  const result = failed(await h.result);
  assert.equal(result.error, "routing limit");
  assert.deepEqual(result.steps.map((s) => [s.step, s.ok]), [["connect", false]]);
});

// ---------------------------------------------------------------------------------------------

const localInput = {
  serverId: "srv-local",
  workspaceId: "wks_caller",
  cwd: "/home/me/repo",
  agent: { prompt: "do it", provider: "codex/some-model" },
};

test("a local placement uses the caller's workspace, else its directory", async () => {
  const inWorkspace = harness();
  const first = await placeLocal(inWorkspace.deps, localInput, new AbortController().signal);
  assert.ok(first.ok);
  assert.equal(first.workspaceId, "wks_caller");
  assert.deepEqual(inWorkspace.log, ["in wks_caller", "agent"]);
  assert.deepEqual(inWorkspace.creates.agent[0], {
    agentId: first.agentId,
    config: { provider: "codex/some-model" },
    prompt: "do it",
  });

  const bare = harness();
  const second = await placeLocal(
    bare.deps,
    { ...localInput, workspaceId: null },
    new AbortController().signal,
  );
  assert.ok(second.ok);
  assert.equal(second.workspaceId, "wks_implicit");
  assert.equal(bare.creates.agent[0].cwd, "/home/me/repo");
  assert.equal(bare.creates.workspace.length, 0);
});

test("a failed or cancelled local placement archives only the agent", async () => {
  const controller = new AbortController();
  const h = harness({ at: (p) => void (p === "agent" && controller.abort()) });
  const result = failed(await placeLocal(h.deps, localInput, controller.signal));
  assert.equal(result.cancelled, true);
  assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["agent"]);
  // The caller's workspace existed before, so it is not listed as a possible leftover.
  assert.deepEqual(result.cleanup.failed, []);
  assert.deepEqual([...h.agents], []);
  assert.ok(!h.log.some((line) => line.includes("wks_caller") && line.startsWith("archive")));
  assert.ok(!h.log.includes("dispose daemon"));

  const before = harness();
  const aborted = new AbortController();
  aborted.abort();
  failed(await placeLocal(before.deps, localInput, aborted.signal));
  assert.deepEqual(before.log, []);
});

test("a workspace the host made for a local agent is reported, not archived", async () => {
  for (const rejects of [false, true]) {
    const controller = new AbortController();
    const h = harness({
      at: (p) => {
        if (p !== "agent") return;
        if (rejects) throw new Error("socket closed");
        controller.abort();
      },
    });
    const bare = { ...localInput, workspaceId: null };
    const result = failed(await placeLocal(h.deps, bare, controller.signal));
    assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["agent"]);
    assert.deepEqual(
      result.cleanup.failed.map((r) => [r.kind, r.id]),
      [["workspace", "wks_implicit"]],
    );
    assert.match(result.cleanup.failed[0]!.error, /not archived/);
  }
});

test("archiveCreated takes agents first and tries every one", async () => {
  const h = harness({
    at: (p) => {
      if (p === "archive a1") throw new Error("gone");
    },
  });
  const report = await archiveCreated(h.deps.paseo, [
    { kind: "workspace", id: "w1", serverId: "s" },
    { kind: "agent", id: "a1", serverId: "s" },
    { kind: "agent", id: "a2", serverId: "s" },
  ]);
  assert.deepEqual(h.log, ["archive a1", "archive a2", "archive w1"]);
  assert.deepEqual(report.archived.map((r) => r.id), ["a2", "w1"]);
  assert.deepEqual(report.failed.map((r) => [r.id, r.error]), [["a1", "gone"]]);
});

// ---------------------------------------------------------------------------------------------
// Fetches in one mapped checkout

const settle = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const signal = () => new AbortController().signal;

test("concurrent placements fetch one at a time in one checkout", async () => {
  let running = 0;
  let most = 0;
  let fetches = 0;
  const h = harness({
    at: async (point) => {
      if (point !== "fetch") return;
      fetches += 1;
      most = Math.max(most, ++running);
      await settle(5);
      running -= 1;
    },
  });
  const results = await Promise.all(Array.from({ length: 4 }, () => prepareRemote(h.deps, input, signal())));
  assert.deepEqual(results.map((r) => r.ok), [true, true, true, true]);
  // Each call fetched for itself, and never beside another.
  assert.equal(fetches, 4);
  assert.equal(most, 1);
});

test("a cancelled wait for the fetch does not let the next one in early", async () => {
  let running = 0;
  let most = 0;
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  const h = harness({
    at: async (point) => {
      if (point !== "fetch") return;
      most = Math.max(most, ++running);
      await gate;
      running -= 1;
    },
  });
  const first = prepareRemote(h.deps, input, signal());
  await settle(5);
  const controller = new AbortController();
  const second = prepareRemote(h.deps, input, controller.signal);
  await settle(5);
  controller.abort();
  const cancelled = failed(await second);
  assert.equal(cancelled.cancelled, true);
  const third = prepareRemote(h.deps, input, signal());
  await settle(5);
  assert.equal(h.commands.filter((c) => c.command.name.endsWith("fetch")).length, 1);
  open();
  assert.deepEqual([(await first).ok, (await third).ok], [true, true]);
  assert.equal(most, 1);
});

test("a failed fetch is tried once more", async () => {
  for (const failures of [1, 2]) {
    let fetches = 0;
    const h = harness();
    const remote = h.deps.remote;
    h.deps.remote = async (api, workspaceId, command, options) => {
      const result = await remote(api, workspaceId, command, options);
      if (!command.name.endsWith("fetch")) return result;
      return { ...result, exitCode: ++fetches <= failures ? 1 : 0 };
    };
    const result = await prepareRemote(h.deps, input, signal());
    assert.equal(fetches, 2);
    assert.equal(result.ok, failures === 1);
  }
});

/** An origin and a clone of it, and prepareRemote with the real fetch script run in the clone. */
function realFetch(t: { after: (fn: () => void) => void }) {
  for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
  const root = mkdtempSync(join(tmpdir(), "hb-fetch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd,
      env,
      encoding: "utf8",
    }).trim();
  git(root, "init", "-q", "-b", "main", "origin");
  const origin = join(root, "origin");
  git(origin, "commit", "-q", "--allow-empty", "-m", "one");
  const mapped = join(root, "mapped");
  const prepare = (head = HEAD, h = harness()) => {
    const remote = h.deps.remote;
    h.deps.remote = async (api, workspaceId, command, options) => {
      if (!/ (fetch|refs)$/.test(command.name)) return remote(api, workspaceId, command, options);
      return promisify(execFile)("/bin/sh", ["-c", command.script], { cwd: mapped, env }).then(
        ({ stdout }) => ({ exitCode: 0, lines: stdout.split("\n") }),
        () => ({ exitCode: 1, lines: [] }),
      );
    };
    return prepareRemote(h.deps, { ...input, repo: { ...input.repo, head } }, signal());
  };
  return { root, origin, mapped, git, prepare };
}

test("concurrent placements just after a push all get their fetch, in a real checkout", async (t) => {
  const { root, origin, mapped, git, prepare } = realFetch(t);
  const branches = Array.from({ length: 20 }, (_, i) => `b${i}`);
  for (const branch of branches) git(origin, "branch", branch);
  git(root, "clone", "-q", `file://${origin}`, mapped);
  git(origin, "commit", "-q", "--allow-empty", "-m", "two");
  for (const branch of branches) git(origin, "branch", "-f", branch, "main");

  const results = await Promise.all(Array.from({ length: 5 }, () => prepare()));
  assert.deepEqual(results.map((r) => (r.ok ? "ok" : r.error)), ["ok", "ok", "ok", "ok", "ok"]);
  assert.equal(git(mapped, "rev-parse", "origin/b19"), git(origin, "rev-parse", "main"));
});

test("a branch replaced by one under its name does not block later fetches", async (t) => {
  const { root, origin, mapped, git, prepare } = realFetch(t);
  git(origin, "branch", "feat");
  git(root, "clone", "-q", `file://${origin}`, mapped);
  git(origin, "branch", "-D", "feat");
  git(origin, "branch", "feat/new");

  const result = await prepare();
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  git(mapped, "rev-parse", "--verify", "origin/feat/new");
});

const namedAfterHead = [
  // A branch on origin, which the fetch brings in as a remote-tracking branch.
  { kind: "branch", on: "origin", ref: "refs/heads/", fetched: "refs/remotes/origin/" },
  // A tag on origin, which the fetch follows.
  { kind: "tag", on: "origin", ref: "refs/tags/", fetched: "refs/tags/" },
  { kind: "local branch", on: "mapped", ref: "refs/heads/", fetched: "refs/heads/" },
  { kind: "branch of a remote with a slash", on: "mapped", ref: "refs/remotes/a/b/", fetched: "refs/remotes/a/b/" },
] as const;

for (const { kind, on, ref, fetched } of namedAfterHead) {
  test(`a ${kind} named after HEAD stops the create`, async (t) => {
    const { root, origin, mapped, git, prepare } = realFetch(t);
    const head = git(origin, "rev-parse", "main");
    // Another commit's name is nobody's business.
    git(origin, "update-ref", `refs/heads/${"f".repeat(40)}`, head);
    git(root, "clone", "-q", `file://${origin}`, mapped);
    const clean = await prepare();
    assert.equal(clean.ok, true, clean.ok ? "" : clean.error);

    git(origin, "commit", "-q", "--allow-empty", "-m", "not HEAD");
    git(on === "origin" ? origin : mapped, "update-ref", `${ref}${head}`, on === "origin" ? "main" : head);
    const h = harness();
    const result = failed(await prepare(head, h));
    assert.match(result.error, new RegExp(`has a branch or tag named ${head}`));
    assert.equal(h.creates.workspace.length, 0);
    git(mapped, "show-ref", "--verify", `${fetched}${head}`);
  });
}

test("a ref report that is incomplete or failed creates nothing, whatever allowScripts says", async (t) => {
  const target = { ...input.target, allowScripts: true };
  for (const faults of [
    { refsLines: [] },
    { refsLines: ["b".repeat(40)] },
    { refsLines: ["HB-REFS", "fatal: not a git repository"] },
    { refsExit: 1 },
    { refsLines: ["HB-REFS", HEAD] },
  ]) {
    const h = run(faults, { target });
    failed(await h.result);
    assert.equal(h.creates.workspace.length, 0, JSON.stringify(faults));
  }
  // Outside a repository the script itself must fail, not report no refs.
  const root = mkdtempSync(join(tmpdir(), "hb-refs-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = run();
  await h.result;
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() };
  assert.throws(() => execFileSync("/bin/sh", ["-c", scriptOf(h, "refs")], { cwd: root, env, stdio: "pipe" }));
});

// ---------------------------------------------------------------------------------------------
// What survives a cancelled call or a stopping plugin

test("ids are logged before each create, and whatever could not be archived after it", async () => {
  const lines: string[] = [];
  let seen: string[] = [];
  const h = harness({
    at: (point) => {
      if (point === "workspace" || point === "agent") seen = [...lines];
      if (point === "agent") throw new Error("provider is not available");
    },
    archive: (id) => (id.startsWith("wks_") ? { archivedAt: null, error: "busy" } : undefined),
  });
  h.deps.log = (line) => lines.push(line);
  const result = failed(await placeRemote(h.deps, input, signal()));
  const workspaceId = h.creates.workspace[0].workspaceId;
  const agentId = h.creates.agent[0].agentId;
  assert.ok(seen.some((line) => line.includes(`creating workspace ${workspaceId} `) && line.includes("srv-1")));
  assert.ok(seen.some((line) => line === `creating agent ${agentId} on server srv-1`));
  assert.deepEqual(result.cleanup.failed.map((r) => r.id), [workspaceId]);
  assert.ok(lines.includes(`COULD NOT ARCHIVE workspace ${workspaceId} on server srv-1: busy`), lines.join("\n"));
});

test("a directory the host left behind is reported", async () => {
  const lines: string[] = [];
  const h = harness({
    verifyLines: [],
    archive: () => ({
      archivedAt: "now",
      error: null,
      directoryLeftBehind: { path: "/trees/hb-1", reason: "uncommitted files" },
    }),
  });
  h.deps.log = (line) => lines.push(line);
  const result = failed(await placeRemote(h.deps, input, signal()));
  assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["workspace"]);
  assert.deepEqual(result.cleanup.leftBehind?.map((r) => [r.path, r.reason]), [["/trees/hb-1", "uncommitted files"]]);
  assert.ok(lines.some((line) => line.startsWith("directory left behind") && line.includes("/trees/hb-1")));
});

test("the answer does not wait for the client to be disposed", { timeout: 5000 }, async () => {
  const h = harness({ at: (p) => (p === "dispose remote" ? new Promise(() => {}) : undefined) });
  // The cleanup limit never passes, so only an answer that does not wait for it arrives.
  const slow: Clock = {
    now: clock.now,
    sleep: (ms, abort) => (ms === 30_000 ? new Promise(() => {}) : clock.sleep(ms, abort)),
  };
  assert.equal((await placeRemote({ ...h.deps, clock: slow }, input, signal())).ok, true);
  assert.ok(h.log.includes("dispose remote"));
});

// ---------------------------------------------------------------------------------------------
// Trust of the mapped checkout

const refusedCheckout = async (faults: Faults, extra: Partial<RemotePlacementInput> = {}) => {
  const h = run(faults, extra);
  const result = failed(await h.result);
  assert.deepEqual(h.log, ["connect srv-1", "probe", "checkout", "dispose remote"], "nothing fetched or made");
  return result;
};

test("a mapped checkout of another repository gets nothing fetched or created", async () => {
  for (const origin of [
    "HB-ORIGIN git@example.com:someone/else.git",
    "HB-ORIGIN git@example.com:/owner/repo.git",
    "HB-ORIGIN /srv/git/repo.git",
    "HB-ORIGIN",
  ]) {
    for (const fetchFirst of [true, false]) {
      const checkoutLines = [origin, "HB-PREFIX", "HB-SEED no"];
      const result = await refusedCheckout({ checkoutLines }, { fetchFirst });
      assert.match(result.error, /origin of the mapped checkout on that host is not example\.com\/owner\/repo/, origin);
    }
  }
});

test("allowScripts does not let another repository through", async () => {
  const checkoutLines = ["HB-ORIGIN https://example.com/someone/else", "HB-PREFIX", "HB-SEED no"];
  const target = { ...input.target, allowScripts: true };
  assert.match((await refusedCheckout({ checkoutLines }, { target })).error, /origin/);
});

test("the origin URL, with its password, is never reported", async () => {
  const lines: string[] = [];
  const h = harness({
    checkoutLines: ["HB-ORIGIN https://u:s3cret@example.com/someone/else", "HB-PREFIX", "HB-SEED no"],
  });
  h.deps.log = (line) => lines.push(line);
  const result = failed(await placeRemote(h.deps, input, signal()));
  assert.doesNotMatch(JSON.stringify([result, lines]), /s3cret|someone/);
});

test("a report about the checkout that is not exactly as expected is refused", async () => {
  for (const checkoutLines of [
    [],
    [ORIGIN],
    [ORIGIN, "HB-PREFIX"],
    [ORIGIN, "wrapped-tail", "HB-PREFIX", "HB-SEED no"],
    [ORIGIN, "HB-PREFIX", "HB-SEED no", "more"],
  ]) {
    const result = await refusedCheckout({ checkoutLines });
    assert.match(result.error, /could not be read/, checkoutLines.join("|"));
  }
});

test("a mapped path below the top of its checkout is refused without allowScripts", async () => {
  const checkoutLines = [ORIGIN, "HB-PREFIX packages/app/", "HB-SEED no"];
  assert.match((await refusedCheckout({ checkoutLines })).error, /not the top.*allowScripts/);
  const target = { ...input.target, allowScripts: true };
  assert.ok((await run({ checkoutLines }, { target }).result).ok);
});

test("a paseo.json that only the mapped checkout has is refused without allowScripts", async () => {
  const checkoutLines = [ORIGIN, "HB-PREFIX", "HB-SEED yes"];
  assert.match((await refusedCheckout({ checkoutLines })).error, /would copy it.*allowScripts/);
  const target = { ...input.target, allowScripts: true };
  assert.ok((await run({ checkoutLines }, { target }).result).ok);
  // The commit's own file is not replaced by the checkout's.
  const repo = { ...input.repo, paseoJson: { present: true, runs: null } };
  assert.ok((await run({ checkoutLines }, { repo }).result).ok);
});

test("the checkout script reports origin, prefix and paseo.json under a real /bin/sh", async (t) => {
  for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
  const root = mkdtempSync(join(tmpdir(), "hb-checkout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const h = run();
  await h.result;
  const command = h.commands[0]!.command;
  assert.equal(command.cwd, PATH);
  const report = (cwd: string) =>
    execFileSync("/bin/sh", ["-c", command.script], { cwd, env, encoding: "utf8" }).split("\n").map((l) => l.trim()).filter(Boolean);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env });

  git("init", "-q");
  assert.deepEqual(report(root), ["HB-ORIGIN", "HB-PREFIX", "HB-SEED no"]);
  git("remote", "add", "origin", "https://example.com/owner/repo.git");
  git("remote", "set-url", "--add", "origin", "https://example.com/second/url.git");
  // As configured, not as insteadOf rewrites it.
  git("config", "url.https://mirror.example/.insteadOf", "https://example.com/");
  assert.deepEqual(report(root), ["HB-ORIGIN https://example.com/owner/repo.git", "HB-PREFIX", "HB-SEED no"]);
  mkdirSync(join(root, "sub"));
  symlinkSync("nowhere", join(root, "sub", "paseo.json"));
  assert.deepEqual(report(join(root, "sub")).slice(1), ["HB-PREFIX sub/", "HB-SEED yes"]);
  writeFileSync(join(root, "paseo.json"), "{}");
  assert.equal(report(root)[2], "HB-SEED yes");
});
