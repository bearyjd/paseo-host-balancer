import assert from "node:assert/strict";
import { test } from "node:test";
import {
  localExclusion,
  normalizeRemoteUrl,
  probeTargets,
  selectRemoteTargets,
} from "../server/project-map.ts";
import type { GitSafety, HostDirectory, ProjectMap } from "../shared/types.ts";

const KEY = "example.com/owner/repo";
const URL_ = "git@example.com:owner/repo.git";

test("every form of one remote gives one key", () => {
  for (const url of [
    "git@example.com:owner/repo.git",
    "git@example.com:owner/repo",
    "example.com:owner/repo/",
    "https://example.com/owner/repo.git",
    "https://example.com:443/owner/repo/",
    "https://user:token@example.com/owner/repo.git",
    "https://example.com//owner//repo.git/",
    "git://example.com/owner/repo",
    `  ${KEY.replace("/", ":")}\n`,
  ]) {
    assert.equal(normalizeRemoteUrl(url), KEY, url);
  }
});

test("repos that differ keep different keys", () => {
  assert.equal(normalizeRemoteUrl("https://example.com/Owner/Repo"), "example.com/Owner/Repo");
  assert.equal(normalizeRemoteUrl("ssh://example.com:2222/owner/repo"), "example.com:2222//owner/repo");
});

test("what is not a remote URL with a host has no key", () => {
  for (const url of [
    "",
    "/srv/git/repo.git",
    "../repo.git",
    "./a:b",
    "file:///srv/git/repo.git",
    "file://example.com/repo.git",
    "C:\\repos\\repo",
    "c:/repos/repo",
    "ext::sh -c true",
    "ext::true",
    "owner/repo",
    "https://example.com",
    "https://example.com/",
    "https:///owner/repo",
    "ftp://example.com/owner/repo",
    "https://example.com/owner/../repo",
    "https://user:pa/ss@example.com/owner/repo",
    "https://user:12/34@example.com/owner/repo",
    "user:secret@example.com:owner/repo",
    "https://example.com/owner/repo?token=abc",
    "git@example.com:owner/re po",
  ]) {
    assert.equal(normalizeRemoteUrl(url), null, JSON.stringify(url));
  }
});

// ---------------------------------------------------------------------------------------------

function directory(
  hosts: { serverId: string | null; label: string | null; status?: string; version?: string | undefined }[],
  self = { serverId: "srv-local", label: "desk" },
): HostDirectory {
  return {
    self,
    hosts: hosts.map((host) => ({ status: "online", version: "0.22.1", ...host })),
  } as unknown as HostDirectory;
}

const REPO_AT_HEAD = {
  repoKey: KEY,
  branch: "main",
  head: "a".repeat(40),
  paseoJson: { present: false, runs: null as string | null },
};
const SAFE: GitSafety = { ok: true, repo: REPO_AT_HEAD };
const UNSAFE: GitSafety = {
  ok: false,
  repoKey: KEY,
  problems: [
    { code: "dirty", message: "the working tree has uncommitted changes" },
    { code: "not-pushed", message: "HEAD is not pushed" },
  ],
};

const projects: ProjectMap = {
  [URL_]: { tower: { path: "/srv/repo", tools: ["node", "docker"] } },
};
const tower = { serverId: "srv-1", label: "tower" };

const select = (
  hosts: Parameters<typeof directory>[0],
  extra: Partial<Parameters<typeof selectRemoteTargets>[0]> = {},
) =>
  selectRemoteTargets({ projects, directory: directory(hosts), needs: [], safety: SAFE, ...extra });

const codes = (result: ReturnType<typeof selectRemoteTargets>) => result.excluded.map((x) => x.code);

test("a mapped, online host is a target, with the path from the map", () => {
  assert.deepEqual(select([tower]), {
    targets: [{ host: { serverId: "srv-1", label: "tower", isLocal: false }, path: "/srv/repo", allowScripts: undefined }],
    excluded: [],
  });
});

test("the local host is never a remote target, even when registered", () => {
  const result = select([{ serverId: "srv-local", label: "tower" }]);
  assert.deepEqual(result, { targets: [], excluded: [] });
});

test("a daemon before 0.22, or one that reports no version, is not a target", () => {
  for (const version of ["0.21.5", "", undefined]) {
    assert.deepEqual(codes(select([{ ...tower, version }])), ["old-daemon"], String(version));
  }
  for (const version of ["0.22.0", "v0.22.1", "0.23.0-beta.1", "1.0.0"]) {
    assert.equal(select([{ ...tower, version }]).targets.length, 1, version);
  }
});

test("offline and never-connected hosts are named", () => {
  const result = select([
    { ...tower, status: "offline" },
    { serverId: null, label: "new" },
  ]);
  assert.deepEqual(result.targets, []);
  assert.deepEqual(
    result.excluded.map((x) => [x.host, x.serverId, x.code]),
    [
      ["new", null, "offline"],
      ["tower", "srv-1", "offline"],
    ],
  );
});

test("a label shared by two hosts is refused for both", () => {
  const result = select([tower, { serverId: "srv-2", label: "tower" }]);
  assert.deepEqual(result.targets, []);
  assert.deepEqual(codes(result), ["ambiguous-label", "ambiguous-label"]);
});

test("a label shared with the local host is refused", () => {
  const result = selectRemoteTargets({
    projects,
    directory: directory([tower], { serverId: "srv-local", label: "tower" }),
    needs: [],
    safety: SAFE,
  });
  assert.deepEqual(result.targets, []);
  assert.deepEqual(codes(result), ["ambiguous-label"]);
});

test("one host registered twice is one target", () => {
  const result = select([{ ...tower, status: "offline" }, tower]);
  assert.equal(result.targets.length, 1);
  assert.deepEqual(result.excluded, []);
});

test("unsafe git excludes the remote host and says why", () => {
  const result = select([tower], { safety: UNSAFE });
  assert.deepEqual(result.targets, []);
  assert.deepEqual(codes(result), ["git-unsafe"]);
  assert.match(result.excluded[0]!.message, /uncommitted changes; HEAD is not pushed/);
});

test("the first reason wins: offline, then label, then git", () => {
  const offline = select([{ ...tower, status: "offline" }], { safety: UNSAFE });
  assert.deepEqual(codes(offline), ["offline"]);
  const clash = select([tower, { serverId: "srv-2", label: "tower" }], { safety: UNSAFE });
  assert.deepEqual(codes(clash), ["ambiguous-label", "ambiguous-label"]);
});

test("a repo or host missing from the map is refused", () => {
  assert.deepEqual(codes(select([tower], { projects: {} })), ["not-mapped"]);
  assert.deepEqual(codes(select([{ serverId: "srv-9", label: "other" }])), ["not-mapped"]);
  assert.deepEqual(codes(select([{ serverId: "srv-9", label: null }])), ["not-mapped"]);
  // Object.prototype members are not map entries.
  assert.deepEqual(codes(select([{ serverId: "srv-9", label: "constructor" }])), ["not-mapped"]);
});

test("needed tools must all be listed", () => {
  assert.equal(select([tower], { needs: ["docker", "node"] }).targets.length, 1);
  const result = select([tower], { needs: ["node", "go"] });
  assert.deepEqual(codes(result), ["missing-tools"]);
  assert.match(result.excluded[0]!.message, /go/);
});

test("two keys for one repo are not resolved by guessing", () => {
  const conflicting: ProjectMap = {
    ...projects,
    "https://example.com/owner/repo": { tower: { path: "/srv/other", tools: [] } },
  };
  const result = select([tower], { projects: conflicting });
  assert.deepEqual(result.targets, []);
  assert.deepEqual(codes(result), ["not-mapped"]);
  assert.match(result.excluded[0]!.message, /conflicting/);
});

test("two keys that agree, or name different hosts, are fine", () => {
  const agreeing: ProjectMap = {
    ...projects,
    "https://example.com/owner/repo": {
      tower: { path: "/srv/repo", tools: ["docker", "node"] },
      shed: { path: "/srv/shed", tools: [] },
    },
  };
  const result = select([tower, { serverId: "srv-2", label: "shed" }], { projects: agreeing });
  assert.deepEqual(
    result.targets.map((target) => target.path),
    ["/srv/repo", "/srv/shed"],
  );
});

test("two labels of one host that lead to different entries are refused", () => {
  const both: ProjectMap = {
    [URL_]: { tower: { path: "/srv/a", tools: [] }, spare: { path: "/srv/b", tools: [] } },
  };
  const result = select([tower, { serverId: "srv-1", label: "spare" }], { projects: both });
  assert.deepEqual(codes(result), ["ambiguous-label"]);
});

test("a path that is not plain and absolute is never used", () => {
  for (const path of ["relative/repo", "/srv/../etc", "/srv/re\npo"]) {
    const bad: ProjectMap = { [URL_]: { tower: { path, tools: [] } } };
    assert.deepEqual(select([tower], { projects: bad }).targets, [], JSON.stringify(path));
    assert.deepEqual(probeTargets({ projects: bad, directory: directory([tower]) }), []);
  }
});

// ---------------------------------------------------------------------------------------------

const local = (needs: string[], map: ProjectMap, repoKey: string | null = KEY, hosts = [tower]) =>
  localExclusion({ projects: map, directory: directory(hosts), needs, repoKey });

const deskMap: ProjectMap = { [URL_]: { desk: { path: "/home/repo", tools: ["node"] } } };

test("the local host needs no map entry and no repo key", () => {
  assert.equal(local(["go"], {}), null);
  assert.equal(local(["go"], projects), null);
  assert.equal(local(["go"], deskMap, null), null);
  assert.equal(local(["node"], deskMap), null);
});

test("a local entry's tools must cover the needs", () => {
  const excluded = local(["node", "go"], deskMap);
  assert.equal(excluded?.code, "missing-tools");
  assert.equal(excluded?.serverId, "srv-local");
  assert.equal(excluded?.host, "desk");
});

test("an entry under a label another host also has is not the local host's", () => {
  assert.equal(local(["go"], deskMap, KEY, [{ serverId: "srv-2", label: "desk" }]), null);
});

test("with conflicting local entries a tool must be in all of them", () => {
  const two: ProjectMap = {
    ...deskMap,
    "https://example.com/owner/repo": { desk: { path: "/home/repo", tools: ["go"] } },
  };
  assert.equal(local(["node"], two)?.code, "missing-tools");
});

// ---------------------------------------------------------------------------------------------

test("the load panel probes each online remote host with a mapped path, whatever the repo", () => {
  const map: ProjectMap = {
    "https://example.com/z/last": { tower: { path: "/srv/z", tools: [] } },
    "https://example.com/a/first": {
      tower: { path: "/srv/a", tools: [] },
      shed: { path: "/srv/shed", tools: [] },
      desk: { path: "/home/a", tools: [] },
      twin: { path: "/srv/twin", tools: [] },
    },
  };
  const hosts = directory([
    tower,
    { serverId: "srv-local", label: "desk" },
    { serverId: "srv-2", label: "shed", status: "offline" },
    { serverId: "srv-3", label: "twin" },
    { serverId: "srv-4", label: "twin" },
    { serverId: "srv-5", label: "unmapped" },
  ]);
  assert.deepEqual(probeTargets({ projects: map, directory: hosts }), [
    { host: { serverId: "srv-1", label: "tower", isLocal: false }, path: "/srv/a" },
  ]);
});

test("an scp-like absolute path and a relative one have different keys", () => {
  assert.equal(normalizeRemoteUrl("git@example.com:/owner/repo.git"), "example.com//owner/repo");
  assert.equal(normalizeRemoteUrl("example.com://owner/repo/"), null);
  assert.equal(normalizeRemoteUrl("git@example.com://owner/repo/"), "example.com//owner/repo");
  assert.equal(normalizeRemoteUrl("git@example.com:owner/repo.git"), KEY);
});

test("ssh:// is the absolute path that host:/path is, and neither is the relative one", () => {
  for (const url of [
    "ssh://git@example.com/owner/repo.git",
    "ssh://git@EXAMPLE.com:22/owner/repo",
    "git+ssh://example.com/owner/repo",
    "ssh+git://example.com/owner/repo",
    "example.com:/owner/repo",
  ]) {
    assert.equal(normalizeRemoteUrl(url), "example.com//owner/repo", url);
  }
  // A home directory is not an absolute path, over either form.
  assert.equal(normalizeRemoteUrl("ssh://example.com/~/repo"), "example.com/~/repo");
  assert.equal(normalizeRemoteUrl("example.com:~/repo"), "example.com/~/repo");
});

const RUNS: GitSafety = {
  ok: true,
  repo: { ...REPO_AT_HEAD, paseoJson: { present: true, runs: "sets worktree.setup" } },
};
const selectFor = (map: ProjectMap, safety: GitSafety) =>
  selectRemoteTargets({ projects: map, directory: directory([tower]), needs: [], safety });

test("a paseo.json that would run something needs allowScripts for that host", () => {
  const refused = selectFor(projects, RUNS);
  assert.deepEqual(refused.targets, []);
  assert.equal(refused.excluded[0]!.code, "scripts-not-allowed");
  assert.match(refused.excluded[0]!.message, /sets worktree\.setup.*"allowScripts": true/);

  const allowed = { [URL_]: { tower: { path: "/srv/repo", tools: [], allowScripts: true } } };
  assert.equal(selectFor(allowed, RUNS).targets[0]!.allowScripts, true);
  const denied = { [URL_]: { tower: { path: "/srv/repo", tools: [], allowScripts: false } } };
  assert.equal(selectFor(denied, RUNS).excluded[0]!.code, "scripts-not-allowed");
  assert.equal(selectFor(denied, SAFE).targets.length, 1);
});

test("two entries that disagree on allowScripts are not guessed between", () => {
  const entry = { path: "/srv/repo", tools: [] };
  const both = {
    [URL_]: { tower: { ...entry, allowScripts: true } },
    ["https://example.com/owner/repo"]: { tower: entry },
  };
  for (const safety of [SAFE, RUNS]) {
    const { targets, excluded } = selectFor(both, safety);
    assert.deepEqual(targets, []);
    assert.match(excluded[0]!.message, /conflicting/);
  }
});

test("a remedy other than allowing scripts replaces that advice", () => {
  const paseoJson = { present: true, runs: "cannot be checked", remedy: "update git" };
  const old: GitSafety = { ok: true, repo: { ...REPO_AT_HEAD, paseoJson } };
  const [excluded] = selectFor(projects, old).excluded;
  assert.match(excluded!.message, /cannot be checked; update git$/);
  assert.doesNotMatch(excluded!.message, /allowScripts/);
});
