// The records on disk, and what a later run of the plugin does with the ones left over.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import contribute from "../index.server.ts";
import { LONGEST_START_MS } from "../server/place.ts";
import { createRecovery } from "../server/recover.ts";
import { createStartRecords, defaultRecordsDirectory } from "../server/records.ts";
import { overviewRpc, startRpc } from "../shared/rpc.ts";
import type { Clock, PaseoApi, StartRecord } from "../shared/types.ts";

const roots: string[] = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "hb-records-"));
  roots.push(root);
  return root;
}

/** Time runs a thousand times faster. */
const zero = Date.now();
const clock: Clock = {
  now: () => zero + (Date.now() - zero) * 1000,
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, ms / 1000);
      signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(signal.reason);
      });
    }),
};
const never = () => new Promise<never>(() => {});

const NONCE = "hb-0123456789ab";
const record = (extra: Partial<StartRecord> = {}): StartRecord => ({
  nonce: NONCE,
  serverId: "srv-1",
  workspaceId: "wks_made",
  agentId: "agent-made",
  at: clock.now() - LONGEST_START_MS,
  ...extra,
});

const workspace = (extra: object = {}) => ({
  id: "wks_made",
  workspaceDirectory: `/trees/${NONCE}`,
  metadata: { "host-balancer.nonce": NONCE } as Record<string, unknown>,
  ...extra,
});
const agent = (extra: object = {}) => ({
  id: "agent-made",
  workspaceId: "wks_made",
  status: "closed",
  pendingPermissions: [] as object[],
  ...extra,
});

interface Host {
  workspaces?: ReturnType<typeof workspace>[];
  agents?: ReturnType<typeof agent>[];
  status?: string;
  version?: string;
  connect?: () => Promise<unknown>;
  list?: () => never;
  refuse?: string;
}

/** A daemon API with one remote host. One entry a page, so that pagination is exercised. */
function daemon(host: Host = {}) {
  const log: string[] = [];
  const page = <T>(all: T[], cursor: string | undefined) => {
    const index = Number(cursor ?? 0);
    return { entries: all.slice(index, index + 1), pageInfo: { nextCursor: index + 1 < all.length ? `${index + 1}` : null } };
  };
  // No agents.ref: recovery must never archive an agent by itself, which returns no warnings.
  const remote = {
    dispose: async () => void log.push("dispose"),
    workspaces: {
      list: async (options: any) => {
        host.list?.();
        assert.equal(options.filter.includeBackground, true);
        return page(host.workspaces ?? [workspace()], options.page.cursor);
      },
      archive: async (id: string, ...rest: unknown[]) => {
        assert.deepEqual(rest, [], "an archive is never forced");
        log.push(`archive ${id}`);
        return host.refuse ? { archivedAt: null, error: host.refuse } : { archivedAt: "now", error: null };
      },
    },
    agents: {
      list: async (options: any) => {
        assert.equal(options.includeBackground, true);
        const all = (host.agents ?? [agent()]).map((entry) => ({ agent: entry }));
        return page(all, options.page.cursor);
      },
    },
  };
  const paseo = {
    hosts: {
      list: async () => {
        log.push("hosts");
        const status = host.status ?? "online";
        return { hosts: [{ serverId: "srv-1", label: "tower", status, version: host.version ?? "0.22.1" }] };
      },
      client: async () => {
        log.push("connect");
        await host.connect?.();
        return remote;
      },
    },
  } as unknown as PaseoApi;
  return { paseo, log };
}

/** One record left over, then one run of the plugin over it. */
async function recoverFrom(host: Host, left: StartRecord = record()) {
  const records = createStartRecords(scratch());
  records.save(left);
  const lines: string[] = [];
  const h = daemon(host);
  await createRecovery({ records, clock, log: (line) => lines.push(line) }).start(h.paseo);
  return { ...h, records, lines, archived: h.log.filter((point) => point.startsWith("archive")) };
}

test("a record holds ids and a time, in a file only its owner reads", () => {
  const directory = join(scratch(), "starts");
  const records = createStartRecords(directory);
  records.save(record({ at: 5 }));
  const file = join(directory, `${NONCE}.json`);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(directory), [`${NONCE}.json`]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), record({ at: 5 }));
  assert.throws(() => records.save({ ...record(), prompt: "do it" } as StartRecord));
  assert.throws(() => records.save(record({ nonce: "../elsewhere" })));
  records.remove(NONCE);
  records.remove(NONCE);
  assert.deepEqual(records.list(), []);
});

test("two writers keep each other's records", () => {
  const directory = scratch();
  const one = createStartRecords(directory);
  const two = createStartRecords(directory);
  one.save(record({ nonce: "hb-one" }));
  two.save(record({ nonce: "hb-two" }));
  one.remove("hb-none");
  assert.deepEqual(one.list().map((r) => r.nonce).sort(), ["hb-one", "hb-two"]);
});

test("a corrupt file is set aside and does not stop the others being read", () => {
  const directory = scratch();
  const lines: string[] = [];
  const records = createStartRecords(directory, (line) => lines.push(line));
  records.save(record());
  writeFileSync(join(directory, "hb-bad.json"), "{");
  writeFileSync(join(directory, "hb-moved.json"), JSON.stringify(record({ nonce: "hb-other" })));
  assert.deepEqual(records.list().map((r) => r.nonce), [NONCE]);
  assert.ok(existsSync(join(directory, "hb-bad.json.corrupt")));
  assert.ok(existsSync(join(directory, "hb-moved.json.corrupt")));
  assert.equal(lines.length, 2);
  assert.equal(records.list().length, 1);

  const blocked = join(scratch(), "a-file");
  writeFileSync(blocked, "");
  assert.deepEqual(createStartRecords(blocked, (line) => lines.push(line)).list(), []);
  assert.match(lines.at(-1)!, /cannot read the start records/);
});

test("the workspace a record names is archived, with its closed agent, and the record cleared", async () => {
  const users = workspace({ id: "wks_user", workspaceDirectory: "/home/me/project", metadata: {} });
  const gone = agent({ id: "agent-gone", archivedAt: "then" });
  const elsewhere = agent({ id: "agent-user", workspaceId: "wks_user", status: "running" });
  const h = await recoverFrom({ workspaces: [users, workspace()], agents: [elsewhere, gone, agent()] });
  assert.deepEqual(h.archived, ["archive wks_made"]);
  assert.deepEqual(h.records.list(), []);
  assert.match(h.lines.join("\n"), /archived workspace wks_made on server srv-1/);
  assert.ok(h.log.includes("dispose"));
});

test("a closed agent with only a heartbeat left is archived", async () => {
  const backgroundWork = { count: 1, runningCount: 0, heartbeatCount: 1 };
  for (const extra of [{ backgroundWork }, { waitingOn: 0, backgroundWork: { count: 1 } }]) {
    const h = await recoverFrom({ agents: [agent(extra)] });
    assert.deepEqual(h.archived, ["archive wks_made"]);
  }
});

test("anything not confirmed, or not closed, is left alone, kept and logged", async () => {
  const cases: [string, Host, RegExp][] = [
    ["same id, no nonce", { workspaces: [workspace({ metadata: {} })] }, /does not confirm/],
    ["another nonce", { workspaces: [workspace({ metadata: { "host-balancer.nonce": "hb-x" } })] }, /does not confirm/],
    ["no hb- directory", { workspaces: [workspace({ workspaceDirectory: "/home/me/project" })] }, /does not confirm/],
    ["only the directory", { workspaces: [workspace({ id: "wks_other", metadata: {} })] }, /does not confirm/],
    ["only the id", { workspaces: [workspace({ workspaceDirectory: "/home/me/project", metadata: {} })] }, /does not confirm/],
    [
      "only the nonce",
      { workspaces: [workspace({ id: "wks_other", workspaceDirectory: "/home/me/project" })] },
      /does not confirm/,
    ],
    ["two matches", { workspaces: [workspace(), workspace({ id: "wks_copy" })] }, /more than one workspace/],
    ["another agent", { agents: [agent(), agent({ id: "agent-user" })] }, /record does not name/],
    ["running", { agents: [agent({ status: "running" })] }, /not closed \(running\)/],
    ["idle", { agents: [agent({ status: "idle" })] }, /not closed \(idle\)/],
    ["error", { agents: [agent({ status: "error" })] }, /not closed \(error\)/],
    // What 0.22.1 sends while a Claude subagent or workflow still runs: neither is counted anywhere.
    [
      "unreported subagent",
      { agents: [agent({ status: "idle", waitingOn: 0, backgroundWork: { count: 0 } })] },
      /not closed \(idle\)/,
    ],
    ["starting", { agents: [agent({ status: "initializing" })] }, /not closed/],
    ["in a turn", { agents: [agent({ activeTurn: {} })] }, /not closed/],
    ["asking", { agents: [agent({ pendingPermissions: [{}] })] }, /not closed/],
    ["waiting", { agents: [agent({ waitingOn: 1 })] }, /still waiting/],
    ["background work", { agents: [agent({ backgroundWork: { count: 1, runningCount: 1 } })] }, /not closed/],
    ["unsplit background work", { agents: [agent({ backgroundWork: { count: 1 } })] }, /not closed/],
    ["refused", { refuse: "1 file is not committed" }, /1 file is not committed/],
    ["old daemon", { version: "0.21.5" }, /0\.22 or later/],
    ["offline", { status: "offline" }, /not online/],
    ["unreachable", { connect: () => Promise.reject(new Error("no route")) }, /no route/],
    ["silent", { connect: never }, /no answer within/],
    ["no listing", { list: () => assert.fail("list failed") }, /list failed/],
  ];
  for (const [name, host, why] of cases) {
    const left = record();
    const h = await recoverFrom(host, left);
    assert.deepEqual(h.archived, name === "refused" ? ["archive wks_made"] : [], name);
    assert.deepEqual(h.records.list(), [left], name);
    assert.match(h.lines.join("\n"), /left alone: workspace wks_made/, name);
    assert.match(h.lines.join("\n"), why, name);
  }
});

test("a pick_host workspace with an agent in it is left alone", async () => {
  const { agentId: _, ...picked } = record();
  const h = await recoverFrom({}, picked);
  assert.deepEqual(h.archived, []);
  assert.equal(h.records.list().length, 1);
});

test("a record of which nothing is left on the host is cleared", async () => {
  const h = await recoverFrom({ workspaces: [] });
  assert.deepEqual(h.archived, []);
  assert.deepEqual(h.records.list(), []);
});

test("a record younger than the longest start is skipped until it is old enough", async () => {
  const records = createStartRecords(scratch());
  // Still inside both creates and the HEAD check, two minutes each and a quarter of one.
  const born = clock.now() - (2 * 120_000 + 15_000);
  records.save(record({ at: born }));
  const h = daemon();
  const done = createRecovery({ records, clock }).start(h.paseo);
  await clock.sleep(10_000);
  assert.equal(h.log.length, 0, "not even the host is asked");
  await done;
  assert.ok(clock.now() - born >= LONGEST_START_MS);
  assert.ok(h.log.includes("archive wks_made"));
  assert.deepEqual(records.list(), []);
});

test("a young record the old run clears meanwhile is not acted on, and stop ends the wait", async () => {
  const records = createStartRecords(scratch());
  records.save(record({ at: clock.now() }));
  const h = daemon();
  const done = createRecovery({ records, clock }).start(h.paseo);
  records.remove(NONCE);
  await done;

  records.save(record({ at: clock.now() }));
  const stopping = createRecovery({ records, clock });
  const waiting = stopping.start(h.paseo);
  stopping.stop();
  await waiting;
  assert.deepEqual(h.log, []);
  assert.equal(records.list().length, 1);
});

test("only what was on disk at the first call is a leftover, and it is done once", async () => {
  const records = createStartRecords(scratch());
  records.save(record({ nonce: "hb-gone", workspaceId: "wks_gone" }));
  const h = daemon();
  const recovery = createRecovery({ records, clock });
  const done = recovery.start(h.paseo);
  records.save(record());
  await done;
  await recovery.start(h.paseo);
  assert.deepEqual(records.list().map((r) => r.nonce), [NONCE]);
  assert.equal(h.log.filter((point) => point === "connect").length, 1);
});

test("every entry point starts recovery, and none waits for it", { timeout: 5000 }, async () => {
  const home = scratch();
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    assert.equal(defaultRecordsDirectory(), join(home, "plugin-data", "host-balancer", "starts"));
    mkdirSync(defaultRecordsDirectory(), { recursive: true });
    createStartRecords(defaultRecordsDirectory()).save(record({ at: 0 }));
    const entries: [string, (registered: Record<string, any>, paseo: PaseoApi) => Promise<unknown>][] = [
      ["agent.open.before", (r, paseo) => r["agent.open.before"]({ request: { purpose: "history" } }, { paseo })],
      ["agent.turn.before", (r, paseo) => r["agent.turn.before"]({}, { paseo })],
      ["overview", async (r, paseo) => void r[overviewRpc.name]({ workspaceId: "w" }, { paseo }).catch(() => {})],
      [
        "start",
        async (r, paseo) => r[startRpc.name]({ requestId: "r", workspaceId: "w" }, { paseo }),
      ],
    ];
    for (const [name, enter] of entries) {
      const registered: Record<string, any> = {};
      const cleanup = contribute({
        registerSettings: () => ({ read: never }),
        addHook: (hook: string, handler: unknown) => (registered[hook] = handler),
        handle: (contract: { name: string }, handler: unknown) => (registered[contract.name] = handler),
      } as any);
      const h = daemon({ connect: never });
      await enter(registered, h.paseo);
      await clock.sleep(1000);
      assert.ok(h.log.includes("connect"), name);
      await cleanup();
    }
  } finally {
    if (before === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = before;
  }
});

test("a stopping plugin asks no more of a host, and a client that arrives late is disposed", async () => {
  for (const at of ["hosts", "agents"]) {
    const records = createStartRecords(scratch());
    records.save(record());
    let recovery: ReturnType<typeof createRecovery>;
    const h = daemon();
    const stop = () => recovery.stop();
    const client = h.paseo.hosts.client;
    const list = h.paseo.hosts.list;
    if (at === "hosts") h.paseo.hosts.list = async () => (stop(), list());
    else {
      h.paseo.hosts.client = async (serverId) => {
        const api = await client(serverId);
        const agents = api.agents.list;
        api.agents.list = (async (options) => (stop(), agents(options))) as typeof agents;
        return api;
      };
    }
    recovery = createRecovery({ records, clock });
    await recovery.start(h.paseo);
    assert.ok(!h.log.some((point) => point.startsWith("archive")), at);
    assert.equal(h.log.includes("connect"), at === "agents", at);
    assert.equal(records.list().length, 1, at);
  }

  const late = await recoverFrom({ connect: () => clock.sleep(60_000) });
  await clock.sleep(90_000);
  assert.deepEqual(late.log, ["hosts", "connect", "dispose"]);
});

test("unloading the plugin ends the wait for a young record", async () => {
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = scratch();
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
  let cleanup = () => {};
  try {
    createStartRecords(defaultRecordsDirectory()).save(record({ at: Date.now() }));
    let turn: any;
    cleanup = contribute({
      registerSettings: () => ({ read: never }),
      addHook: (hook: string, handler: unknown) => (hook === "agent.turn.before" ? (turn = handler) : 0),
      handle: () => {},
    } as any) as () => void;
    // Past every timer the tests before this one left.
    await new Promise((resolve) => setTimeout(resolve, 500));
    const idle = timers();
    await turn({}, { paseo: daemon().paseo });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(timers(), idle + 1);
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(timers(), idle);
  } finally {
    // Also after a failure, or the wait would keep the test run alive.
    cleanup();
    if (before === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = before;
  }
});
