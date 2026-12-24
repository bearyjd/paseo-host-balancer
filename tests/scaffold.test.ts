import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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
