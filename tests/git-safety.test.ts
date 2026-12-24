// Real temporary repositories. The remote is a local bare repository reached through a
// repo-local url.insteadOf, so ls-remote is real and the URL still has a key. No network.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkGitSafety } from "../server/git-safety.ts";
import { whatRuns } from "../server/paseo-config.ts";
import { runCommand } from "../server/system.ts";
import type { CommandOptions, CommandRunner, GitSafety } from "../shared/types.ts";

// Keep the developer's own git config and environment out of the fixtures and the checks.
for (const name of Object.keys(process.env)) if (name.startsWith("GIT_")) delete process.env[name];
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
});

const HTTPS = "https://example.com/owner/repo.git";
const KEY = "example.com/owner/repo";
const NO_CONFIG = { present: false, runs: null };
const roots: string[] = [];
after(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function tempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "hb-git-"));
  roots.push(root);
  return root;
}

function commit(cwd: string, file: string, text: string): string {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", `change ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

/** A work tree on main, pushed to a bare remote that it knows by the URL `url`. */
function fixture(url = HTTPS) {
  const root = tempDir();
  const bare = join(root, "remote.git");
  const work = join(root, "work");
  git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "init", "-q", "-b", "main", work);
  git(work, "remote", "add", "origin", url);
  git(work, "config", `url.${bare}.insteadOf`, url);
  const head = commit(work, "file.txt", "one\n");
  git(work, "push", "-q", "-u", "origin", "main");
  return { root, bare, work, head };
}

const check = (cwd: string, run: CommandRunner = runCommand) =>
  checkGitSafety({ run }, cwd, new AbortController().signal);

function codes(safety: GitSafety): string[] {
  assert.equal(safety.ok, false, "expected a refusal");
  return safety.ok ? [] : safety.problems.map((problem) => problem.code);
}

test("a clean, pushed branch is safe", async () => {
  const { work, head } = fixture();
  assert.deepEqual(await check(work), { ok: true, repo: { repoKey: KEY, branch: "main", head, paseoJson: NO_CONFIG } });
});

test("scp-like and https forms of one remote give one key, and ssh:// is the absolute path", async () => {
  for (const [url, key] of [
    ["git@example.com:owner/repo.git", KEY],
    ["ssh://git@example.com/owner/repo", "example.com//owner/repo"],
    [HTTPS, KEY],
  ] as const) {
    const safety = await check(fixture(url).work);
    assert.equal(safety.ok && safety.repo.repoKey, key, url);
  }
});

test("a branch with a slash and a dot, tracking another name, reports the remote's name", async () => {
  const { work, head } = fixture();
  git(work, "checkout", "-q", "-b", "feat/v1.0");
  git(work, "push", "-q", "-u", "origin", "feat/v1.0:team/v1.0");
  const safety = await check(work);
  assert.deepEqual(safety, { ok: true, repo: { repoKey: KEY, branch: "team/v1.0", head, paseoJson: NO_CONFIG } });
});

test("a dirty tree is refused: modified, staged and deleted", async () => {
  const changes: [string, (work: string) => void][] = [
    ["modified", (work) => writeFileSync(join(work, "file.txt"), "two\n")],
    [
      "staged",
      (work) => {
        writeFileSync(join(work, "new.txt"), "new\n");
        git(work, "add", "new.txt");
      },
    ],
    ["deleted", (work) => rmSync(join(work, "file.txt"))],
  ];
  for (const [name, change] of changes) {
    const { work } = fixture();
    change(work);
    assert.deepEqual(codes(await check(work)), ["dirty"], name);
  }
});

test("untracked files are refused, even when config hides them", async () => {
  const { work } = fixture();
  git(work, "config", "status.showUntrackedFiles", "no");
  writeFileSync(join(work, "extra.txt"), "x\n");
  assert.deepEqual(codes(await check(work)), ["untracked"]);
});

test("a change elsewhere in the repo is seen from a subdirectory", async () => {
  const { work } = fixture();
  mkdirSync(join(work, "sub"));
  writeFileSync(join(work, "file.txt"), "two\n");
  assert.deepEqual(codes(await check(join(work, "sub"))), ["dirty"]);
});

test("ignored files do not count", async () => {
  const { work } = fixture();
  writeFileSync(join(work, ".git", "info", "exclude"), "cache.bin\n");
  writeFileSync(join(work, "cache.bin"), "x\n");
  assert.equal((await check(work)).ok, true);
});

test("a change inside a submodule counts, even when config ignores it", async () => {
  const { work, root } = fixture();
  const library = join(root, "library");
  git(root, "init", "-q", "-b", "main", library);
  commit(library, "lib.txt", "lib\n");
  git(work, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
  git(work, "commit", "-q", "-m", "add submodule");
  git(work, "push", "-q");
  git(work, "config", "submodule.lib.ignore", "all");
  assert.equal((await check(work)).ok, true);
  writeFileSync(join(work, "lib", "lib.txt"), "changed\n");
  assert.deepEqual(codes(await check(work)), ["dirty"]);
});

test("an unpushed commit is refused", async () => {
  const { work } = fixture();
  commit(work, "file.txt", "two\n");
  assert.deepEqual(codes(await check(work)), ["not-pushed"]);
});

test("a detached HEAD is refused, even at the pushed commit", async () => {
  const { work } = fixture();
  git(work, "checkout", "-q", "--detach");
  const safety = await check(work);
  assert.deepEqual(codes(safety), ["detached-head"]);
  assert.equal(!safety.ok && safety.repoKey, KEY);
});

/** Someone else pushes a commit to main, on top of what is there. Returns it. */
function othersPush({ root, bare }: { root: string; bare: string }, ...push: string[]): string {
  const other = join(root, "other");
  git(root, "clone", "-q", bare, other);
  if (push.length > 0) git(other, "commit", "-q", "--amend", "-m", "rewritten");
  const theirs = commit(other, "file.txt", "theirs\n");
  git(other, "push", "-q", ...push);
  return theirs;
}

test("a pushed commit is safe after someone else pushed, before and after a fetch", async () => {
  const f = fixture();
  const { work, head } = f;
  const theirs = othersPush(f);
  const safety = await check(work);
  assert.equal(safety.ok && safety.repo.head, head);
  // The check fetched nothing.
  assert.equal(git(work, "rev-parse", "@{u}"), head);
  assert.throws(() => git(work, "cat-file", "-e", theirs));

  git(work, "fetch", "-q");
  const fetched = await check(work);
  assert.equal(fetched.ok && fetched.repo.head, head);
});

test("an unpushed commit is refused after someone else pushed, before and after a fetch", async () => {
  const f = fixture();
  commit(f.work, "mine.txt", "mine\n");
  othersPush(f);
  assert.deepEqual(codes(await check(f.work)), ["not-pushed"]);
  git(f.work, "fetch", "-q");
  assert.deepEqual(codes(await check(f.work)), ["not-pushed"]);
});

test("a commit that a fetched force push removed is refused, whatever the tracking ref says", async () => {
  const f = fixture();
  othersPush(f, "--force");
  git(f.work, "fetch", "-q", "origin", "main:refs/heads/seen");
  git(f.work, "update-ref", "refs/remotes/origin/main", f.head);
  assert.deepEqual(codes(await check(f.work)), ["not-pushed"]);
});

test("a tip that was never fetched needs a tracking ref of its own that has HEAD", async () => {
  const f = fixture();
  othersPush(f);
  commit(f.work, "mine.txt", "mine\n");
  // Tracked as the very branch HEAD is on, which always has HEAD.
  git(f.work, "config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
  assert.equal(git(f.work, "rev-parse", "--symbolic-full-name", "@{u}"), "refs/heads/main");
  assert.deepEqual(codes(await check(f.work)), ["not-pushed"]);

  git(f.work, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  git(f.work, "reset", "-q", "--hard", f.head);
  assert.equal((await check(f.work)).ok, true);
  git(f.work, "update-ref", "-d", "refs/remotes/origin/main");
  assert.deepEqual(codes(await check(f.work)), ["not-pushed"]);
});

test("in a partial clone, the check does not fetch the commit it asks about", async () => {
  for (const ignored of ["none", "GIT_NO_LAZY_FETCH", "GIT_ALLOW_PROTOCOL"]) {
    const f = fixture();
    git(f.bare, "config", "uploadpack.allowFilter", "true");
    git(f.bare, "config", "uploadpack.allowAnySHA1InWant", "true");
    const work = join(f.root, "partial");
    git(f.root, "clone", "-q", "--filter=blob:none", `file://${f.bare}`, work);
    git(work, "config", "remote.origin.url", HTTPS);
    git(work, "config", `url.file://${f.bare}.insteadOf`, HTTPS);
    const theirs = othersPush(f);
    // Each variable is enough by itself: an older git does not know the first.
    const run: CommandRunner = (name, args, options) => {
      const env = { ...options?.env };
      if (ignored in env) delete env[ignored];
      return runCommand(name, args, { ...options, env });
    };
    assert.equal((await check(work, run)).ok, true, ignored);
    const packs = () => git(work, "count-objects", "-v");
    const before = packs();
    assert.throws(
      () => execFileSync("git", ["cat-file", "-e", theirs], { cwd: work, stdio: "ignore", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } }),
      ignored,
    );
    // The clone would have fetched it if asked without them.
    git(work, "cat-file", "-e", theirs);
    assert.notEqual(packs(), before);
  }
});

test("a replace ref or a graft cannot make an unpushed commit look pushed", async () => {
  const f = fixture();
  const theirs = othersPush(f);
  git(f.work, "fetch", "-q");
  const mine = commit(f.work, "mine.txt", "mine\n");
  git(f.work, "replace", "--graft", theirs, mine);
  git(f.work, "merge-base", "--is-ancestor", mine, theirs);
  assert.deepEqual(codes(await check(f.work)), ["not-pushed"]);
  git(f.work, "replace", "-d", theirs);
  writeFileSync(join(f.work, ".git", "info", "grafts"), `${theirs} ${mine}\n`);
  git(f.work, "merge-base", "--is-ancestor", mine, theirs);
  assert.deepEqual(codes(await check(f.work)), ["not-pushed"]);
});

test("a check of the history that does not finish or fails is a refusal", async () => {
  const f = fixture();
  othersPush(f);
  for (const command of ["cat-file", "merge-base", "for-each-ref"]) {
    for (const how of ["throws", "exits 128"]) {
      const run: CommandRunner = async (name, args, options) => {
        if (!args.includes(command)) return runCommand(name, args, options);
        if (how === "throws") throw new Error("timed out");
        return { exitCode: 128, stdout: "", stderr: "" };
      };
      assert.deepEqual(codes(await check(f.work, run)), ["not-pushed"], `${command} ${how}`);
    }
  }
});

test("a stale tracking ref is not evidence: the branch was deleted on the remote", async () => {
  const { work, bare, head } = fixture();
  git(bare, "update-ref", "-d", "refs/heads/main");
  assert.equal(git(work, "rev-parse", "@{u}"), head);
  assert.deepEqual(codes(await check(work)), ["not-pushed"]);
});

test("a ref that only ends like the upstream branch does not count", async () => {
  const { work, bare, head } = fixture();
  git(bare, "update-ref", "refs/heads/refs/heads/main", head);
  git(bare, "update-ref", "-d", "refs/heads/main");
  assert.deepEqual(codes(await check(work)), ["not-pushed"]);
});

test("a branch without an upstream is refused but still names the repo", async () => {
  const { work } = fixture();
  git(work, "checkout", "-q", "-b", "topic");
  const safety = await check(work);
  assert.deepEqual(codes(safety), ["no-upstream"]);
  assert.equal(!safety.ok && safety.repoKey, KEY);
});

test("an upstream that is a local branch is no upstream", async () => {
  const { work } = fixture();
  git(work, "checkout", "-q", "-b", "topic", "--track", "main");
  assert.deepEqual(codes(await check(work)), ["no-upstream"]);
});

test("an upstream remote with no host is unsupported", async () => {
  const { work, bare } = fixture();
  git(work, "config", "remote.origin.url", bare);
  const safety = await check(work);
  assert.deepEqual(codes(safety), ["unsupported-remote"]);
  assert.equal(!safety.ok && safety.repoKey, null);
});

test("with two URLs, the one git fetches from names the repo", async () => {
  const { work } = fixture();
  git(work, "config", "--add", "remote.origin.url", "https://example.org/other/mirror.git");
  const safety = await check(work);
  assert.equal(safety.ok && safety.repo.repoKey, KEY);
});

test("an unreachable remote is refused without repeating its credentials", async () => {
  const url = "https://someone:s3cret@example.com/owner/repo.git";
  const { work, bare } = fixture(url);
  renameSync(bare, `${bare}.gone`);
  const safety = await check(work);
  assert.deepEqual(codes(safety), ["remote-unreachable"]);
  assert.doesNotMatch(JSON.stringify(safety), /s3cret|someone/);
});

test("credentials never leave a safe result either", async () => {
  const safety = await check(fixture("https://someone:s3cret@example.com/owner/repo.git").work);
  assert.equal(safety.ok, true);
  assert.doesNotMatch(JSON.stringify(safety), /s3cret|someone/);
});

test("every problem is reported", async () => {
  const { work } = fixture();
  commit(work, "file.txt", "two\n");
  writeFileSync(join(work, "file.txt"), "three\n");
  writeFileSync(join(work, "extra.txt"), "x\n");
  assert.deepEqual(codes(await check(work)), ["dirty", "untracked", "not-pushed"]);
});

test("outside a repository, and before the first commit", async () => {
  assert.deepEqual(codes(await check(tempDir())), ["not-a-repository"]);
  const root = tempDir();
  git(root, "init", "-q", "-b", "main", ".");
  assert.deepEqual(codes(await check(root)), ["not-pushed", "no-upstream"]);
});

test("an upstream that is not a branch is no upstream", async () => {
  const { work } = fixture();
  git(work, "push", "-q", "origin", "HEAD:refs/tags/v1");
  git(work, "config", "branch.main.merge", "refs/tags/v1");
  assert.deepEqual(codes(await check(work)), ["no-upstream"]);
});

test("a remote name that looks like an option is still a name", async () => {
  const { work } = fixture();
  git(work, "config", "remote.-q.url", HTTPS);
  git(work, "config", "remote.-q.fetch", "+refs/heads/*:refs/remotes/q/*");
  git(work, "config", "branch.main.remote", "-q");
  assert.equal((await check(work)).ok, true);
});

test("the check writes nothing to the index", async () => {
  const { work } = fixture();
  // A new timestamp makes a plain `git status` rewrite the index.
  utimesSync(join(work, "file.txt"), new Date(0), new Date(0));
  const index = join(work, ".git", "index");
  const before = readFileSync(index);
  assert.equal((await check(work)).ok, true);
  assert.deepEqual(readFileSync(index), before);
});

test("core.fsmonitor from the repository is not run", async () => {
  const { work, root } = fixture();
  const marker = join(root, "ran");
  const hook = join(root, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  git(work, "config", "core.fsmonitor", hook);
  await check(work);
  assert.equal(existsSync(marker), false);
});

test("git runs without a shell, prompts or unbounded waits", async () => {
  const { work } = fixture();
  const calls: { command: string; args: readonly string[]; options?: CommandOptions }[] = [];
  const spy: CommandRunner = (command, args, options) => {
    calls.push({ command, args, options });
    return runCommand(command, args, options);
  };
  assert.equal((await check(work, spy)).ok, true);
  for (const { command, options } of calls) {
    assert.equal(command, "git");
    assert.equal(options?.env?.GIT_TERMINAL_PROMPT, "0");
    assert.equal(options?.env?.GIT_ASKPASS, "");
    assert.equal(options?.env?.SSH_ASKPASS_REQUIRE, "never");
    assert.equal(options?.env?.GCM_INTERACTIVE, "never");
    assert.ok((options?.timeoutMs ?? 0) > 0);
    assert.ok(options?.signal);
  }
  const listing = () => calls.find((call) => call.args.includes("ls-remote"))!;
  assert.equal(listing().options?.env?.GIT_SSH_COMMAND, "ssh -oBatchMode=yes");

  // So is one from the daemon's environment.
  process.env.GIT_SSH_COMMAND = "ssh -F /dev/null";
  calls.length = 0;
  await check(work, spy);
  delete process.env.GIT_SSH_COMMAND;
  assert.equal(listing().options?.env?.GIT_SSH_COMMAND, undefined);

  // A configured ssh command is the user's choice.
  git(work, "config", "core.sshCommand", "ssh -i /dev/null");
  calls.length = 0;
  await check(work, spy);
  assert.equal(listing().options?.env?.GIT_SSH_COMMAND, undefined);
});

test("a check that cannot run is a refusal, not a pass", async () => {
  const { work } = fixture();
  for (const [subcommand, code] of [
    ["status", "dirty"],
    ["ls-remote", "remote-unreachable"],
  ] as const) {
    const run: CommandRunner = (command, args, options) =>
      args.includes(subcommand)
        ? Promise.reject(new Error("git timed out or was killed"))
        : runCommand(command, args, options);
    assert.deepEqual(codes(await check(work, run)), [code], subcommand);
  }
});

test("cancel rejects with the signal's reason", async () => {
  const { work } = fixture();
  const controller = new AbortController();
  const run: CommandRunner = async (command, args, options) => {
    if (args.includes("ls-remote")) controller.abort(new Error("stop"));
    return runCommand(command, args, options);
  };
  await assert.rejects(checkGitSafety({ run }, work, controller.signal), /stop/);
});

test("a planted bare repository is not taken for one, and nothing in its config runs", async () => {
  const { work, root } = fixture();
  const marker = join(root, "ran");
  const hook = join(root, "hook.sh");
  writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  const made = join(root, "made.git");
  git(root, "init", "-q", "--bare", "-b", "main", made);

  // Somewhere that is no repository, and inside one. Only files are written there.
  for (const planted of [tempDir(), join(work, "sub")]) {
    mkdirSync(planted, { recursive: true });
    for (const name of ["HEAD", "config", "objects", "refs"]) {
      cpSync(join(made, name), join(planted, name), { recursive: true });
    }
    writeFileSync(join(planted, "refs", "heads", "main"), `${git(work, "rev-parse", "HEAD")}\n`);
    mkdirSync(join(planted, "objects"), { recursive: true });
    writeFileSync(join(planted, "objects", "info", "alternates"), `${join(work, ".git", "objects")}\n`);
    const config = join(planted, "config");
    for (const [key, value] of [
      ["core.bare", "false"],
      ["core.worktree", planted],
      ["core.sshCommand", hook],
      ["remote.origin.url", "ssh://git@example.com/owner/repo"],
      ["branch.main.remote", "origin"],
      ["branch.main.merge", "refs/heads/main"],
    ] as const) {
      git(root, "config", "-f", config, key, value);
    }
    assert.deepEqual(codes(await check(planted)), ["not-a-repository"], planted);
    assert.equal(existsSync(marker), false, planted);
  }
});

test("when branch.<name>.remote is set twice, the last value is the upstream, as for git", async () => {
  const { work, bare, root, head } = fixture();
  const second = join(root, "second.git");
  git(root, "clone", "-q", "--bare", bare, second);
  git(work, "remote", "add", "second", "https://example.com/owner/other.git");
  git(work, "config", `url.${second}.insteadOf`, "https://example.com/owner/other.git");
  git(work, "config", "--add", "branch.main.remote", "second");
  const safety = await check(work);
  assert.deepEqual(safety, { ok: true, repo: { repoKey: "example.com/owner/other", branch: "main", head, paseoJson: NO_CONFIG } });
});

// ---------------------------------------------------------------------------------------------
// paseo.json at HEAD

const SETUP = JSON.stringify({ worktree: { setup: ["make"] } });

function repoOf(result: GitSafety) {
  assert.ok(result.ok, JSON.stringify(result));
  return result.repo;
}

/** Commits and pushes, then checks from `cwd`. */
async function paseoJsonAfter(change: (work: string) => void, from = "", run: CommandRunner = runCommand) {
  const { work } = fixture();
  change(work);
  git(work, "add", "-A");
  git(work, "commit", "-q", "--allow-empty", "-m", "change");
  git(work, "push", "-q");
  const result = await checkGitSafety({ run }, join(work, from), new AbortController().signal);
  assert.ok(result.ok, JSON.stringify(result));
  return result.repo.paseoJson;
}

const write = (text: string) => (work: string) => writeFileSync(join(work, "paseo.json"), text);

test("paseo.json is read from the root of the commit, also from a subdirectory", async () => {
  assert.deepEqual(await paseoJsonAfter(() => {}), { present: false, runs: null });
  assert.deepEqual(await paseoJsonAfter(write("{}")), { present: true, runs: null });
  const nested = (work: string) => {
    write(SETUP)(work);
    mkdirSync(join(work, "sub"));
    writeFileSync(join(work, "sub", "paseo.json"), "{}");
  };
  assert.deepEqual(await paseoJsonAfter(nested, "sub"), { present: true, runs: "sets worktree.setup" });
});

test("an edit that git status does not see does not change what is read", async () => {
  const { work } = fixture();
  commit(work, "paseo.json", SETUP);
  git(work, "push", "-q");
  git(work, "update-index", "--skip-worktree", "paseo.json");
  write("{}")(work);
  assert.equal(repoOf(await check(work)).paseoJson.runs, "sets worktree.setup");
});

test("a replacement object does not change what is read", async () => {
  const { work } = fixture();
  commit(work, "paseo.json", SETUP);
  git(work, "push", "-q");
  writeFileSync(join(work, "..", "harmless"), "{}");
  const harmless = git(work, "hash-object", "-w", "../harmless");
  git(work, "replace", git(work, "rev-parse", "HEAD:paseo.json"), harmless);
  assert.equal(repoOf(await check(work)).paseoJson.runs, "sets worktree.setup");
});

test("a symlink or a directory named paseo.json counts as running something", async () => {
  const irregular = { present: true, runs: "is not a regular file" };
  // The link's blob is its target, which parses as harmless JSON.
  assert.deepEqual(await paseoJsonAfter((work) => symlinkSync("{}", join(work, "paseo.json"))), irregular);
  const directory = (work: string) => {
    mkdirSync(join(work, "paseo.json"));
    writeFileSync(join(work, "paseo.json", "a"), "a");
  };
  assert.deepEqual(await paseoJsonAfter(directory), irregular);
});

test("a paseo.json that git cannot produce counts as running something", async () => {
  for (const command of ["ls-tree", "cat-file", "--show-cdup", "check-attr"]) {
    for (const fail of [true, false]) {
      const broken: CommandRunner = async (program, args, options) => {
        if (!args.includes(command)) return runCommand(program, args, options);
        if (fail) throw new Error("timed out");
        return { exitCode: 128, stdout: "", stderr: "" };
      };
      const found = await paseoJsonAfter(write("{}"), "", broken);
      assert.deepEqual(found, { present: true, runs: "could not be read" }, command);
    }
  }
});

// Harmless as a blob. With working-tree-encoding, git stores each backslash as a yen sign.
const ESCAPED = '{"worktree":{"\\u0073etup":"echo ran"}}';
const ENCODED = "working-tree-encoding=SHIFT-JIS";
const converted = (name: string) => ({ present: true, runs: `is converted on checkout (${name} attribute)` });
const attributed = (attributes: string, text = "{}") => (work: string) => {
  writeFileSync(join(work, ".gitattributes"), attributes);
  write(text)(work);
};

test("a paseo.json that a checkout re-encodes is not judged by its blob", async () => {
  const { work, root } = fixture();
  attributed(`paseo.json ${ENCODED}\n`, ESCAPED)(work);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "change");
  git(work, "push", "-q");
  assert.equal(whatRuns(git(work, "cat-file", "blob", "HEAD:paseo.json")), null);
  const added = join(root, "added");
  git(work, "worktree", "add", "-q", "--detach", added);
  assert.equal(whatRuns(readFileSync(join(added, "paseo.json"), "utf8")), "sets worktree.setup");
  assert.deepEqual(repoOf(await check(work)).paseoJson, converted("working-tree-encoding"));
});

test("an attribute that converts the root paseo.json counts as running something", async () => {
  for (const [attributes, name] of [
    ["paseo.json filter=x\n", "filter"],
    ["*.json ident\n", "ident"],
    ["[attr]m ident\npaseo.json m\n", "ident"],
  ] as const) {
    assert.deepEqual(await paseoJsonAfter(attributed(attributes)), converted(name), attributes);
  }
  // From a subdirectory it is still the root file that is asked about.
  const nested = (work: string) => {
    attributed("/paseo.json ident\n")(work);
    mkdirSync(join(work, "sub"));
    writeFileSync(join(work, "sub", "a"), "a");
  };
  assert.deepEqual(await paseoJsonAfter(nested, "sub"), converted("ident"));
  const harmless = "* text=auto eol=crlf\n*.png filter=lfs\npaseo.json -ident -filter\n";
  assert.deepEqual(await paseoJsonAfter(attributed(harmless)), { present: true, runs: null });
});

test("local attributes cannot hide what the commit's attributes convert", async () => {
  const { work } = fixture();
  attributed(`paseo.json ${ENCODED}\n`, ESCAPED)(work);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "change");
  git(work, "push", "-q");
  writeFileSync(join(work, ".git", "info", "attributes"), "paseo.json !working-tree-encoding\n");
  // As checked out under the mask, so status stays clean.
  rmSync(join(work, "paseo.json"));
  git(work, "checkout", "-q", "--", "paseo.json");
  mkdirSync(join(work, "sub"));
  for (const from of ["", "sub"]) {
    assert.match(repoOf(await check(join(work, from))).paseoJson.runs ?? "", /info\/attributes/, from);
  }
});

test("the attributes are read from the commit, not the work tree or a replacement", async () => {
  const masks: ((work: string) => void)[] = [
    (work) => {
      git(work, "update-index", "--skip-worktree", ".gitattributes");
      writeFileSync(join(work, ".gitattributes"), "");
    },
    (work) => {
      writeFileSync(join(work, "..", "empty"), "");
      git(work, "replace", git(work, "rev-parse", "HEAD:.gitattributes"), git(work, "hash-object", "-w", "../empty"));
    },
  ];
  for (const mask of masks) {
    const { work } = fixture();
    attributed("paseo.json ident\n")(work);
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "change");
    git(work, "push", "-q");
    mask(work);
    assert.deepEqual(repoOf(await check(work)).paseoJson, converted("ident"));
  }
});

test("only what Paseo runs by itself counts, and what is not understood does", () => {
  const harmless = [
    {},
    { scripts: { web: { type: "service", command: "serve" } } },
    { worktree: { servicePorts: { portScript: "pick-port" }, teardownTimeoutMs: 5 } },
    { worktree: { setup: "  ", teardown: [], terminals: [] } },
    { worktree: { setup: ["", " "], teardown: null } },
    { worktree: null },
  ];
  for (const config of harmless) assert.equal(whatRuns(JSON.stringify(config)), null, JSON.stringify(config));

  for (const key of ["setup", "teardown"]) {
    for (const value of ["make", ["", "make"], 1, {}]) {
      assert.equal(whatRuns(JSON.stringify({ worktree: { [key]: value } })), `sets worktree.${key}`);
    }
  }
  assert.equal(whatRuns('{"worktree":{"terminals":[{"command":"watch"}]}}'), "sets worktree.terminals");
  assert.equal(whatRuns('{"worktree":{"setup":"a","teardown":"b"}}'), "sets worktree.setup and worktree.teardown");
  for (const text of ["", "{", "// c\n{}", "\ufeff{}", "[]", "1", "null", '{"worktree":"make"}', '{"worktree":[]}']) {
    assert.notEqual(whatRuns(text), null, JSON.stringify(text));
  }
});

test("a git too old to read attributes at a commit gets a reason that says so", async () => {
  const older = (version: string): CommandRunner => async (command, args, options) => {
    if (args.includes("check-attr")) return { exitCode: 129, stdout: "", stderr: "error: unknown option" };
    if (args.at(-1) === "version") return { exitCode: 0, stdout: `git version ${version}\n`, stderr: "" };
    return runCommand(command, args, options);
  };
  for (const version of ["2.39.5", "2.38.0", "1.9.5"]) {
    const read = await paseoJsonAfter(write("{}"), "", older(version));
    assert.match(read.runs ?? "", new RegExp(`with git ${version.replace(/\.\d+$/, "")}, which is too old`), version);
    assert.equal(read.remedy, "update git on this machine to 2.40 or later");
  }
  for (const version of ["2.40.0", "3.0.0"]) {
    const read = await paseoJsonAfter(write("{}"), "", older(version));
    assert.deepEqual(read, { present: true, runs: "could not be read" }, version);
  }
});
