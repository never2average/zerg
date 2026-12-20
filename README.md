# zerg

A multiplayer AI platform. It is the protocol between the harnesses of different functions in a company, and it holds no task knowledge: no models, connectors, workflow engine or chat.

Status: design only. Nothing is implemented yet.

## Architecture

```mermaid
flowchart TB
  subgraph platform[zerg]
    crons[Crons Master]
    db[(Supabase)]
    store[(Object Store)]
    api[API Plane]
    identity[Identity Plane]
    lib[Harness Library]
    subgraph compute[Compute Area]
      bg1[background agent 1]
      bg2[background agent 2]
    end
    crons --> compute
    compute --> api
    api -- mcp into harness --> lib
  end
  u1[User 1] <--> lib
  u2[User 2] <--> lib
```

| Component | Role |
|---|---|
| API Plane | The only path to stored state. Serves the MCP server that harnesses mount. |
| Identity Plane | People, accounts, devices, keys, delegation, revocation. |
| Harness Library | What users run. Mounts the API plane's MCP server into their own harness. |
| Supabase | Postgres system of record. |
| Object Store | Session transcripts (JSONL) and artifact section content. |
| Crons Master | Schedules that start background agents. |
| Compute Area | Hosted background agents. Each is an ordinary harness with its own account. |

Users and background agents are the same kind of client: both go through the harness library or the API plane, and neither touches Supabase or the object store directly.

## Stored state

[`schema/platform.schema.json`](schema/platform.schema.json) (JSON Schema 2020-12) describes one workspace. It has seven lists:

| List | What it is |
|---|---|
| `people` | Humans in the company. Global, so budget members can be anyone. |
| `functions` | Measures, optimized workflows, and what the function owns: resources, budgets, context, approval rules. |
| `harnesses` | One account each, plus its TODO list: the TODOs it raised under the four headings, and its sessions. |
| `artifacts` | Versioned documents with sections owned by functions. An initiative is an artifact flagged as one. |
| `enums` | The company's registry of values, with the meaning the platform reads (pending, held, positive, negative, void; period lengths). |
| `consumptions` | Append-only double-entry ledger: every draw names the resource it takes from and the budget or approved TODO it counts against. |
| `changes` | Version history for every stored value without its own event history. |

Sessions are owned by the TODO list they sit under, not by the person who started them, and carry a device tag.

Only structural kinds are fixed in the schema. Every other allowed value comes from the enum registry.
