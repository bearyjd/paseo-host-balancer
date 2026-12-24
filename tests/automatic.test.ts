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
  REMINDER_PAUSE_MS,
} from "../server/automatic.ts";
import { createSettingsSchema } from "../shared/settings.ts";
import { controlledClock } from "./clock.ts";

const REPO = "https://example.com/owner/repo.git";
const MAPPED = { [REPO]: { tower: { path: "/srv/repo" } } };
const never = () => new Promise<never>(() => {});

const session = (change: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) =>
  ({
    agentId: "parent",
    background: false,
    cwd: "/work",
    labels: {},
    reason: "create",
    purpose: "interactive",
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true, ...capabilities },
    ...change,
  }) as Parameters<ReturnType<typeof createAutomatic>["open"]>[0];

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
      return { exitCode: url ? 0 : 1, stdout: url ? `${url}\0https://example.com/other/mirror\0` : "", stderr: "" };
    },
  } as unknown as Parameters<typeof createAutomatic>[0];
  return { deps, calls, log };
}

const ask = (deps: Parameters<typeof createAutomatic>[0], opened = session()) =>
  createAutomatic(deps).open(opened, new AbortController().signal);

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
    assert.equal(await ask(h.deps), null);
    assert.equal(h.calls.length, 0);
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

const child = (parent: string, change: Record<string, unknown> = {}) =>
  session({ agentId: "child", labels: { "paseo.parent-agent-id": parent }, ...change });

function opener(h = harness()) {
  const automatic = createAutomatic(h.deps);
  const open = (opened: ReturnType<typeof session>) => automatic.open(opened, new AbortController().signal);
  return { automatic, open, clock: h.deps.clock as ReturnType<typeof controlledClock>, h };
}
const refusal = { message: REMINDER };

test("an agent that starts another without picking a host is refused once", async () => {
  const { open, clock, h } = opener();
  await open(session());
  await assert.rejects(open(child("parent")), refusal);
  assert.match(h.log[0]!, /reminded agent parent/);
  assert.equal(await open(child("parent")), INSTRUCTIONS);
  // Opening the parent again does not start it over.
  await open(session({ reason: "resume" }));
  assert.equal(await open(child("parent")), INSTRUCTIONS);
  clock.advance(REMINDER_PAUSE_MS);
  await assert.rejects(open(child("parent")), refusal);
});

test("an agent that picked a host is not refused", async () => {
  const { automatic, open } = opener();
  await open(session());
  automatic.picked("parent");
  assert.equal(await open(child("parent")), INSTRUCTIONS);
});

test("only a new agent of a parent with the instructions is refused", async () => {
  const { automatic, open } = opener();
  assert.equal(await open(child("stranger")), INSTRUCTIONS, "the parent was never told");
  automatic.picked("stranger");
  assert.equal(await open(child("stranger")), INSTRUCTIONS, "a pick alone does not make it one");
  await open(session());
  assert.equal(await open(session({ agentId: "users" })), INSTRUCTIONS, "started by the user");
  assert.equal(await open(child("parent", { reason: "resume" })), INSTRUCTIONS);
  assert.equal(await open(child("parent", { background: true })), null);
  assert.equal(await open(child("parent", { purpose: "history" })), null);
  // A child that cannot use the instructions itself still had a parent that can.
  const plain = { ...child("parent"), capabilities: session({}, { tools: false }).capabilities };
  await assert.rejects(open(plain), refusal);
  assert.equal(await open(plain), null);
  automatic.forget("parent");
  assert.equal(await open(child("parent")), INSTRUCTIONS);
});

test("nothing is refused for another repository, or once the setting is off", async () => {
  const h = harness();
  const { open } = opener(h);
  await open(session());
  const { run, settings } = h.deps;
  h.deps.run = async () => ({ exitCode: 0, stdout: "https://example.com/other/repo\0", stderr: "" });
  assert.equal(await open(child("parent")), null);
  h.deps.run = run;
  h.deps.settings = harness({ automatic: false, projects: MAPPED }).deps.settings;
  assert.equal(await open(child("parent")), null);
  h.deps.settings = settings;
  await assert.rejects(open(child("parent")), refusal);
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
      const paseo = { hosts: { list: never } };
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
      await hooks["agent.close.after"]({ agent: { id: "parent" } });
      await open();
      await pick(false);
      assert.equal((await start()).tools.length, 3);
    } finally {
      cleanup();
    }
  }
});
