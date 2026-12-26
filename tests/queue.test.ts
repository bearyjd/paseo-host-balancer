import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StartInput } from "../server/panel.ts";
import { createQueue, LOOK_AGAIN_MS } from "../server/queue.ts";
import * as rpc from "../shared/rpc.ts";
import type { PaseoApi } from "../shared/types.ts";
import { openComponent } from "./screen.ts";

const paseo = {} as PaseoApi;
const task = (more: object = {}): rpc.QueuedTask => ({ projectId: "p1", label: "One", prompt: "do it", provider: "claude/small", ...more });
const result = (state: rpc.StartResult["state"], message = state as string): rpc.StartResult => ({ ok: state === "started", state, message, agent: null });
type Start = (input: StartInput, go: () => boolean, signal: AbortSignal) => Promise<rpc.StartResult>;
const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(start: Start, file = join(mkdtempSync(join(tmpdir(), "hb-queue-")), "deep", "queue.json")) {
  const tried: string[] = [];
  const told: string[] = [];
  const sleeps: { ms: number; wake: () => void }[] = [];
  const clock = {
    now: () => 1000,
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        sleeps.push({ ms, wake: resolve });
        signal?.addEventListener("abort", () => reject(new Error("woken")));
      }),
  };
  const queue = createQueue({
    file,
    clock,
    start: (_, input, signal, go) => (tried.push(input.requestId), start(input, go, signal)),
    onResult: (input, { state }) => told.push(`${input.requestId} ${state}`),
  });
  const items = () => {
    const list = queue.list();
    assert.ok(list.ok, list.ok ? "" : list.error);
    return list.items.map((item) => `${item.id} ${item.state}`);
  };
  return { queue, file, tried, told, sleeps, items };
}
const starts: Start = async (_, go) => (go() ? result("started") : result("no-host"));

test("a queued task starts by itself and leaves the queue", async () => {
  const h = setup(starts);
  h.queue.arm(paseo);
  h.queue.add("task-1", task());
  h.queue.add("task-1", task());
  await settle();
  assert.deepEqual([h.tried, h.items(), h.told], [["task-1"], [], ["task-1 started"]]);
  assert.equal(statSync(h.file).mode & 0o777, 0o600);
});

test("nothing starts before the daemon has handed over its API, and then what was saved does", async () => {
  const first = setup(starts);
  first.queue.add("task-1", task());
  await settle();
  assert.deepEqual(first.tried, []);
  first.queue.stop();
  const second = setup(starts, first.file);
  assert.deepEqual(second.items(), ["task-1 waiting"]);
  second.queue.arm(paseo);
  await settle();
  assert.deepEqual(second.tried, ["task-1"]);
});

test("a task no host can take waits with the reason, does not hold up the next, and is tried again", async () => {
  let room = false;
  const h = setup(async (input, go) => (input.projectId === "p1" && !room ? result("no-host", "all full") : starts(input, go, null!)));
  h.queue.arm(paseo);
  h.queue.edit({ kind: "pause", on: true });
  h.queue.add("task-1", task());
  h.queue.add("task-2", task());
  h.queue.add("task-3", task({ projectId: "p2" }));
  await settle();
  assert.deepEqual(h.tried, []);
  h.queue.edit({ kind: "pause", on: false });
  await settle();
  assert.deepEqual(h.tried, ["task-1", "task-3"], "a second task for the same hosts is not asked about in the same look");
  const list = h.queue.list();
  assert.deepEqual(list.ok && list.items.map((item) => item.note), ["all full", "all full"]);
  assert.deepEqual(h.told, ["task-3 started"], "a wait is no outcome");
  room = true;
  assert.equal(h.sleeps.at(-1)!.ms, LOOK_AGAIN_MS);
  h.sleeps.at(-1)!.wake();
  await settle();
  assert.deepEqual(h.items(), []);
});

test("a start that failed or whose end is not known is never repeated by itself", async () => {
  for (const [state, expected] of [["failed", "failed"], ["unknown", "unknown"], ["throws", "unknown"]] as const) {
    const h = setup(async (_, go) => {
      go();
      if (state === "throws") throw new Error("socket closed");
      return result(state);
    });
    h.queue.arm(paseo);
    h.queue.add("task-1", task());
    await settle();
    h.queue.arm(paseo);
    await settle();
    assert.deepEqual([h.tried.length, h.items()], [1, [`task-1 ${expected}`]]);
    h.queue.edit({ kind: "retry", id: "task-1" });
    await settle();
    assert.equal(h.tried.length, 2, "the user can");
  }
});

test("a plugin that stops during a start leaves it as not known, and the next run does not start it", async () => {
  let finish = (_: rpc.StartResult) => {};
  const first = setup((_, go) => (go(), new Promise((resolve) => (finish = resolve))));
  first.queue.arm(paseo);
  first.queue.add("task-1", task());
  await settle();
  assert.deepEqual(first.items(), ["task-1 starting"]);
  assert.equal(first.queue.edit({ kind: "remove", id: "task-1" }).ok, false);
  const second = setup(starts, first.file);
  second.queue.arm(paseo);
  first.queue.stop();
  finish(result("failed"));
  await settle();
  assert.deepEqual([second.items(), second.tried], [["task-1 unknown"], []]);
});

test("a task removed or paused while the hosts are read is not started", async () => {
  for (const edit of [{ kind: "remove", id: "task-1" }, { kind: "pause", on: true }] as const) {
    let read = () => {};
    let went: boolean | undefined;
    const h = setup(async (_, go) => {
      await new Promise<void>((resolve) => (read = resolve));
      went = go();
      return result(went ? "started" : "no-host", "taken back");
    });
    h.queue.arm(paseo);
    h.queue.add("task-1", task());
    await settle();
    h.queue.edit(edit);
    read();
    await settle();
    assert.equal(went, false);
    const list = h.queue.list();
    assert.deepEqual(list.ok && list.items.map((item) => [item.state, item.note]), edit.kind === "remove" ? [] : [["waiting", null]]);
    assert.deepEqual(h.told, []);
  }
});

test("tasks move up and down, and a queue that cannot be read is set aside and paused", () => {
  const h = setup(starts);
  for (const id of ["a", "b", "c"]) h.queue.add(id, task());
  h.queue.edit({ kind: "move", id: "c", up: true });
  h.queue.edit({ kind: "move", id: "a", up: true });
  h.queue.edit({ kind: "move", id: "a", up: false });
  assert.deepEqual(h.items(), ["c waiting", "a waiting", "b waiting"]);
  assert.equal(h.queue.edit({ kind: "remove", id: "gone" }).ok, false);
  writeFileSync(h.file, "{ half");
  const list = h.queue.list();
  assert.ok(list.ok && list.paused && list.items.length === 0);
  assert.equal(readFileSync(`${h.file}.corrupt-1000`, "utf8"), "{ half");
  assert.equal(existsSync(h.file), true);
});

test("a disk that refuses adds nothing and says so", () => {
  const directory = mkdtempSync(join(tmpdir(), "hb-queue-"));
  writeFileSync(join(directory, "file"), "");
  const h = setup(starts, join(directory, "file", "queue.json"));
  const answer = h.queue.add("task-1", task());
  assert.equal(answer.ok, false);
});

test("the list shows each task's state, and an unknown one says to look before starting again", async () => {
  const item = (id: string, state: string, note: string | null = null) => ({ id, title: `job ${id}`, label: "One", model: "claude/small", size: "normal", ageMs: 1000, state, note });
  const items = [item("a", "waiting", "all full"), item("b", "starting"), item("c", "unknown")];
  const sent: any[] = [];
  const view = openComponent<any>("QueueList", async (contract, input) => {
    if (contract === rpc.queueRpc) return { ok: true, paused: false, items };
    sent.push(input);
    return { ok: true, paused: true, items: items.slice(0, 1) };
  });
  await view.settle();
  await view.settle();
  assert.match(view.text(), /job a\nWaiting[^]*all full[^]*job b\nStarting[^]*job c\nNot known[^]*Look at the agents of every host/);
  assert.equal(view.find("hb-queue-remove-b"), undefined);
  assert.equal(view.find("hb-queue-retry-a"), undefined);
  assert.ok(view.find("hb-queue-retry-c"));
  view.find("hb-queue-pause").onPress();
  await view.settle();
  await view.settle();
  assert.equal(rpc.queueEditRpc.input.safeParse(sent[0]).success, true);
  assert.match(view.text(), /Queue \(1\), paused/);
  view.close();
});

test("a request sent again after its task started, or was removed, adds nothing", async () => {
  const h = setup(starts);
  h.queue.arm(paseo);
  h.queue.add("task-1", task());
  await settle();
  assert.equal(h.queue.add("task-1", task()).ok, true);
  const next = setup(starts, h.file);
  next.queue.arm(paseo);
  next.queue.add("task-1", task());
  await settle();
  assert.deepEqual([h.tried, next.tried], [["task-1"], []]);
});

test("whatever goes wrong before anything is made keeps the task waiting", async () => {
  for (const fails of [async () => result("failed", "settings invalid"), async () => { throw new Error("no answer"); }]) {
    const h = setup(fails);
    h.queue.arm(paseo);
    h.queue.add("task-1", task());
    await settle();
    assert.deepEqual([h.items(), h.told, h.sleeps.at(-1)!.ms], [["task-1 waiting"], [], LOOK_AGAIN_MS]);
  }
});

test("a start whose end cannot be saved is not known, not forever starting", { skip: process.getuid?.() === 0 }, async () => {
  let directory = "";
  const h = setup(async (_, go) => {
    go();
    chmodSync(directory, 0o500);
    return result("started");
  });
  directory = join(h.file, "..");
  h.queue.arm(paseo);
  h.queue.add("task-1", task());
  await settle();
  chmodSync(directory, 0o700);
  assert.deepEqual(h.items(), ["task-1 unknown"]);
  assert.equal(h.queue.edit({ kind: "remove", id: "task-1" }).ok, true);
});

test("a queue that cannot be read for a moment is looked at again", { skip: process.getuid?.() === 0 }, async () => {
  const h = setup(async () => (chmodSync(h.file, 0o000), result("no-host")));
  h.queue.arm(paseo);
  h.queue.add("task-1", task());
  h.queue.add("task-2", task({ projectId: "p2" }));
  await settle();
  assert.equal(h.sleeps.at(-1)!.ms, LOOK_AGAIN_MS);
  chmodSync(h.file, 0o600);
  h.sleeps.at(-1)!.wake();
  await settle();
  assert.ok(h.tried.length > 1);
});

test("a lock left by a killed run does not hold the queue for long", () => {
  const h = setup(starts);
  h.queue.add("task-1", task());
  writeFileSync(`${h.file}.lock`, "");
  assert.match(JSON.stringify(h.queue.add("task-2", task())), /another run/);
  utimesSync(`${h.file}.lock`, 1, 1);
  assert.equal(h.queue.add("task-2", task()).ok, true);
  assert.equal(existsSync(`${h.file}.lock`), false);
});

test("two runs of the plugin side by side start each task once", { timeout: 60_000 }, async () => {
  const h = setup(starts);
  const ids = Array.from({ length: 40 }, (_, i) => `task-${i}`);
  for (const id of ids) h.queue.add(id, task({ projectId: id }));
  const script = `
    import { createQueue } from ${JSON.stringify(new URL("../server/queue.ts", import.meta.url).href)};
    import { systemClock } from ${JSON.stringify(new URL("../server/system.ts", import.meta.url).href)};
    const queue = createQueue({ file: ${JSON.stringify(h.file)}, clock: systemClock, start: async (_, input, signal, go) => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
      if (!go()) return { ok: false, state: "no-host", message: "", agent: null };
      console.log(input.requestId);
      return { ok: true, state: "started", message: "", agent: null };
    } });
    queue.arm({});
    setTimeout(() => process.exit(0), 6000);`;
  const run = () =>
    new Promise<string>((resolve) => {
      const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "ignore"] });
      let out = "";
      child.stdout.on("data", (data) => (out += data));
      child.on("close", () => resolve(out));
    });
  const started = (await Promise.all([run(), run()])).join("\n").split("\n").filter(Boolean);
  assert.deepEqual(started.sort(), [...ids].sort());
  assert.deepEqual(h.items(), []);
});
