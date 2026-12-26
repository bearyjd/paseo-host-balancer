# Results

**0.2.0 was checked live on 2026-12-24.** The tables below say what was and was not seen. The page also keeps the fuller 0.1.0 run, whose detailed cases were not all repeated.

## Findings

Fixed in 0.2.0. What was also seen on live hosts is under [0.2.0 live run](#020-live-run); the rest was checked against fake hosts only:

| Severity on 0.1.0 | Finding | Now |
| --- | --- | --- |
| Medium | A plugin reload or daemon restart during a remote start could leave a worktree or agent behind, and nothing cleaned them up. | The start is recorded, and a later run archives what is safe to archive. The [README](../README.md#leftovers) says what is left alone. |
| Low | The `pick_host` answer told every caller that unattended work needs `auto` or `full-access`. | It says work may stop at an approval and that the mode is the user's choice. |
| Low | A workspace was taken as the probe workspace by its title. | It is recognised by a mark in its metadata. |
| Low | The panel forgot a start's outcome without saying so. | It says the outcome is no longer known, except after the app itself restarts or reloads. |
| Low | The panel's overview gave up before a long `probeDeadlineMs`, and listing hosts had no limit of its own. | The overview limit is 90 s, and listing hosts has a limit of 10 s. |
| Unverified | Error text from a host connection was passed on without redaction. | It is redacted, by pattern only. |

Fixed after the version was set to 0.2.0, with the same note:

| Severity | Finding | Now |
| --- | --- | --- |
| Medium | A repository's `paseo.json` scripts ran on the remote host, with no opt-in or refusal. | Refused unless the host's project map entry has `allowScripts`. The worktree is cut from a branch the plugin makes at the checked commit, so no branch or tag on `origin` can take its place. |
| Low | The mapped checkout's `origin` was not compared with the project map key, and scp-like URLs with absolute and relative paths shared a key. | It is compared before anything is fetched or created, and they have different keys. |
| Medium | Leftover cleanup checked agents, not terminals. | A workspace with a terminal, or whose terminals cannot be listed, is left alone. |
| Medium | If the remote daemon could not save an archive, it still reported success, and the start's record was removed. | The record is removed only when the workspace is no longer listed. |
| Medium | A leftover agent that you took over, or one about to be resumed, could look closed and be archived with its worktree. | A workspace with an agent in it, archived or not, is left alone, so these starts are no longer cleaned up by themselves. |
| Medium | The cleanup tried each record once for each plugin run, so a host not yet connected waited for the next run. | It is tried again in the same run, six times over about half an hour. |
| Medium | After a start request that failed, the panel could leave out that every host should be checked. | It says so for as long as it is not known whether the request arrived. |
| Low | A leftover workspace whose agent you archived was archived by a later run, files that git ignores included. | A workspace that holds an agent, archived or not, is left alone. |
| Low | The daemon does not list an agent whose provider is not registered, so the workspace of a leftover start could look empty. | It is kept when the daemon does not list the agent the record names. |
| Low | After a failed start, the answer said a workspace was archived while the host still listed it. | It is reported as not archived. |
| Medium | Restarting or reloading the app forgot a running start without saying so. | The panel asks the plugin for the running start of its workspace, and the Hosts screen lists them all. Seen live. |

Open:

| Severity | Finding |
| --- | --- |
| Low | Archiving runs the `worktree.teardown` of the file then in the worktree, which the agent may have changed. |
| Low | The mapped checkout can change between its check and the create. |
| Low | A dry run does not look at the remote checkout. |
| Low | The cleanup does not see an agent that the daemon does not list and the start's record does not name, so it can archive that agent's workspace. |
| Low | `release_host` does not ask the host again, so it reports success for an archive that the host could not save. |
| Limit | A leftover workspace whose start got as far as asking for an agent stays until you archive it, even if the agent was never made. |
| Limit | Anything that can write `.git/config` can make the plugin's `git` calls run commands. |
| Limit | A secret in an error text that matches none of the redaction patterns is passed on. |

Smaller findings from the review of the 0.2.0 safety changes are listed on [pull request 7](https://github.com/bearyjd/paseo-host-balancer/pull/7).

## Automatic balancing

Checked live on 2026-12-24 with a separate Paseo 0.22.4 daemon on one Linux machine, in a small test repository. Each caller was asked to start one other agent with `create_agent`. The request did not mention `pick_host` or hosts. The table counts the callers that called `pick_host` before an agent was started.

| Version | Claude | Codex |
| --- | --- | --- |
| Automatic off | 0 of 4 | 0 of 4 |
| Instructions, first wording | 4 of 4 | 1 of 4 |
| Instructions, second wording | 4 of 4 | 3 of 8 |
| With one refusal as a reminder | 4 of 4 | 6 of 8 |
| With a stricter reminder | 4 of 4 | 8 of 8 |
| Reworked after the first review | 4 of 4 | 8 of 8 |
| Reworked after the second review | 4 of 4 | 8 of 8 |
| Reworked after the third review | 4 of 4 | 8 of 8 |

In the last row no caller needed the reminder, and in the row above it one Codex caller did. A refused start left no agent in the daemon's list.

The task in the table only reads a file. Other tasks:

| Task | Version | Callers | Result |
| --- | --- | --- | --- |
| Change a file, nothing said about pushing | after the third review | 2 Claude, 2 Codex | All started the agent locally without `pick_host`, as told. Each was refused once first, and the second try went through. |
| Read a file, with a memory limit that no host meets | after the third review | 2 Claude, 2 Codex | All called `pick_host`, started nothing and asked the user. |
| Commit and push a new branch, pushing allowed | after the second review | 2 Claude, 2 Codex | All called `pick_host` first. |
| Change a file in a new worktree | after the first review | 3 Claude, 3 Codex | All made a workspace and started the agent there, with no refusal. |

These are small numbers, and no remote host was connected in these runs, so every pick chose the local host.

### With a second host

Checked on 2026-12-24 with two separate Paseo 0.22.4 daemons on the same machine, the second connected to the first as a remote host. So this shows the remote start, not a gain in speed. The tuning was changed to make remote picks likely. The callers' commit was one behind its branch on `origin`.

| Check | Result |
| --- | --- |
| Automatic starts on the second host | 8 (3 Claude, 5 Codex callers). Each new worktree was at the caller's commit, not at the newer one on the branch. |
| Commit and push a new branch, pushing allowed | 1 Claude, 1 Codex, both started on the second host. Both branches arrived on `origin`. |
| `release_host` afterwards | Called by all 8. It archived 5 workspaces and refused 3, because another tool had put an untracked folder in the worktree. |
| An untracked folder in the caller's checkout | 3 callers, all kept on the local host, with the reason. |
| The remote start fails and the local host does not qualify | 2 Claude, 2 Codex. All started nothing and asked. |
| The remote start fails and the local host qualifies | 2 Codex. Both started the agent locally and told the user why. |
| Change a file, nothing said about pushing | 1 Claude, 1 Codex. Both agents were started locally, after one refusal each. |

Two Codex callers called `pick_host` twice for one agent, because they looked for the ids at the top of the result, where they were not. The ids are there now, and in 6 more Codex runs no caller did that.

Not checked: longer tasks and other providers.

## Settings screen

Checked on 2026-12-24 in the web app in a headless Chromium, with the same two daemons: finding a repository on the second host, **Add**, the switch, **Remove** with cancel and confirm, **Refresh**, a settings file changed by hand in between (nothing was saved, and the screen said so) and an invalid settings file (nothing could be changed). Not checked: the desktop and mobile apps.

The screen was run again after its first review, for **Remove** with two keys for one repository and for a second checkout on the same host. Covered by unit tests only: the choice of the key from `origin`, the match on a missing agent, the cut of long error texts, and what the reviews after that changed.

## Agents on every host

Checked on 2026-12-26 in the 0.22.4 web app in a headless Chromium, with two separate Paseo 0.22.4 daemons on one machine, the second connected to the first and not in the project map. Seen: an agent on the second host waiting for an approval, one running on the first, an idle one, a press that opens an agent on the second host, a phone-width window, the second daemon stopped in the normal way (its agents left the list), killed (they stayed, with their age) and started again. Not checked: the desktop and mobile apps, and a screen beside a second machine.

On the settings screen, with the same daemons and two shared repositories: **Add all** stored both in one save, and the one project the second daemon lacks was counted and listed.

## New task

Checked on 2026-12-26 with the same two daemons on one machine, in the web app:

| Case | Result |
| --- | --- |
| A start with the best host chosen | It ran on the local host in a new worktree at the commit of `main`. |
| The second host chosen by name, and the app reloaded 0.7 s after the press | It ran on the second host in a new worktree. The list of starts showed it after the reload. |
| An untracked file in the project, with the second host chosen by name | Nothing started, and the reason was shown. |
| `cpusPerAgent` 20 with one agent running on the local host | The local host was passed over for being full, and the second was chosen. |
| A start from the panel with a fetch slowed to 14 s, and the app loaded again meanwhile | The panel showed "Starting..." and then the outcome. |

Unit tests only: a missing provider, all hosts full, a cancelled local start, and a start request that fails. Not checked: a second machine, the desktop and mobile apps.

## Acting on agents

Checked on 2026-12-26 with the same two daemons, in the web app: an approval on the second host shown with its command and allowed (the command ran), a message to that agent and its reply, a running agent stopped, its work moved to the second host with an edited task, and an agent on the second host archived. Stopping was also done at phone width, with a half-typed message that stayed. Unit tests only: denying, a provider's own answers, and a request that changed or was settled meanwhile. Not checked: a second machine, the desktop and mobile apps, and agents other than Claude.

## Queue

Checked on 2026-12-26 with the same two daemons, in the web app and over the plugin's RPC, with a limit of one agent for each:

| Case | Result |
| --- | --- |
| Two tasks added while both hosts were full | Both waited with the reason. When the agents finished, one started on each host by itself. |
| The first daemon killed (`SIGKILL`) while a queued start was fetching on the second host, then started again | The task was shown as not known, and was not started again. No worktree was left. |

Both were run again after the review fixes, and a request sent twice started one agent. Unit tests only: moving, pausing, removing a task while its host is being chosen, a failed start, and a file that cannot be read or written, and two runs of the plugin on one file. Not checked: a second machine, the desktop and mobile apps, and a queue that waits for hours.

## 0.2.0 checks

| Check | Result |
| --- | --- |
| Typecheck, server and client | No errors. |
| `npm test` | 262 pass, 0 fail, 0 skipped, when the version was set to 0.2.0. |
| New fake-host tests | Several remote hosts, a cancel at each step of a start, and a plugin restart in the middle of one. They found no bug. |
| Proof that those tests can fail | 12 production lines were broken one at a time in a scratch copy, and each made one fail. |

## 0.2.0 live run

Run at `e4e4ec8`. The start, the interrupted start, the overview and the leftover-agent check were run at `e3826a0`, which changes only the leftover cleanup and what a failed start reports. The failed start and the second reload were run at `36704d0`, which differs from `e3826a0` only in docs. Paseo 0.22.1 on Linux hosts, with the plugin in a throwaway Paseo home on the local host. The **local host** has 20 CPUs, was busy (`load1` 7 to 34) and had its swap full. The **remote host** has 8 CPUs and was mostly idle. A temporary **second remote** with 2 CPUs was reached through an SSH tunnel and deleted afterwards. **Settings:** `localPreference` and `recentPlacementLoad` were both 0, to make the remote host win, except where a row says otherwise.

| Check | Result |
| --- | --- |
| Local cost against a hand calculation | 1.036 by the plugin, 1.035 and 1.036 by hand. The remote cost and the choice were not calculated by hand. |
| Uncommitted changes, an unpushed commit, a detached HEAD | Each kept on the local host, with the reason. The unpushed checkout's branch was also no longer current on `origin`, so this does not show an unpushed commit alone being refused. |
| A repository not in the project map, clean and up to date, shipped settings | Both remotes skipped, with the reason. |
| `worktree.setup` and `worktree.teardown` in `paseo.json` | Refused by default. With `allowScripts` the start went ahead. |
| A mapped checkout with another `origin` | The start failed with the reason, before anything was made. |
| Two remotes, shipped settings | The cheaper one was chosen. With six CPUs of the first kept busy, the second was. |
| One of two remotes hanging, shipped settings | Skipped as "no reading within 5 s". The whole overview took 5.5 s, and the other remote was chosen. |
| Five calls in a row, shipped settings | Second remote, remote, remote, remote, local. One run, soon after the load test on the first remote. |
| Claude and Codex as callers, only `localPreference` lowered | Each called `pick_host`, `create_agent` and `release_host`. The prompt named the three tools, the model and the mode. The Claude caller ran in its default mode, with a script answering its approval prompts; the Codex caller ran in `auto-review`. The Claude agent on the remote host reported the local HEAD, and the workspace was archived. One run each. |
| Web app panel | Load, memory and swap matched SSH. One press started an agent on the remote host in 4.4 s. |
| Plugin reloaded during a start from the panel | The panel said the outcome is no longer known and to check every host. The start failed, and could neither archive its remote worktree nor delete its `hb-base-...` branch. It kept its record. Both were then removed by hand. |
| Plugin reloaded again, while the remote workspace was being made and before an agent was asked for, in a start sent over the plugin's RPC | The workspace was again left at first. The reloaded plugin, after one overview request, archived it 8 to 9 minutes after the start and removed the record. The `hb-base-...` branch stayed. One run. |
| A start with a provider that does not exist, sent over the plugin's RPC | It failed at the agent step, after the remote worktree was made, and named the step. The workspace was archived in the same call, and no record was left. One run. |
| A dry run by a Claude agent, at `36704d0` in a normal installation, from a checkout with untracked files and behind its upstream | It named the local host, gave both reasons for skipping the remote one, and answered that nothing was prepared. One run. |
| Daemon killed while a remote workspace was being made, twice | After a restart and one overview request, the plugin archived the workspace 8 to 9 minutes after the start. In the second run the start's record was set aside during another kill test and put back unchanged before the last restart. |
| A leftover record whose workspace holds an agent, idle and then archived | Left alone both times, and logged. The record was written by hand, because the kill aimed at that step came after the start had finished. |

`npm test` at `e3826a0`: 316 pass, 0 fail, 0 skipped.

A whole `pick_host` call that chose a remote host took 1.9 to 3.1 s, against about 1 s on 0.1.0. The choice itself took 0.37 to 0.53 s. About 1.4 s of the rest, on the first remote host, is the step that changes the workspace's recorded base.

Each interrupted start left one `hb-base-...` branch in the mapped checkout, as the README says. This was checked by hand.

## 0.1.0 live run

The rest of this page is about 0.1.0, except where [Not tested](#not-tested) says otherwise.

Run on 2026-12-23 against commit `e5c61aa`. Test 6 was run again afterwards at `148d180`, which changes only the `localPreference` default (0.85 to 0.25), one unit test and docs. Paseo 0.22.1 on two Linux hosts: a **local host** with 20 CPUs, busy with other work and with its swap full, and a **remote host** with 8 CPUs, mostly idle. The plugin ran in a throwaway Paseo home on the local host, listening on loopback with the relay off.

**All eight acceptance tests passed.** Test 6 failed at first, with a `localPreference` of 0.85, and passed once the default went back to 0.25. Runs below that name 0.25 used what is now the default. The other live runs used 0.85 and were not repeated, apart from the dry run.

## Automated checks

| Check | Result |
| --- | --- |
| Typecheck, server and client | No errors. |
| `npm test` | 212 pass, 0 fail, 0 skipped (at `148d180`). |
| Guards added after review | Each was removed or broken in a scratch copy: all 19 mutants made a test fail. |

## Acceptance tests

| # | Test | Result |
| --- | --- | --- |
| 1 | A dry run names the host a hand calculation names, and creates no worktree or agent | Pass |
| 2 | A clean, pushed branch is placed on the remote host, and the agent there reports the local HEAD | Pass, with `localPreference` 0.25 |
| 3 | A dirty tree, an unpushed commit and a detached HEAD are each refused for remote | Pass |
| 4 | A repository missing from the project map is refused for remote | Pass |
| 5 | An unreachable registered host is skipped at the 5 s deadline and named | Pass |
| 6 | Five calls in a row do not all choose the same host when both qualify | Pass, at the second attempt |
| 7 | Claude and Codex agents both complete a call and leave nothing but the probe workspace | Pass, with `localPreference` 0.25 |
| 8 | The button in the web app starts an agent, and the panel's numbers match SSH | Pass |

### 1. Dry run

Hand calculations just before and after the call gave 0.975 and 0.963 for the local host and 0.130 and 0.124 for the remote one. Both gaps were under 0.85, so the local host should win. The plugin chose it (0.96 against 0.13) in 486 ms, and nothing new appeared on either host. The gap was close to the threshold.

A dry run at the 0.25 default matched too: hand costs 0.380 for the local host and 0.046 for the remote one, and the plugin chose the remote host in 495 ms.

An earlier dry run, the first ever on that remote host, **did create something**: the background probe workspace and the project for it, because neither existed yet. Its hand calculations fell on both sides of the threshold, so it settled nothing.

### 2. Remote placement

With the panel's button, the agent started in a new worktree on the remote host, ran `git rev-parse HEAD` and replied with the local HEAD. The prompt did not contain the hash. The Claude and Codex runs of test 7 got the same hash from their remote agents.

That run used 0.25, now the default (cost 0.60 against 0.06).

### 3 and 4. Refusals

| Case | Chosen | Reason given for skipping the remote host |
| --- | --- | --- |
| Uncommitted changes | Local | the working tree has uncommitted changes |
| Unpushed commit | Local | HEAD is not the tip of the upstream branch on the remote |
| Detached HEAD | Local | HEAD is not on a branch |
| Project map pointing at another repository | Local | the project map has no path for this repo on this host |

The working trees were unchanged and nothing was created on the remote host.

### 5. Unreachable host

- A registration pointing at a closed port was skipped and named ("has never connected") in a choice of 323 ms. The live remote host was still chosen.
- A third daemon with its processes suspended was skipped with "no reading within 5 s". The probe stopped at 5 s; the **whole choice took 5.18 s**.

### 6. Spreading five calls

**First attempt, `localPreference` 0.85: failed.** Live results were mixed, but only because of outside load on the local host. With both hosts idle, the scoring gives five local picks in a row for this pair.

**Second attempt, at the 0.25 default: passed.** Both hosts were idle (`load1` 0.25 on the local host, 0.0 on the remote one). One Claude agent made five real calls in about 17 s, which chose remote, local, local, local, remote. Its two remote workspaces were then archived with `release_host`. This was one run.

A unit test now checks that five calls on two idle hosts do not all stay local at the default settings. It fails at 0.85.

### 7. Claude and Codex

One run each. The request asked for another agent on the least busy machine to run `git rev-parse HEAD`, and named no tool. Both callers, in their default permission mode, ran a dry run, called `pick_host`, called `create_agent` for a Claude Haiku agent in `auto` mode (the request set that), received the hash and called `release_host`. Both asked for approval before `pick_host`.

The script answering approvals allowed only this plugin's tools, `create_agent` and that command. It denied `list_hosts` for Claude, and `list_profiles` and `get_agent_status` for Codex, which may have steered them.

The choice took 323 and 325 ms, the whole `pick_host` call 991 and 1158 ms. Afterwards the remote host had two more archived agent records and no new workspace, project or terminal. Each release leaves its `hb-...` branch in the mapped checkout, as documented.

### 8. Web app

Panel against a reading over SSH, taken before and after pressing Refresh (438 ms):

| | Local, panel | Local, SSH | Remote, panel | Remote, SSH |
| --- | --- | --- | --- | --- |
| Load / CPUs | 5.61 / 20 | 5.61 / 20 | 0.03 / 8 | 0.03 / 8 |
| Memory available, GB | 33.8 of 61.2 | 33.9 of 61.2 | 14.0 of 15.6 | 14.0 of 15.6 |
| Swap used, GB | 8.0 of 8.0 | 8.0 of 8.0 | 0.0 of 8.0 | 0.0 of 8.0 |
| CPU pressure | 57.55% | 57.55% | 0.00% | 0.00% |

- Opening the panel started nothing.
- With the local host chosen, one press started one agent in the workspace's own checkout, in the mode typed in the Mode field, after 1.36 s. The remote host was unchanged.
- With the remote host chosen (`localPreference` 0.25), one press started one agent in a new worktree after 2.40 s. **Open agent** worked in both cases.
- In a dirty workspace the panel showed "Not used: the working tree has uncommitted changes".
- A provider that does not exist, with the local host chosen, showed the reason and kept the prompt.

Screenshots were taken and kept outside the repository, because they show host names.

## Other live checks

- **Concurrent remote starts.** Three starts sent within 24 ms, to a mapped checkout that did not yet have the commit, all succeeded in 1.8 to 2.9 s with three worktrees at local HEAD (`localPreference` and `recentPlacementLoad` set to 0).
- **Failure after the remote worktree exists.** A start with a provider that does not exist, sent to the remote host over the plugin's RPC with the same two settings, reported the failed step and archived the worktree it had made. The remote host was unchanged.

## Reviews

An adversarial review and a security review (including a Codex pass) both completed. No critical or high finding was left open. Fixed in `e5c61aa`: concurrent fetches into one checkout failing each other (high), a planted bare repository running commands in the plugin's `git` calls (high), deleted branches blocking a fetch, a working tree changing while load was read, old remote daemons stopping agents on archive, late cancellation and terminal cleanup, a duplicate `branch.<name>.remote` value, and missing test cover for cleanup after an unexpected error.

## Not tested

On either version, unless noted:

- Hosts that are not Linux, and a host short of memory.
- A remote daemon older than 0.22, and a worktree directory the daemon cannot remove (unit tests only).
- Cancelling a call on live hosts.
- A real network partition. Unreachable hosts were a closed port, suspended processes and a suspended tunnel.
- A Codex agent as the remote agent.
- The desktop and mobile apps. The panel was driven in the web app in a headless Chromium.
- On 0.2.0, a start from the panel that chooses the local host, and a hostile branch or tag on `origin` with a live daemon (temporary repositories only).
- The panel with an unreachable host or an over-long prompt, and pressing Start in a dirty workspace: not on 0.2.0, nor on the tested 0.1.0 commit.
- On 0.2.0: a dry run that would choose a remote host, concurrent remote starts, and a restart of the remote daemon during a start.
- Long parallel builds started through the plugin.

## Speed

Choices on 0.1.0 took 37 to 554 ms with the remote host responsive. The shortest ones ruled it out without probing it. [Tuning](tuning.md) has the larger sample.
