# database/migrations/

PostgreSQL migrations for the plan §3.8 schema with row-level security.

- **Work package:** WP 0.10 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))
- **Prototype source to port:** `prototype/src/db.ts` (SQLite)
- **Status:** `0001_initial_schema.sql` written (WP 0.10): the plan §3.8 schema with forced RLS. Roles come from
  `../bootstrap/roles.sql` (run once per cluster by a superuser, before migrations). Apply with
  `DATABASE_URL=… npm run migrate --workspace @flyttmail/database` as `flyttmail_owner`. Applied files must never be
  edited: the runner refuses a changed checksum; add a new numbered file instead.
