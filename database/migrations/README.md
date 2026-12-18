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
- `0006_webhooks.sql` (WP 2.3): `webhook_endpoints` gains the previous secret's reference and expiry (rotation),
  `updated_at` and checks (`https` URLs, at least one event type, previous reference and expiry set together);
  `webhook_deliveries` gains the exact body first sent (`payload`, text), `delivered_at`, `updated_at`, one delivery
  per endpoint and event, and indexes on due deliveries and on the log per endpoint. `webhook_event_type()` maps a
  stored event type to the contract's webhook type, and a trigger on `email_events` creates the deliveries in the
  event's transaction (architecture DD-15). Both tables keep the forced RLS of 0001; the trigger runs with the
  inserting role's rights, so under RLS it sees only the event's organization.
- `0007_domains.sql` (WP 1.2): `domains` gains tracking settings, `last_checked_at`, `next_check_at` (the scheduler's
  re-check) and `deleted_at` (a deleted domain keeps its row for the history of its messages; one live domain of a
  name per organization, so it can be added again), and checks on the name and return-path label; `dns_records`
  gains `priority` (MX only) and `required`, one row per purpose and name; `domain_verifications` gains the status
  before each check, and a trigger announces a check that changes the domain's standing to webhooks
  (`domain.verified`, `domain.failed`, `domain.dns_changed`).
- `0008_message_log.sql` (WP 1.8): `delivery_attempts` gains `recipients`, every recipient's answer in that attempt
  (`[{email, outcome, response}]`, empty when the provider was not reached), for the message log; indexes for the
  log's tag search (GIN on `messages.tags`), events by recipient, and the activity feed newest first.
