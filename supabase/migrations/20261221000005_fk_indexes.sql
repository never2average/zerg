-- Two foreign keys from the first migration had no index.
create index if not exists enums_owner_idx on enums (owner);
create index if not exists api_keys_workspace_id_idx on api_keys (workspace_id);
