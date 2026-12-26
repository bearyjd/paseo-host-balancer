// A client component transpiled and run with just enough of React and fake timers.
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as format from "../client/format.ts";
import * as redact from "../shared/redact.ts";
import * as rpc from "../shared/rpc.ts";

const compiled = (file: string) =>
  ts.transpileModule(readFileSync(new URL(`../client/${file}`, import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;

/** Runs client/<name>.tsx and the hooks it imports. `stubs` replaces what it imports besides. */
export function openComponent<Answer>(
  name: string,
  answer: (contract: unknown, input: any) => Promise<Answer>,
  props: Record<string, unknown> = {},
  stubs: Record<string, unknown> = {},
) {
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
        cells[i] = typeof next === "function" ? next(cells[i]) : next;
        queueMicrotask(render);
      };
      return [cells[i], set];
    },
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
  const jsx = (type: unknown, props: object, key?: string) => ({ type, props, key });
  const modules: Record<string, unknown> = {
    react,
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable" },
    "@getpaseo/plugin/client": {
      useRpc: (contract: unknown) => {
        const mine = current;
        return (input: unknown) => {
          asked += 1;
          return mine(contract, input);
        };
      },
    },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", SidebarRow: "SidebarRow", TextInput: "TextInput" },
    "./format.ts": format,
    "../shared/redact.ts": redact,
    "../shared/rpc.ts": rpc,
    ...stubs,
  };
  const timer = (every: boolean) => (run: () => void, ms: number) => {
    timers.set(++nextTimer, { run, ms, every });
    return nextTimer;
  };
  const clear = (id: number) => void timers.delete(id);
  const load = (file: string) => {
    const exports: any = {};
    new Function("require", "exports", "setTimeout", "setInterval", "clearTimeout", "clearInterval", compiled(file))(
      (wanted: string) => modules[wanted],
      exports,
      timer(false),
      timer(true),
      clear,
      clear,
    );
    return exports;
  };
  modules["./poll.ts"] = load("poll.ts");
  const exports = load(`${name}.tsx`);
  function render() {
    cursor = 0;
    tree = exports[name]({ theme: { colors: {} }, root: { current: view }, ...props });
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
    reconnect(next: typeof answer) {
      current = next;
      render();
    },
    holdMeasure() {
      held = [];
      return () => held!.splice(0).forEach((answer) => answer());
    },
    text: () => text(tree),
    /** The props of the node with this testID. */
    find(testID: string): any {
      let found: any;
      const walk = (node: any): void => {
        if (Array.isArray(node)) return node.forEach(walk);
        if (!node?.props) return;
        if (node.props.testID === testID) found = node.props;
        walk(node.props.children);
      };
      walk(tree);
      return found;
    },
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
