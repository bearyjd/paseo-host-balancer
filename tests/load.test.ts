import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  ensureProbeWorkspace,
  parseLoad,
  PROBE_METADATA_KEY,
  PROBE_WORKSPACE_TITLE,
  providerProblem,
  readLocalLoad,
  readRemoteLoad,
  runRemoteCommand,
} from "../server/load.ts";
import { runCommand, systemClock } from "../server/system.ts";
import type { Clock, CommandRunner, Deps, MappedPath, PaseoApi } from "../shared/types.ts";

const path = "/srv/repo" as MappedPath;
const OUTPUT = [
  "HB1 cpus 8",
  "HB1 load1 2.50",
  "HB1 MemTotal 16777216",
  "HB1 MemAvailable 8388608",
  "HB1 SwapTotal 8388608",
  "HB1 SwapFree 4194304",
  "HB1 cpuPressure 1.25",
];
const LOAD = {
  cpus: 8,
  load1: 2.5,
  memTotalMb: 16384,
  memAvailableMb: 8192,
  swapTotalMb: 8192,
  swapFreeMb: 4096,
  cpuPressure: 1.25,
};

let hosts = 0;
/** A fresh id for each test, because the probe workspace lock is kept per host. */
const newId = () => `server-${++hosts}`;

async function drain() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Time moves only when advance() is called. */
function manualClock() {
  let now = 1_000_000;
  const sleepers = new Set<{ at: number; wake: () => void }>();
  const clock: Clock = {
    now: () => now,
    sleep(ms, signal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(signal.reason);
        const sleeper = { at: now + ms, wake: () => resolve() };
        sleepers.add(sleeper);
        signal?.addEventListener("abort", () => {
          sleepers.delete(sleeper);
          reject(signal.reason);
        }, { once: true });
      });
    },
  };
  async function advance(ms: number) {
    const target = now + ms;
    await drain();
    for (;;) {
      const next = [...sleepers].filter((s) => s.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      sleepers.delete(next);
      now = next.at;
      next.wake();
      await drain();
    }
    now = target;
    await drain();
  }
  return { clock, advance };
}

function watch<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: unknown } = { done: false };
  promise.then(
    (value) => Object.assign(state, { done: true, value }),
    (error) => Object.assign(state, { done: true, error }),
  );
  return state;
}

type Stage = "connect" | "list" | "create-workspace" | "create-terminal" | "capture" | "kill" | "dispose";

interface FakeOptions {
  /** Stages that do not answer until open() is called. */
  hang?: Stage[];
  /** Workspaces on the host, one array per page. */
  pages?: object[][];
  output?: string[] | null;
  exit?: number;
}

function fakeHost(options: FakeOptions = {}) {
  const calls: string[] = [];
  const held: (() => void)[] = [];
  const seen: { list: any[]; workspace: any[]; terminal: any[] } = { list: [], workspace: [], terminal: [] };
  const pages = options.pages ?? [[]];
  const step = <T>(stage: Stage, value: () => T): Promise<T> => {
    calls.push(stage);
    if (!options.hang?.includes(stage)) return Promise.resolve().then(value);
    return new Promise<T>((resolve) => held.push(() => resolve(value())));
  };
  let marker = "";
  const api = {
    workspaces: {
      list(input: any) {
        seen.list.push(input);
        const page = input.page.cursor ? Number(input.page.cursor) : 0;
        return step("list", () => {
          const hasMore = page + 1 < pages.length;
          return { entries: pages[page], pageInfo: { hasMore, nextCursor: hasMore ? String(page + 1) : null } };
        });
      },
      create(input: any) {
        seen.workspace.push(input);
        return step("create-workspace", () => {
          pages[0]!.push({ id: "created", title: input.title, name: input.title, metadata: input.metadata });
          return { id: "created" };
        });
      },
    },
    terminals: {
      create(input: any) {
        seen.terminal.push(input);
        marker = /HB-END-[0-9a-f]{8}/.exec(input.args[1])![0];
        return step("create-terminal", () => ({
          capture: () =>
            step("capture", () => {
              const output = options.output === undefined ? OUTPUT : options.output;
              return { lines: output ? [...output, "", `${marker} ${options.exit ?? 0} .`, ""] : [] };
            }),
          kill: () => step("kill", () => {}),
        }));
      },
    },
    dispose: () => step("dispose", () => {}),
  } as unknown as PaseoApi;
  return {
    api,
    calls,
    seen,
    count: (stage: Stage) => calls.filter((c) => c === stage).length,
    open: () => held.splice(0).forEach((resolve) => resolve()),
    connect: () => step("connect", () => api),
  };
}

function deps(host: ReturnType<typeof fakeHost>, clock: Clock, run?: CommandRunner): Deps {
  return {
    clock,
    paseo: { hosts: { client: () => host.connect() } } as unknown as PaseoApi,
    run: run ?? (async () => ({ exitCode: 1, stdout: "", stderr: "" })),
  };
}

const remote = (host: ReturnType<typeof fakeHost>, clock: Clock, signal = new AbortController().signal) =>
  readRemoteLoad(deps(host, clock), { serverId: newId(), path }, { signal, deadlineMs: 5000 });

// --- parseLoad ---------------------------------------------------------------------------------

test("a lookup of the probe workspace that is there does not queue behind another one", async () => {
  const id = newId();
  const marked = [[{ id: "probe", metadata: { [PROBE_METADATA_KEY]: 1 } }]];
  const slow = fakeHost({ pages: marked, hang: ["list"] });
  const quick = fakeHost({ pages: marked });
  const signal = new AbortController().signal;
  const first = ensureProbeWorkspace(slow.api, id, path, signal);
  assert.equal(await ensureProbeWorkspace(quick.api, id, path, signal), "probe");
  slow.open();
  assert.equal(await first, "probe");
});

test("parseLoad returns megabytes and the CPU pressure", () => {
  assert.deepEqual(parseLoad(["noise", ...OUTPUT, ""]), LOAD);
});

test("parseLoad works without CPU pressure", () => {
  const load = parseLoad(OUTPUT.slice(0, -1));
  assert.equal("cpuPressure" in load, false);
  assert.equal("cpuPressure" in parseLoad([...OUTPUT.slice(0, -1), "HB1 cpuPressure n/a"]), false);
});

test("parseLoad throws on a missing or unreadable required value", () => {
  for (let i = 0; i < 6; i += 1) {
    const key = OUTPUT[i]!.split(" ")[1]!;
    assert.throws(() => parseLoad(OUTPUT.filter((_, at) => at !== i)), new RegExp(key), key);
    assert.throws(() => parseLoad(OUTPUT.map((line, at) => (at === i ? `HB1 ${key} ?` : line))), new RegExp(key));
  }
});

test("parseLoad refuses a host with no CPUs or no memory", () => {
  const replace = (at: number, line: string) => OUTPUT.map((old, i) => (i === at ? line : old));
  assert.throws(() => parseLoad(replace(0, "HB1 cpus 0")), /no CPUs/);
  assert.throws(() => parseLoad(replace(2, "HB1 MemTotal 0")), /no memory/);
});

// --- the local host ----------------------------------------------------------------------------

const local = (run: CommandRunner, clock: Clock, signal = new AbortController().signal) =>
  readLocalLoad(deps(fakeHost(), clock, run), { signal, deadlineMs: 5000 });

test("the local host is read from /proc with the real command runner", async () => {
  const reading = await readLocalLoad(
    { clock: systemClock, run: runCommand, paseo: {} as PaseoApi },
    { signal: new AbortController().signal, deadlineMs: 5000 },
  );
  assert.ok(reading.ok, JSON.stringify(reading));
  assert.ok(reading.load.cpus >= 1 && reading.load.memTotalMb > 0 && reading.load.load1 >= 0);
});

test("a failed local script is a failed reading", async () => {
  const { clock } = manualClock();
  const reading = await local(async () => ({ exitCode: 2, stdout: OUTPUT.join("\n"), stderr: "" }), clock);
  assert.equal(reading.ok, false);
});

test("a local read that never answers ends at the deadline", async () => {
  const { clock, advance } = manualClock();
  const state = watch(local(() => new Promise(() => {}), clock));
  await advance(4999);
  assert.equal(state.done, false);
  await advance(1);
  assert.deepEqual(state.value, { ok: false, reason: "no reading within 5 s", ms: 5000 });
});

test("cancel stops a local read, and nothing runs when already cancelled", async () => {
  const { clock } = manualClock();
  const cancelled = new AbortController();
  const reason = new Error("cancelled");
  let ran = 0;
  const run: CommandRunner = () => {
    ran += 1;
    return new Promise(() => {});
  };
  const state = watch(local(run, clock, cancelled.signal));
  await drain();
  cancelled.abort(reason);
  await drain();
  assert.equal(state.error, reason);
  await assert.rejects(local(run, clock, cancelled.signal), reason);
  assert.equal(ran, 1);
});

// --- the probe workspace -------------------------------------------------------------------------

const live = () => new AbortController().signal;

test("an existing probe workspace is reused, found by its metadata on any page, whatever its title", async () => {
  const marked = { id: "probe", title: "renamed", metadata: { [PROBE_METADATA_KEY]: 1 } };
  const host = fakeHost({ pages: [[{ id: "other", title: "work" }], [marked]] });
  assert.equal(await ensureProbeWorkspace(host.api, newId(), path, live()), "probe");
  assert.equal(host.count("create-workspace"), 0);
  assert.equal(host.count("list"), 2);
});

test("a user's workspace is never adopted by its title or name", async () => {
  const marks = [
    { title: PROBE_WORKSPACE_TITLE },
    { name: PROBE_WORKSPACE_TITLE },
    { metadata: { [PROBE_METADATA_KEY]: null } },
  ];
  for (const mark of marks) {
    const host = fakeHost({ pages: [[{ id: "users", ...mark }]] });
    assert.equal(await ensureProbeWorkspace(host.api, newId(), path, live()), "created");
  }
});

test("the probe workspace is created as a background directory when there is none", async () => {
  const host = fakeHost({ pages: [[{ id: "old", metadata: { [PROBE_METADATA_KEY]: 1 }, archivingAt: "2026-01-01" }]] });
  assert.equal(await ensureProbeWorkspace(host.api, newId(), path, live()), "created");
  assert.equal(host.seen.list[0].includeBackground, true);
  assert.equal(host.seen.list[0].filter.includeBackground, true);
  assert.deepEqual(host.seen.workspace, [{
    source: { kind: "directory", path },
    title: PROBE_WORKSPACE_TITLE,
    background: true,
    metadata: { [PROBE_METADATA_KEY]: 1 },
  }]);
});

test("concurrent calls for one host create one probe workspace", async () => {
  const host = fakeHost();
  const id = newId();
  const ids = await Promise.all([1, 2, 3].map(() => ensureProbeWorkspace(host.api, id, path, live())));
  assert.deepEqual(ids, ["created", "created", "created"]);
  assert.equal(host.count("create-workspace"), 1);
});

test("one caller's cancel does not fail the next, and no second workspace appears", async () => {
  const host = fakeHost({ hang: ["create-workspace"] });
  const id = newId();
  const cancelled = new AbortController();
  const first = watch(ensureProbeWorkspace(host.api, id, path, cancelled.signal));
  const second = watch(ensureProbeWorkspace(host.api, id, path, live()));
  await drain();
  cancelled.abort(new Error("cancelled"));
  await drain();
  assert.equal(first.done, true);
  assert.equal(second.done, false);
  assert.equal(host.count("create-workspace"), 1);
  host.open();
  await drain();
  assert.equal(second.value, "created");
  assert.equal(host.count("create-workspace"), 1);
});

test("a list that never answers does not keep the next caller waiting", async () => {
  const id = newId();
  const cancelled = new AbortController();
  const first = watch(ensureProbeWorkspace(fakeHost({ hang: ["list"] }).api, id, path, cancelled.signal));
  await drain();
  cancelled.abort(new Error("cancelled"));
  const second = watch(ensureProbeWorkspace(fakeHost().api, id, path, live()));
  await drain();
  assert.equal(first.done, true);
  assert.equal(second.value, "created");
});

test("no probe workspace is created once cancelled, or when the search is unfinished", async () => {
  const cancelled = new AbortController();
  const host = fakeHost();
  // Cancels while the answer is being searched: after the list, before the create.
  host.api.workspaces.list = (async () => ({
    entries: { find: () => void cancelled.abort(new Error("cancelled")) },
    pageInfo: { hasMore: false, nextCursor: null },
  })) as unknown as typeof host.api.workspaces.list;
  await assert.rejects(ensureProbeWorkspace(host.api, newId(), path, cancelled.signal), /cancelled/);
  assert.equal(host.count("create-workspace"), 0);

  const endless = fakeHost({ pages: Array.from({ length: 101 }, () => []) });
  await assert.rejects(ensureProbeWorkspace(endless.api, newId(), path, live()), /too many workspaces/);
  assert.equal(endless.count("create-workspace"), 0);
});

// --- a whole remote probe ------------------------------------------------------------------------

test("a remote reading uses one terminal, kills it and disposes the client", async () => {
  const { clock } = manualClock();
  const host = fakeHost();
  const reading = await remote(host, clock);
  assert.deepEqual(reading, { ok: true, load: LOAD, ms: 0 });
  assert.deepEqual(host.calls, ["connect", "list", "create-workspace", "create-terminal", "capture", "kill", "dispose"]);
  const terminal = host.seen.terminal[0];
  assert.equal(terminal.workspaceId, "created");
  assert.equal(terminal.cwd, path);
  assert.equal(terminal.command, "/bin/sh");
});

test("a failed script or unreadable output is a failed reading, still cleaned up", async () => {
  for (const options of [{ exit: 3 }, { output: ["garbage"] }]) {
    const { clock } = manualClock();
    const host = fakeHost(options);
    const reading = await remote(host, clock);
    assert.equal(reading.ok, false);
    assert.equal(host.count("kill"), 1);
    assert.equal(host.count("dispose"), 1);
  }
});

test("a secret in a connection error is not in the reading", async () => {
  const paseo = {
    hosts: {
      client: async () => {
        throw new Error("cannot open tcp://tower:6767?password=hunter2");
      },
    },
  } as unknown as PaseoApi;
  const reading = await readRemoteLoad(
    { clock: systemClock, run: runCommand, paseo },
    { serverId: newId(), path },
    { signal: live(), deadlineMs: 5000 },
  );
  assert.ok(!reading.ok);
  assert.match(reading.reason, /cannot open tcp:\/\/tower:6767\?\[redacted\] \(while connecting\)/);
  assert.doesNotMatch(reading.reason, /hunter2/);
});

test("a remote error is reported and the client disposed", async () => {
  const { clock } = manualClock();
  const host = fakeHost();
  host.api.terminals.create = async () => {
    throw new Error("Workspace is not active");
  };
  const reading = await remote(host, clock);
  assert.ok(!reading.ok);
  assert.match(reading.reason, /Workspace is not active \(while reading the load\)/);
  assert.equal(host.count("dispose"), 1);
});

const creations = (host: ReturnType<typeof fakeHost>) =>
  host.count("create-workspace") + host.count("create-terminal");

const STAGES: Stage[] = ["connect", "list", "create-workspace", "create-terminal", "capture", "kill", "dispose"];

for (const stage of STAGES) {
  const readingSurvives = stage === "kill" || stage === "dispose";

  test(`one deadline covers a probe stuck at ${stage}`, async () => {
    const { clock, advance } = manualClock();
    const host = fakeHost({ hang: [stage] });
    const state = watch(remote(host, clock));
    await advance(4000);
    assert.equal(state.done, false);
    await advance(1000);
    assert.equal(state.done, true);
    assert.equal(state.value!.ok, readingSurvives);
    assert.ok(state.value!.ms <= 5000);
    if (!state.value!.ok) assert.match(state.value!.reason, /no reading within 5 s/);

    const before = creations(host);
    host.open();
    await advance(10_000);
    assert.equal(creations(host), before, "nothing is created after the deadline");
    if (stage !== "dispose") assert.equal(host.count("dispose"), 1);
    assert.equal(host.count("kill"), host.count("create-terminal"), "every terminal is killed");
  });

  test(`cancel stops a probe stuck at ${stage}`, async () => {
    const { clock, advance } = manualClock();
    const host = fakeHost({ hang: [stage] });
    const cancelled = new AbortController();
    const reason = new Error("cancelled");
    const state = watch(remote(host, clock, cancelled.signal));
    await advance(100);
    const before = creations(host);
    cancelled.abort(reason);
    await drain();
    // A stuck kill or dispose is cleanup, so it is still waited for, up to the deadline.
    if (readingSurvives) await advance(4900);
    assert.equal(state.done, true);
    if (!readingSurvives) assert.equal(state.error, reason);

    host.open();
    await advance(10_000);
    assert.equal(creations(host), before, "nothing is created after a cancel");
    if (stage !== "dispose") assert.equal(host.count("dispose"), 1);
    assert.equal(host.count("kill"), host.count("create-terminal"), "every terminal is killed");
  });
}

test("a terminal that arrives late is killed before its client is disposed", async () => {
  const { clock, advance } = manualClock();
  const host = fakeHost({ hang: ["create-terminal"] });
  const state = watch(remote(host, clock));
  await advance(5000);
  assert.equal(state.done, true);
  assert.equal(host.count("dispose"), 0);
  host.open();
  await drain();
  assert.deepEqual(host.calls.slice(-2), ["kill", "dispose"]);
});

test("the client is kept until a late probe workspace creation has answered", async () => {
  const { clock, advance } = manualClock();
  const host = fakeHost({ hang: ["create-workspace"] });
  const state = watch(remote(host, clock));
  await advance(5000);
  assert.equal(state.done, true);
  assert.equal(host.count("dispose"), 0);
  host.open();
  await drain();
  assert.equal(host.count("dispose"), 1);
});

test("a client kept for late work is disposed anyway after a while", async () => {
  const { clock, advance } = manualClock();
  const host = fakeHost({ hang: ["create-terminal"] });
  const state = watch(remote(host, clock));
  await advance(5000);
  assert.equal(state.done, true);
  await advance(5000);
  assert.equal(host.count("dispose"), 1);
});

test("nothing is opened when the call is already cancelled", async () => {
  const { clock } = manualClock();
  const host = fakeHost();
  await assert.rejects(remote(host, clock, AbortSignal.abort(new Error("cancelled"))), /cancelled/);
  assert.deepEqual(host.calls, []);
});

// --- runRemoteCommand ----------------------------------------------------------------------------

test("the terminal is killed inside the command's own deadline", async () => {
  const { clock, advance } = manualClock();
  const host = fakeHost({ output: null });
  const deadlineAt = clock.now() + 2000;
  let killedAt = 0;
  const create = host.api.terminals.create.bind(host.api.terminals);
  host.api.terminals.create = async (input) => {
    const terminal = await create(input);
    const kill = terminal.kill.bind(terminal);
    terminal.kill = () => {
      killedAt = clock.now();
      return kill();
    };
    return terminal;
  };
  const state = watch(
    runRemoteCommand(host.api, "w", { name: "n", script: "true" }, { clock, signal: live(), deadlineAt }),
  );
  await advance(2000);
  assert.match(String(state.error), /deadline/);
  assert.ok(killedAt > 0 && killedAt < deadlineAt, `killed at ${killedAt - deadlineAt}`);
});

test("no terminal is created after a cancel or a passed deadline", async () => {
  const { clock } = manualClock();
  const host = fakeHost();
  const command = { name: "n", script: "true" };
  const aborted = AbortSignal.abort(new Error("cancelled"));
  await assert.rejects(
    runRemoteCommand(host.api, "w", command, { clock, signal: aborted, deadlineAt: clock.now() + 5000 }),
    /cancelled/,
  );
  await assert.rejects(
    runRemoteCommand(host.api, "w", command, { clock, signal: live(), deadlineAt: clock.now() }),
    /deadline/,
  );
  assert.deepEqual(host.calls, []);
});

/** Runs the terminal command with the real shell; capture returns the output so far. */
function shellHost() {
  let killed = 0;
  const api = {
    workspaces: {
      list: async () => ({
        entries: [{ id: "probe", metadata: { [PROBE_METADATA_KEY]: 1 } }],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
    terminals: {
      create: async ({ command, args }: { command: string; args: string[] }) => {
        // A terminal is one stream. Two pipes can deliver stderr after the end marker.
        const [flag, script] = args;
        const child = spawn(command, [flag!, `exec 2>&1\n${script}`], { stdio: ["ignore", "pipe", "ignore"] });
        let text = "";
        child.stdout.on("data", (chunk) => (text += chunk));
        return {
          capture: async () => ({ lines: text.split("\n") }),
          kill: async () => {
            // The shell has replaced itself with sleep, so this PID is all there is to stop.
            assert.equal(child.exitCode, null, "the terminal outlives the marker");
            child.kill("SIGKILL");
            killed += 1;
          },
        };
      },
    },
    dispose: async () => {},
  } as unknown as PaseoApi;
  return { api, killed: () => killed };
}

test("the wrapper reports output and exit code under a real shell", async () => {
  const cases: [string, number, string[]][] = [
    ["echo one; echo two", 0, ["one", "two"]],
    ["printf 'no newline'", 0, ["no newline"]],
    ["echo blank; echo", 0, ["blank", ""]],
    ["echo bad >&2; exit 7", 7, ["bad"]],
    ["false", 1, []],
    ["true # a trailing comment", 0, []],
  ];
  for (const [script, exitCode, lines] of cases) {
    const shell = shellHost();
    const result = await runRemoteCommand(
      shell.api,
      "w",
      { name: "n", script },
      { clock: systemClock, signal: live(), deadlineAt: Date.now() + 5000 },
    );
    assert.deepEqual(result, { exitCode, lines }, script);
    assert.equal(shell.killed(), 1, script);
  }
});

test("the real load script gives a reading through a real shell", async () => {
  const shell = shellHost();
  const reading = await readRemoteLoad(
    { clock: systemClock, run: runCommand, paseo: { hosts: { client: async () => shell.api } } as unknown as PaseoApi },
    { serverId: newId(), path },
    { signal: live(), deadlineMs: 5000 },
  );
  assert.ok(reading.ok, JSON.stringify(reading));
  assert.ok(reading.load.cpus >= 1 && reading.load.memAvailableMb > 0);
  assert.equal(shell.killed(), 1);
});

test("a provider answer that holds an error says nothing about the provider", async () => {
  const api = (answer: object) => ({ providers: { listAvailable: async () => answer } }) as unknown as PaseoApi;
  assert.equal(await providerProblem(api({ providers: [], error: "boom" }), "claude"), null);
  assert.match((await providerProblem(api({ providers: [], error: null }), "claude"))!, /not set up/);
  assert.match((await providerProblem(api({ providers: [{ provider: "claude", available: false }] }), "claude"))!, /not available/);
});
