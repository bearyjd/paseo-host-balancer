// What a repository's paseo.json makes a host run by itself. Tests: tests/git-safety.test.ts
// Checked against Paseo 0.22.1 and 0.22.2: worktree.setup and worktree.terminals run when a
// worktree is created, worktree.teardown when it is archived. `scripts` and
// worktree.servicePorts run only when someone launches a script.

const RUNNING_KEYS = ["setup", "teardown", "terminals"] as const;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isBlank = (value: unknown) => value == null || (typeof value === "string" && value.trim() === "");

/** Null when nothing would run. Anything not understood counts as running something. */
export function whatRuns(text: string): string | null {
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return "is not valid JSON";
  }
  if (!isObject(config)) return "is not a JSON object";
  const { worktree } = config;
  if (worktree == null) return null;
  if (!isObject(worktree)) return "has a worktree entry that is not an object";
  const set = RUNNING_KEYS.filter((key) => {
    const value = worktree[key];
    return Array.isArray(value) ? !value.every(isBlank) : !isBlank(value);
  });
  return set.length === 0 ? null : `sets ${set.map((key) => `worktree.${key}`).join(" and ")}`;
}
