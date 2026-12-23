import type { PaseoApi } from "@getpaseo/client";

export interface HostLoad {
  cpus: number;
  load1: number;
  memTotalMb: number;
  memAvailableMb: number;
  swapTotalMb: number;
  swapFreeMb: number;
}

// Fixed text: nothing from the caller is ever interpolated into this script.
// It stays alive after printing because a finished terminal may not be capturable.
const SCRIPT = [
  'echo "HB1 cpus $(nproc)"',
  'echo "HB1 load1 $(cut -d" " -f1 /proc/loadavg)"',
  "awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ {sub(\":\",\"\",$1); print \"HB1\", $1, $2}' /proc/meminfo",
  'echo "HB1 end 1"',
  "sleep 20",
].join("; ");

export function parseLoad(lines: readonly string[]): HostLoad | null {
  const seen = new Map<string, number>();
  for (const line of lines) {
    const match = /^HB1 (\w+) (\d+(?:\.\d+)?)\s*$/.exec(line);
    if (match) seen.set(match[1]!, Number(match[2]));
  }
  if (!seen.has("end")) return null;
  const need = (key: string): number => {
    const value = seen.get(key);
    if (value === undefined) throw new Error(`load output is missing ${key}`);
    return value;
  };
  const mb = (key: string): number => Math.round(need(key) / 1024);
  return {
    cpus: need("cpus"),
    load1: need("load1"),
    memTotalMb: mb("MemTotal"),
    memAvailableMb: mb("MemAvailable"),
    swapTotalMb: mb("SwapTotal"),
    swapFreeMb: mb("SwapFree"),
  };
}

export async function readLoad(
  host: PaseoApi,
  workspaceId: string,
  signal: AbortSignal,
  timeoutMs = 10_000,
): Promise<HostLoad> {
  const terminal = await host.terminals.create({
    workspaceId,
    name: "host-balancer load probe",
    command: "/bin/sh",
    args: ["-c", SCRIPT],
    size: { rows: 24, cols: 200 },
  });
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      const load = parseLoad((await terminal.capture({ stripAnsi: true })).lines);
      if (load) return load;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`load probe gave no complete reading in ${timeoutMs} ms`);
  } finally {
    await terminal.kill().catch(() => undefined);
  }
}
