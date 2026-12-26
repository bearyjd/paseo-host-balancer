// Tasks that wait until a host has room. The file is the only state: every change reads it, changes it
// and writes it in one go, so that a plugin that was reloaded and the one before it agree.
//
// A task is marked as starting right before anything is created for it. If this run then ends, or
// cannot tell how the start went, nobody knows whether an agent exists. Such a task is never started
// again by itself. Tests: tests/queue.test.ts
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
const fileSchema = z.strictObject({ version: z.literal(1), paused: z.boolean(), items: z.array(itemSchema).max(MAX_TASKS) });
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

  function read(): File {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, paused: false, items: [] };
      throw error;
    }
    try {
      return fileSchema.parse(JSON.parse(text));
    } catch {
      // Paused, so that what the user does next is looked at before it starts by itself.
      renameSync(file, `${file}.corrupt`);
      log?.(`set aside a queue that cannot be read: ${file}.corrupt`);
      const fresh: File = { version: 1, paused: true, items: [] };
      write(fresh);
      return fresh;
    }
  }

  function write(next: File) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  }

  /** Another run's start has no known end. */
  const stateOf = (item: Item) => (item.state === "starting" && item.run !== run ? "unknown" : item.state);

  /** Changes one task, if it is still there. Never after stop(): the next run owns the file then. */
  function change(id: string, next: Partial<Item> | null) {
    if (stopped.signal.aborted) return;
    try {
      const queue = read();
      if (!queue.items.some((item) => item.id === id)) return;
      queue.items = queue.items.flatMap((item) => (item.id !== id ? [item] : next === null ? [] : [{ ...item, ...next }]));
      write(queue);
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
      const queue = read();
      const now = queue.items.find((one) => one.id === item.id);
      // Removed, paused or taken by another run while the hosts were read.
      if (stopped.signal.aborted || queue.paused || !now || now.state !== "waiting") {
        withdrawn = true;
        return false;
      }
      now.state = "starting";
      now.run = run;
      delete now.note;
      write(queue);
      gone = true;
      return true;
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
    // Without go() nothing was created, so waiting on is safe.
    else if (!gone && result.state === "no-host") change(item.id, { note });
    else change(item.id, { state: result.state === "unknown" ? "unknown" : "failed", note });
    if (gone || result.state !== "no-host") deps.onResult?.(input, result);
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
    try {
      while (!stopped.signal.aborted && api && hasWork()) {
        again = false;
        await pass(api);
        if (again) continue;
        wake = new AbortController();
        await clock.sleep(LOOK_AGAIN_MS, AbortSignal.any([wake.signal, stopped.signal])).catch(() => {});
      }
    } catch (error) {
      // Tried again at the next question or turn.
      log?.(`the queue stopped: ${errorText(error)}`);
    } finally {
      looping = false;
    }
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
        const { paused, items } = read();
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
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
    },
    /** The same id is added once. */
    add(id: string, task: QueuedTask): Queue {
      try {
        const queue = read();
        if (!queue.items.some((item) => item.id === id)) {
          if (queue.items.length >= MAX_TASKS) return { ok: false, error: `the queue holds ${MAX_TASKS} tasks at most` };
          queue.items.push({ id, at: clock.now(), task, state: "waiting" });
          write(queue);
        }
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
      poke();
      return this.list();
    },
    edit(edit: QueueEdit): Queue {
      try {
        const queue = read();
        const { items } = queue;
        if (edit.kind === "pause") queue.paused = edit.on;
        else {
          const at = items.findIndex((item) => item.id === edit.id);
          const item = items[at];
          if (!item) return { ok: false, error: "that task is no longer in the queue" };
          const state = stateOf(item);
          if (state === "starting") return { ok: false, error: "that task is being started" };
          if (edit.kind === "remove") items.splice(at, 1);
          else if (edit.kind === "move") {
            const to = at + (edit.up ? -1 : 1);
            if (to >= 0 && to < items.length) [items[at], items[to]] = [items[to]!, item];
          } else if (state !== "waiting") {
            item.state = "waiting";
            delete item.note;
            delete item.run;
          }
        }
        write(queue);
      } catch (error) {
        return { ok: false, error: errorText(error) };
      }
      poke();
      return this.list();
    },
    stop() {
      stopped.abort(new Error("the plugin is stopping"));
    },
  };
}
