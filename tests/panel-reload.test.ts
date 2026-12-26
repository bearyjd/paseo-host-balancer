// A plugin reload evaluates the client bundle again in the same app. This runs the real panel that
// way: transpiled, evaluated twice, with just enough of React to press the button and read it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import * as format from "../client/format.ts";
import * as redact from "../shared/redact.ts";
import * as rpc from "../shared/rpc.ts";

const { outputText } = ts.transpileModule(readFileSync(new URL("../client/BalancerPanel.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

type Answer = () => object;

/** Evaluates the panel afresh and mounts it. */
function openPanel(workspaceId: string, status: Answer, send?: Answer, known: object[] = []) {
  const cells: any[] = [];
  let cursor = 0;
  let effects: (() => void)[] = [];
  let tree: any;
  let open = true;
  let starts = 0;

  const react = {
    useState(initial: any) {
      const i = cursor++;
      if (!(i in cells)) cells[i] = typeof initial === "function" ? initial() : initial;
      const set = (next: any) => {
        cells[i] = typeof next === "function" ? next(cells[i]) : next;
        queueMicrotask(render);
      };
      return [cells[i], set];
    },
    useRef: (initial: any) => (cells[cursor++] ??= { current: initial }),
    useEffect(run: () => any, deps: unknown[]) {
      const i = cursor++;
      const last = cells[i];
      if (last && deps.every((dep, j) => dep === last.deps[j])) return;
      effects.push(() => {
        last?.cleanup?.();
        cells[i] = { deps, cleanup: run() };
      });
    },
  };
  const calls = new Map<unknown, Answer>([
    [rpc.overviewRpc, () => ({ ok: false, error: "not read in this test" })],
    [rpc.startRpc, send ?? (() => ({ requestId: `sent-${++starts}` }))],
    [rpc.startStatusRpc, status],
    [rpc.startsRpc, () => ({ starts: known })],
  ]);
  const jsx = (type: unknown, props: object) => ({ type, props });
  const modules: Record<string, unknown> = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Pressable: "Pressable", Text: "Text", View: "View" },
    "@getpaseo/plugin/client": { useHosts: () => [], useRpc: (contract: unknown) => async () => calls.get(contract)!() },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", TextInput: "TextInput" },
    "./format.ts": format,
    "../shared/redact.ts": redact,
    "../shared/rpc.ts": rpc,
  };
  const exports: any = {};
  new Function("require", "exports", outputText)((name: string) => modules[name], exports);

  function render() {
    if (!open) return;
    cursor = 0;
    tree = exports.BalancerPanel({ workspaceId, theme: { colors: {} } });
    for (const effect of effects.splice(0)) effect();
  }
  function find(testID: string, node: any): any {
    if (Array.isArray(node)) return node.map((child) => find(testID, child)).find(Boolean);
    if (!node?.props) return undefined;
    return node.props.testID === testID ? node : find(testID, node.props.children);
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  render();

  return {
    settle,
    shown: (testID: string) => JSON.stringify(find(testID, tree)?.props.children) ?? "",
    async pressStart() {
      find("hb-prompt", tree).props.onChangeText("do the task");
      find("hb-provider", tree).props.onChangeText("claude/small");
      await settle();
      find("hb-start", tree).props.onPress();
      await settle();
    },
    close() {
      open = false;
      for (const cell of cells) cell?.cleanup?.();
    },
  };
}

const running = () => ({ state: "running" });
const unknown = () => ({ state: "unknown" });
const done = () => ({ state: "done", result: { ok: true, message: "started", agent: null } });

test("after a reload during a start, the panel says its outcome is no longer known", async () => {
  const before = openPanel("wks_reload", running);
  await before.pressStart();
  before.close();

  const after = openPanel("wks_reload", unknown);
  await after.settle();
  assert.match(after.shown("hb-result"), /no longer known/);
  after.close();
});

test("the old panel hearing 'unknown' first does not make the new one forget", async () => {
  // The daemon starts the new server before the app replaces the old panel.
  const before = openPanel("wks_race", unknown);
  await before.pressStart();
  assert.match(before.shown("hb-result"), /no longer known/);
  before.close();

  const after = openPanel("wks_race", unknown);
  await after.settle();
  assert.match(after.shown("hb-result"), /no longer known/);
  after.close();
});

test("a start the panel saw finish is not asked about again", async () => {
  const before = openPanel("wks_done", done);
  await before.pressStart();
  assert.match(before.shown("hb-result"), /started/);
  before.close();

  const after = openPanel("wks_done", unknown);
  await after.settle();
  assert.equal(after.shown("hb-result"), "");
  after.close();
});

const dropped = () => {
  throw new Error("connection lost");
};

test("after a failed send, the warning to check every host stays while delivery is unknown", async () => {
  // Neither the request nor the question about it gets through.
  const before = openPanel("wks_dropped", dropped, dropped);
  await before.pressStart();
  assert.match(before.shown("hb-send-failed"), /connection lost.*every host/);
  before.close();

  const again = openPanel("wks_dropped", dropped);
  await again.settle();
  assert.match(again.shown("hb-send-failed"), /every host/);
  again.close();

  const told = openPanel("wks_dropped", unknown);
  await told.settle();
  assert.match(told.shown("hb-result"), /connection lost.*every host/);
  told.close();
});

test("the warning after a failed send goes once the start is known to have arrived", async () => {
  for (const [workspaceId, status] of [["wks_late", running], ["wks_over", done]] as const) {
    const panel = openPanel(workspaceId, status, dropped);
    await panel.pressStart();
    await panel.settle();
    assert.equal(panel.shown("hb-send-failed"), "", workspaceId);
    panel.close();
  }
});

test("a panel opened while the request is in flight warns when it then fails", async () => {
  let fail = () => {};
  const held = new Promise<never>((_, reject) => (fail = () => reject(new Error("timed out"))));
  const before = openPanel("wks_flight", dropped, () => held);
  await before.pressStart();
  before.close();

  let asked: () => object = running;
  const after = openPanel("wks_flight", () => asked());
  await after.settle();
  fail();
  asked = dropped;
  // The next poll, a second after the last.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.match(after.shown("hb-send-failed"), /timed out.*every host/);
  after.close();
});

test("after the app itself was reloaded, the panel finds the running start of its workspace", async () => {
  const start = (workspaceId: string, requestId: string, result: object | null) => ({ workspaceId, requestId, result });
  const elsewhere = openPanel("wks_app", done, undefined, [start("wks_other", "r-1", null), start("wks_app", "r-2", {})]);
  await elsewhere.settle();
  await elsewhere.settle();
  assert.equal(elsewhere.shown("hb-result"), "", "another workspace's start and a finished one are not its own");
  elsewhere.close();

  const panel = openPanel("wks_app", done, undefined, [start("wks_app", "r-3", null)]);
  await panel.settle();
  await panel.settle();
  assert.match(panel.shown("hb-result"), /started/);
  panel.close();
});
