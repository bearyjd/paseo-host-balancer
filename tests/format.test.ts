import assert from "node:assert/strict";
import { test } from "node:test";
import {
  finishedOverview,
  hostTitle,
  isProviderModel,
  loadLines,
  newRequestId,
  unknownStart,
  unsettledSend,
} from "../client/format.ts";
import { startRpc, type HostRow, type Overview } from "../shared/rpc.ts";

const row: HostRow = {
  serverId: "srv",
  name: "tower",
  isLocal: false,
  load: { cpus: 8, load1: 1.5, memTotalMb: 16384, memAvailableMb: 8192, swapTotalMb: 4096, swapFreeMb: 1024, cpuPressure: 3 },
  cost: 0.4375,
  recent: 1,
  reason: null,
  running: null,
  limit: null,
};

test("a host's readings are shown in full", () => {
  assert.deepEqual(loadLines(row), [
    "CPU pressure 3.00%",
    "Load 1.50 on 8 CPUs",
    "Memory 8.0 of 16.0 GB available",
    "Swap 3.0 of 4.0 GB used",
    "Cost 0.44, counting 1 recent start(s)",
  ]);
  assert.deepEqual(loadLines({ ...row, load: null }), []);
});

test("the local host is named as such", () => {
  assert.equal(hostTitle(row), "tower");
  assert.equal(hostTitle({ ...row, isLocal: true, name: "desk" }), "Local host (desk)");
  assert.equal(hostTitle({ ...row, isLocal: true, name: "srv" }), "Local host");
});

test("the form asks for a provider and a model", () => {
  assert.equal(isProviderModel(" claude/small "), true);
  for (const text of ["", "claude", "claude/", "/small", "a b/c"]) assert.equal(isProviderModel(text), false, text);
});

test("the panel's request ids are accepted by the server", () => {
  const ids = Array.from({ length: 200 }, newRequestId);
  assert.equal(new Set(ids).size, ids.length);
  const shape = startRpc.input.shape.requestId;
  for (const id of ids) assert.equal(shape.safeParse(id).success, true, id);
});

test("a refused start request keeps its reason", () => {
  assert.match(unknownStart("prompt: too long"), /^The start request failed: prompt: too long\n.*no record/);
  assert.match(unknownStart(undefined), /^The plugin has no record/);
});

test("an unknown start is said to have no known outcome", () => {
  assert.match(unknownStart(undefined), /outcome is no longer known.*may have been started.*every host/);
  assert.doesNotMatch(unknownStart("prompt: too long"), /no longer known/);
});

test("while a failed start may have arrived, every host is to be checked", () => {
  for (const text of [unknownStart("timed out"), unsettledSend("timed out")]) {
    assert.match(text, /^The start request failed: timed out\n.*every host/);
  }
});

test("an overview still being read is asked for again, unless nobody wants it", async () => {
  const pending: Overview = { ok: false, error: "still reading the hosts", pending: true };
  const done: Overview = { ok: false, error: "no" };
  const answers = [pending, pending, done];
  assert.equal(await finishedOverview(async () => answers.shift()!, () => true), done);
  let asked = 0;
  assert.equal(await finishedOverview(async () => (asked++, pending), () => false), pending);
  assert.equal(asked, 1);
});
