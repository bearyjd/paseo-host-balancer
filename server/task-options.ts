// What the New task form offers: this host's git projects, and its providers with their models and
// modes. Whether another host has the provider is asked when the hosts are ranked.
// Tests: tests/task-options.test.ts
import { errorText } from "../shared/redact.ts";
import type { TaskOptions } from "../shared/rpc.ts";
import type { Deps } from "../shared/types.ts";
import { bounded } from "./place.ts";

const LIMIT_MS = 15_000;
/** Some providers list every model of every vendor. */
const MAX_MODELS = 500;

export async function readTaskOptions(
  deps: Pick<Deps, "clock" | "paseo">,
): Promise<({ ok: true } & TaskOptions) | { ok: false; error: string }> {
  try {
    const { clock, paseo } = deps;
    const [listed, snapshot] = await Promise.all([
      bounded(clock, paseo.projects.list(), LIMIT_MS),
      // The daemon looks for providers only once somebody asks.
      bounded(clock, paseo.providers.waitForReady({ timeoutMs: LIMIT_MS - 2000 }), LIMIT_MS).catch(() =>
        bounded(clock, paseo.providers.snapshot(), LIMIT_MS / 3),
      ),
    ]);
    const projects = listed.projects
      .filter((project) => project.projectKind === "git")
      .map((project) => ({ id: project.projectId, label: project.projectCustomName || project.projectDisplayName }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const providers = snapshot.entries
      .filter((entry) => entry.enabled !== false && entry.status === "ready")
      .map((entry) => {
        const usable = (entry.models ?? []).filter((model) => model.isSelectable !== false);
        // The provider's own default first, so that it is what a form starts with.
        usable.sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true));
        return {
          id: entry.provider,
          label: entry.label ?? entry.provider,
          models: usable.slice(0, MAX_MODELS).map(({ id, label }) => ({ id, label })),
          modes: (entry.modes ?? []).map(({ id, label }) => ({ id, label })),
          defaultModeId: entry.defaultModeId ?? null,
        };
      })
      .filter((provider) => provider.models.length > 0);
    return { ok: true, projects, providers };
  } catch (error) {
    return { ok: false, error: errorText(error) };
  }
}
