# Flyttmail — Execution Plan

> **Status:** Living document, v0.1 (2026-12-17).
> **Companion:** [`ONBOARDING_REGISTER.md`](./ONBOARDING_REGISTER.md) lists every account, credential, decision and
> piece of infrastructure this plan depends on. Work items here reference register IDs (for example `D-01`, `S-03`).
> A work item can start only when its register dependencies are marked **Ready**.

## How to use this plan

1. **Collect input.** The product owner adds requirements in chat. Claude folds each addition into this file and
   logs it in the [Change log](#14-change-log).
2. **Onboard.** Each register row is worked to **Ready**: a decision is made, an account exists, or a credential is
   stored in the secret store. Secrets never go into the register or the repo; the register records only that the
   secret exists and where it is stored.
3. **Execute.** Phases run in order. A phase is done when every acceptance criterion in its section passes, and that is
   verified by tests or a recorded check.
4. **Review.** At the end of each phase, update the [status table](#2-capability-map-and-current-status) and the
   [risks](#11-risks-and-mitigations).

---

## 1. Vision and positioning

Flyttmail is a **proprietary email infrastructure and delivery platform** inside the group's technology ecosystem.
It replaces dependence on Resend, SendGrid or Mailgun with a product the group owns.

- **Internal use.** Every group application sends transactional email, authentication email, notifications and
  marketing campaigns through Flyttmail.
- **Commercial use.** Developers and companies buy it as a service through an API, an SMTP relay, a dashboard and
  subscription plans.

**The key architectural distinction:** Flyttmail's software owns the API, users, templates, queues, analytics and
customer experience (the *control plane*). A delivery engine or external provider transports the messages (the
*delivery plane*). The platform starts on an established provider (Amazon SES) and gradually takes over more of the
delivery infrastructure (own SMTP, dedicated IPs), without customers noticing the switch.

## 2. Capability map and current status

A working **prototype** is in this repository (`src/`, 18 passing tests). It proves the domain logic end to end on a
deliberately simple stack (Fastify + SQLite + a database-backed queue). The production build moves this logic onto
the target stack (§6). Status key: ✅ in prototype · 🟡 partial · ⬜ not started.

| # | Module | Scope | Status |
|---|--------|-------|--------|
| 1 | **Email API** | REST API, SDKs, SMTP relay, authentication, batch and scheduled sending | ✅ REST, API keys (full/sending-only, domain-scoped), batch (100), scheduled (≤30 days), idempotency keys, SMTP relay (AUTH with API key) · ⬜ SDKs (JS, Python, PHP, Go), OpenAPI spec |
| 2 | **Email Template Studio** | Visual builder, HTML editor, reusable templates, React Email, versioning | ✅ templates with variables, escaping, fallbacks, immutable versions, preview, HTML editor in console · ⬜ visual drag-and-drop builder, React Email rendering, template locales |
| 3 | **Campaign Management** | Contacts, audiences, segmentation, newsletters, broadcasts, scheduling | ✅ audiences, contacts with custom data, bulk import (10k/call), segments (eq/neq/contains/exists/gt/lt), broadcasts, scheduling, one-click unsubscribe · ⬜ double opt-in, signup forms, A/B tests, CSV upload UI |
| 4 | **Delivery Intelligence** | Delivery events, bounces, complaints, opens, clicks, suppression lists, analytics | ✅ per-recipient event timeline, hard/soft bounce handling, SES bounce/complaint/delivery feedback (signed SNS), suppression list, signed open/click tracking, rates (delivery, bounce, complaint, open, click) · ⬜ inbound DSN parsing for own MTA, ISP feedback loops (ARF), per-mailbox-provider breakdown, Google Postmaster / Microsoft SNDS ingestion |
| 5 | **Email Automation** | Welcome sequences, password resets, reminders, event-triggered messages, conditional workflows | ✅ event triggers (`POST /v1/events`), contact-created triggers, send / wait / condition steps, run tracking · ⬜ visual workflow builder, branching beyond forward jumps, goal exits, per-run timeline UI |
| 6 | **Developer Platform** | API keys, webhooks, logs, usage limits, documentation, SDKs, developer environments | ✅ API keys, signed webhooks with retries and delivery log, activity log, plans with quotas, per-key rate limits, operator console · ⬜ public docs site, SDKs, sandbox/test-mode keys, team members and roles |
| — | **Abuse protection (OPALAVA)** | See §5 | 🟡 content screening, volume/bounce/complaint auto-suspend, credential-stuffing detection, security event stream to OPALAVA · ⬜ OPALAVA-side rules, URL reputation, ML scoring |
| — | **Commercial** | Plans, billing, onboarding | 🟡 plan limits and feature gating · ⬜ billing provider, self-serve signup, invoices, customer KYC |

## 3. Architecture

```
                         ┌──────────────────────────────────────────────┐
                         │          FLYTTMAIL — MAIL INFRASTRUCTURE      │
                         │   API · SMTP relay · Templates · Campaigns ·  │
                         │            Automation · Analytics             │
                         └──────────────────────────────────────────────┘
                                             │
        ┌──────────────────┬─────────────────┼──────────────────┬──────────────────┐
        │ API Gateway       │ Email Engine     │ Queue Engine      │ Analytics Engine │
        │ auth, rate limits │ render, validate │ Redis + BullMQ    │ events, reports  │
        │ quotas, OPALAVA   │ DKIM, tracking   │ workers, retries  │ (ClickHouse)     │
        └──────────────────┴─────────────────┴──────────────────┴──────────────────┘
                                             │
                         ┌───────────────────┴──────────────────┐
                         │        DELIVERY INFRASTRUCTURE         │
                         │  provider adapters + failover routing  │
                         └───────────────────┬──────────────────┘
               ┌─────────────────────────────┼─────────────────────────────┐
         Amazon SES                     Own SMTP (Postfix/MTA)          Other relays
      (initial delivery)              (future: dedicated IPs)        (fallback providers)
               └─────────────────────────────┼─────────────────────────────┘
                                             ▼
                          Recipient mail servers (Gmail, Outlook, Yahoo, corporate)
```

### 3.1 Components

| Component | Responsibility | Prototype file(s) |
|-----------|----------------|-------------------|
| API Gateway | API-key auth, per-key rate limiting, plan quotas, feature gating, request validation | `src/auth.ts`, `src/routes/*` |
| SMTP relay | Accepts mail from legacy apps over SMTP; same pipeline as the API | `src/smtp-relay.ts` |
| Email Engine | Address validation, template rendering, content screening, MIME build, DKIM signing, tracking | `src/services/emails.ts`, `templates.ts`, `tracking.ts` |
| Queue Engine | Durable queues for emails, webhooks, broadcasts and automation runs; retries with backoff (1m→24h, 8 attempts) | `src/worker.ts` |
| Delivery adapters | `ses`, `smtp`, `mx` (own) and `log` providers; ordered failover chain | `src/services/providers.ts` |
| Feedback processing | SES/SNS bounce, complaint and delivery notifications; suppression | `src/routes/public.ts`, `src/services/sns.ts` |
| Analytics Engine | Event store, rates, daily series | `src/routes/platform.ts` (`/v1/analytics`) |
| Campaigns and Automation | Audiences, segments, broadcasts, workflows | `src/services/broadcasts.ts`, `automations.ts`, `segments.ts` |
| Security | Content screening, abuse detection, auto-suspend, OPALAVA forwarding | `src/services/security.ts` |
| Admin / tenant ops | Provisioning, plans, suspension review, security events | `src/routes/admin.ts` |

### 3.2 Delivery routing rules

- Providers are tried **in order** (`DELIVERY_PROVIDERS=ses,smtp,mx`). The chain moves to the next provider only when
  a provider is *unavailable* (connection or auth failure, or a 4xx at connect). It never moves on after a recipient
  bounce (5xx), because that would multiply complaints.
- Hard bounces (5xx) suppress the address for that tenant. Soft failures (4xx) are retried on the backoff schedule;
  after the last attempt the email is marked `failed`.
- Suppressed recipients are removed before sending and recorded as `email.suppressed`.
- Bcc recipients travel only in the SMTP envelope, never as a header.
- Return-Path uses VERP (`bounce+<email_id>@bounces.<customer-domain>`), so asynchronous bounces from the own MTA can
  be matched to a message.

## 4. Ecosystem integration

| Platform | Responsibility | Integration contract Flyttmail needs |
|----------|----------------|--------------------------------------|
| **BAUTA** | Core backend, database, tenant management, API and storage | PostgreSQL connection (or schema) for Flyttmail; tenant identity (how a BAUTA tenant maps to a Flyttmail account); object storage for attachments and archived raw messages; SSO for the console. **Register: `C-01`–`C-04`** |
| **DEPLOYPRO** | Server provisioning, installation, upgrades, customer deployments | Deployment manifests for API, workers, MTA nodes, Redis and ClickHouse; secret injection; zero-downtime upgrade flow; dedicated per-customer deployments for Enterprise. **Register: `C-05`–`C-06`** |
| **OPALAVA** | Security monitoring, abuse detection, API protection, threat intelligence | Ingest endpoint for Flyttmail security events (signed, implemented: `OPALAVA_WEBHOOK_URL`); action API so OPALAVA can suspend or reinstate an account or block a key; threat-intel feed (malicious URLs/domains, IPs). **Register: `C-07`–`C-09`** |
| **Flyttmail** | Email APIs, delivery, campaigns, automation and analytics | Exposes: REST API, SMTP relay, webhooks, admin API, security event stream |

Group applications (for example the FlyttGo products) become the first tenants: each gets a Flyttmail account,
verifies its sending domain, and swaps its current email provider for the Flyttmail API or SMTP relay.

## 5. Security and abuse prevention (OPALAVA)

A commercial email platform is a target: attackers want its reputation to send spam and phishing. Each threat below
has a control in Flyttmail and a role for OPALAVA.

| Threat | Flyttmail control | Status | OPALAVA role |
|--------|-------------------|--------|--------------|
| API credential theft / unauthorized access | Keys stored hashed (SHA-256), shown once; sending-only and domain-scoped keys; revocation; `last_used_at`; key events logged | ✅ | Alert on use from new geographies or ASNs; key-leak scanning |
| Compromised accounts sending spam | Bounce rate >10% (≥100 sends) or complaint rate >0.3% (≥300) in 24h → auto-suspend; queued mail is **held**, not sent | ✅ | Correlate with login anomalies; decide reinstatement |
| Sudden abnormal volume | Last hour >10× the 7-day hourly average (and ≥500) → auto-suspend | ✅ | Tune per-tenant baselines |
| Malicious attachments | Executables, scripts and macro-enabled Office files blocked by extension and magic bytes | ✅ | Sandbox/AV scanning of other attachments |
| Malicious links | Blocklisted link domains rejected; bare-IP links reported | 🟡 | URL reputation / threat-intel feed (`C-09`) |
| Unauthorized domain/DNS changes | Domain create/delete logged; a verified domain whose DNS stops matching raises `domain.dns_changed` | ✅ | Alerting and investigation |
| Credential abuse / account takeover | ≥20 invalid keys from one IP in 10 min raises `auth.credential_stuffing` | ✅ | IP blocking at the edge; MFA on console logins (with BAUTA SSO) |
| Suspicious campaign activity | Broadcasts only from verified domains; content screening on every message; plan gating | 🟡 | Content classification (phishing kits, brand impersonation) |
| Quota bypass attempts | Quotas reserved transactionally at enqueue (API, batch, SMTP, broadcasts, automations all share one path); per-key rate limits | ✅ | Detect multi-account farming (same payment method, IPs) |

Every security event is stored in `security_events` and forwarded in signed batches to OPALAVA. Suspension alerts
administrators through that stream. Admins review via `GET /admin/security-events` and reinstate or purge via the
admin API.

## 6. Technology stack

| Component | Target technology | Prototype today | Migration note |
|-----------|-------------------|-----------------|----------------|
| Frontend | Next.js, React, TypeScript, Tailwind | Single-file console (`public/index.html`) | Rebuild console as a Next.js app against the same REST API |
| Backend | NestJS | Fastify + TypeScript services | Services in `src/services/` are framework-free; wrap them in NestJS modules (one per module in §2) |
| Database | PostgreSQL through BAUTA | SQLite (`node:sqlite`) | Schema in `src/db.ts` is portable SQL; move to migrations (Prisma or TypeORM), add row-level tenant isolation |
| Queue | Redis + BullMQ | Database-backed queue | One BullMQ queue per concern (send, webhook, broadcast fan-out, automation); delayed jobs for scheduling |
| Email rendering | React Email | Mustache-style templates | Add React Email as a second template engine; keep variable templates for the API |
| SMTP transport | Postfix or provider adapters | Nodemailer adapters (SES, SMTP, direct MX) | Phase 5: Postfix (or KumoMTA/Haraka) cluster behind the `smtp` adapter |
| Analytics | ClickHouse (as volume grows) | SQL aggregates on the events table | Dual-write events to ClickHouse once events pass ~10M/month |
| File storage | BAUTA storage | Base64 in database | Attachments and raw `.eml` archive to object storage |
| Infrastructure | Hetzner + DeployPro | Single process | Separate API, worker and MTA roles (already supported: `ROLE=api|worker`) |
| Security | OPALAVA | Built-in rules + event forwarding | See §5 |
| Monitoring | OpenTelemetry + Prometheus | Fastify logs | Traces per email id; metrics: queue depth, send latency, provider errors, bounce/complaint rates |

## 7. Deliverability requirements

Building the API is the easy part. Reliable inbox placement at Gmail, Outlook and Yahoo is the hard part, and it
gates the commercial launch.

| # | Requirement | How Flyttmail meets it | Status |
|---|-------------|------------------------|--------|
| 1 | SPF | Per-domain record (`v=spf1 include:<platform SPF> ~all`) generated and verified | ✅ (platform SPF host: `N-02`) |
| 2 | DKIM | 2048-bit RSA key per domain, generated on creation; every message signed | ✅ (key rotation ⬜) |
| 3 | DMARC | Recommended `_dmarc` record generated and checked; alignment via DKIM `d=` the customer domain | 🟡 aggregate-report (RUA) processing ⬜ |
| 4 | Reverse DNS / PTR | Required for the own MTA: PTR of each sending IP = HELO hostname | ⬜ Phase 5 (`I-04`) |
| 5 | IP reputation and warming | Shared pools on SES first; own IPs warmed over 4–8 weeks with ramp schedule | ⬜ Phase 5 |
| 6 | Bounce and complaint processing | SMTP-time bounces; SES/SNS feedback with signature verification | ✅ (own-MTA DSN and ARF ⬜) |
| 7 | Suppression management | Automatic on hard bounce, complaint and unsubscribe; manual add/remove | ✅ |
| 8 | Spam prevention and sending limits | Plan quotas, rate limits, content screening, auto-suspend | ✅ |
| 9 | Provider-specific monitoring | Google Postmaster Tools, Microsoft SNDS, per-provider bounce breakdown | ⬜ Phase 4 (`A-05`, `A-06`) |
| 10 | Unsubscribe and regulation | RFC 8058 one-click `List-Unsubscribe` on broadcasts; Gmail/Yahoo bulk-sender rules (spam rate below 0.3%); GDPR, ePrivacy, CAN-SPAM | 🟡 legal review ⬜ (`L-01`–`L-04`) |

**Delivery strategy:** start on Amazon SES behind the Flyttmail API. This lets the group own the software and the
customer experience without first having to build a sending reputation. Add other relays as fallback, then move
volume to the own MTA tenant by tenant once IPs are warmed.

## 8. Roadmap

Each phase lists work packages (WP). The prototype already covers some of them; the production build reimplements
them on the target stack, carrying over the prototype's tests.

### Phase 0 — Foundations (prerequisite)
**Outcome:** the team can build and deploy the target stack.

| WP | Work | Depends on |
|----|------|-----------|
| 0.1 | Decide repo layout: monorepo (Nx/Turborepo) with `apps/api` (NestJS), `apps/console` (Next.js), `apps/worker`, `packages/core` (ported services) | `D-01`, `D-02` |
| 0.2 | Provision dev/staging/prod on Hetzner via DeployPro: Postgres (BAUTA), Redis, object storage | `C-01`, `C-05`, `I-01`–`I-03` |
| 0.3 | CI: typecheck, tests, migrations, container build, deploy to staging | `A-07` |
| 0.4 | Secret management in place; no secrets in repo or register | `D-06` |
| 0.5 | Observability baseline: OpenTelemetry, Prometheus, log aggregation | `I-06` |

**Exit:** a "hello world" NestJS API and Next.js console deploy to staging from CI.

### Phase 1 — Email API, authentication, domains, templates, delivery
**Outcome:** a functional Resend alternative.

| WP | Work | Depends on |
|----|------|-----------|
| 1.1 | Port accounts, API keys, auth, rate limits and quotas to NestJS + Postgres | 0.x |
| 1.2 | Domains: DKIM generation, DNS records, verification job (re-check every 24h) | `N-01`, `N-02` |
| 1.3 | Send API: single, batch, idempotency, validation, content screening | 1.1 |
| 1.4 | Templates with versions and preview; React Email engine | `D-04` |
| 1.5 | SES adapter in production mode; SNS feedback endpoint | `A-01`, `A-02`, `S-01`, `S-02` |
| 1.6 | First internal tenant (one group application) live on Flyttmail | `B-03` |

**Acceptance:** an email sent through the API from a verified domain arrives in Gmail and Outlook inboxes with SPF, DKIM
and DMARC all `pass`. A hard bounce from SES suppresses the address within one minute. All prototype tests for these
features are ported and green.

### Phase 2 — SMTP relay, queues, retries, webhooks, logs
**Outcome:** production-grade transactional email.

| WP | Work | Depends on |
|----|------|-----------|
| 2.1 | BullMQ queues (send, webhook, scheduled); retries with backoff; dead-letter handling | `I-02` |
| 2.2 | Scheduled sending, reschedule and cancel | 2.1 |
| 2.3 | Signed webhooks with retries, delivery log and manual replay | 2.1 |
| 2.4 | SMTP relay on 587 (STARTTLS) and 465 (TLS) with a real certificate | `N-03`, `S-05` |
| 2.5 | Email log and event timeline in the console; search by recipient, tag, status | 0.1 |
| 2.6 | Fallback relay provider in the failover chain | `A-03`, `S-03` |

**Acceptance:** killing the SES connection mid-run fails over to the fallback relay with no lost emails. Webhooks are
delivered at least once with valid signatures. Load test: sustained 100 emails/s for 1 hour, p95 API latency
<150 ms, queue drains.

### Phase 3 — Contacts, campaigns, segmentation, automation
**Outcome:** a marketing email platform.

| WP | Work | Depends on |
|----|------|-----------|
| 3.1 | Audiences, contacts, CSV import, custom fields | 1.1 |
| 3.2 | Segments; broadcast composer; scheduling; one-click unsubscribe; preference centre | `L-02` |
| 3.3 | Automation engine (event and contact triggers; send/wait/condition), visual builder in console | 2.1 |
| 3.4 | Double opt-in and hosted signup forms | `L-02` |
| 3.5 | Visual (drag-and-drop) email builder in Template Studio | `D-04` |

**Acceptance:** a 50,000-contact broadcast to a segment completes within 30 minutes, honours suppressions and
unsubscribes, and reports per-broadcast stats. A welcome sequence triggered by `POST /v1/events` sends its steps on
schedule.

### Phase 4 — Deliverability intelligence, multi-provider routing, OPALAVA protection
**Outcome:** advanced email infrastructure.

| WP | Work | Depends on |
|----|------|-----------|
| 4.1 | ClickHouse event pipeline; analytics by mailbox provider, domain, tag, campaign | `I-05` |
| 4.2 | Google Postmaster Tools and Microsoft SNDS ingestion; DMARC aggregate (RUA) report parsing | `A-05`, `A-06`, `N-04` |
| 4.3 | Routing rules: per-tenant or per-message-type provider selection, cost-aware routing | 2.6 |
| 4.4 | OPALAVA integration: event ingest live, action API (suspend/reinstate/block key), threat-intel URL checks | `C-07`–`C-09` |
| 4.5 | Abuse review console for operators; tenant risk score | 4.4 |
| 4.6 | DKIM key rotation | 1.2 |

**Acceptance:** an attacker scenario (compromised key, spam burst with phishing links) is detected and the account
suspended within 5 minutes, with no more than 1% of the burst delivered. Delivery dashboards show Gmail, Outlook and
Yahoo separately.

### Phase 5 — Dedicated IPs, self-hosted SMTP clusters, inbound email, enterprise
**Outcome:** an independent email infrastructure provider.

| WP | Work | Depends on |
|----|------|-----------|
| 5.1 | Own MTA cluster (Postfix/KumoMTA) on Hetzner with port 25 egress, PTR records and TLS | `I-04`, `A-08` |
| 5.2 | IP pools (shared/dedicated), warm-up automation, per-provider throttling | 5.1 |
| 5.3 | Inbound: bounce (DSN) and ARF feedback-loop processing on `bounces.*`; inbound email routing to webhooks | 5.1, `N-05` |
| 5.4 | Enterprise: dedicated IPs, private deployments via DeployPro, SSO, team roles, audit log, SLAs | `C-06`, `B-04` |

**Acceptance:** at least 30% of group volume moved from SES to the own MTA, with inbox placement no worse than SES
(seed-list tests) and complaint rate below 0.1%.

## 9. Commercial model

Prices and allowances are illustrative starting points. Final numbers depend on SES or provider fees, infrastructure
cost and support load (`B-01`). The limits below are already in `src/config.ts`.

| Plan | Price | Emails / month | Emails / day | Domains | Includes |
|------|-------|---------------:|-------------:|--------:|----------|
| Starter | $0 | 3,000 | 100 | 1 | API access, basic templates, delivery logs |
| Developer | $19 | 50,000 | 5,000 | 10 | + webhooks, scheduling, automation, analytics, broadcasts |
| Business | $79 | 250,000 | 50,000 | 50 | + higher limits, advanced automation, team management*, advanced analytics*, priority support* |
| Enterprise | Custom | Custom | Custom | Custom | Dedicated IPs, private infrastructure, custom sending capacity |

\* Not built yet: team management (Phase 5), advanced analytics (Phase 4), support tooling (`B-05`).

**Unit economics to confirm:** SES costs USD 0.10 per 1,000 emails plus data transfer (`B-01`; confirm current
pricing). A full Developer plan (50k emails) therefore costs about USD 5 in delivery, before infrastructure.

## 10. Prototype reference (what exists today)

- **Run it:** see the repository `README.md`. `npm test` runs 18 end-to-end tests covering auth, domains, sending,
  idempotency, validation, scheduling, quotas, templates, suppressions, bounces, failover, webhooks, tracking,
  broadcasts, automation, auto-suspend, OPALAVA forwarding and SES feedback.
- **API surface:** `/v1/emails` (+ `/batch`, `/:id`, `/:id/cancel`), `/v1/domains`, `/v1/api-keys`,
  `/v1/templates`, `/v1/audiences` (+ contacts, import), `/v1/broadcasts`, `/v1/automations`, `/v1/events`,
  `/v1/webhooks`, `/v1/suppressions`, `/v1/analytics`, `/v1/activity`, `/v1/account`, `/admin/*`.
- **Known prototype limits:** single-writer SQLite; the worker resets in-flight rows on start, so run one worker per
  database; rate limits are per process; no billing; no team members; console authenticates with an API key.

## 11. Risks and mitigations

| Risk | Impact | Mitigation |
|------|--------|-----------|
| Shared reputation damaged by one bad tenant | Inbox placement for every customer drops | Auto-suspend (§5), strict onboarding and KYC for paid plans (`L-04`), separate pools for marketing and transactional mail |
| SES account review or suspension | All delivery stops | Fallback relay (WP 2.6); keep SES bounce rate below 5% and complaint rate below 0.1% |
| Port 25 blocked on new Hetzner servers | Own MTA cannot send | Request unblock early (`A-08`); keep SES as primary until it is granted |
| Gmail/Yahoo bulk-sender rules tighten | Throttling or spam-foldering | One-click unsubscribe, DMARC on all domains, spam-rate monitoring (Phase 4) |
| Scope creep across six modules | Late launch | Ship Phase 1–2 to internal tenants first; marketing features after |
| Legal exposure (GDPR, marketing consent) | Fines, liability | DPA, sub-processor list, consent records, acceptable-use policy (`L-01`–`L-04`) |

## 12. Open decisions

Tracked as `D-*` rows in the register. The most blocking:

1. **`D-01` Stack confirmation:** NestJS + Next.js + Postgres (BAUTA) + BullMQ, as recommended, or keep the prototype stack for Phase 1?
2. **`D-03` Brand and domains:** product name (working name *Flyttmail*), API domain, platform SPF/bounce hostnames.
3. **`C-01` BAUTA:** where it lives and how Flyttmail gets a Postgres database and tenant identity from it. No Supabase project named BAUTA is visible; an *Opalava* project exists (inactive).
4. **`D-05` SES region:** EU region for data residency, such as `eu-north-1` (Stockholm) or `eu-central-1`.

## 13. Pending input from the product owner

The source brief ended at *"7. Commercial opportunity"* and the enterprise note. Additions still expected:

- [ ] Any sections after §7 of the brief (go-to-market, pricing details, team, budget, timeline)
- [ ] Target launch dates per phase
- [ ] Which group applications become the first internal tenants and their monthly volume
- [ ] Answers to the open decisions (§12)

## 14. Change log

| Date | Change |
|------|--------|
| 2026-12-17 | v0.1: plan created from the product brief (capabilities, architecture, ecosystem roles, OPALAVA controls, stack, deliverability, five-phase roadmap, tiers) and the prototype's status. |
