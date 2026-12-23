// A fake daemon API that keeps what was created, so a test can ask what a call left behind.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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

interface Faults {
  /** Runs at each point the call reaches, with that point's name. May throw or never settle. */
  at?: (point: string) => unknown;
  /** The host ignores the id the caller chose. */
  ignoreIds?: boolean;
  /** The host names the worktree directory itself. */
  ownDirectoryNames?: boolean;
  verifyLines?: string[];
  fetchExit?: number;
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
      const kind = command.name.endsWith("fetch") ? "fetch" : "verify";
      commands.push({ workspaceId, command });
      await at(kind);
      return kind === "fetch"
        ? { exitCode: faults.fetchExit ?? 0, lines: ["https://u:s3cret@example.com/o/r"] }
        : { exitCode: 0, lines: faults.verifyLines ?? [HEAD, ""] };
    },
  };
  return { deps, log, workspaces, agents, creates, commands };
}

const input: RemotePlacementInput = {
  target: { host: { serverId: "srv-1", label: "tower", isLocal: false }, path: PATH },
  repo: { repoKey: "example.com/owner/repo", branch: "main", head: HEAD },
  fetchFirst: true,
  agent: { prompt: "do it", provider: "claude/some-model", modeId: "auto", title: "job" },
};

const run = (faults: Faults = {}, extra: Partial<RemotePlacementInput> = {}, signal?: AbortSignal) => {
  const h = harness(faults);
  const result = placeRemote(h.deps, { ...input, ...extra }, signal ?? new AbortController().signal);
  return { ...h, result };
};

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

    execFileSync("/bin/sh", ["-c", h.commands[0]!.command.script], { cwd: join(root, "clone") });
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
    "fetch",
    "workspace",
    "verify",
    "agent",
    "dispose remote",
  ]);

  const [fetch, verify] = h.commands;
  assert.equal(fetch!.workspaceId, "wks_probe");
  assert.equal(fetch!.command.cwd, PATH);
  assert.match(fetch!.command.script, /GIT_TERMINAL_PROMPT=0 git fetch --quiet origin '\+refs\/heads\/\*:refs\/remotes\/origin\/\*'$/);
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
    [["connect", true], ["fetch", true], ["worktree", true], ["verify", true], ["agent", true]],
  );
});

test("preparing creates no agent, and without fetchFirst touches no probe workspace", async () => {
  const h = harness();
  const result = await prepareRemote(
    h.deps,
    { ...input, fetchFirst: false },
    new AbortController().signal,
  );
  assert.ok(result.ok);
  assert.equal(result.head, HEAD);
  assert.equal(result.serverId, "srv-1");
  assert.deepEqual(h.log, ["connect srv-1", "workspace", "verify", "dispose remote"]);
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
    ["probe", "fetch"],
    ["fetch", "workspace"],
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
  const script = h.commands[0]!.command.script;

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
  const [fetch, verify] = h.commands.map((c) => c.command.script);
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
