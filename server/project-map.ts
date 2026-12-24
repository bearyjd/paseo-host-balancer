// Project map lookup and the only source of MappedPath. Owned by builder "place".
// Tests: tests/project-map.test.ts
import type {
  Exclusion,
  ExclusionCode,
  GitSafety,
  HostDirectory,
  MappedPath,
  ProjectHost,
  ProjectMap,
  RemoteTarget,
} from "../shared/types.ts";
import { normalizeRemoteUrl } from "../shared/repo-url.ts";

export { normalizeRemoteUrl };

export interface TargetQuery {
  projects: ProjectMap;
  /** From hosts.list(). `self` is the local host and may not appear in `hosts`. */
  directory: HostDirectory;
  needs: readonly string[];
}

/**
 * Whether a remote host's daemon is at least 0.22. Before that, archiving a workspace stops the
 * agents still running in it, so cleanup and release_host could destroy work and report success.
 * A version that is not reported counts as too old.
 */
export function canArchiveSafely(version: string | null | undefined): boolean {
  const parts = /^v?(\d+)\.(\d+)\./.exec(version ?? "");
  return parts !== null && (Number(parts[1]) > 0 || Number(parts[2]) >= 22);
}

/** One serverId, however many times it is registered. */
interface KnownHost {
  serverId: string;
  labels: string[];
  online: boolean;
  status: string;
  /** Of an online registration, when the daemon reported one. */
  version?: string;
}

export function knownHosts(directory: HostDirectory) {
  const byId = new Map<string, KnownHost>();
  const unidentified: (string | null)[] = [];
  const owners = new Map<string, Set<string>>();
  const own = (label: string, serverId: string) => {
    if (!label) return;
    owners.set(label, (owners.get(label) ?? new Set()).add(serverId));
  };

  const selfId = directory.self.serverId;
  const selfLabels = new Set<string>(directory.self.label ? [directory.self.label] : []);
  own(directory.self.label, selfId);

  for (const entry of directory.hosts) {
    if (!entry.serverId) {
      unidentified.push(entry.label);
      continue;
    }
    if (entry.label) own(entry.label, entry.serverId);
    if (entry.serverId === selfId) {
      if (entry.label) selfLabels.add(entry.label);
      continue;
    }
    const host = byId.get(entry.serverId) ?? {
      serverId: entry.serverId,
      labels: [],
      online: false,
      status: entry.status,
    };
    if (entry.label && !host.labels.includes(entry.label)) host.labels.push(entry.label);
    host.online ||= entry.status === "online";
    if (entry.status === "online" && entry.version) host.version ??= entry.version;
    byId.set(entry.serverId, host);
  }

  const shared = (label: string) => (owners.get(label)?.size ?? 0) > 1;
  return { remotes: [...byId.values()], unidentified, selfLabels: [...selfLabels], shared };
}

/** Every entry for this repo and label, over all map keys that normalise to the repo. */
function entriesFor(projects: ProjectMap, repoKey: string, label: string): ProjectHost[] {
  return Object.keys(projects)
    .filter((key) => normalizeRemoteUrl(key) === repoKey && Object.hasOwn(projects[key]!, label))
    .map((key) => projects[key]![label]!);
}

function sameEntry(a: ProjectHost, b: ProjectHost): boolean {
  const tools = (entry: ProjectHost) => JSON.stringify([...new Set(entry.tools)].sort());
  return a.path === b.path && tools(a) === tools(b) && !a.allowScripts === !b.allowScripts;
}

export function toMappedPath(path: string): MappedPath | null {
  const usable = path.startsWith("/") && !/[\0\r\n]/.test(path) && !path.split("/").includes("..");
  return usable ? (path as MappedPath) : null;
}

/** Why a remote host takes no work, whatever the repo. Null when it may. */
export function unusableHost(host: KnownHost, shared: (label: string) => boolean): [ExclusionCode, string] | null {
  if (!host.online) return ["offline", `the host is ${host.status}`];
  const clash = host.labels.find(shared);
  if (clash !== undefined) return ["ambiguous-label", `the label "${clash}" belongs to more than one host`];
  if (!canArchiveSafely(host.version)) {
    const found = host.version ? `is ${host.version}` : "version is not known";
    return ["old-daemon", `its Paseo daemon ${found}, and 0.22 or later is needed`];
  }
  return null;
}

const missing = (needs: readonly string[], entry: ProjectHost) =>
  needs.filter((tool) => !entry.tools.includes(tool));

/**
 * The remote hosts that may take this repo, and why each other remote host may not. Never lists
 * the local host, even when it is also registered. Excludes, in this order: not online or no
 * serverId ("offline"); a label shared by more than one serverId, the local one included
 * ("ambiguous-label"); a daemon older than 0.22, or of unknown version ("old-daemon"); safety not ok ("git-unsafe", with the problems in the message); no entry
 * for this repo and label ("not-mapped"); a needed tool not listed ("missing-tools"); a paseo.json that would
 * run something, without allowScripts ("scripts-not-allowed"). Two map
 * keys that normalise to one repo must not be resolved by guessing. Paths come only from
 * `projects`.
 */
export function selectRemoteTargets(
  query: TargetQuery & { safety: GitSafety },
): { targets: RemoteTarget[]; excluded: Exclusion[] } {
  const { projects, needs, safety } = query;
  const { remotes, unidentified, shared } = knownHosts(query.directory);
  const targets: RemoteTarget[] = [];
  const excluded: Exclusion[] = unidentified.map((label) => ({
    host: label || "unlabelled host",
    serverId: null,
    code: "offline",
    message: "the host has never connected, so it has no server id",
  }));

  for (const host of remotes) {
    const exclude = (code: ExclusionCode, message: string) =>
      excluded.push({ host: host.labels[0] ?? host.serverId, serverId: host.serverId, code, message });

    const unusable = unusableHost(host, shared);
    if (unusable) {
      exclude(...unusable);
      continue;
    }
    if (!safety.ok) {
      exclude("git-unsafe", safety.problems.map((problem) => problem.message).join("; "));
      continue;
    }

    const found = host.labels
      .map((label) => ({ label, entries: entriesFor(projects, safety.repo.repoKey, label) }))
      .filter((match) => match.entries.length > 0);
    const match = found[0];
    if (!match) {
      exclude("not-mapped", "the project map has no path for this repo on this host");
      continue;
    }
    const entry = match.entries[0]!;
    if (!match.entries.every((other) => sameEntry(entry, other))) {
      exclude("not-mapped", "the project map has conflicting entries for this repo on this host");
      continue;
    }
    if (!found.every((other) => other.entries.every((candidate) => sameEntry(entry, candidate)))) {
      exclude("ambiguous-label", "the host's labels lead to different project map entries");
      continue;
    }
    const lacking = missing(needs, entry);
    if (lacking.length > 0) {
      exclude("missing-tools", `missing tools: ${lacking.join(", ")}`);
      continue;
    }
    const path = toMappedPath(entry.path);
    if (!path) {
      exclude("not-mapped", "the mapped path is not a plain absolute path");
      continue;
    }
    const { runs, remedy } = safety.repo.paseoJson;
    if (runs !== null && !entry.allowScripts) {
      const setting = '"allowScripts": true in the project map entry of this host';
      exclude("scripts-not-allowed", `paseo.json at HEAD ${runs}; ${remedy ?? `to let it run there, set ${setting}`}`);
      continue;
    }
    targets.push({
      host: { serverId: host.serverId, label: match.label, isLocal: false },
      path,
      allowScripts: entry.allowScripts,
    });
  }
  return { targets, excluded };
}

/**
 * Null when the local host may take the request. The caller is already working in the repo
 * there, so the local host needs no map entry and no git check. When it has an entry for this
 * repo under an unshared label, that entry's tools must cover needs ("missing-tools").
 */
export function localExclusion(query: TargetQuery & { repoKey: string | null }): Exclusion | null {
  const { projects, needs, repoKey, directory } = query;
  if (repoKey === null) return null;
  const { selfLabels, shared } = knownHosts(directory);
  const entries = selfLabels
    .filter((label) => !shared(label))
    .flatMap((label) => entriesFor(projects, repoKey, label));
  // With conflicting entries, a tool counts only when every one of them lists it.
  const lacking = needs.filter((tool) => entries.some((entry) => !entry.tools.includes(tool)));
  if (lacking.length === 0) return null;
  return {
    host: directory.self.label || directory.self.serverId,
    serverId: directory.self.serverId,
    code: "missing-tools",
    message: `missing tools: ${lacking.join(", ")}`,
  };
}

/**
 * For the load panel: one target for each online remote host that has any mapped path under an
 * unshared label, whatever the repo.
 */
export function probeTargets(query: Pick<TargetQuery, "projects" | "directory">): RemoteTarget[] {
  const { projects } = query;
  const { remotes, shared } = knownHosts(query.directory);
  const keys = Object.keys(projects)
    .filter((key) => normalizeRemoteUrl(key) !== null)
    .sort();
  return remotes
    .filter((host) => host.online)
    .flatMap((host) => {
      for (const label of host.labels.filter((candidate) => !shared(candidate))) {
        for (const key of keys) {
          if (!Object.hasOwn(projects[key]!, label)) continue;
          const path = toMappedPath(projects[key]![label]!.path);
          if (path) return [{ host: { serverId: host.serverId, label, isLocal: false }, path }];
        }
      }
      return [];
    });
}
