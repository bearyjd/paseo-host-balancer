import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import contribute from "../index.server.ts";
import { AUTOMATIC_TIMEOUT_MS, automaticInstructions, INSTRUCTIONS } from "../server/automatic.ts";
import { createSettingsSchema } from "../shared/settings.ts";
import { controlledClock } from "./clock.ts";

const REPO = "https://example.com/owner/repo.git";
const MAPPED = { [REPO]: { tower: { path: "/srv/repo" } } };
const never = () => new Promise<never>(() => {});

const session = (change: Record<string, unknown> = {}, capabilities: Record<string, unknown> = {}) =>
  ({
    background: false,
    cwd: "/work",
    purpose: "interactive",
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true, ...capabilities },
    ...change,
  }) as Parameters<typeof automaticInstructions>[1];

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
  } as unknown as Parameters<typeof automaticInstructions>[0];
  return { deps, calls, log };
}

const ask = (deps: Parameters<typeof automaticInstructions>[0], opened = session()) =>
  automaticInstructions(deps, opened, new AbortController().signal);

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

test("the plugin adds the instructions after what other plugins added, and always its tools", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "hb-auto-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  execFileSync("git", ["config", "remote.origin.url", REPO], { cwd });
  for (const automatic of [true, false]) {
    let open: any;
    const cleanup = contribute({
      registerSettings: () => harness({ automatic, projects: MAPPED }).deps.settings,
      addHook: (hook: string, handler: unknown) => (hook === "agent.open.before" ? (open = handler) : 0),
      handle: () => {},
    } as any) as () => void;
    try {
      const request = { ...session({ cwd }), tools: ["theirs"], appendSystemPrompt: ["first"] };
      const paseo = { hosts: { list: never } };
      const result = await open({ request }, { paseo, signal: new AbortController().signal });
      assert.equal(result.tools.length, 3);
      assert.deepEqual(result.appendSystemPrompt, automatic ? ["first", INSTRUCTIONS] : ["first"]);
    } finally {
      cleanup();
    }
  }
});
