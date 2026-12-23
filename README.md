# paseo-host-balancer

A [Paseo](https://paseo.sh) plugin that places each new agent on the connected host that can run it and is least loaded.

**Status: prototype. Nothing usable yet.** The first milestone showed that a plugin can list hosts, create an agent on another host, read that host's load and offer a tool to agents. Choosing a host is not built yet. See [the results](prototype/RESULTS.md).

## Planned for version 1

- An agent tool, `spawn_balanced`, that checks the hosts, picks one, creates the agent there and says why.
- A project map: which hosts have each repo and its build tools.
- Scoring on load per CPU thread, available memory and swap use, preferring the local host when it is close.
- No remote placement when the branch has uncommitted or unpushed work.
- A dry run that shows the choice and starts nothing.

Paseo plugins run unsandboxed as the daemon user. Read the code before installing one.

## License

AGPL-3.0. See [LICENSE](LICENSE).
