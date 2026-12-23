import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand, systemClock } from "../server/system.ts";

const node = process.execPath;

test("a non-zero exit resolves with its code and output", async () => {
  const result = await runCommand(node, ["-e", "process.stdout.write('out'); process.exit(3)"]);
  assert.deepEqual(result, { exitCode: 3, stdout: "out", stderr: "" });
});

test("cwd and env reach the program", async () => {
  const script = "process.stdout.write(process.cwd() + ' ' + process.env.HB_TEST)";
  const result = await runCommand(node, ["-e", script], { cwd: "/", env: { HB_TEST: "yes" } });
  assert.equal(result.stdout, "/ yes");
});

test("a missing program rejects", async () => {
  await assert.rejects(runCommand("/nonexistent/program", []), /ENOENT/);
});

test("a timeout rejects without repeating the arguments", async () => {
  const run = runCommand(node, ["-e", "setTimeout(() => {}, 30000) // s3cret"], { timeoutMs: 100 });
  await assert.rejects(run, (error: Error) => /timed out/.test(error.message) && !/s3cret/.test(error.message));
});

test("cancel rejects with the signal's reason", async () => {
  const reason = new Error("cancelled by test");
  const running = new AbortController();
  const run = runCommand(node, ["-e", "setTimeout(() => {}, 30000)"], { signal: running.signal });
  running.abort(reason);
  await assert.rejects(run, reason);
  await assert.rejects(runCommand(node, ["-e", ""], { signal: running.signal }), reason);
  await assert.rejects(systemClock.sleep(30000, running.signal), reason);
  const sleeping = new AbortController();
  const sleep = systemClock.sleep(30000, sleeping.signal);
  sleeping.abort(reason);
  await assert.rejects(sleep, reason);
});
