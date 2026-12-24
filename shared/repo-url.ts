// Which repository a remote URL names. Imported by both bundles.
// Tests: tests/project-map.test.ts, tests/repos.test.ts

const DEFAULT_PORTS: Record<string, string> = {
  ssh: "22",
  "git+ssh": "22",
  "ssh+git": "22",
  https: "443",
  http: "80",
  git: "9418",
};

/**
 * One key for the forms of a remote, with or without ".git" or a trailing slash: "host:path" and
 * https:// give "example.com/owner/repo". To git, "host:/path" and ssh:// name an absolute path,
 * another place than "host:path", and give "example.com//owner/repo" (not for "~", a home
 * directory). Drops the scheme, user and password. Null when the
 * input is not a remote URL with a host, such as a local path. A port other than the scheme's
 * default stays in the key, so two servers on one host are never taken for one repo.
 */
export function normalizeRemoteUrl(url: string): string | null {
  const text = url.trim();
  if (/[\s\x00-\x1f\x7f]/.test(text)) return null;

  let authority: string;
  let path: string;
  let scheme: string | null = null;
  const withScheme = /^([a-z][a-z0-9+.-]*):\/\/([^/]*)(.*)$/i.exec(text);
  if (withScheme) {
    scheme = withScheme[1]!.toLowerCase();
    if (!Object.hasOwn(DEFAULT_PORTS, scheme)) return null;
    authority = withScheme[2]!.slice(withScheme[2]!.lastIndexOf("@") + 1);
    path = withScheme[3]!;
  } else {
    // scp-like [user@]host:path. A slash before the colon makes it a local path, and a second
    // colon right after the first is a "transport::address" helper.
    const scp = /^(?:[^@/:]+@)?(\[[^\]/]+\]|[^/:@[\]]+):(?!:)(.*)$/.exec(text);
    if (!scp) return null;
    authority = scp[1]!;
    path = scp[2]!;
    // One letter is a Windows drive, not a host.
    if (authority.length < 2) return null;
  }

  const parts = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d*))?$/i.exec(authority);
  if (!parts) return null;
  const host = parts[1]!.toLowerCase();
  const port = scheme !== null && parts[2] && parts[2] !== DEFAULT_PORTS[scheme] ? `:${parts[2]}` : "";

  // "@" in a path is most likely the tail of a password with an unencoded "/".
  if (/[@?#\\]/.test(path)) return null;
  const repo = path
    .split("/")
    .filter(Boolean)
    .join("/")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  if (!repo || repo.split("/").some((segment) => segment === "." || segment === "..")) return null;
  // https:// and git:// paths always start with "/", and match the relative form.
  const overSsh = scheme === null || scheme.includes("ssh");
  const root = overSsh && path.startsWith("/") && !path.startsWith("/~") ? "/" : "";
  return `${host}${port}/${root}${repo}`;
}

/** A URL that normalizeRemoteUrl() turns back into exactly this key, or null. */
export function repoUrl(repoKey: string): string | null {
  // "//" marks an absolute path, which only the ssh form can name.
  const url = `${repoKey.includes("//") ? "ssh" : "https"}://${repoKey}`;
  return normalizeRemoteUrl(url) === repoKey ? url : null;
}
