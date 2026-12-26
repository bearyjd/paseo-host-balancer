// Follows the open agents of every connected host for the Hosts screen. Each host has one live
// subscription, opened when a screen asks and released once nobody has asked for a while. When a
// host is lost its last known agents stay, marked so. It changes nothing on any host.
// Tests: tests/agents.test.ts
import { errorText } from "../shared/redact.ts";
import type { AgentHost, AgentRow, Agents } from "../shared/rpc.ts";
import type { Deps, PaseoApi } from "../shared/types.ts";
import { MAX_REQUESTS, requestsOf } from "./direct.ts";
import { remoteName, shown } from "./fleet.ts";
import { LIST_HOSTS_TIMEOUT_MS } from "./pick-host.ts";
import { bounded } from "./place.ts";
import { knownHosts } from "./project-map.ts";

type TrackerDeps = Pick<Deps, "clock" | "paseo">;

/** With no question for this long, every subscription is released. */
export const IDLE_MS = 60_000;
/** A host that could not be followed is left alone this long. */
export const RETRY_MS = 10_000;
const CONNECT_MS = 10_000;
/** How long one request waits for hosts that have not answered yet. */
const WAIT_MS = 3000;
/** The most a daemon gives in one page. */
const PAGE = 200;
/** Updates can add agents past the first page. */
const MAX_AGENTS = 500;
const MAX_ID = 200;

const OPEN = ["initializing", "idle", "running", "error"] as const;

type Row = Omit<AgentRow, "ageMs"> & { changedAt: number | null };

interface Watch {
  rows: Map<string, Row>;
  more: boolean;
  state: AgentHost["state"];
  error: string | null;
  /** When the list was last known to be right. */
  goodAt: number | null;
  /** When following it last failed. */
  failedAt: number;
  /** Ends the subscription. Null when there is none. */
  close: (() => void) | null;
  /** Settles once the first list is in, or could not be had. */
  first: Promise<void>;
}

const text = (value: unknown) => (typeof value === "string" ? value : "");
const usableId = (value: unknown): value is string => typeof value === "string" && value !== "" && value.length <= MAX_ID;

/**
 * One agent as another daemon describes it. Nothing about it is taken for granted, because one wrong
 * type would refuse the whole answer. Null for an agent that is not open or has no usable id.
 */
export function rowOf(agent: any, project: any): Row | null {
  if (!usableId(agent?.id) || agent.archivedAt || !OPEN.includes(agent.status)) return null;
  const approvals = Array.isArray(agent.pendingPermissions) ? agent.pendingPermissions.length : 0;
  // A daemon older than 0.21 counts the background work only.
  const waits = agent.waitingOn ?? agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count;
  const waitingOn = Number.isSafeInteger(waits) && waits > 0 ? waits : 0;
  const reason = agent.requiresAttention === true ? agent.attentionReason : null;
  let needs: Row["needs"] = null;
  if (approvals > 0) needs = "approval";
  // The daemon takes the reason away once somebody has seen the failure. The status stays.
  else if (reason === "error") needs = "error";
  // Its turn is over, but it goes on when what it waits for is done.
  else if (reason === "finished" && agent.status !== "running" && waitingOn === 0) needs = "finished";
  const changedAt = Date.parse(text(agent.updatedAt));
  // Cut first: the pattern gets slow on a very long run of slashes.
  const cwd = text(agent.cwd).slice(0, 4096).replace(/\/+$/, "");
  return {
    id: agent.id,
    title: shown(text(agent.title)) || "Untitled agent",
    status: agent.status === "initializing" ? "starting" : agent.status,
    needs,
    waitingOn,
    requests: requestsOf(agent.pendingPermissions),
    moreRequests: Math.max(0, approvals - MAX_REQUESTS),
    model: shown([text(agent.provider), text(agent.model)].filter(Boolean).join("/")),
    project: shown(text(project?.projectName) || cwd.slice(cwd.lastIndexOf("/") + 1)),
    workspaceId: usableId(agent.workspaceId) ? agent.workspaceId : null,
    changedAt: Number.isFinite(changedAt) ? changedAt : null,
  };
}

export function createAgentTracker(options: { waitMs?: number } = {}) {
  const { waitMs = WAIT_MS } = options;
  const watches = new Map<string, Watch>();
  const stopped = new AbortController();
  let idle = new AbortController();

  function lose(deps: TrackerDeps, watch: Watch, why: string) {
    watch.state = "lost";
    watch.error = shown(why);
    watch.failedAt = deps.clock.now();
    watch.close?.();
    watch.close = null;
  }

  /** Never rejects. */
  async function follow(deps: TrackerDeps, serverId: string, isLocal: boolean, watch: Watch): Promise<void> {
    const over = new AbortController();
    let api: PaseoApi | null = null;
    let release = () => {};
    // The daemon's own API is not ours to dispose.
    const dispose = (client: PaseoApi) => {
      if (!isLocal) void client.dispose().catch(() => {});
    };
    const close = () => {
      over.abort(new Error("no longer followed"));
      release();
      if (api) dispose(api);
    };
    watch.close = close;
    /** False once this subscription is given up on, so that a late event of it changes nothing. */
    const current = () => watch.close === close;
    try {
      if (isLocal) api = deps.paseo;
      else {
        const opening = deps.paseo.hosts.client(serverId);
        try {
          api = await bounded(deps.clock, opening, CONNECT_MS, over.signal);
        } catch (error) {
          opening.then(dispose, () => {});
          throw error;
        }
      }
      const listing = api.agents.list({
        filter: { includeArchived: false, statuses: [...OPEN] },
        sort: [{ key: "updated_at", direction: "desc" }],
        page: { limit: PAGE },
        subscribe: {},
      });
      const drop = (list: Awaited<typeof listing>) => void list.subscription.release().catch(() => {});
      let list: Awaited<typeof listing>;
      try {
        list = await bounded(deps.clock, listing, CONNECT_MS, over.signal);
      } catch (error) {
        listing.then(drop, () => {});
        throw error;
      }
      release = () => drop(list);
      const first = new Promise<void>((resolve, reject) => {
        list.subscription.subscribe({
          // Also delivered again after a lost connection came back.
          snapshot({ entries, pageInfo }) {
            if (!current()) return;
            watch.rows.clear();
            for (const { agent, project } of entries.slice(0, PAGE)) {
              const row = rowOf(agent, project);
              if (row) watch.rows.set(row.id, row);
            }
            watch.more = pageInfo?.hasMore === true;
            watch.state = "live";
            watch.goodAt = deps.clock.now();
            watch.error = null;
            resolve();
          },
          update(message) {
            if (!current() || message.type !== "agent_update") return;
            const change = message.payload;
            if (change.kind === "remove") return void watch.rows.delete(change.agentId);
            const row = rowOf(change.agent, change.project);
            if (!row) return void watch.rows.delete(change.agent?.id);
            // An update may leave the project out.
            if (!change.project) row.project = watch.rows.get(row.id)?.project ?? row.project;
            if (watch.rows.has(row.id) || watch.rows.size < MAX_AGENTS) watch.rows.set(row.id, row);
            else watch.more = true;
          },
          error(error) {
            if (current()) lose(deps, watch, errorText(error));
            reject(error);
          },
        });
      });
      await bounded(deps.clock, first, CONNECT_MS, over.signal);
    } catch (error) {
      if (current()) lose(deps, watch, errorText(error));
      else close();
    }
  }

  /** The agents stay: they are the last ones known if the host is gone when somebody asks again. */
  function releaseAll() {
    for (const watch of watches.values()) {
      watch.close?.();
      watch.close = null;
      watch.failedAt = 0;
      if (watch.state === "live") watch.state = "connecting";
    }
  }

  /** Starts the wait for silence again. */
  function asked(deps: TrackerDeps) {
    idle.abort();
    idle = new AbortController();
    const signal = AbortSignal.any([idle.signal, stopped.signal]);
    void deps.clock.sleep(IDLE_MS, signal).then(releaseAll, () => {});
  }

  async function read(deps: TrackerDeps): Promise<Agents> {
    try {
      stopped.signal.throwIfAborted();
      asked(deps);
      const directory = await bounded(deps.clock, deps.paseo.hosts.list(), LIST_HOSTS_TIMEOUT_MS, stopped.signal);
      stopped.signal.throwIfAborted();
      const { remotes, shared } = knownHosts(directory);
      const { self } = directory;
      const hosts = [
        { serverId: self.serverId, name: self.label || self.serverId, isLocal: true, down: null as string | null },
        ...remotes.map((host) => ({
          serverId: host.serverId,
          name: remoteName(host, shared),
          isLocal: false,
          down: host.online ? null : `the host is ${host.status}`,
        })),
      ];
      for (const [serverId, watch] of watches) {
        if (hosts.some((host) => host.serverId === serverId)) continue;
        watch.close?.();
        watch.close = null;
        watches.delete(serverId);
      }

      const waiting: Promise<void>[] = [];
      for (const { serverId, isLocal, down } of hosts) {
        let watch = watches.get(serverId);
        const fresh = !watch;
        if (!watch) {
          const first = Promise.resolve();
          watch = { rows: new Map(), more: false, state: "connecting", error: null, goodAt: null, failedAt: 0, close: null, first };
          watches.set(serverId, watch);
        }
        if (down !== null) {
          if (watch.close || watch.error === null) lose(deps, watch, down);
          watch.error = down;
          // Follow it at once when it is back.
          watch.failedAt = 0;
          continue;
        }
        if (watch.state === "live") watch.goodAt = deps.clock.now();
        if (!watch.close && (fresh || deps.clock.now() - watch.failedAt >= RETRY_MS)) {
          if (watch.rows.size === 0) watch.state = "connecting";
          watch.first = follow(deps, serverId, isLocal, watch);
        }
        if (watch.close && watch.state !== "live") waiting.push(watch.first);
      }
      if (waiting.length > 0) {
        const done = new AbortController();
        const later = deps.clock.sleep(waitMs, done.signal).catch(() => {});
        await Promise.race([Promise.all(waiting), later]);
        done.abort();
      }

      const now = deps.clock.now();
      const answer = hosts.flatMap(({ serverId, name, isLocal }): AgentHost[] => {
        const watch = watches.get(serverId);
        if (!watch) return [];
        const lost = watch.state === "lost";
        return [
          {
            serverId,
            name: shown(name),
            isLocal,
            state: watch.state,
            error: lost ? watch.error : null,
            lostMs: lost && watch.goodAt !== null ? Math.max(0, now - watch.goodAt) : null,
            more: watch.more,
            agents: [...watch.rows.values()].map(({ changedAt, ...row }) => ({
              ...row,
              ageMs: changedAt === null ? null : Math.max(0, now - changedAt),
            })),
          },
        ];
      });
      return { ok: true, hosts: answer };
    } catch (error) {
      return { ok: false, error: shown(errorText(error)) };
    }
  }

  return {
    read,
    stop() {
      stopped.abort(new Error("the plugin is stopping"));
      releaseAll();
    },
  };
}
