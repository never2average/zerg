# harness

The harness a person runs on their own device: pi (pi.dev) set up to work through a zerg API plane. `zerg` is a launcher around pi. It gives pi its own config directory, mounts the API plane as an MCP server, and loads one extension that registers each session, sends its transcript, and adds a few commands.

This uses pi as a pinned dependency (`@earendil-works/pi-coding-agent`). It is not yet a source fork.

## Install

Needs bun and Node 22.19 or newer (pi runs on Node).

```
bun install                      # at the repo root
bun run zerg status              # the launcher; same as: bun packages/harness/src/cli.ts status
```

To type `zerg` anywhere, add an alias: `alias zerg="bun /path/to/zerg/packages/harness/src/cli.ts"`.

## Log in

You need the URL of your company's API plane and a device key. A key is issued once, when a device is enrolled (`bun run bootstrap` for the first person; after that a workspace admin enrols devices with the `device_enrol` tool), and belongs to one person on one device.

```
zerg login --url https://zerg.example.com --key zk_KEY-12_...
ZERG_KEY=zk_KEY-12_... zerg login --url https://zerg.example.com     # keeps the key out of shell history
```

`login` checks the key against the API plane, then saves the URL to `~/.zerg/config.json` and the key to the local key vault.

```
zerg status      # API plane, harness, function, person, device, inbox count, harnesses you can switch to
zerg logout      # removes the connection and the platform key
zerg logout --revoke   # also ends the key on the platform, for a device you are giving up
```

`status` exits 0 only when the API plane is reachable and accepts the key. `logout` makes this device forget the key; the key itself stays valid until it is revoked, which `logout --revoke` does (the `key_revoke` tool; a workspace admin can also revoke any key or a whole device).

`ZERG_HOME` moves everything from `~/.zerg` to another directory. `ZERG_API_URL` and `ZERG_KEY`, when both are set, are used instead of the saved file (this is how a background agent runs with no file at all).

## Run

```
zerg                       # interactive
zerg -p "ask Finance ..."  # one prompt, print the answer, exit
```

Everything after `zerg` is passed to pi unchanged, so every pi option works. pi's own files live in `~/.zerg/agent` (not `~/.pi`): model logins, settings, sessions, extensions. The first time, pick a model with `/login` and `/model` as in any pi; the zerg platform does not provide models.

Each start rewrites three things in `~/.zerg/agent`: the `zerg` entry in `mcp.json`, `extensions/zerg.ts` and `APPEND_SYSTEM.md` (how to work with other functions). Other entries in `mcp.json` are kept.

Inside a session:

| | |
|---|---|
| status line | `harness · function · inbox N`, refreshed after every run |
| `/whoami` | harness, function, person, device, API plane, platform session |
| `/inbox` | open TODOs other harnesses have addressed to your function |
| `/todos` | your harness's open TODOs under the four headings; `/todos all` includes finished ones |
| `/switch` | pick another harness from the library; `/switch <id or name>` without the picker |

The model reaches the platform through the MCP tools `mcp__zerg__*` (`company`, `todo_raise`, `inbox`, `draw`, ...). The commands above are for you and call the same tools.

## Switch harness

Your active harness is yours as a person, not this device's: switching here switches it on every device you use, and every later call acts as the new harness.

`/switch` lists the harnesses you may use (your own, ones you are a named player of, and shared ones of functions you belong to). When you pick one, the harness:

1. sends the rest of the transcript and ends the platform session under the old harness,
2. asks the API plane to switch,
3. registers a new platform session under the new harness and tells you who you now are.

The pi conversation carries on; on the platform it is two sessions, each owned by the TODO list of the harness it was held as. The same happens if the model calls `harness_switch` itself, or if you switch from another device mid-session (noticed at the next upload).

## What is sent to the platform

- **Tool calls.** Whatever the model or a command passes to a `mcp__zerg__*` tool, with your key as the bearer token.
- **Session registration.** `session_start` when a pi session starts and `session_end` when it closes. The platform records the harness, person and device from the key.
- **The transcript.** pi writes each session as a JSONL file under `~/.zerg/agent/sessions`. After each turn, at the end of each run and at shutdown, the lines added since the last upload are sent with `session_append {id, lines, after}`, as pi wrote them (`after` is the last line the harness knows is stored, so a batch whose answer was lost is not stored twice when it is sent again). That is the whole conversation: your prompts, the model's replies and thinking, tool calls and their results (file contents and command output included). Sessions started with `--no-session` have no file, so they are registered but no transcript is sent. A background agent in the compute area is the same harness with a key that lasts one run: its transcript is sent the same way, and the staging file is removed when the run ends.

Nothing else leaves the device through zerg. Model requests go straight from pi to the model provider you logged in to.

Uploading never holds up or stops a session. Calls to the API plane are made in the background with a 10 second limit (`ZERG_API_TIMEOUT_MS` changes it); if one fails, the lines stay pending and are tried again at the next turn, and after a call that got no answer in time nothing more is tried for half that limit. Only shutdown waits for the upload, and it gives up once the API plane has accepted nothing for longer than one call may take. The launcher passes SIGTERM and SIGHUP on to pi and waits for it, so stopping `zerg` still ends the session in order. Limits of the current build:

- Lines still pending when pi exits with the API plane unreachable are not sent later. They remain in the local session file.
- Resuming an old pi session registers a new platform session and sends that file from the start.
- A single line over 1,000,000 characters (the API plane's limit, typically an entry carrying an image) is replaced by a short `zerg_omitted` note with the entry's type and id.

The launcher passes the key to pi in the `ZERG_KEY` environment variable, which is how pi's MCP client fills in the bearer header. Commands the model runs in pi's shell tool inherit that environment.

## Tests

`test/e2e.test.ts` runs the real launcher and the real pi against the API plane in-process, a real Postgres, and a scripted OpenAI-compatible model server, so no model key is needed:

```
DATABASE_URL=postgres://localhost:5432/zerg_test ZERG_GRANT_SECRET=test ZERG_OBJECT_STORE_URL=s3://zerg-sessions bun test packages/harness
```

## Local TODO list tracker

The tracker (`packages/tracker`) keeps one file per harness on this device, in `~/.zerg/tracker/`, readable only by you. It holds three things:

- **Mirror.** The harness's open TODOs and its function's inbox, refreshed when a session starts and after each agent run. `/todos` and `/inbox` show the live lists; when the API plane cannot be reached they show the mirror and say how old it is.
- **Notes.** The harness's own working list (`/notes`, and the `local_notes` tool for the model). Notes never leave the device.
- **Outbox.** TODOs raised while the API plane was out of reach (the `todo_raise_later` tool). They are raised in order as soon as it is back. One the platform refuses stays in `/outbox` with the reason until you drop it with `/outbox drop <id>`.

The platform stays the source of truth: a queued TODO has not been asked or approved. `zerg logout` removes the tracker.

## Local key vault

The vault (`packages/vault`) is one encrypted file in `~/.zerg/vault/`. It works the same on macOS, Linux and Windows: it uses only Node's crypto, no keychain or keyring. It holds the key to the API plane, and any keys of your own:

```sh
printf %s "$KEY" | zerg vault set ANTHROPIC_API_KEY   # the value comes from stdin, never an argument
zerg vault list                                       # names only; a value is never shown
zerg vault rm ANTHROPIC_API_KEY
```

Your own keys reach the harness as environment variables of the same name, which is where pi looks for provider keys. They are never sent to the platform.

A new vault is sealed with a random key kept beside it in a file only you can read. That protects against the vault file being copied on its own, and no more. `zerg vault lock` seals it with a passphrase instead: then nothing on the disk can open it, and zerg asks for the passphrase each time it starts (or reads `ZERG_VAULT_PASSPHRASE`). A forgotten passphrase cannot be recovered; `zerg vault destroy` removes the vault so you can log in again. `zerg logout` removes the platform key and leaves your own keys.
