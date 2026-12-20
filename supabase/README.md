# supabase

Postgres on Supabase: the system of record. Tables are derived from `packages/schema`.

`migrations/` holds the tables, applied in name order by `bun run db:migrate` or `supabase db push`; both keep their record in `supabase_migrations.schema_migrations`. A change to the tables is a new file here, never an edit to one that has run. `config.toml` is the Supabase CLI's project file.
