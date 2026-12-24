# Milestone 0 results

Run on 2026-12-23 with Paseo 0.22.1 on both hosts. The plugin ran in a throwaway Paseo home on the local host; the remote host was a real connected host.

| Check | Result | Evidence |
| --- | --- | --- |
| 1. A plugin lists hosts and creates an agent on the remote host | Pass | The remote host's own CLI listed the agent, and the agent replied with the nonce generated in the tool call. Creation took 265 ms. |
| 2. A plugin reads the remote host's load | Pass, through a terminal | Load 2.87 and 12183 MB available, against 2.87 and 12189 MB over SSH one second earlier. Readings took 141 and 209 ms. |
| 3. The tool appears in Claude and Codex agents | Pass, with limits below | Each agent called the tool and returned the nonce that the plugin logged. |

## What version 1 has to handle

- **No plugin RPC from a plugin.** `PaseoApi` has no public call for plugin RPCs, local or remote. `invokePluginRpc` exists only on the internal daemon client. Load is read by running a fixed command in a remote terminal.
- **A probe needs a workspace on the remote host.** Terminals belong to a workspace. This prototype opens a new background workspace per call and leaves it, so version 1 must reuse one or archive it.
- **No managed directories.** Creating a `managed_directory` workspace fails with "Projectless workspaces require a newer client", because the client a plugin gets does not advertise that capability. The error is misleading: the remote host still created the workspace, and it had to be found and archived by hand. Version 1 must open a real path, which the project map provides.
- **Opening a new path registers a project** on the remote host.
- **Codex asks for approval.** In its default mode, Codex stopped for permission before the tool ran. Claude was run with permissions bypassed, so whether it asks too is unknown.
- **Codex may not notice the tool.** With a prompt that forbade looking for it, Codex answered that it had no such tool. With a prompt that allowed tool discovery, it called it. One run each.

## Known defects in the prototype

Found in review and left in place, because version 1 replaces this code:

- The remote client is never disposed, so repeated calls use up connections.
- A call cancelled during the load read can still start the remote agent.
- The tool reports success when a step fails, and the 10 s probe limit is approximate.
- Hosts are matched by label, so two hosts with the same label are ambiguous.
- The tool accepts any absolute path on the remote host.

## Not tested

- A remote host that is offline, slow or not Linux (the probe reads `/proc`).
- Claude's default permission mode when calling the tool.
- Ownership: the remote agent was created without `parent`, so nothing here shows that the caller owns it or hears when it finishes.
- Real work on the remote host. The remote agent only echoed a nonce, with no mode set, so tool use and approvals there are unproven.
- Running beside other plugins. The test home had only this one.
- Remote agents other than Claude.
- A remote registration with fewer permissions; the one used had all of them.
