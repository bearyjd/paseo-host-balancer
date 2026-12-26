// Tasks that wait until a host has room. The file is the only state: every change reads it, changes it
// and writes it under a lock, so that a plugin that was reloaded and the one before it agree.
//
// A task is marked as starting right before anything is created for it. If this run then ends, or
// cannot tell how the start went, nobody knows whether an agent exists. Such a task is never started
// again by itself. Tests: tests/queue.test.ts
import { randomBytes } from "node:crypto";
import { closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import { errorText } from "../shared/redact.ts";
import { queuedTaskSchema, type Queue, type QueueEdit, type QueuedTask, type StartResult } from "../shared/rpc.ts";
import type { Clock, PaseoApi } from "../shared/types.ts";
import { titleOf, type StartInput } from "./panel.ts";

/** Each look asks the hosts for their load, and the repository's remote for its branch. */
export const LOOK_AGAIN_MS = 30_000;
const START_DEADLINE_MS = 6 * 60_000;
export const MAX_TASKS = 100;
/** Ids of tasks that left the queue, so that a request sent again does not add one again. */
const KEPT_IDS = 500;
const LOCK_TRIES = 100;
const STALE_LOCK_MS = 5000;

const itemSchema = z.strictObject({
  id: z.string().min(1).max(200),
  at: z.number(),
  task: queuedTaskSchema,
  state: z.enum(["waiting", "starting", "failed", "unknown"]),
  /** The run of the plugin that started it. */
  run: z.string().optional(),
  /** Why it is not started. */
  note: z.string().max(20_000).optional(),
});
const fileSchema = z.strictObject({ version: z.literal(1), paused: z.boolean(), items: z.array(itemSchema).max(MAX_TASKS), done: z.array(z.string()).max(KEPT_IDS) });
type Item = z.infer<typeof itemSchema>;
type File = z.infer<typeof fileSchema>;

interface QueueDeps {
  file: string;
  clock: Clock;
  log?: (line: string) => void;
  /** Starts one task on the best host. `go` is asked right before anything is created. */
  start(paseo: PaseoApi, input: StartInput, signal: AbortSignal, go: () => boolean): Promise<StartResult>;
  /** How a start went, unless no host could take it. */
  onResult?(input: StartInput, result: StartResult): void;
}

export function createQueue(deps: QueueDeps) {
  const { file, clock, log } = deps;
  const run = randomBytes(8).toString("hex");
  const stopped = new AbortController();
  let api: PaseoApi | null = null;
  let looping = false;
  let again = false;
  let wake = new AbortController();

  let held = false;
  /**
   * Runs `work` while no other process changes the file. A reload can leave two runs of the plugin side
   * by side for a moment. The work is synchronous, so a lock this old was left by a run that was killed.
   */
  function alone<T>(work: () => T): T {
    if (held) return work();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const lock = `${file}.lock`;
    for (let tries = 0; ; tries += 1) {
      try {
        closeSync(openSync(lock, "wx", 0o600));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (tries >= LOCK_TRIES) throw new Error("the queue is being changed by another run of the plugin");
        const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
        if (since !== undefined && Date.now() - since > STALE_LOCK_MS) rmSync(lock, { force: true });
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    held = true;
    try {
      return work();
    } finally {
      held = false;
      rmSync(lock, { force: true });
    }
  }

  function parsed(): File | "none" | "corrupt" {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "none";
      throw error;
    }
    try {
      return fileSchema.parse(JSON.parse(text));
    } catch {
      return "corrupt";
    }
  }

  function read(): File {
    const found = parsed();
    if (found === "none") return { version: 1, paused: false, items: [], done: [] };
    if (found !== "corrupt") return found;
    return alone(() => {
      const now = parsed();
      if (typeof now === "object") return now;
      const aside = `${file}.corrupt-${clock.now()}`;
      if (now === "corrupt") copyFileSync(file, aside);
      log?.(`set aside a queue that cannot be read: ${aside}`);
      // Paused, so that what the user does next is looked at before it starts by itself.
      const fresh: File = { version: 1, paused: true, items: [], done: [] };
      write(fresh);
      return fresh;
    });
  }

  /** On the disk itself before it returns: a power cut must not bring back a task that was started. */
  function write(next: File) {
    const flushed = (path: string, flags: string, data?: string) => {
      const handle = openSync(path, flags, 0o600);
      try {
        if (data !== undefined) writeFileSync(handle, data);
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
    };
    const draft = `${file}.${run}.tmp`;
    flushed(draft, "w", JSON.stringify(next));
    renameSync(draft, file);
    flushed(dirname(file), "r");
  }

  /** Reads, changes and saves the queue in one go. `work` returns false to save nothing. */
  const update = (work: (queue: File) => boolean | void) =>
    alone(() => {
      const queue = read();
      const saved = work(queue) !== false;
      if (saved) write(queue);
      return { queue, saved };
    });
  const forget = (queue: File, id: string) => {
    queue.items = queue.items.filter((item) => item.id !== id);
    queue.done = [...queue.done, id].slice(-KEPT_IDS);
  };

  /** The task being started now. */
  let current: string | null = null;
  /** A start of another run, or one whose end could not be saved, has no known end. */
  const stateOf = (item: Item) => (item.state === "starting" && (item.run !== run || item.id !== current) ? "unknown" : item.state);

  /** Changes one task, if it is still there. Never after stop(): the next run owns the file then. */
  function change(id: string, next: Partial<Item> | null) {
    if (stopped.signal.aborted) return;
    try {
      update((queue) => {
        const item = queue.items.find((one) => one.id === id);
        if (!item) return false;
        if (next === null) forget(queue, id);
        else Object.assign(item, next);
        return true;
      });
    } catch (error) {
      log?.(`cannot save the queue: ${errorText(error)}`);
    }
  }

  async function startOne(paseo: PaseoApi, item: Item): Promise<StartResult> {
    const { label: _, ...task } = item.task;
    const input: StartInput = { requestId: item.id, ...task };
    let gone = false;
    let withdrawn = false;
    const go = () => {
      gone = update((queue) => {
        const now = queue.items.find((one) => one.id === item.id);
        // Removed, paused or taken by another run while the hosts were read.
        if (stopped.signal.aborted || queue.paused || !now || now.state !== "waiting") return false;
        now.state = "starting";
        now.run = run;
        delete now.note;
        return true;
      }).saved;
      if (gone) current = item.id;
      withdrawn = !gone;
      return gone;
    };
    const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(START_DEADLINE_MS)]);
    let result: StartResult;
    try {
      result = await deps.start(paseo, input, signal, go);
    } catch (error) {
      result = { ok: false, state: gone ? "unknown" : "failed", message: errorText(error), agent: null };
    }
    const note = result.message.slice(0, 20_000);
    if (withdrawn) return { ...result, state: "failed" };
    if (result.ok) change(item.id, null);
    // Without go() nothing was created, so waiting on is safe, whatever went wrong.
    else if (!gone) change(item.id, { note });
    else change(item.id, { state: result.state === "unknown" ? "unknown" : "failed", note });
    current = null;
    if (gone) deps.onResult?.(input, result);
    return result;
  }

  /** Tries each waiting task once, in order. One that cannot start does not hold up the next. */
  async function pass(paseo: PaseoApi) {
    const refused = new Map<string, string>();
    for (const { id } of read().items) {
      const queue = read();
      const item = queue.items.find((one) => one.id === id);
      if (stopped.signal.aborted || queue.paused) return;
      if (!item || item.state !== "waiting") continue;
      const { projectId, pin = "", provider } = item.task;
      const key = JSON.stringify([projectId, pin, provider.split("/")[0]]);
      const why = refused.get(key);
      if (why !== undefined) {
        change(id, { note: why });
        continue;
      }
      const result = await startOne(paseo, item);
      if (result.state === "no-host") refused.set(key, result.message);
    }
  }

  const hasWork = () => {
    const queue = read();
    return !queue.paused && queue.items.some((item) => item.state === "waiting");
  };

  async function loop() {
    while (!stopped.signal.aborted && api) {
      again = false;
      try {
        if (!hasWork()) break;
        await pass(api);
      } catch (error) {
        log?.(`cannot go through the queue now: ${errorText(error)}`);
      }
      if (again) continue;
      wake = new AbortController();
      await clock.sleep(LOOK_AGAIN_MS, AbortSignal.any([wake.signal, stopped.signal])).catch(() => {});
    }
    looping = false;
  }

  function begin() {
    if (looping || stopped.signal.aborted || !api) return;
    looping = true;
    void loop();
  }

  /** Something changed, so do not wait for the next look. */
  function poke() {
    again = true;
    wake.abort();
    begin();
  }

  function view({ paused, items }: File): Queue {
    const now = clock.now();
    return {
      ok: true,
      paused,
      items: items.map((item) => ({
        id: item.id,
        title: titleOf(item.task.prompt),
        label: item.task.label,
        model: item.task.provider,
        size: item.task.size ?? "normal",
        ageMs: Math.max(0, now - item.at),
        state: stateOf(item),
        note: item.note ?? null,
      })),
    };
  }

  return {
    /**
     * Goes on with the queue. The daemon hands a plugin its API only when it is asked something or an
     * agent takes a turn, so after a restart nothing starts before that.
     */
    arm(paseo: PaseoApi) {
      api = paseo;
      begin();
    },
    list(): Queue {
      try {
        return view(read());
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    },
    /** The same id is added once. */
    add(id: string, task: QueuedTask): Queue {
      try {
        const { queue } = update(({ items, done }) => {
          if (done.includes(id) || items.some((item) => item.id === id)) return false;
          if (items.length >= MAX_TASKS) throw new Error(`the queue holds ${MAX_TASKS} tasks at most`);
          items.push({ id, at: clock.now(), task, state: "waiting" });
          return true;
        });
        poke();
        return view(queue);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    },
    edit(edit: QueueEdit): Queue {
      try {
        const { queue } = update((queue) => {
          if (edit.kind === "pause") return void (queue.paused = edit.on);
          const { items } = queue;
          const at = items.findIndex((item) => item.id === edit.id);
          const item = items[at];
          if (!item) throw new Error("that task is no longer in the queue");
          const state = stateOf(item);
          if (state === "starting") throw new Error("that task is being started");
          if (edit.kind === "remove") forget(queue, item.id);
          else if (edit.kind === "move") {
            const to = at + (edit.up ? -1 : 1);
            if (to >= 0 && to < items.length) [items[at], items[to]] = [items[to]!, item];
          } else if (state !== "waiting") {
            item.state = "waiting";
            delete item.note;
            delete item.run;
          }
        });
        poke();
        return view(queue);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    },
    stop() {
      stopped.abort(new Error("the plugin is stopping"));
    },
  };
}
