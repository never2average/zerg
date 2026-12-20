-- Workspace administration over MCP (apps/api/src/admin.ts).

-- Workspace admins set up the company: functions, people, harnesses, devices.
-- What a function owns is still managed by that function, not by admins.
alter table people add column workspace_admin boolean not null default false;
create index people_workspace_admins on people (workspace_id) where workspace_admin;

-- Workspaces bootstrapped before this column existed: their first person is the first admin.
update people p set workspace_admin = true
where p.id = (
  select q.id from people q where q.workspace_id = p.workspace_id
  order by split_part(q.id, '-', 2)::bigint limit 1
);

-- A revoked device keeps its row (sessions point at it) but gets no new keys.
alter table devices add column revoked_at timestamptz;

-- A deleted schedule keeps its row because its runs point at it.
alter table schedules add column deleted_at timestamptz;

-- The schema says who a function escalates to is a person (the one who breaks a
-- deadlock), not another function. Nothing could set this column before now.
alter table functions drop constraint functions_escalates_to_fkey;
alter table functions add constraint functions_escalates_to_fkey foreign key (escalates_to) references people(id);
