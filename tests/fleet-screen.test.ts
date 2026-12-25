// The sidebar screen and its server half: the real monitor, load probe and formatting against fake
// hosts, and the real screen transpiled and run with just enough of React and fake timers.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import ts from "typescript";
import * as format from "../client/format.ts";
import contributeServer from "../index.server.ts";
import { createFleetMonitor, REREAD_MS, RETRY_MS } from "../server/fleet.ts";
import { ensureProbeWorkspace, parseLoad, runRemoteCommand } from "../server/load.ts";
import { createRecentPlacements } from "../server/recent.ts";
import * as redact from "../shared/redact.ts";
import * as rpc from "../shared/rpc.ts";
import { createSettingsSchema } from "../shared/settings.ts";
import { controlledClock } from "./clock.ts";

const OUTPUT = [
  "HB1 cpus 8",
  "HB1 load1 2.00",
  "HB1 MemTotal 16777216",
  "HB1 MemAvailable 8388608",
  "HB1 SwapTotal 0",
  "HB1 SwapFree 0",
  "HB1 cpuPressure 1.50",
  "HB1 memPressure 0.25",
  "HB1 ioPressure 0.75",
];
const agentsOf = (...statuses: string[]) => statuses.map((status) => ({ agent: { status } }));

interface HostSpec {
  status?: string;
  version?: string;
  unmapped?: boolean;
  never?: boolean;
  output?: string[];
  hang?: boolean;
  refuse?: string;
  agents?: ReturnType<typeof agentsOf> | "fail" | "hang";
  moreAgents?: unknown;
}

let runs = 0;

/** A local host and the given remote ones. Each test gets its own ids: probe locks are kept by id. */
function hosts(specs: Record<string, HostSpec>, options: { localAvailableKb?: number } = {}) {
  const run = ++runs;
  const clock = controlledClock();
  const recent = createRecentPlacements(clock);
  const made = { terminals: 0, clients: 0, workspaces: 0, local: 0, lists: 0, listed: [] as any[] };
  const id = (label: string) => `srv-${label}-${run}`;
  const agentList = (spec: HostSpec) => async (input: any) => {
    made.listed.push(input);
    if (spec.agents === "fail") throw new Error("no");
    if (spec.agents === "hang") return new Promise<never>(() => {});
    return { entries: spec.agents ?? [], pageInfo: { hasMore: spec.moreAgents ?? false, nextCursor: null } };
  };
  const local: HostSpec = { agents: agentsOf("running", "idle") };
  const workspaces = new Map<string, object[]>();

  // Only what reading needs: any other call would throw.
  const client = (serverId: string) => {
    const [label, spec] = Object.entries(specs).find(([label]) => id(label) === serverId)!;
    const kept = workspaces.get(label) ?? [];
    workspaces.set(label, kept);
    return {
      dispose: async () => {},
      agents: { list: agentList(spec) },
      workspaces: {
        list: async () => ({ entries: kept, pageInfo: { hasMore: false, nextCursor: null } }),
        create: async (request: any) => {
          made.workspaces += 1;
          kept.push({ id: "probe", metadata: request.metadata });
          return { id: "probe" };
        },
      },
      terminals: {
        create: async (request: any) => {
          made.terminals += 1;
          if (spec.refuse) throw new Error(spec.refuse);
          const marker = /HB-END-[0-9a-f]+/.exec(request.args[1])![0];
          return {
            capture: async () => {
              if (spec.hang) return new Promise<never>(() => {});
              return { lines: [...(spec.output ?? OUTPUT), "", `${marker} 0 .`] };
            },
            kill: async () => {},
          };
        },
      },
    };
  };
  const paseo = {
    agents: { list: agentList(local) },
    hosts: {
      list: async () => ((made.lists += 1), {
        self: { serverId: id("desk"), label: "desk" },
        hosts: Object.entries(specs).map(([label, spec]) => ({
          id: `hst-${label}`,
          label,
          serverId: spec.never ? null : id(label),
          status: spec.status ?? "online",
          version: spec.version ?? "0.22.4",
        })),
      }),
      client: async (serverId: string) => {
        made.clients += 1;
        return client(serverId);
      },
    },
  };
  const mapped = Object.entries(specs).filter(([, spec]) => !spec.unmapped);
  const projects = {
    "https://example.com/owner/repo.git": Object.fromEntries(mapped.map(([label]) => [label, { path: "/srv/repo" }])),
  };
  const localOutput = () =>
    OUTPUT.map((line) =>
      line.startsWith("HB1 MemAvailable") ? `HB1 MemAvailable ${options.localAvailableKb ?? 8388608}` : line,
    ).join("\n");
  const deps = {
    clock,
    recent,
    paseo,
    remote: runRemoteCommand,
    probeWorkspace: ensureProbeWorkspace,
    settings: {
      read: async () => ({ status: "ready" as const, values: createSettingsSchema().parse({ projects }) }),
    },
    run: async () => {
      made.local += 1;
      return { exitCode: 0, stdout: localOutput(), stderr: "" };
    },
  } as any;
  const monitor = createFleetMonitor();
  const read = async () => {
    const answer = rpc.fleetRpc.output.parse(await monitor.read(deps));
    assert.ok(answer.ok, answer.ok ? "" : answer.error);
    return answer.hosts;
  };
  return { clock, recent, made, specs, local, id, monitor, read, deps };
}

const named = (rows: rpc.FleetHost[], name: string) => rows.find((row) => row.name === name)!;

test("every host is read and shown, with its pressures, cost, agents and placements", async () => {
  const fake = hosts({ far: { agents: agentsOf("running", "running", "closed") } });
  fake.recent.record(fake.id("far"));
  fake.clock.advance(1000);
  const rows = await fake.read();
  assert.deepEqual(rows.map((row) => row.name), ["desk", "far"]);
  const far = named(rows, "far");
  assert.equal(far.load?.memPressure, 0.25);
  assert.equal(far.load?.ioPressure, 0.75);
  assert.equal(far.recent, 1);
  assert.ok(far.cost! > 0);
  assert.deepEqual(far.agents, { running: 2, more: false });
  assert.deepEqual(named(rows, "desk").agents, { running: 1, more: false });
  assert.ok(far.placedAgoMs[0]! >= 1000);
  assert.equal(far.unread, null);
  assert.ok(fake.made.listed.every((input) => !input.subscribe), "nothing is subscribed to");
});

test("requests at the same time, and soon after, share one probe of each host", async () => {
  const fake = hosts({ far: {} });
  await Promise.all([fake.read(), fake.read(), fake.read()]);
  assert.deepEqual([fake.made.terminals, fake.made.local, fake.made.lists], [1, 1, 1]);
  await fake.read();
  assert.deepEqual([fake.made.terminals, fake.made.local], [1, 1]);
  fake.clock.advance(REREAD_MS);
  await fake.read();
  assert.deepEqual([fake.made.terminals, fake.made.local], [2, 2]);
  assert.equal(fake.made.workspaces, 1, "the one probe workspace is reused");
});

test("a host that does not answer is said to be still read, and is not probed again on top", async () => {
  const fake = hosts({ far: { hang: true } });
  fake.deps.settings.read = async () => ({
    status: "ready",
    values: createSettingsSchema().parse({
      projects: { "https://example.com/o/r.git": { far: { path: "/srv/r" } } },
      tuning: { probeDeadlineMs: 60_000 },
    }),
  });
  const first = named(await fake.read(), "far");
  assert.equal(first.checking, true);
  assert.equal(first.load, null);
  await fake.read();
  assert.equal(fake.made.terminals, 1);
});

test("a failed read keeps the last reading with its age and the reason, and waits longer to retry", async () => {
  const fake = hosts({ far: {} });
  await fake.read();
  fake.specs.far!.refuse = "connect wss://me:hunter2@example.com refused";
  fake.clock.advance(REREAD_MS);
  const far = named(await fake.read(), "far");
  assert.equal(far.load?.load1, 2);
  assert.ok(far.ageMs! >= REREAD_MS);
  assert.match(far.unread!, /refused/);
  assert.doesNotMatch(far.unread!, /hunter2/);
  assert.equal(far.cost, null, "no cost for a host that cannot be read now");
  fake.clock.advance(RETRY_MS - REREAD_MS);
  await fake.read();
  assert.equal(fake.made.terminals, 2);
  fake.clock.advance(REREAD_MS);
  await fake.read();
  assert.equal(fake.made.terminals, 3);
});

test("a host that is no longer listed is forgotten", async () => {
  const fake = hosts({ far: {} });
  await fake.read();
  const far = fake.specs.far!;
  delete fake.specs.far;
  assert.equal((await fake.read()).length, 1);
  far.refuse = "refused";
  fake.specs.far = far;
  assert.equal(named(await fake.read(), "far").load, null);
});

test("one host reporting nonsense spoils only its own row", async () => {
  const huge = "9".repeat(400);
  const fake = hosts({
    far: { output: OUTPUT.map((line) => (line.startsWith("HB1 load1") ? `HB1 load1 ${huge}` : line)) },
    near: { refuse: "no ".repeat(2000) },
  });
  const rows = await fake.read();
  assert.match(named(rows, "far").unread!, /load1/);
  assert.equal(named(rows, "far").load, null);
  assert.ok(named(rows, "near").unread!.length < 400);
  assert.equal(named(rows, "desk").load?.load1, 2);
});

test("free memory is never more than there is, and impossible pressures are left out", () => {
  const set = (key: string, value: string) => OUTPUT.map((l) => (l.startsWith(`HB1 ${key} `) ? `HB1 ${key} ${value}` : l));
  assert.equal(parseLoad(set("MemAvailable", "99999999")).memAvailableMb, 16384);
  assert.equal(parseLoad(set("SwapFree", "99999999")).swapFreeMb, 0);
  assert.equal("cpuPressure" in parseLoad(set("cpuPressure", "101")), false);
});

test("an agent count that fails or hangs keeps the load", async () => {
  const fake = hosts({ far: { agents: "fail" }, near: { agents: "hang" } });
  fake.local.agents = "fail";
  let rows = await fake.read();
  while (rows.some((row) => row.checking)) rows = await fake.read();
  for (const name of ["desk", "far", "near"]) {
    assert.equal(named(rows, name).load?.load1, 2, name);
    assert.equal(named(rows, name).agents, null, name);
    assert.equal(named(rows, name).unread, null, name);
  }
});

test("the load is shown, with its own age, while the agents are still being counted", async () => {
  const fake = hosts({ far: { agents: "hang" } });
  fake.local.agents = "hang";
  const rows = await fake.read();
  for (const name of ["desk", "far"]) {
    assert.equal(named(rows, name).load?.load1, 2, name);
    assert.ok(named(rows, name).ageMs! >= 4000, `${name}: ${named(rows, name).ageMs}`);
    assert.equal(named(rows, name).checking, true, name);
  }
});

test("a local agent list that never answers is asked once, not once for each read", async () => {
  const fake = hosts({});
  fake.local.agents = "hang";
  for (let i = 0; i < 4; i += 1) {
    await fake.read();
    fake.clock.advance(REREAD_MS);
  }
  assert.ok(fake.made.local > 1, "the load is still read");
  assert.equal(fake.made.listed.length, 1);
});

test("what another daemon says about itself is redacted and cut before it is shown", async () => {
  const version = `0.1.0 token=abc123 ${"x ".repeat(100_000)}`;
  const fake = hosts({ old: { version } });
  const old = named(await fake.read(), "old");
  assert.doesNotMatch(old.unread!, /abc123/);
  assert.ok(old.unread!.length < 400, String(old.unread!.length));
});

test("a cost that overflows is left out without spoiling the answer", async () => {
  const fake = hosts({});
  fake.deps.settings.read = async () => ({
    status: "ready",
    values: createSettingsSchema().parse({ tuning: { recentPlacementLoad: 1e308 } }),
  });
  fake.recent.record(fake.id("desk"));
  fake.recent.record(fake.id("desk"));
  assert.equal(named(await fake.read(), "desk").cost, null);
});

test("hosts that share a label are named by another", async () => {
  const fake = hosts({ one: {}, two: {} });
  const list = fake.deps.paseo.hosts.list;
  fake.deps.paseo.hosts.list = async () => {
    const directory = await list();
    const also = directory.hosts.map((host: any) => ({ ...host, id: `${host.id}-b`, label: "lab" }));
    return { ...directory, hosts: [...also, ...directory.hosts] };
  };
  assert.deepEqual((await fake.read()).map((row) => row.name), ["desk", "one", "two"]);
});

test("a placement that has grown older than an hour is no longer counted", () => {
  const host = { agents: null, load: null, placedAgoMs: [3_599_000] };
  assert.deepEqual(format.activityLines(host, 0), ["1 placement(s) in the last hour, the last 59 min ago"]);
  assert.deepEqual(format.activityLines(host, 5000), ["No placements in the last hour"]);
});

test("an agent count from an earlier read is not shown beside a newer load", async () => {
  const fake = hosts({ far: { agents: agentsOf("running") } });
  fake.local.agents = agentsOf("running");
  await fake.read();
  fake.specs.far!.agents = "hang";
  fake.local.agents = "hang";
  fake.clock.advance(REREAD_MS);
  const rows = await fake.read();
  for (const name of ["desk", "far"]) assert.equal(named(rows, name).agents, null, name);
});

test("a host listing that is given up on is waited for again, not repeated", async () => {
  const fake = hosts({});
  let lists = 0;
  fake.deps.paseo.hosts.list = () => ((lists += 1), new Promise(() => {}));
  for (let i = 0; i < 3; i += 1) assert.equal((await fake.monitor.read(fake.deps)).ok, false);
  assert.equal(lists, 1);
});

test("a count of the wrong type from one host does not spoil the answer", async () => {
  const fake = hosts({ far: { agents: agentsOf("running"), moreAgents: "yes" } });
  assert.deepEqual(named(await fake.read(), "far").agents, { running: 1, more: false });
});

test("no more agents than one page are counted", async () => {
  const fake = hosts({ far: { agents: agentsOf(...Array<string>(250).fill("running")) } });
  assert.deepEqual(named(await fake.read(), "far").agents, { running: 200, more: true });
});

test("a host that drops off the list while it is read is not probed twice", async () => {
  const fake = hosts({ far: { hang: true } });
  fake.deps.settings.read = async () => ({
    status: "ready",
    values: createSettingsSchema().parse({
      projects: { "https://example.com/o/r.git": { far: { path: "/srv/r" } } },
      tuning: { probeDeadlineMs: 60_000 },
    }),
  });
  await fake.read();
  const far = fake.specs.far!;
  delete fake.specs.far;
  await fake.read();
  fake.specs.far = far;
  await fake.read();
  assert.equal(fake.made.terminals, 1);
});

test("an old load has no cost", async () => {
  const fake = hosts({ far: {} });
  await fake.read();
  fake.specs.far!.hang = true;
  fake.clock.advance(3_600_000);
  const far = named(await fake.read(), "far");
  assert.equal(far.load?.load1, 2);
  assert.equal(far.cost, null);
});

test("a local agent count that arrives late is not shown beside a newer load", async () => {
  const fake = hosts({});
  let answer: (value: unknown) => void = () => {};
  fake.deps.paseo.agents.list = () => new Promise((resolve) => (answer = resolve));
  let rows = await fake.read();
  while (rows[0]!.checking) rows = await fake.read();
  fake.clock.advance(REREAD_MS);
  const reading = fake.read();
  answer({ entries: agentsOf("running"), pageInfo: { hasMore: false } });
  assert.equal(named(await reading, "desk").agents, null);
});

test("more agents than one page are said to be more", async () => {
  const fake = hosts({ far: { agents: agentsOf("running"), moreAgents: true } });
  assert.deepEqual(named(await fake.read(), "far").agents, { running: 1, more: true });
});

test("hosts that cannot be read say why and are not connected to", async () => {
  const fake = hosts({
    gone: { status: "offline" },
    bare: { unmapped: true },
    unborn: { never: true },
    old: { version: "0.21.0" },
  });
  const rows = await fake.read();
  assert.match(named(rows, "gone").unread!, /offline/);
  assert.match(named(rows, "bare").unread!, /no project map entry/);
  assert.match(named(rows, "unborn").unread!, /never connected/);
  // Never read on a timer: it may not keep the mark the probe workspace is found by.
  assert.match(named(rows, "old").unread!, /0\.21\.0/);
  assert.equal(fake.made.clients, 0);
  // Never another host's readings in place of the missing ones.
  for (const name of ["gone", "bare", "unborn", "old"]) assert.equal(named(rows, name).load, null, name);
  assert.equal(fake.made.local, 1);
});

test("a host short of memory says that no start goes there", async () => {
  const fake = hosts({}, { localAvailableKb: 1024 * 1024 });
  assert.match(named(await fake.read(), "desk").unused!, /under the 2048 MB limit/);
});

test("a stopped plugin probes nothing", async () => {
  const fake = hosts({ far: {} });
  fake.monitor.stop();
  const answer = await fake.monitor.read(fake.deps);
  assert.equal(answer.ok, false);
  assert.deepEqual([fake.made.terminals, fake.made.local, fake.made.clients], [0, 0, 0]);
});

test("placements kept for the screen are the last hour's, newest first", () => {
  const clock = controlledClock({ held: true });
  const recent = createRecentPlacements(clock);
  recent.record("a");
  clock.advance(3_599_000);
  recent.record("a");
  recent.record("b");
  assert.deepEqual(recent.ages("a"), [0, 3_599_000]);
  clock.advance(1000);
  assert.deepEqual(recent.ages("a"), [1000]);
});

test("a reading is marked old by its age at the answer plus the time since", () => {
  assert.deepEqual(format.readingAge({ ageMs: 2000 }, 3000), { text: "Read 5 s ago", old: false });
  assert.deepEqual(format.readingAge({ ageMs: 2000 }, 60_000), { text: "Old reading, from 1 min ago", old: true });
  assert.equal(format.readingAge({ ageMs: null }, 3000), null);
  const load = parseLoad(OUTPUT);
  assert.deepEqual(format.activityLines({ agents: { running: 2, more: true }, load, placedAgoMs: [5000] }, 1000), [
    "Running agents: 2+",
    "1 placement(s) in the last hour, the last 6 s ago",
  ]);
  assert.deepEqual(format.loadLines({ load, cost: null, recent: 0 }).slice(0, 3), [
    "CPU pressure 1.50%",
    "Memory pressure 0.25%",
    "I/O pressure 0.75%",
  ]);
});

// ---------------------------------------------------------------------------------------------
// The screen

const { outputText } = ts.transpileModule(readFileSync(new URL("../client/HostsScreen.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

function openScreen(answer: () => Promise<rpc.Fleet>, compact = false) {
  const cells: any[] = [];
  let cursor = 0;
  let effects: (() => void)[] = [];
  let tree: any;
  let asked = 0;
  /** What the app's RPC function reaches; the app may hand the screen another. */
  let current = answer;
  /** The app hides a screen one has left: it stays mounted and measures as nothing. */
  let hidden = false;
  /** Set to hold the measure's answer back, as the app's own answers later. */
  let held: (() => void)[] | null = null;
  const view = {
    measureInWindow: (done: (x: number, y: number, w: number, h: number) => void) => {
      const answer = () => done(0, 0, hidden ? 0 : 800, hidden ? 0 : 600);
      if (held) held.push(answer);
      else answer();
    },
  };
  const timers = new Map<number, { run: () => void; ms: number; every: boolean }>();
  let nextTimer = 0;
  const react = {
    useRef: (initial: unknown) => (cells[cursor++] ??= { current: initial ?? view }),
    useState(initial: any) {
      const i = cursor++;
      if (!(i in cells)) cells[i] = typeof initial === "function" ? initial() : initial;
      const set = (next: any) => {
        cells[i] = next;
        queueMicrotask(render);
      };
      return [cells[i], set];
    },
    useEffect(run: () => any) {
      const i = cursor++;
      if (!cells[i]) effects.push(() => (cells[i] = { cleanup: run() }));
    },
  };
  const jsx = (type: unknown, props: object, key?: string) => ({ type, props, key });
  const modules: Record<string, unknown> = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Text: "Text", View: "View" },
    "@getpaseo/plugin/client": {
      useRpc: () => {
        const mine = current;
        return () => {
          asked += 1;
          return mine();
        };
      },
    },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", SidebarRow: "SidebarRow" },
    "./format.ts": format,
    "../shared/redact.ts": redact,
    "../shared/rpc.ts": rpc,
  };
  const timer = (every: boolean) => (run: () => void, ms: number) => {
    timers.set(++nextTimer, { run, ms, every });
    return nextTimer;
  };
  const clear = (id: number) => void timers.delete(id);
  const exports: any = {};
  new Function("require", "exports", "setTimeout", "setInterval", "clearTimeout", "clearInterval", outputText)(
    (name: string) => modules[name],
    exports,
    timer(false),
    timer(true),
    clear,
    clear,
  );
  function render() {
    cursor = 0;
    tree = exports.HostsScreen({ theme: { colors: {} }, layout: { compact } });
    for (const effect of effects.splice(0)) effect();
  }
  const text = (node: any): string => {
    if (Array.isArray(node)) return node.map(text).join("");
    if (node === null || node === undefined || typeof node === "boolean") return "";
    if (typeof node !== "object") return String(node);
    return `${text(node.props.children)}\n`;
  };
  render();
  return {
    exports,
    timers,
    asked: () => asked,
    hide: (value: boolean) => (hidden = value),
    reconnect(next: () => Promise<rpc.Fleet>) {
      current = next;
      render();
    },
    holdMeasure() {
      held = [];
      return () => held!.splice(0).forEach((answer) => answer());
    },
    text: () => text(tree),
    keys() {
      const found: string[] = [];
      const walk = (node: any) => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node?.props) return;
        if (node.key?.toString().startsWith("unconnected")) found.push(node.key);
        walk(node.props.children);
      };
      walk(tree);
      return found;
    },
    settle: () => new Promise((resolve) => setImmediate(resolve)),
    /** The delays of the next questions waiting to be asked. */
    waiting: () => [...timers.values()].filter((t) => !t.every).map((t) => t.ms),
    async fire() {
      for (const [id, t] of [...timers]) {
        if (t.every) continue;
        timers.delete(id);
        t.run();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
    close() {
      for (const cell of cells) cell?.cleanup?.();
    },
  };
}

async function fleetOf(checking = false): Promise<rpc.Fleet> {
  const rows = await hosts({ far: {} }).read();
  return { ok: true, hosts: rows.map((row) => ({ ...row, checking })) };
}

test("the screen asks again only after an answer, sooner while a host is being read", async () => {
  const fleet = await fleetOf();
  let give: (value: rpc.Fleet) => void = () => {};
  const screen = openScreen(() => new Promise((resolve) => (give = resolve)));
  await screen.settle();
  assert.equal(screen.asked(), 1);
  assert.deepEqual(screen.waiting(), [], "nothing is set while a question is out");
  give(fleet);
  await screen.settle();
  assert.deepEqual(screen.waiting(), [10_000]);
  assert.match(screen.text(), /desk[\s\S]*far/);
  await screen.fire();
  give(await fleetOf(true));
  await screen.settle();
  assert.deepEqual(screen.waiting(), [2000]);
  screen.close();
});

test("a closed screen asks nothing more, also when an answer arrives late", async () => {
  const fleet = await fleetOf();
  const screen = openScreen(async () => fleet);
  await screen.settle();
  screen.close();
  assert.equal(screen.timers.size, 0);

  let give: (value: rpc.Fleet) => void = () => {};
  const late = openScreen(() => new Promise((resolve) => (give = resolve)));
  await late.settle();
  late.close();
  give(fleet);
  await late.settle();
  assert.equal(late.timers.size, 0);
});

test("a screen the app has hidden asks nothing until it is on show again", async () => {
  const fleet = await fleetOf();
  const screen = openScreen(async () => fleet);
  await screen.settle();
  screen.hide(true);
  await screen.fire();
  await screen.fire();
  assert.equal(screen.asked(), 1);
  assert.deepEqual(screen.waiting(), [2000], "it only looks again");
  screen.hide(false);
  await screen.fire();
  assert.equal(screen.asked(), 2);
  screen.close();
});

test("a screen closed while it is being measured asks nothing", async () => {
  const fleet = await fleetOf();
  const screen = openScreen(async () => fleet);
  await screen.settle();
  const answer = screen.holdMeasure();
  await screen.fire();
  screen.close();
  answer();
  await screen.settle();
  assert.equal(screen.asked(), 1);
});

test("hosts that never connected are shown each on its own card", async () => {
  const rows = await hosts({ unborn: { never: true } }).read();
  const unborn = named(rows, "unborn");
  const screen = openScreen(async () => ({ ok: true, hosts: [unborn, unborn] }));
  await screen.settle();
  const keys = screen.keys();
  assert.equal(new Set(keys).size, 2, keys.join());
  screen.close();
});

test("the screen asks through the function the app last gave it", async () => {
  const screen = openScreen(async () => ({ ok: false, error: "old" }));
  await screen.settle();
  screen.reconnect(async () => ({ ok: false, error: "new" }));
  await screen.fire();
  assert.match(screen.text(), /new/);
  screen.close();
});

test("a failed question keeps the hosts shown, says why without secrets, and is asked again", async () => {
  const fleet = await fleetOf();
  let fail = false;
  const screen = openScreen(async () => {
    if (fail) throw new Error("socket closed, token=abc123");
    return fleet;
  });
  await screen.settle();
  fail = true;
  await screen.fire();
  assert.match(screen.text(), /Cannot ask the plugin: socket closed/);
  assert.doesNotMatch(screen.text(), /abc123/);
  assert.match(screen.text(), /desk[\s\S]*far/);
  assert.deepEqual(screen.waiting(), [10_000]);
  screen.close();
});

test("the screen shows why a host cannot be read", async () => {
  const rows = await hosts({ gone: { status: "offline" } }).read();
  const screen = openScreen(async () => ({ ok: true, hosts: rows }));
  await screen.settle();
  assert.match(screen.text(), /Cannot be read: the host is offline/);
  screen.close();
});

test("the sidebar row opens the screen and shows when it is open", () => {
  const screen = openScreen(async () => ({ ok: false, error: "" }));
  const opened: unknown[] = [];
  const row = screen.exports.HostsRow({ currentScreen: null, openScreen: (input: unknown) => opened.push(input) });
  row.props.onPress();
  assert.deepEqual(opened, [{ screenId: "hosts" }]);
  assert.equal(row.props.active, false);
  assert.equal(screen.exports.HostsRow({ currentScreen: { screenId: "hosts" } }).props.active, true);
  screen.close();
});

// ---------------------------------------------------------------------------------------------
// What the plugin registers, and takes back

test("a stopping plugin stops the screen's reads", async () => {
  const home = mkdtempSync(join(tmpdir(), "hb-"));
  const before = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    const handlers = new Map<unknown, (input: object, context: object) => Promise<rpc.Fleet>>();
    const cleanup = contributeServer({
      registerSettings: () => ({ read: async () => ({ status: "ready", values: createSettingsSchema().parse({}) }) }),
      addHook: () => {},
      handle: (contract: unknown, handler: any) => void handlers.set(contract, handler),
    } as any) as () => void;
    cleanup();
    const answer = await handlers.get(rpc.fleetRpc)!({}, { paseo: {} });
    assert.deepEqual(answer, { ok: false, error: "the plugin is stopping" });
  } finally {
    if (before === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});

test("the screen and its sidebar row are registered, and removed with the plugin", () => {
  const source = readFileSync(new URL("../index.client.tsx", import.meta.url), "utf8");
  const { outputText: entry } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  });
  const exports: any = {};
  const modules: Record<string, unknown> = {
    "./client/HostsScreen.tsx": { HostsRow: "row", HostsScreen: "screen", SCREEN_ID: "hosts" },
    "./client/BalancerPanel.tsx": {},
    "./client/SetupScreen.tsx": {},
  };
  new Function("require", "exports", entry)((name: string) => modules[name], exports);
  const live = new Map<string, any>();
  const add = (kind: string) => (contribution: object) => {
    live.set(kind, contribution);
    return () => void live.delete(kind);
  };
  const cleanup = exports.default({
    addWorkspacePanel: add("panel"),
    addCommandCenterItem: add("command"),
    addSettingsScreen: add("settings"),
    addScreen: add("screen"),
    addSidebarHeaderItem: add("row"),
  });
  assert.deepEqual([live.get("screen").id, live.get("screen").Component], ["hosts", "screen"]);
  assert.deepEqual([live.get("row").id, live.get("row").Component], ["hosts", "row"]);
  cleanup();
  assert.equal(live.size, 0);
});
