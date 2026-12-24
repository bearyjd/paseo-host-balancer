// What the panel shows, as plain functions so that they can be tested without an app.
// Tests: tests/format.test.ts
import type { HostRow, Overview } from "../shared/rpc.ts";

const gb = (mb: number) => (mb / 1024).toFixed(1);

export function hostTitle(row: HostRow): string {
  if (!row.isLocal) return row.name;
  // A host without a label is named by its id, which says nothing to a reader.
  return row.name === row.serverId ? "Local host" : `Local host (${row.name})`;
}

/** One line for each reading, in the units /proc gives them in. Empty when there is none. */
export function loadLines(row: HostRow): string[] {
  const { load } = row;
  if (!load) return [];
  const lines = [
    `Load ${load.load1.toFixed(2)} on ${load.cpus} CPUs`,
    `Memory ${gb(load.memAvailableMb)} of ${gb(load.memTotalMb)} GB available`,
    load.swapTotalMb > 0
      ? `Swap ${gb(load.swapTotalMb - load.swapFreeMb)} of ${gb(load.swapTotalMb)} GB used`
      : "No swap",
  ];
  if (load.cpuPressure !== undefined) lines.push(`CPU pressure ${load.cpuPressure.toFixed(2)}%`);
  if (row.cost !== null) {
    const recent = row.recent > 0 ? `, counting ${row.recent} recent start(s)` : "";
    lines.push(`Cost ${row.cost.toFixed(2)}${recent}`);
  }
  return lines;
}

/** The form's own check. The server checks again. */
export const isProviderModel = (text: string) => /^[^/\s]+\/\S+$/.test(text.trim());

/** Matches the request id the server accepts. */
export const newRequestId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10).padEnd(8, "0")}`;

/** Asks until the read is finished. Each ask waits on the server, so this does not spin. */
export async function finishedOverview(ask: () => Promise<Overview>, wanted: () => boolean): Promise<Overview> {
  let overview = await ask();
  while (!overview.ok && overview.pending && wanted()) overview = await ask();
  return overview;
}

const CHECK = "check the agents on every host before pressing again.";

/** While the status of a start whose request failed is not known either. */
export const unsettledSend = (sendError: string) =>
  `The start request failed: ${sendError}\nWhether it arrived is not known yet: ${CHECK}`;

/** For a start the plugin does not know. A request it refused never got there, so say why. */
export function unknownStart(sendError: string | undefined): string {
  if (sendError !== undefined) {
    // A request that failed may still have arrived, or be on its way.
    const why = "The plugin has no record of this start, but the request may still arrive";
    return `The start request failed: ${sendError}\n${why}: ${CHECK}`;
  }
  return (
    "The plugin has no record of this start, so its outcome is no longer known. " +
    `An agent may have been started: ${CHECK}`
  );
}
