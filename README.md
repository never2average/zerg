# zerg

A multiplayer AI platform. It is the protocol between the harnesses of different functions in a company, and it holds no task knowledge: no models, connectors, workflow engine or chat.

Status: design only. Nothing is implemented yet.

## Architecture

```mermaid
flowchart TB
  subgraph local["LOCAL DEVICE — users' laptops"]
    h["Active harness<br/>one per user"]
  end
  subgraph cloud["CLOUD — zerg server"]
    crons["Crons Master"]
    compute["Compute Area<br/>background agents"]
    api["API Plane<br/>MCP server"]
    identity["Identity Plane"]
    lib["Harness Library"]
    db[("Supabase")]
    store[("Object Store")]
    crons --> compute
    compute --> api
    api --> identity
    api --> lib
    api --> db
    api --> store
  end
  h -- "MCP" --> api
  classDef perim fill:none,stroke:#555,stroke-width:2px,stroke-dasharray:6 4
  class cloud,local perim
```

Everything flows down into the API plane. Laptops and background agents are the same kind of client, and the API plane is the only thing that reaches identity, the harness library and storage.

Each team's own data and platforms sit outside both perimeters. A harness reaches them with a signed grant from the owning team, never through zerg.

| Component | Role |
|---|---|
| API Plane | The only path to stored state. Serves the MCP server that harnesses mount. |
| Identity Plane | People, accounts, devices, keys, delegation, revocation. |
| Harness Library | Every harness in the company, each a fork of pi (pi.dev) with its own account, TODO list and sessions. A person picks one as their active harness and runs it on their laptop. |
| Supabase | Postgres system of record. |
| Object Store | Session transcripts (JSONL) and artifact section content. |
| Crons Master | Schedules that start background agents. |
| Compute Area | Hosted background agents. Each is an ordinary harness with its own account. |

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
  db/         The Postgres connection
  harness/    The harness users run on their device: pi (pi.dev) set up to connect to the API plane
supabase/
  migrations/ Postgres tables
```

## What a harness can do

The API plane exposes these MCP tools. Every call is made as the caller's active harness.

| Area | Tools |
|---|---|
| Identity and company | `whoami`, `company`, `enums` |
| Harness library | `harness_library`, `harness_switch` |
| TODOs | `inbox`, `todo_list`, `todo_get`, `todo_raise`, `todo_resolve`, `todo_set_state` |
| Ledger | `draw`, `refund` |
| Artifacts | `artifact_list`, `artifact_get`, `artifact_create`, `artifact_write_section`, `artifact_set_status` |
| Sessions | `session_start`, `session_end` |

Rules the server enforces: a resource request always goes to the function that owns the resource; only that function can decide it; a draw is refused if it would pass a budget's limit or an approval's amount; an approved budget change is applied and versioned at once; a section can be written only by the function that owns it; ledger and history rows cannot be edited.

## Run it

Needs bun, Node 22.19 or newer (for pi) and a Postgres database.

```
bun install
cp .env.example .env                      # set DATABASE_URL, ZERG_GRANT_SECRET, ZERG_OBJECT_STORE_URL
bun run db:migrate
bun run bootstrap "Acme" "Engineering" "Your Name"   # prints a device key, once
bun run api                               # API plane on :8787

bun run zerg login --url http://localhost:8787 --key <key>
bun run zerg                              # the harness: pi, connected to the API plane
```

Background agents: `bun run crons` and `ZERG_API_URL=http://localhost:8787 bun run compute`.

Tests run over MCP against a real Postgres: `DATABASE_URL=postgres://localhost:5432/zerg_test bun run test`.

## Not built yet

- Uploading session transcripts to the object store. Sessions are registered with their address and device, but nothing writes the file.
- An admin surface. Functions, people, resources and schedules are created through `apps/api/src/setup.ts`, not over MCP.
- Derived questions from the schema: who is waiting on whom, stale approvals, voiding a resolution, links added after a TODO is raised.
- Row level security policies. Every table has it switched on with no policies, so only the API plane's service connection can read or write.
