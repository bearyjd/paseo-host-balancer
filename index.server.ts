import type { PluginServerContext } from "@getpaseo/plugin/server";

// The scaffold registers nothing: the spawn_balanced tool and the settings are wired in once the
// modules under server/ are implemented.
export default function contribute(_server: PluginServerContext) {
  return () => {};
}
