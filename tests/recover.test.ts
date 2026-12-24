// The records on disk, and what a later run of the plugin does with the ones left over.
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import contribute from "../index.server.ts";
import { LONGEST_START_MS } from "../server/place.ts";
import { createRecovery, RETRY_DELAYS_MS } from "../server/recover.ts";
import { createStartRecords, defaultRecordsDirectory } from "../server/records.ts";
import { overviewRpc, startRpc } from "../shared/rpc.ts";
import type { Clock, PaseoApi, StartRecord } from "../shared/types.ts";
import { controlledClock } from "./clock.ts";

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
  /** The archive is answered as done, and the host could not save it. */
  unsaved?: boolean;
  /** Live terminals, by what the listing was scoped to. */
  terminals?: (scope: { workspaceId?: string; cwd?: string }) => object[];
  /** Status of the registered host, for one listing after another. */
  statuses?: string[];
  /** What the second and later listings show as well. */
  appears?: ReturnType<typeof workspace>[];
}

/** A daemon API with one remote host. One entry a page, so that pagination is exercised. */
function daemon(host: Host = {}) {
  const log: string[] = [];
  const page = <T>(all: T[], cursor: string | undefined) => {
    const index = Number(cursor ?? 0);
    return { entries: all.slice(index, index + 1), pageInfo: { nextCursor: index + 1 < all.length ? `${index + 1}` : null } };
  };
  let listed: ReturnType<typeof workspace>[] | undefined;
  let listings = 0;
  const workspaces = () => (listed ??= [...(host.workspaces ?? [workspace()])]);
  // No agents.ref: recovery must never archive an agent by itself, which returns no warnings.
  const remote = {
    dispose: async () => void log.push("dispose"),
    workspaces: {
      list: async (options: any) => {
        host.list?.();
        assert.equal(options.filter.includeBackground, true);
        const late = options.page.cursor === undefined && listings++ > 0 ? (host.appears ?? []) : [];
        if (late.length) listed = [...workspaces(), ...late];
        return page(workspaces(), options.page.cursor);
      },
      archive: async (id: string, ...rest: unknown[]) => {
        assert.deepEqual(rest, [], "an archive is never forced");
        log.push(`archive ${id}`);
        if (host.refuse) return { archivedAt: null, error: host.refuse };
        if (!host.unsaved) listed = workspaces().filter((entry) => entry.id !== id);
        return { archivedAt: "now", error: null };
      },
    },
    agents: {
      list: async (options: any) => {
        assert.equal(options.includeBackground, true);
        // As the daemon: archived agents only when asked for.
        const all = (host.agents ?? [])
          .filter((entry) => options.filter?.includeArchived || !("archivedAt" in entry))
          .map((entry) => ({ agent: entry }));
        return page(all, options.page.cursor);
      },
    },
  };
  Object.assign(remote, {
    terminals: { list: async (scope: any) => ({ entries: host.terminals?.(scope) ?? [] }) },
  });
  const paseo = {
    hosts: {
      list: async () => {
        log.push("hosts");
        const status = host.statuses?.shift() ?? host.status ?? "online";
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

test("the workspace a record names is archived and the record cleared, when no agent is in it", async () => {
  const users = workspace({ id: "wks_user", workspaceDirectory: "/home/me/project", metadata: {} });
  const elsewhere = agent({ id: "agent-user", workspaceId: "wks_user", status: "running" });
  const h = await recoverFrom({ workspaces: [users, workspace()], agents: [elsewhere] });
  assert.deepEqual(h.archived, ["archive wks_made"]);
  assert.deepEqual(h.records.list(), []);
  assert.match(h.lines.join("\n"), /archived workspace wks_made on server srv-1/);
  assert.ok(h.log.includes("dispose"));
});

test("anything not confirmed, or possibly in use, is left alone, kept and logged", async () => {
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
    // The daemon closes agents by itself, so a closed one may have been used since the start.
    ...["closed", "running", "idle", "error", "initializing"].map(
      (status): [string, Host, RegExp] => [status, { agents: [agent({ status })] }, /cannot show that nobody has used/],
    ),
    ["another agent", { agents: [agent({ id: "agent-user" })] }, /cannot show that nobody has used/],
    // Archiving would remove the ignored files the user may have left there.
    ["archived agent", { agents: [agent({ archivedAt: "then" })] }, /cannot show that nobody has used/],
    [
      "archived agent on a later page",
      { agents: [agent({ id: "agent-user", workspaceId: "wks_user" }), agent({ archivedAt: "then" })] },
      /cannot show that nobody has used/,
    ],
    ["terminal", { terminals: (scope) => (scope.workspaceId === "wks_made" ? [{}] : []) }, /live terminal/],
    ["terminal in its directory", { terminals: (scope) => (scope.cwd === `/trees/${NONCE}` ? [{}] : []) }, /live terminal/],
    ["terminals unchecked", { terminals: () => assert.fail("no terminal worker") }, /terminals could not be checked/],
    ["archive not saved", { unsaved: true }, /still lists it/],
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
    const asked = name === "refused" || name === "archive not saved";
    assert.deepEqual(h.archived, asked ? ["archive wks_made"] : [], name);
    assert.deepEqual(h.records.list(), [left], name);
    assert.match(h.lines.join("\n"), /left alone: workspace wks_made/, name);
    assert.match(h.lines.join("\n"), why, name);
    assert.doesNotMatch(h.lines.join("\n"), /: archived workspace|^archived workspace/m, name);
  }
});

test("a workspace whose record names an agent the host does not list is left alone", async () => {
  const left = record({ agentId: "agent-made" });
  const h = await recoverFrom({ agents: [agent({ id: "agent-user", workspaceId: "wks_user" })] }, left);
  assert.deepEqual(h.archived, []);
  assert.deepEqual(h.records.list(), [left]);
  assert.match(h.lines.join("\n"), /left alone: workspace wks_made.*does not list its agent agent-made/);

  // Listed somewhere else, it is not in this one.
  const listed = await recoverFrom({ agents: [agent({ workspaceId: "wks_user" })] }, left);
  assert.deepEqual(listed.archived, ["archive wks_made"]);

  const gone = await recoverFrom({ workspaces: [] }, left);
  assert.deepEqual(gone.records.list(), []);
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
  const times = (point: string) => late.log.filter((entry) => entry === point).length;
  assert.equal(times("connect"), RETRY_DELAYS_MS.length + 1);
  assert.equal(times("dispose"), times("connect"));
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

/** Lets everything that does not wait for the clock happen. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a record is touched at the age of the longest start, and not a moment before", async () => {
  const clock = controlledClock({ held: true });
  const records = createStartRecords(scratch());
  records.save(record({ at: clock.now() }));
  const h = daemon();
  const done = createRecovery({ records, clock }).start(h.paseo);
  await settle();
  clock.advance(LONGEST_START_MS - 1);
  await settle();
  assert.equal(h.log.length, 0);
  clock.advance(1);
  await done;
  assert.ok(h.log.includes("archive wks_made"));
});

test("the longest start is longer than everything a start can wait for once it is recorded", () => {
  // Both creates, each with its cancel grace and lookup; three checks of 15 s; three calls of 30 s.
  assert.ok(LONGEST_START_MS > 2 * (120_000 + 10_000 + 30_000) + 3 * 15_000 + 3 * 30_000);
});

test("a record is read again after the wait for its age", async () => {
  for (const change of ["cleared", "replaced"]) {
    const clock = controlledClock({ held: true });
    const records = createStartRecords(scratch());
    records.save(record({ at: clock.now() }));
    const h = daemon();
    const done = createRecovery({ records, clock }).start(h.paseo);
    await settle();
    // The old run, while this one sleeps.
    if (change === "cleared") records.remove(NONCE);
    else records.save(record({ at: clock.now(), serverId: "srv-elsewhere" }));
    clock.held = false;
    clock.advance(LONGEST_START_MS);
    await done;
    assert.ok(!h.log.includes("archive wks_made"), change);
  }
});

test("saving a record again replaces the file, so a reader never sees half of one", () => {
  const directory = scratch();
  const records = createStartRecords(directory);
  records.save(record({ at: 1 }));
  const open = openSync(join(directory, `${NONCE}.json`), "r");
  try {
    records.save(record({ at: 2 }));
    assert.equal(JSON.parse(readFileSync(open, "utf8")).at, 1);
    assert.equal(records.list()[0]!.at, 2);
  } finally {
    closeSync(open);
  }
});

test("a record that cannot be read for now is not set aside", () => {
  const directory = scratch();
  const lines: string[] = [];
  const records = createStartRecords(directory, (line) => lines.push(line));
  const file = join(directory, `${NONCE}.json`);
  // A directory stands for any read that fails while the file may be fine.
  mkdirSync(file);
  assert.deepEqual(records.list(), []);
  assert.deepEqual(readdirSync(directory), [`${NONCE}.json`]);
  assert.match(lines.join("\n"), /cannot read the start record/);
  rmdirSync(file);
  records.save(record());
  assert.equal(records.list().length, 1);
});

test("a host that is not connected yet is tried again in the same run", async () => {
  const h = await recoverFrom({ statuses: ["connecting", "offline"] });
  assert.deepEqual(h.log.filter((point) => point === "hosts").length, 3);
  assert.deepEqual(h.archived, ["archive wks_made"]);
  assert.deepEqual(h.records.list(), []);
});

test("the tries are bounded, and only a host that is not connected gets them", async () => {
  const tries = async (host: Host) => (await recoverFrom(host)).log.filter((point) => point === "hosts").length;
  assert.equal(await tries({ status: "offline" }), RETRY_DELAYS_MS.length + 1);
  assert.equal(await tries({ connect: () => Promise.reject(new Error("no route")) }), RETRY_DELAYS_MS.length + 1);
  assert.equal(await tries({ version: "0.21.5" }), 1);
  assert.equal(await tries({ refuse: "1 file is not committed" }), 1);
});

test("each try of a host that is not connected waits longer than the one before", async () => {
  const clock = controlledClock({ held: true });
  const records = createStartRecords(scratch());
  records.save(record({ at: clock.now() - LONGEST_START_MS }));
  const h = daemon({ status: "offline" });
  const recovery = createRecovery({ records, clock });
  const done = recovery.start(h.paseo);
  await settle();
  for (const [index, delay] of RETRY_DELAYS_MS.entries()) {
    assert.ok(index === 0 || delay > RETRY_DELAYS_MS[index - 1]!);
    clock.advance(delay - 1);
    await settle();
    assert.equal(h.log.length, index + 1, `before try ${index + 2}`);
    clock.advance(1);
    await settle();
    assert.equal(h.log.length, index + 2, `try ${index + 2}`);
  }
  await done;
});

test("waiting to try one host again does not delay a record on another that comes of age", async () => {
  const clock = controlledClock({ held: true });
  const records = createStartRecords(scratch());
  records.save(record({ nonce: "hb-away", serverId: "srv-away", at: clock.now() - LONGEST_START_MS }));
  records.save(record({ at: clock.now() - LONGEST_START_MS + 1000 }));
  const h = daemon();
  const recovery = createRecovery({ records, clock });
  const done = recovery.start(h.paseo);
  await settle();
  clock.advance(1000);
  await settle();
  await settle();
  assert.ok(h.log.includes("archive wks_made"));
  recovery.stop();
  await done;
  assert.deepEqual(records.list().map((r) => r.nonce), ["hb-away"]);
});

test("a record stays when the second listing shows anything that could be its workspace", async () => {
  const cases = {
    id: workspace({ workspaceDirectory: "/home/me/project", metadata: {} }),
    directory: workspace({ id: "wks_other", metadata: {} }),
    mark: workspace({ id: "wks_other", workspaceDirectory: "/home/me/project" }),
  };
  for (const [by, late] of Object.entries(cases)) {
    const h = await recoverFrom({ workspaces: [], appears: [late] });
    assert.equal(h.records.list().length, 1, by);
    assert.match(h.lines.join("\n"), /still lists it/, by);
  }
});
