// Plugin settings, stored on the daemon. Owned by builder "choose".
// Tests: tests/settings.test.ts
import { defineSettings, type SettingsDefinition } from "@getpaseo/plugin";
import type { z } from "zod";
import type { BalancerSettings } from "./types.ts";

export const SETTINGS_ID = "host-balancer";
export const SETTINGS_VERSION = 1;

/**
 * The stored settings. Contract:
 * - parse({}) gives { projects: {}, tuning: DEFAULT_TUNING }, and a partial tuning is filled in
 *   from DEFAULT_TUNING.
 * - A project path must be absolute, with no ".." segment, NUL or newline. tools defaults to [].
 * - Project keys are repo remote URLs in any form; server/project-map.ts normalises them.
 * - Weights and limits are finite and not negative; the two durations are above zero.
 */
export function createSettingsSchema(): z.ZodType<BalancerSettings> {
  throw new Error("not implemented");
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
