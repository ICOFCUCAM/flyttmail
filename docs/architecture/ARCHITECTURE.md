# FlyttMail — Architecture Specification

> **Status:** v1.6. v1.0 **approved by the product owner on 2026-12-18** (WP 0.8). The open points in §11 remain open and
> are tracked there. v1.1 (2026-12-18, WP 1.3) records how idempotency and content storage were built (§4, DD-09,
> DD-10). v1.2 (2026-12-18, WPs 1.5, 1.9) records how the relay, scheduler and delivery worker were built (§4,
> DD-11, DD-12); the approved design is unchanged. v1.3 (2026-12-18, WPs 1.5, 5.4 part) adds warm-up and IP pools to
> the worker (§4, DD-13). v1.4 (2026-12-18, WP 1.5) adds bounce and complaint ingestion in the inbound worker (§4,
> DD-14). v1.5 (2026-12-18, WP 2.3) records how webhooks were built: deliveries are PostgreSQL rows created with the
> event, not jobs on the `webhooks` queue (§3, §4, DD-15). v1.6 (2026-12-18, WP 1.2) records how sending domains were
> built (§4, DD-16).
> **Derives from:** [Execution Plan](../EXECUTION_PLAN.md) §1–6 and the frozen baseline ADR-005 (plan §6.0). The plan
> records *what* is required and why; this document records *how* the system is built. Where they disagree, the plan
> wins and this document is corrected.
> **Companion artefacts:** database schema [`database/migrations/0001_initial_schema.sql`](../../database/migrations/0001_initial_schema.sql),
> tenant-isolation suite [`tests/security/tenant-isolation.test.ts`](../../tests/security/tenant-isolation.test.ts).

## 1. System context

```
   Customer applications        Group applications            Console users
   (REST API, SMTP, SDKs)       (OPALAVA, BAUTA, DEPLOYPRO,    (dashboard, admin console)
            │                    FlyttGo, Polished Pages,              │
            │                    OpsCommand, Arbeida)                  │
            └──────────────┬─────────────┴────────────────────────────┘
                           ↓
                 ┌─────────────────────┐        signals (metadata only) ┌───────────┐
                 │      FlyttMail      │ ─────────────────────────────→ │  OPALAVA  │
                 │  control plane +    │ ←───── enforcement decisions ── │           │
                 │  data plane         │                                 └───────────┘
                 └─────────────────────┘ ←── optional identity, storage ── BAUTA
                     │            ↑      ←── install, upgrade, backup ──── DEPLOYPRO (restricted agent)
       transports ↓            ↑ feedback (bounces, complaints, deliveries, inbound mail)
   Amazon SES · Postmark · SMTP relays · own Postfix MTA · customer SMTP/provider
                           ↓
              Recipient mail servers (Gmail, Outlook, Yahoo, …)
```

FlyttMail runs without OPALAVA, BAUTA or DEPLOYPRO (plan §4.1): each sits behind an interface with a standalone
default, and no call to them is on the message-persistence path.

## 2. Processes and planes (ADR-003, ADR-004)

One NestJS application (the modular monolith) plus separately scalable worker processes. A process's role is chosen by
configuration, so a self-hosted installation can run everything in one container and a managed deployment can split
them.

| Process | Location | Plane | Consumes | Produces | Database role |
|---------|----------|-------|----------|----------|---------------|
| API (REST `/v1`, `/api/resend/v1`, admin) | `apps/api` | Control + data edge | HTTP | messages, outbox rows | `flyttmail_app` |
| SMTP ingress (587/465) | `apps/api` (extractable) | Data edge | SMTP | same path as the API | `flyttmail_app` |
| Outbox relay | `services/scheduler` | Data | `outbox` table | queue jobs | `flyttmail_service` |
| Scheduler | `services/scheduler` | Data | `scheduled_messages`, workflow timers | queue jobs | `flyttmail_service` |
| Delivery worker | `services/delivery-worker` | Data | `send.transactional`, `send.marketing` | delivery attempts, events | `flyttmail_service` |
| Campaign worker | `services/campaign-worker` | Data | `campaign.fanout` | messages (marketing stream) | `flyttmail_service` |
| Webhook worker | `services/webhook-worker` | Data | `webhook_deliveries` rows (DD-15; designed as the `webhooks` queue) | HTTP deliveries, the delivery log | `flyttmail_service` |
| Inbound worker | `services/inbound-worker` | Data (own boundary) | provider feedback, inbound MX | provider events, inbound messages | `flyttmail_service` |
| Analytics worker | `services/analytics-worker` | Data (consumer) | `events.analytics` | ClickHouse rows, `delivery_metrics` | `flyttmail_service` |
| Dashboard / admin console | `apps/dashboard`, `apps/admin-console` | Control | the API | — | none (API only) |

**Queues (BullMQ on Redis).** One queue per concern, each with its own dead-letter queue and replay tool:
`send.transactional`, `send.marketing` (stream isolation, plan §2.2: separate worker pools, so a broadcast cannot delay a
password reset), `campaign.fanout`, `webhooks` (as built, PostgreSQL rows instead: DD-15), `workflow.steps`, `events.analytics`. Scheduling uses delayed jobs,
backed by the durable `scheduled_messages` table so Redis loss loses no scheduled mail.

**ADR-004 rules applied.** The data plane reads control-plane configuration (keys, domains, quotas, policies, transports)
through a cached read-only interface and keeps sending on the last known configuration. It never writes control-plane
tables: usage and events flow back as events. Analytics consumes events and is never in the send path.

## 3. Module map

The 17 NestJS modules of plan §3.3, and the shared packages they are built from:

| Package | Used by modules |
|---------|-----------------|
| `packages/email-core` | message-service, domain-service, contact-service, tenant-service (quotas) |
| `packages/email-renderer` | rendering-service, template-service |
| `packages/provider-adapters` | delivery-service (the `EmailTransport` interface, plan §3.7) |
| `packages/shared-security` | identity-service, security-service, every module (validation, hashing, signing) |
| `packages/resend-compatibility` | email-api (`/api/resend/v1`) |
| `packages/api-contracts` | email-api, SDKs, documentation, contract tests |
| `database` (`@flyttmail/database`) | every process: migrations, `withTenant` |

Rule: modules talk to each other through their public service interfaces, never through each other's tables. This keeps
the extraction path of ADR-003 open.

## 4. The send path

The plan §3.4 lifecycle, mapped to components and transactions:

| Step (plan §3.4) | Component | Detail |
|------------------|-----------|--------|
| API authentication | identity-service | `flyttmail.authenticate_api_key(sha256(key))`, the only pre-tenant lookup; returns organization, scopes, domain restriction |
| Validate tenant and domain | email-api, domain-service | Organization `active`; domain verified; key scope `emails:send`; key domain restriction |
| Check quotas and abuse policy | tenant-service, security-service | Quota reservation and screening (prototype logic ported); active `policy_actions` for key, domain, stream, tenant |
| Idempotency check | message-service | `INSERT … ON CONFLICT (organization_id, idempotency_key) DO NOTHING` into `idempotency_keys` (DD-09), first in the persist transaction; on conflict replay the stored response with `200`, or 409 if `request_hash` differs. Keys last 24 hours |
| **Persist message → 202** | message-service | One transaction inside `withTenant`: `messages`, `recipients`, `attachments` metadata, `email_events(accepted)`, `outbox` row. Body and attachments are written to object storage *before* the transaction; the 202 is returned only after commit |
| Queue message | outbox relay | Publishes `outbox` rows to `send.<stream>` (or `scheduled_messages` for future sends); marks them published. At-least-once: workers are idempotent on message id |
| Render and sign | delivery worker → rendering-service | MIME build, DKIM signature with the key fetched by reference from KMS (never stored in the database) |
| Select delivery provider | delivery-service | Transport chain (priority order now; the router of WP 4.3 later), constrained by stream and policy |
| SMTP or provider delivery | provider-adapters | Records a `delivery_attempts` row with the SMTP stage reached. **Duplicate rule:** fail over only if the failure happened before the message body was sent; after that the message becomes `delivery_uncertain` and is reconciled, never resent blindly (plan §3.5, §3.7) |
| Receive provider response / record events | delivery-service, inbound worker | `sent` on relay acceptance; `delivered`, `bounced`, `complained` only on evidence (plan §3.4 state table) |
| Update analytics ‖ send webhook | analytics worker ‖ webhook worker | Parallel consumers of the same events; neither waits for the other |

**Retries:** exponential backoff with full jitter, per transport and per recipient domain; after the attempt limit the
job goes to the dead-letter queue, the message becomes `failed`, and a `dead_letters` row allows operator replay.

**As built (v1.2, WPs 1.5, 1.9):** the outbox relay and the scheduler are one process
([`services/scheduler`](../../services/scheduler/README.md)); the delivery worker is another
([`services/delivery-worker`](../../services/delivery-worker/README.md)); both run as `flyttmail_service` and name the
organization in every statement. The relay marks the message `queued` and publishes `send.<stream>` jobs with the
outbox row id as job id, in the transaction that marks the rows published. The worker claims a message by moving it
to `sending` under a row lock, so a job delivered twice sends once. Retries are per message for its deferred
recipients, on the schedule 1m … 24h (8 attempts) with full jitter, as `retry_jobs` rows (DD-11); per transport and per
recipient-domain backoff arrive with the router (WP 4.3). The SMTP stage is taken from the server's replies matched to
the commands they answer (PIPELINING). An explicit permanent reply to the body is `failed` without suppression; only a
5xx at `RCPT TO` is a hard bounce. A message left `sending` past 15 minutes (a worker that stopped) becomes
`delivery_uncertain`, with an `email.delivery_uncertain` event (migration 0004) and a dead letter.

**As built (v1.3, WPs 1.5, 5.4 part):** before the chain is tried, the worker reserves the email's recipients on the
warm-up day rows of one IP pool ([`packages/warmup`](../../packages/warmup/README.md), migration 0005): the pool with
the most room among those the organization may use (its dedicated pools, or else the shared ones), checked per
mailbox provider and against the broadcast share. Without room the warm-up transports leave the chain and the email
overflows to the rest; with none left it is held until the next UTC day as a `retry_jobs` row, not an attempt. The
room of recipients the own MTA did not accept is given back in the transaction that records the attempt (DD-13).

**As built (v1.4, WP 1.5):** the inbound worker ([`services/inbound-worker`](../../services/inbound-worker/README.md))
takes the own MTA's piped reports at `POST /feedback/mta/:token`. A DSN is matched to its message by the VERP
recipient, the return-path host and the envelope id; a complaint by the original's `X-Flyttmail-Id` or `Message-ID`.
Each report is applied in one transaction with the message row locked: `delivered`, `bounced` and `complained`
events, recipient states, suppressions for hard bounces and complaints, the message state from its recipients, and a
`provider_events` audit row (DD-14). A failure answers `503` and the MTA keeps the report.

**As built (v1.5, WP 2.3):** "send webhook" does not use the `webhooks` queue. A trigger on `email_events` (migration
0006) writes one `webhook_deliveries` row per subscribed, enabled endpoint in the transaction that records the event;
the webhook worker ([`services/webhook-worker`](../../services/webhook-worker/README.md)) claims due rows with
`FOR UPDATE … SKIP LOCKED` as a 60-second lease, builds the payload on the first attempt and stores its exact bytes,
signs them with Standard Webhooks (both secrets during a rotation), and posts them to the endpoint's vetted public
address: the host is resolved once, every address must be public, and the connection is pinned to it (no redirects,
10 s). Retries: 8 attempts, full jitter on caps from 5 s to 10 h. A failure of the secret store or the database is not
counted as an attempt. A result is recorded only if the delivery was not replayed meanwhile (DD-15).

**As built (v1.6, WP 1.2):** sending domains ([`packages/domains`](../../packages/domains/README.md), migration
0007). The API generates the DKIM key and writes the private key to the secret store; the records (DKIM, SPF and the
bounce MX on the VERP return-path subdomain, optional DMARC) are rows in `dns_records`. A check asks DNS outside any
transaction and writes the result with the domain row locked: record statuses, the domain's status, the next check,
and a `domain_verifications` row whose trigger announces a change of standing to webhooks. The scheduler re-checks
due domains with `SKIP LOCKED`. The delivery worker refuses mail from a deleted or no-longer-verified domain before it
signs (DD-16).

## 5. Data and tenancy

Schema: plan §3.8, implemented in `database/migrations/0001_initial_schema.sql` (49 tables in schema `flyttmail`).

| Mechanism | How | Proven by |
|-----------|-----|-----------|
| Tenant identifier everywhere | `organization_id` on every customer-owned table, including child tables | Catalogue test |
| Row-level security | Enabled **and forced** on every table with `organization_id` (44 tables) plus `organizations` and `users`; the 3 others are the `plans` and `roles` catalogues and `security_event_forwards` (service role only); policy `organization_id = flyttmail.current_org()` | Tests 1–4 |
| Fail closed | No tenant set → `current_org()` is NULL → no rows visible or writable | Test 3 |
| Tenant context per transaction only | `withTenant()` uses `set_config(…, true)` (SET LOCAL). A session-level setting is forbidden because pooled sessions are reused | Tests 5–6 |
| Tenant comes from authentication | `withTenant` takes the organization from the authenticated key or session, never from the request; RLS `WITH CHECK` rejects rows for another tenant | Test 4 |
| Cross-tenant references impossible | Composite foreign keys `(parent_id, organization_id)`: hold even for the BYPASSRLS service role | Test 8 |
| Least-privilege roles | `flyttmail_app` (RLS), `flyttmail_service` (BYPASSRLS, named workers only), `flyttmail_owner` (migrations), `flyttmail_auth` (owns the two pre-tenant lookup functions, no login) | Test 7 |
| Append-only security events | Trigger rejects UPDATE, DELETE and TRUNCATE for every role; forwarding receipts kept in `security_event_forwards` | Test 11 |
| Secrets by reference | DKIM private keys, webhook signing secrets and transport credentials are stored as secret-store references (`*_ref` columns), never values | Schema review |
| Content outside the database | Bodies and attachments in object storage (`content_ref`, `storage_ref`), purged by retention (WP 2.14) | Schema review |
| Migrations immutable once applied | Runner records a SHA-256 per file and refuses an edited file | Test 13 |

**What RLS does and does not protect against.** It is the second barrier against application bugs (a forgotten tenant
filter, a wrong id). It does not protect against stolen database credentials of the application role, which may set
any tenant: those are protected by the secret store (`D-06`), network isolation (`I-08`) and credential rotation.

## 6. Security boundaries

- **Inbound mail** is parsed in `services/inbound-worker`, a separate process and deployment boundary, because it handles
  untrusted content from the internet (plan §2.6).
- **OPALAVA** receives metadata only (plan §5.6) and can invoke only the five enforcement actions through the decision
  API; it has no operation that alters message content or deletes messages (plan §5.5). Every action is a
  `policy_actions` row with scope, reason code, expiry and override.
- **DEPLOYPRO** acts through the restricted deployment agent (plan §6.2.2): signed instructions, scoped credentials, no
  read access to message content, database contents or customer credentials.
- **Keys and secrets:** KMS or the secret store (`D-06`, `S-09`); envelope encryption; rotation (WP 1.7, WP 4.6).

## 7. Availability and failure behaviour

| Failure | Behaviour |
|---------|-----------|
| Redis lost | Accepted messages are safe in Postgres; the outbox relay and scheduler re-publish unpublished and due work |
| A transport down | Fail over before the body is sent; otherwise `delivery_uncertain` and reconcile |
| A delivery worker stops mid-send | The message stays `sending`; the scheduler's sweep makes it `delivery_uncertain` after 15 minutes, never resent |
| Analytics down | Sending and webhooks continue; events queue for the analytics worker |
| OPALAVA down | Local rules keep enforcing; security events wait in the table until forwarded (`D-19`) |
| BAUTA down | Existing sessions and keys keep working; optional SSO login falls back (`D-12`) |
| Control plane (API) degraded | Workers continue on cached configuration (ADR-004) |

Targets and their tests: plan §8.8 (no acknowledged message loss, queue recovery, RTO/RPO per `D-21`).

## 8. Deployment profiles

| Profile | Processes | Required dependencies | Optional |
|---------|-----------|----------------------|----------|
| Managed cloud | All, scaled separately; separate pools per stream | Postgres, Redis, object storage | ClickHouse, OPALAVA, BAUTA |
| Self-hosted | All in one or a few containers (`email-platform-stack`, plan §6.2.5) | Postgres, Redis | Object storage (local disk fallback), ClickHouse, OPALAVA |
| Private enterprise | As managed cloud, dedicated per customer | Postgres, Redis, object storage | Customer-managed keys (WP 6.8) |

Local development: `docker-compose.yml` at the repository root (Postgres, Redis, S3-compatible storage, mail catcher).

## 9. Observability

OpenTelemetry traces keyed by message id across API, relay, queue and worker; Prometheus metrics for queue depth and
age per queue, acceptance latency (p95 target 300 ms, plan §8.8), send latency per transport, provider error rates,
bounce and complaint rates per tenant and stream; logs to Loki (`I-10`). Message content is never logged.

## 10. Design decisions recorded here

| ID | Decision | Reason |
|----|----------|--------|
| DD-01 | Four database roles (app, service, owner, auth) with forced RLS | Least privilege; owner and app both filtered; only named workers bypass |
| DD-02 | Composite foreign keys including `organization_id` | Cross-tenant references are impossible even where RLS is bypassed |
| DD-03 | Tenant context only per transaction (`withTenant`) | Pooled sessions are shared between tenants |
| DD-04 | Pre-tenant lookups only through two security-definer functions owned by a no-login role | Authentication needs a lookup before the tenant is known, without giving the app role cross-tenant reads |
| DD-05 | Status values as text with CHECK constraints | Easier to evolve than enum types |
| DD-06 | Transactional outbox table relayed to BullMQ | Persist-then-acknowledge without dual writes (plan §3.4) |
| DD-07 | Security events append-only; forwarding recorded in a separate table | Audit integrity before the hash-chained log of WP 4.10 |
| DD-08 | Secrets and keys stored only as references | Plan §5.1 secret security; database dumps hold no secrets |
| DD-09 | Idempotency keys in their own table (`idempotency_keys`, migration 0003) holding the request hash and the response, not on `messages` | A batch is one key for many messages, and a key must be reusable after 24 hours; the unique index makes a concurrent duplicate wait for the first and replay it |
| DD-10 | Content behind a `ContentStore` interface; local disk until object storage exists (`I-03`) | The spec's self-hosted fallback (§8); an S3-compatible store replaces it without touching the send path |
| DD-11 | Delivery retries and scheduled sends are PostgreSQL rows (`retry_jobs`, `scheduled_messages`) that the scheduler promotes to the outbox when due, not delayed BullMQ jobs | Losing Redis then loses no retry and no schedule (§7); the queue only ever holds work that is due. Costs one polling pass per second |
| DD-12 | A `deferred` message is claimable only when it has no `retry_jobs` row; a suspended organization's job is delayed in the queue (held), not failed | A redelivered or duplicate job cannot cut a backoff short; held mail resumes by itself when the organization is reinstated |
| DD-13 | Warm-up limits are rows per (pool, mailbox group, UTC day), reserved for the whole email before sending and locked in (pool, mailbox_group) order; the pool is named to the MTA by an unsigned `X-Flyttmail-Pool` header put in front of the signed message, only for warm-up transports, and removed by the MTA | Concurrent workers cannot exceed a limit or deadlock; an email is never split across IPs; the DKIM signatures stay valid because the header is outside them and never reaches the recipient |
| DD-14 | A report from the MTA changes only mail that was handed over; a delay report records an event but never makes the message `deferred`; a report about a `delivery_uncertain` message counts as evidence that it was sent; a complaint is final for its recipient | A `deferred` message without a retry row could be claimed and sent twice (DD-12); the MTA, not the worker, retries after a delay; uncertain mail is reconciled from evidence instead of being resent; a later delivery report cannot hide a complaint |
| DD-15 | Webhook deliveries are PostgreSQL rows created by a trigger in the event's transaction and claimed by the worker with `SKIP LOCKED` as a lease, instead of jobs on the `webhooks` BullMQ queue; the body is stored as text on the first attempt; the request goes only to the address that was resolved and checked | No event can commit without its deliveries, or be announced and then rolled back, and losing Redis loses none (as DD-11); the delivery row is already the delivery log the API shows; retries and replays sign the same bytes (`jsonb` would reorder keys); a DNS answer that changes between the check and the connection (rebinding) cannot reach an internal address. Costs one polling pass per second per worker |
| DD-16 | A deleted domain is a row with `deleted_at` (its key removed from the store), not a deleted row; a DNS lookup that does not answer decides nothing, and a verified domain stays verified through it; the delivery worker checks the domain's state again before signing | Messages reference their domain, and the contract keeps their history after a deletion; a resolver outage must not stop a customer's mail or announce a false `domain.failed`; mail accepted before the owner removed the records or the domain is not sent on their behalf |

## 11. Open points

| Point | Needed for | Owner |
|-------|-----------|-------|
| Deleting a tenant conflicts with append-only security events (they keep `organization_id`). Proposed: keep them for the audit retention period, then anonymise by a privileged retention job (WP 3.12) | GDPR deletion workflow | PO (`L-07`) |
| The owner role can still disable triggers or RLS; write-once audit storage (WP 4.10, `I-09`) closes this | Audit security | Claude |
| What a "project" is (`D-22`): the schema has `projects` with keys and messages linked optionally | Plan limits | PO |
| Postgres version: the compose file uses 17; the suite has run on 16. Pin one version for production | WP 0.2 | Claude |
