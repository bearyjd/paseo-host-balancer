# Tuning on two real hosts

The cost of a host is `load1 / cpus + 0.5 * memory used share + 0.25 * swap used share`. The local host wins unless a remote one is cheaper by more than `localPreference`.

**The default stays at 0.25, although 0.85 fitted the timings below better.** The timed job was short and mostly single-threaded, which favours the host with faster cores. The plugin is for long, parallel builds and test runs that overload the local host, and those were not timed. At 0.85 the scoring would also keep five calls in a row local when these two hosts are idle. If your jobs look like the one below, a higher value will suit you better.

## Hosts and job

- Local host: 20 CPUs, already busy with other work (load 4 to 18), swap almost full.
- Remote host: 8 CPUs, idle apart from the load added for the test, swap unused.
- Job: `npm ci`, `tsc --noEmit` and the test suite of this repo (`--test-concurrency=2`), in a clone used for nothing else. The first run on each host was thrown away.
- Load levels: the local host at whatever load it had; the remote host with 0, 2 and 4 busy loops.
- Recorded before each run: CPU count, `load1`, memory, swap and CPU pressure (`some avg10` in `/proc/pressure/cpu`).

| Runs | n | Job time, median (min to max) | `load1 / cpus`, median |
| --- | --- | --- | --- |
| Local, its own load | 24 | 7.0 s (4.8 to 14.3) | 0.53 |
| Remote, idle | 6 | 8.5 s (8.2 to 8.7) | 0.02 |
| Remote, 2 busy loops | 6 | 9.4 s (8.8 to 10.0) | 0.29 |
| Remote, 4 busy loops | 5 | 11.0 s (10.9 to 11.2) | 0.52 |

No run failed.

## Method

A choice counts as right when the chosen host finished the job sooner, scored over pairs of one local and one remote run. Runs, not pairs, were split in two, alternating within each host and load level: 12 local and 9 remote runs to choose values, 12 local and 8 remote runs to test them. The pairs share runs, so they are far from independent. The sample is 41 runs, not the number of pairs.

The memory and swap weights were held at their starting values. With two hosts whose memory and swap shares hardly move, they cannot be told apart from `localPreference`. Only the preference (0 to 2 in steps of 0.05) and the CPU signal (`load1 / cpus` or CPU pressure) were fitted, taking the smallest preference among the best.

## Results on the runs held back for testing

| Rule | Right choice | Mean time lost per choice |
| --- | --- | --- |
| `load1`, preference 0.85 (fitted) | 84% | 0.26 s |
| CPU pressure, preference 0.70 (fitted) | 72% | 0.75 s |
| Always local | 72% | 0.75 s |
| `load1`, preference 0.25 (starting values) | 40% | 1.58 s |
| Always remote | 28% | 2.17 s |

`load1` stays. CPU pressure did no better than always choosing the local host.

## What this does not show

- The local CPU is faster per core, and the cost has no term for that. Its full swap also raises its cost by about 0.25, yet it still finished sooner in most pairs. `localPreference` absorbs both, so 0.85 describes this pair of hosts and this job.
- A higher preference spreads placements later. With two idle and otherwise equal hosts, the local one takes 4 calls in a row on 8 CPUs, or 9 on 20, before `recentPlacementLoad` sends one away. With the default 0.25 it is 2 and 3.
- One short, mostly single-threaded job. A long parallel build may favour the host with more idle CPUs.
- The local host's load was not controlled.
- One session of about 20 minutes. Runs alternate between the two halves, so neighbouring runs from the same busy spell land on both sides, and 84% is optimistic. The gap to the 40% of the starting values is wide enough to stand.
- Memory was never short, so the data says nothing about the memory weight.

`localPreference`, the weights and the other values can all be changed in the plugin's settings.

## Speed

From the plugin's own log during the 0.1.0 acceptance tests. On 0.2.0 a whole remote call takes longer: see [the results](RESULTS.md#020-live-run).

| Measure | n | Median | Max |
| --- | --- | --- | --- |
| Choice that read the load of both hosts | 26 | 0.43 s | 0.71 s |
| Whole call that prepared a remote workspace | 12 | 1.02 s | 1.61 s |

The target of a choice under 1 s is met. Calls that ruled the remote host out without probing it were faster and are not counted. The slowest parts are the two git round trips that the safety rules require: asking the remote for the branch tip during the choice (median 0.20 s) and fetching on the remote host before creating the worktree (median 0.28 s). Neither was cut.

With one registered host that accepted no traffic, the choice took 5.3 s, which is the 5 s probe deadline plus the rest of the choice.
