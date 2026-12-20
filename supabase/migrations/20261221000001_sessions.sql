-- Session transcripts and shared sessions.
-- The transcript itself lives in the object store. S3 has no append, so each
-- append is one numbered part object under the session's address; this table
-- is the index that orders the parts and says which lines each one holds.

create table session_parts (
  session_id text not null references sessions(id),
  part       integer not null check (part >= 1),
  first_line integer not null check (first_line >= 1),
  line_count integer not null check (line_count >= 1),
  bytes      integer not null,
  by         text not null references harnesses(id),
  person_id  text references people(id),
  device_id  text references devices(id),
  at         timestamptz not null default now(),
  primary key (session_id, part),
  unique (session_id, first_line)
);
create index on session_parts (by);
create index on session_parts (person_id);
create index on session_parts (device_id);

-- a transcript is append-only: a part, once indexed, is never renumbered or dropped
create trigger session_parts_append_only before update or delete on session_parts
  for each row execute function forbid_change();

-- Who else may see a session, besides the harness whose TODO list owns it.
-- A participant is an account (anyone acting as that harness) or a person
-- (whichever harness they have active).
create table session_participants (
  id                bigint generated always as identity primary key,
  session_id        text not null references sessions(id),
  account_id        text references harnesses(id),
  person_id         text references people(id),
  can               text not null check (can in ('read', 'respond')),
  invited_by        text not null references harnesses(id),
  invited_by_person text references people(id),
  at                timestamptz not null default now(),
  until             timestamptz,
  check (num_nonnulls(account_id, person_id) = 1)
);
-- one row per participant per session; these also index session_id
create unique index on session_participants (session_id, account_id) where account_id is not null;
create unique index on session_participants (session_id, person_id) where person_id is not null;
create index on session_participants (account_id);
create index on session_participants (person_id);
create index on session_participants (invited_by);
create index on session_participants (invited_by_person);

alter table session_parts enable row level security;
alter table session_participants enable row level security;
