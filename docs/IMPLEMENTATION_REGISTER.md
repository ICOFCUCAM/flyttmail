# Email Infrastructure Platform (EIP) — Implementation Register

The execution tracker for the [Execution Plan](./EXECUTION_PLAN.md). One row per work package (WP), arranged by
Blueprint B stage. Each row shows the onboarding items from the [Onboarding Register](./ONBOARDING_REGISTER.md) that
must be **Ready** before it can start, the work packages it waits on, who executes it, and the evidence that closes it.

> The plan holds the full text of every work package. This register is the index and the status board; when the two
> differ, the plan wins.

## How autonomous execution works

1. **Pick.** Claude takes the lowest-numbered row in the earliest open stage whose status is **Ready**.
2. **Check onboarding.** Every listed onboarding item must be `Ready` in the Onboarding Register. If one is not, the
   row is **Blocked (onboarding)**. Claude stops and asks the owner of that item, and continues with another Ready row
   in the meantime.
3. **Build.** Implement in the product repository (`A-10`, §3.9 of the plan), with tests.
4. **Prove.** A row is **Done** only with evidence: passing tests, a recorded check, or a release-gate result (plan
   §8.8). Code volume, generated files or a successful compilation are not evidence (Blueprint B §15).
5. **Record.** Update the row (status, evidence link, date), update dependent rows (Waiting → Ready), commit.
6. **Gate.** A stage closes when all its rows are Done and its acceptance criteria pass. Stages 4–6 additionally need
   their release gates (plan §8.8) before any commercial availability.

**Status values:** `Ready` (all dependencies met) · `Waiting (WPs)` (onboarding met, earlier WPs not done) ·
`Blocked (onboarding)` (an onboarding item is not Ready) · `In progress` · `Done` (with evidence) · `Deferred`.

**Executor:** `Claude` = can be built autonomously in a coding session once dependencies are met · `PO` = the product
owner's action · `PO + Claude` = needs both.

## Stage summary and onboarding gates

| Stage | Weeks | WPs | Ready | Blocked (onboarding) | Onboarding items to make Ready |
|-------|-------|----:|------:|---------------------:|-------------------------------|
| 1 — Core infrastructure | 1–4 | 20 | 0 | 5 | `A-04`, `A-07`, `A-08`, `A-10`, `B-03`, `B-07`, `C-01`, `C-05`, `D-01`, `D-02`, `D-03`, `D-04`, `D-05`, `D-06`, `D-10`, `D-23`, `I-01`, `I-02`, `I-03`, `I-04`, `I-06`, `I-08`, `I-10`, `L-06`, `N-01`, `N-02`, `S-01`, `S-02`, `S-09` |
| 2 — Developer platform | 5–8 | 14 | 0 | 9 | `A-03`, `A-09`, `D-07`, `D-10`, `D-12`, `D-13`, `D-14`, `D-15`, `I-02`, `L-05`, `N-03`, `S-03`, `S-05` |
| 3 — Commercial email platform | 9–12 | 13 | 0 | 9 | `B-01`, `B-02`, `D-04`, `D-16`, `D-22`, `I-03`, `L-02`, `L-04`, `L-07`, `L-09`, `S-07` |
| 4 — Security and intelligence | 13–16 | 10 | 0 | 5 | `A-05`, `A-06`, `C-07`, `C-08`, `C-09`, `D-19`, `I-05`, `I-09`, `N-04` |
| 5 — Infrastructure independence | 17–24 | 8 | 0 | 6 | `A-08`, `B-04`, `B-06`, `C-06`, `C-10`, `D-09`, `D-14`, `D-17`, `I-04`, `I-07`, `N-05`, `S-08` |
| 6 — Advanced capabilities | not scheduled | 8 | 0 | 4 | `B-04`, `C-04`, `D-05`, `D-20`, `L-08`, `L-10`, `S-09` |

### What unblocks Stage 1

These onboarding items, in the Onboarding Register, must reach `Ready` before Stage 1 can run end to end:

| Item | Owner | Status (2026-12-17) | Needed by |
|------|-------|--------|-----------|
| `A-04` | PO | Open | Phase 0 (first blocker, ADR-006) |
| `A-08` | PO | Open | Phase 1 |
| `I-04` | PO | Open | Phase 1 |
| `D-23` | PO | Open | Phase 1 |
| `A-07` | PO | Open | Phase 0 |
| `A-10` | PO | Open | Phase 0 |
| `B-03` | PO | Open | Phase 1 |
| `B-07` | PO | Open | Phase 1 (commercial) |
| `C-01` | PO | Open | Phase 1 |
| `C-05` | PO | Open | Phase 0 |
| `D-01` | PO | Open | Phase 0 |
| `D-02` | PO | Open | Phase 0 |
| `D-03` | PO | Open | Phase 1 (commercial) |
| `D-04` | PO | Open | Phase 1 |
| `D-06` | PO | Open | Phase 0 |
| `D-10` | PO | Open | Phase 2 |
| `I-01` | PO | Open | Phase 0 |
| `I-02` | PO | Open | Phase 0 |
| `I-03` | PO | Open | Phase 1 |
| `I-06` | PO | Open | Phase 0 |
| `I-08` | PO | Open | Phase 1 |
| `I-10` | PO | Open | Phase 0 |
| `L-06` | PO | Open | Phase 1 (commercial) |
| `N-01` | PO | Open | Phase 1 |
| `N-02` | Claude | Open | Phase 1 |
| `S-01` | PO | Open | Phase 1 |
| `S-02` | Claude | Open | Phase 1 |
| `S-09` | PO + Claude | Open | Phase 1 |

The first three to settle are `D-03` (product name), `D-01` (freeze the ADR-005 baseline) and `D-02` (the new
repository), as the plan's §12 sets out. Phase 0 cannot start without them.

## Stage 1 — Core infrastructure (weeks 1–4)

Plan: [§8.2](./EXECUTION_PLAN.md).

| WP | Weeks | Work package | Waits on WPs | Onboarding items | Executor | Status | Evidence / date |
|----|-------|--------------|--------------|------------------|----------|--------|-----------------|
| 0.1 | 1–4 | Monorepo tooling (Nx or Turborepo) for the Blueprint B §15 layout (§3.9): `apps/`, `packages/`, `services/`, `infrastructure/`, `integrations/`, `tests/`, `database/`, `docs/` | — | `D-01`, `D-02` | Claude | Done | 2026-12-18: npm workspaces + Turborepo; `npx turbo run test typecheck` → 2/2 tasks pass, prototype 18/18 tests |
| 0.2 | 1–4 | Provision dev/staging/prod on Hetzner via DeployPro: Postgres (EIP-owned; hosting per `D-11`), Redis, S3-compatible object storage, Loki | — | `C-01`, `C-05`, `I-01`, `I-02`, `I-03` | Claude | In progress | 2026-12-18: staging slice live on DEPLOYPRO: project `flyttmail-staging`, URL `https://flyttmail-staging.deploypro.us`, built from `prototype/Dockerfile` on branch `claude/pensive-curie-0qxln8`, SQLite on the persistent volume `data` at `/data`, `DELIVERY_PROVIDERS=log` (sends nothing). `SIGNING_SECRET` and `ADMIN_TOKEN` are only in DEPLOYPRO's encrypted env (write-only). Postgres, Redis, object storage and Loki still wait on `I-01`–`I-03`, `C-01` |
| 0.3 | 1–4 | CI: typecheck, tests, migrations, container build, deploy to staging | — | `A-07` | Claude | In progress | 2026-12-18: [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) on every push and pull request: all tests and type checks with PostgreSQL 16 (migrations applied by the tenant-isolation suite) and OpenBao 2.7.4 (checksum-verified), failing on any skipped test; MTA e2e; staging image build and start. [Green run](https://github.com/ICOFCUCAM/flyttmail/actions/runs/50355655944). Remaining: deploy to staging from CI (`A-07`: DEPLOYPRO token as an Actions secret) |
| 0.4 | 1–4 | Secret management in place | — | `A-04`, `D-06` | Claude | In progress | 2026-12-18: code done in [`packages/shared-security/`](../packages/shared-security/README.md): provider interface, secret references, `OpenBaoProvider` (KV v2, transit with context-bound derived keys, AppRole) and `LocalSecretStore` (AES-256-GCM file); repository secret scan. 27/27 tests pass, the OpenBao ones against a real OpenBao 2.7.4 server under a least-privilege AppRole policy. **Remaining:** the production OpenBao node on Hetzner (needs `A-04`; unseal method under `S-09`) |
| 0.5 | 1–4 | Observability baseline: OpenTelemetry, Prometheus, log aggregation | — | `I-06`, `I-10` | Claude | Blocked (onboarding) | — |
| 0.6 | 1–4 | Product name settled | — | `B-07`, `D-03`, `L-06` | PO | In progress | Name chosen 2026-12-18 (FlyttMail); waiting on `L-06`, `B-07` |
| 0.7 | 1–4 | Private repository | 0.6 | `A-10`, `D-02` | Claude | In progress | 2026-12-18: layout created, prototype moved to `prototype/`, tests pass. Open: make the repo private (`A-10`); porting follows in Stage 1 |
| 0.8 | 1–4 | Architecture specification | 0.7 | — | Claude | Done | 2026-12-18: [`ARCHITECTURE.md`](architecture/ARCHITECTURE.md) v1.0 approved by the PO |
| 0.9 | 1–4 | API contracts | 0.8 | `D-10` | Claude drafts · PO approves | Done | 2026-12-18: contract v1.0 **approved by the PO** (decisions CD-01–CD-08) in [`packages/api-contracts/`](../packages/api-contracts/README.md): `flyttmail-v1.yaml` (native `/v1`, 35 operations) and `resend-v1.yaml` (`/api/resend/v1`, 29 operations, all plan §3.6 Layer A capabilities), webhook payloads (Standard Webhooks signatures) and error shapes. 487/487 generated contract tests pass, incl. the official Resend SDK 6.48.0 run unchanged against the contract. Not yet verified against Resend itself (WP 2.7, `A-09`). 2026-12-18 (WP 1.1): `429 rate_limited` documented on all 32 other authenticated native operations, an additive correction; 519/519 contract tests. 2026-12-18 (WP 2.3): contract v1.1 **approved by the PO**, adding `replayWebhookDelivery` (36 native operations); 526/526 contract tests. 2026-12-18 (WP 1.8): contract v1.2 **approved by the PO**: message-log filters on `listEmails`, delivery `attempts` on `getEmail`, and `listActivity` (`GET /v1/activity`; 37 native operations); 532/532 contract tests. 2026-12-29: contract v1.2.1 **approved by the PO**, wording only: the id header is `X-<prefix>-Id` on a white-labelled installation |
| 0.10 | 1–4 | Database schema | 0.8 | — | Claude | Done | 2026-12-18: [`0001_initial_schema.sql`](../database/migrations/0001_initial_schema.sql) (49 tables, forced RLS on 46); [`tenant-isolation.test.ts`](../tests/security/tenant-isolation.test.ts) 13/13 pass on PostgreSQL 16.15, incl. pooled-connection and service-role cases |
| 0.11 | 1–4 | Milestone acceptance criteria | 0.8 | — | Claude drafts · PO approves | Done | 2026-12-18: [`ACCEPTANCE_CRITERIA.md`](ACCEPTANCE_CRITERIA.md) v1.0 approved by the PO (67 criteria, release-gate schedule, BW-1, evidence template) |
| 1.1 | 1–4 | Port accounts, API keys, auth, rate limits and quotas to NestJS + Postgres | 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.10, 0.11 | — | Claude | In progress | 2026-12-18, started before its Phase 0 dependencies are all Done (the code needs none of the open ones to be built and tested): first slice in [`apps/api/`](../apps/api/README.md) on NestJS 12 (Fastify) + PostgreSQL 16: accounts, API keys (create, list with paging, revoke), Bearer authentication by key hash, scopes, organization suspend/reinstate/close, per-key rate limits from the plan with `Retry-After`, daily and monthly quotas safe under concurrency, operator provisioning, security events. Every response checked against the approved contract. 12/12 tests pass; 4 mutation checks caught. Remaining: rate limits per process until Redis (WP 1.9, `I-02`); plan limits in `0002_plan_limits.sql` proposed until `B-01`; not deployed until PostgreSQL hosting (`I-01`/`D-11`) |
| 1.2 | 1–4 | Domains: DKIM generation, DNS records, verification job (re-check every 24h) | — | `N-01`, `N-02` | Claude | In progress | 2026-12-18: customer domains built on the new stack ([`packages/domains`](../packages/domains/README.md), migration 0007, `/v1/domains` on the API, the re-check in [`services/scheduler`](../services/scheduler/README.md)); `N-01`/`N-02` block only the platform's own records, not this code. A 2048-bit DKIM key per domain with the private key in the secret store; DKIM, SPF and the bounce MX on the VERP return-path subdomain, optional DMARC; strict checks (one SPF record including FlyttMail's, this DKIM key, the bounce MX host); a DNS outage decides nothing and never stops a verified domain; records removed from a verified domain → `dns_changed`, a security event, sends refused and queued mail failed by the delivery worker; re-check every 24 hours (hourly for new or unanswered domains) with `SKIP LOCKED`; `domain.verified`/`failed`/`dns_changed` webhooks once per change; deletion keeps the history and removes the key. Domain tests 9/9 (a send signed with the API-made key verified by mailauth), package 4/4, 36 mutation checks: 33 caught, 3 equivalent; API 101/101. Remaining: the platform domain's records (`N-01`, `N-02` with the MTA IPv4 `I-04`); DKIM key rotation; the Resend-namespace domain operations (WP 2.7) |
| 1.3 | 1–4 | Send API: single, batch, idempotency, validation, content screening | 1.1 | — | Claude | In progress | 2026-12-18: built in [`apps/api/`](../apps/api/README.md) on PostgreSQL: `POST /v1/emails` and `/v1/emails/batch` (all-or-nothing, up to 100), list, get, reschedule, cancel and the event timeline. Persist-then-acknowledge in one transaction (message, recipients, attachments, events, outbox row, quota); bodies and attachments in a content store outside the database (local disk until `I-03`). Idempotency for 24 hours, safe under 20 concurrent requests (AC-1.08). Validation to the contract, verified sending domains, domain-restricted keys, plan features, active enforcement blocks, templates, content screening. 24/24 API tests; 11 mutation checks caught. Delivery built 2026-12-18 (WPs 1.5, 1.9). Remaining: domains are created by hand until WP 1.2; content not encrypted at rest until object storage (`I-03`) |
| 1.4 | 1–4 | Templates with versions and preview | — | `D-04` | Claude | Blocked (onboarding) | — |
| 1.5 | 1–4 | Own delivery: Postfix MTA on Hetzner, warm-up, DSN bounces (ADR-006; SES only if `D-23`) | — | `A-04`, `A-08`, `I-04`, `N-01`, `D-23` | Claude | In progress | Pulled forward from WPs 5.1–5.3 on 2026-12-18. 2026-12-18: [`infrastructure/mta`](../infrastructure/mta/README.md) built: `provision.sh` (Postfix direct-to-MX, submission 587 with TLS + SASL + source-IP list + VERP-only senders, port 25 for bounces only, DSN pipe to the API, nftables, fail2ban, Let's Encrypt) and the API side (`POST /feedback/mta/:token`, DSN parser, SMTP provider asks for DSNs). End-to-end test with a real Postfix 3.8.6: 20/20, DKIM passes; prototype 26/26. Warm-up limits in the workers built the same day (daily limit that grows only on clean, fully used days; broadcasts capped at half; overflow to a fallback relay or the next day; `GET /admin/warmup`; production refuses own IPs without it): prototype 34/34. Complaint handling built the same day: ARF reports to `fbl@<MTA host>` become `email.complained` with suppression (recipient must be one the email went to; redacted multi-recipient reports count but suppress nobody), non-report mail to `fbl@` is forwarded to ops, and every message carries a DKIM-signed `Feedback-ID` for Gmail Postmaster Tools. Prototype 39/39, MTA e2e 24/24. Second DKIM signature with FlyttMail's own domain (`PLATFORM_DKIM_*`, `dkim-keygen`, `GET /admin/platform-dkim`), so Yahoo CFL and Gmail Postmaster Tools need one registration: both signatures verified with mailauth, prototype 45/45, MTA e2e 24/24. Separate warm-up limits for Gmail, Microsoft and Yahoo (half the schedule each, own health; Workspace/365 domains found by MX and cached): prototype 50/50. Per-IP pools: each sending IP warmed up on its own (`WARMUP_IP_POOLS` / MTA `IP_POOLS`, Postfix transport per IP chosen by the `X-Flyttmail-Pool` header): prototype 56/56, MTA e2e 28/28. Waits on a server: `A-04`, `A-08`, `I-04`, `N-01` 2026-12-18, the delivery part on the new stack ([`services/delivery-worker`](../services/delivery-worker/README.md)): claim, build and sign (customer key, then FlyttMail's), VERP return path, the SMTP relay transport with DSNs, per-recipient outcomes, hard-bounce suppression, durable jittered retries, dead letters, and the duplicate rule tested at every SMTP stage (AC-2.02 progress). 2026-12-18, warm-up ported to the new stack ([`packages/warmup`](../packages/warmup/README.md), migration 0005): daily limits per IP pool and per mailbox provider, broadcast share, pools by most room, the `X-Flyttmail-Pool` header for the MTA, overflow to a `relay` transport or a hold until the next UTC day, reservations given back for recipients the own MTA did not accept, and the production guard; `GET /admin/warmup` on the API. Warm-up tests 20/20, 22 mutation checks caught; worker 28/28, API 58/58. 2026-12-18, bounce and complaint ingestion on the new stack ([`services/inbound-worker`](../services/inbound-worker/README.md)): the MTA's DSNs and ARF complaints become `delivered`, `bounced` (hard: suppressed for every stream; soft: not), `deferred` (the message stays `sent`) and `complained` (suppressed), matched to the message by VERP, return-path host and ENVID, applied once with the message row locked, `delivery_uncertain` reconciled from the reports, and counted toward the IP pool's warm-up health; the MTA now accepts the new stack's UUID message ids. Feedback tests 18/18 with 23 mutation checks caught; inbound worker 4/4, API 76/76. SES feedback waits on `D-23`. Waits on a server: `A-04`, `A-08`, `I-04`, `N-01` |
| 1.6 | 1–4 | First internal tenant (one group application) live on EIP | — | `B-03` | PO + Claude | Blocked (onboarding) | — |
| 1.7 | 1–4 | Security baseline (§5.1) | — | `I-08`, `S-09` | Claude | Blocked (onboarding) | — |
| 1.8 | 1–4 | Message logs | 1.3 | — | Claude | In progress | 2026-12-18: contract v1.2 **approved by the PO** and built on the new stack (migration 0008, [`apps/api`](../apps/api/README.md#message-log-wp-18-contract-v12)): `GET /v1/emails` searches by recipient (To, Cc, Bcc), sender address, tag, subject text and acceptance time, with every filter combinable and paged; `GET /v1/emails/{id}` shows every delivery attempt (provider, outcome, SMTP stage, reply, times and each recipient's answer, failovers included; the router's internals stay out), recorded by the delivery worker; `GET /v1/activity` (`listActivity`) is the organization's event feed, newest first, by type, email and recipient. The feed is at `/v1/activity` (the prototype's path) because `/v1/events` is the product-event ingestion operation. Log tests 4/4 with 32 mutation checks caught; API 105/105. Remaining: a message log view in the new dashboard (the prototype's dashboard still reads its own API); `AC-1.10` to be approved |
| 1.9 | 1–4 | Redis queue core | — | `I-02` | Claude | In progress | 2026-12-18: built ahead of `I-02` (the code needs only a Redis to test against): BullMQ queues `send.transactional` and `send.marketing` ([`packages/queues`](../packages/queues/README.md)); the outbox relay and scheduler ([`services/scheduler`](../services/scheduler/README.md)): outbox rows published with stable job ids in the transaction that marks them published, due scheduled mail and retries promoted from PostgreSQL rows (architecture DD-11), messages left `sending` swept to `delivery_uncertain`; the delivery worker ([`services/delivery-worker`](../services/delivery-worker/README.md)). Migration 0004. Worker 26/26, API 38/38 (14 delivery tests with PostgreSQL and Redis); 19 mutation checks caught; Redis in CI. Remaining: Redis hosting (`I-02`) and deployment (WP 0.2); API rate limits still per process (WP 1.1) |

## Stage 2 — Developer platform (weeks 5–8)

Plan: [§8.3](./EXECUTION_PLAN.md).

| WP | Weeks | Work package | Waits on WPs | Onboarding items | Executor | Status | Evidence / date |
|----|-------|--------------|--------------|------------------|----------|--------|-----------------|
| 2.1 | 5–8 | BullMQ queues (send, webhook, scheduled, campaign fan-out) | — | `I-02` | Claude | In progress | 2026-12-18: send queues per stream and scheduled promotion built with WP 1.9 (scheduled mail is a PostgreSQL row promoted when due, not a delayed job: DD-11). Remaining: campaign fan-out (WP 3.2) queue (webhooks need none: PostgreSQL rows, DD-15, 2026-12-18); Redis hosting (`I-02`) |
| 2.2 | 5–8 | Scheduled sending, reschedule and cancel | 2.1 | — | Claude | In progress | 2026-12-18: scheduling, reschedule and cancel in the send API (WP 1.3); promotion when due in [`services/scheduler`](../services/scheduler/README.md), tested end to end (`apps/api/test/delivery.test.ts`). Remaining: WP 2.1 |
| 2.3 | 5–8 | Signed webhooks with retries, delivery log and manual replay | 2.1 | — | Claude | In progress | 2026-12-18: built on the new stack ([`services/webhook-worker`](../services/webhook-worker/README.md), migration 0006, `/v1/webhooks` on the API): endpoints with secrets in the secret store (shown once; 24-hour rotation overlap, proposed until WP 2.4), deliveries created by the database in each event's transaction, Standard Webhooks signatures (CD-04, CD-05) verified with the `standardwebhooks` library, 8 attempts over about 27 hours with jitter, the same bytes on every retry, server-side request forgery guard (every resolved address public, connection pinned, no redirects, 10 s), the delivery log, and replay of one delivery or of an endpoint's failed ones. Not on the `webhooks` queue: PostgreSQL rows claimed with `SKIP LOCKED` (architecture DD-15), so it does not wait on WP 2.1 or Redis. Webhook tests 15/15 with 47 mutation checks caught; worker 3/3. Same day: contract v1.1 approved by the PO and built: customers replay one delivery (`replayWebhookDelivery`; `409` while in progress); webhook tests 16/16, 53 mutation checks caught, API 92/92. Remaining: Resend-namespace payloads come with WP 2.2 |
| 2.4 | 5–8 | SMTP relay on 587 (STARTTLS) and 465 (TLS) with a real certificate | — | `N-03`, `S-05` | Claude | Blocked (onboarding) | — |
| 2.5 | 5–8 | Next.js console organised into the **six workspaces** of §2.1 (Sending, Templates, Audience, Automation, Analytics, Developers) | 0.1 | `D-15` | Claude | Blocked (onboarding) | — |
| 2.6 | 5–8 | Transport abstraction and second provider | — | `A-03`, `S-03` | Claude | Blocked (onboarding) | — |
| 2.7 | 5–8 | Resend compatibility, Layer A | — | `A-09`, `D-10`, `L-05` | Claude | Blocked (onboarding) | — |
| 2.8 | 5–8 | Identity & Access | — | `D-12` | Claude | Blocked (onboarding) | — |
| 2.9 | 5–8 | SDKs (Layer B) | — | `D-10`, `D-13` | Claude | Blocked (onboarding) | — |
| 2.10 | 5–8 | Migration toolkit (Layer C) | 2.7 | `A-09` | Claude | Blocked (onboarding) | — |
| 2.11 | 5–8 | Transactional/marketing isolation (§2.2) | 2.1 | `D-14` | Claude | Blocked (onboarding) | 2026-12-18 (part, with WP 1.9): one queue and one worker pool per stream, tested (marketing never on the transactional queue). Remaining: separate IP pools and domains per stream (`D-14`) |
| 2.12 | 5–8 | API security (§5.1) | 2.8 | — | Claude | Waiting (WPs) | — |
| 2.13 | 5–8 | Documentation and API usage reporting | 0.9, 2.5 | — | Claude | Waiting (WPs) | — |
| 2.14 | 5–8 | Retention policies (§3.8.3) | — | `D-07` | Claude | Blocked (onboarding) | — |

## Stage 3 — Commercial email platform (weeks 9–12)

Plan: [§8.4](./EXECUTION_PLAN.md).

| WP | Weeks | Work package | Waits on WPs | Onboarding items | Executor | Status | Evidence / date |
|----|-------|--------------|--------------|------------------|----------|--------|-----------------|
| 3.1 | 9–12 | Audiences, contacts, CSV import, custom fields | 1.1 | — | Claude | Waiting (WPs) | — |
| 3.2 | 9–12 | Segments | — | `L-02` | Claude | Blocked (onboarding) | — |
| 3.3 | 9–12 | Automation engine (event and contact triggers; send/wait/condition), visual builder in console | 2.1 | — | Claude | Waiting (WPs) | — |
| 3.4 | 9–12 | Double opt-in and hosted signup forms | — | `L-02` | Claude | Blocked (onboarding) | — |
| 3.5 | 9–12 | Template Studio visual builder (§2.3) | — | `D-04`, `I-03` | Claude | Blocked (onboarding) | — |
| 3.6 | 9–12 | Campaign completion (§2.4) | 3.2 | — | Claude | Waiting (WPs) | — |
| 3.7 | 9–12 | Automation completion (§2.5) | 3.3 | — | Claude | Waiting (WPs) | — |
| 3.8 | 9–12 | Template Studio developer builder (§2.3) | 1.4 | `D-16` | Claude | Blocked (onboarding) | — |
| 3.9 | 9–12 | Subscription and billing | — | `B-02`, `S-07` | Claude | Blocked (onboarding) | — |
| 3.10 | 9–12 | Customer onboarding | 3.9 | `L-04` | Claude | Blocked (onboarding) | — |
| 3.11 | 9–12 | Sending quotas and usage metering | 3.9 | `B-01`, `D-22` | Claude | Blocked (onboarding) | — |
| 3.12 | 9–12 | Data subject rights (GDPR) | 2.14 | `L-07` | Claude | Blocked (onboarding) | — |
| 3.13 | 9–12 | Privacy controls | — | `L-09` | Claude | Blocked (onboarding) | — |

## Stage 4 — Security and intelligence (weeks 13–16)

Plan: [§8.5](./EXECUTION_PLAN.md).

| WP | Weeks | Work package | Waits on WPs | Onboarding items | Executor | Status | Evidence / date |
|----|-------|--------------|--------------|------------------|----------|--------|-----------------|
| 4.1 | 13–16 | ClickHouse event pipeline | — | `I-05` | Claude | Blocked (onboarding) | — |
| 4.2 | 13–16 | Google Postmaster Tools and Microsoft SNDS ingestion | — | `A-05`, `A-06`, `N-04` | Claude | Blocked (onboarding) | — |
| 4.4 | 13–16 | OPALAVA Email Security Intelligence (§5.2) | — | `C-07`, `C-08`, `C-09`, `D-19` | Claude | Blocked (onboarding) | — |
| 4.5 | 13–16 | Security event management | 4.4 | — | Claude | Waiting (WPs) | — |
| 4.6 | 13–16 | DKIM key rotation | 1.2 | — | Claude | Waiting (WPs) | — |
| 4.10 | 13–16 | Immutable audit log (§5.1) | — | `I-09` | Claude | Blocked (onboarding) | — |
| 4.11 | 13–16 | OPALAVA detectors (§5.4) | 2.13, 4.4 | — | Claude | Waiting (WPs) | — |
| 4.12 | 13–16 | Attachment and URL inspection (§5.6) | — | `C-09` | Claude | Blocked (onboarding) | — |
| 4.13 | 13–16 | Account protection | 2.8, 4.4 | — | Claude | Waiting (WPs) | — |
| 4.14 | 13–16 | Performance benchmarks | 2.1 | — | Claude | Waiting (WPs) | — |

## Stage 5 — Infrastructure independence (weeks 17–24)

Plan: [§8.6](./EXECUTION_PLAN.md).

| WP | Weeks | Work package | Waits on WPs | Onboarding items | Executor | Status | Evidence / date |
|----|-------|--------------|--------------|------------------|----------|--------|-----------------|
| 4.3 | 17–20 | Transport selection engine | 2.6, 4.1, 4.2 | `D-14` | Claude | Blocked (onboarding) | — |
| 4.7 | 17–20 | Self-hosted edition v1 (§6.2.2) | — | `C-10`, `D-09`, `I-07` | Claude | Blocked (onboarding) | — |
| 4.8 | 17–20 | Customer-managed delivery mode | 2.6 | `S-08` | Claude | Blocked (onboarding) | — |
| 5.1 | 21–24 | Dedicated outbound MTA layer, initially Postfix, | — | `A-08`, `I-04` | Claude | Blocked (onboarding) | — |
| 5.2 | 21–24 | Dedicated sending IP management (pools, per-IP transports), IP warm-up controls, rate limiting by recipient provider, reputation monitoring, abuse containment (tenant quarantine to an isolated pool), per §3.7 | 5.1 | — | Claude | Waiting (WPs) | — |
| 5.3 | 21–24 | Inbound Email Engine (§2.6) | 5.1 | `D-17`, `N-05` | Claude | Blocked (onboarding) | — |
| 5.4 | 21–24 | Private enterprise: dedicated IPs, private deployments via DeployPro under the customer's own domains, custom sending capacity, SSO, team roles, audit log, SLAs | — | `B-04`, `B-06`, `C-06` | Claude | Blocked (onboarding) | 2026-12-18, done ahead of the stage: dedicated IPs in the prototype. An operator dedicates an IP pool to an Enterprise account (`/admin/ip-pools`); that account sends only from its own pools and others never do; no spill-over when full. Prototype 59/59. 2026-12-18, ported to the new stack: `dedicated_ip_pools` (forced RLS), `GET/PUT/DELETE /admin/ip-pools` (plan feature `dedicated_ip`, at least one pool stays shared, a downgrade refused while pools are assigned, security events), routing in the delivery worker; tested in `apps/api/test/warmup.test.ts`. The rest of 5.4 is still blocked |
| 5.5 | 21–24 | Gradual volume migration SES → own MTA by tenant and message type, gated by the ADR-001 criteria | 5.1, 5.2, 5.3 | — | Claude | Waiting (WPs) | — |

## Stage 6 — Advanced capabilities (not scheduled)

Plan: [§8.7](./EXECUTION_PLAN.md).

| WP | Weeks | Work package | Waits on WPs | Onboarding items | Executor | Status | Evidence / date |
|----|-------|--------------|--------------|------------------|----------|--------|-----------------|
| 6.1 | — | AI-assisted deliverability intelligence | 4.1, 4.2 | — | Claude | Waiting (WPs) | — |
| 6.2 | — | Intelligent routing | 4.3, 5.2 | — | Claude | Waiting (WPs) | — |
| 6.3 | — | Advanced workflow automation | 3.7 | — | Claude | Waiting (WPs) | — |
| 6.4 | — | Enterprise SSO | 2.8 | `C-04` | Claude | Blocked (onboarding) | — |
| 6.5 | — | Advanced analytics | 4.1 | — | Claude | Waiting (WPs) | — |
| 6.6 | — | Multi-region deployment | — | `D-05`, `D-20` | Claude | Blocked (onboarding) | — |
| 6.7 | — | Enterprise SLA and compliance programme | — | `B-04`, `L-08`, `L-10` | PO + Claude | Blocked (onboarding) | — |
| 6.8 | — | Optional customer-managed encryption keys (private enterprise, §6.2.3) | 1.7 | `S-09` | Claude | Blocked (onboarding) | — |

## Change log

| Date | Change |
|------|--------|
| 2026-12-18 | Contract v1.2 approved by the PO and WP 1.8 in progress: message-log search on `GET /v1/emails`, delivery attempts with each recipient's answer on `GET /v1/emails/{id}`, and the activity feed `GET /v1/activity` (not `/v1/events`, which is product-event ingestion); migration 0008. |
| 2026-12-18 | WP 1.2 in progress: sending domains built on the new stack (`packages/domains`, migration 0007, `/v1/domains`, the scheduler's 24-hour re-check, `domain.*` webhooks); the platform domain's own records still wait on `N-01`/`N-02`. |
| 2026-12-18 | Contract v1.1 approved by the PO: `replayWebhookDelivery` (customer replay of one webhook delivery), built in WP 2.3. |
| 2026-12-18 | WP 2.3 in progress: signed webhooks built on the new stack (`services/webhook-worker`, migration 0006, `/v1/webhooks` and the operator replay routes); waits on the product owner for a customer replay operation in contract v1.1. WP 2.1: the webhook queue is not needed (architecture DD-15). |
| 2026-12-18 | WP 1.5: bounce and complaint ingestion ported to the new stack (`services/inbound-worker`: `POST /feedback/mta/:token` for the MTA's pipe); the MTA's sender, recipient and transport patterns accept UUID message ids (without this the MTA would refuse the new worker's mail). Feedback 18/18 with 23 mutation checks caught, inbound worker 4/4, API 76/76. Architecture spec v1.4 (DD-14). Statuses and blocked counts unchanged. |
| 2026-12-18 | WP 1.5: warm-up limits, per-provider limits and per-IP pools ported to the new stack (`packages/warmup`, migration 0005, delivery worker, `GET /admin/warmup`); WP 5.4 part: dedicated IPs ported (`/admin/ip-pools`). Own-IP volume no longer needs the prototype path. Warm-up 20/20 with 22 mutation checks caught, worker 28/28, API 58/58. Architecture spec v1.3 (DD-13). Statuses and blocked counts unchanged. |
| 2026-12-18 | WP 1.9 In progress (ahead of `I-02`): send queues, outbox relay, scheduler and delivery worker on PostgreSQL + Redis; WP 1.5 delivery part on the new stack; WPs 2.1, 2.2 In progress, WP 2.11 part. Migration 0004. Worker 26/26, API 38/38, 19 mutation checks caught. Architecture spec v1.2 (DD-11, DD-12). Blocked counts: Stage 1 5, Stage 2 9. |
| 2026-12-18 | WP 1.3 In progress: the send API on NestJS + PostgreSQL (single, batch, idempotency, validation, screening, scheduling, reading); 24/24 API tests. Migration 0003 (idempotency keys, proposed plan features). Architecture spec v1.1 (DD-09, DD-10). |
| 2026-12-18 | WP 1.1 In progress: NestJS + PostgreSQL API for accounts, API keys, auth, rate limits and quotas (12/12 tests). Contract: `429` documented on every authenticated operation. |
| 2026-12-18 | WP 5.4 (part, ahead of Stage 5): dedicated IPs for one account, built on the IP pools. Prototype 59/59. |
| 2026-12-18 | WP 0.3 In progress: CI on GitHub Actions (tests with PostgreSQL and OpenBao, no skips; MTA e2e; staging image). AC-1.06 now has CI evidence. Stage 1 blocked count corrected to 6. |
| 2026-12-18 | WP 1.5: per-IP warm-up pools; the app picks the IP, the MTA sends from it. Prototype 56/56, MTA e2e 28/28. |
| 2026-12-18 | WP 1.5: separate warm-up limits per mailbox provider (Gmail, Microsoft, Yahoo); prototype 50/50. |
| 2026-12-18 | Sending domain `mail.flyttmail.com` decided; DNS plan in `docs/dns/`; staging signs with `stg1` (`N-01` decided, `N-02`, `N-03` in progress). |
| 2026-12-18 | WP 1.5: second DKIM signature with FlyttMail's own domain; new secrets `S-10`, `S-11` in the onboarding register. |
| 2026-12-18 | WP 1.5: complaint handling (ARF feedback loops, signed `Feedback-ID`); prototype 39/39, MTA e2e 24/24. |
| 2026-12-18 | WP 1.5: IP warm-up limits enforced in the workers (prototype 34/34). |
| 2026-12-18 | WP 1.5 in progress: MTA provisioning and DSN feedback built and tested end to end (20/20); the production host waits for `A-04`, `A-08`, `I-04`, `N-01`. |
| 2026-12-18 | WP 0.2 in progress: prototype staging deployed on DEPLOYPRO (`flyttmail-staging`); `C-05` in progress from the DEPLOYPRO API. |
| 2026-12-18 | WP 0.4 in progress: secret providers built and tested (27/27, incl. a real OpenBao 2.7.4); production OpenBao waits for `A-04`. |
| 2026-12-18 | ADR-006: own Hetzner servers and own sending from Stage 1; secrets in OpenBao. WP 0.4 now needs `A-04` (not `A-01`/`D-05`); WP 1.5 is now own delivery (MTA, warm-up, DSN bounces); new item `D-23`. WPs 5.1–5.3 keep the scale-out parts. |
| 2026-12-18 | `D-05` decided: `eu-north-1` (Stockholm), EU/EEA-only data residency. WP 0.4 now waits only on `A-01`. |
| 2026-12-18 | WP 0.9 Done: API contracts v1.0 and decisions CD-01–CD-08 approved by the PO. |
| 2026-12-18 | WP 0.9 in progress: API contracts v1.0 draft (native and Resend-compatible), 487/487 contract tests pass; awaiting PO approval of CD-01–CD-08. Stage 1 has no Ready row left: the remaining rows wait on onboarding items. |
| 2026-12-18 | `D-06` and `D-10` decided. WP 0.9 Ready. WP 0.4 now also needs `A-01` and `D-05`. |
| 2026-12-18 | WPs 0.8 and 0.11 Done: architecture specification and acceptance criteria approved by the PO. |
| 2026-12-18 | WP 0.11 in progress: acceptance criteria v0.1 drafted, awaiting PO approval. |
| 2026-12-18 | WP 0.10 Done (schema, RLS, 13/13 isolation tests). WP 0.8 in progress (spec v0.1 written, awaiting review). |
| 2026-12-18 | WP 0.1 Done (Turborepo workspaces, tests and typecheck pass). WP 0.7 in progress (restructure done; private pending). |
| 2026-12-18 | Brand changed to FlyttMail; product repository is `ICOFCUCAM/flyttmail` once made private (`A-10`). |
| 2026-12-18 | `D-01`, `D-02`, `D-18` Ready; `D-03` in progress (NkongMail). WP 0.1 is now Ready; WP 0.6 in progress. |
| 2026-12-17 | Register opened from Execution Plan v1.0: every work package of Phases 0–6, arranged into Blueprint B Stages 1–6, with onboarding dependencies, executor and initial status. |
