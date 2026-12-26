// The changes the setup screen makes to the stored settings. Each keeps everything it was not
// asked to change. Imported by the app. Tests: tests/map-edit.test.ts
import { normalizeRemoteUrl } from "./repo-url.ts";
import type { BalancerSettings, ProjectHost, ProjectMap } from "./types.ts";

export type Edit = { ok: true; values: BalancerSettings } | { ok: false; error: string };

const refused = (error: string): Edit => ({ ok: false, error });

/** The map keys that name url's repository. A key that is no repository URL matches only itself. */
function keysFor(projects: ProjectMap, url: string): string[] {
  const repo = normalizeRemoteUrl(url);
  return Object.keys(projects).filter((key) => key === url || (repo !== null && normalizeRemoteUrl(key) === repo));
}

/** The checkouts that a host, known by these labels, already has in the map for url's repository. */
export function mappedPaths(projects: ProjectMap, url: string, labels: readonly string[]): string[] {
  return keysFor(projects, url).flatMap((key) =>
    labels.filter((label) => Object.hasOwn(projects[key]!, label)).map((label) => projects[key]![label]!.path),
  );
}

export function mapEntries(projects: ProjectMap): (ProjectHost & { url: string; label: string })[] {
  return Object.keys(projects).flatMap((url) =>
    Object.keys(projects[url]!).map((label) => ({ ...projects[url]![label]!, url, label })),
  );
}

/** Adds under the first label. Never replaces, and never sets allowScripts. */
export function addEntry(
  values: BalancerSettings,
  add: { url: string; labels: readonly string[]; path: string },
): Edit {
  const { url, labels, path } = add;
  const [label] = labels;
  if (label === undefined) return refused("the host has no label");
  // The settings schema drops this key, so the save would succeed without the entry.
  if (label === "__proto__") return refused('a host labelled "__proto__" cannot be in the map');
  if (normalizeRemoteUrl(url) === null) return refused("this is not a repository URL");
  if (mappedPaths(values.projects, url, labels).length > 0) {
    return refused("this host already has an entry for this repository; remove it first");
  }
  const key = keysFor(values.projects, url)[0] ?? url;
  // key is a repository URL, so it cannot name a member every object has.
  const projects = { ...values.projects, [key]: { ...values.projects[key], [label]: { path, tools: [] } } };
  return { ok: true, values: { ...values, projects } };
}

interface Found {
  url: string;
  labels: readonly string[];
  path: string;
  serverId: string;
}

/**
 * The suggestions that need no choice: the host has no entry for the repository yet, and only one
 * checkout of it was found there.
 */
export function clearSuggestions<T extends Found>(projects: ProjectMap, found: readonly T[]): T[] {
  const repoOn = ({ url, serverId }: Found) => JSON.stringify([serverId, normalizeRemoteUrl(url) ?? url]);
  const checkouts = new Map<string, Set<string>>();
  for (const one of found) checkouts.set(repoOn(one), (checkouts.get(repoOn(one)) ?? new Set()).add(one.path));
  const taken = new Set<string>();
  return found.filter((one) => {
    const repo = repoOn(one);
    if (taken.has(repo) || checkouts.get(repo)!.size > 1) return false;
    if (mappedPaths(projects, one.url, one.labels).length > 0) return false;
    taken.add(repo);
    return true;
  });
}

/** Adds every suggestion that needs no choice, in one change. All or nothing. */
export function addAll(values: BalancerSettings, found: readonly Found[]): Edit {
  const clear = clearSuggestions(values.projects, found);
  if (clear.length === 0) return refused("nothing is left to add");
  let edited: Edit = { ok: true, values };
  for (const one of clear) {
    if (edited.ok) edited = addEntry(edited.values, one);
  }
  return edited;
}

/** Removes the one entry stored under exactly this key and label. */
export function removeEntry(values: BalancerSettings, key: string, label: string): Edit {
  const projects = { ...values.projects };
  if (!Object.hasOwn(projects, key) || !Object.hasOwn(projects[key]!, label)) return refused("the map has no such entry");
  const { [label]: _removed, ...others } = projects[key]!;
  if (Object.keys(others).length > 0) projects[key] = others;
  else delete projects[key];
  return { ok: true, values: { ...values, projects } };
}

export const setAutomatic = (values: BalancerSettings, automatic: boolean): Edit => ({
  ok: true,
  values: { ...values, automatic },
});
