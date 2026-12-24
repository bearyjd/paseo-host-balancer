// Reading and writing the settings for the setup screen, as plain functions so that they can be
// tested without an app. Tests: tests/map-edit.test.ts
import type { settingsRpc } from "@getpaseo/plugin";
import type { Edit } from "../shared/map-edit.ts";
import { errorText } from "../shared/redact.ts";
import { DEFAULT_TUNING, type BalancerSettings, type Tuning } from "../shared/types.ts";

type Contracts = ReturnType<typeof settingsRpc>;
type Values = Contracts["write"]["input"]["_output"]["values"];

export interface SettingsApi {
  read(): Promise<Contracts["read"]["output"]["_output"]>;
  write(input: { revision: string; values: Values }): Promise<Contracts["write"]["output"]["_output"]>;
}

/** What the screen shows of the settings. */
export type Shown =
  | { status: "ready"; revision: string; values: BalancerSettings }
  | { status: "invalid"; error: string };

export interface Saved {
  /** Null when the settings could not be read again. */
  shown: Shown | null;
  /** Empty when the change was saved. */
  message: string;
}

// The daemon has checked "ready" values against the plugin's schema. They are kept as they came,
// so that a write sends back everything that was read.
const ready = (revision: string, values: Values): Shown => ({
  status: "ready",
  revision,
  values: values as unknown as BalancerSettings,
});

export async function readShown(api: SettingsApi): Promise<Shown> {
  const read = await api.read();
  return read.status === "ready" ? ready(read.revision, read.values) : { status: "invalid", error: read.error };
}

/** A read fills in every tuning number. Written back, today's defaults would hold for good. */
function withoutDefaults({ tuning, ...values }: BalancerSettings) {
  const own = Object.entries(tuning).filter(([name, value]) => value !== DEFAULT_TUNING[name as keyof Tuning]);
  return { ...values, ...(own.length > 0 ? { tuning: Object.fromEntries(own) } : {}) };
}

/**
 * Writes one edit of the values shown, at the revision they were shown at, so that a change made
 * elsewhere since is a conflict. Never retries, and writes nothing over invalid settings.
 */
export async function saveEdit(api: SettingsApi, shown: Shown, edit: (values: BalancerSettings) => Edit): Promise<Saved> {
  if (shown.status !== "ready") return { shown, message: "The settings are invalid, so nothing was saved." };
  const edited = edit(shown.values);
  if (!edited.ok) return { shown, message: `Nothing was saved: ${edited.error}.` };
  let message: string;
  try {
    const result = await api.write({ revision: shown.revision, values: withoutDefaults(edited.values) as unknown as Values });
    if (result.status === "saved") return { shown: ready(result.revision, result.values), message: "" };
    message =
      result.status === "conflict"
        ? "The settings were changed elsewhere, so nothing was saved. Press again if you still want this."
        : `Nothing was saved: ${errorText(result.error)}`;
  } catch (error) {
    message = `It is not known whether this was saved: ${errorText(error)}`;
  }
  try {
    return { shown: await readShown(api), message };
  } catch (error) {
    return { shown: null, message: `${message}\nThe settings could not be read again: ${errorText(error)}` };
  }
}
