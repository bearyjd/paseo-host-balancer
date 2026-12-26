// Plugin settings, stored on the daemon. Owned by builder "choose".
// Tests: tests/settings.test.ts
import { defineSettings, type SettingsDefinition } from "@getpaseo/plugin";
import { z } from "zod";
import { DEFAULT_TUNING, type BalancerSettings } from "./types.ts";

export const SETTINGS_ID = "host-balancer";
export const SETTINGS_VERSION = 1;
/** Longest allowed recentWindowMs. server/recent.ts forgets older placements. */
export const MAX_RECENT_WINDOW_MS = 3_600_000;
/** Longest allowed probeDeadlineMs: a caller waits this long for a host that does not answer. */
export const MAX_PROBE_DEADLINE_MS = 60_000;

// Zod numbers already reject NaN and Infinity.
const amount = (fallback: number) => z.number().nonnegative().default(fallback);
const duration = (fallback: number, max: number) => z.number().int().positive().max(max).default(fallback);

const tuningSchema = z.strictObject({
  memoryWeight: amount(DEFAULT_TUNING.memoryWeight),
  swapWeight: amount(DEFAULT_TUNING.swapWeight),
  recentPlacementLoad: amount(DEFAULT_TUNING.recentPlacementLoad),
  recentWindowMs: duration(DEFAULT_TUNING.recentWindowMs, MAX_RECENT_WINDOW_MS),
  localPreference: amount(DEFAULT_TUNING.localPreference),
  minAvailableMb: amount(DEFAULT_TUNING.minAvailableMb),
  probeDeadlineMs: duration(DEFAULT_TUNING.probeDeadlineMs, MAX_PROBE_DEADLINE_MS),
  cpusPerAgent: amount(DEFAULT_TUNING.cpusPerAgent),
});

const isPlainAbsolutePath = (path: string) =>
  path.startsWith("/") && !/[\0\r\n]/.test(path) && !path.split("/").includes("..");

const projectHostSchema = z.strictObject({
  path: z.string().refine(isPlainAbsolutePath, "must be an absolute path without '..', NUL or newlines"),
  tools: z.array(z.string()).default(() => []),
  allowScripts: z.boolean().optional(),
});

/**
 * The stored settings. Contract:
 * - parse({}) gives { automatic: false, projects: {}, tuning: DEFAULT_TUNING }, and a partial tuning is filled in
 *   from DEFAULT_TUNING.
 * - A project path must be absolute, with no ".." segment, NUL or newline. tools defaults to [].
 * - Project keys are repo remote URLs in any form; server/project-map.ts normalises them.
 * - Weights and limits are finite and not negative; the two durations are whole milliseconds above
 *   zero, up to MAX_RECENT_WINDOW_MS and MAX_PROBE_DEADLINE_MS.
 * - An unknown key is an error, so that a misspelled setting is not silently ignored.
 */
export function createSettingsSchema(): z.ZodType<BalancerSettings> {
  return z.strictObject({
    automatic: z.boolean().default(false),
    projects: z.record(z.string(), z.record(z.string(), projectHostSchema)).default(() => ({})),
    // prefault, not default: the empty object is parsed, which fills in every field.
    tuning: tuningSchema.prefault({}),
  });
}

/** For server.registerSettings() and, later, the app. */
export function createSettingsDefinition(): SettingsDefinition<z.ZodType<BalancerSettings>> {
  return defineSettings({
    id: SETTINGS_ID,
    scope: "host",
    version: SETTINGS_VERSION,
    schema: createSettingsSchema(),
  });
}
