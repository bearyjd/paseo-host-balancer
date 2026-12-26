// Load probing. Owned by builder "choose". Tests: tests/load.test.ts
// prototype/server/load.ts is the working starting point; its known defects are listed in
// prototype/RESULTS.md and must not be carried over.
import { randomUUID } from "node:crypto";
import type {
  Clock,
  Deps,
  HostLoad,
  LoadReading,
  MappedPath,
  PaseoApi,
  ProbeWorkspaceProvider,
  RemoteCommandResult,
  RemoteCommandRunner,
} from "../shared/types.ts";
import { errorText } from "../shared/redact.ts";

/** Title of the one reused background workspace on each remote host. It is not what marks it. */
export const PROBE_WORKSPACE_TITLE = "host-balancer probe";
/** Metadata key that marks the probe workspace. A title can be a user's own. */
export const PROBE_METADATA_KEY = "host-balancer.probe";

/** Wait between two terminal captures. */
const POLL_MS = 50;
/** Time kept free before a command's deadline for killing its terminal. */
const KILL_RESERVE_MS = 500;
/** How long a client stays open, in the background, for a creation or kill still in flight. */
const LATE_CLEANUP_MS = 5000;
/** A finished terminal may not be capturable, so it sleeps this long past the deadline. */
const LINGER_S = 5;
const LIST_PAGE_SIZE = 200;
const MAX_LIST_PAGES = 100;

// Fixed text: nothing from a caller is ever interpolated. The online CPU count is used, not nproc,
// because load1 covers the whole host. CPU pressure is optional, and reading it may fail.
const LOAD_SCRIPT = [
  'echo "HB1 cpus $(getconf _NPROCESSORS_ONLN)"',
  'echo "HB1 load1 $(cut -d" " -f1 /proc/loadavg)"',
  `awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ { sub(":", "", $1); print "HB1", $1, $2 }' /proc/meminfo`,
  "for r in cpu:cpuPressure memory:memPressure io:ioPressure; do",
  '  [ -r "/proc/pressure/${r%:*}" ] || continue',
  `  awk -v name="\${r#*:}" '$1 == "some" { sub("avg10=", "", $2); print "HB1", name, $2 }' "/proc/pressure/\${r%:*}" 2>/dev/null`,
  "done",
  "true",
].join("\n");

class DeadlineError extends Error {
  constructor() {
    super("the deadline passed");
    this.name = "DeadlineError";
  }
}

const ignore = () => {};

/** Settles with `work`, or rejects with the signal's reason as soon as the signal aborts. */
function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) abort();
        else resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/** Waits for `work` to settle, but no longer than ms. Never rejects. */
async function within(work: Promise<unknown>, ms: number, clock: Clock): Promise<void> {
  const quiet = work.then(ignore, ignore);
  if (ms <= 0) return;
  const done = new AbortController();
  await Promise.race([quiet, clock.sleep(ms, done.signal).catch(ignore)]);
  done.abort();
}

/** A signal that aborts when `outer` does, or after ms with a DeadlineError. */
function startDeadline(clock: Clock, outer: AbortSignal, ms: number) {
  const controller = new AbortController();
  const done = new AbortController();
  const cancel = () => controller.abort(outer.reason);
  if (outer.aborted) cancel();
  else outer.addEventListener("abort", cancel, { once: true });
  const at = clock.now() + ms;
  clock.sleep(ms, done.signal).then(() => controller.abort(new DeadlineError()), ignore);
  return {
    at,
    signal: controller.signal,
    stop() {
      done.abort();
      outer.removeEventListener("abort", cancel);
    },
  };
}

/** Work a caller stopped waiting for that still needs its client, such as a late terminal. */
const lateWork = new WeakMap<PaseoApi, Promise<unknown>[]>();

function keepFor(api: PaseoApi, work: Promise<unknown>): void {
  const list = lateWork.get(api) ?? [];
  list.push(work.then(ignore, ignore));
  lateWork.set(api, list);
}

/** Disposes a client by the deadline, or in the background after its late work. */
export async function releaseClient(api: PaseoApi, clock: Clock, deadlineAt: number): Promise<void> {
  const dispose = () => api.dispose().catch(ignore);
  const late = lateWork.get(api);
  if (late) void within(Promise.all(late), LATE_CLEANUP_MS, clock).then(dispose);
  else await within(dispose(), deadlineAt - clock.now(), clock);
}

/**
 * Reads the fixed load script's output, taken from /proc. Returns megabytes, not kilobytes.
 * Throws when a required value is missing, is not a number or is too large. The pressures are optional.
 */
export function parseLoad(lines: readonly string[]): HostLoad {
  const seen = new Map<string, number>();
  for (const line of lines) {
    const match = /^HB1 (\w+) (\d+(?:\.\d+)?)\s*$/.exec(line);
    if (match) seen.set(match[1]!, Number(match[2]));
  }
  const need = (key: string): number => {
    const value = seen.get(key);
    // A long enough digit string reads as Infinity, which the RPC schema refuses for every host at once.
    if (value === undefined || value > Number.MAX_SAFE_INTEGER) {
      throw new Error(`load output is missing ${key}, or it is not a number`);
    }
    return value;
  };
  const mb = (key: string): number => Math.round(need(key) / 1024);
  const load: HostLoad = {
    cpus: need("cpus"),
    load1: need("load1"),
    memTotalMb: mb("MemTotal"),
    memAvailableMb: mb("MemAvailable"),
    swapTotalMb: mb("SwapTotal"),
    swapFreeMb: mb("SwapFree"),
  };
  // Either would turn the cost into Infinity or NaN.
  if (load.cpus < 1) throw new Error("load output has no CPUs");
  if (load.memTotalMb <= 0) throw new Error("load output has no memory");
  // More free than there is would count in a host's favour. Such a host is still read.
  load.memAvailableMb = Math.min(load.memAvailableMb, load.memTotalMb);
  load.swapFreeMb = Math.min(load.swapFreeMb, load.swapTotalMb);
  for (const key of ["cpuPressure", "memPressure", "ioPressure"] as const) {
    const pressure = seen.get(key);
    // A percentage: anything else is left out.
    if (pressure !== undefined && pressure <= 100) load[key] = pressure;
  }
  return load;
}

/**
 * See RemoteCommandRunner. The script runs with /bin/sh -c, followed by a marker line carrying
 * its exit code; the terminal must stay alive after the marker, because a finished terminal may
 * not be capturable. Check the signal right before creating the terminal. Every await, including
 * each capture and the kill, is bounded by deadlineAt. A terminal whose creation resolves after
 * the deadline or a cancel is still killed.
 */
export const runRemoteCommand: RemoteCommandRunner = async (api, workspaceId, command, options) => {
  const { clock, signal, deadlineAt } = options;
  const remaining = deadlineAt - clock.now();
  if (remaining <= 0) throw new DeadlineError();
  // Polling stops early enough to kill the terminal inside the same deadline.
  const polling = startDeadline(clock, signal, remaining - Math.min(KILL_RESERVE_MS, remaining / 4));
  const marker = `HB-END-${randomUUID().slice(0, 8)}`;
  // A subshell, so that an exit in the script still reaches the marker.
  const script = [
    "(",
    command.script,
    ")",
    `printf '\\n%s %s .\\n' ${marker} "$?"`,
    `exec sleep ${Math.ceil(remaining / 1000) + LINGER_S}`,
  ].join("\n");
  const end = new RegExp(`^${marker} (\\d+) \\.$`);

  let creating: ReturnType<PaseoApi["terminals"]["create"]> | undefined;
  let terminal: Awaited<NonNullable<typeof creating>> | undefined;
  let result: RemoteCommandResult | undefined;
  try {
    // Right before the terminal: a cancel or a passed deadline creates nothing.
    polling.signal.throwIfAborted();
    creating = api.terminals.create({
      workspaceId,
      ...(command.cwd !== undefined ? { cwd: command.cwd } : {}),
      name: command.name,
      command: "/bin/sh",
      args: ["-c", script],
      size: { rows: 24, cols: 200 },
    });
    terminal = await unlessAborted(creating, polling.signal);
    while (!result) {
      polling.signal.throwIfAborted();
      const { lines } = await unlessAborted(terminal.capture({ stripAnsi: true }), polling.signal);
      const at = lines.findIndex((line) => end.test(line));
      if (at < 0) {
        await clock.sleep(POLL_MS, polling.signal);
        continue;
      }
      const output = lines.slice(0, at);
      // The newline printed before the marker leaves a blank line after complete output.
      if (output.at(-1) === "") output.pop();
      result = { exitCode: Number(end.exec(lines[at]!)![1]), lines: output };
    }
  } finally {
    polling.stop();
    if (terminal) {
      const killing = terminal.kill();
      let killed = false;
      const settled = () => void (killed = true);
      killing.then(settled, settled);
      await within(killing, deadlineAt - clock.now(), clock);
      if (!killed) keepFor(api, killing);
    } else if (creating && polling.signal.aborted) {
      // Given up on while being created: kill it when it arrives.
      keepFor(api, creating.then((late) => late.kill()));
    }
  }
  // A result in hand is kept when only the deadline passed during the kill; a cancel is not.
  if (!(signal.reason instanceof DeadlineError)) signal.throwIfAborted();
  return result;
};

const probeLocks = new Map<string, Promise<void>>();
/** Calls holding or waiting for a host's lock. */
const queued = new Map<string, number>();

/** The marked workspace, or null when the whole list has none. Creates nothing. */
async function findProbe(api: PaseoApi, signal: AbortSignal): Promise<string | null> {
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    signal.throwIfAborted();
    const listing = api.workspaces.list({
      includeBackground: true,
      filter: { includeBackground: true },
      page: { limit: LIST_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
    });
    // A list is not waited for after a cancel; a creation is, to keep the lock until it lands.
    const { entries, pageInfo } = await unlessAborted(listing, signal);
    const probe = entries.find((entry) => !entry.archivingAt && entry.metadata?.[PROBE_METADATA_KEY] === 1);
    if (probe) return probe.id;
    cursor = pageInfo.hasMore ? (pageInfo.nextCursor ?? undefined) : undefined;
    if (!cursor) break;
  }
  // An unfinished search must not end in a second probe workspace.
  if (cursor) throw new Error("too many workspaces to search for the probe workspace");
  return null;
}

async function findOrCreateProbe(api: PaseoApi, path: MappedPath, signal: AbortSignal): Promise<string> {
  const found = await findProbe(api, signal);
  if (found !== null) return found;
  signal.throwIfAborted();
  const created = await api.workspaces.create({
    source: { kind: "directory", path },
    title: PROBE_WORKSPACE_TITLE,
    background: true,
    metadata: { [PROBE_METADATA_KEY]: 1 },
  });
  return created.id;
}

/**
 * See ProbeWorkspaceProvider. Looks for a workspace with PROBE_METADATA_KEY in its metadata,
 * whatever its title and directory, reading every page of the list with includeBackground set (the 0.22.1 types have it
 * both at the top level and in filter; which one a host honours is not verified, and without it
 * every call may create another workspace); otherwise creates a background "directory"
 * workspace at path (never "managed_directory"). Concurrent calls for one serverId must not
 * create two. Check the signal right before creating. This workspace is never archived by a call.
 */
export const ensureProbeWorkspace: ProbeWorkspaceProvider = async (api, serverId, path, signal) => {
  signal.throwIfAborted();
  // While others are queued, a workspace that is there is found without queueing: the Hosts screen
  // looks every few seconds, and a start must not spend its deadline waiting behind it.
  if (queued.has(serverId)) {
    const existing = await findProbe(api, signal);
    if (existing !== null) return existing;
  }
  // One at a time for each host, so that two cannot create one. Each caller uses its own client and signal.
  const previous = probeLocks.get(serverId) ?? Promise.resolve();
  const work = previous.then(() => findOrCreateProbe(api, path, signal));
  const settled = work.then(ignore, ignore);
  probeLocks.set(serverId, settled);
  queued.set(serverId, (queued.get(serverId) ?? 0) + 1);
  void settled.then(() => {
    const left = queued.get(serverId)! - 1;
    if (left > 0) queued.set(serverId, left);
    else queued.delete(serverId);
  });
  try {
    return await unlessAborted(work, signal);
  } catch (error) {
    if (signal.aborted) keepFor(api, settled);
    throw error;
  }
};

/**
 * Reads the daemon's own host with deps.run; needs no workspace or terminal. Resolves with
 * ok: false on failure or after deadlineMs. Rejects only when the signal is aborted.
 */
export async function readLocalLoad(
  deps: Deps,
  options: { signal: AbortSignal; deadlineMs: number },
): Promise<LoadReading> {
  const { clock, run } = deps;
  const { signal, deadlineMs } = options;
  signal.throwIfAborted();
  const start = clock.now();
  const deadline = startDeadline(clock, signal, deadlineMs);
  try {
    const running = run("/bin/sh", ["-c", LOAD_SCRIPT], {
      signal: deadline.signal,
      timeoutMs: Math.ceil(deadlineMs),
    });
    const { exitCode, stdout } = await unlessAborted(running, deadline.signal);
    if (exitCode !== 0) throw new Error(`the load script exited with ${exitCode}`);
    const load = parseLoad(stdout.split("\n"));
    signal.throwIfAborted();
    return { ok: true, load, ms: clock.now() - start };
  } catch (error) {
    signal.throwIfAborted();
    const reason = deadline.signal.aborted
      ? `no reading within ${deadlineMs / 1000} s`
      : errorText(error);
    return { ok: false, reason, ms: clock.now() - start };
  } finally {
    deadline.stop();
  }
}

/**
 * Reads a remote host. Opens its own client with deps.paseo.hosts.client(serverId) and disposes
 * it in finally, including a client that arrives after the deadline. One deadline of deadlineMs
 * covers connecting, the probe workspace, the terminal, each capture and the cleanup. Resolves
 * with ok: false, and a reason fit for the answer, on failure or at the deadline. Rejects only
 * when the signal is aborted, and creates nothing after that.
 */
export async function readRemoteLoad(
  deps: Deps,
  target: { serverId: string; path: MappedPath },
  options: {
    signal: AbortSignal;
    deadlineMs: number;
    /**
     * Gets the load as soon as it is read, and may read more over the same connection.
     * Its failure does not lose the load.
     */
    also?: (api: PaseoApi, load: HostLoad) => Promise<void>;
  },
): Promise<LoadReading> {
  const { clock, paseo } = deps;
  const { signal, deadlineMs } = options;
  const { serverId, path } = target;
  signal.throwIfAborted();
  const start = clock.now();
  const deadline = startDeadline(clock, signal, deadlineMs);
  let opening: Promise<PaseoApi> | undefined;
  let api: PaseoApi | undefined;
  let stage = "connecting";
  try {
    opening = paseo.hosts.client(serverId);
    api = await unlessAborted(opening, deadline.signal);
    stage = "finding the probe workspace";
    const workspaceId = await ensureProbeWorkspace(api, serverId, path, deadline.signal);
    stage = "reading the load";
    // cwd spares the SDK a workspace lookup between the cancel check and the terminal.
    const { exitCode, lines } = await runRemoteCommand(
      api,
      workspaceId,
      { name: "host-balancer load probe", script: LOAD_SCRIPT, cwd: path },
      { clock, signal: deadline.signal, deadlineAt: deadline.at },
    );
    if (exitCode !== 0) throw new Error(`the load script exited with ${exitCode}`);
    const load = parseLoad(lines);
    signal.throwIfAborted();
    if (options.also) await unlessAborted(options.also(api, load), deadline.signal).catch(ignore);
    signal.throwIfAborted();
    return { ok: true, load, ms: clock.now() - start };
  } catch (error) {
    signal.throwIfAborted();
    const late = error instanceof DeadlineError || deadline.signal.aborted;
    const reason = late
      ? `no reading within ${deadlineMs / 1000} s (timed out while ${stage})`
      : `${errorText(error)} (while ${stage})`;
    return { ok: false, reason, ms: clock.now() - start };
  } finally {
    deadline.stop();
    if (api) await releaseClient(api, clock, deadline.at);
    // A client that arrives after the deadline or a cancel is disposed when it does.
    else opening?.then((client) => client.dispose()).catch(ignore);
  }
}

/** One page of running agents. Beyond it a reader is told there are more. */
const AGENT_PAGE = 200;

/** Agents running or starting. Reads only, and returns a number: nothing else of another host's agents is kept. */
export async function countRunning(api: PaseoApi): Promise<{ running: number; more: boolean }> {
  const { entries, pageInfo } = await api.agents.list({
    includeBackground: true,
    filter: { statuses: ["running", "initializing"], includeBackground: true },
    page: { limit: AGENT_PAGE },
  });
  const running = entries.filter((entry) => entry.agent.status === "running" || entry.agent.status === "initializing").length;
  // The reply is not validated on the way here, and one wrong type would refuse the whole answer.
  return { running: Math.min(running, AGENT_PAGE), more: pageInfo.hasMore === true || running > AGENT_PAGE };
}

/** Why provider cannot be used on the host `api` talks to. Null when it can, or when the host does not say. */
export async function providerProblem(api: PaseoApi, provider: string): Promise<string | null> {
  const { providers, error } = await api.providers.listAvailable();
  if (error || !Array.isArray(providers)) return null;
  const found = providers.find((one) => one?.provider === provider);
  if (!found) return `the provider "${provider}" is not set up there`;
  return found.available === false ? `the provider "${provider}" is not available there` : null;
}
