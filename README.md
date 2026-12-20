# zerg

A multiplayer AI platform. It is the protocol between the harnesses of different functions in a company, and it holds no task knowledge: no models, connectors, workflow engine or chat.

Status: design only. Nothing is implemented yet.

## Architecture

```mermaid
flowchart TB
  subgraph local["LOCAL DEVICE PERIMETER — users' laptops"]
    h1["User 1 · active harness<br/>read · plan · write · tools"]
    h2["User 2 · active harness<br/>read · plan · write · tools"]
  end

  subgraph cloud["CLOUD PERIMETER — zerg server"]
    api["API Plane<br/>MCP server · validation"]
    identity["Identity Plane<br/>people · accounts · devices"]
    lib["Harness Library<br/>harnesses · TODO lists"]
    db[("Supabase<br/>Postgres")]
    store[("Object Store<br/>sessions · content")]
    crons["Crons Master"]
    subgraph compute["Compute Area"]
      bg1["background agent 1"]
      bg2["background agent 2"]
    end
    api -- "checks caller" --> identity
    api --> lib
    api --> db
    api --> store
    crons -- "starts" --> bg1
    crons -- "starts" --> bg2
    bg1 -- "same API as users" --> api
    bg2 --> api
  end

  subgraph owned["FUNCTION PERIMETER — team systems"]
    sys[("data · platform access")]
  end

  h1 <-- "MCP over HTTPS" --> api
  h2 <-- "MCP over HTTPS" --> api
  h1 -. "signed grant" .-> sys
  h2 -. "signed grant" .-> sys
  bg1 -. "signed grant" .-> sys

  classDef perim fill:none,stroke:#555,stroke-width:2px,stroke-dasharray:6 4
  class cloud,local,owned perim
```

Three perimeters, drawn dashed:

- **Cloud:** the zerg server. Everything the platform stores or runs is here.
- **Local device:** each user's laptop, where their active harness runs. What it reads, plans, writes and executes never leaves the device unless it is sent as a TODO, artifact or session.
- **Function:** each team's own data and platforms. They are reached with a signed grant and never pass through zerg.

| Component | Role |
|---|---|
| API Plane | The only path to stored state. Serves the MCP server that harnesses mount. |
| Identity Plane | People, accounts, devices, keys, delegation, revocation. |
| Harness Library | Every harness in the company, each with its own account, TODO list and sessions. A person picks one as their active harness and runs it on their laptop. |
| Supabase | Postgres system of record. |
| Object Store | Session transcripts (JSONL) and artifact section content. |
| Crons Master | Schedules that start background agents. |
| Compute Area | Hosted background agents. Each is an ordinary harness with its own account. |

A person's active harness runs on their own laptop and connects to the API plane over MCP. They can switch to any existing harness in the library they are allowed to use, and pick up its TODO list and sessions. Background agents are the same kind of client, hosted in the compute area. Neither touches Supabase or the object store directly.

A function's data and its access to other platforms stay in that function's own systems. Another function's harness reaches them by raising a TODO; the approval carries a grant that the owning system honours directly. zerg never holds the credential or proxies the data.

## Stored state

[`schema/platform.schema.json`](schema/platform.schema.json) (JSON Schema 2020-12) describes one workspace. It has seven lists:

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
