# database/migrations/

PostgreSQL migrations for the plan §3.8 schema with row-level security.

- **Work package:** WP 0.10 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))
- **Prototype source to port:** `prototype/src/db.ts` (SQLite)
- **Status:** `0001_initial_schema.sql` written (WP 0.10): the plan §3.8 schema with forced RLS. Roles come from
  `../bootstrap/roles.sql` (run once per cluster by a superuser, before migrations). Apply with
  `DATABASE_URL=… npm run migrate --workspace @flyttmail/database` as `flyttmail_owner`. Applied files must never be
  edited: the runner refuses a changed checksum; add a new numbered file instead.
- `0002_plan_limits.sql` (WP 1.1): fills in the plans' daily email limits, requests per second and domain counts,
  and makes `rate_per_second` required. The values are **proposed** until pricing is decided (`B-01`).
- `0003_send_api.sql` (WP 1.3): the `idempotency_keys` table (stored responses for 24 hours, forced RLS) and the
  plans' features (`scheduling` and others on paid plans; **proposed** until `B-01`).
- `0004_delivery.sql` (WPs 1.5, 1.9): `delivery_uncertain` allowed as an event type (the contract's
  `email.delivery_uncertain`); one delivery retry row per message and an index on due retries; indexes for the
  sweep of messages left `sending` and for counting a message's attempts.
- `0005_warmup.sql` (WPs 1.5, 5.4 part): `warmup_days` (limit and use per IP pool, mailbox group and UTC day),
  `mailbox_providers` (the MX classification cache), `dedicated_ip_pools` (forced RLS), `messages.ip_pool`, and an
  index on bounce and complaint events by time for the daily health. Granted to `flyttmail_service` only; the app
  role cannot read or change them.
