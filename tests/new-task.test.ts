// The New task form, its picker and the list of starts, run without the app.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as rpc from "../shared/rpc.ts";
import { openComponent } from "./screen.ts";

const host = (serverId: string, more: object = {}) => ({
  ...{ serverId, name: serverId, isLocal: false, cost: 1, recent: 0, reason: null, running: 1, limit: 2 },
  load: { cpus: 8, load1: 1, memTotalMb: 16000, memAvailableMb: 8000, swapTotalMb: 0, swapFreeMb: 0 },
  ...more,
});
const options = {
  ok: true,
  projects: [{ id: "p1", label: "One" }, { id: "p2", label: "Two" }],
  providers: [
    {
      ...{ id: "claude", label: "Claude", defaultModeId: "ask" },
      models: [{ id: "big", label: "Big" }, { id: "small", label: "Small" }],
      modes: [{ id: "ask", label: "Ask" }],
    },
    { id: "codex", label: "Codex", defaultModeId: null, models: [{ id: "g", label: "G" }], modes: [] },
  ],
};
const overview = {
  ok: true,
  picked: "b",
  pickedId: "b",
  reason: "",
  hosts: [host("a", { cost: 0.5, reason: "2 agent(s) running" }), host("c", { cost: 2 }), host("b", { cost: 1.5 })],
};

function openForm(start: (input: any) => object = () => ({})) {
  const asked: any[] = [];
  const started: any[] = [];
  let closed = 0;
  const form = openComponent<any>(
    "NewTask",
    async (contract, input) => {
      if (contract === rpc.taskOptionsRpc) return options;
      if (contract === rpc.overviewRpc) return asked.push(input), overview;
      assert.equal(contract, rpc.startRpc);
      started.push(input);
      return start(input);
    },
    { onStarted: () => (closed += 1) },
    { "./Picker.tsx": { Picker: "Picker" } },
  );
  return { form, asked, started, closed: () => closed };
}

test("the form asks the hosts once for a few quick choices, and shows them in order", async () => {
  const { form, asked } = openForm();
  await form.settle();
  assert.deepEqual(form.waiting(), [], "nothing is asked before a project is chosen");
  form.find("hb-task-project").onChange("p1");
  await form.settle();
  form.find("hb-task-size-large").onPress();
  await form.settle();
  await form.fire();
  await form.settle();
  assert.equal(asked.length, 1);
  assert.equal(rpc.overviewRpc.input.safeParse(asked[0]).success, true);
  assert.deepEqual([asked[0].projectId, asked[0].provider, asked[0].size], ["p1", "claude/big", "large"]);
  const text = form.text();
  assert.match(text, /b: a start now would go here[^]*\nc\n[^]*\na\nCannot take it: 2 agent\(s\) running/);

  form.find("hb-task-host-a").onPress();
  await form.settle();
  await form.fire();
  assert.equal(asked[1].pin, "a");
  form.find("hb-task-project").onChange("p2");
  await form.settle();
  await form.fire();
  assert.equal(asked[2].pin, undefined, "another project starts again from the best host");
  form.close();
});

test("a press sends the whole task once and closes the form", async () => {
  const { form, started, closed } = openForm();
  await form.settle();
  form.find("hb-task-project").onChange("p1");
  await form.settle();
  form.find("hb-task-start").onPress();
  assert.equal(started.length, 0, "a task without a prompt is not sent");
  form.find("hb-task-prompt").onChangeText("do it");
  await form.settle();
  const { onPress } = form.find("hb-task-start");
  onPress();
  onPress();
  await form.settle();
  assert.equal(started.length, 1);
  assert.equal(rpc.startRpc.input.safeParse(started[0]).success, true);
  assert.deepEqual([started[0].provider, started[0].modeId, started[0].size], ["claude/big", "ask", "normal"]);
  assert.equal(closed(), 1);
  form.close();
});

test("after a failed request the form stays, and the same task keeps its request id", async () => {
  const { form, started, closed } = openForm(() => {
    throw new Error("socket closed");
  });
  await form.settle();
  form.find("hb-task-project").onChange("p1");
  form.find("hb-task-prompt").onChangeText("do it");
  await form.settle();
  const press = async () => {
    form.find("hb-task-start").onPress();
    await form.settle();
  };
  await press();
  assert.match(form.text(), /socket closed[^]*may still have arrived/);
  await press();
  form.find("hb-task-prompt").onChangeText("do it well");
  await form.settle();
  await press();
  assert.equal(closed(), 0);
  assert.equal(started[0].requestId, started[1].requestId);
  assert.notEqual(started[1].requestId, started[2].requestId);
  form.close();
});

test("a long list is filtered by every word, and shows how many more there are", async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, label: `Repo ${i}` }));
  const chosen: string[] = [];
  const picker = openComponent("Picker", async () => ({}), {
    ...{ label: "Project", value: "p3", options: many, placeholder: "Choose", testID: "pick" },
    onChange: (id: string) => chosen.push(id),
  });
  assert.equal(picker.text().trim(), "Project\nRepo 3");
  picker.find("pick").onPress();
  await picker.settle();
  assert.match(picker.text(), /12 more/);
  picker.find("pick-filter").onChangeText("17 repo");
  await picker.settle();
  assert.equal(picker.find("pick-p1"), undefined);
  picker.find("pick-p17").onPress();
  await picker.settle();
  assert.deepEqual(chosen, ["p17"]);
  assert.equal(picker.find("pick-filter"), undefined, "a choice closes the list");
});

test("the starts show what runs, what failed and why, and open the agent", async () => {
  const entry = (requestId: string, result: object | null, ageMs = 5000) => ({
    ...{ requestId, title: `task ${requestId}`, workspaceId: null, projectId: "p1", ageMs, result },
  });
  const agent = { serverId: "srv-b", agentId: "ag-1", workspaceId: "w", host: "tower", isLocal: false };
  const starts = [
    entry("r1", null, 40 * 60_000),
    entry("r2", { ok: true, message: "", agent }),
    entry("r3", { ok: false, message: "no host qualifies", agent: null }),
    entry("r4", { ok: true, message: "", agent }, 40 * 60_000),
  ];
  const opened: object[] = [];
  const list = openComponent("StartList", async () => ({ starts }), {
    navigation: { openAgent: (target: object) => opened.push(target) },
  });
  await list.settle();
  await list.settle();
  const text = list.text();
  assert.match(text, /task r1\nStarting[^]*task r2\nStarted\n[^]*tower[^]*task r3\nNot started[^]*no host qualifies/);
  assert.doesNotMatch(text, /task r4/, "an old finished start is left out");
  list.find("hb-start-open-r2").onPress();
  assert.deepEqual(opened, [{ agentId: "ag-1", serverId: "srv-b" }]);
  list.find("hb-start-hide-r3").onPress();
  await list.settle();
  assert.doesNotMatch(list.text(), /task r3/);
  list.close();
});
