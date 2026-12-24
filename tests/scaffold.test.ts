import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";

const root = new URL("../", import.meta.url);
const json = (name: string) => JSON.parse(readFileSync(new URL(name, root), "utf8"));

test("manifest and package pins", () => {
  assert.equal(json("paseo-plugin.json").id, "host-balancer");
  const pkg = json("package.json");
  assert.equal(pkg.license, "AGPL-3.0-only");
  for (const name of ["@getpaseo/client", "@getpaseo/plugin", "@getpaseo/protocol"]) {
    assert.equal(pkg.devDependencies[name], "0.22.1", name);
  }
});

test("every module loads under Node", async () => {
  for (const dir of ["server", "shared"]) {
    for (const file of readdirSync(new URL(`${dir}/`, root))) {
      if (file.endsWith(".ts")) await import(new URL(`${dir}/${file}`, root).href);
    }
  }
});

test("the plugin entry contributes and returns a cleanup", async () => {
  const { default: contribute } = await import("../index.server.ts");
  const server = new Proxy({}, { get: () => () => () => {} });
  const cleanup = contribute(server as Parameters<typeof contribute>[0]);
  assert.equal(typeof cleanup, "function");
  await cleanup();
});

test("CI checks edited pull requests, and fails when no test ran or one failed", () => {
  const workflow = readFileSync(new URL(".github/workflows/ci.yml", root), "utf8");
  assert.match(workflow, /types: \[opened, synchronize, reopened, edited\]/);
  assert.match(workflow, /shell: bash\n/);
  const step = /run: \|\n((?: {10}.*\n)+)/.exec(workflow)![1]!;
  const directory = mkdtempSync(join(tmpdir(), "hb-ci-"));
  try {
    const exitOf = (output: string, code: number) => {
      const npm = join(directory, "npm");
      writeFileSync(npm, `#!/bin/sh\nprintf '%s\\n' '${output}'\nexit ${code}\n`);
      chmodSync(npm, 0o755);
      const env = { ...process.env, RUNNER_TEMP: directory, PATH: `${directory}${delimiter}${process.env.PATH}` };
      // What "shell: bash" runs a step with.
      return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", step], { env }).status;
    };
    assert.equal(exitOf("# pass 3", 0), 0);
    assert.equal(exitOf("ℹ pass 12", 0), 0);
    assert.notEqual(exitOf("# tests 0\n# pass 0", 0), 0);
    assert.notEqual(exitOf("# pass 3", 1), 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
