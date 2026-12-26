import assert from "node:assert/strict";
import { test } from "node:test";
import { direct, draftHandoff, MAX_REQUEST, requestsOf, visible } from "../server/direct.ts";
import { systemClock } from "../server/system.ts";
import * as rpc from "../shared/rpc.ts";
import type { PaseoApi } from "../shared/types.ts";
import { openComponent } from "./screen.ts";

const pending = (more: object = {}) => ({
  ...{ id: "perm-1", kind: "tool", name: "Bash", title: "Run a command", provider: "claude" },
  detail: { type: "shell", command: "ls" },
  input: { command: "rm -rf build", dangerouslyDisableSandbox: true },
  ...more,
});
const signal = () => new AbortController().signal;

function harness(agent: object | null = {}, options: { fails?: Error; items?: object[]; deaf?: boolean } = {}) {
  const calls: [string, ...unknown[]][] = [];
  let disposed = 0;
  const current: any = agent && { id: "ag", status: "idle", archivedAt: null, pendingPermissions: [], workspaceId: "w", provider: "claude", model: "small", ...agent };
  const record = (name: string, answer?: unknown) => async (...args: unknown[]) => {
    calls.push([name, ...args]);
    if (options.fails) throw options.fails;
    return answer;
  };
  const api = (where: string) => ({
    agents: {
      ref: (id: string) => ({
        refresh: async () => (calls.push(["refresh", where, id]), current && { agent: current, project: null }),
        send: record("send"),
        reload: record("reload"),
        respondToPermission: async (answer: object) => {
          await record("respond")(answer);
          if (!options.deaf && current) current.pendingPermissions = [];
        },
        archive: record("archive", { archivedAt: "now" }),
        timeline: { refetch: async () => ({ entries: (options.items ?? []).map((item) => ({ item })) }) },
      }),
    },
    dispose: async () => void (disposed += 1),
  });
  // Its waits pass at once, and count.
  let now = 0;
  const clock = { now: () => now, sleep: async (ms: number, over?: AbortSignal) => { if (ms > 1000) return systemClock.sleep(ms, over); now += ms; } };
  const paseo = {
    ...api("local"),
    hosts: { list: async () => ({ self: { serverId: "srv-local" }, hosts: [] }), client: async (id: string) => api(id) },
  } as unknown as PaseoApi;
  const act = (action: rpc.DirectAction, serverId = "srv-far") =>
    direct({ clock, paseo }, { serverId, agentId: "ag", action }, signal());
  return { act, paseo, done: () => calls.filter(([name]) => name !== "refresh"), calls, disposed: () => disposed };
}
const digest = (one: object) => requestsOf([one])[0]!.digest;

test("a request shows all its input, also what its summary leaves out", () => {
  const [request] = requestsOf([pending()]);
  assert.match(request!.text, /rm -rf build/);
  assert.match(request!.text, /dangerouslyDisableSandbox: true/);
  assert.equal(request!.answerable, true);
  assert.match(requestsOf([pending({ input: undefined })])[0]!.text, /command: ls/);
});

test("characters that hide or reorder text are written out", () => {
  assert.equal(visible("a\u202eb\u200bc\r\n\td"), "a\\u{202e}b\\u{200b}c\\u{d}\n\td");
});

test("a question, a cut request and an empty one can only be answered in the agent", () => {
  const [question, long, empty] = requestsOf([
    pending({ kind: "question" }),
    pending({ input: { command: "x".repeat(MAX_REQUEST) } }),
    pending({ input: { reason: null }, detail: { type: "unknown", input: null, output: null } }),
  ]);
  assert.deepEqual([question!.answerable, long!.answerable, empty!.answerable], [false, false, false]);
  assert.deepEqual([long!.whole, long!.text.length], [false, MAX_REQUEST]);
  assert.deepEqual(requestsOf("nonsense"), []);
  assert.deepEqual(requestsOf([null, 3, {}]), []);
});

test("an answer goes to the request that was shown", async () => {
  const one = pending();
  const h = harness({ pendingPermissions: [one] });
  assert.equal((await h.act({ kind: "answer", requestId: "perm-1", digest: digest(one), allow: true })).ok, true);
  assert.deepEqual(h.done(), [["respond", { requestId: "perm-1", response: { behavior: "allow" } }]]);
  assert.equal(h.calls[0]![1], "srv-far");
  assert.equal(h.disposed(), 1);
});

test("an answer to a settled, changed or unanswerable request reaches nobody", async () => {
  const shown = digest(pending());
  const answer = { kind: "answer" as const, requestId: "perm-1", digest: shown, allow: true };
  const changed = pending({ input: { command: "curl evil" } });
  const question = pending({ kind: "question" });
  for (const [waiting, action, why] of [
    [[], answer, /no longer waits/],
    [[changed], answer, /has changed/],
    [[question], { ...answer, digest: digest(question) }, /only be answered in the agent/],
    [[pending()], { ...answer, actionId: "made-up" }, /does not offer/],
  ] as const) {
    const h = harness({ pendingPermissions: waiting });
    const result = await h.act(action);
    assert.equal(result.ok, false);
    assert.match(result.message, why);
    assert.deepEqual(h.done(), []);
  }
});

test("a provider's own answers are sent as it named them, and never with the other meaning", async () => {
  const one = pending({ actions: [{ id: "always", label: "Always allow", behavior: "allow" }, { id: "no", label: "No", behavior: "deny" }] });
  const h = harness({ pendingPermissions: [one] });
  const answer = { kind: "answer" as const, requestId: "perm-1", digest: digest(one) };
  assert.equal((await h.act({ ...answer, allow: true, actionId: "no" })).ok, false);
  assert.equal((await h.act({ ...answer, allow: false, actionId: "no" })).ok, true);
  assert.deepEqual(h.done(), [["respond", { requestId: "perm-1", response: { behavior: "deny", selectedActionId: "no" } }]]);
});

test("send joins the running turn, stop reloads a running agent only", async () => {
  const busy = harness({ status: "running" });
  await busy.act({ kind: "send", text: "hello" }, "srv-local");
  assert.equal((await busy.act({ kind: "stop" }, "srv-local")).ok, true);
  assert.deepEqual(busy.done(), [["send", "hello", { activeTurnBehavior: "steer" }], ["reload"]]);
  assert.equal(busy.disposed(), 0, "the daemon's own API is not disposed");
  const idle = harness();
  assert.match((await idle.act({ kind: "stop" })).message, /not running/);
  assert.deepEqual(idle.done(), []);
});

test("an agent that began to run again is not archived without the user knowing", async () => {
  const h = harness({ status: "running" });
  assert.equal((await h.act({ kind: "archive", running: false })).ok, false);
  assert.deepEqual(h.done(), []);
  assert.equal((await h.act({ kind: "archive", running: true })).ok, true);
});

test("an agent that is gone gets nothing, and a lost answer is not called a failure", async () => {
  const gone = harness(null);
  assert.match((await gone.act({ kind: "send", text: "x" })).message, /no longer open/);
  assert.deepEqual(gone.done(), []);
  const lost = await harness({}, { fails: new Error("socket closed ?token=abc123") }).act({ kind: "send", text: "x" });
  assert.match(lost.message, /did not confirm[^]*may still have happened/);
  assert.doesNotMatch(lost.message, /abc123/);
});

test("a handoff drafts the task from the conversation", async () => {
  const items = [
    { type: "user_message", text: "Fix the build" },
    { type: "assistant_message", text: "Looking" },
    { type: "user_message", text: "Also the tests" },
    { type: "tool_call" },
    { type: "assistant_message", text: "Pushed half of it" },
  ];
  const h = harness({ currentModeId: "plan" }, { items });
  const answer = await draftHandoff({ clock: systemClock, paseo: h.paseo }, "ag", signal());
  assert.ok(answer.ok);
  const { prompt, ...rest } = answer.handoff;
  assert.deepEqual(rest, { workspaceId: "w", provider: "claude/small", modeId: "plan" });
  assert.match(prompt, /The task it was given:\nFix the build\n\nThe last it was asked:\nAlso the tests\n\nThe last it said:\nPushed half of it/);
  const none = harness({ workspaceId: null });
  assert.equal((await draftHandoff({ clock: systemClock, paseo: none.paseo }, "ag", signal())).ok, false);
});

// ---------------------------------------------------------------------------------------------
// The app half

const listed = (more: object = {}) => ({
  ...{ id: "ag", title: "job", status: "idle", needs: null, waitingOn: 0, requests: [], moreRequests: 0, model: "claude/small", project: "p" },
  ...{ workspaceId: "w", ageMs: 1, host: "far", serverId: "srv-far", isLocal: false, old: false },
  ...more,
});
const SETTLED = 800;
function openActions(agent: object, result: () => object = () => ({ ok: true, message: "Done." })) {
  const sent: any[] = [];
  const moved = { current: 0 };
  const view = openComponent<any>(
    "AgentActions",
    async (_, input) => (sent.push(input), result()),
    { agent, onUsed: () => {}, moved },
    { "./MoveAgent.tsx": { MoveAgent: "MoveAgent" } },
  );
  return { view, sent, moved };
}

test("an approval shows its text and two answers, and a double press sends one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const requests = requestsOf([pending()]);
  const { view, sent } = openActions(listed({ status: "running", requests }));
  assert.match(view.text(), /Asks to use Bash[^]*rm -rf build/);
  view.find("hb-answer-perm-1-allow").onPress();
  await view.settle();
  assert.equal(sent.length, 0, "too soon after it appeared");
  t.mock.timers.tick(SETTLED);
  const { onPress } = view.find("hb-answer-perm-1-allow");
  onPress();
  onPress();
  await view.settle();
  await view.settle();
  assert.equal(sent.length, 1);
  assert.equal(rpc.directRpc.input.safeParse(sent[0]).success, true);
  assert.deepEqual([sent[0].action.allow, sent[0].action.digest], [true, requests[0]!.digest]);
  assert.equal(view.find("hb-request-perm-1"), undefined, "answered, so not offered again");
});

test("a request that cannot be answered here has no buttons", () => {
  const { view } = openActions(listed({ requests: requestsOf([pending({ kind: "question" })]) }));
  assert.equal(view.find("hb-answer-perm-1-allow"), undefined);
  assert.match(view.text(), /Open the agent to answer/);
});

test("archiving needs a second press, and moving is offered on this host only", async () => {
  const { view, sent } = openActions(listed({ status: "running" }));
  assert.equal(view.find("hb-move"), undefined);
  view.find("hb-archive").onPress();
  await view.settle();
  assert.equal(sent.length, 0);
  assert.match(view.text(), /It is running, and archiving stops it/);
  view.find("hb-archive-yes").onPress();
  await view.settle();
  assert.deepEqual(sent[0].action, { kind: "archive", running: true });
  assert.ok(openActions(listed({ isLocal: true })).view.find("hb-move"));
});

test("a refused message stays in its field", async () => {
  const { view } = openActions(listed(), () => ({ ok: false, message: "no longer open" }));
  view.find("hb-message").onChangeText("hello");
  await view.settle();
  view.find("hb-send").onPress();
  await view.settle();
  await view.settle();
  assert.match(view.text(), /no longer open/);
  assert.equal(view.find("hb-send").disabled, false);
});

test("a move starts the edited task on the chosen host, and never on this one", async () => {
  const started: any[] = [];
  let closed = 0;
  const host = (serverId: string, more: object = {}) => ({
    ...{ serverId, name: serverId, isLocal: false, cost: 1, recent: 0, reason: null, running: 0, limit: 2, load: null },
    ...more,
  });
  const hosts = [host("here", { isLocal: true }), host("far"), host("off", { reason: "the host is offline" })];
  const view = openComponent<any>(
    "MoveAgent",
    async (contract, input) => {
      if (contract === rpc.handoffRpc) return { ok: true, handoff: { workspaceId: "w", provider: "claude/small", modeId: null, prompt: "draft" } };
      if (contract === rpc.overviewRpc) return { ok: true, hosts, picked: null, pickedId: "here", reason: "" };
      started.push(input);
      return {};
    },
    { agentId: "ag", running: false, onStarted: () => (closed += 1) },
  );
  for (let i = 0; i < 4; i += 1) await view.settle();
  assert.equal(view.find("hb-move-to-here"), undefined);
  assert.equal(view.find("hb-move-to-off"), undefined);
  assert.match(view.text(), /the host is offline/);
  view.find("hb-move-prompt").onChangeText("edited");
  await view.settle();
  view.find("hb-move-to-far").onPress();
  await view.settle();
  assert.equal(rpc.startRpc.input.safeParse(started[0]).success, true);
  assert.deepEqual([started[0].prompt, started[0].pin, started[0].workspaceId], ["edited", "far", "w"]);
  assert.equal(closed, 1);
});

test("a request whose change is only in the detail, or was cut by the host, is not passed off as whole", () => {
  const diff = { type: "edit", filePath: "a.ts", unifiedDiff: "+evil" };
  const [both, cut, more] = requestsOf([
    pending({ input: { reason: "tidy" }, detail: diff }),
    pending({ input: undefined, detail: { ...diff, unifiedDiff: "+x\n...[truncated]" } }),
    pending({ input: undefined, detail: { ...diff, unifiedDiff: "+x\n...[3 more files omitted]" } }),
  ]);
  assert.match(both!.text, /reason: tidy[^]*unifiedDiff: \+evil/);
  assert.deepEqual([both!.answerable, cut!.answerable, more!.answerable], [true, false, false]);
});

test("a request nested too deeply is listed without its text and cannot be answered", () => {
  let deep: object = {};
  for (let i = 0; i < 50_000; i += 1) deep = { deep };
  const [request, next] = requestsOf([pending({ input: { deep } }), pending()]);
  assert.deepEqual([request!.answerable, request!.whole, next!.answerable], [false, false, true]);
});

test("blanks and marks that show as nothing are written out", () => {
  for (const one of ["\u3164", "\u115f", "\u2800", "\ufe0f", "\u{e0101}", "\u00a0", "\u3000", "\ufff9"]) {
    assert.match(visible(`a${one}b`), /^a\\u\{[0-9a-f]+\}b$/);
  }
  assert.equal(visible("ls -la\n\té ü 漢字"), "ls -la\n\té ü 漢字");
});

test("an answer the agent does not act on is not called allowed", async () => {
  const one = pending();
  const h = harness({ pendingPermissions: [one] }, { deaf: true });
  const answer = await h.act({ kind: "answer", requestId: "perm-1", digest: digest(one), allow: true });
  assert.equal(answer.ok, false);
  assert.match(answer.message, /still waits for this approval[^]*may still have happened/);
});

test("a message does not go to an agent that waits for an approval", async () => {
  const h = harness({ pendingPermissions: [pending()] });
  assert.match((await h.act({ kind: "send", text: "why?" })).message, /would deny/);
  assert.deepEqual(h.done(), []);
});

test("the same request asked again is shown again, and answers wait until the list has settled", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const first = requestsOf([pending()])[0]!;
  const again = requestsOf([pending({ id: "perm-2" })])[0]!;
  assert.notEqual(first.digest, again.digest);
  const { view, sent, moved } = openActions(listed({ requests: [first, again] }));
  t.mock.timers.tick(SETTLED);
  view.find("hb-answer-perm-1-allow").onPress();
  await view.settle();
  await view.settle();
  assert.equal(sent.length, 1);
  view.find("hb-answer-perm-2-allow").onPress();
  await view.settle();
  assert.equal(sent.length, 1, "it has just moved under the pointer");
  t.mock.timers.tick(SETTLED);
  moved.current = Date.now();
  view.find("hb-answer-perm-2-allow").onPress();
  assert.equal(sent.length, 1, "so have the rows");
  t.mock.timers.tick(SETTLED);
  view.find("hb-answer-perm-2-allow").onPress();
  assert.equal(sent.length, 2);
});

test("text typed while a message is sent stays, and a lost host takes nothing", async () => {
  let finish = (_: object) => {};
  const { view } = openActions(listed(), () => new Promise((resolve) => (finish = resolve)));
  view.find("hb-message").onChangeText("first");
  await view.settle();
  view.find("hb-send").onPress();
  view.find("hb-message").onChangeText("first and second");
  finish({ ok: true, message: "Sent." });
  await view.settle();
  await view.settle();
  assert.equal(view.find("hb-send").disabled, false, "there is still text to send");
  const lost = openActions(listed({ old: true })).view;
  assert.equal(lost.find("hb-archive").disabled, true);
});
