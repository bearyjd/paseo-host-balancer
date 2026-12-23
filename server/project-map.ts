// Project map lookup and the only source of MappedPath. Owned by builder "place".
// Tests: tests/project-map.test.ts
import type {
  Exclusion,
  GitSafety,
  HostDirectory,
  ProjectMap,
  RemoteTarget,
} from "../shared/types.ts";

/**
 * One key for the scp-like, ssh:// and https:// forms of a remote, with or without ".git" or a
 * trailing slash: "example.com/owner/repo". Drops the scheme, user and password. Null when the
 * input is not a remote URL with a host, such as a local path.
 */
export function normalizeRemoteUrl(url: string): string | null {
  throw new Error("not implemented");
}

export interface TargetQuery {
  projects: ProjectMap;
  /** From hosts.list(). `self` is the local host and may not appear in `hosts`. */
  directory: HostDirectory;
  needs: readonly string[];
}

/**
 * The remote hosts that may take this repo, and why each other remote host may not. Never lists
 * the local host, even when it is also registered. Excludes, in this order: not online or no
 * serverId ("offline"); a label shared by more than one serverId, the local one included
 * ("ambiguous-label"); safety not ok ("git-unsafe", with the problems in the message); no entry
 * for this repo and label ("not-mapped"); a needed tool not listed ("missing-tools"). Two map
 * keys that normalise to one repo must not be resolved by guessing. Paths come only from
 * `projects`.
 */
export function selectRemoteTargets(
  query: TargetQuery & { safety: GitSafety },
): { targets: RemoteTarget[]; excluded: Exclusion[] } {
  throw new Error("not implemented");
}

/**
 * Null when the local host may take the request. The caller is already working in the repo
 * there, so the local host needs no map entry and no git check. When it has an entry for this
 * repo under an unshared label, that entry's tools must cover needs ("missing-tools").
 */
export function localExclusion(query: TargetQuery & { repoKey: string | null }): Exclusion | null {
  throw new Error("not implemented");
}

/**
 * For the load panel: one target for each online remote host that has any mapped path under an
 * unshared label, whatever the repo.
 */
export function probeTargets(query: Pick<TargetQuery, "projects" | "directory">): RemoteTarget[] {
  throw new Error("not implemented");
}
