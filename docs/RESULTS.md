# Version 1 results

Run on 2026-12-23 against commit `e5c61aa`, the last commit that changes code. Paseo 0.22.1 on two Linux hosts: a **local host** with 20 CPUs, busy with other work and with its swap full, and a **remote host** with 8 CPUs, mostly idle. The plugin ran in a throwaway Paseo home on the local host, listening on loopback with the relay off.

**Seven of the eight acceptance tests passed. Test 6 failed.** Some runs used a `localPreference` below the shipped 0.85, and each of those says so.

## Automated checks

| Check | Result |
| --- | --- |
| Typecheck, server and client | No errors. |
| `npm test` | 210 pass, 0 fail, 0 skipped. |
| Guards added after review | Each was removed or broken in a scratch copy: all 19 mutants made a test fail. |

## Acceptance tests

| # | Test | Result |
| --- | --- | --- |
| 1 | A dry run names the host a hand calculation names, and creates no worktree or agent | Pass |
| 2 | A clean, pushed branch is placed on the remote host, and the agent there reports the local HEAD | Pass, with `localPreference` 0.25 |
| 3 | A dirty tree, an unpushed commit and a detached HEAD are each refused for remote | Pass |
| 4 | A repository missing from the project map is refused for remote | Pass |
| 5 | An unreachable registered host is skipped at the 5 s deadline and named | Pass |
| 6 | Five calls in a row do not all choose the same host when both qualify | **Fail** |
| 7 | Claude and Codex agents both complete a call and leave nothing but the probe workspace | Pass, with `localPreference` 0.25 |
| 8 | The button in the web app starts an agent, and the panel's numbers match SSH | Pass |

### 1. Dry run

Hand calculations just before and after the call gave 0.975 and 0.963 for the local host and 0.130 and 0.124 for the remote one. Both gaps were under 0.85, so the local host should win. The plugin chose it (0.96 against 0.13) in 486 ms, and nothing new appeared on either host. The gap was close to the threshold.

An earlier dry run, the first ever on that remote host, **did create something**: the background probe workspace and the project for it, because neither existed yet. Its hand calculations fell on both sides of the threshold, so it settled nothing.

### 2. Remote placement

With the panel's button, the agent started in a new worktree on the remote host, ran `git rev-parse HEAD` and replied with the local HEAD. The prompt did not contain the hash. The Claude and Codex runs of test 7 got the same hash from their remote agents.

At the shipped `localPreference` the local host would have been chosen at that moment (cost 0.73 against about 0.05).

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

### 6. Spreading five calls: failed

At shipped settings, five separate calls within 81 s, with the local load between 20 and 29 from other work, chose remote, remote, remote, remote, local. An earlier run chose local, local, local, remote, local, after three forced remote placements had skewed the recent counts. Two runs of four calls at similar load all chose remote.

Those mixed results came from the outside load. With both hosts idle, the shipped scoring code gives **five local picks in a row**, for this pair and for a 20 CPU against an 8 CPU host with no memory in use. The test is therefore not claimed as passed.

The settings were not changed, so that the tested code stayed the shipped code. It is a choice for the owner: with `localPreference` at 0.85, the fifth idle call goes remote if `recentPlacementLoad` is above 2.23 for this pair's memory and swap, or above 4.25 with no memory or swap difference. Both figures are computed, not measured, and `recentPlacementLoad` 2 is the current default. Lowering `localPreference` also works, but [tuning](tuning.md) shows it picking the slower host more often.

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

An adversarial review and a security review (including a Codex pass) both completed. No critical or high finding is open. Fixed in `e5c61aa`: concurrent fetches into one checkout failing each other (high), a planted bare repository running commands in the plugin's `git` calls (high), deleted branches blocking a fetch, a working tree changing while load was read, old remote daemons stopping agents on archive, late cancellation and terminal cleanup, a duplicate `branch.<name>.remote` value, and missing test cover for cleanup after an unexpected error.

Still open:

| Severity | Finding |
| --- | --- |
| Medium | Test 6, above. |
| Medium, partly addressed | A repository's `paseo.json` scripts run on the remote host. This is documented, but there is no opt-in or refusal. |
| Medium, partly addressed | A plugin reload or daemon restart during a remote start can leave a worktree or agent behind. Ids are logged; nothing cleans them up. |
| Low | The `pick_host` answer tells every caller that unattended work needs `auto` for Claude or `full-access` for Codex, including a caller that is itself restricted. Only a sentence asks it not to exceed what the user granted. |
| Low | The mapped checkout's `origin` is not compared with the project map key, and scp-like URLs with absolute and relative paths share a key. |
| Low | A workspace is taken as the probe workspace by its title. |
| Low | The panel forgets a start's outcome after 50 newer starts. |
| Low | The panel's overview gives up after 25 s, while `probeDeadlineMs` can be set up to 60 s, and listing hosts has no limit of its own. |
| Limit | Anything that can write `.git/config` can make the plugin's `git` calls run commands. |
| Unverified | Error text from the host connection is passed on without redaction. It was not checked whether it can ever carry connection secrets. |

## Not tested

- Hosts that are not Linux, more than one remote host, and a host short of memory (unit tests only).
- A remote daemon older than 0.22, and a worktree directory the daemon cannot remove (unit tests only).
- Cancelling a call, or reloading the plugin or restarting a daemon during a start, on live hosts.
- A real network partition. Unreachable hosts were a closed port and suspended processes.
- A Codex agent as the remote agent, on this commit.
- The desktop and mobile apps. The panel was driven in the web app in a headless Chromium.
- On this commit, the panel with an unreachable host or an over-long prompt, and pressing Start in a dirty workspace.
- Spreading with both hosts truly idle. The five local picks are computed.

## Speed

Choices on this commit took 37 to 554 ms with the remote host responsive. The shortest ones ruled it out without probing it. [Tuning](tuning.md) has the larger sample.
