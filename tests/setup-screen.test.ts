// The real settings screen, transpiled, with just enough of React to press its buttons.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";
import * as save from "../client/save.ts";
import * as mapEdit from "../shared/map-edit.ts";
import * as redact from "../shared/redact.ts";
import * as rpc from "../shared/rpc.ts";
import * as settings from "../shared/settings.ts";
import type { RepoSuggestion } from "../shared/rpc.ts";
import type { BalancerSettings } from "../shared/types.ts";

const { outputText } = ts.transpileModule(readFileSync(new URL("../client/SetupScreen.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

async function openScreen(projects: object, suggestions: RepoSuggestion[] = [], answer: Record<string, () => object> = {}, missing: object[] = []) {
  const cells: any[] = [];
  let cursor = 0;
  let tree: any;
  const writes: any[] = [];
  let values: any = settings.createSettingsSchema().parse({ projects });
  const react = {
    useState(initial: any) {
      const i = cursor++;
      if (!(i in cells)) cells[i] = initial;
      return [cells[i], (next: any) => void (cells[i] = next)];
    },
    useRef: (initial: any) => (cells[cursor++] ??= { current: initial }),
    useEffect(run: () => void) {
      const i = cursor++;
      if (!(i in cells)) cells[i] = queueMicrotask(run) ?? true;
    },
  };
  const answers: Record<string, (input: any) => object> = {
    read: () => ({ status: "ready", revision: "r", values }),
    write: (input) => {
      writes.push(input.values);
      values = input.values;
      return { status: "saved", revision: "r", values };
    },
  };
  const jsx = (type: unknown, props: object) => ({ type, props });
  const modules: Record<string, unknown> = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Text: "Text", View: "View" },
    "@getpaseo/plugin": { settingsRpc: () => ({ read: "read", write: "write" }) },
    "@getpaseo/plugin/client": {
      useRpc: (contract: unknown) => async (input: unknown) =>
        contract === rpc.findReposRpc
          ? (answer.find?.() ?? { ok: true, suggestions, skipped: [], missing })
          : (answer[contract as string]?.() ?? answers[contract as string]!(input)),
    },
    "@getpaseo/plugin/client/ui": {
      SettingsAction: "Action",
      SettingsCard: "Card",
      SettingsRow: "Row",
      SettingsSection: "Section",
      SettingsSwitch: "Switch",
    },
    "../shared/map-edit.ts": mapEdit,
    "../shared/redact.ts": redact,
    "../shared/rpc.ts": rpc,
    "../shared/settings.ts": settings,
    "./save.ts": save,
  };
  const exports: any = {};
  new Function("require", "exports", outputText)((name: string) => modules[name], exports);

  const render = () => {
    cursor = 0;
    tree = exports.SetupScreen({ theme: { colors: {} } });
  };
  const all = (node: any): any[] =>
    Array.isArray(node) ? node.flatMap(all) : node?.props ? [node, ...all(node.props.children)] : [];
  const rows = () => all(tree).filter(({ type }) => type === "Action" || type === "Row").map(({ props }) => props);
  const later = async () => {
    await settle();
    render();
  };
  render();
  await later();

  return {
    writes: writes as BalancerSettings[],
    rows,
    later,
    render,
    toggle: () => all(tree).find(({ type }) => type === "Switch")?.props,
    text: (testID: string) =>
      [all(tree).find(({ props }) => props.testID === testID)?.props.children].flat().join(""),
    row: (action: string, hint = "") =>
      rows().find((props) => props.actionLabel === action && (props.hint ?? "").includes(hint)),
    async press(action: string, hint = "") {
      this.row(action, hint)!.onPress();
      await later();
    },
  };
}

const two = {
  "https://example.com/owner/repo": { build: { path: "/srv/a" }, test: { path: "/srv/b" } },
  "git@example.com:owner/repo.git": { build: { path: "/srv/c" } },
};

test("remove needs a second press on the same entry and takes out only that one", async () => {
  const screen = await openScreen(two);
  await screen.press("Remove", "/srv/a");
  assert.equal(screen.writes.length, 0);
  // Another entry's button only moves the question there.
  await screen.press("Remove", "/srv/b");
  assert.equal(screen.writes.length, 0);
  assert.equal(screen.row("Confirm remove", "/srv/a"), undefined);

  await screen.press("Confirm remove", "/srv/b");
  assert.equal(screen.writes.length, 1);
  assert.deepEqual(mapEdit.mapEntries(screen.writes[0].projects).map(({ path }) => path), ["/srv/a", "/srv/c"]);
  assert.equal(screen.row("Confirm remove"), undefined);
});

test("cancel keeps the entry", async () => {
  const screen = await openScreen(two);
  await screen.press("Remove", "/srv/a");
  await screen.press("Cancel");
  assert.equal(screen.row("Confirm remove"), undefined);
  assert.equal(screen.writes.length, 0);
});

test("two presses in one frame save once", async () => {
  const at = (path: string) => ({ url: "https://example.com/owner/repo", path, serverId: "srv", labels: ["build"], clear: false });
  const screen = await openScreen({}, [at("/srv/a"), at("/srv/b")]);
  const { onPress } = screen.row("Add", "/srv/a")!;
  onPress();
  onPress();
  await screen.later();
  assert.equal(screen.writes.length, 1);
  assert.deepEqual(mapEdit.mapEntries(screen.writes[0].projects).map(({ path }) => path), ["/srv/a"]);

  assert.equal(screen.row("Add"), undefined);
  const hints = screen.rows().map(({ hint }) => hint);
  assert.ok(hints.includes("/srv/a. Already added."));
  assert.ok(hints.includes("/srv/b. Not added: this host has /srv/a for it."));
});

test("the switch saves what was pressed, and is disabled while it saves", async () => {
  const screen = await openScreen(two);
  assert.equal(screen.toggle().value, false);
  screen.toggle().onValueChange(true);
  screen.render();
  assert.equal(screen.toggle().disabled, true);
  await screen.later();
  assert.equal(screen.writes[0]!.automatic, true);
  assert.equal(screen.toggle().value, true);
  assert.equal(screen.toggle().disabled, false);
  screen.toggle().onValueChange(false);
  await screen.later();
  assert.equal(screen.writes[1]!.automatic, false);
});

test("a conflict is said, disarms a removal, and is gone after the next save", async () => {
  let conflict = true;
  const answer = { write: () => (conflict ? { status: "conflict", error: "stale" } : undefined!) };
  const screen = await openScreen(two, [], answer);
  await screen.press("Remove", "/srv/a");
  screen.toggle().onValueChange(true);
  await screen.later();
  assert.match(screen.text("hb-setup-message"), /changed elsewhere, so nothing was saved/);
  assert.equal(screen.row("Confirm remove"), undefined);

  conflict = false;
  screen.toggle().onValueChange(true);
  await screen.later();
  assert.equal(screen.text("hb-setup-message"), "");
});

test("settings that are invalid or cannot be read are said, without secrets, and nothing can be changed", async () => {
  const invalid = await openScreen({}, [], { read: () => ({ status: "invalid", error: "bad, password=hunter2" }) });
  assert.match(invalid.text("hb-setup-invalid"), /bad, password=\[redacted\]/);
  assert.equal(invalid.toggle(), undefined);

  let lost = false;
  const read = () => {
    if (lost) throw new Error("closed, password=hunter2");
    return undefined!;
  };
  const screen = await openScreen(two, [], { read });
  assert.ok(screen.toggle());
  lost = true;
  await screen.press("Refresh");
  assert.match(screen.text("hb-setup-message"), /could not be read: closed, password=\[redacted\]/);
  assert.equal(screen.toggle(), undefined);
  lost = false;
  await screen.press("Refresh");
  assert.equal(screen.text("hb-setup-message"), "");
  assert.ok(screen.toggle());
});

test("a search that fails is said, without secrets", async () => {
  const find = () => {
    throw new Error("closed, password=hunter2");
  };
  const screen = await openScreen(two, [], { find });
  assert.ok(screen.rows().some(({ error }) => error === "closed, password=[redacted]"));
});

test("a password in a key is not shown", async () => {
  const screen = await openScreen({ "https://me:s3cret@example.com/owner/repo": { build: { path: "/srv/a" } } });
  assert.ok(screen.row("Remove", "/srv/a"));
  assert.doesNotMatch(JSON.stringify(screen.rows()), /s3cret/);
});

test("add all saves once, leaves a repository with two checkouts, and is gone afterwards", async () => {
  const at = (repo: string, path: string, serverId = "srv", label = "build") =>
    ({ url: `https://example.com/owner/${repo}`, path, serverId, labels: [label], clear: repo !== "c" });
  const found = [at("a", "/srv/a"), at("b", "/srv/b"), at("c", "/srv/c1"), at("c", "/srv/c2"), at("a", "/x/a", "srv2", "test")];
  const screen = await openScreen({}, found);
  await screen.press("Add all");
  assert.equal(screen.writes.length, 1);
  assert.deepEqual(mapEdit.mapEntries(screen.writes[0]!.projects).map(({ label, path }) => [label, path]), [
    ["build", "/srv/a"], ["test", "/x/a"], ["build", "/srv/b"],
  ]);
  assert.ok(mapEdit.mapEntries(screen.writes[0]!.projects).every(({ allowScripts }) => !allowScripts));
  assert.equal(screen.row("Add all"), undefined);
  assert.ok(screen.row("Add", "/srv/c1"), "the choice is left to the person");
});

test("what a host lacks is counted, and listed on a press", async () => {
  const lacks = { host: "build", serverId: "srv", repos: ["example.com/owner/x", "example.com/owner/y"], more: 3 };
  const screen = await openScreen({}, [], {}, [lacks]);
  assert.equal(screen.row("Show")!.label, "5 on this host, not on build");
  assert.equal(screen.row("Show")!.hint, undefined);
  await screen.press("Show");
  assert.equal(screen.row("Hide")!.hint, "example.com/owner/x\nexample.com/owner/y\nand 3 more");
});
