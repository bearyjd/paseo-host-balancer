// Whether the caller's work can be reproduced on another host. Owned by builder "place".
// Tests: tests/git-safety.test.ts, against real temporary repositories.
import type { Deps, GitSafety } from "../shared/types.ts";

/**
 * cwd is the calling agent's directory as the daemon reports it, never tool input. ok only when
 * the tree has no changes and no untracked files, HEAD is on a branch with an upstream, and a
 * fresh `git ls-remote` of that upstream branch reports exactly HEAD. The local tracking ref is
 * not evidence. Every problem found is reported. git runs through deps.run without a shell, with
 * GIT_TERMINAL_PROMPT=0 and a timeout, and must never wait for a password. A failure to check is
 * a problem, not a pass. Remote URLs may carry credentials: they are never logged or returned,
 * including inside git's error text; only the repoKey leaves this function. Rejects only on
 * cancel.
 */
export async function checkGitSafety(
  deps: Pick<Deps, "run">,
  cwd: string,
  signal: AbortSignal,
): Promise<GitSafety> {
  throw new Error("not implemented");
}
