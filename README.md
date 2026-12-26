# paseo-host-balancer

A [Paseo](https://paseo.sh) plugin that picks which connected host a new agent should run on, by current load, and prepares a workspace there.

**Status: 0.3.0, not released.** 0.3.0 adds the dashboard on [the Hosts screen](#the-hosts-screen), checked live on 2026-12-26 with two daemons on one machine only. The rest was checked live on 2026-12-24 against Paseo 0.22.1, with one and with two remote Linux hosts. See [the results](docs/RESULTS.md) for what passed, what is still open and what was not tested, and [the prototype results](prototype/RESULTS.md) for what was learned first.

Paseo plugins run unsandboxed as the daemon user. Read the code before installing one.

## Requirements

- Paseo 0.22.1 or a later 0.22 on the host that runs the plugin, with plugins enabled.
- Paseo 0.22 or later on every remote host. An older daemon, or one that reports no version, is skipped: before 0.22, archiving a workspace stops the agents still running in it.
- Linux on every host, `git` 2.38 or later on the host that runs the plugin (2.40 or later to check a repository's `paseo.json`), and Node.js 22.6 or later for development.

## Install

```sh
git clone https://github.com/bearyjd/paseo-host-balancer.git
cd paseo-host-balancer
npm install --ignore-scripts
paseo plugin install "$PWD"
```

`paseo plugin reload host-balancer` picks up a changed checkout, and `paseo plugin logs host-balancer` shows the plugin's log. Then follow [Setup](#setup).

## Usage

Ask an agent to have another agent do the work, on whichever machine is least busy. The agent calls `pick_host`, then Paseo's `create_agent`, then `release_host` when a remote agent is done. Or use the panel in the app. `dryRun` shows the choice and its reasons without preparing anything.

## Automatic balancing

Off by default. With `"automatic": true` in the [settings](#setup), an agent that opens in a repository of the project map gets standing instructions: call `pick_host` before starting another agent with Paseo's `create_agent`, start it where that says, and call `release_host` afterwards. You do not have to ask. Helper agents that Paseo hides, and providers that take no instructions or tools from plugins, are left out.

- It works through the agent that starts another one: Paseo has no way for a plugin to move a new agent to another host. If a new agent calls `create_agent` in its own workspace without having called `pick_host`, that start is refused once, with a reminder. When it tries again the start goes through, also without `pick_host`, and that agent is not refused again. An agent that rightly skips `pick_host` gets that one refusal too.
- An agent you start yourself is never refused. Neither is one that starts in a workspace of its own, a detached one, or one started by an agent that was reopened since, because the plugin does not know what that agent did before.
- It does not cover an agent you start yourself in the app, where you choose the host, a sub-agent that a provider runs inside its own session, or an agent that is already running. Use [the app panel](#the-app-panel) for the first.
- If `pick_host` fails, the agent is told to start in the normal way and say why. If no host qualifies, for example for lack of memory, it is told to start nothing and ask you. The same holds when a remote start fails and this host does not qualify.
- An agent is told to follow you when you name a host or a workspace, and to stay on this machine for work that needs something only this machine has, or that changes files, unless you said that it may push a branch. So reviews, test runs and research may go to another host, and edits only with your word.
- The instructions are given when an agent's session opens, so an open one keeps what it had until it is reopened. Settings are read each time.
- Every rule for a remote host still applies: committed and pushed work, no scripts unless allowed, and the local host unless another is clearly less busy.

## The Hosts screen

"Hosts" in the app's sidebar opens a screen with every host side by side, without opening a workspace. For each host it shows CPU, memory and I/O pressure, load and CPU count, memory and swap, the cost, the number of running agents, and the placements this plugin made there in the last hour (kept in memory, so counted since the plugin started). The pressures are the `some avg10` of `/proc/pressure`, the share of the last 10 s in which some task waited; only the cost, not the pressures, decides a placement.

The screen asks again 10 s after each answer (2 s while a host is still being read) and stops when it is closed or you go elsewhere in the app. The app only hides a screen you leave, so the screen measures itself and asks nothing while it has no size; that was checked in the web app, not on a phone. However many Hosts screens are open, together they have at most one read of a host under way, reads a host again after 8 s at the soonest, and waits 30 s after a failed read. Reading only uses what the load probe already uses, plus a request for the list of running agents; only its number is kept.

A host that cannot be read says why. When a read fails, the last reading stays with its age, and any reading older than 30 s is marked as old. Reading a remote host needs a path there, so a host without a project map entry is listed but not read, and neither is a daemon older than 0.22. A minimised window or a background tab keeps the screen on show, so it goes on asking. The screen names no repository, so it does not say whether a particular one may go to a host; the workspace panel does that.

### New task

**New task** on that screen starts an agent without opening a workspace. Choose a git project of this host, type the task, and choose a provider, model and mode. The form then lists the hosts in the order a start would take them, with the cost and the number of running agents, or the reason a host cannot take it. A project that is a directory inside its repository only runs on this host, and one whose checkout is on no branch cannot be started here. **Best host** takes the first; choose a host by name to have that one or none.

- The agent always works in a new git worktree on a new `hb-...` branch, also on this host. Here the branch starts at the last commit of the branch the project has checked out. Uncommitted changes are not in it, and they keep the task off other hosts. Archive the workspace yourself when you are done.
- On this host, making the worktree runs the `worktree.setup` of the repository's `paseo.json`, as for any worktree you make in the app. A remote host keeps the rules of [the `pick_host` tool](#the-pick_host-tool).
- **Size** says how much CPU work to expect. A placement counts for `recentPlacementLoad` when normal, half of that when small and three times that when large, and a large task leans towards the host with more CPUs.
- A host takes one running agent for each `cpusPerAgent` CPUs, and at least one. When every host is full nothing starts, and the form says so. A host you choose by name is used even when it is full or costs more, but never when it is short of memory or fails the check of your work. Starts from the dashboard and the panel count from the moment their host is chosen, so a few at once stay within the limit too.
- A host where the provider is not set up or not available is passed over. One that does not answer that question within 2 s, or does not say how many agents it runs, is not held back for it.

**Starts** under the form lists the starts of the last half hour with their outcome. The plugin keeps them in memory: they are still there after the app was reloaded, and gone after the plugin was. If the plugin stops in the middle of a start on this host, a worktree can be left behind, since only remote starts are [recorded](#leftovers).

### Queue

**Add to queue** in the New task form saves the task, and the plugin starts it by itself once a host can take it. The rules are the same as for **Start**, and the host and the commit are chosen at that moment, not when the task was added.

- The queue is looked at when it changes and every 30 s while something waits. Each waiting task shows why it was not started yet, also when something passing went wrong before anything was made. One that has to wait does not hold up the next.
- You can move tasks up and down, remove them, or pause all of it. A task is only started if it is still there and not paused once its host is chosen.
- It is kept in `<paseo home>/plugin-data/host-balancer/queue.json`, readable by its owner only, with the text of the tasks. It holds 100 tasks at most.
- **After a restart** of the daemon or the plugin it goes on once an agent of this host takes a turn or somebody opens the Hosts screen. Paseo gives a plugin no access before that.
- **Not known** means that the start was cut off, or that something it made could not be archived, so an agent may be at work on it. It is never started again by itself. Look at the agents of every host, then choose **Queue again** or **Remove**. The same holds for **Not started**: the start failed and left no agent, but a worktree or a branch may be left.
- A queue file that cannot be read is copied to `queue.json.corrupt-<time>`, and the new one starts paused.

### Agents on every host

Under the hosts, the same screen lists the open agents of every connected host, grouped as **Needs you** (an approval, or a failure or finished turn you have not seen), **Running** (also an agent that waits for its background work or for other agents) and **Idle**. Each row names the host, project, model and last change. Press one to open it on its own host.

- It needs no project map entry, only a connected host. The list itself changes nothing.
- The plugin holds one subscription for each host while a screen is on show, and releases it a minute after the last question. The screen asks the plugin every 3 s.
- When a host is lost, its last known agents stay, dimmed, with their age. A daemon that is shut down in the normal way closes its agents first, so those leave the list.
- Closed, archived and background agents are not listed, but a host's number of running agents counts background ones. At most 200 agents are read from one host at first, the latest changed first, and the screen says when there are more.
- Titles, project names and models come from the other host's daemon. They are redacted by the same patterns as error text, and cut.

**Actions** on a row acts on that agent, on whichever host it is. An agent that waits for an approval has them open.

- **Approvals** show everything the agent asks for, unredacted, with the characters that could hide or reorder text written out. The answer goes only to the exact request that was shown: if it was settled or changed meanwhile, nothing is sent. Questions, and requests that cannot be shown whole (over 20,000 characters, or cut by the host), are answered in the agent itself. A press within 0.8 s after the list changed is not taken, so that it cannot land on another request.
- **Send** adds a message to the running turn, or starts a new one. A provider that cannot take a message during a turn has that turn replaced. While an approval waits, Send is off, because Paseo denies the approval when a message comes.
- **Stop** ends the running turn by reopening the agent's session, because Paseo gives plugins no way to cancel. The conversation is kept.
- **Archive** asks once more. The workspace stays.
- **Move to another host** starts a new agent there, for an agent of this host. A live conversation cannot be moved: the new agent gets a draft of its task made from the first and last messages, which you edit first. It works in a new worktree at your last pushed commit, so uncommitted or unpushed work prevents it. The old agent stays as it is.

Each press is sent once. When the host does not confirm it, the screen says that it may still have happened.

Subscription usage is left out: the daemon can list it, and the app's own sidebar already shows it next to this screen.

## The app panel

In a workspace, open the Command Center and choose "Start on best host", or open a "Host balancer" tab. It shows the load of the local host and of every connected host in the project map, which one a start would use now, and why any other may not be used.

Type the task, a `provider/model` and optionally a mode, then press **Start on best host**. The agent is started on the host chosen at that moment, by the same rules as `pick_host`: in this workspace's own checkout on the local host, or in a new worktree on a remote one. Nothing starts without that press. There is no calling agent here, so `release_host` does not apply: archive a remote workspace yourself when you are done.

The load is read when the panel opens and when you press **Refresh**. A read that takes longer than one request may is asked for again until it is done, and gives up after 90 s. Listing the connected hosts has its own limit of 10 s, in the panel and in both tools.

If the request to start fails, the panel says to check the agents on every host for as long as it is not known whether the request arrived.

The plugin keeps the outcome of the last 50 finished starts. For an older one, or one that was still running when the plugin reloaded, the panel says that the outcome is no longer known, and says it again when reopened until you press the button again. When the app itself was restarted or reloaded, the panel finds the running start of its workspace again. The number of running agents on a host holds here as in the [New task form](#new-task): a full host takes nothing.

## The `pick_host` tool

Agents get a tool called `pick_host`. It reads the load of the local host and of every connected host that has the repository, picks one, and says why and which hosts it skipped.

It does **not** start the agent. It returns `serverId` and `workspaceId`, and the calling agent passes them to Paseo's own `create_agent`, so that the new agent reports back to its caller. Unattended work may stop at an approval, and on another host it waits where nobody is looking. The mode is the user's choice: the calling agent sets `settings.modeId` there only to a mode the user chose.

| Input | Meaning |
| --- | --- |
| `needs` | Tools the host must have, as named in the project map. |
| `size` | `small`, `normal` (default) or `large`: how much CPU work the task is. |
| `dryRun` | Say which host would be picked. Creates no worktree. |
| `title` | Title of the workspace made on a remote host. |

A host that already runs one agent for each `cpusPerAgent` CPUs (the calling agent aside) is passed over while another qualifying host has room. When all are full the limit gives way, so that unattended work does not stop.

A remote host is only picked when the working tree has no changes and no untracked files and HEAD is pushed: it is the tip of its upstream branch on the remote, asked with `git ls-remote`, or an older commit of that branch. Your checkout's branches are not updated for this. If the branch has moved to a commit your checkout has not fetched, your last fetch says whether HEAD was on it. The check runs again right before the remote workspace is made. The remote host fetches every branch of `origin` in its mapped checkout, one fetch at a time and pruning deleted branches, and refuses the start if no branch of `origin` has the commit any more, for example after a force push. Then it makes a new worktree at that commit on a new `hb-...` branch, without the newer commits of your branch. A dry run does not ask the remote host, so it can name one that a real start then refuses. The tool never uses the existing checkout as the workspace.

Paseo takes a name as a branch or tag before it takes it as a commit ID, and anyone who can push to `origin` picks those names. So the plugin does not give Paseo the commit ID. After the fetch it makes a branch `hb-base-<random>` at the commit in the mapped checkout, checks it, gives Paseo its full ref, and deletes it once the worktree is made, also after a failure or a cancel, and only while it still points at that commit. Paseo would keep the deleted name as the workspace's base, so before the branch is deleted the plugin changes that base to `origin`'s copy of your branch (`refs/remotes/origin/<branch>`). If the host refuses that change, the start fails and the new workspace is archived. Once your branch is deleted on `origin`, a fetch that prunes removes that copy, and comparing with the base in the remote workspace fails.

**Repository scripts are refused unless you allow them.** As for any Paseo worktree, creating one runs the `worktree.setup` commands and `worktree.terminals` in the repository's `paseo.json`, and archiving it runs `worktree.teardown`. They run outside any agent's permission mode. A remote host is therefore skipped when `paseo.json` at the root of the commit sets any of these, unless that host's project map entry has `"allowScripts": true`. A `paseo.json` that cannot be read or parsed, or is not a regular file, counts as running something. So does one that the commit's `.gitattributes` converts on checkout (`working-tree-encoding`, `filter` or `ident`), and any `paseo.json` while the local `.git/info/attributes` is not empty, because that file can hide those attributes. This check needs git 2.40 or later on the daemon's machine; with an older git every `paseo.json` counts as running something, and the reason says to update git. Attributes and filters configured on the remote host itself are not checked. Without `allowScripts` the start is also refused when the commit has no `paseo.json` and the mapped checkout, or the main checkout it is a worktree of, has one (Paseo would copy it into the new worktree), or when the mapped path is below the top of its checkout. `scripts` entries do not run by themselves and are not counted. Which keys run was checked in Paseo 0.22.1 and 0.22.2.

The check covers the commit the worktree is made at. Archiving runs the `worktree.teardown` of the file then in the worktree, which the agent may have changed. Only allow a repository whose committers you trust with that host.

**The mapped checkout must be a clone of the same repository.** Before it fetches or creates anything on the chosen host, the plugin compares the first configured `origin` URL of the mapped checkout with the repository, in the same way as project keys. A user name, password, query or fragment in that URL is removed on the remote host before anything is printed; a URL with an `@` anywhere else is not printed at all and does not match. If they differ, the call fails and nothing falls back to another host. A dry run does not look at the remote checkout, so it can name a host that a real start then refuses.

## The `release_host` tool

Paseo's `archive_workspace` works only on the local host, so the plugin adds `release_host`. The calling agent passes it the `serverId` and `workspaceId` from `pick_host` once the new agent is done, and it archives that workspace and the agents in it.

It only archives a worktree that `pick_host` prepared for that same agent, and it never forces: the remote daemon refuses when an agent is still running there or a file is not committed, and the reason is returned. If the daemon archives the workspace but cannot remove its directory, the answer says so. Commits that were not pushed do not block it. They stay on the `hb-...` branch in the mapped checkout on that host, which archiving leaves behind.

Reading a remote host's load needs one background workspace there, titled `host-balancer probe`. It is created on first use and reused. It is recognised by a mark in its metadata, not by its title, so a workspace of yours with that title is left alone.

## Setup

1. Connect the other host to your daemon, and give it a label.
2. Clone the repository on it, and add both checkouts to Paseo as projects.
3. In the app, open the "Host balancer" settings screen and press **Add** next to the repository. The same screen turns automatic balancing on or off.

The screen suggests a git project that is on this host and on a connected one with the same project key. It asks each daemon for its project list: it scans no disk and runs no command on a remote host. The map key is made from the `origin` of the local checkout. A project that is a directory inside a repository is not suggested. `pick_host` looks for the repository your branch tracks, so if that is another one than `origin`, as in some forks, a start finds no entry. The two checkouts should use the same form of the `origin` URL and the same case: Paseo's key treats some forms as one repository that the start check does not, and then refuses. A host that is offline, older than 0.22, without a label or with a shared label, or that does not answer, is named with that reason. At most 100 suggestions are listed for one host and 200 in all.

**Add all** appears when more than one repository can be added. In one save it adds each suggested repository that has no entry for that host yet. One with several checkouts on that host is left for you to choose. Like **Add**, it never allows `paseo.json` commands.

**Missing on a connected host** counts the projects of this host that a connected one does not have, and lists up to 100 of them. Clone what you want there yourself, add it to Paseo on that host as a project, and look again.

**Remove** asks once more, then takes that one entry out of the map. Nothing on a host is deleted. If the settings were changed elsewhere since the screen read them, nothing is saved and it shows them again.

What the screen does not do:

- It does not clone anything or create a project.
- It does not test an entry. The mapped checkout is checked before each start there, and a wrong entry is refused then (see [the `pick_host` tool](#the-pick_host-tool)).
- It does not set `tools` or `allowScripts`, and it does not change an entry. Paseo writes every setting on a save, so the current `tuning` numbers end up in the file. It shows `allowScripts` but cannot turn it on.
- It does not replace invalid settings. Correct the file.

### The settings file

The screen writes `<paseo home>/plugin-settings/host-balancer/host-balancer.json`, which you can also edit by hand:

```json
{
  "version": 1,
  "values": {
    "automatic": false,
    "projects": {
      "https://github.com/owner/repo.git": {
        "remote-label": { "path": "/absolute/path/to/the/clone", "tools": ["node"] }
      }
    }
  }
}
```

To let a repository's `paseo.json` commands run on a host, add `"allowScripts": true` to that entry. It is off by default. See [the `pick_host` tool](#the-pick_host-tool).

A host that is not in the map for a repository is not picked. The local host needs no entry; give it one only to say which tools it has.

Project keys are repository URLs in any form (HTTPS, SSH or scp-like). To git, `ssh://host/path` and `host:/path` name an absolute path, and `host:path` another one. So the first two match each other, and neither matches `host:path` or an HTTPS URL. If your `origin` is an `ssh://` URL, write the key in that form, and clone the mapped checkout with it too. Host keys are the labels of your connected hosts. Settings are read on every call, so no reload is needed.

`values` also takes a `tuning` object. Defaults:

| Name | Default | Meaning |
| --- | --- | --- |
| `memoryWeight` | 0.5 | Cost per unit of used memory share. |
| `swapWeight` | 0.25 | Cost per unit of used swap share. |
| `recentPlacementLoad` | 2 | Load added for each recent placement. |
| `recentWindowMs` | 120000 | How long a placement counts as recent. |
| `localPreference` | 0.25 | The local host wins unless a remote one is cheaper by more. See [docs/tuning.md](docs/tuning.md). |
| `minAvailableMb` | 2048 | A host with less available memory is skipped. |
| `probeDeadlineMs` | 5000 | A host with no reading in this time is skipped. |
| `cpusPerAgent` | 4 | CPUs for each running agent: a host with 20 takes 5. 0 means no limit. New after 0.2.0, which refuses a settings file that names it: remove it before you go back. |

The cost of a host is `load1 / cpus + memoryWeight x memory used share + swapWeight x swap used share`. The lowest wins.

## Limits

- Linux hosts only: load is read from `/proc`.
- Error text from a host connection is redacted by pattern: URL credentials, queries and fragments, bearer tokens, `password=`-like pairs and a few known token shapes. A secret written any other way is not recognised.
- Uncommitted work is not copied to a remote host.
- Files marked `assume-unchanged` or `skip-worktree` are not seen as changes.
- Anything that can write the repository's `.git/config` can make the plugin's `git` calls run commands as the daemon user, for example through `core.sshCommand`. Paseo's own git calls share much of this.
- Short, mostly single-threaded jobs may finish later on a remote host with slower cores. Raise `localPreference` if that matters more to you than spreading the work. See [docs/tuning.md](docs/tuning.md).

### Leftovers

A plugin reload, an update or a daemon restart during a remote start can leave a worktree or a running agent on the remote host, because the plugin's connections close before it can clean up.

Before it asks a remote host to create a worktree or an agent, the plugin records the start in `<paseo home>/plugin-data/host-balancer/starts/`, one file per start, holding ids and a time only, readable by its owner only. `<paseo home>` is `PASEO_HOME`, or `~/.paseo`. The record is removed when the start completes or its cleanup succeeds. A workspace that `pick_host` has returned is complete and is never treated as left over. A file that does not hold a valid record is renamed to `.corrupt` and ignored. One that only cannot be read for now is left as it is.

A later run of the plugin goes through the records it finds. Paseo gives a plugin no access when it starts, so this begins the first time an agent opens a session or takes a turn, or the app panel or the settings screen's search asks for something. A record is not touched until it is nearly nine minutes old, because the old start may still be running. Then the recorded workspace is archived, without force, only if:

- its host is online and its daemon is 0.22 or later;
- exactly one workspace there carries the record's random mark, in a `hb-...` directory;
- it holds no agent, archived or not;
- the daemon lists the agent the record names, if it names one;
- the daemon lists no terminal that belongs to it or runs in its directory, and could be asked;
- the remote daemon does not refuse, for example over a file that is not committed.

If any of these does not hold, it is left alone, the record is kept, the plugin log says why, and the next run tries again. A host that is not connected is also tried again in the same run, six times over about half an hour. A record is removed only when the host, asked for its workspaces once more, no longer lists the workspace; the same holds for the cleanup of a start that failed, which reports a workspace that is still listed as not archived. The local branch in the mapped checkout stays, as with any archive.

**Archiving such a workspace runs the repository's `worktree.teardown` on that host, with nobody watching**, as any archive does (see [the `pick_host` tool](#the-pick_host-tool)).

A workspace with an agent in it is left alone, also when the agent is closed or archived. A daemon closes agents by itself, after a restart for example, and nothing it tells a plugin shows that nobody has used the agent or its workspace since. Archiving removes the directory, with the files that git ignores. The daemon also does not list an agent whose provider is not registered, so a record that names an agent the daemon does not list keeps the workspace. The plugin records the agent before it asks for it, so a start that was interrupted, or failed and could not be cleaned up, at or after that point stays until you archive the workspace yourself, even if the agent was never made. An agent that the record does not name and the daemon does not list is not seen. A terminal keeps a workspace too, including one that the repository's `worktree.terminals` opened.

This does not cover everything. A cancelled call's answer reaches nobody: if the cancel arrives after `pick_host` has finished, the workspace counts as handed over. A create that the host finishes after the record was checked is not seen. A plugin that stops during a create, or a host that cannot be reached afterwards, can leave the `hb-base-...` branch in the mapped checkout. The cleanup does not remove it, and `git branch -D` does. The probe workspace and agents started on the local host are not recorded. The plugin log records the id of each workspace and agent before creating it, and a line starting `COULD NOT ARCHIVE` or `left alone` for what it could not remove. Check `paseo plugin logs host-balancer` and archive those on that host.

## License

AGPL-3.0. See [LICENSE](LICENSE).
