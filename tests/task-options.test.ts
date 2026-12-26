import assert from "node:assert/strict";
import { test } from "node:test";
import { systemClock } from "../server/system.ts";
import { readTaskOptions } from "../server/task-options.ts";
import { taskOptionsRpc } from "../shared/rpc.ts";
import type { PaseoApi } from "../shared/types.ts";

const entries = [
  {
    ...{ provider: "claude", label: "Claude", status: "ready", enabled: true, defaultModeId: "default" },
    models: [
      { id: "small", label: "Small" },
      { id: "big", label: "Big", isDefault: true },
      { id: "old", label: "Old", isSelectable: false },
    ],
    modes: [{ id: "default", label: "Ask", description: "not sent" }],
  },
  { provider: "off", status: "ready", enabled: false, models: [{ id: "a", label: "A" }] },
  { provider: "absent", status: "unavailable", models: [{ id: "a", label: "A" }] },
  { provider: "bare", status: "ready", models: [] },
];
const api = (more: object = {}) =>
  ({
    projects: {
      list: async () => ({
        projects: [
          { projectId: "p2", projectKind: "git", projectDisplayName: "me/zebra", projectCustomName: null },
          { projectId: "p1", projectKind: "git", projectDisplayName: "me/x", projectCustomName: "Apple" },
          { projectId: "p3", projectKind: "directory", projectDisplayName: "notes" },
        ],
      }),
    },
    providers: { waitForReady: async () => ({ entries }), snapshot: async () => ({ entries: [] }) },
    ...more,
  }) as unknown as PaseoApi;

test("the form gets the git projects by name and the providers that can be used, default model first", async () => {
  const answer = await readTaskOptions({ clock: systemClock, paseo: api() });
  assert.deepEqual(answer, {
    ok: true,
    projects: [{ id: "p1", label: "Apple" }, { id: "p2", label: "me/zebra" }],
    providers: [
      {
        ...{ id: "claude", label: "Claude", defaultModeId: "default" },
        models: [{ id: "big", label: "Big" }, { id: "small", label: "Small" }],
        modes: [{ id: "default", label: "Ask" }],
      },
    ],
  });
  assert.equal(taskOptionsRpc.output.safeParse(answer).success, true);
});

test("providers that are not all ready in time are taken as they are", async () => {
  const providers = { waitForReady: async () => Promise.reject(new Error("timeout")), snapshot: async () => ({ entries }) };
  const answer = await readTaskOptions({ clock: systemClock, paseo: api({ providers }) });
  assert.equal(answer.ok && answer.providers.length, 1);
});

test("a daemon that fails gives its error", async () => {
  const projects = { list: async () => Promise.reject(new Error("no projects")) };
  assert.deepEqual(await readTaskOptions({ clock: systemClock, paseo: api({ projects }) }), { ok: false, error: "no projects" });
});
