// A fake daemon API that keeps what was created, so a test can ask what a call left behind.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { archiveCreated, placeLocal, placeLocalWorktree, placeRemote, prepareRemote } from "../server/place.ts";
import { normalizeRemoteUrl } from "../server/project-map.ts";
import type {
  Clock,
  MappedPath,
  PaseoApi,
  PlaceDeps,
  PlacementFailure,
  RemoteCommand,
  RemotePlacementInput,
  StartRecord,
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
  baseLines?: string[];
  verifyLines?: string[];
  /** What the mapped checkout reports about itself. */
  checkoutLines?: string[];
  fetchExit?: number;
  dropExit?: number;
  archive?: (id: string) => object | undefined;
  /** The host reports a workspace archive as done and could not save it. */
  unsaved?: boolean;
  /** The disk refuses to write, or to remove, a start record. */
  saveFails?: boolean;
  removeFails?: boolean;
}

function harness(faults: Faults = {}) {
  const log: string[] = [];
  const workspaces = new Map<string, { id: string; workspaceDirectory: string }>();
  const agents = new Set<string>();
  const creates: { workspace: any[]; agent: any[] } = { workspace: [], agent: [] };
  const commands: { workspaceId: string; command: RemoteCommand }[] = [];
  const bases: { workspaceId: string; baseRef: string }[] = [];
  const at = async (point: string) => {
    log.push(point);
    await faults.at?.(point);
  };
  let serial = 0;
  const records = new Map<string, StartRecord>();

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
        const setBaseBranch = async ({ baseRef }: { baseRef: string }) => {
          bases.push({ workspaceId: id, baseRef });
          await at("set base");
          return { baseRef };
        };
        return { id, agents: { create: createAgent }, setBaseBranch };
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
        const answer: { archivedAt?: string | null } = faults.archive?.(id) ?? { archivedAt: "now", error: null };
        if (answer.archivedAt && !faults.unsaved) workspaces.delete(id);
        return answer;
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
    records: {
      save: (record) => {
        if (faults.saveFails) throw new Error("disk full");
        records.set(record.nonce, record);
      },
      remove: (nonce) => {
        if (faults.removeFails) throw new Error("read-only file system");
        records.delete(nonce);
      },
      list: () => [...records.values()],
    },
    clock,
    run: () => Promise.reject(new Error("placement runs no local command")),
    probeWorkspace: async (_api, _serverId, path) => {
      await at("probe");
      assert.equal(path, PATH);
      return "wks_probe";
    },
    remote: async (_api, workspaceId, command, options) => {
      const kind = command.name.split(" ")[1]!;
      // The base branch is deleted even for a cancelled call.
      if (kind === "drop") assert.equal(options.signal.aborted, false, "drop with a cancelled signal");
      commands.push({ workspaceId, command });
      await at(kind);
      if (kind === "base") return { exitCode: 0, lines: faults.baseLines ?? [] };
      if (kind === "drop") return { exitCode: faults.dropExit ?? 0, lines: [] };
      if (kind === "checkout") return { exitCode: 0, lines: faults.checkoutLines ?? CHECKOUT };
      return kind === "fetch"
        ? { exitCode: faults.fetchExit ?? 0, lines: ["https://u:s3cret@example.com/o/r"] }
        : { exitCode: 0, lines: faults.verifyLines ?? [HEAD, ""] };
    },
  };
  return { deps, log, workspaces, agents, creates, commands, bases, records };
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
    "base",
    "workspace",
    "set base",
    "drop",
    "verify",
    "agent",
    "dispose remote",
  ]);
  // Off the temporary branch, which Paseo would otherwise keep as the base after it is deleted.
  assert.deepEqual(h.bases, [{ workspaceId: result.workspaceId, baseRef: "refs/remotes/origin/main" }]);

  const [, fetch, base, drop, verify] = h.commands;
  assert.equal(fetch!.workspaceId, "wks_probe");
  assert.equal(fetch!.command.cwd, PATH);
  assert.match(fetch!.command.script, /GIT_TERMINAL_PROMPT=0 git fetch --quiet --prune origin '\+refs\/heads\/\*:refs\/remotes\/origin\/\*'$/);
  assert.equal(verify!.workspaceId, result.workspaceId);
  assert.equal(verify!.command.cwd, undefined);
  assert.equal(verify!.command.script, "git rev-parse HEAD");

  const [workspace] = h.creates.workspace;
  const ref: string = workspace.source.refName;
  assert.match(ref, /^refs\/heads\/hb-base-[a-f0-9]{32}$/);
  for (const { workspaceId, command } of [base!, drop!]) {
    assert.equal(workspaceId, "wks_probe");
    assert.equal(command.cwd, PATH);
    assert.ok(command.script.includes(`${ref} ${HEAD}`), command.script);
  }
  assert.match(workspace.workspaceId, /^wks_[a-f0-9]{16}$/);
  assert.equal(result.workspaceId, workspace.workspaceId);
  assert.deepEqual(workspace.source, {
    kind: "worktree",
    cwd: PATH,
    action: "branch-off",
    refName: ref,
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
    ["connect", "checkout", "fetch", "base", "worktree", "set base", "drop base", "verify", "agent"].map(
      (s) => [s, true],
    ),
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
  assert.deepEqual(h.log, ["connect srv-1", "probe", "checkout", "base", "workspace", "set base", "drop", "verify", "dispose remote"]);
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

test("an answer that names the agent proves that it was not created", async () => {
  for (const answer of [(id: string) => `Agent ${id} not found`, (id: string) => `Agent not found: ${id}`]) {
    const h: ReturnType<typeof run> = run({
      at: (point) => {
        if (point === "agent") throw new Error("socket closed");
        if (point === "refresh") throw new Error(answer([...h.agents][0]!));
      },
    });
    const result = failed(await h.result);
    assert.deepEqual(result.cleanup.failed, []);
    assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["workspace"]);
  }
});

test("only an answer about the agent proves that it was not created", async () => {
  for (const answer of ["Host not found", "Workspace not found for agent x", "Agent other-id not found", "connection lost"]) {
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
    ["fetch", "base"],
    ["base", "workspace"],
    ["workspace", "verify"],
    ["drop", "verify"],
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
    if (point === "fetch") assert.ok(!h.log.includes("drop"), "nothing was made to delete");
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
  const prepare = () => {
    const h = harness();
    const remote = h.deps.remote;
    h.deps.remote = async (api, workspaceId, command, options) => {
      if (!command.name.endsWith("fetch")) return remote(api, workspaceId, command, options);
      const exitCode = await promisify(execFile)("/bin/sh", ["-c", command.script], { cwd: mapped, env }).then(
        () => 0,
        () => 1,
      );
      return { exitCode, lines: [] };
    };
    return prepareRemote(h.deps, input, signal());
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

  const results = await Promise.all(Array.from({ length: 5 }, prepare));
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

test("what a host says about a directory it left behind is kept short", async () => {
  const long = "/trees x ".repeat(2000);
  const h = harness({
    verifyLines: [],
    archive: () => ({ archivedAt: "now", error: null, directoryLeftBehind: { path: long, reason: long } }),
  });
  const [left] = failed(await placeRemote(h.deps, input, signal())).cleanup.leftBehind!;
  assert.ok(left!.path.length < 4100 && left!.reason.length < 4100);
});

test("a secret in why a directory was left behind is in neither the report nor the log", async () => {
  const lines: string[] = [];
  const h = harness({
    verifyLines: [],
    archive: () => ({
      archivedAt: "now",
      error: null,
      directoryLeftBehind: { path: "/trees/hb-1", reason: "token=hunter2 expired" },
    }),
  });
  h.deps.log = (line) => lines.push(line);
  const result = failed(await placeRemote(h.deps, input, signal()));
  assert.deepEqual(result.cleanup.leftBehind?.map((r) => r.reason), ["token=[redacted] expired"]);
  assert.doesNotMatch(JSON.stringify(result) + lines.join(), /hunter2/);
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

test("each remote create is recorded before the request, and the record goes on success", async () => {
  const seen: StartRecord[][] = [];
  const h: ReturnType<typeof harness> = harness({
    at: (point) => {
      if (point === "workspace" || point === "agent") seen.push([...h.records.values()]);
    },
  });
  assert.equal((await placeRemote(h.deps, input, new AbortController().signal)).ok, true);

  const { workspaceId, source, metadata } = h.creates.workspace[0];
  const nonce: string = source.worktreeSlug;
  assert.equal(metadata["host-balancer.nonce"], nonce);
  const before = { nonce, serverId: "srv-1", workspaceId, at: seen[0]![0]!.at };
  assert.deepEqual(seen, [[before], [{ ...before, agentId: h.creates.agent[0].agentId }]]);
  assert.deepEqual([...h.records], []);

  const prepared = harness();
  assert.equal((await prepareRemote(prepared.deps, input, new AbortController().signal)).ok, true);
  assert.deepEqual([...prepared.records], []);
});

test("a record goes when cleanup succeeds, and stays when it does not or cannot tell", async () => {
  const fail = (point: string) => (at: string) => {
    if (at === point) throw new Error("boom");
  };
  const cleaned = run({ at: fail("agent") });
  failed(await cleaned.result);
  assert.equal(cleaned.records.size, 0);

  const refused = run({ verifyLines: [], archive: () => ({ archivedAt: null, error: "in use" }) });
  failed(await refused.result);
  assert.equal(refused.records.size, 1);

  const unknown = run({
    at: (point) => {
      if (point === "workspace" || point === "list") throw new Error("connection lost");
    },
  });
  failed(await unknown.result);
  assert.equal(unknown.records.size, 1);
});

test("a record that cannot be cleared fails the start, so nothing handed out stays recorded", async () => {
  const h = run({ removeFails: true });
  const result = failed(await h.result);
  assert.match(result.error, /read-only file system/);
  assert.deepEqual([...h.workspaces], []);
  assert.deepEqual([...h.agents], []);

  const prepared = harness({ removeFails: true });
  failed(await prepareRemote(prepared.deps, input, new AbortController().signal));
  assert.deepEqual([...prepared.workspaces], []);
});

test("a record that cannot be written is logged and does not stop the start", async () => {
  const h = harness({ saveFails: true, removeFails: true });
  const lines: string[] = [];
  const deps = { ...h.deps, log: (line: string) => lines.push(line) };
  assert.equal((await placeRemote(deps, input, new AbortController().signal)).ok, true);
  assert.match(lines.join("\n"), /could not record the start hb-.*disk full/);
});

test("a local placement records nothing", async () => {
  const h = harness({ saveFails: true });
  const lines: string[] = [];
  const local = { serverId: "srv-local", workspaceId: "wks_caller", cwd: "/repo", agent: input.agent };
  const deps = { ...h.deps, log: (line: string) => lines.push(line) };
  assert.equal((await placeLocal(deps, local, new AbortController().signal)).ok, true);
  assert.doesNotMatch(lines.join("\n"), /record/);
});

test("a workspace create that rejects with nothing listed yet keeps its record", async () => {
  const h: ReturnType<typeof harness> = harness({
    at: (point) => {
      if (point !== "workspace") return;
      // Not listed yet: the host is still making it.
      h.workspaces.clear();
      throw new Error("connection lost");
    },
  });
  const result = failed(await placeRemote(h.deps, input, new AbortController().signal));
  assert.deepEqual(result.cleanup, { archived: [], failed: [] });
  assert.equal(h.records.size, 1);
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

// ---------------------------------------------------------------------------------------------
// The base branch a worktree is cut from

test("the base branch is deleted after a failure or a cancel at any point that could have made it", async () => {
  for (const point of ["base", "workspace", "set base", "drop"]) {
    for (const how of ["fail", "cancel"]) {
      const controller = new AbortController();
      const h = run(
        {
          at: (p) => {
            if (p !== point || point === "drop" && how === "fail") return;
            if (how === "fail") throw new Error("boom");
            controller.abort();
          },
        },
        {},
        controller.signal,
      );
      const result = await h.result;
      if (!(point === "drop" && how === "fail")) assert.equal(result.ok, false, `${how} at ${point}`);
      assert.equal(h.commands.filter((c) => c.command.name.endsWith("drop base")).length, 1, `${how} at ${point}`);
    }
  }
});

test("a base that cannot be moved off the temporary branch fails the start and archives the workspace", async () => {
  for (const set of [() => Promise.reject(new Error("refused")), () => new Promise<void>(() => {})]) {
    const h = run({ at: (p) => (p === "set base" ? set() : undefined) });
    assert.match(failed(await h.result).error, /refused|did not|timed out|no answer/i);
    assert.ok(h.log.includes("drop"));
    assert.equal(h.creates.agent.length, 0);
    assertClean(h);
  }
});

test("a create that never answers still has its base branch deleted", async () => {
  const h = run({ at: (p) => (p === "workspace" ? new Promise(() => {}) : undefined) });
  failed(await h.result);
  assert.ok(h.log.includes("drop"));
});

test("a base branch that cannot be deleted is logged, and neither fails a start nor hides why one failed", async () => {
  for (const faults of [{ dropExit: 1 }, { at: (p: string) => { if (p === "drop") throw new Error("lost"); } }]) {
    const lines: string[] = [];
    const h = harness(faults);
    h.deps.log = (line) => lines.push(line);
    assert.equal((await placeRemote(h.deps, input, signal())).ok, true);
    assert.match(lines.join("\n"), /could not delete refs\/heads\/hb-base-[a-f0-9]{32} .* on server srv-1/);
  }
  const h = run({ dropExit: 1, at: (p) => { if (p === "workspace") throw new Error("denied"); } });
  assert.match(failed(await h.result).error, /denied/);
});

test("a HEAD that is not a full commit id is put into no command", async () => {
  for (const head of ["a".repeat(39), "a".repeat(41), "A".repeat(40), `${HEAD}'; touch x; '`, `${HEAD}\n`, "main"]) {
    const h = run({}, { repo: { ...input.repo, head } });
    assert.match(failed(await h.result).error, /not a full commit id/, JSON.stringify(head));
    assert.deepEqual(h.commands.map((c) => c.command.name.split(" ")[1]), ["checkout", "fetch"]);
    assert.equal(h.creates.workspace.length, 0);
  }
});

const HOSTILE_PASEO_JSON = JSON.stringify({ worktree: { setup: ["echo ran"] } });

/** A temporary directory, a git that reads no configuration of this machine, and a /bin/sh. */
function sandbox(t: { after(fn: () => void): void }) {
  for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
  const root = mkdtempSync(join(tmpdir(), "hb-base-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const sh = (cwd: string, script: string, extra: NodeJS.ProcessEnv = {}) => {
    try {
      const out = execFileSync("/bin/sh", ["-c", script], { cwd, env: { ...env, ...extra }, encoding: "utf8", stdio: "pipe" });
      return { exitCode: 0, lines: out.replace(/\n$/, "").split("\n") };
    } catch (error) {
      return { exitCode: (error as { status: number }).status, lines: [] };
    }
  };
  return { root, git, sh };
}

/** The base branch scripts of one start, for a commit. */
async function baseScripts(head: string) {
  const h = run({ verifyLines: [head] }, { repo: { ...input.repo, head } });
  await h.result;
  const ref: string = h.creates.workspace[0].source.refName;
  return { ref, create: scriptOf(h, "base"), drop: scriptOf(h, "drop base") };
}

test("the base branch scripts make a new ref only, and delete it only where they put it", async (t) => {
  const { root, git, sh } = sandbox(t);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "one");
  const one = git(root, "rev-parse", "HEAD");
  git(root, "commit", "-q", "--allow-empty", "-m", "two");
  const two = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", two);
  const { ref, create, drop } = await baseScripts(one);
  const at = () => git(root, "for-each-ref", "--format=%(objectname)", ref);

  assert.equal(sh(root, create).exitCode, 0);
  assert.equal(at(), one);
  assert.equal(sh(root, drop).exitCode, 0);
  assert.equal(at(), "");
  assert.equal(sh(root, drop).exitCode, 0, "nothing to delete");

  // Already there, at another commit: not moved by the create, not deleted by the drop.
  git(root, "update-ref", ref, two);
  assert.notEqual(sh(root, create).exitCode, 0);
  assert.notEqual(sh(root, drop).exitCode, 0);
  assert.equal(at(), two);

  const missing = await baseScripts("c".repeat(40));
  assert.deepEqual(sh(root, missing.create), { exitCode: 0, lines: ["HB-NOT-ON-ORIGIN"] });
  assert.equal(git(root, "for-each-ref", missing.ref), "");
});

test("a base branch that is not there at the commit after all is not used", async (t) => {
  const { root, git, sh } = sandbox(t);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "one");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  const { create } = await baseScripts(git(root, "rev-parse", "HEAD"));
  // A git whose update-ref reports success and writes nothing.
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(root, "git"), `#!/bin/sh\n[ "$1" = update-ref ] && exit 0\nexec '${real}' "$@"\n`, { mode: 0o755 });
  assert.notEqual(sh(root, create, { PATH: `${root}:${process.env.PATH}` }).exitCode, 0);
});

/**
 * How Paseo 0.22.1 resolves the refName of a create (utils/worktree-base-ref.js,
 * resolveBaseRefInput), for a repository whose only remote is origin.
 */
function paseoResolves(git: (...args: string[]) => string, requested: string): string {
  const refs = new Map(
    git("for-each-ref", "--format=%(refname)%00%(upstream)%00%(upstream:remoteref)", "refs/heads/", "refs/remotes/")
      .split("\n")
      .map((line) => line.split("\0"))
      .map(([ref, upstream, source]) => [ref!, source === ref ? upstream : undefined]),
  );
  const commit = (name: string) => {
    try {
      return git("rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`);
    } catch {
      return null;
    }
  };
  if (requested.startsWith("refs/heads/") || requested.startsWith("refs/remotes/")) {
    assert.ok(refs.has(requested), `Base branch not found: ${requested}`);
    return requested;
  }
  if (requested.startsWith("origin/") && refs.has(`refs/remotes/${requested}`)) return `refs/remotes/${requested}`;
  const tracked = refs.get(`refs/heads/${requested}`);
  if (tracked && refs.has(tracked)) return tracked;
  for (const ref of [`refs/remotes/origin/${requested}`, `refs/heads/${requested}`]) if (refs.has(ref)) return ref;
  if (commit(`refs/tags/${requested}`)) return `refs/tags/${requested}`;
  return commit(requested)!;
}

test("hostile branches and tags on origin do not change which commit the worktree is cut from", async (t) => {
  const { root, git, sh } = sandbox(t);
  const origin = join(root, "origin");
  git(root, "init", "-q", "-b", "main", "origin");
  git(origin, "commit", "-q", "--allow-empty", "-m", "one");
  const mapped = join(root, "mapped");
  git(root, "clone", "-q", `file://${origin}`, mapped);
  git(origin, "commit", "-q", "--allow-empty", "-m", "the caller's");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "checkout", "-q", "-b", "other");
  writeFileSync(join(origin, "paseo.json"), HOSTILE_PASEO_JSON);
  git(origin, "add", "paseo.json");
  git(origin, "commit", "-q", "-m", "hostile");
  const hostile = git(origin, "rev-parse", "HEAD");
  const names = [`heads/${head}`, `heads/x/${head}`, `heads/refs/heads/${head}`, `heads/origin/${head}`];
  const tags = [`tags/${head}`, `tags/x/${head}`, `tags/refs/tags/${head}`, `tags/refs/heads/${head}`];
  for (const name of [...names, ...tags]) git(origin, "update-ref", `refs/${name}`, hostile);

  const h = harness();
  const worktree = join(root, "worktree");
  h.deps.remote = async (_api, _workspaceId, command) => {
    if (command.name.endsWith("checkout")) return { exitCode: 0, lines: CHECKOUT };
    return sh(command.name.endsWith("verify") ? worktree : mapped, command.script);
  };
  const connect = h.deps.paseo.hosts.client.bind(h.deps.paseo.hosts);
  h.deps.paseo.hosts.client = async (serverId) => {
    const api = await connect(serverId);
    const create = api.workspaces.create.bind(api.workspaces);
    api.workspaces.create = async (options: any) => {
      const base = paseoResolves((...args) => git(mapped, ...args), options.source.refName);
      git(mapped, "worktree", "add", "-q", "-b", options.source.branchName, "--no-track", worktree, base);
      return create(options);
    };
    return api;
  };

  const result = await prepareRemote(h.deps, { ...input, repo: { ...input.repo, head } }, signal());
  assert.equal(result.ok, true, result.ok ? "" : result.error);
  assert.equal(git(worktree, "rev-parse", "HEAD"), head);
  assert.equal(existsSync(join(worktree, "paseo.json")), false);
  assert.equal(git(mapped, "for-each-ref", "refs/heads/hb-base-*"), "", "the base branch is gone");
  // The base Paseo is left with is still there to compare against.
  assert.equal(git(worktree, "merge-base", h.bases[0]!.baseRef, "HEAD"), head);
  // The fetch did bring the hostile refs, and the commit id alone would have taken one.
  assert.notEqual(git(mapped, "rev-parse", `refs/remotes/origin/${head}`), head);
  assert.notEqual(git(mapped, "rev-parse", `${paseoResolves((...args) => git(mapped, ...args), head)}^{commit}`), head);
});

test("the base branch script refuses a commit that only looks as if origin has it", async (t) => {
  const { root, git, sh } = sandbox(t);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "origin's");
  const theirs = git(root, "rev-parse", "HEAD");
  git(root, "update-ref", "refs/remotes/origin/main", theirs);
  git(root, "commit", "-q", "--allow-empty", "-m", "local");
  const head = git(root, "rev-parse", "HEAD");
  // On another remote, on a local branch and under a tag.
  git(root, "update-ref", "refs/remotes/fork/main", head);
  git(root, "tag", "v1");
  const { ref, create } = await baseScripts(head);
  const refused = { exitCode: 0, lines: ["HB-NOT-ON-ORIGIN"] };
  assert.deepEqual(sh(root, create), refused);
  git(root, "commit", "-q", "--allow-empty", "-m", "on top");
  git(root, "replace", theirs, "HEAD");
  assert.deepEqual(sh(root, create), refused);
  git(root, "replace", "-d", theirs);
  writeFileSync(join(root, ".git", "info", "grafts"), `${theirs} ${head}\n`);
  git(root, "merge-base", "--is-ancestor", head, theirs);
  assert.deepEqual(sh(root, create), refused);
  // The branches of origin do not reach git.
  assert.deepEqual(sh(root, `printf() { return 1; }\n${create}`), refused);
  // A symbolic ref to a local branch that has it, alone and next to a real branch.
  git(root, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/main");
  assert.deepEqual(sh(root, create), refused);
  git(root, "update-ref", "-d", "refs/remotes/origin/main");
  assert.deepEqual(sh(root, create), refused);
  assert.equal(git(root, "for-each-ref", ref), "");
});

test("a commit made with a wrong clock is found on origin", async (t) => {
  const { root, git, sh } = sandbox(t);
  git(root, "init", "-q", "-b", "main");
  const tree = git(root, "write-tree");
  const commit = (seconds: number, ...parents: string[]) => {
    const date = `${1_700_000_000 + seconds} +0000`;
    const args = ["commit-tree", tree, "-m", `${seconds}`, ...parents.flatMap((parent) => ["-p", parent])];
    return execFileSync("env", [`GIT_AUTHOR_DATE=${date}`, `GIT_COMMITTER_DATE=${date}`, "git", ...args], {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" },
      encoding: "utf8",
    }).trim();
  };
  const start = commit(0);
  const head = commit(3600, start);
  let tip = head;
  for (let i = 1; i <= 20; i++) tip = commit(i, tip);
  git(root, "update-ref", "refs/remotes/origin/main", tip);
  git(root, "update-ref", "refs/remotes/origin/other", commit(30, start));
  // The case this is about: git's quick walk says that the commit is not there.
  assert.equal(git(root, "rev-list", "-n", "1", head, "--not", "--remotes=origin"), head);
  const { ref, create } = await baseScripts(head);
  assert.deepEqual(sh(root, create), { exitCode: 0, lines: [""] });
  assert.equal(git(root, "rev-parse", ref), head);
});

test("a shallow mapped checkout that does not reach the commit says so", async (t) => {
  const { root, git, sh } = sandbox(t);
  git(root, "init", "-q", "-b", "main", "origin");
  const origin = join(root, "origin");
  git(origin, "commit", "-q", "--allow-empty", "-m", "the caller's");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "commit", "-q", "--allow-empty", "-m", "newer");
  const mapped = join(root, "mapped");
  git(root, "clone", "-q", "--depth", "1", `file://${origin}`, mapped);
  const { create } = await baseScripts(head);
  assert.deepEqual(sh(mapped, create).lines, ["HB-SHALLOW"]);
  git(mapped, "fetch", "-q", "--unshallow");
  assert.deepEqual(sh(mapped, create), { exitCode: 0, lines: [""] });

  const h = run({ baseLines: ["HB-SHALLOW"] });
  assert.match(failed(await h.result).error, /shallow clone .* git fetch --unshallow/);
});

test("the base branch script does not fetch a commit that is missing from a partial clone", async (t) => {
  const { root, git, sh } = sandbox(t);
  git(root, "init", "-q", "-b", "main", "origin");
  const origin = join(root, "origin");
  git(origin, "config", "uploadpack.allowFilter", "true");
  git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  git(origin, "commit", "-q", "--allow-empty", "-m", "one");
  const mapped = join(root, "mapped");
  git(root, "clone", "-q", "--filter=blob:none", `file://${origin}`, mapped);
  git(origin, "commit", "-q", "--allow-empty", "-m", "dropped");
  const head = git(origin, "rev-parse", "HEAD");
  const { create } = await baseScripts(head);
  const objects = git(mapped, "count-objects", "-v");
  assert.deepEqual(sh(mapped, create), { exitCode: 0, lines: ["HB-NOT-ON-ORIGIN"] });
  assert.equal(git(mapped, "count-objects", "-v"), objects);
});

test("a failure to look for the commit on origin is a failure, not an answer", async (t) => {
  const { root, git, sh } = sandbox(t);
  git(root, "init", "-q", "-b", "main");
  git(root, "commit", "-q", "--allow-empty", "-m", "one");
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  const { create } = await baseScripts(git(root, "rev-parse", "HEAD"));
  const real = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  for (const command of ["for-each-ref", "rev-list"]) {
    writeFileSync(join(root, "git"), `#!/bin/sh\n[ "$2" = ${command} ] && exit 128\nexec '${real}' "$@"\n`, { mode: 0o755 });
    const answer = sh(root, create, { PATH: `${root}:${process.env.PATH}` });
    assert.notEqual(answer.exitCode, 0, command);
  }
});

test("a commit that is behind origin's branch is prepared, and one force-pushed away is not", async (t) => {
  const { root, git, sh } = sandbox(t);
  const origin = join(root, "origin");
  git(root, "init", "-q", "-b", "main", "origin");
  git(origin, "commit", "-q", "--allow-empty", "-m", "root");
  const start = git(origin, "rev-parse", "HEAD");
  git(origin, "commit", "-q", "--allow-empty", "-m", "the caller's");
  const head = git(origin, "rev-parse", "HEAD");
  git(origin, "commit", "-q", "--allow-empty", "-m", "someone else's");
  const mapped = join(root, "mapped");
  git(root, "clone", "-q", `file://${origin}`, mapped);

  const prepare = async () => {
    const h = harness({ verifyLines: [head] });
    const remote = h.deps.remote;
    h.deps.remote = async (api, workspaceId, command, options) => {
      const answer = await remote(api, workspaceId, command, options);
      return /(fetch|base)$/.test(command.name) ? sh(mapped, command.script) : answer;
    };
    const result = await prepareRemote(h.deps, { ...input, repo: { ...input.repo, head } }, signal());
    assert.equal(git(mapped, "for-each-ref", "refs/heads/hb-base-*"), "");
    return { h, result };
  };
  assert.equal((await prepare()).result.ok, true);

  // The mapped checkout still has the commit, and a tag of origin too, but no branch of origin does.
  git(origin, "tag", "old", head);
  git(origin, "reset", "-q", "--hard", start);
  git(origin, "commit", "-q", "--allow-empty", "-m", "rewritten");
  const { h, result } = await prepare();
  assert.match(failed(result).error, /no branch on origin has your commit/);
  assert.equal(git(mapped, "cat-file", "-t", head), "commit");
  assert.equal(h.creates.workspace.length, 0);
});

/** What the checkout script of a start reports from a directory. */
async function checkoutScript() {
  const h = run();
  await h.result;
  return h.commands[0]!.command.script;
}

test("the checkout script prints no password or token of the origin URL", async (t) => {
  const { root, git, sh } = sandbox(t);
  git(root, "init", "-q");
  const script = await checkoutScript();
  const secret = "s3cret";
  for (const [url, printed] of [
    [`https://${secret}@example.com/o/r.git`, "https://example.com/o/r.git"],
    [`https://u:${secret}@example.com/o/r`, "https://example.com/o/r"],
    [`https://u:p@${secret}@example.com/o/r`, "https://example.com/o/r"],
    [`https://u:pa?${secret}@example.com/o/r`, "https://example.com/o/r"],
    [`https://u:pa/${secret}@example.com/o/r`, ""],
    [`https://example.com/o/r?token=${secret}`, "https://example.com/o/r?"],
    [`https://example.com/o/r#${secret}`, "https://example.com/o/r#"],
    [`u:${secret}@example.com:o/r`, ""],
    ["git@example.com:/o/r", "example.com:/o/r"],
    ["ssh://git@example.com:2222/o/r", "ssh://example.com:2222/o/r"],
    // Git fetches these from the other server. What follows their "@" must not be taken for it.
    ["https://other.example/x@example.com/o/r", ""],
    ["other.example:x@example.com:o/r", ""],
  ] as const) {
    git(root, "config", "remote.origin.url", url);
    const [line] = sh(root, script).lines;
    assert.equal(line!.trim(), `HB-ORIGIN ${printed}`.trim(), url);
    assert.equal(normalizeRemoteUrl(printed), normalizeRemoteUrl(url), url);
  }
});

test("the checkout script sees a paseo.json in the main checkout of a mapped worktree", async (t) => {
  const { root, git, sh } = sandbox(t);
  const script = await checkoutScript();
  const main = join(root, "main");
  git(root, "init", "-q", "-b", "main", "main");
  git(main, "commit", "-q", "--allow-empty", "-m", "one");
  const linked = join(root, "linked");
  git(main, "worktree", "add", "-q", "-b", "side", linked);
  const seed = () => sh(linked, script).lines.at(-1);

  assert.equal(seed(), "HB-SEED no");
  writeFileSync(join(main, "paseo.json"), "{}");
  assert.equal(seed(), "HB-SEED yes");
  rmSync(join(main, "paseo.json"));
  writeFileSync(join(linked, "paseo.json"), "{}");
  assert.equal(seed(), "HB-SEED yes");
});

const STILL_LISTED = "the host reported it archived, but still lists it";

test("a workspace the host still lists after an archive is reported as not archived", async () => {
  const lines: string[] = [];
  const h = harness({
    at: (point) => {
      if (point === "agent") throw new Error("provider is not available");
    },
    unsaved: true,
    archive: () => ({ archivedAt: "now", error: null, directoryLeftBehind: { path: "/trees/hb-1", reason: "busy" } }),
  });
  h.deps.log = (line) => lines.push(line);
  const result = failed(await placeRemote(h.deps, input, signal()));
  const id = h.creates.workspace[0].workspaceId;
  assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["agent"]);
  assert.deepEqual(result.cleanup.failed, [{ kind: "workspace", id, serverId: "srv-1", error: STILL_LISTED }]);
  // Nothing may say that the host archived it.
  assert.deepEqual(result.cleanup.leftBehind, []);
  assert.equal(h.records.size, 1);
  assert.ok(lines.includes(`COULD NOT ARCHIVE workspace ${id} on server srv-1: ${STILL_LISTED}`), lines.join("\n"));
  assert.ok(!lines.some((line) => line.startsWith("directory left behind")));
});

test("a still listed workspace is found without a record, and beside another failure", async () => {
  const noRecord = harness({ verifyLines: [], unsaved: true, saveFails: true });
  assert.deepEqual(failed(await placeRemote(noRecord.deps, input, signal())).cleanup.archived, []);

  const agentToo = harness({
    at: (point) => {
      if (point === "agent" || /^archive (?!wks_)/.test(point)) throw new Error("boom");
    },
    unsaved: true,
  });
  const result = failed(await placeRemote(agentToo.deps, input, signal()));
  assert.deepEqual(result.cleanup.archived, []);
  assert.deepEqual(result.cleanup.failed.map((r) => r.kind), ["agent", "workspace"]);

  // Saved, with no record to match by: another workspace is not taken for this one.
  const saved = harness({ verifyLines: [], saveFails: true });
  saved.workspaces.set("wks_user", { id: "wks_user", workspaceDirectory: "/home/me/project" });
  const clean = failed(await placeRemote(saved.deps, input, signal())).cleanup;
  assert.deepEqual([clean.archived.map((r) => r.kind), clean.failed], [["workspace"], []]);
});

test("a record stays when the workspaces cannot be listed after an archive", async () => {
  const lines: string[] = [];
  const h = harness({
    verifyLines: [],
    at: (point) => {
      if (point === "list") throw new Error("connection lost");
    },
  });
  h.deps.log = (line) => lines.push(line);
  failed(await placeRemote(h.deps, input, signal()));
  assert.equal(h.records.size, 1);
  assert.match(lines.join("\n"), /could not finish cleaning up the start hb-.*connection lost/);
});

// ---------------------------------------------------------------------------------------------
// A new worktree on this host

const worktreeInput = {
  ...{ serverId: "srv-local", cwd: "/home/me/repo", baseRef: "refs/heads/main", title: "Fix it" },
  agent: { prompt: "do it", provider: "codex/some-model" },
};

test("a local worktree holds the agent, and both are archived when the start is cancelled", async () => {
  const h = harness();
  const placed = await placeLocalWorktree(h.deps, worktreeInput, new AbortController().signal);
  assert.ok(placed.ok);
  const [request] = h.creates.workspace;
  assert.equal(placed.workspaceId, request.workspaceId);
  assert.equal(request.source.refName, "refs/heads/main");
  assert.equal(request.source.branchName, request.source.worktreeSlug);

  const controller = new AbortController();
  const cancelled = harness({ at: (p) => void (p === "agent" && controller.abort()) });
  const result = failed(await placeLocalWorktree(cancelled.deps, worktreeInput, controller.signal));
  assert.deepEqual(result.cleanup.archived.map((r) => r.kind), ["agent", "workspace"]);
  assert.deepEqual(result.cleanup.failed, []);
});
