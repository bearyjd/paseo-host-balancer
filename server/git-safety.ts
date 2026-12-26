// Whether the caller's work can be reproduced on another host. Owned by builder "place".
// Tests: tests/git-safety.test.ts, against real temporary repositories.
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type {
  CommandResult,
  Deps,
  GitProblem,
  GitProblemCode,
  GitSafety,
  PushedRepo,
} from "../shared/types.ts";
import { errorText } from "../shared/redact.ts";
import { whatRuns } from "./paseo-config.ts";
import { normalizeRemoteUrl } from "./project-map.ts";

const LOCAL_TIMEOUT_MS = 15_000;
const REMOTE_TIMEOUT_MS = 20_000;

/** git must fail rather than ask for anything, on a terminal or in a window. */
const NO_PROMPT = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
};

/** git in one directory, for checks: it asks for nothing and runs no program that a repository names. */
function gitIn(deps: Pick<Deps, "run">, cwd: string, signal: AbortSignal) {
  let unfinished = false;
  /** Null when git did not finish: it could not start, timed out or printed too much. */
  async function git(
    args: string[],
    timeoutMs = LOCAL_TIMEOUT_MS,
    env: Record<string, string> = {},
  ): Promise<CommandResult | null> {
    signal.throwIfAborted();
    try {
      // core.fsmonitor names a program that status would run. Without safe.bareRepository, a
      // directory holding HEAD, objects, refs and a config is taken as a repository wherever it
      // is, and its config can name a command for ls-remote to run.
      const fixed = ["-c", "core.fsmonitor=false", "-c", "safe.bareRepository=explicit", "--no-optional-locks"];
      return await deps.run("git", [...fixed, ...args], {
        cwd,
        env: { ...NO_PROMPT, ...env },
        signal,
        timeoutMs,
      });
    } catch {
      // The error text is dropped on purpose: it may repeat a URL.
      signal.throwIfAborted();
      unfinished = true;
      return null;
    }
  }

  /** The values of a config key, or [] when it is unset or unreadable. */
  async function config(key: string): Promise<string[]> {
    const result = await git(["config", "-z", "--get-all", key]);
    return result?.exitCode === 0 ? result.stdout.split("\0").slice(0, -1) : [];
  }

  return { git, config, unfinished: () => unfinished };
}

type Git = ReturnType<typeof gitIn>;

async function currentBranch(git: Git["git"]): Promise<{ ref: string; branch: string | null }> {
  const symbolic = await git(["symbolic-ref", "-q", "HEAD"]);
  const ref = symbolic?.exitCode === 0 ? symbolic.stdout.trim() : "";
  return { ref, branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null };
}

/** The full ref of the branch checked out in cwd. Throws when there is none, or git does not answer. */
export async function checkedOutBranch(deps: Pick<Deps, "run">, cwd: string, signal: AbortSignal): Promise<string> {
  const { git } = gitIn(deps, cwd, signal);
  const { ref, branch } = await currentBranch(git);
  if (branch === null) throw new Error("the project's checkout is on no branch");
  return ref;
}

/**
 * What keeps a new worktree of the project in cwd from being made here (`local`), and from standing for
 * it on another host (`remote`): there the agent works at the top of the mapped checkout.
 */
export async function projectProblems(deps: Pick<Deps, "run">, cwd: string, signal: AbortSignal) {
  const { git } = gitIn(deps, cwd, signal);
  const [local, prefix] = await Promise.all([
    checkedOutBranch(deps, cwd, signal).then(() => null, errorText),
    git(["rev-parse", "--show-prefix"]),
  ]);
  const top = prefix?.exitCode === 0 && prefix.stdout.trim() === "";
  return { local, remote: top ? null : "the project is a directory inside its repository, which a start there would not work in" };
}

/** The upstream of a branch, and the repository it is in. */
async function findUpstream(config: Git["config"], branch: string | null) {
  // As git does when a key is set more than once: the last remote, but the first merge ref.
  const remote = branch === null ? undefined : (await config(`branch.${branch}.remote`)).at(-1);
  const [merge] = branch === null ? [] : await config(`branch.${branch}.merge`);
  const upstream =
    remote && remote !== "." && merge?.startsWith("refs/heads/") ? { remote, merge } : null;
  // Without an upstream, origin still says which repo this is; it never makes a commit safe.
  // git fetches from the first URL of a remote.
  const [url] = await config(`remote.${upstream?.remote ?? "origin"}.url`);
  return { upstream, repoKey: url === undefined ? null : normalizeRemoteUrl(url) };
}

/** The repository that checkGitSafety() would name for cwd, or null. Asks no remote. */
export async function findRepoKey(
  deps: Pick<Deps, "run">,
  cwd: string,
  signal: AbortSignal,
): Promise<string | null> {
  const { git, config, unfinished } = gitIn(deps, cwd, signal);
  // Outside a repository, git still answers from the user's own configuration.
  const inside = await git(["rev-parse", "--is-inside-work-tree"]);
  if (inside?.exitCode !== 0 || inside.stdout.trim() !== "true") return null;
  const { branch } = await currentBranch(git);
  const { repoKey } = await findUpstream(config, branch);
  // An answer that is missing would make a branch look as if it had no upstream.
  return unfinished() ? null : repoKey;
}

/**
 * The repository that origin names in cwd, or null. This is what a mapped checkout is compared with.
 * Throws when git does not finish.
 */
export async function findOriginKey(deps: Pick<Deps, "run">, cwd: string, signal: AbortSignal): Promise<string | null> {
  const { git, config, unfinished } = gitIn(deps, cwd, signal);
  // Outside a repository, git still answers from the user's own configuration.
  const inside = await git(["rev-parse", "--is-inside-work-tree"]);
  const [url] = inside?.exitCode === 0 && inside.stdout.trim() === "true" ? await config("remote.origin.url") : [];
  if (unfinished()) throw new Error("git did not finish");
  return url === undefined ? null : normalizeRemoteUrl(url);
}

/**
 * cwd is the calling agent's directory as the daemon reports it, never tool input. ok only when
 * the tree has no changes and no untracked files, HEAD is on a branch with an upstream, and HEAD is
 * the tip that a fresh `git ls-remote` of that upstream branch reports, or an ancestor of it. When
 * that tip was never fetched here, HEAD must be on the local tracking ref. That ref can be out of
 * date, so it does not prove that the remote still has the commit: prepareRemote() asks again on
 * the other host, after its own fetch. No branch is fetched here. Every problem found is reported.
 * git runs through deps.run without a shell, with GIT_TERMINAL_PROMPT=0 and a timeout, and must
 * never wait for a password. A failure to check is a problem, not a pass. Remote URLs may carry
 * credentials: they are never logged or returned, including inside git's error text; only the
 * repoKey leaves this function. Rejects only on cancel.
 *
 * repoKey comes from the URL as configured (`git config`), not from `git remote get-url`, which
 * applies insteadOf rewrites. A URL with no key is "unsupported-remote".
 */
export async function checkGitSafety(
  deps: Pick<Deps, "run">,
  cwd: string,
  signal: AbortSignal,
): Promise<GitSafety> {
  const problems: GitProblem[] = [];
  const problem = (code: GitProblemCode, message: string) => void problems.push({ code, message });
  let repoKey: string | null = null;
  const unsafe = (): GitSafety => ({ ok: false, repoKey, problems });

  const { git, config } = gitIn(deps, cwd, signal);

  /** From the commit, not the working tree: that is what a remote worktree gets. */
  async function paseoJson(head: string): Promise<PushedRepo["paseoJson"]> {
    const unread = { present: true, runs: "could not be read" };
    const real = "--no-replace-objects";
    const listed = await git([real, "ls-tree", "--full-tree", "-z", head, "--", "paseo.json"]);
    if (listed?.exitCode !== 0) return unread;
    if (listed.stdout === "") return { present: false, runs: null };
    // A symlink or a directory is not followed.
    const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(listed.stdout)?.[1];
    if (blob === undefined) return { present: true, runs: "is not a regular file" };
    const content = await git([real, "cat-file", "blob", blob]);
    if (content?.exitCode !== 0) return unread;
    const runs = whatRuns(content.stdout);
    if (runs !== null) return { present: true, runs };

    // A checkout converts the blob by these attributes, so the new worktree can read otherwise.
    const where = await git(["rev-parse", "--show-cdup", "--git-path", "info/attributes"]);
    const [cdup, local, end] = where?.exitCode === 0 ? where.stdout.split("\n") : [];
    if (cdup === undefined || local === undefined || end !== "") return unread;
    // info/attributes outranks the commit's and can hide what another host would apply.
    try {
      if ((await stat(resolve(cwd, local))).size > 0) {
        return { present: true, runs: "cannot be checked while .git/info/attributes is not empty" };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return unread;
    }
    // --source needs git 2.40; an older git fails here.
    const names = ["working-tree-encoding", "filter", "ident"];
    const asked = await git([real, "check-attr", "-z", `--source=${head}`, ...names, "--", `${cdup}paseo.json`]);
    if (asked && asked.exitCode !== 0) {
      const version = /(\d+)\.(\d+)/.exec((await git(["version"]))?.stdout ?? "");
      if (version && Number(version[1]) * 1000 + Number(version[2]) < 2040) {
        const runs = `cannot be checked with git ${version[1]}.${version[2]}, which is too old for it`;
        return { present: true, runs, remedy: "update git on this machine to 2.40 or later" };
      }
    }
    const fields = asked?.exitCode === 0 ? asked.stdout.split("\0") : [];
    if (fields.length !== names.length * 3 + 1) return unread;
    const set = names.filter((_, i) => !["unspecified", "unset"].includes(fields[i * 3 + 2]!));
    return { present: true, runs: set.length === 0 ? null : `is converted on checkout (${set.join(", ")} attribute)` };
  }

  /** Whether head was pushed to the upstream branch, whose tip on the remote is another commit. */
  async function isBehind(ref: string, head: string, tip: string): Promise<boolean> {
    // A partial clone would otherwise fetch a commit it does not have. git before 2.45 does not know
    // the first variable; the second leaves it no way to reach a remote. Grafts, like replace refs,
    // are a local rewriting of history that the remote does not have.
    const offline = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_GRAFT_FILE: "/dev/null" };
    const isAncestor = async (of: string) =>
      (await git(["--no-replace-objects", "merge-base", "--is-ancestor", head, of], LOCAL_TIMEOUT_MS, offline))?.exitCode === 0;
    const known = await git(["cat-file", "-e", tip], LOCAL_TIMEOUT_MS, offline);
    if (known?.exitCode === 0) return isAncestor(tip);
    // 1 is git's answer for a commit that is not here. Anything else is a failure to look.
    if (known?.exitCode !== 1) return false;
    // A fetch refspec can also track a branch as a local one, even as this same one.
    const tracking = await git(["for-each-ref", "--format=%(upstream)", ref]);
    const upstreamRef = tracking?.exitCode === 0 ? tracking.stdout.trim() : "";
    return upstreamRef.startsWith("refs/remotes/") && isAncestor(upstreamRef);
  }

  const inside = await git(["rev-parse", "--is-inside-work-tree"]);
  if (inside?.exitCode !== 0 || inside.stdout.trim() !== "true") {
    problem("not-a-repository", "the directory is not a git work tree that git can read");
    return unsafe();
  }

  // The flags override config that would hide changes (status.showUntrackedFiles, ignore=all).
  const status = await git([
    "status",
    "--porcelain",
    "-z",
    "--no-renames",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ]);
  if (status?.exitCode !== 0) {
    problem("dirty", "the working tree status could not be read");
  } else {
    const entries = status.stdout.split("\0").filter(Boolean);
    if (entries.some((entry) => !entry.startsWith("?? "))) {
      problem("dirty", "the working tree has uncommitted changes");
    }
    if (entries.some((entry) => entry.startsWith("?? "))) {
      problem("untracked", "the working tree has untracked files");
    }
  }

  const { ref, branch } = await currentBranch(git);
  if (branch === null) problem("detached-head", "HEAD is not on a branch");

  const revision = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  const head = revision?.exitCode === 0 ? revision.stdout.trim() : null;
  if (head === null) problem("not-pushed", "HEAD has no commit");

  const { upstream, repoKey: key } = await findUpstream(config, branch);
  repoKey = key;
  if (branch !== null && !upstream) {
    problem("no-upstream", "the branch has no upstream branch on a remote");
  }

  if (!upstream) return unsafe();
  if (repoKey === null) {
    problem("unsupported-remote", "the upstream remote is not a URL with a host");
    return unsafe();
  }

  // BatchMode stops ssh asking for a passphrase. A configured ssh command is left alone.
  const sshEnv: Record<string, string> =
    process.env.GIT_SSH_COMMAND || process.env.GIT_SSH || (await config("core.sshCommand")).length
      ? {}
      : { GIT_SSH_COMMAND: "ssh -oBatchMode=yes" };
  const listed = await git(
    ["ls-remote", "--exit-code", "--", upstream.remote, upstream.merge],
    REMOTE_TIMEOUT_MS,
    sshEnv,
  );
  // With --exit-code, 2 means the remote answered and has no such ref.
  if (listed === null || (listed.exitCode !== 0 && listed.exitCode !== 2)) {
    problem("remote-unreachable", "the upstream remote could not be asked for its branches");
    return unsafe();
  }
  // ls-remote matches the tail of a ref name, so compare the whole name.
  const tip = listed.stdout
    .split("\n")
    .map((line) => line.split("\t"))
    .find(([, name]) => name === upstream.merge)?.[0];
  if (tip === undefined) {
    problem("not-pushed", "the upstream branch does not exist on the remote");
  } else if (head !== null && tip !== head && !(await isBehind(ref, head, tip))) {
    problem("not-pushed", "HEAD could not be shown to be on the upstream branch on the remote");
  }

  if (problems.length > 0 || head === null) return unsafe();
  return {
    ok: true,
    repo: {
      repoKey,
      branch: upstream.merge.slice("refs/heads/".length),
      head,
      paseoJson: await paseoJson(head),
    },
  };
}
