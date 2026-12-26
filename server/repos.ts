// The repositories that are on this host and on a connected one, for the setup screen. Asks each
// daemon for its projects and reads the local checkouts' git config. No disk is scanned and no
// command runs on a remote host. Tests: tests/repos.test.ts
import { z } from "zod";
import { errorText } from "../shared/redact.ts";
import { repoUrl } from "../shared/repo-url.ts";
import type { FoundRepos, RepoSuggestion } from "../shared/rpc.ts";
import type { Deps, PaseoApi } from "../shared/types.ts";
import { findOriginKey } from "./git-safety.ts";
import { listHosts } from "./pick-host.ts";
import { bounded } from "./place.ts";
import { knownHosts, toMappedPath, unusableHost } from "./project-map.ts";

// A plugin request gets 30 s. Listing (10 s for the hosts and this host's projects, side by side),
// then the remote hosts side by side, then git, add up to less.
const LIST_LIMIT_MS = 10_000;
const GIT_LIMIT_MS = 5_000;
const GIT_AT_ONCE = 8;
export const MAX_SUGGESTIONS = 200;
/** So that one host cannot crowd out the others. */
export const MAX_PER_HOST = 100;
const MAX_REASON = 200;
/** Checking a list takes no break in which a deadline could pass, so a longer one is refused. */
export const MAX_PROJECTS = 10_000;

/** A remote host's answer is not trusted. An over-long string is refused, never cut short. */
const gitProject = z.object({
  projectKind: z.literal("git"),
  // A key with "#" is a directory inside a repository, which cannot be the mapped checkout.
  projectKey: z.string().startsWith("remote:").max(500).refine((key) => !key.includes("#")),
  projectRootPath: z.string().max(4096),
});

function gitProjects(listed: unknown): { key: string; path: string }[] {
  if (!Array.isArray(listed)) throw new Error("its list of projects is not a list");
  return listed.flatMap((entry) => {
    const project = gitProject.safeParse(entry);
    if (!project.success || toMappedPath(project.data.projectRootPath) === null) return [];
    // Characters that show nothing, or turn the text around, could make the screen show another path.
    if (/[\p{C}\p{Zl}\p{Zp}]/u.test(project.data.projectRootPath)) return [];
    return [{ key: project.data.projectKey, path: project.data.projectRootPath }];
  });
}

async function remoteProjects(deps: Pick<Deps, "paseo" | "clock">, serverId: string) {
  let opening: Promise<PaseoApi> | undefined;
  try {
    const listing = (async () => {
      opening = deps.paseo.hosts.client(serverId);
      return (await opening).projects.list();
    })();
    const { projects } = await bounded(deps.clock, listing, LIST_LIMIT_MS);
    if (Array.isArray(projects) && projects.length > MAX_PROJECTS) throw new Error("its list of projects is too long");
    // Named also when its path cannot be used: the host does not lack the repository then.
    const keys = new Set(Array.isArray(projects) ? projects.map((project) => project?.projectKey) : []);
    return { usable: gitProjects(projects), keys };
  } finally {
    // Also disposes a client that opens only after the limit.
    opening?.then((api) => api.dispose()).catch(() => {});
  }
}

function countBy<T>(items: readonly T[], key: (item: T) => string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return counts;
}

export async function findRepos(deps: Deps): Promise<FoundRepos> {
  const { clock, paseo } = deps;
  const over = new AbortController();
  try {
    const [directory, own] = await Promise.all([
      listHosts(clock, paseo, over.signal),
      bounded(clock, paseo.projects.list(), LIST_LIMIT_MS),
    ]);
    const local = new Map<string, string[]>();
    for (const { key, path } of gitProjects(own.projects)) local.set(key, [...(local.get(key) ?? []), path]);

    const { remotes, unidentified, shared } = knownHosts(directory);
    const skipped = unidentified.map((label) => ({
      host: label || "unlabelled host",
      reason: "the host has never connected",
    }));
    const answered = await Promise.all(
      remotes.map(async (host) => {
        const { serverId, labels } = host;
        const name = labels[0] ?? serverId;
        const skip = (reason: string) => {
          // A reason can carry what the remote daemon said, such as its version.
          // Format characters go first: a zero-width one inside a word would hide a secret's name.
          const clean = reason.replace(/\p{Cf}/gu, "").replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ");
          skipped.push({ host: name, reason: errorText(clean).slice(0, MAX_REASON) });
          return [];
        };
        const unusable = unusableHost(host, shared);
        if (unusable) return skip(unusable[1]);
        if (labels.length === 0) return skip("the host has no label");
        try {
          const { usable, keys } = await remoteProjects(deps, serverId);
          const absent = [...local.keys()].filter((key) => !keys.has(key)).map((key) => key.slice("remote:".length));
          return [{ serverId, labels, name, absent, projects: usable.filter(({ key }) => local.has(key)) }];
        } catch (error) {
          return skip(`could not be read: ${errorText(error)}`);
        }
      }),
    );
    const hosts = answered.flat();

    // The key to store comes from the local checkout, never from what a remote host said.
    const keys = new Map<string, string>();
    const queue = [...new Set(hosts.flatMap((host) => host.projects.flatMap(({ key }) => local.get(key)!)))];
    let unread = false;
    const readers = Array.from({ length: GIT_AT_ONCE }, async () => {
      for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
        try {
          const repoKey = await findOriginKey(deps, path, over.signal);
          if (repoKey !== null) keys.set(path, repoKey);
        } catch {
          unread = true;
        }
      }
    });
    await bounded(clock, Promise.all(readers), GIT_LIMIT_MS).catch(() => {
      unread = true;
    });
    if (unread) skipped.push({ host: "this host", reason: "not every checkout could be read" });

    const suggestions: RepoSuggestion[] = [];
    for (const { serverId, labels, name, projects } of hosts) {
      const found = new Map<string, Omit<RepoSuggestion, "clear">>();
      for (const { key, path } of projects) {
        for (const checkout of local.get(key)!) {
          const repoKey = keys.get(checkout);
          const url = repoKey === undefined ? null : repoUrl(repoKey);
          if (url !== null) found.set(JSON.stringify([url, path]), { url, path, serverId, labels });
        }
      }
      if (found.size > MAX_PER_HOST) {
        skipped.push({ host: name, reason: `only ${MAX_PER_HOST} of its repositories are listed` });
      }
      // Judged before the list is cut, which could hide the other checkout.
      const all = [...found.values()];
      const urls = countBy(all, ({ url }) => url);
      const paths = countBy(all, ({ path }) => path);
      const judged = all.map((one) => ({ ...one, clear: urls.get(one.url) === 1 && paths.get(one.path) === 1 }));
      suggestions.push(...judged.slice(0, MAX_PER_HOST));
    }
    if (suggestions.length > MAX_SUGGESTIONS) {
      skipped.push({ host: "all hosts", reason: `only ${MAX_SUGGESTIONS} suggestions are listed` });
    }
    const missing = hosts
      .filter(({ absent }) => absent.length > 0)
      .map(({ name, serverId, absent }) => ({
        host: name,
        serverId,
        repos: absent.sort().slice(0, MAX_PER_HOST),
        more: Math.max(0, absent.length - MAX_PER_HOST),
      }));
    return { ok: true, suggestions: suggestions.slice(0, MAX_SUGGESTIONS), skipped, missing };
  } catch (error) {
    return { ok: false, error: errorText(error).slice(0, MAX_REASON) };
  } finally {
    over.abort();
  }
}
