import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSettingsDefinition,
  createSettingsSchema,
  MAX_PROBE_DEADLINE_MS,
  MAX_RECENT_WINDOW_MS,
} from "../shared/settings.ts";
import { DEFAULT_TUNING } from "../shared/types.ts";

const schema = createSettingsSchema();
const repo = "git@example.com:owner/repo.git";
const withHost = (host: unknown) => ({ projects: { [repo]: { remote: host } } });

test("an empty value gives the defaults from the placement rules", () => {
  assert.deepEqual(schema.parse({}), { automatic: false, projects: {}, tuning: DEFAULT_TUNING });
  assert.deepEqual(DEFAULT_TUNING, {
    memoryWeight: 0.5,
    swapWeight: 0.25,
    recentPlacementLoad: 2,
    recentWindowMs: 120_000,
    localPreference: 0.25,
    minAvailableMb: 2048,
    probeDeadlineMs: 5000,
    cpusPerAgent: 4,
  });
});

test("a partial tuning is filled in", () => {
  const { tuning } = schema.parse({ tuning: { swapWeight: 1, localPreference: 0 } });
  assert.deepEqual(tuning, { ...DEFAULT_TUNING, swapWeight: 1, localPreference: 0 });
});

test("one parse cannot change what the next one gets", () => {
  const first = schema.parse({});
  first.projects[repo] = {};
  first.tuning.memoryWeight = 9;
  assert.deepEqual(schema.parse({}), { automatic: false, projects: {}, tuning: DEFAULT_TUNING });
});

test("a project host keeps its path and tools, and tools default to none", () => {
  assert.deepEqual(schema.parse(withHost({ path: "/srv/repo" })).projects[repo]!.remote, {
    path: "/srv/repo",
    tools: [],
  });
  assert.deepEqual(schema.parse(withHost({ path: "/srv/a..b", tools: ["node"] })).projects[repo]!.remote, {
    path: "/srv/a..b",
    tools: ["node"],
  });
});

test("a project path must be absolute and plain", () => {
  for (const path of ["srv/repo", "", "~/repo", "/srv/../etc", "/srv/..", "/srv/a\nb", "/srv/a\rb", "/srv/a\0b"]) {
    assert.equal(schema.safeParse(withHost({ path })).success, false, JSON.stringify(path));
  }
});

test("bad numbers are refused", () => {
  const bad: [string, number][] = [
    ["memoryWeight", -0.1],
    ["swapWeight", -1],
    ["recentPlacementLoad", -1],
    ["localPreference", -0.25],
    ["minAvailableMb", -1],
    ["memoryWeight", Number.POSITIVE_INFINITY],
    ["swapWeight", Number.NaN],
    ["recentWindowMs", 0],
    ["probeDeadlineMs", 0],
    ["probeDeadlineMs", 1.5],
    ["recentWindowMs", MAX_RECENT_WINDOW_MS + 1],
    ["probeDeadlineMs", MAX_PROBE_DEADLINE_MS + 1],
  ];
  for (const [key, value] of bad) {
    assert.equal(schema.safeParse({ tuning: { [key]: value } }).success, false, `${key}=${value}`);
  }
});

test("a misspelled key is an error", () => {
  assert.equal(schema.safeParse({ tuning: { memoryWieght: 1 } }).success, false);
  assert.equal(schema.safeParse({ project: {} }).success, false);
  assert.equal(schema.safeParse(withHost({ path: "/srv/repo", tool: ["node"] })).success, false);
});

test("the definition is host scoped and uses the schema", () => {
  const definition = createSettingsDefinition();
  assert.equal(definition.id, "host-balancer");
  assert.equal(definition.scope, "host");
  assert.deepEqual(definition.schema.parse({}), { automatic: false, projects: {}, tuning: DEFAULT_TUNING });
});

test("allowScripts is optional and a boolean", () => {
  const allowed = schema.parse(withHost({ path: "/srv/repo", allowScripts: true }));
  assert.equal(allowed.projects[repo]!.remote!.allowScripts, true);
  assert.equal(schema.parse(withHost({ path: "/srv/repo" })).projects[repo]!.remote!.allowScripts, undefined);
  assert.equal(schema.safeParse(withHost({ path: "/srv/repo", allowScripts: "yes" })).success, false);
});
