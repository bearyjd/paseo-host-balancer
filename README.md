# paseo-host-balancer

A [Paseo](https://paseo.sh) plugin that picks which connected host a new agent should run on, by current load, and prepares a workspace there.

**Status: version 1 in progress, not released.** The agent tools and the app panel work against Paseo 0.22.1. See [the prototype results](prototype/RESULTS.md) for what was learned first.

Paseo plugins run unsandboxed as the daemon user. Read the code before installing one.

## The app panel

In a workspace, open the Command Center and choose "Start on best host", or open a "Host balancer" tab. It shows the load of the local host and of every connected host in the project map, which one a start would use now, and why any other may not be used.

Type the task, a `provider/model` and optionally a mode, then press **Start on best host**. The agent is started on the host chosen at that moment, by the same rules as `pick_host`: in this workspace's own checkout on the local host, or in a new worktree on a remote one. Nothing starts without that press. There is no calling agent here, so `release_host` does not apply: archive a remote workspace yourself when you are done.

The load is read when the panel opens and when you press **Refresh**.

## The `pick_host` tool

Agents get a tool called `pick_host`. It reads the load of the local host and of every connected host that has the repository, picks one, and says why and which hosts it skipped.

It does **not** start the agent. It returns `serverId` and `workspaceId`, and the calling agent passes them to Paseo's own `create_agent`, so that the new agent reports back to its caller. Set `settings.modeId` there: an agent that has to ask for approval on another host waits where nobody is looking.

| Input | Meaning |
| --- | --- |
| `needs` | Tools the host must have, as named in the project map. |
| `dryRun` | Say which host would be picked. Creates no worktree. |
| `title` | Title of the workspace made on a remote host. |

A remote host is only picked when the working tree has no changes and no untracked files and HEAD is the tip of its pushed branch, checked with `git ls-remote`. The remote host fetches every branch of `origin` in its mapped checkout, then makes a new worktree at that commit on a new `hb-...` branch. The tool never uses the existing checkout as the workspace.

## The `release_host` tool

Paseo's `archive_workspace` works only on the local host, so the plugin adds `release_host`. The calling agent passes it the `serverId` and `workspaceId` from `pick_host` once the new agent is done, and it archives that workspace and the agents in it.

It only archives a worktree that `pick_host` prepared for that same agent, and it never forces: if an agent is still running there or a file is not committed, nothing changes and the reason is returned. Commits that were not pushed do not block it. They stay on the `hb-...` branch in the mapped checkout on that host, which archiving leaves behind.

Reading a remote host's load needs one background workspace there, titled `host-balancer probe`. It is created on first use and reused.

## Setup

1. Connect the other host to your daemon, and give it a label.
2. Clone the repository on it.
3. Write the project map to `<paseo home>/plugin-settings/host-balancer/host-balancer.json`:

```json
{
  "version": 1,
  "values": {
    "projects": {
      "https://github.com/owner/repo.git": {
        "remote-label": { "path": "/absolute/path/to/the/clone", "tools": ["node"] }
      }
    }
  }
}
```

A host that is not in the map for a repository is not picked. The local host needs no entry; give it one only to say which tools it has.

`values` also takes a `tuning` object. Defaults:

| Name | Default | Meaning |
| --- | --- | --- |
| `memoryWeight` | 0.5 | Cost per unit of used memory share. |
| `swapWeight` | 0.25 | Cost per unit of used swap share. |
| `recentPlacementLoad` | 2 | Load added for each recent placement. |
| `recentWindowMs` | 120000 | How long a placement counts as recent. |
| `localPreference` | 0.85 | The local host wins unless a remote one is cheaper by more. See [docs/tuning.md](docs/tuning.md). |
| `minAvailableMb` | 2048 | A host with less available memory is skipped. |
| `probeDeadlineMs` | 5000 | A host with no reading in this time is skipped. |

The cost of a host is `load1 / cpus + memoryWeight x memory used share + swapWeight x swap used share`. The lowest wins.

## Limits

- Linux hosts only: load is read from `/proc`.
- Uncommitted work is not copied to a remote host.
- Files marked `assume-unchanged` or `skip-worktree` are not seen as changes.

## License

AGPL-3.0. See [LICENSE](LICENSE).
