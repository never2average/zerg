# zerg

A multiplayer AI platform. It is the protocol between the harnesses of different functions in a company, and it holds no task knowledge: no models, connectors, workflow engine or chat.

Status: the platform runs end to end on one machine. Every box in the diagram is built and tested, against Postgres and an S3-compatible store; nothing has been deployed anywhere else. What is missing is listed at the end.

## Architecture

```mermaid
flowchart TB
  subgraph local["LOCAL DEVICE — users' laptops"]
    h["Active harness<br/>one per user"]
    tracker[("Local TODO list tracker")]
    vault[("Local key vault")]
    h --- tracker
    h --- vault
  end
  subgraph cloud["CLOUD — zerg server"]
    crons["Crons Master"]
    subgraph compute["COMPUTE AREA — cloud agents"]
      agents["Cloud agents<br/>each a harness with its own account"]
    end
    api["API Plane<br/>MCP server"]
    identity["Identity Plane"]
    lib["Harness Library"]
    db[("Supabase")]
    store[("Object Store")]
    crons -- "starts" --> agents
    agents -- "MCP" --> api
    api --> identity
    api --> lib
    api --> db
    api --> store
  end
  h -- "MCP" --> api
  classDef perim fill:none,stroke:#555,stroke-width:2px,stroke-dasharray:6 4
  class cloud,local,compute perim
```

The fences, drawn dashed:

- **Cloud:** the zerg server. The API plane is the only thing that reaches identity, the harness library and storage.
- **Compute area:** a fence inside the cloud, where cloud agents run. The crons master starts them. Each is a harness with its own account and a key that lasts one run, and it reaches state the way a laptop does: over MCP, through the API plane.
- **Local device:** each user's laptop, with their active harness, its local TODO list tracker and its local key vault.

Each team's own data and platforms sit outside the fences. A harness reaches them with a signed grant from the owning team, never through zerg.

| Component | Role |
|---|---|
| API Plane | The only path to stored state. Serves the MCP server that harnesses mount. |
| Identity Plane | People, accounts, devices, keys, delegation, revocation. |
| Harness Library | Every harness in the company, each a fork of pi (pi.dev) with its own account, TODO list and sessions. A person picks one as their active harness and runs it on their laptop. |
| Supabase | Postgres system of record. |
| Object Store | Session transcripts (JSONL). Anything that speaks S3: Supabase Storage, MinIO, AWS. |
| Crons Master | Schedules that start background agents. |
| Compute Area | A fence inside the cloud for cloud agents. Each is an ordinary harness with its own account, and reaches state only through the API plane. |
| Local key vault | On each device: one encrypted file holding the key to the API plane and the person's own keys (model providers, their function's systems). The same on every OS; locked with a passphrase or a device key. Nothing in it is sent to the platform. |
| Local TODO list tracker | On each device, per harness: a copy of its TODO list and its function's inbox as the API plane last gave them, the harness's own working notes (never sent), and an outbox of TODOs raised while the platform was out of reach, sent in order when it is back. The platform stays the source of truth. |

A person's active harness runs on their own laptop. They can switch to any existing harness in the library they are allowed to use, and pick up its TODO list and sessions.

## Stored state

[`packages/schema/platform.schema.json`](packages/schema/platform.schema.json) (JSON Schema 2020-12) describes one workspace. It has seven lists:

| List | What it is |
|---|---|
| `people` | Humans in the company, each with the harness they currently have active. Global, so budget members can be anyone. |
| `functions` | Measures, optimized workflows, and what the function owns: resources (money, compute, people's time, data, platform access), budgets, context, approval rules. |
| `harnesses` | The harness library. Each harness has one account and a TODO list: the TODOs it raised under the four headings, and its sessions. |
| `artifacts` | Versioned documents with sections owned by functions. An initiative is an artifact flagged as one. |
| `enums` | The company's registry of values, with the meaning the platform reads (pending, held, positive, negative, void; period lengths). |
| `consumptions` | Append-only double-entry ledger: every draw names the resource it takes from and the budget or approved TODO it counts against. |
| `changes` | Version history for every stored value without its own event history. |

Sessions are owned by the TODO list they sit under, not by the person who started them, and carry a device tag.

Only structural kinds are fixed in the schema. Every other allowed value comes from the enum registry.

## Repository layout

A bun workspace monorepo. Each box in the diagram that zerg runs is an app; code shared between them is a package.

```
apps/
  api/        API plane: MCP server over streamable HTTP, and the checks JSON Schema cannot do
  identity/   Identity plane: keys, devices, active harness, delegation and revocation
  crons/      Crons master: turns due schedules into queued runs
  compute/    Compute area: runs background agents as their harness, with a key that lasts one run
packages/
  schema/     Workspace schema and shape validator
  db/         The Postgres connection and the change history
  harness/    The harness users run on their device: pi (pi.dev) set up to connect to the API plane
  tracker/    The local TODO list tracker: mirror, private notes and offline outbox, one file per harness
  vault/      The local key vault: one encrypted file, the same on every operating system
supabase/
  migrations/ Postgres tables
scripts/      Migrator, and the end-to-end check of a running stack
test/         Settings the whole test suite shares
Dockerfile, docker-compose.yml   One image for every server; the whole platform on one machine
```

## What a harness can do

The API plane exposes these MCP tools. Every call is made as the caller's active harness.

| Area | Tools |
|---|---|
| Identity and company | `whoami`, `company`, `enums` |
| Harness library | `harness_library`, `harness_switch` |
| TODOs | `inbox`, `todo_list`, `todo_get`, `todo_raise`, `todo_resolve`, `todo_set_state` |
| TODOs after raising | `todo_link`, `todo_unlink`, `todo_handover`, `todo_reroute`, `todo_escalate`, `todo_void`, `todo_accept` |
| Questions answered from the graph | `waiting`, `cycles`, `stale_approvals`, `over_limit` |
| Ledger | `draw`, `refund`, `grant_check` |
| Artifacts | `artifact_list`, `artifact_get`, `artifact_create`, `artifact_write_section`, `artifact_set_status` |
| Initiatives | `artifact_relate`, `artifact_unrelate`, `artifact_block`, `artifact_unblock`, `initiative` |
| Sessions | `session_start`, `session_end`, `session_append`, `session_read`, `session_list`, `session_share`, `session_unshare` |
| What a function owns | `resource_create`, `resource_update`, `context_set`, `context_remove`, `approvals_set`, `measures_set`, `optimized_set` |
| Enum registry | `enum_create`, `enum_set_owner`, `enum_value_add`, `enum_value_update` |
| Background agents | `schedule_create`, `schedule_update`, `schedule_delete`, `schedule_list`, `run_now`, `run_list` |
| Devices and keys | `device_list`, `key_revoke`, `device_revoke` |
| Workspace admin | `admin_list`, `admin_set`, `function_create`, `function_update`, `person_add`, `person_set_harness`, `member_set`, `member_end`, `harness_create`, `harness_set_players`, `harness_revoke`, `harness_set_delegation`, `device_enrol`, `resource_transfer` |
| History | `audit` |

Rules the server enforces:

- A resource request always goes to the function that owns the resource, and only that function can decide it, for as long as it owns it. A resource does not change owner while an approval its owner gave can still be drawn on.
- A draw is refused if it would pass a budget's limit or an approval's amount; an approval given with a counter approves the counter. An approved budget change is applied and versioned at once, and changes only the fields it asked to change. A deleted budget stays on record with the `expires_at` that ended it.
- A section can be written only by the function that owns it, and every version of it is in the change history. Ledger, history and transcript rows cannot be edited.
- What a function owns (resources, context, approval rules, measures, schedules of its harnesses) is changed only by its current members, acting as one of its harnesses. The same holds for deciding in its name: resolving, holding, rerouting or voiding a TODO addressed to it. A membership that has ended ends the use of the function's shared harnesses at the person's next call.
- What a harness runs unattended is decided only by someone who may use that harness: its own person, or one of its players.
- What the schema would not accept (an id that is not an id, a date without its offset, a section without its artifact) is refused when it is sent, so everything stored exports in the schema's shape.
- A workspace admin sets up the company: functions, people, the harness library, devices. The first person in a workspace is its first admin. Being an admin gives no say over what a function owns; the one exception is moving a resource to another function.
- A session belongs to the TODO list of the harness it was started under. Others read it only if that harness shared it, or if a TODO that harness raised to their function points into it or offers it; the answer to such a TODO is also written into the session as a line.
- A decision is taken back only by the function that made it (`todo_void`, or approving a TODO that revises it, which is therefore always addressed to that same function). A TODO is replaced only by its requester. A grant is good only while its approval holds: `grant_check` says whether it does.

## Run it

Needs bun 1.3, Node 22.19 or newer (for pi) and Docker.

### With docker compose

```
bun install
bun run up                                # builds the image and starts everything; waits until it is healthy
docker compose exec api bun apps/api/src/bootstrap.ts "Acme" "Engineering" "Your Name"    # prints a device key, once

bun run zerg login --url http://localhost:58787 --key <key>
bun run zerg                              # the harness: pi, connected to the API plane
bun run down                              # stops it; data stays in the volumes (docker compose down -v removes it)
```

`bun run up` starts Postgres, MinIO, a one-off migration step, the API plane, the crons master and the compute area. Ports are bound to this machine only: API plane on 58787, Postgres on 55432, MinIO on 59000 (console 59001). The passwords in `docker-compose.yml` are for local use.

The person bootstrapped is the workspace admin. From there the company is set up through the harness, over MCP: `function_create`, `person_add`, `device_enrol` (which returns the next person's key), `resource_create`, `schedule_create`.

Background agents run pi inside the compute container, so they need a model: set `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `OPENROUTER_API_KEY` where you run compose, and it is passed to the compute area only.

Each run gets a home directory and a working directory of its own, removed when it ends, and only a short list of the compute area's variables: `PATH` and the like, the connection for that run, and the model provider keys named in `ZERG_AGENT_ENV`. It is never given `DATABASE_URL` or the object store keys. This is not a sandbox: the agent runs as the same operating-system user as the compute area, so run the compute area somewhere that holds nothing else.

### Servers on this machine, without containers

```
bun install
bun run services                          # only Postgres and MinIO from the compose file; or use your own
cp .env.example .env                      # every setting is described there
bun run db:migrate
bun run bootstrap "Acme" "Engineering" "Your Name"
bun run api                               # API plane on :8787
bun run crons                             # crons master
bun run compute                           # compute area
```

Run each of the last three in a terminal of its own; bun reads `.env` by itself. `.env.example` as it stands is set for the compose services of the second line (`DATABASE_URL=postgres://zerg:zerg@localhost:55432/zerg`, `ZERG_OBJECT_STORE_URL=s3://zerg-sessions`, `S3_ENDPOINT=http://localhost:59000`, `S3_ACCESS_KEY_ID=zerg-local`, `S3_SECRET_ACCESS_KEY=zerg-local-secret`, and a `ZERG_GRANT_SECRET` for local use), so the steps work as written; with a Postgres or object store of your own, change those lines. Against Supabase, use its Postgres connection string and its Storage S3 endpoint and keys; `supabase db push` and `bun run db:migrate` keep the same record of what has run.

The API plane answers `/health` (the process is up) and `/ready` (Postgres is reachable). It will not start with a setting missing, and says which.

## Test it

```
bun run typecheck
bun run services                          # the object store the tests write to (and a Postgres, if you want it)
createdb zerg_test
DATABASE_URL=postgres://localhost:5432/zerg_test bun run test
```

The tests go over real MCP against a real Postgres and a real object store; the harness tests start the real launcher and pi against a scripted model, so no model key is needed. Give the suite an empty database, or one it has used before: it refuses any other, because it closes queued runs and switches schedules off. It applies the migrations itself. Every other setting has a default in [`test/env.ts`](test/env.ts), which is the one place they live. To use the compose Postgres instead of your own: `docker compose exec postgres createdb -U zerg zerg_test`, then `DATABASE_URL=postgres://zerg:zerg@localhost:55432/zerg_test`.

```
bun run e2e
```

builds the image, starts the compose stack with a stub in place of the model, and drives it from outside: a company set up over MCP, approvals, draws, a budget, an artifact, a session answered in place, a run asked for now and a run fired by a schedule. It leaves the stack running with the stub agent; `bun run up` puts the real harness back.

## Not built yet

- Row level security policies. Every table has it switched on with no policies, so only the API plane's service connection can read or write.
- A way for an owning system to check a grant without a key to the platform. `grant_check` says whether a grant still holds (signed here, not expired, its approval not taken back, the resource still with the function that approved), and the owning system needs a harness key to call it. `verifyGrant` in `apps/api/src/todos.ts` checks only signature and expiry, and needs the signing secret.
- A sandbox for background agents. A run has its own directories and a short environment, and runs as the same operating-system user as the compute area.
- A sweep for memberships that end on a date. Someone whose membership has ended is moved off the function's shared harness the next time their key is used, and can do nothing through it before then; until that call the stored `active_harness` still names it.
- Artifact section content in the object store. Sections are kept in Postgres; `content_uri` is in the schema but nothing writes it.
- Redacting a session. The `redacted` flag is stored and exported; nothing sets it and reads do not look at it.
- Undoing an approved budget change when its TODO is voided. The void is recorded; the budget stays as changed.
- Removing a person's own harness when their membership ends. `member_end` ends the membership; an admin has to call `harness_revoke` as well.
- A stored difference between a shared harness and a background one. A library harness becomes a background agent by getting a schedule or a key of its own.
- Paging in the derived reads. `waiting`, `cycles`, `stale_approvals`, `over_limit` and `initiative` load the workspace's TODOs on every call. `over_limit` uses a budget's current period length, not its history.
- A shared rate limit. The limit is 1200 requests a minute per key, counted in each API process, and there is none before a key is proven.
- Sending a transcript after the harness has exited. Lines not accepted while pi runs stay in the local session file; resuming an old pi session starts a new platform session. A line over a million characters is replaced by a note.
- Acting on a TODO from the harness's own commands. `/inbox` and `/todos` list; the model does the rest through the tools.
- A source fork of pi. The harness is pi as a pinned dependency with one extension.

Not exercised, though the code is there: a real model provider (the harness and the compute area were run with a scripted model), Supabase Postgres and Supabase Storage (tested against Postgres 17 and MinIO), the Supabase CLI against `supabase/config.toml`, and the GitHub Actions workflow.
