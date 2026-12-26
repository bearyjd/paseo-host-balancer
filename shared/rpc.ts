// What the app panel and the plugin's server half say to each other. Imported by both bundles.
// No input here carries a path: a workspace is named by id and its directory is asked of the daemon.
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const id = z.string().min(1).max(200);
/** Chosen by the panel. The same id never starts a second agent. */
const requestId = z.string().regex(/^[a-z0-9-]{8,64}$/);

const loadSchema = z.object({
  cpus: z.number(),
  load1: z.number(),
  memTotalMb: z.number(),
  memAvailableMb: z.number(),
  swapTotalMb: z.number(),
  swapFreeMb: z.number(),
  cpuPressure: z.number().optional(),
  memPressure: z.number().optional(),
  ioPressure: z.number().optional(),
});

export const hostRowSchema = z.object({
  /** Null for a registered host that has never connected. */
  serverId: z.string().nullable(),
  name: z.string(),
  isLocal: z.boolean(),
  /** Null when the host was not read or the read failed. */
  load: loadSchema.nullable(),
  cost: z.number().nullable(),
  /** Recent placements counted into the cost. */
  recent: z.number(),
  /** Why this host cannot take this work. Null when it can. */
  reason: z.string().nullable(),
  /** Agents running or starting there, and how many may. Null when not known, or without a limit. */
  running: z.number().nullable(),
  limit: z.number().nullable(),
});
export type HostRow = z.infer<typeof hostRowSchema>;

export const taskSize = z.enum(["small", "normal", "large"]);

/** "provider/model", as Paseo takes it. */
const providerModel = z.string().trim().regex(/^[^/\s]+\/\S+$/).max(200);

/** What work it is about: a workspace's own checkout, or a project, whose work gets a new worktree. */
const source = { workspaceId: id.optional(), projectId: id.optional() };
const oneSource = (input: { workspaceId?: string | undefined; projectId?: string | undefined }) =>
  (input.workspaceId === undefined) !== (input.projectId === undefined);
const ONE_SOURCE = "give either workspaceId or projectId";
const wishes = {
  size: taskSize.optional(),
  /** serverId of the one host to use. */
  pin: id.optional(),
};

export const overviewRpc = defineRpc({
  name: "overview",
  /** The same request id waits for the same read. */
  input: z
    .strictObject({ requestId, ...source, ...wishes, provider: providerModel.optional() })
    .refine(oneSource, ONE_SOURCE),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      hosts: z.array(hostRowSchema),
      /** The host a start would use now, and why. Null when no host qualifies. */
      picked: z.string().nullable(),
      pickedId: z.string().nullable(),
      reason: z.string(),
    }),
    /** pending: the read is not finished, so ask again with the same request id. */
    z.object({ ok: z.literal(false), error: z.string(), pending: z.boolean().optional() }),
  ]),
});
export type Overview = z.infer<typeof overviewRpc.output>;

export const startRpc = defineRpc({
  name: "start",
  input: z
    .strictObject({
      requestId,
      ...source,
      ...wishes,
      prompt: z.string().trim().min(1).max(20_000),
      provider: providerModel,
      /** Left out, the provider's default applies. */
      modeId: z.string().trim().min(1).max(100).optional(),
    })
    .refine(oneSource, ONE_SOURCE),
  output: z.object({ requestId: z.string() }),
});

export const startResultSchema = z.object({
  ok: z.boolean(),
  /** no-host: none could take it, and nothing was made. unknown: an agent may be left somewhere. */
  state: z.enum(["started", "no-host", "failed", "unknown"]),
  message: z.string(),
  /** Set only when an agent was started. */
  agent: z
    .object({ serverId: z.string(), workspaceId: z.string(), agentId: z.string(), host: z.string(), isLocal: z.boolean() })
    .nullable(),
});
export type StartResult = z.infer<typeof startResultSchema>;

export const startStatusRpc = defineRpc({
  name: "start-status",
  input: z.strictObject({ requestId }),
  output: z.discriminatedUnion("state", [
    z.object({ state: z.literal("running") }),
    z.object({ state: z.literal("done"), result: startResultSchema }),
    /** The plugin has no such start, for example because it was reloaded since. */
    z.object({ state: z.literal("unknown") }),
  ]),
});
export type StartStatus = z.infer<typeof startStatusRpc.output>;

export const queuedTaskSchema = z.strictObject({
  projectId: id,
  /** The project's name, for the list. */
  label: z.string().max(300),
  ...wishes,
  prompt: z.string().trim().min(1).max(20_000),
  provider: providerModel,
  modeId: z.string().trim().min(1).max(100).optional(),
});
export type QueuedTask = z.infer<typeof queuedTaskSchema>;

const queueSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    paused: z.boolean(),
    /** In the order they are tried. */
    items: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        label: z.string(),
        model: z.string(),
        size: taskSize,
        ageMs: z.number(),
        /** failed: nothing was started. unknown: an agent may have been. Neither is tried again by itself. */
        state: z.enum(["waiting", "starting", "failed", "unknown"]),
        note: z.string().nullable(),
      }),
    ),
  }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
export type Queue = z.infer<typeof queueSchema>;

export const queueRpc = defineRpc({ name: "queue", input: z.strictObject({}), output: queueSchema });

/** Adds a task, which starts by itself once a host has room. The same request id adds it once. */
export const queueAddRpc = defineRpc({
  name: "queue-add",
  input: z.strictObject({ requestId, task: queuedTaskSchema }),
  output: queueSchema,
});

const queueEdit = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pause"), on: z.boolean() }),
  z.strictObject({ kind: z.literal("move"), id, up: z.boolean() }),
  z.strictObject({ kind: z.literal("remove"), id }),
  z.strictObject({ kind: z.literal("retry"), id }),
]);
export type QueueEdit = z.infer<typeof queueEdit>;
export const queueEditRpc = defineRpc({ name: "queue-edit", input: queueEdit, output: queueSchema });

export const startEntrySchema = z.object({
  requestId: z.string(),
  /** The first line of the task. */
  title: z.string(),
  workspaceId: z.string().nullable(),
  projectId: z.string().nullable(),
  ageMs: z.number(),
  /** Null while it runs. */
  result: startResultSchema.nullable(),
});
export type StartEntry = z.infer<typeof startEntrySchema>;

/** The starts this plugin still knows, newest first, so that an app opened again finds its own. */
export const startsRpc = defineRpc({
  name: "starts",
  input: z.strictObject({}),
  output: z.object({ starts: z.array(startEntrySchema) }),
});

const choice = z.object({ id: z.string(), label: z.string() });
export const taskOptionsSchema = z.object({
  /** Git projects of this host. */
  projects: z.array(choice),
  providers: z.array(
    z.object({ id: z.string(), label: z.string(), models: z.array(choice), modes: z.array(choice), defaultModeId: z.string().nullable() }),
  ),
});
export type TaskOptions = z.infer<typeof taskOptionsSchema>;

/** What the New task form offers, from this host's own daemon. */
export const taskOptionsRpc = defineRpc({
  name: "task-options",
  input: z.strictObject({}),
  output: z.discriminatedUnion("ok", [
    taskOptionsSchema.extend({ ok: z.literal(true) }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
});

const repoSuggestionSchema = z.object({
  /** The map key to store. */
  url: z.string(),
  /** Of the checkout on the remote host. */
  path: z.string(),
  serverId: z.string(),
  /** All of that host's labels. A new entry goes under the first. */
  labels: z.array(z.string()).min(1),
  /** The only checkout found there for this repository, and found for no other one. */
  clear: z.boolean(),
});
export type RepoSuggestion = z.infer<typeof repoSuggestionSchema>;

/** Takes nothing: the plugin's server half asks each daemon for its own projects. */
export const findReposRpc = defineRpc({
  name: "find-repos",
  input: z.strictObject({}),
  output: z.discriminatedUnion("ok", [
    z.object({
      ok: z.literal(true),
      suggestions: z.array(repoSuggestionSchema),
      /** Hosts, or results, left out, and why. */
      skipped: z.array(z.object({ host: z.string(), reason: z.string() })),
      /** Projects of this host that a connected one does not have. Named by the local daemon. */
      missing: z.array(z.object({ host: z.string(), serverId: z.string(), repos: z.array(z.string()), more: z.number() })),
    }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
});
export type FoundRepos = z.infer<typeof findReposRpc.output>;

/** A reading older than this is old: there should have been a newer one by then. */
export const OLD_MS = 30_000;

export const fleetHostSchema = z.object({
  /** Null for a registered host that has never connected. */
  serverId: z.string().nullable(),
  name: z.string(),
  isLocal: z.boolean(),
  /** The last load that could be read, also when a later read failed. */
  load: loadSchema.nullable(),
  /** How old that load was when this answer was made. */
  ageMs: z.number().nullable(),
  /** Null unless the latest read succeeded. */
  cost: z.number().nullable(),
  /** Recent placements counted into the cost. */
  recent: z.number(),
  /** Why the host is not read, or why the latest read failed. */
  unread: z.string().nullable(),
  /** Why no start would go there, whatever the repository. */
  unused: z.string().nullable(),
  /** A read is under way. */
  checking: z.boolean(),
  /** Agents running there at the last read. more: there are more than were counted. */
  agents: z.object({ running: z.number(), more: z.boolean() }).nullable(),
  /** Placements this plugin made there in the last hour, newest first, by age. */
  placedAgoMs: z.array(z.number()),
});
export type FleetHost = z.infer<typeof fleetHostSchema>;

/** Every host, for the sidebar screen. It names no repository, so it says nothing about one. */
export const fleetRpc = defineRpc({
  name: "fleet",
  input: z.strictObject({}),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), hosts: z.array(fleetHostSchema) }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
});
export type Fleet = z.infer<typeof fleetRpc.output>;

/** One approval an agent waits for. */
export const agentRequestSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Everything it asks for. */
  text: z.string(),
  /** False when the text was too long and is cut. */
  whole: z.boolean(),
  /** Whether allow or deny is enough. If not, it is answered in the agent itself. */
  answerable: z.boolean(),
  /** The answers the agent's provider offers. With none, plain allow and deny. */
  actions: z.array(z.object({ id: z.string(), label: z.string(), allow: z.boolean() })),
  /** Sent back with the answer, which then holds for exactly this request. */
  digest: z.string(),
});
export type AgentRequest = z.infer<typeof agentRequestSchema>;

export const agentRowSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(["starting", "running", "idle", "error"]),
  /** What it wants from a person. Null when nothing. */
  needs: z.enum(["approval", "error", "finished"]).nullable(),
  /** Background work and other agents it waits for. */
  waitingOn: z.number(),
  requests: z.array(agentRequestSchema),
  /** Approvals it waits for besides these. */
  moreRequests: z.number(),
  /** provider/model, or the provider alone. */
  model: z.string(),
  project: z.string(),
  workspaceId: z.string().nullable(),
  /** Since its last change, by the clocks of both hosts. Null when the host gave no usable time. */
  ageMs: z.number().nullable(),
});
export type AgentRow = z.infer<typeof agentRowSchema>;

export const agentHostSchema = z.object({
  serverId: z.string(),
  name: z.string(),
  isLocal: z.boolean(),
  /** connecting: no list yet. lost: the agents are the last ones known, or none are. */
  state: z.enum(["connecting", "live", "lost"]),
  /** Why it is lost. */
  error: z.string().nullable(),
  /** How long ago a lost host's list was last known to be right. */
  lostMs: z.number().nullable(),
  /** There are more agents than are listed. */
  more: z.boolean(),
  agents: z.array(agentRowSchema),
});
export type AgentHost = z.infer<typeof agentHostSchema>;

/** The open agents of every connected host, whether or not the project map names it. */
export const agentsRpc = defineRpc({
  name: "agents",
  input: z.strictObject({}),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), hosts: z.array(agentHostSchema) }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
});
export type Agents = z.infer<typeof agentsRpc.output>;

const directAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("send"), text: z.string().trim().min(1).max(20_000) }),
  z.strictObject({ kind: z.literal("stop") }),
  z.strictObject({
    kind: z.literal("answer"),
    requestId: z.string().min(1).max(500),
    digest: z.string().length(64),
    allow: z.boolean(),
    actionId: z.string().min(1).max(500).optional(),
  }),
  /** running: the user was told that it runs. */
  z.strictObject({ kind: z.literal("archive"), running: z.boolean() }),
]);
export type DirectAction = z.infer<typeof directAction>;

/** Does one thing to one agent, on a press. */
export const directRpc = defineRpc({
  name: "direct",
  input: z.strictObject({ serverId: id, agentId: id, action: directAction }),
  output: z.object({ ok: z.boolean(), message: z.string() }),
});
export type DirectResult = z.infer<typeof directRpc.output>;

const handoffSchema = z.object({
  workspaceId: z.string(),
  provider: z.string(),
  modeId: z.string().nullable(),
  /** A draft, for the user to edit. */
  prompt: z.string(),
});
export type Handoff = z.infer<typeof handoffSchema>;

/** What a new agent on another host needs to go on with the work of one on this host. */
export const handoffRpc = defineRpc({
  name: "handoff",
  input: z.strictObject({ agentId: id }),
  output: z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), handoff: handoffSchema }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
});
