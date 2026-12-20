-- zerg: system of record. Mirrors packages/schema/platform.schema.json.
-- Only the API plane (service role) reads or writes these tables: row level
-- security is on for every table with no policies, so the anon and
-- authenticated roles that PostgREST exposes see nothing.

create sequence zerg_id_seq;

-- Platform-minted ids, unique across everything: PREFIX-number.
create function mint_id(prefix text) returns text
language sql volatile
set search_path = public
as $$ select prefix || '-' || nextval('zerg_id_seq') $$;

create function forbid_change() returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception '% is append-only', tg_table_name using errcode = 'restrict_violation';
end $$;

-- ───────────────────────── workspace, people, functions ─────────────────────

create table workspaces (
  id         text primary key default mint_id('WS'),
  name       text not null,
  created_at timestamptz not null default now()
);

create table people (
  id             text primary key default mint_id('PER'),
  workspace_id   text not null references workspaces(id),
  name           text not null,
  email          text,
  active_harness text  -- fk added once harnesses exists
);
create index on people (workspace_id);
create unique index on people (workspace_id, lower(email)) where email is not null;

create table functions (
  id           text primary key default mint_id('FN'),
  workspace_id text not null references workspaces(id),
  name         text not null,
  escalates_to text references functions(id),
  measures     jsonb not null default '[]',
  optimized    jsonb not null default '[]',
  unique (workspace_id, name)
);
create index on functions (escalates_to);

create table function_members (
  function_id  text not null references functions(id),
  person_id    text not null references people(id),
  role         jsonb,
  member_from  timestamptz,
  member_until timestamptz,
  primary key (function_id, person_id)
);
create index on function_members (person_id);

-- ───────────────────────── enum registry ────────────────────────────────────

create table enums (
  workspace_id text not null references workspaces(id),
  key          text not null,
  version      integer not null default 1,
  owner        text references functions(id),
  primary key (workspace_id, key)
);

create table enum_values (
  workspace_id text not null,
  key          text not null,
  value        text not null,
  label        text,
  terminal     boolean,
  next         text[],
  deprecated   boolean,
  initial      boolean,
  means        text check (means in ('pending', 'held', 'positive', 'negative', 'void')),
  months       integer check (months > 0),
  days         integer check (days > 0),
  primary key (workspace_id, key, value),
  foreign key (workspace_id, key) references enums (workspace_id, key)
);

-- ───────────────────────── harness library and identity ─────────────────────

-- One row is one harness: its account. The row's id is the account id.
create table harnesses (
  id           text primary key default mint_id('ACC'),
  workspace_id text not null references workspaces(id),
  function_id  text not null references functions(id),
  person_id    text references people(id),          -- set only for a personal harness
  name         text not null,
  description  text,
  kind         text not null default 'pi',           -- opaque to the platform
  delegated_by text references harnesses(id),
  created_at   timestamptz not null default now(),
  revoked_at   timestamptz
);
create index on harnesses (workspace_id);
create index on harnesses (function_id);
create index on harnesses (person_id);
create index on harnesses (delegated_by);

alter table people
  add constraint people_active_harness_fkey foreign key (active_harness) references harnesses(id);
create index on people (active_harness);

create table harness_players (
  harness_id text not null references harnesses(id),
  person_id  text not null references people(id),
  primary key (harness_id, person_id)
);
create index on harness_players (person_id);

create table devices (
  id           text primary key default mint_id('DEV'),
  workspace_id text not null references workspaces(id),
  person_id    text references people(id),           -- null for a compute-area machine
  kind         jsonb,
  label        text,
  enrolled_at  timestamptz not null default now()
);
create index on devices (workspace_id);
create index on devices (person_id);

-- A key identifies either a person on a device (acts as that person's active
-- harness) or a harness directly (a background agent). Only the hash is stored.
create table api_keys (
  key_id       text primary key default mint_id('KEY'),
  workspace_id text not null references workspaces(id),
  person_id    text references people(id),
  device_id    text references devices(id),
  harness_id   text references harnesses(id),
  secret_hash  text not null,
  created_at   timestamptz not null default now(),
  expires_at   timestamptz,
  revoked_at   timestamptz,
  last_used_at timestamptz,
  check ((person_id is not null) <> (harness_id is not null))
);
create index on api_keys (person_id);
create index on api_keys (device_id);
create index on api_keys (harness_id);

-- ───────────────────────── what a function owns ─────────────────────────────

create table resources (
  id              text primary key default mint_id('RES'),
  workspace_id    text not null references workspaces(id),
  function_id     text not null references functions(id),   -- the single owner
  name            text not null,
  class           jsonb not null,
  classification  jsonb,
  capacity        jsonb,
  capacity_period jsonb,
  access_levels   jsonb,
  person_id       text references people(id)
);
create index on resources (workspace_id);
create index on resources (function_id);
create index on resources (person_id);

create table budgets (
  id               text primary key default mint_id('BUD'),
  workspace_id     text not null references workspaces(id),
  function_id      text not null references functions(id),
  resource_id      text not null references resources(id),
  limit_quantity   numeric,
  limit_unit       jsonb,
  access           jsonb,
  period           jsonb,
  per_action_limit jsonb,
  starts_at        timestamptz not null default now(),
  expires_at       timestamptz,
  created_by       text references harnesses(id),
  deleted_at       timestamptz,
  check (limit_quantity is not null or access is not null),
  check ((limit_quantity is null) = (limit_unit is null))
);
create index on budgets (workspace_id);
create index on budgets (function_id);
create index on budgets (resource_id);
create index on budgets (created_by);

create table budget_members (
  budget_id text not null references budgets(id),
  person_id text not null references people(id),
  primary key (budget_id, person_id)
);
create index on budget_members (person_id);

-- ───────────────────────── artifacts ────────────────────────────────────────

create table artifacts (
  id            text primary key default mint_id('ART'),
  workspace_id  text not null references workspaces(id),
  title         text not null,
  kind          jsonb,
  parent        text references artifacts(id),
  opened_by     text references harnesses(id),
  status        jsonb,
  status_means  text check (status_means in ('pending', 'held', 'positive', 'negative', 'void')),
  due_at        timestamptz,
  version       integer not null default 1,
  is_initiative boolean not null default false,
  created_at    timestamptz not null default now()
);
create index on artifacts (workspace_id);
create index on artifacts (parent);
create index on artifacts (opened_by);

create table artifact_sections (
  artifact_id text not null references artifacts(id),
  key         text not null,
  title       text,
  owner       text not null references functions(id),
  content     text,
  content_uri text,
  updated_by  text references harnesses(id),
  updated_at  timestamptz,
  sources     text[] not null default '{}',
  version     integer not null default 1,
  primary key (artifact_id, key)
);
create index on artifact_sections (owner);
create index on artifact_sections (updated_by);

create table artifact_relations (
  id          bigint generated always as identity primary key,
  artifact_id text not null references artifacts(id),
  rel         text not null check (rel in ('depends_on', 'merged_into', 'split_from', 'follows', 'part_of', 'occurrence_of')),
  target_id   text not null references artifacts(id),
  section     text,
  at          timestamptz not null default now(),
  by          text references harnesses(id),
  ended_at    timestamptz
);
create index on artifact_relations (artifact_id);
create index on artifact_relations (target_id);
create index on artifact_relations (by);

create table artifact_events (
  id          bigint generated always as identity primary key,
  artifact_id text not null references artifacts(id),
  at          timestamptz not null default now(),
  by          text not null references harnesses(id),
  status      jsonb not null,
  version     integer,
  cause       text,
  note        text
);
create index on artifact_events (artifact_id, at);
create index on artifact_events (by);

create table context_entries (
  id          bigint generated always as identity primary key,
  function_id text not null references functions(id),
  topic       text not null,
  description text,
  artifact_id text references artifacts(id),
  contact     text references people(id)
);
create index on context_entries (function_id);
create index on context_entries (artifact_id);
create index on context_entries (contact);

create table approval_rules (
  id          bigint generated always as identity primary key,
  function_id text not null references functions(id),
  resource_id text references resources(id),
  up_to       jsonb,
  approvers   text[] not null
);
create index on approval_rules (function_id);
create index on approval_rules (resource_id);

-- ───────────────────────── TODOs ────────────────────────────────────────────

-- A TODO sits in the list of the harness that raised it (raised_by); its
-- heading is its type. state_means is the registry meaning of the state (or of
-- the outcome, for a state with none), kept by the API plane for the inbox.
create table todos (
  id            text primary key default mint_id('TODO'),
  workspace_id  text not null references workspaces(id),
  raised_by     text not null references harnesses(id),
  requester     text not null references harnesses(id),
  type          text not null check (type in ('context_clarification', 'approach_approval', 'resource_consumption_approval', 'resource_budget_crud')),
  to_function   text not null references functions(id),
  state         jsonb not null,
  state_means   text not null check (state_means in ('pending', 'held', 'positive', 'negative', 'void')),
  payload       jsonb not null,
  about         jsonb not null default '[]',
  for_artifact  text references artifacts(id),
  for_section   text,
  blocking      boolean,
  batch         text,
  resolution    jsonb,
  rerouted_from text references functions(id),
  created_at    timestamptz not null default now(),
  due_at        timestamptz
);
create index on todos (workspace_id);
create index on todos (raised_by);
create index on todos (requester);
create index on todos (rerouted_from);
create index on todos (for_artifact);
-- the inbox: open TODOs addressed to a function
create index todos_inbox on todos (to_function, created_at) where state_means in ('pending', 'held');

create table todo_links (
  id        bigint generated always as identity primary key,
  todo_id   text not null references todos(id),
  rel       text not null check (rel in ('depends_on', 'caused_by', 'supersedes', 'part_of', 'escalation_of', 'duplicate_of', 'handover_of', 'revises', 'invalidated_by')),
  target_id text not null references todos(id),
  at        timestamptz not null default now(),
  by        text references harnesses(id),
  ended_at  timestamptz
);
create index on todo_links (todo_id);
create index on todo_links (target_id);
create index on todo_links (by);

create table todo_events (
  id          bigint generated always as identity primary key,
  todo_id     text not null references todos(id),
  at          timestamptz not null default now(),
  by          text not null references harnesses(id),
  person      text references people(id),
  state       jsonb not null,
  outcome     jsonb,
  to_function text references functions(id),
  note        text,
  cause       text,
  requester   text references harnesses(id)
);
create index on todo_events (todo_id, at);
create index on todo_events (by);
create index on todo_events (person);
create index on todo_events (to_function);
create index on todo_events (requester);

create table todo_initiatives (
  todo_id     text not null references todos(id),
  artifact_id text not null references artifacts(id),
  primary key (todo_id, artifact_id)
);
create index on todo_initiatives (artifact_id);

create table todo_awaits (
  todo_id     text not null references todos(id),
  artifact_id text not null references artifacts(id),
  primary key (todo_id, artifact_id)
);
create index on todo_awaits (artifact_id);

create table artifact_blockers (
  artifact_id text not null references artifacts(id),
  todo_id     text not null references todos(id),
  primary key (artifact_id, todo_id)
);
create index on artifact_blockers (todo_id);

-- ───────────────────────── sessions ─────────────────────────────────────────

-- Owned by the TODO list of harness_id, not by whoever started it.
create table sessions (
  id           text primary key default mint_id('SES'),
  workspace_id text not null references workspaces(id),
  harness_id   text not null references harnesses(id),
  uri          text not null,
  device_id    text not null references devices(id),
  started_by   text not null references harnesses(id),
  person_id    text references people(id),
  redacted     boolean,
  visible_to   text[] not null default '{}',
  started_at   timestamptz not null default now(),
  ended_at     timestamptz
);
create index on sessions (workspace_id);
create index on sessions (harness_id);
create index on sessions (device_id);
create index on sessions (started_by);
create index on sessions (person_id);

create table todo_sessions (
  todo_id    text not null references todos(id),
  session_id text not null references sessions(id),
  primary key (todo_id, session_id)
);
create index on todo_sessions (session_id);

-- ───────────────────────── ledgers ──────────────────────────────────────────

-- Double entry: every row names the supply side (resource) and the demand side
-- (budget or approved TODO). A refund is a new row with reverses set.
create table consumptions (
  id           text primary key default mint_id('CON'),
  workspace_id text not null references workspaces(id),
  resource_id  text not null references resources(id),
  quantity     numeric not null check (quantity > 0),
  unit         jsonb not null,
  by           text not null references harnesses(id),
  person       text references people(id),
  at           timestamptz not null default now(),
  budget_id    text references budgets(id),
  todo_id      text references todos(id),
  purpose      text,
  initiatives  text[] not null default '{}',
  reverses     text references consumptions(id),
  check (budget_id is not null or todo_id is not null)
);
create index on consumptions (workspace_id);
create index on consumptions (resource_id, at);
create index on consumptions (budget_id, at);
create index on consumptions (todo_id);
create index on consumptions (by);
create index on consumptions (person);
create index on consumptions (reverses);

-- Version history for every stored value without its own events.
create table changes (
  id           text primary key default mint_id('CHG'),
  workspace_id text not null references workspaces(id),
  at           timestamptz not null default now(),
  by           text not null references harnesses(id),
  entity       text not null,
  field        text not null,
  from_value   jsonb,
  to_value     jsonb,
  cause        text,
  effective_at timestamptz
);
create index on changes (workspace_id, at);
create index on changes (entity, field, at);
create index on changes (by);

create trigger consumptions_append_only before update or delete on consumptions
  for each row execute function forbid_change();
create trigger changes_append_only before update or delete on changes
  for each row execute function forbid_change();
create trigger todo_events_append_only before update or delete on todo_events
  for each row execute function forbid_change();
create trigger artifact_events_append_only before update or delete on artifact_events
  for each row execute function forbid_change();

-- ───────────────────────── scheduled work ───────────────────────────────────

-- Crons master: schedules only. The prompt is opaque to the platform.
create table schedules (
  id           text primary key default mint_id('SCH'),
  workspace_id text not null references workspaces(id),
  harness_id   text not null references harnesses(id),
  cron         text not null,
  prompt       text not null,
  enabled      boolean not null default true,
  next_run_at  timestamptz not null,
  created_at   timestamptz not null default now()
);
create index on schedules (workspace_id);
create index on schedules (harness_id);
create index schedules_due on schedules (next_run_at) where enabled;

-- Compute area: one row per background agent run.
create table runs (
  id           text primary key default mint_id('RUN'),
  workspace_id text not null references workspaces(id),
  schedule_id  text references schedules(id),
  harness_id   text not null references harnesses(id),
  prompt       text not null,
  status       text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed')),
  queued_at    timestamptz not null default now(),
  started_at   timestamptz,
  finished_at  timestamptz,
  exit_code    integer,
  output       text
);
create index on runs (workspace_id);
create index on runs (schedule_id);
create index on runs (harness_id);
create index runs_queue on runs (queued_at) where status = 'queued';

-- ───────────────────────── lock down ────────────────────────────────────────

do $$
declare t text;
begin
  for t in select tablename from pg_tables where schemaname = 'public' loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;
