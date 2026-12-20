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
  api/              API plane: MCP server and server-side checks
  identity/         Identity plane
  crons/            Crons master
  compute/          Compute area: background agent runner
packages/
  schema/           Workspace schema and shape validator
  harness/          The harness users run on their device: a fork of pi (pi.dev)
supabase/
  migrations/       Postgres tables
```

Only `packages/schema` has code today.

```
bun install
bun run validate <workspace.json>
```
