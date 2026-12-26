import assert from "node:assert/strict";
import { test } from "node:test";
import { agentLimit, chooseHost, costOf } from "../server/score.ts";
import { DEFAULT_TUNING, type Exclusion, type HostLoad, type HostReading } from "../shared/types.ts";

const GB = 1024;
const load = (over: Partial<HostLoad> = {}): HostLoad => ({
  cpus: 8,
  load1: 0,
  memTotalMb: 16 * GB,
  memAvailableMb: 16 * GB,
  swapTotalMb: 8 * GB,
  swapFreeMb: 8 * GB,
  ...over,
});
const reading = (name: string, over: Partial<HostLoad> = {}, isLocal = false): HostReading => ({
  host: { serverId: `id-${name}`, label: name, isLocal },
  reading: { ok: true, load: load(over), ms: 1 },
});
const local = (over: Partial<HostLoad> = {}) => reading("here", over, true);
const none = () => 0;
/** A fixed preference, so that tests of the rule do not move when the default is tuned again. */
const RULE = { ...DEFAULT_TUNING, localPreference: 0.25 };
const choose = (readings: HostReading[], excluded: Exclusion[] = [], recent = none) =>
  chooseHost(readings, recent, RULE, excluded);

test("the cost adds load per CPU, used memory and used swap", () => {
  const busy = load({ load1: 4, memAvailableMb: 4 * GB, swapFreeMb: 2 * GB });
  assert.equal(costOf(busy, 0, DEFAULT_TUNING), 4 / 8 + 0.5 * 0.75 + 0.25 * 0.75);
});

test("each recent placement adds 2 to the load", () => {
  assert.equal(costOf(load({ load1: 2 }), 3, DEFAULT_TUNING), (2 + 3 * 2) / 8);
});

test("tuning changes the cost", () => {
  const tuning = { ...DEFAULT_TUNING, memoryWeight: 1, swapWeight: 2, recentPlacementLoad: 4 };
  const busy = load({ load1: 4, memAvailableMb: 4 * GB, swapFreeMb: 2 * GB });
  assert.equal(costOf(busy, 1, tuning), 1 + 0.75 + 1.5);
});

test("a host without swap has no swap cost", () => {
  assert.equal(costOf(load({ swapTotalMb: 0, swapFreeMb: 0 }), 0, DEFAULT_TUNING), 0);
});

test("local wins unless a remote host is cheaper by more than 0.25", () => {
  const atLimit = choose([local({ load1: 2 }), reading("a")]);
  assert.equal(atLimit.chosen!.host.isLocal, true);
  assert.deepEqual(atLimit.ranked.map((s) => s.host.label), ["a", "here"]);
  assert.match(atLimit.reason, /not cheaper by more than 0\.25/);

  const beyond = choose([local({ load1: 2.5 }), reading("a")]);
  assert.equal(beyond.chosen!.host.label, "a");
  assert.match(beyond.reason, /by more than 0\.25/);
});

test("rounding error does not break a difference of exactly 0.25", () => {
  const choice = choose([local({ cpus: 10, load1: 5.5 }), reading("a", { cpus: 10, load1: 3 })]);
  assert.equal(choice.chosen!.host.isLocal, true);
});

test("recent placements move the next choice", () => {
  const readings = [local({ load1: 3 }), reading("a")];
  assert.equal(choose(readings).chosen!.host.label, "a");
  const after = choose(readings, [], ((id: string) => (id === "id-a" ? 2 : 0)) as () => number);
  assert.equal(after.chosen!.host.isLocal, true);
  assert.equal(after.ranked.find((s) => s.host.label === "a")!.recent, 2);
});

test("a host under 2 GB available is skipped and named", () => {
  const choice = choose([local({ load1: 4 }), reading("small", { memAvailableMb: 2047 })]);
  assert.equal(choice.chosen!.host.isLocal, true);
  assert.equal(choice.excluded[0]!.code, "low-memory");
  assert.equal(choice.excluded[0]!.serverId, "id-small");
  assert.match(choice.reason, /small .*2047 MB available/);

  const enough = choose([local({ load1: 8 }), reading("small", { memAvailableMb: 2048 })]);
  assert.equal(enough.excluded.length, 0);
  assert.equal(enough.chosen!.host.label, "small");
});

test("a host with no reading is skipped and named", () => {
  const silent: HostReading = {
    host: { serverId: "id-silent", label: "", isLocal: false },
    reading: { ok: false, reason: "no reading within 5 s", ms: 5000 },
  };
  const choice = choose([local(), silent]);
  assert.equal(choice.excluded[0]!.code, "no-reading");
  assert.equal(choice.excluded[0]!.host, "id-silent");
  assert.match(choice.reason, /id-silent \(no load reading: no reading within 5 s\)/);
});

test("when local does not qualify the cheapest remote host wins", () => {
  const choice = choose([local({ memAvailableMb: 100 }), reading("b", { load1: 8 }), reading("a", { load1: 16 })]);
  assert.equal(choice.chosen!.host.label, "b");
});

test("equal remote costs are settled by label, whatever the order", () => {
  // The serverIds run against the labels, so that only the label can give this order.
  const first = { ...reading("a"), host: { serverId: "id-z", label: "a", isLocal: false } };
  for (const readings of [[reading("b"), first], [first, reading("b")]]) {
    assert.equal(choose(readings).chosen!.host.label, "a");
  }
});

test("equal remote costs with one label are settled by serverId", () => {
  const twin = (serverId: string): HostReading => ({ ...reading("a"), host: { serverId, label: "a", isLocal: false } });
  assert.equal(choose([twin("id-2"), twin("id-1")]).chosen!.host.serverId, "id-1");
});

test("no qualifying host means nothing is chosen, with every reason", () => {
  const unmapped: Exclusion = { host: "far", serverId: "id-far", code: "not-mapped", message: "not in the project map." };
  const choice = choose([local({ memAvailableMb: 100 })], [unmapped]);
  assert.equal(choice.chosen, null);
  assert.deepEqual(choice.ranked, []);
  assert.deepEqual(choice.excluded.map((e) => e.code), ["not-mapped", "low-memory"]);
  assert.match(choice.reason, /Nothing was started/);
  assert.match(choice.reason, /far \(not in the project map\)/);
  assert.match(choice.reason, /here \(100 MB available/);
});

test("an earlier exclusion is named even when a host is chosen", () => {
  const off: Exclusion = { host: "far", serverId: null, code: "offline", message: "offline" };
  assert.match(choose([local()], [off]).reason, /Skipped far \(offline\)\./);
});

for (const cpus of [8, 20]) {
  test(`at the default tuning, five calls on idle hosts do not all stay on a local host with ${cpus} CPUs`, () => {
    const placed: string[] = [];
    for (let call = 0; call < 5; call += 1) {
      const count = (serverId: string) => placed.filter((id) => id === serverId).length;
      placed.push(chooseHost([local({ cpus }), reading("a")], count, DEFAULT_TUNING, []).chosen!.host.serverId);
    }
    assert.equal(placed[0], "id-here");
    assert.ok(placed.includes("id-a"), placed.join(", "));
  });
}

// ---------------------------------------------------------------------------------------------
// What one task adds

const withAgents = (host: HostReading, running: number | null): HostReading => ({ ...host, running });
const ruled = (readings: HostReading[], rules: Parameters<typeof chooseHost>[4]) =>
  chooseHost(readings, none, RULE, [], rules);

test("a host has room for one agent for each four CPUs, and for one at least", () => {
  assert.deepEqual([20, 8, 3].map((cpus) => agentLimit(cpus, DEFAULT_TUNING)), [5, 2, 1]);
  assert.equal(agentLimit(8, { ...DEFAULT_TUNING, cpusPerAgent: 0 }), null);
});

test("a firm limit keeps a full host out, and nothing is chosen when all are full", () => {
  const readings = [withAgents(local({ load1: 0 }), 2), withAgents(reading("a", { load1: 7 }), 1)];
  const choice = ruled(readings, { limit: "firm" });
  assert.equal(choice.chosen!.host.label, "a");
  assert.match(choice.reason, /here \(2 agent\(s\) running, and the limit for 8 CPUs is 2\)/);
  const none = ruled(readings.map((one) => withAgents(one, 2)), { limit: "firm" });
  assert.equal(none.chosen, null);
  assert.deepEqual(none.excluded.map(({ code }) => code), ["agent-limit", "agent-limit"]);
});

test("a soft limit gives way when every host is full, and an unknown number is not full", () => {
  const readings = [withAgents(local(), 2), withAgents(reading("a", { load1: 7 }), 1)];
  assert.equal(ruled(readings, { limit: "soft" }).chosen!.host.label, "a");
  const full = ruled(readings.map((one) => withAgents(one, 9)), { limit: "soft" });
  assert.equal(full.chosen!.host.label, "here");
  assert.deepEqual(full.excluded, []);
  assert.equal(ruled([withAgents(local(), null)], { limit: "firm" }).chosen!.host.label, "here");
});

test("a pinned host is taken at any cost and number of agents, but not without memory or the provider", () => {
  const busy = withAgents(reading("a", { load1: 50 }), 9);
  const choice = ruled([local(), busy], { limit: "firm", pin: "id-a" });
  assert.equal(choice.chosen!.host.label, "a");
  assert.match(choice.reason, /as you asked\.$/, "the other hosts need no reason");

  const low = ruled([local(), reading("a", { memAvailableMb: 100 })], { limit: "firm", pin: "id-a" });
  assert.equal(low.chosen, null);
  assert.match(low.reason, /the host you chose does not qualify\. Skipped a \(100 MB/);
  const bare = ruled([{ ...busy, noProvider: "no claude there" }], { pin: "id-a" });
  assert.match(bare.reason, /no claude there/);
  assert.match(ruled([local()], { pin: "id-gone" }).reason, /the host you chose is not connected/);
});

test("a host without the provider is passed over", () => {
  const choice = ruled([{ ...local(), noProvider: "not set up there" }, reading("a", { load1: 7 })], {});
  assert.equal(choice.chosen!.host.label, "a");
  assert.equal(choice.excluded[0]!.code, "no-provider");
});

test("extra load counts by CPU, so a large task leans to the larger host", () => {
  const readings = [local({ cpus: 8 }), reading("big", { cpus: 32, load1: 0 })];
  assert.equal(ruled(readings, {}).chosen!.host.label, "here");
  assert.equal(ruled(readings, { extra: () => 2 }).chosen!.host.label, "big");
});
