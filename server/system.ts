// The real clock and command runner. Everything else receives them as arguments.
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import type { Clock, CommandRunner } from "../shared/types.ts";

const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export const systemClock: Clock = {
  now: () => Date.now(),
  async sleep(ms, signal) {
    signal?.throwIfAborted();
    try {
      await delay(ms, undefined, signal ? { signal } : {});
    } catch (error) {
      signal?.throwIfAborted();
      throw error;
    }
  },
};

export const runCommand: CommandRunner = (command, args, options = {}) =>
  new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        signal: options.signal,
        timeout: options.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT_BYTES,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (options.signal?.aborted) return reject(options.signal.reason);
        if (!error) return resolve({ exitCode: 0, stdout, stderr });
        // A numeric code is the program's own exit; anything else means it did not finish.
        if (typeof error.code === "number" && !error.killed) {
          return resolve({ exitCode: error.code, stdout, stderr });
        }
        // The message of an execFile error repeats the arguments, which may hold a secret.
        const why = error.killed ? "timed out or was killed" : String(error.code ?? "failed");
        reject(new Error(`${command} ${why}`));
      },
    );
  });
