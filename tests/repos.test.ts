// The setup screen's repository search against fake daemons: the real host rules, key lookup and
// deadlines, with only the daemon API and git replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { findRepos, MAX_PER_HOST, MAX_PROJECTS, MAX_SUGGESTIONS } from "../server/repos.ts";
import { repoUrl } from "../shared/repo-url.ts";
import { findReposRpc } from "../shared/rpc.ts";
import type { Deps, PaseoApi } from "../shared/types.ts";
import { controlledClock } from "./clock.ts";

const KEY = "remote:example.com/owner/repo";
const URL_KEY = "https://example.com/owner/repo";
const ORIGIN = "git@example.com:owner/repo.git";

const project = (path: string, more: object = {}) => ({
  projectKey: KEY,
  projectRootPath: path,
  projectKind: "git",
  ...more,
});

interface Host {
  serverId: string | null;
  label: string | null;
  status?: string;
  version?: string;
  /** What projects.list() answers with. "hang" never answers. */
  projects?: unknown;
  /** The connection opens only when open() is called. */
  late?: boolean;
  fails?: string;
}

interface Options {
  local?: unknown;
  hosts?: Host[];
  /** Origin URL by local checkout. Null: not a repository. "hang": git never answers. */
  origins?: Record<string, string | null>;
  hang?: "hosts" | "local";
}

const never = () => new Promise<never>(() => {});

function harness(options: Options = {}) {
  const hosts = options.hosts ?? [{ serverId: "srv-build", label: "build", projects: [project("/srv/build/repo")] }];
  const origins = options.origins ?? { "/srv/here/repo": ORIGIN };
  const clients = { opened: [] as string[], disposed: [] as string[] };
  const asked: string[] = [];
  const signals: AbortSignal[] = [];
  const late: (() => void)[] = [];
  const clock = controlledClock();

  const api = (host: Host) => ({
    dispose: async () => void clients.disposed.push(host.serverId!),
    projects: { list: async () => (host.projects === "hang" ? never() : { projects: host.projects ?? [] }) },
  });
  const paseo = {
    hosts: {
      list: async () =>
        options.hang === "hosts"
          ? never()
          : {
              self: { serverId: "srv-local", label: "here" },
              hosts: hosts.map((host) => ({
                registrationId: `reg-${host.serverId}`,
                status: "online",
                version: "0.22.1",
                ...host,
              })),
            },
      client: async (serverId: string) => {
        const host = hosts.find((each) => each.serverId === serverId)!;
        if (host.fails) throw new Error(host.fails);
        clients.opened.push(serverId);
        if (host.late) return new Promise((resolve) => late.push(() => resolve(api(host))));
        return api(host);
      },
    },
    projects: {
      list: async () =>
        options.hang === "local" ? never() : { projects: options.local ?? [project("/srv/here/repo")] },
    },
  } as unknown as PaseoApi;

  const run: Deps["run"] = async (command, args, more) => {
    assert.equal(command, "git");
    const cwd = more!.cwd!;
    asked.push(cwd);
    signals.push(more!.signal!);
    const origin = origins[cwd];
    if (origin === "hang") return never();
    const line = args.slice(args.indexOf("--no-optional-locks") + 1).join(" ");
    const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
    if (origin == null) return { exitCode: 128, stdout: "", stderr: "" };
    if (line === "rev-parse --is-inside-work-tree") return ok("true\n");
    if (line === "symbolic-ref -q HEAD") return ok("refs/heads/main\n");
    if (line.endsWith("remote.origin.url")) return ok(`${origin}\0`);
    return { exitCode: 1, stdout: "", stderr: "" };
  };
  return { deps: { paseo, clock, run }, clock, clients, asked, signals, open: () => late.forEach((go) => go()) };
}

async function find(options: Options = {}) {
  const h = harness(options);
  const start = h.clock.now();
  const result = await findRepos(h.deps);
  const ms = h.clock.now() - start;
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(ms < 30_000, `took ${ms} ms`);
  findReposRpc.output.parse(result);
  return { h, result };
}

async function found(options: Options = {}) {
  const { h, result } = await find(options);
  assert.ok(result.ok, result.ok ? "" : result.error);
  // Every connection that opened was closed.
  assert.deepEqual([...h.clients.disposed].sort(), [...h.clients.opened].sort());
  const reasons = Object.fromEntries(result.skipped.map(({ host, reason }) => [host, reason]));
  return { h, suggestions: result.suggestions, reasons, missing: result.missing };
}

test("a repository on this host and a connected one is suggested under the local origin's key", async () => {
  const { suggestions, reasons } = await found();

  assert.deepEqual(suggestions, [{ url: URL_KEY, path: "/srv/build/repo", serverId: "srv-build", labels: ["build"], clear: true }]);
  assert.deepEqual(reasons, {});
});

test("a repository that no connected host has is not looked at", async () => {
  const other = project("/srv/build/other", { projectKey: "remote:example.com/owner/other" });
  const { h, suggestions } = await found({ hosts: [{ serverId: "srv-build", label: "build", projects: [other] }] });

  assert.deepEqual(suggestions, []);
  assert.deepEqual(h.asked, []);
});

test("a local checkout with no repository key gives no suggestion", async () => {
  for (const origin of [null, "/srv/bare/repo.git"]) {
    const { suggestions } = await found({ origins: { "/srv/here/repo": origin } });
    assert.deepEqual(suggestions, [], String(origin));
  }
});

test("a project without a remote project key matches nothing, though the other side has the same", async () => {
  for (const projectKey of [undefined, "/srv/same/place"]) {
    const { suggestions } = await found({
      local: [project("/srv/here/repo", { projectKey })],
      hosts: [{ serverId: "srv-build", label: "build", projects: [project("/srv/build/repo", { projectKey })] }],
    });
    assert.deepEqual(suggestions, [], String(projectKey));
  }
});

test("a directory inside a repository is not a checkout of it", async () => {
  const projectKey = `${KEY}#subdir:pkg/web`;
  const { suggestions } = await found({
    local: [project("/srv/here/repo", { projectKey })],
    hosts: [{ serverId: "srv-build", label: "build", projects: [project("/srv/build/repo/pkg/web", { projectKey })] }],
  });
  assert.deepEqual(suggestions, []);
});

test("a path with characters that do not show is not suggested", async () => {
  const projects = ["/srv/a\u2028Already added.", "/srv/\u202Eb", "/srv/\u001bc", "/srv/\u00e9"].map((path) => project(path));
  const { suggestions } = await found({ hosts: [{ serverId: "srv-build", label: "build", projects }] });
  assert.deepEqual(suggestions.map(({ path }) => path), ["/srv/\u00e9"]);
});

test("a checkout where git fails is said to be unread", async () => {
  const h = harness();
  h.deps.run = async () => Promise.reject(new Error("no git"));
  const result = await findRepos(h.deps);
  assert.ok(result.ok);
  assert.deepEqual(result.suggestions, []);
  assert.deepEqual(result.skipped, [{ host: "this host", reason: "not every checkout could be read" }]);
});

test("the key is the origin's, also on a branch that tracks another repository", async () => {
  const h = harness();
  const { run } = h.deps;
  h.deps.run = async (command, args, more) => {
    const answers: Record<string, string> = {
      "branch.main.remote": "upstream\0",
      "branch.main.merge": "refs/heads/main\0",
      "remote.upstream.url": "https://example.com/parent/repo\0",
    };
    const stdout = answers[args.at(-1)!];
    return stdout ? { exitCode: 0, stdout, stderr: "" } : run(command, args, more);
  };
  const result = await findRepos(h.deps);
  assert.deepEqual(result.ok && result.suggestions.map(({ url }) => url), [URL_KEY]);
});

test("the stored key turns back into exactly the local repository key", async () => {
  assert.equal(repoUrl("example.com/owner/repo"), URL_KEY);
  assert.equal(repoUrl("example.com//srv/git/repo"), "ssh://example.com//srv/git/repo");
  assert.equal(repoUrl("example.com:2222/owner/repo"), "https://example.com:2222/owner/repo");
  // https drops its default port, so this key cannot be written that way.
  assert.equal(repoUrl("example.com:443/~/owner/repo"), null);
  assert.equal(repoUrl("example.com/owner/repo.git"), null);

  const absolute = await found({ origins: { "/srv/here/repo": "ssh://git@example.com/srv/git/repo.git" } });
  assert.equal(absolute.suggestions[0]!.url, "ssh://example.com//srv/git/repo");
  const lost = await found({ origins: { "/srv/here/repo": "ssh://example.com:443/~/owner/repo" } });
  assert.deepEqual(lost.suggestions, []);
});

test("every project of one repository on a host is offered, each once", async () => {
  const projects = [project("/srv/a"), project("/srv/b"), project("/srv/a")];
  const { suggestions } = await found({ hosts: [{ serverId: "srv-build", label: "build", projects }] });

  assert.deepEqual(suggestions.map((each) => each.path), ["/srv/a", "/srv/b"]);
});

test("what a remote host answers is checked entry by entry", async () => {
  // Also on this host, so that only its length keeps it out.
  const longKey = `${KEY}${"x".repeat(600)}`;
  const projects = [
    null,
    7,
    "text",
    project("relative/path"),
    project("/srv/../etc"),
    project("/srv/new\nline"),
    project(`/srv/${"x".repeat(5000)}`),
    project("/srv/long-key", { projectKey: longKey }),
    project("/srv/number-key", { projectKey: 7 }),
    project("/srv/not-git", { projectKind: "directory" }),
    project(7 as unknown as string),
    project("/srv/good"),
  ];
  const { suggestions } = await found({
    local: [project("/srv/here/repo"), project("/srv/here/repo", { projectKey: longKey })],
    hosts: [{ serverId: "srv-build", label: "build", projects }],
  });

  assert.deepEqual(suggestions.map((each) => each.path), ["/srv/good"]);
});

test("a host whose list is not a list is named and does not stop the others", async () => {
  const { suggestions, reasons } = await found({
    hosts: [
      { serverId: "srv-odd", label: "odd", projects: { length: 1 } },
      { serverId: "srv-build", label: "build", projects: [project("/srv/good")] },
    ],
  });

  assert.equal(suggestions.length, 1);
  assert.match(reasons.odd!, /not a list/);
});

test("too many results are cut, for one host and in all, and both are said", async () => {
  const flood = (id: string) => ({
    serverId: `srv-${id}`,
    label: id,
    projects: Array.from({ length: 5000 }, (_, i) => project(`/srv/${id}/${i}`)),
  });
  const one = await found({ hosts: [flood("a"), { serverId: "srv-b", label: "b", projects: [project("/srv/b")] }] });
  assert.equal(one.suggestions.length, MAX_PER_HOST + 1);
  assert.match(one.reasons.a!, /only 100/);

  const all = await found({ hosts: [flood("a"), flood("b"), flood("c")] });
  assert.equal(all.suggestions.length, MAX_SUGGESTIONS);
  assert.match(all.reasons["all hosts"]!, /only 200/);
});

test("a list too long to check is refused whole", async () => {
  const projects = Array.from({ length: MAX_PROJECTS + 1 }, () => project("/srv/a"));
  const { suggestions, reasons } = await found({ hosts: [{ serverId: "srv-build", label: "build", projects }] });

  assert.deepEqual(suggestions, []);
  assert.match(reasons.build!, /too long/);
});

test("a reason that repeats what a remote daemon said is kept short", async () => {
  const version = `0.1.0 ${"x ".repeat(5000)}`;
  const { reasons } = await found({ hosts: [{ serverId: "srv-old", label: "old", version }] });

  assert.match(reasons.old!, /Paseo daemon is 0\.1\.0/);
  assert.equal(reasons.old!.length, 200);
});

test("a reason shows no secret and no characters that turn the text around", async () => {
  const of = async (version: string) =>
    (await found({ hosts: [{ serverId: "srv-old", label: "old", version }] })).reasons.old!;
  assert.match(await of("0.1.0-\u202Epass\u200Bword=hunter2\nx"), /0\.1\.0-password=\[redacted\] x/);
  assert.doesNotMatch(await of(`0.1.0 password="hunter2 ${"x ".repeat(3000)}"`), /hunter2/);
  assert.doesNotMatch(await of(`0.1.0 https://me:hunter2${"x".repeat(5000)}@h`), /hunter2/);
});

test("hosts that may not take work are skipped with a reason, and not connected to", async () => {
  const projects = [project("/srv/build/repo")];
  const { h, suggestions, reasons } = await found({
    hosts: [
      { serverId: "srv-off", label: "off", status: "offline", projects },
      { serverId: "srv-old", label: "old", version: "0.21.9", projects },
      { serverId: "srv-bare", label: null, projects },
      { serverId: "srv-one", label: "twin", projects },
      { serverId: "srv-two", label: "twin", projects },
      { serverId: "srv-self-name", label: "here", projects },
      { serverId: null, label: "new", projects },
      { serverId: "srv-local", label: "here", projects },
    ],
  });

  assert.deepEqual(suggestions, []);
  assert.deepEqual(h.clients.opened, []);
  assert.match(reasons.off!, /offline/);
  assert.match(reasons.old!, /0\.22 or later/);
  assert.match(reasons["srv-bare"]!, /no label/);
  assert.match(reasons.twin!, /more than one host/);
  assert.match(reasons.here!, /more than one host/);
  assert.match(reasons.new!, /never connected/);
});

test("a host that does not answer is left behind, and a connection that opens late is closed", async () => {
  const good = { serverId: "srv-build", label: "build", projects: [project("/srv/build/repo")] };
  const h = harness({
    hosts: [
      { serverId: "srv-late", label: "late", late: true },
      { serverId: "srv-mute", label: "mute", projects: "hang" },
      good,
    ],
  });
  const start = h.clock.now();
  const result = await findRepos(h.deps);

  assert.ok(h.clock.now() - start < 30_000);
  assert.ok(result.ok);
  assert.deepEqual(result.suggestions.map((each) => each.serverId), ["srv-build"]);
  for (const name of ["late", "mute"]) {
    assert.match(result.skipped.find((each) => each.host === name)!.reason, /could not be read: no answer/);
  }
  assert.deepEqual([...h.clients.disposed].sort(), ["srv-build", "srv-mute"]);
  h.open();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...h.clients.disposed].sort(), ["srv-build", "srv-late", "srv-mute"]);
});

test("a connection error is redacted and kept short", async () => {
  const fails = `cannot open tcp://build:6767?password=hunter2 ${"x".repeat(2000)}`;
  const { reasons } = await found({ hosts: [{ serverId: "srv-build", label: "build", fails }] });

  assert.match(reasons.build!, /redacted/);
  assert.doesNotMatch(reasons.build!, /hunter2/);
  assert.ok(reasons.build!.length < 250);
});

test("a checkout where git does not answer is given up on, and the others are listed", async () => {
  const stuck = { projectKey: "remote:example.com/owner/stuck" };
  const { h, suggestions, reasons } = await found({
    local: [project("/srv/here/stuck", stuck), project("/srv/here/repo")],
    hosts: [
      {
        serverId: "srv-build",
        label: "build",
        projects: [project("/srv/build/stuck", stuck), project("/srv/build/repo")],
      },
    ],
    origins: { "/srv/here/stuck": "hang", "/srv/here/repo": ORIGIN },
  });

  assert.deepEqual(suggestions.map((each) => each.path), ["/srv/build/repo"]);
  assert.match(reasons["this host"]!, /not every checkout/);
  assert.ok(h.signals.every((signal) => signal.aborted));
});

test("a daemon that answers nothing ends the search with an error", async () => {
  for (const hang of ["hosts", "local"] as const) {
    const { result } = await find({ hang });
    assert.ok(!result.ok, hang);
    assert.match(result.error, /no answer|listing the hosts failed/);
  }
});

test("what a host lacks is named by this host, and a host that failed is not said to lack anything", async () => {
  const at = (name: string) => project(`/srv/here/${name}`, { projectKey: `remote:example.com/owner/${name}` });
  const local = [at("repo"), at("zeta"), at("alpha"), project("/srv/here/plain", { projectKey: "/srv/here/plain" })];
  const { missing } = await found({
    local,
    hosts: [
      { serverId: "srv-build", label: "build", projects: [project("/srv/build/repo")] },
      { serverId: "srv-full", label: "full", projects: local },
      { serverId: "srv-bad", label: "bad", fails: "refused" },
    ],
  });
  assert.deepEqual(missing, [
    { host: "build", serverId: "srv-build", repos: ["example.com/owner/alpha", "example.com/owner/zeta"], more: 0 },
  ]);
});

test("a long list of what a host lacks is cut, and says how many more", async () => {
  const local = Array.from({ length: MAX_PER_HOST + 7 }, (_, i) =>
    project(`/srv/here/${i}`, { projectKey: `remote:example.com/owner/${i}` }));
  const { missing } = await found({ local, hosts: [{ serverId: "srv-build", label: "build", projects: [] }] });
  assert.deepEqual([missing[0]!.repos.length, missing[0]!.more], [MAX_PER_HOST, 7]);
});

test("a second checkout past the end of the list still makes the first one a choice", async () => {
  const at = (path: string, name: string) => project(path, { projectKey: `remote:example.com/owner/${name}` });
  const names = Array.from({ length: MAX_PER_HOST }, (_, i) => String(i));
  const origins = Object.fromEntries(names.map((name) => [`/srv/here/${name}`, `git@example.com:owner/${name}.git`]));
  const { suggestions } = await found({
    local: names.map((name) => at(`/srv/here/${name}`, name)),
    origins,
    hosts: [{ serverId: "srv-build", label: "build", projects: [...names.map((name) => at(`/r/${name}`, name)), at("/r/0-too", "0")] }],
  });
  assert.equal(suggestions.length, MAX_PER_HOST);
  assert.deepEqual(suggestions.filter(({ clear }) => !clear).map(({ path }) => path), ["/r/0"]);
});

test("one checkout found under two URLs needs a choice", async () => {
  const { suggestions } = await found({
    local: [project("/srv/here/a"), project("/srv/here/b")],
    origins: { "/srv/here/a": ORIGIN, "/srv/here/b": "git@example.com:/owner/repo.git" },
  });
  assert.deepEqual(suggestions.map(({ clear }) => clear), [false, false]);
});

test("a host that has the repository at a path that cannot be used does not lack it", async () => {
  const { missing } = await found({ hosts: [{ serverId: "srv-build", label: "build", projects: [project("C:\\src\\repo")] }] });
  assert.deepEqual(missing, []);
});
