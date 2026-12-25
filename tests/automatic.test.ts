import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import contribute from "../index.server.ts";
import {
  AUTOMATIC_TIMEOUT_MS,
  createAutomatic,
  INSTRUCTIONS,
  REMINDER,
} from "../server/automatic.ts";
import { runCommand, systemClock } from "../server/system.ts";
import { createSettingsSchema } from "../shared/settings.ts";
import { controlledClock } from "./clock.ts";

const REPO = "https://example.com/owner/repo.git";
const MAPPED = { [REPO]: { tower: { path: "/srv/repo" } } };
const never = () => new Promise<never>(() => {});
const settle = () => new Promise((resolve) => setImmediate(resolve));

const session = (change: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) =>
  ({
    agentId: "parent",
    background: false,
    cwd: "/work",
    labels: {},
    reason: "create",
    workspaceId: "wks_parent",
    purpose: "interactive",
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true, ...capabilities },
    ...change,
  }) as Parameters<ReturnType<typeof createAutomatic>["open"]>[0];

/** A daemon API that knows the agents named. */
const daemon = (...known: string[]) =>
  ({
    agents: { ref: (id: string) => ({ refresh: async () => (known.includes(id) ? { agent: {} } : null) }) },
  }) as unknown as Parameters<ReturnType<typeof createAutomatic>["open"]>[1];

function harness(values: object = { automatic: true, projects: MAPPED }, url = REPO) {
  const calls: { args: readonly string[]; cwd: string | undefined }[] = [];
  const log: string[] = [];
  const deps = {
    clock: controlledClock(),
    log: (line: string) => void log.push(line),
    settings: {
      read: async () => ({ status: "ready", revision: "r", values: createSettingsSchema().parse(values) }),
    },
    run: async (_command: string, args: readonly string[], options?: { cwd?: string }) => {
      calls.push({ args, cwd: options?.cwd });
      const answers: Record<string, string> = {
        "--is-inside-work-tree": "true\n",
        "HEAD": "refs/heads/main\n",
        "remote.origin.url": url && `${url}\0https://example.com/other/mirror\0`,
      };
      const stdout = answers[args.at(-1)!] ?? "";
      return { exitCode: stdout ? 0 : 1, stdout, stderr: "" };
    },
  } as unknown as Parameters<typeof createAutomatic>[0];
  return { deps, calls, log };
}

const ask = (deps: Parameters<typeof createAutomatic>[0], opened = session()) =>
  createAutomatic(deps).open(opened, daemon(), new AbortController().signal);

test("a session in a mapped repository is told to pick a host, in any form of its URL", async () => {
  for (const url of [REPO, "git@example.com:owner/repo", "https://u:s3cret@example.com/owner/repo"]) {
    const h = harness(undefined, url);
    assert.equal(await ask(h.deps), INSTRUCTIONS, url);
    assert.equal(h.calls[0]!.cwd, "/work");
    assert.deepEqual(h.log, []);
  }
});

test("no instructions unless the setting is on", async () => {
  for (const values of [{ projects: MAPPED }, { automatic: false, projects: MAPPED }]) {
    const h = harness(values);
    let lookups = 0;
    const counting = { agents: { ref: () => (lookups++, { refresh: never }) } };
    assert.equal(await createAutomatic(h.deps).open(session(), counting as any, new AbortController().signal), null);
    assert.equal(h.calls.length + lookups, 0);
  }
});

test("no instructions outside the project map", async () => {
  for (const url of ["https://example.com/owner/other", "https://example.com/other/mirror", "/a/local/path", ""]) {
    assert.equal(await ask(harness(undefined, url).deps), null, url);
  }
  assert.equal(await ask(harness({ automatic: true, projects: { [REPO]: {} } }).deps), null);
});

test("no instructions for a session that cannot use them", async () => {
  for (const opened of [
    session({ purpose: "history" }),
    session({ background: true }),
    session({}, { tools: false }),
    session({}, { appendSystemPrompt: false }),
    session({}, { disabledTools: ["pick_host"] }),
    session({}, { disabledTools: ["release_host"] }),
    session({}, { disabledTools: ["create_agent"] }),
  ]) {
    const h = harness();
    assert.equal(await ask(h.deps, opened), null);
    assert.equal(h.calls.length, 0);
  }
});

test("a session opens without instructions when the look at it fails or hangs", async () => {
  const broken = {
    "settings throw": { settings: { read: async () => Promise.reject(new Error("disk")) } },
    "settings are invalid": { settings: { read: async () => ({ status: "invalid", revision: "r", error: "x" }) } },
    "settings hang": { settings: { read: never } },
    "git throws": { run: async () => Promise.reject(new Error("no git")) },
    "git hangs": { run: never },
  };
  for (const [name, change] of Object.entries(broken)) {
    const h = harness();
    const before = h.deps.clock.now();
    assert.equal(await ask({ ...h.deps, ...change } as unknown as typeof h.deps), null, name);
    assert.ok(h.deps.clock.now() - before <= AUTOMATIC_TIMEOUT_MS, name);
  }
});

test("the look at a session has a time limit, and git is stopped then", async () => {
  const h = harness();
  h.deps.clock = controlledClock({ held: true });
  const clock = h.deps.clock as ReturnType<typeof controlledClock>;
  const signals: AbortSignal[] = [];
  h.deps.run = async (_command, _args, options) => {
    signals.push(options!.signal!);
    return never();
  };
  let result: unknown = "open";
  void ask(h.deps).then((value) => (result = value));
  await settle();
  clock.advance(AUTOMATIC_TIMEOUT_MS - 1);
  await settle();
  assert.equal(result, "open");
  assert.equal(signals[0]!.aborted, false);
  clock.advance(1);
  await settle();
  assert.equal(result, null);
  assert.equal(signals[0]!.aborted, true);
});

test("a cancelled start stops git", async () => {
  const h = harness();
  h.deps.clock = controlledClock({ held: true });
  const signals: AbortSignal[] = [];
  h.deps.run = async (_command, _args, options) => {
    signals.push(options!.signal!);
    return never();
  };
  const cancel = new AbortController();
  void createAutomatic(h.deps).open(session(), daemon(), cancel.signal).catch(() => {});
  await settle();
  cancel.abort(new Error("cancelled"));
  assert.equal(signals[0]!.aborted, true);
});

test("a daemon that does not say whether the agent is new holds the session for a second at most", async () => {
  const h = harness();
  h.deps.clock = controlledClock({ held: true });
  const clock = h.deps.clock as ReturnType<typeof controlledClock>;
  const silent = { agents: { ref: () => ({ refresh: never }) } } as unknown as ReturnType<typeof daemon>;
  let result: unknown = "open";
  void createAutomatic(h.deps).open(session(), silent, new AbortController().signal).then((value) => (result = value));
  await settle();
  clock.advance(999);
  await settle();
  assert.equal(result, "open");
  clock.advance(1);
  await settle();
  assert.equal(result, INSTRUCTIONS);
});

test("git that does not finish is not taken for a branch without an upstream", async () => {
  for (const stuck of ["HEAD", "branch.main.remote", "branch.main.merge"]) {
    const h = harness();
    const { run } = h.deps;
    // The branch tracks an unmapped repository, and origin is mapped.
    h.deps.run = async (command, args, options) => {
      const last = args.at(-1)!;
      if (last === stuck) throw new Error("timed out");
      const answers: Record<string, string> = {
        "branch.main.remote": "upstream\0",
        "branch.main.merge": "refs/heads/main\0",
        "remote.upstream.url": "https://example.com/other/repo\0",
      };
      return answers[last] ? { exitCode: 0, stdout: answers[last], stderr: "" } : run(command, args, options);
    };
    assert.equal(await ask(h.deps), null, stuck);
  }
});

const child = (parent: string, change: Record<string, unknown> = {}) =>
  session({ agentId: "child", labels: { "paseo.parent-agent-id": parent }, ...change });

function opener(h = harness(), paseo = daemon()) {
  const automatic = createAutomatic(h.deps);
  const open = (opened: ReturnType<typeof session>, api = paseo) =>
    automatic.open(opened, api, new AbortController().signal);
  return { automatic, open, h };
}
const refusal = { message: REMINDER };

test("an agent that starts another without picking a host is refused once, and never again", async () => {
  const { open, h } = opener();
  await open(session());
  await assert.rejects(open(child("parent")), refusal);
  assert.match(h.log[0]!, /reminded agent parent/);
  assert.equal(await open(child("parent")), INSTRUCTIONS);
  await open(session({ reason: "resume" }));
  assert.equal(await open(child("parent")), INSTRUCTIONS);
});

test("of two starts at once, one is refused", async () => {
  const { open } = opener();
  await open(session());
  const results = await Promise.allSettled([open(child("parent")), open(child("parent", { agentId: "other" }))]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ["fulfilled", "rejected"]);
});

test("an agent that picked a host is not refused, however long ago, also after it was closed", async () => {
  const { automatic, open } = opener();
  await open(session());
  automatic.picked("parent");
  assert.equal(await open(child("parent")), INSTRUCTIONS);
  automatic.forget("parent");
  await open(session({ reason: "resume" }));
  assert.equal(await open(child("parent")), INSTRUCTIONS);
});

test("an agent whose past is not known is not refused", async () => {
  for (const reason of ["resume", "refresh", "import"]) {
    const { open } = opener();
    assert.equal(await open(session({ reason })), INSTRUCTIONS);
    assert.equal(await open(child("parent")), INSTRUCTIONS, reason);
  }
  const { automatic, open } = opener();
  assert.equal(await open(child("stranger")), INSTRUCTIONS);
  await open(session());
  automatic.forget("parent");
  assert.equal(await open(child("parent")), INSTRUCTIONS);
});

test("an agent that was opened again is not refused, also without a close in between", async () => {
  for (const reason of ["resume", "refresh", "import"]) {
    const { open } = opener();
    await open(session());
    await open(session({ reason }));
    assert.equal(await open(child("parent")), INSTRUCTIONS, reason);
  }
  // A provider switch opens the agent as if it were new.
  const { automatic, open } = opener();
  await open(session());
  automatic.picked("parent");
  assert.equal(await open(session(), daemon("parent")), INSTRUCTIONS);
  assert.equal(await open(child("parent")), INSTRUCTIONS);
  // Opened again without pick_host, by a session that cannot use it.
  await open(session({ agentId: "p2" }));
  await open({ ...session({ agentId: "p2" }), capabilities: session({}, { tools: false }).capabilities });
  assert.equal(await open(child("p2")), INSTRUCTIONS);
});

test("only the start of a new agent in its parent's own workspace is refused", async () => {
  const { open } = opener();
  await open(session());
  const passes: [string, ReturnType<typeof session>][] = [
    ["the user's own", session({ agentId: "users" })],
    ["in a workspace made for it", child("parent", { workspaceId: "wks_other" })],
    ["in no workspace", child("parent", { workspaceId: null })],
    ["resumed", child("parent", { reason: "resume" })],
    ["refreshed", child("parent", { reason: "refresh" })],
  ];
  for (const [name, opened] of passes) assert.equal(await open(opened), INSTRUCTIONS, name);
  assert.equal(await open(child("parent", { background: true })), null);
  assert.equal(await open(child("parent", { purpose: "history" })), null);
  // As when the user switches the provider of a sub-agent, or opens a stored one.
  assert.equal(await open(child("parent"), daemon("child")), INSTRUCTIONS, "there already");
  const failing = { agents: { ref: () => ({ refresh: async () => Promise.reject(new Error("closed")) }) } };
  assert.equal(await open(child("parent"), failing as any), INSTRUCTIONS, "not known whether it is there");
  const hanging = { agents: { ref: () => ({ refresh: never }) } };
  assert.equal(await open(child("parent"), hanging as any), INSTRUCTIONS, "no answer");

  // All that took nothing away. A child that cannot follow instructions itself is refused too.
  const plain = { ...child("parent"), capabilities: session({}, { tools: false }).capabilities };
  await assert.rejects(open(plain), refusal);
  assert.equal(await open(plain), null);
});

test("a parent in no workspace is not refused", async () => {
  const { open } = opener(harness());
  await open(session({ workspaceId: null }));
  assert.equal(await open(child("parent", { workspaceId: null })), INSTRUCTIONS);
});

test("nothing is refused for another repository, or once the setting is off", async () => {
  const h = harness();
  const { open } = opener(h);
  await open(session());
  const { run, settings } = h.deps;
  h.deps.run = harness(undefined, "https://example.com/other/repo").deps.run;
  assert.equal(await open(child("parent")), null);
  h.deps.run = run;
  h.deps.settings = harness({ automatic: false, projects: MAPPED }).deps.settings;
  assert.equal(await open(child("parent")), null);
  h.deps.settings = settings;
  await assert.rejects(open(child("parent")), refusal);
});

test("a parent that lost its instructions is not refused", async () => {
  const h = harness();
  const { open } = opener(h);
  await open(session());
  const { settings } = h.deps;
  h.deps.settings = harness({ automatic: false, projects: MAPPED }).deps.settings;
  assert.equal(await open(session({ reason: "refresh" })), null);
  h.deps.settings = settings;
  assert.equal(await open(child("parent")), INSTRUCTIONS);
});

test("the repository is the one pick_host would name, and only inside a work tree", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hb-auto-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" });
  const work = join(cwd, "work");
  git("init", "-q", "-b", "main", work);
  // A fork: origin is another repository than the one the branch follows.
  git("-C", work, "config", "remote.origin.url", "https://example.com/me/fork.git");
  git("-C", work, "config", "remote.upstream.url", REPO);
  git("-C", work, "config", "branch.main.remote", "upstream");
  git("-C", work, "config", "branch.main.merge", "refs/heads/main");
  const h = harness();
  h.deps.run = runCommand;
  h.deps.clock = systemClock;
  assert.equal(await ask(h.deps, session({ cwd: work })), INSTRUCTIONS);
  // A bare repository, and no repository but a URL in the user's configuration.
  git("init", "-q", "--bare", "bare");
  git("-C", join(cwd, "bare"), "config", "remote.origin.url", REPO);
  assert.equal(await ask(h.deps, session({ cwd: join(cwd, "bare") })), null);
  h.deps.run = (command, args, options) => runCommand(command, ["-c", `remote.origin.url=${REPO}`, ...args], options);
  assert.equal(await ask(h.deps, session({ cwd })), null);
});

test("the plugin adds the instructions after what other plugins added, and always its tools", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hb-auto-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "remote.origin.url", REPO], { cwd });
  for (const automatic of [true, false]) {
    const hooks: Record<string, any> = {};
    const cleanup = contribute({
      registerSettings: () => harness({ automatic, projects: MAPPED }).deps.settings,
      addHook: (hook: string, handler: unknown) => (hooks[hook] = handler),
      handle: () => {},
    } as any) as () => void;
    try {
      const request = { ...session({ cwd }), tools: ["theirs"], appendSystemPrompt: ["first"] };
      const paseo = { ...daemon(), hosts: { list: never } };
      const signal = new AbortController().signal;
      const open = (extra: object = {}) => hooks["agent.open.before"]({ request: { ...request, ...extra } }, { paseo, signal });
      const result = await open();
      assert.equal(result.tools.length, 3);
      assert.deepEqual(result.appendSystemPrompt, automatic ? ["first", INSTRUCTIONS] : ["first"]);
      if (!automatic) continue;

      // A dry run is no pick; a real call is, also when it fails, as here.
      const pick = (dryRun: boolean) =>
        result.tools[1].execute({ dryRun }, { agent: { id: "parent", cwd, workspaceId: "w" }, paseo: { hosts: { list: async () => Promise.reject(new Error("no")) } }, signal });
      const start = () => open({ agentId: "child", labels: { "paseo.parent-agent-id": "parent" } });
      await pick(true);
      await assert.rejects(start(), refusal);
      await open({ agentId: "closed" });
      await hooks["agent.close.after"]({ agent: { id: "closed" } });
      const after = { agentId: "child", labels: { "paseo.parent-agent-id": "closed" } };
      assert.equal((await open(after)).tools.length, 3);
      await open();
      await pick(false);
      assert.equal((await start()).tools.length, 3);
    } finally {
      cleanup();
    }
  }
});
