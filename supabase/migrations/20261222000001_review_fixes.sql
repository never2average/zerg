-- Fixes found in review. Each block says which rule it makes the database keep.

-- ───────────────────────── times follow the order things happened ───────────
-- now() is the time the transaction began. Two transactions that touch the same
-- record are ordered by who got its row lock, not by who began first, so a row
-- stamped with now() could sort before a row that was in fact written earlier.
-- These rows are stamped when they are written instead.
alter table todo_events alter column at set default clock_timestamp();
alter table artifact_events alter column at set default clock_timestamp();
alter table changes alter column at set default clock_timestamp();
alter table consumptions alter column at set default clock_timestamp();
alter table session_parts alter column at set default clock_timestamp();
alter table todo_links alter column at set default clock_timestamp();
alter table artifact_relations alter column at set default clock_timestamp();

-- "The state field is the state of the last event. 'Last' means latest at."
-- An event is therefore never stored at or before the one it follows. Writers
-- hold the TODO's or artifact's row lock, so the read below cannot race.
create function keep_event_order() returns trigger
language plpgsql
set search_path = public
as $$
declare last timestamptz;
begin
  execute format('select max(at) from %I where %I = $1', tg_table_name, tg_argv[0])
    into last using to_jsonb(new) ->> tg_argv[0];
  if last is not null and new.at <= last then
    new.at := last + interval '1 microsecond';
  end if;
  return new;
end $$;

create trigger todo_events_in_order before insert on todo_events
  for each row execute function keep_event_order('todo_id');
create trigger artifact_events_in_order before insert on artifact_events
  for each row execute function keep_event_order('artifact_id');

-- ───────────────────────── append-only also means no TRUNCATE ───────────────
-- The row triggers stop UPDATE and DELETE; TRUNCATE does not fire them.
create trigger consumptions_no_truncate before truncate on consumptions
  for each statement execute function forbid_change();
create trigger changes_no_truncate before truncate on changes
  for each statement execute function forbid_change();
create trigger todo_events_no_truncate before truncate on todo_events
  for each statement execute function forbid_change();
create trigger artifact_events_no_truncate before truncate on artifact_events
  for each statement execute function forbid_change();
create trigger session_parts_no_truncate before truncate on session_parts
  for each statement execute function forbid_change();

-- ───────────────────────── one device per compute machine ───────────────────
-- The compute area's device used to be found by its label, with nothing to stop
-- two workers making one each. It now has a name of its own, unique per
-- workspace among devices that are not revoked.
alter table devices add column compute_name text;

update devices set compute_name = substr(label, length('compute:') + 1)
where person_id is null and label like 'compute:_%';

-- Rows the old race left behind for one machine: the first stays in use, the
-- rest are revoked, which is what they are: devices that get no more keys.
update devices d set revoked_at = now()
where d.compute_name is not null and d.revoked_at is null
  and exists (
    select 1 from devices o
    where o.workspace_id = d.workspace_id and o.compute_name = d.compute_name and o.revoked_at is null
      and split_part(o.id, '-', 2)::bigint < split_part(d.id, '-', 2)::bigint
  );

create unique index devices_compute_name on devices (workspace_id, compute_name)
  where compute_name is not null and revoked_at is null;

-- ───────────────────────── budgets ──────────────────────────────────────────
-- "created_by: Budget TODO that created it". The old column names the account
-- that approved the TODO, and stays as that.
alter table budgets add column created_by_todo text references todos(id);
create index on budgets (created_by_todo);

update budgets b set created_by_todo = c.cause
from changes c
where c.entity = b.id and c.field = 'created' and exists (select 1 from todos t where t.id = c.cause);

-- "Deleting a budget is recorded by setting expires_at and adding a change."
-- A deleted budget used to be hidden behind a column of its own, which took it
-- out of the export while its ledger rows still pointed at it.
update budgets set expires_at = deleted_at
where deleted_at is not null and (expires_at is null or expires_at > deleted_at);
alter table budgets drop column deleted_at;

-- A budget update names only the fields it wants changed. The payload carries
-- the whole budget (the schema's shape), so what was actually asked for is
-- kept here and only that is applied when the TODO is approved.
alter table todos add column requested jsonb;

-- ───────────────────────── sessions ─────────────────────────────────────────
-- SHA-256 of the lines a part holds, so a batch that is sent again after its
-- answer was lost is recognised and not stored twice.
alter table session_parts add column digest text;
