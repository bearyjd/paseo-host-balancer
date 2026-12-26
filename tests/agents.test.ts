// The agent tracker against fake hosts whose subscriptions the test drives, and the agent list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agentDetail, agentState, agentTrouble, groupAgents } from "../client/format.ts";
import { createAgentTracker, IDLE_MS, RETRY_MS, rowOf } from "../server/agents.ts";
import { agentsRpc, type AgentHost, type Agents } from "../shared/rpc.ts";
import { controlledClock } from "./clock.ts";
import { openComponent } from "./screen.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};

const agent = (id: string, more: object = {}) => ({
  id,
  title: `Title ${id}`,
  status: "idle",
  provider: "claude",
  model: "opus",
  cwd: "/srv/repo",
  workspaceId: `w-${id}`,
  updatedAt: new Date(Date.UTC(2030, 0, 1) - 60_000).toISOString(),
  pendingPermissions: [],
  ...more,
});
const entry = (id: string, more: object = {}) => ({ agent: agent(id, more), project: { projectName: "owner/repo" } });

interface Remote {
  status: string;
  label?: string;
  entries: object[];
  hasMore?: unknown;
  /** Holds connecting back until the test lets it go. */
  connect?: Promise<void>;
  fail?: string;
}

function world(remotes: Record<string, Remote>, localEntries: object[] = []) {
  const clock = controlledClock({ held: true });
  const observers = new Map<string, any>();
  const count = { opened: 0, disposed: 0, listed: 0, released: 0 };
  const asked: any[] = [];
  const agents = (serverId: string, spec: { entries: object[]; hasMore?: unknown; fail?: string }) => ({
    list: async (query: any) => {
      count.listed += 1;
      asked.push(query);
      if (spec.fail) throw new Error(spec.fail);
      return {
        subscription: {
          subscribe(observer: any) {
            observers.set(serverId, observer);
            observer.snapshot({ entries: spec.entries, pageInfo: { hasMore: spec.hasMore ?? false } });
          },
          release: async () => void (count.released += 1),
        },
      };
    },
  });
  const paseo = {
    dispose: () => assert.fail("the daemon's own API was disposed"),
    agents: agents("srv-self", { entries: localEntries }),
    hosts: {
      list: async () => ({
        self: { serverId: "srv-self", label: "desk" },
        hosts: Object.entries(remotes).map(([id, spec]) => ({ serverId: id, label: spec.label ?? id, status: spec.status })),
      }),
      client: async (serverId: string) => {
        count.opened += 1;
        await remotes[serverId]!.connect;
        return { agents: agents(serverId, remotes[serverId]!), dispose: async () => void (count.disposed += 1) };
      },
    },
  };
  const tracker = createAgentTracker();
  const read = async (): Promise<AgentHost[]> => {
    const answer = agentsRpc.output.parse(await tracker.read({ clock, paseo } as any));
    assert.ok(answer.ok, answer.ok ? "" : answer.error);
    return answer.hosts;
  };
  const push = (serverId: string, payload: object) =>
    observers.get(serverId).update({ type: "agent_update", payload });
  return { clock, tracker, read, push, observers, count, asked, remotes, paseo };
}

const ids = (hosts: AgentHost[], serverId: string) =>
  hosts.find((host) => host.serverId === serverId)!.agents.map((row) => row.id);

test("the agents of this host and of an unmapped one are listed, and followed", async () => {
  const w = world({ far: { status: "online", entries: [entry("a")] } }, [entry("b")]);
  let hosts = await w.read();
  assert.deepEqual(hosts.map((host) => [host.name, host.isLocal, host.state]), [["desk", true, "live"], ["far", false, "live"]]);
  assert.deepEqual([ids(hosts, "srv-self"), ids(hosts, "far")], [["b"], ["a"]]);
  assert.equal(hosts[1]!.agents[0]!.project, "owner/repo");
  assert.equal(hosts[1]!.agents[0]!.ageMs, 60_000);

  w.push("far", { kind: "upsert", agent: agent("a", { status: "running" }) });
  w.push("far", { kind: "upsert", agent: agent("c"), project: { projectName: "other" } });
  hosts = await w.read();
  const rows = hosts[1]!.agents;
  assert.deepEqual(rows.map((row) => [row.id, row.status, row.project]), [["a", "running", "owner/repo"], ["c", "idle", "other"]]);
  w.push("far", { kind: "remove", agentId: "a" });
  w.push("far", { kind: "upsert", agent: agent("c", { status: "closed" }) });
  assert.deepEqual(ids(await w.read(), "far"), []);
  assert.deepEqual([w.count.opened, w.count.listed], [1, 2], "one subscription for each host");
});

test("a lost host keeps its last agents with their age, and is followed again when it is back", async () => {
  const w = world({ far: { status: "online", entries: [entry("a")] } });
  await w.read();
  w.remotes.far!.status = "offline";
  w.clock.advance(5000);
  let far = (await w.read())[1]!;
  assert.deepEqual([far.state, far.error, far.lostMs, ids([far], "far")], ["lost", "the host is offline", 5000, ["a"]]);
  assert.deepEqual([w.count.released, w.count.disposed], [1, 1]);
  w.clock.advance(20_000);
  far = (await w.read())[1]!;
  assert.equal(far.lostMs, 25_000, "the age counts from when the list was last known to be right");

  w.remotes.far!.status = "online";
  w.remotes.far!.entries = [entry("b")];
  far = (await w.read())[1]!;
  assert.deepEqual([far.state, far.error, far.lostMs, ids([far], "far")], ["live", null, null, ["b"]]);
});

test("a subscription that fails is tried again, but not at once", async () => {
  const w = world({ far: { status: "online", entries: [entry("a")] } });
  await w.read();
  w.observers.get("far").error(new Error("gone, token=abc123"));
  let far = (await w.read())[1]!;
  assert.equal(far.state, "lost");
  assert.match(far.error!, /gone/);
  assert.doesNotMatch(far.error!, /abc123/);
  assert.equal(w.count.opened, 1);
  w.clock.advance(RETRY_MS);
  far = (await w.read())[1]!;
  assert.deepEqual([far.state, w.count.opened], ["live", 2]);
});

test("a late event of a subscription that was given up on changes nothing", async () => {
  const w = world({ far: { status: "online", entries: [entry("a")] } });
  await w.read();
  const old = w.observers.get("far");
  w.remotes.far!.status = "offline";
  await w.read();
  old.update({ type: "agent_update", payload: { kind: "remove", agentId: "a" } });
  old.snapshot({ entries: [], pageInfo: { hasMore: false } });
  const far = (await w.read())[1]!;
  assert.deepEqual([far.state, ids([far], "far")], ["lost", ["a"]]);
});

test("one host that is refused, or slow, does not hold back the others", async () => {
  let go = () => {};
  const w = world(
    {
      bad: { status: "online", entries: [], fail: "not allowed" },
      slow: { status: "online", entries: [entry("a")], connect: new Promise((resolve) => (go = resolve)) },
    },
    [entry("b")],
  );
  const reading = w.read();
  await settle();
  w.clock.advance(3000);
  const hosts = await reading;
  assert.deepEqual(hosts.map((host) => host.state), ["live", "lost", "connecting"]);
  assert.match(hosts[1]!.error!, /not allowed/);
  go();
  await settle();
  assert.deepEqual(ids(await w.read(), "slow"), ["a"]);
});

test("a client that arrives after it was given up on is disposed", async () => {
  let go = () => {};
  const w = world({ slow: { status: "online", entries: [], connect: new Promise((resolve) => (go = resolve)) } });
  const reading = w.read();
  await settle();
  w.clock.advance(3000);
  await reading;
  w.clock.advance(10_000);
  await settle();
  assert.equal((await w.read())[1]!.state, "lost");
  go();
  await settle();
  assert.deepEqual([w.count.opened, w.count.disposed, w.observers.has("slow")], [1, 1, false]);
});

test("everything is released when nobody asks for a while, and not before", async () => {
  const w = world({ far: { status: "online", entries: [] } });
  await w.read();
  w.clock.advance(IDLE_MS - 1000);
  await w.read();
  w.clock.advance(IDLE_MS - 1000);
  await settle();
  assert.equal(w.count.released, 0);
  w.clock.advance(1000);
  await settle();
  assert.deepEqual([w.count.released, w.count.disposed], [2, 1]);
  assert.equal((await w.read())[1]!.state, "live", "asking again follows them again");
});

test("the last known agents and their true age outlast a silence in which the host was lost", async () => {
  const w = world({ far: { status: "online", entries: [entry("a")] } });
  await w.read();
  w.remotes.far!.status = "offline";
  w.clock.advance(IDLE_MS + 5000);
  await settle();
  const far = (await w.read())[1]!;
  assert.deepEqual([far.state, far.lostMs, ids([far], "far")], ["lost", IDLE_MS + 5000, ["a"]]);
});

test("a very long path does not block the plugin", () => {
  const started = performance.now();
  rowOf(agent("a", { cwd: `${"/".repeat(200_000)}x` }), null);
  assert.ok(performance.now() - started < 1000);
});

test("a host that is no longer registered is let go, and a stopping plugin lets go of all", async () => {
  const w = world({ far: { status: "online", entries: [] }, near: { status: "online", entries: [] } });
  await w.read();
  delete w.remotes.far;
  assert.deepEqual((await w.read()).map((host) => host.serverId), ["srv-self", "near"]);
  assert.equal(w.count.disposed, 1);
  w.tracker.stop();
  await settle();
  assert.deepEqual([w.count.disposed, w.count.released], [2, 3]);
  assert.deepEqual(await w.tracker.read({ clock: w.clock, paseo: w.paseo } as any), { ok: false, error: "the plugin is stopping" });
});

test("closed and archived agents are asked to be left out", async () => {
  const w = world({ far: { status: "online", entries: [], hasMore: true } });
  assert.equal((await w.read())[1]!.more, true);
  assert.deepEqual(w.asked[0].filter, { includeArchived: false, statuses: ["initializing", "idle", "running", "error"] });
});

test("what an agent needs", () => {
  const needs = (more: object) => rowOf(agent("a", more), null)?.needs;
  assert.equal(needs({ status: "running", pendingPermissions: [{}] }), "approval");
  assert.equal(needs({ status: "error", requiresAttention: true, attentionReason: "error" }), "error");
  assert.equal(needs({ status: "error", requiresAttention: false }), null, "somebody has seen it");
  assert.equal(needs({ requiresAttention: true, attentionReason: "finished" }), "finished");
  assert.equal(needs({ requiresAttention: true, attentionReason: "finished", status: "running" }), null);
  assert.equal(needs({ requiresAttention: true, attentionReason: "finished", waitingOn: 2 }), null, "it goes on by itself");
  const older = rowOf(agent("a", { requiresAttention: true, attentionReason: "finished", backgroundWork: { count: 1 } }), null)!;
  assert.deepEqual([older.needs, older.waitingOn], [null, 1], "a daemon without waitingOn");
  assert.equal(needs({ requiresAttention: true, attentionReason: "permission" }), null, "it was answered since");
  assert.equal(needs({ requiresAttention: false, attentionReason: "finished" }), null);
});

test("nonsense from a daemon spoils at most its own row", () => {
  assert.equal(rowOf(null, null), null);
  assert.equal(rowOf(agent("x".repeat(201)), null), null);
  assert.equal(rowOf(agent("a", { status: "closed" }), null), null);
  assert.equal(rowOf(agent("a", { archivedAt: "2030-01-01" }), null), null);
  const odd = rowOf(
    { id: "a", status: "initializing", title: 7, provider: {}, cwd: "/srv/repo/", updatedAt: "soon", waitingOn: -1, workspaceId: 3 },
    { projectName: null },
  )!;
  assert.deepEqual(odd, {
    id: "a", title: "Untitled agent", status: "starting", needs: null, waitingOn: 0, requests: [], moreRequests: 0, model: "",
    project: "repo", workspaceId: null, changedAt: null,
  });
  const secret = rowOf(agent("a", { title: `use token=abc123 ${"x".repeat(400)}` }), null)!;
  assert.doesNotMatch(secret.title, /abc123/);
  assert.ok(secret.title.length < 320);
});

const actions = { "./AgentActions.tsx": { AgentActions: "AgentActions" } };
const host = (name: string, agents: object[], more: object = {}): AgentHost =>
  ({ serverId: name, name, isLocal: false, state: "live", error: null, lostMs: null, more: false, agents, ...more }) as AgentHost;
const row = (id: string, more: object = {}) => ({
  id, title: id, status: "idle", needs: null, waitingOn: 0, requests: [], moreRequests: 0, model: "claude/opus", project: "repo", workspaceId: "w", ageMs: 1000, ...more,
});

test("agents are grouped by urgency across hosts, each once", () => {
  const groups = groupAgents([
    host("one", [row("done", { needs: "finished", ageMs: 1 }), row("run", { status: "running" }), row("wait", { waitingOn: 5, ageMs: 2000 }), row("old", { ageMs: null }), row("seen", { status: "error", ageMs: 7 })]),
    host("two", [row("ask", { needs: "approval", status: "running", ageMs: 9000 }), row("new", { ageMs: 5 })], { state: "lost" }),
  ]);
  assert.deepEqual(groups.map((group) => [group.title, group.agents.map((agent) => agent.id)]), [
    ["Needs you", ["ask", "done"]],
    ["Running", ["run", "wait"]],
    ["Idle", ["new", "seen", "old"]],
  ]);
  assert.equal(groups[0]!.agents[0]!.old, true);
  assert.equal(agentDetail(groups[0]!.agents[0]!, 1000), "two \u00b7 repo \u00b7 claude/opus \u00b7 10 s ago");
  assert.equal(agentState(row("a", { waitingOn: 5 }) as any), "Waiting on 5");
});

test("a host whose list is missing, old or cut says so", () => {
  assert.equal(agentTrouble(host("one", []), 0), null);
  assert.match(agentTrouble(host("one", [], { more: true }), 0)!, /more agents than are listed/);
  assert.match(agentTrouble(host("one", [], { state: "connecting" }), 0)!, /asking/);
  assert.match(agentTrouble(host("one", [], { state: "lost", error: "the host is offline" }), 0)!, /offline\. Its agents are not known/);
  assert.match(agentTrouble(host("one", [], { state: "lost", error: "x", lostMs: 60_000 }), 60_000)!, /as of 2 min ago/);
});

test("a press opens the agent on its own host, and a long group is cut until asked", async () => {
  const opened: object[] = [];
  const many = Array.from({ length: 20 }, (_, i) => row(`a${i}`, { ageMs: i }));
  const answer = async (): Promise<Agents> => ({ ok: true, hosts: [host("far", many)] });
  const screen = openComponent("AgentList", answer, { navigation: { openAgent: (target: object) => opened.push(target) } }, actions);
  await screen.settle();
  assert.match(screen.text(), /Idle \(20\)[\s\S]*Show 5 more/);
  assert.equal(screen.find("hb-agent-a19"), undefined);
  screen.find("hb-agent-a0").onPress();
  assert.deepEqual(opened, [{ agentId: "a0", serverId: "far" }]);
  assert.deepEqual(screen.waiting(), [3000]);
  screen.close();
});

test("a failed question keeps the agents shown, and a host the app does not know is said", async () => {
  let fail = false;
  const screen = openComponent<Agents>(
    "AgentList",
    async () => {
      if (fail) throw new Error("socket closed");
      return { ok: true, hosts: [host("far", [row("a")])] };
    },
    { navigation: { openAgent: () => { throw new Error("Unknown Paseo host: far"); } } },
    actions,
  );
  await screen.settle();
  screen.find("hb-agent-a").onPress();
  await screen.settle();
  assert.match(screen.text(), /Cannot open the agent: Unknown Paseo host/);
  fail = true;
  await screen.fire();
  assert.match(screen.text(), /Cannot ask the plugin: socket closed/);
  assert.ok(screen.find("hb-agent-a"));
  screen.close();
});

test("an approval opens the actions by itself, and one that comes or goes closes none in use", async () => {
  let requests: object[] = [{ id: "r" }];
  const screen = openComponent("AgentList", async () => ({ ok: true, hosts: [host("far", [row("a", { requests })])] }), {}, {
    "./AgentActions.tsx": { AgentActions: "AgentActions" },
  });
  const label = () => screen.find("hb-act-a").accessibilityLabel;
  await screen.settle();
  assert.equal(label(), "Hide actions for a");
  screen.find("hb-act-a").onPress();
  await screen.settle();
  assert.equal(label(), "Show actions for a");
  screen.find("hb-act-a").onPress();
  await screen.settle();
  requests = [];
  await screen.fire();
  await screen.settle();
  assert.equal(label(), "Hide actions for a");
  screen.close();
});
