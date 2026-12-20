# harness

The harness users run on their own device: pi (pi.dev), set up to connect to the API plane over MCP.

`zerg login --url <api-url> --key <key>` saves the connection; `zerg` starts pi with its own config directory (`~/.zerg/agent`), the zerg MCP server, an extension that registers each session, and a system prompt addition explaining how to work with other functions.

This uses pi as a pinned dependency. It is not yet a source fork.
