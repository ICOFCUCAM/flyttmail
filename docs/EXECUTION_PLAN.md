# Email Infrastructure Platform (EIP) — Execution Plan

> **Status:** Living document, v0.8 (2026-12-17).
> **Naming:** *EIP* is the internal project designation. The final brand stays open until trademark, domain and
> company-name checks are done (`D-03`, `L-06`, `B-07`). *flyttmail* is only the repository and prototype code name;
> code identifiers such as `X-Flyttmail-Id` are renamed when the brand is chosen.
> **Sources (authoritative, verbatim):** [`source/A-brief.md`](./source/A-brief.md) (Brief A, §1–9) and
> [`source/B-blueprint.md`](./source/B-blueprint.md) (Blueprint B, §1–7.2). This plan organises them
> into work; it does not replace them. Where they disagree, the source wins until the product owner decides.
> **Companion:** [`ONBOARDING_REGISTER.md`](./ONBOARDING_REGISTER.md) lists every account, credential, decision and
> piece of infrastructure this plan depends on. Work items here reference register IDs (for example `D-01`, `S-03`).
> A work item can start only when its register dependencies are marked **Ready**.

## How to use this plan

1. **Collect input.** The product owner adds requirements in chat. Claude first transcribes each addition **word
   for word** into `docs/source/` (text, tables, diagrams with every label, code examples). Only then does it fold the
   addition into this file, with a link back to the source section, and log it in the
   [Change log](#14-change-log). The plan may add analysis, but it must never shorten or reword a source
   requirement in a way that loses detail.
2. **Onboard.** Each register row is worked to **Ready**: a decision is made, an account exists, or a credential is
   stored in the secret store. Secrets never go into the register or the repo; the register records only that the
   secret exists and where it is stored.
3. **Execute.** Phases run in order. A phase is done when every acceptance criterion in its section passes, and that is
   verified by tests or a recorded check.
4. **Review.** At the end of each phase, update the [status table](#2-capability-map-and-current-status) and the
   [risks](#11-risks-and-mitigations).

---

## 1. Vision and positioning

EIP is an **independent, proprietary email infrastructure platform** that competes with Resend. It also offers
something Resend's standard managed service does not: customers can **buy the platform and deploy it on their own
infrastructure**.

**Positioning:** *a programmable, intelligent and deployable email infrastructure platform.* It is not limited to
sending email. It is the infrastructure for businesses to communicate with customers, for developers to build
messaging into applications, and for organisations to run their own email delivery.

**Proposed identity (placeholder until the brand is chosen):** *"The communication infrastructure for modern
software."* Attributes: **API-first · developer-focused · self-hostable · security-first.**

**Two markets:**

1. **The group's own ecosystem:** OPALAVA, BAUTA, DEPLOYPRO, FlyttGo, Polished Pages, OpsCommand and future
   applications. Each sends transactional email, authentication email, notifications and campaigns through EIP.
2. **External customers:** software developers, SaaS companies, enterprises, agencies, NGOs and businesses that need
   reliable email infrastructure. They buy it through an API, an SMTP relay, a dashboard and subscription plans, or
   as a self-hosted product.

### 1.0 Product decisions (ADR-002, decided)

| Decision | Selected | Consequence for this plan |
|----------|----------|---------------------------|
| Customer market | **Internal and external** | Multi-tenant from day one; group applications are the first tenants (`B-03`) |
| Delivery | **Hybrid** | Provider adapters (SES, relays) plus own MTA; ADR-001 decides the order |
| Compatibility | **Resend-compatible** | WP 2.7 is in scope for the commercial launch, not optional |
| Product ownership | **Independent proprietary product** | A separate commercial business unit with its own codebase, API, database boundaries, pricing, documentation and deployment lifecycle |

**Independence principle:** EIP *integrates* with the group's other platforms but must not *depend* on them to run.
Every integration (BAUTA, DEPLOYPRO, OPALAVA) sits behind an interface with a standalone default, so the managed
cloud, self-hosted and private editions all work without the rest of the ecosystem (§4).

**The key architectural distinction:** EIP's software owns the API, users, templates, queues, analytics and
customer experience (the *control plane*). A delivery engine or external provider transports the messages (the
*delivery plane*). The platform starts on an established provider (Amazon SES) and gradually takes over more of the
delivery infrastructure (own SMTP, dedicated IPs), without customers noticing the switch.

### 1.1 Strategic direction: a platform, not a Resend clone

EIP is built as an **independent email infrastructure platform**, not a copy of Resend. It is sold in three
operating models from one codebase:

| Operating model | Who runs it | Delivered through | Typical customer |
|-----------------|-------------|-------------------|------------------|
| **Managed cloud** | EIP (the group) | Hosted API, SMTP relay and console | Developers, SMBs, group applications |
| **Self-hosted** | The customer, on their own servers | Licensed software installed and upgraded with DeployPro | Companies that must keep mail data in-house |
| **Private enterprise** | Dedicated infrastructure for one organisation, under its own domains | DeployPro private deployment, dedicated IPs, custom capacity | Large organisations, the public sector, regulated industries |

The codebase must therefore run as a single-tenant install with no managed-cloud-only dependencies (§6.1).

**Resend-compatible API mode.** A compatibility layer lets developers move existing Resend integrations to
EIP with minimal code changes: they change the base URL and the API key, and keep the Resend SDK. Resend's API
and SDK design is the compatibility target. This is a migration tool for acquiring customers; EIP's own `/v1`
API remains the primary interface (WP 2.7).

### 1.2 Architectural decision ADR-001: own the platform first, then the delivery infrastructure

There are two fundamentally different ways to own email infrastructure:

- **Option A — own the email platform.** Build the complete software, and use established SMTP delivery providers
  (Amazon SES, other relays) for transport. *Recommended starting point.*
- **Option B — own the entire delivery infrastructure.** Build the software *and* the SMTP servers, delivery queues,
  IP reputation management, feedback systems and receiving infrastructure. *Long-term objective.*

**Decision:** combine both. Start with **A** and progressively implement **B**. In practice:

- Phases 1–4 deliver Option A in full: every customer-facing capability, with SES as the primary transport and other
  relays as fallback.
- The delivery layer is a provider-adapter chain from day one (`ses`, `smtp`, `mx`; already in the prototype), so
  moving to own infrastructure is a routing change, not a rewrite.
- Phase 5 delivers Option B: own MTA cluster, IP pools and warming, DSN/ARF feedback processing, inbound mail.
- Volume moves from SES to own infrastructure **gradually, by tenant and message type**, only when these gates hold:
  1. own IPs warmed to the target daily volume;
  2. seed-list inbox placement within 2 percentage points of SES at Gmail, Outlook and Yahoo;
  3. complaint rate below 0.1% and hard-bounce rate below 2% on own IPs for 14 consecutive days;
  4. bounce and feedback-loop processing for own IPs live and tested.
- SES stays in the chain as a fallback after migration.

## 2. Product specification and current status

### 2.0 Capability map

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
| — | **Inbound Email Engine** | Receiving, parsing and routing incoming mail | ⬜ (the SMTP relay's parser, `mailparser`, can be reused) |
| — | **Commercial** | Plans, billing, onboarding | 🟡 plan limits and feature gating · ⬜ billing provider, self-serve signup, invoices, customer KYC |
| — | **Resend-compatible API mode** | Drop-in endpoints for Resend SDK users | 🟡 the prototype's send body already uses the same field names (`from`, `to`, `cc`, `bcc`, `reply_to`, `subject`, `html`, `text`, `headers`, `attachments`, `tags`, `scheduled_at`, `Idempotency-Key`) · ⬜ unversioned paths, response and error shapes, SDK test suite |
| — | **Self-hosted / private distribution** | Installable, licensed, upgradable product | 🟡 the prototype already runs as one self-contained process (`ROLE=all`, SQLite) · ⬜ packaging, licensing, DeployPro installer, upgrade channel |

### 2.1 Console: six workspaces (Blueprint B §6)

Source: [Blueprint B §6](./source/B-blueprint.md#6-complete-functional-product-specification). The dashboard, the
*Email Infrastructure Console*, is organised around six major workspaces:

```
Email Infrastructure Console
Conceptual dashboard layout

  Sending                                   Templates
  Transactional messages and API delivery.  Design, preview and version management.

  Audience                                  Automation
  Contacts, groups and segmentation.        Triggers and multi-step workflows.

  Analytics                                 Developers
  Delivery and campaign intelligence.       API keys, logs, SDKs and webhooks.
```

| Workspace | Scope (source) | Product sections | Prototype console today |
|-----------|----------------|------------------|-------------------------|
| Sending | Transactional messages and API delivery | §2.2 | *Emails*, *Send test*, *Suppressions* views |
| Templates | Design, preview and version management | §2.3 | *Templates* view (HTML editor, preview, save as new version) |
| Audience | Contacts, groups and segmentation | §2.4 | *Audiences* view (create, import) |
| Automation | Triggers and multi-step workflows | §2.5 | *Automations* view (JSON definition, pause, delete), *Broadcasts* view |
| Analytics | Delivery and campaign intelligence | §2.7 | *Overview* (rates, daily chart), *Activity log* |
| Developers | API keys, logs, SDKs and webhooks | §2.0 row 6, §3.6 | *Domains*, *API keys*, *Webhooks* views |

The prototype groups its views as Delivery / Content / Developers. The production console (Next.js, WP 2.5) uses
the six workspaces above as its top-level navigation. Campaigns (*Broadcasts*) sit under **Audience** or
**Automation**; the source does not say which, so this is open as `D-15`.

### 2.2 Transactional email (Blueprint B §6.1)

Required support, from the source:

| Transactional use case | How EIP serves it | Prototype |
|------------------------|-------------------|-----------|
| Registration confirmation | API/SMTP send or automation on a `user.registered` event, from a template | ✅ |
| Password resets | API send; highest priority in the isolated transactional stream | 🟡 (no isolation, see below) |
| Two-factor authentication | API send of one-time codes; highest priority; short expiry; never tracked (no open pixel or click rewriting) | 🟡 (no priority; tracking is per domain, not per message type) |
| Login alerts | API send or automation on a security event | ✅ |
| Invoices and receipts | API send with attachments (up to 10 MB in total) | ✅ |
| Order confirmations | API send or automation on an order event | ✅ |
| Application notifications | API/SMTP send, batch | ✅ |
| Account changes | API send or automation | ✅ |
| System alerts | API/SMTP send | ✅ |

**Isolation requirement (source):** *"Transactional email must be isolated from marketing campaigns so that campaign
problems cannot interrupt critical password resets or security notifications."*

⚠ **Prototype gap.** Broadcast emails and transactional emails share one queue (claimed in `next_attempt_at` order),
one provider chain, one quota and one reputation. Automatic suspension is account-wide. A large or troubled campaign
can therefore delay or stop password resets. The production design (WP 2.11) introduces **message streams**:

| Aspect | Transactional stream | Marketing stream |
|--------|----------------------|------------------|
| Classification | API/SMTP sends and automations marked transactional | Broadcasts, and automations marked marketing |
| Queue and workers | Own queue and worker pool, highest priority | Own queue and worker pool, throttled |
| Delivery routes | Transactional-only routes and IP pool (`D-14`) | Marketing routes and IP pool, never the transactional pool |
| Reputation tracking | Separate bounce/complaint rates | Separate bounce/complaint rates |
| Abuse containment | Suspended only on evidence against transactional traffic itself | Paused first when marketing metrics cross thresholds; the transactional stream keeps flowing |
| Quota | Separate allowance, or a reserved share, so campaigns cannot use up transactional capacity | Separate allowance |
| Tracking | Off by default; never on authentication email | Per tenant/domain setting |
| Unsubscribe | Not applicable (required service messages) | Mandatory one-click unsubscribe |

### 2.3 Template Studio (Blueprint B §6.2)

Two editing experiences, from the source:

| Experience | Requirement (source) | Prototype | Work package |
|------------|----------------------|-----------|--------------|
| **Visual builder** | Drag-and-drop components | ⬜ | 3.5 |
| | Headers, footers and buttons | ⬜ | 3.5 |
| | Responsive layouts | ⬜ | 3.5 |
| | Image and attachment support | ⬜ images (no asset storage); attachments only per send | 3.5, `I-03` |
| | Preview across email clients | ⬜ | 3.8, `D-16` |
| **Developer builder** | HTML and CSS editing | 🟡 HTML textarea in the console; no CSS inlining | 3.8 |
| | React Email rendering | ⬜ | 1.4 |
| | Dynamic variables | ✅ `{{ var }}` (escaped), `{{{ var }}}` (raw), `{{ var \| "fallback" }}`, dotted paths | 1.4 |
| | Template versioning | ✅ immutable versions; send or preview any version | 1.4 |
| | Test rendering | 🟡 `POST /v1/templates/:id/preview` renders subject, HTML and text; no test send of a version | 3.8 |
| | Preview data | ✅ preview variables (JSON) in the console | 1.4 |

### 2.4 Campaign management (Blueprint B §6.3)

| Requirement (source) | Prototype | Work package |
|----------------------|-----------|--------------|
| Contact imports | ✅ API import, up to 10,000 per call, upsert by email; console paste import · ⬜ CSV file upload with column mapping | 3.1 |
| Audience groups | ✅ audiences | 3.1 |
| Segmentation | ✅ conditions on built-in fields and custom `data.*` (eq, neq, contains, exists, not_exists, gt, lt) | 3.2 |
| Campaign scheduling | ✅ `scheduled_at` on send; cancel | 3.2 |
| A/B testing | ⬜ | 3.6 |
| Campaign throttling | ⬜ fan-out queues every email at once; no send-rate setting | 3.6 |
| Unsubscribe management | ✅ RFC 8058 one-click, `List-Unsubscribe`, footer link, confirmation page · ⬜ preference centre | 3.2 |
| Suppression lists | ✅ shared with transactional; bounces, complaints, unsubscribes, manual | 3.2 |
| Campaign performance reporting | 🟡 per-broadcast counts by event type · ⬜ rates, link-level clicks, A/B results, export | 3.6 |

**Safeguard requirement (source):** *"Do not let campaign sending bypass the transactional delivery safeguards."*
✅ In the prototype every broadcast email passes through the same `prepareEmail` pipeline: verified-domain check,
content screening, suppression and quota reservation. The production build keeps one shared safeguard pipeline for
both streams while separating their queues and routes (§2.2).

### 2.5 Automation engine (Blueprint B §6.4)

An **event-driven workflow engine**. Source examples, and how each is expressed:

| Example (source) | Trigger | Steps |
|------------------|---------|-------|
| User registers → send welcome email | `POST /v1/events {"name":"user.registered"}` or contact created | send `welcome` |
| Payment succeeds → send receipt | event `payment.succeeded` | send `receipt` (data from the event) |
| Subscription expires → send reminder | event `subscription.expired` (or scheduled ahead of expiry) | send `reminder` |
| User abandons onboarding → send follow-up | event `onboarding.started` | wait 2d → **condition: no `onboarding.completed` event since the run started** → send `follow-up` |
| Security alert generated → send notification | event `security.alert` (from OPALAVA or the customer's app) | send `security-notification` (transactional stream) |

Required capabilities (source: *"delays, conditions, retries, rate limits, cancellation and execution history"*):

| Capability | Prototype | Work package |
|------------|-----------|--------------|
| Delays | ✅ `wait` steps (seconds, `30m`, `2h`, `3d`) | 3.3 |
| Conditions | 🟡 conditions on the run's data only; forward jumps. ⬜ conditions on **later events** (needed for "abandons onboarding"), goal exits | 3.7 |
| Retries | ⬜ a failing step marks the whole run `failed` | 3.7 |
| Rate limits | ⬜ | 3.7 |
| Cancellation | 🟡 disabling an automation cancels its runs at their next step · ⬜ cancel one run; cancel by event (for example `onboarding.completed` cancels the follow-up) | 3.7 |
| Execution history | 🟡 run status and current step · ⬜ per-step history with timestamps, the emails produced and errors | 3.7 |

### 2.6 Inbound email (Blueprint B §6.5)

*"This is a valuable later differentiator."* Customers can:

| Capability (source) | Design | Work package |
|---------------------|--------|--------------|
| Receive emails on configured domains | Customer adds an inbound domain or subdomain; EIP verifies the MX record pointing to the inbound edge | 5.3, `N-05` |
| Route incoming messages to webhooks | Routing rules (recipient pattern → webhook endpoint), signed like outbound webhooks, retried | 5.3 |
| Parse message headers | Full header set in the payload | 5.3 |
| Extract attachments | Attachments stored in object storage, delivered as signed URLs | 5.3, `I-03` |
| Identify sender and recipient | Envelope and header sender/recipient, with SPF/DKIM/DMARC results for the sender | 5.3 |
| Create support tickets from incoming emails | Connectors to helpdesk systems | 5.3, `D-17` |
| Process replies to campaigns or applications | Reply-to addresses that encode the original message id, matched back to the outbound email and contact | 5.3 |

**Boundary requirement (source):** *"Inbound mail should have a separate receiving pipeline and security boundary
from outbound mail."* `inbound-service` runs on its own hosts and network segment. It has no access to outbound
credentials, DKIM keys or sending queues, and it talks to the rest of EIP only through events and object storage.
It applies its own malware and spam screening before anything reaches a customer webhook. It is the second
extraction under ADR-003.

### 2.7 Analytics and observability (Blueprint B §6.6)

Message-level visibility for every message:

| Visibility (source) | Kind | Prototype |
|---------------------|------|-----------|
| Accepted | State | 🟡 merged into `queued` (§3.4) |
| Queued | State | ✅ |
| Sent | State | ✅ (relay acceptance) |
| Delivered | State | ✅ (recipient server acceptance) |
| Deferred | State | ✅ |
| Bounced | State / event | ✅ |
| Complained | Event | ✅ via SES feedback · ⬜ own-MTA feedback loops |
| Opened | Tracking signal | ✅ |
| Clicked | Tracking signal | ✅ |
| Suppressed | State | ✅ |

**Signal-quality requirement (source):** *"Opens and clicks are tracking signals, not proof that a human read or
interacted with an email. Privacy features and security scanners can distort those measurements."* So:

- The console and API label opens and clicks as **signals**, never as "read" or "engaged".
- Events record the user agent and timing. WP 4.1 adds classification of machine opens (mail privacy proxies,
  image caches) and scanner clicks (clicks within seconds of delivery, security-gateway user agents), and reports
  them separately from the raw counts.
- No automation or suppression decision relies on opens alone.

## 3. Architecture

### 3.0 High-level infrastructure (Blueprint B §3.1)

The target architecture has three planes. It serves the managed cloud, self-hosted installations and private
enterprise deployments alike.

```
┌───────────────────────────────────────────────────────────────────────────────┐
│                               EMAIL PLATFORM                                  │
│              Customer dashboard · API · SMTP · Developer SDKs                 │
└───────────────────────────────────────┬───────────────────────────────────────┘
                                        ▼
┌─ APPLICATION AND CONTROL PLANE ───────────────────────────────────────────────┐
│  Identity & Access                       Configuration                        │
│  tenants, users, RBAC, API keys          domains, plans, quotas, policies     │
│  Email API                               Automation                           │
│  REST, compatibility, SDKs               campaigns, triggers, scheduling      │
└───────────────────────────────────────┬───────────────────────────────────────┘
                                        ▼
┌─ DATA AND PROCESSING PLANE ───────────────────────────────────────────────────┐
│  PostgreSQL                              Redis / BullMQ                       │
│  transactional records and tenancy       queues and job scheduling            │
│  Object storage                          Analytics                            │
│  attachments and templates               events and ClickHouse                │
└───────────────────────────────────────┬───────────────────────────────────────┘
                                        ▼
┌─ DELIVERY AND INTELLIGENCE PLANE ─────────────────────────────────────────────┐
│  SMTP transport                          Provider router                      │
│  outbound delivery workers               SES and other relays                 │
│  Reputation engine                       OPALAVA                              │
│  bounces, complaints and health          threat detection and enforcement     │
└───────────────────────────────────────┬───────────────────────────────────────┘
                                        ▼
                  External recipient mail systems
          Gmail · Outlook · Yahoo · corporate mail servers
```

| Plane | Component | Maps to system (§3.1) | Prototype today | Gap to close |
|-------|-----------|-----------------------|-----------------|--------------|
| Entry | Customer dashboard, API, SMTP, SDKs | 1, 12 | Console (`public/index.html`), REST API, SMTP relay | Next.js console, SDKs (WP 2.9) |
| Control | **Identity & Access**: tenants, users, RBAC, API keys | 1 | Tenants (accounts) and API keys with full/sending/domain scopes | **Users, organisations and RBAC are not built**; the console signs in with an API key (WP 2.8) |
| Control | **Configuration**: domains, plans, quotas, policies | 1, 9 | Domains, plans, quotas, feature gating | Tenant-level policies (allowed sender domains, IP allowlists for keys, retention, tracking defaults) |
| Control | **Email API**: REST, compatibility, SDKs | 1, 2, 12 | `/v1` REST | Resend-compatible mode (WP 2.7), SDKs |
| Control | **Automation**: campaigns, triggers, scheduling | 4, 7, 8 | Broadcasts, automations, scheduling | Visual builders |
| Data | **PostgreSQL**: transactional records and tenancy | all | SQLite | Postgres with tenant isolation (row-level security) |
| Data | **Redis / BullMQ**: queues and job scheduling | 4 | Database-backed queue | BullMQ |
| Data | **Object storage**: attachments and templates | 2, 5 | Stored inline in the database | S3-compatible storage (BAUTA storage or local, §4) |
| Data | **Analytics**: events and ClickHouse | 10 | SQL aggregates on the events table | ClickHouse pipeline (WP 4.1) |
| Delivery | **SMTP transport**: outbound delivery workers | 3 | `mx` provider (direct-to-MX) | MTA cluster (WP 5.1) |
| Delivery | **Provider router**: SES and other relays | 3 | Ordered failover chain | Rule-based routing (WP 4.3) |
| Delivery | **Reputation engine**: bounces, complaints and health | 9 | Bounce/complaint processing, suppression, auto-suspend thresholds | Provider-level health, Postmaster/SNDS, IP and domain reputation scores (WP 4.2) |
| Delivery | **OPALAVA**: threat detection and enforcement | security | Event stream to OPALAVA, built-in rules | OPALAVA enforcement API (`C-08`) |

**The delivery path** behind the provider router (ADR-001):

```
         Provider router ──► Amazon SES (initial) ──┐
               │                                    │
               ├─────────► Other relays (fallback) ─┼──► Recipient mail systems
               │                                    │
               └─────────► Own SMTP / MTA (future) ─┘
```

### 3.1 The 12 functional systems

The platform consists of 12 major functional systems. Each one is a module with an explicit interface.

| # | System | Main responsibility | Prototype module(s) | Status | Phase |
|---|--------|---------------------|---------------------|--------|-------|
| 1 | **API Gateway** | REST API, authentication, rate limits, quotas, Resend-compatible mode | `src/auth.ts`, `src/routes/*` | ✅ (compat mode ⬜) | 1–2 |
| 2 | **Email Engine** | Message composition and processing: validation, rendering, content screening, MIME, DKIM, tracking | `src/services/emails.ts`, `tracking.ts`, `security.ts` | ✅ | 1 |
| 3 | **Delivery Engine** | SMTP and provider integrations (SES, relays, own MTA), failover routing, SMTP relay intake | `src/services/providers.ts`, `src/smtp-relay.ts` | ✅ (own MTA cluster ⬜) | 1, 5 |
| 4 | **Queue Engine** | Scheduling, retries and throughput | `src/worker.ts` | ✅ (BullMQ ⬜) | 2 |
| 5 | **Template Studio** | Visual and code-based email design, versions | `src/services/templates.ts` | 🟡 (visual builder, React Email ⬜) | 1, 3 |
| 6 | **Contact Management** | Contacts, lists and segmentation | `src/services/contacts.ts`, `segments.ts` | ✅ | 3 |
| 7 | **Campaign Engine** | Newsletters and bulk campaigns | `src/services/broadcasts.ts` | ✅ | 3 |
| 8 | **Automation Engine** | Trigger-based communication | `src/services/automations.ts` | ✅ (visual builder ⬜) | 3 |
| 9 | **Deliverability Intelligence** | Reputation, bounces and complaints, suppression, abuse signals | `src/services/suppressions.ts`, `sns.ts`, `security.ts` | 🟡 (Postmaster/SNDS, DSN/ARF ⬜) | 4 |
| 10 | **Analytics Engine** | Logs, statistics and reporting | `src/routes/platform.ts` (`/v1/analytics`, `/v1/activity`) | 🟡 (ClickHouse, provider breakdown ⬜) | 4 |
| 11 | **Inbound Email Engine** | Receiving, parsing and routing incoming mail (replies, inbound addresses, bounces) | — | ⬜ | 5 (see WP 5.3) |
| 12 | **Developer Platform** | SDKs, webhooks, API keys, documentation, developer environments | `src/routes/platform.ts`, `public/index.html` | 🟡 (SDKs, docs site, test-mode keys ⬜) | 2, 4 |

Cross-cutting: **Security** (OPALAVA integration, §5) and **Tenant administration** (`src/routes/admin.ts`).

### 3.1.1 Architectural decision ADR-003: modular monolith first

Do **not** start with 12 microservices. Build one modular backend in which each system above is a module:

- Each module owns its tables. Other modules reach that data only through the module's service interface, never by
  querying its tables. This is what makes later extraction possible.
- Modules communicate through in-process interfaces and domain events (for example `email.delivered`), which are the
  same events that later travel over a queue.
- Deploy as a few roles of the same build: `api`, `worker`, `smtp-relay` (and later `mta`, `inbound`). The prototype
  already separates `ROLE=api|worker`.
- **Extract a module into its own service only when** one of these holds: it needs independent scaling (likely
  first: Delivery Engine, Queue workers, Inbound); it needs operational isolation (MTA nodes with their own IPs);
  it needs a different runtime or release cadence; or a separate team owns it.
- Expected extraction order: Delivery Engine/MTA → Inbound Email Engine → Analytics Engine (ClickHouse pipeline).

### 3.1.2 Prototype components (reference)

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

### 3.2 Architectural decision ADR-004: separate control plane and data plane

This is one of the most important architectural decisions.

| Control plane: *manages* | Data plane: *processes* |
|--------------------------|-------------------------|
| Organisations and users | Email submissions |
| Subscription plans and billing | Message rendering |
| Domains and verification | Queue management |
| API key creation and revocation | SMTP delivery |
| Sending quotas | Delivery retries |
| Provider configuration | Webhook generation |
| Security policies | Bounce and complaint events |
| Deployment configuration | Inbound email processing |
| Customer administration | |

**Why:** a campaign of one million emails must not make the dashboard slow, and an analytics failure must not make
the sending engine lose messages.

**Rules that follow from it:**

- The data plane reads control-plane configuration (keys, domains, quotas, policies) through a cached, read-only
  interface. It keeps sending with the last known configuration if the control plane is briefly unavailable.
- The data plane never writes control-plane tables. Usage counters and events flow back as events.
- Separate scaling and failure domains: API pods, send workers, campaign fan-out workers and analytics consumers are
  separate processes with separate queues, so one cannot starve another.
- Analytics is a *consumer* of delivery events. It is never in the send path.
- **Self-hosted:** both planes run in one installation at first, and can be separated later without code changes
  (roles chosen by configuration, as in the prototype's `ROLE=api|worker`).

### 3.3 Core service design: NestJS modular monolith

The first production release is a **NestJS modular monolith**: one deployable backend containing the modules below,
plus separate worker processes for long-running work. Extract the **delivery, analytics and campaign workers** into
independent services as workload requires (ADR-003).

| Module | Internal name | Plane | System (§3.1) | Prototype source to port |
|--------|---------------|-------|---------------|--------------------------|
| Tenant management | `tenant-service` | Control | 1 | `src/auth.ts` (`createAccount`), `src/routes/admin.ts` |
| Authentication | `identity-service` | Control | 1 | `src/auth.ts` (API keys); users/RBAC are new (WP 2.8) |
| API | `email-api` | Data (edge) | 1 | `src/routes/emails.ts`, `platform.ts`, `content.ts` |
| Domain management | `domain-service` | Control | 1, 9 | `src/services/domains.ts` |
| Rendering | `rendering-service` | Data | 2, 5 | `src/services/templates.ts` (render), MIME/DKIM build in `src/worker.ts` |
| Message processing | `message-service` | Data | 2 | `src/services/emails.ts` |
| Delivery | `delivery-service` | Data | 3 | `src/services/providers.ts`, `processEmail` in `src/worker.ts` |
| Queue processing | `queue-service` | Data | 4 | `src/worker.ts` (claiming, backoff) → BullMQ |
| Templates | `template-service` | Control | 5 | `src/services/templates.ts` (CRUD, versions) |
| Campaigns | `campaign-service` | Data (fan-out) | 7 | `src/services/broadcasts.ts` |
| Contacts | `contact-service` | Control | 6 | `src/services/contacts.ts`, `segments.ts` |
| Automation | `automation-service` | Data | 8 | `src/services/automations.ts` |
| Webhooks | `webhook-service` | Data | 12 | `src/services/events.ts`, `processWebhooks` in `src/worker.ts` |
| Analytics | `analytics-service` | Data (consumer) | 10 | `/v1/analytics` in `src/routes/platform.ts` |
| Billing | `billing-service` | Control | — | New (`B-02`) |
| Inbound email | `inbound-service` | Data | 11 | New; reuse the relay's MIME parsing |
| Security | `security-service` | Both | security | `src/services/security.ts`, `src/services/sns.ts` |

### 3.4 Message lifecycle

Source: [Blueprint B §3.4](./source/B-blueprint.md#34-message-lifecycle). Every outgoing message follows one
controlled lifecycle:

```
Application submits email
        ↓
API authentication
        ↓
Validate tenant and domain
        ↓
Check quotas and abuse policy
        ↓
Idempotency check
        ↓
Persist message            ← the request is acknowledged (202) only after this step
        ↓
Queue message
        ↓
Render and sign email
        ↓
Select delivery provider
        ↓
SMTP or provider delivery
        ↓
Receive provider response
        ↓
Record delivery events
        ├──────────────────────┐
        ↓                      ↓
Update analytics          Send webhook
                               ↓
                        Customer application
```

"Update analytics" and "Send webhook" are **parallel, independent consumers** of the recorded delivery events. An
analytics failure must not delay or block webhooks, and the reverse also holds (consistent with ADR-004).

**Message states**, defined so that a state never claims more than the evidence shows:

| State | Meaning | Evidence |
|-------|---------|----------|
| `accepted` | Request validated and persisted; the API returned 202 | Database commit |
| `queued` / `scheduled` | Waiting for a worker / for its send time | Queue entry |
| `sending` | Claimed by a delivery worker | Worker lock |
| `deferred` | Temporary failure; a retry is scheduled | 4xx or provider unavailable |
| `sent` | Accepted by a **relay provider** (SES, another relay) | Provider 250 / API success |
| `delivered` | Accepted by the **recipient's mail server** | SES `Delivery` notification, or a 250 from the recipient MX on our own MTA |
| `bounced` | Permanently rejected | 5xx, or SES `Bounce` (Permanent) |
| `complained` | Recipient marked it as spam | SES `Complaint`, or ARF feedback loop |
| `failed` | Retries exhausted; moved to the dead-letter queue | Attempt limit reached |
| `suppressed` / `canceled` | Not sent: suppression list, or canceled by the customer | — |

**Never label an email delivered merely because an SMTP provider accepted it.** A relay's 250 means `sent`. Even
`delivered` means only that the recipient's server accepted the message: EIP never claims *inbox* placement, which is
only measured (seed-list tests, Postmaster data).

**Engineering requirements**, checked against the prototype:

| Requirement | Prototype | Production build |
|-------------|-----------|------------------|
| Persist before acknowledging accepted requests | ✅ The insert commits before 202 | Keep |
| Idempotency keys prevent duplicates | 🟡 Check-then-insert with a unique index: two *concurrent* requests with the same key make the second fail with 500 instead of returning the first | Insert-or-return on unique conflict; store the request hash and reject the same key reused with a different body (409) |
| Transactional outbox for reliable event publishing | 🟡 Status changes, events and webhook rows commit in one database transaction (an implicit outbox), but there is no external broker yet | Explicit `outbox` table, written in the same transaction and relayed to BullMQ/ClickHouse |
| Exponential backoff **with jitter** | 🟡 Fixed schedule (1m, 5m, 15m, 1h, 3h, 6h, 12h, 24h), no jitter | Exponential backoff with full jitter, per-provider and per-recipient-domain throttling |
| Dead-letter queues for exhausted retries | 🟡 Exhausted emails and webhooks get status `failed`, with no replay tool | BullMQ dead-letter queues, an operator replay tool, and alerts |
| Distinct states (accepted, queued, sent, delivered, bounced, deferred) | 🟡 Has queued, scheduled, sending, deferred, sent, delivered, bounced, failed, suppressed, canceled; `accepted` is merged into `queued`, and complaints are events only | The full state table above |
| Never "delivered" on relay acceptance | ✅ SES/relay acceptance is `sent`; `delivered` only after an SES Delivery notification or a recipient-MX 250 | Keep |

### 3.5 Delivery routing rules

These are the prototype's rules. §3.7 supersedes them for the production router.

- Providers are tried **in order** (`DELIVERY_PROVIDERS=ses,smtp,mx`). The chain moves to the next provider only when
  a provider is *unavailable* (connection or auth failure, or a 4xx at connect). It never moves on after a recipient
  bounce (5xx), because that would multiply complaints.
- ⚠ **Known prototype defect (violates Blueprint B §5's duplicate rule):** a socket timeout or dropped connection is
  treated as "unavailable" whatever the SMTP stage (`isConnectionError` in `src/services/providers.ts`). If the
  connection drops *after the message body was sent but before the final reply*, the first provider may already have
  accepted the message, yet the prototype fails over to the next provider or MX host. That can deliver duplicates.
  Fixed in the production router by stage-aware retry decisions (§3.7, WP 2.6).
- Hard bounces (5xx) suppress the address for that tenant. Soft failures (4xx) are retried on the backoff schedule;
  after the last attempt the email is marked `failed`.
- Suppressed recipients are removed before sending and recorded as `email.suppressed`.
- Bcc recipients travel only in the SMTP envelope, never as a header.
- Return-Path uses VERP (`bounce+<email_id>@bounces.<customer-domain>`), so asynchronous bounces from the own MTA can
  be matched to a message.

### 3.6 Resend compatibility architecture (Blueprint B §4)

Source: [Blueprint B §4](./source/B-blueprint.md#4-resend-compatibility-architecture). This is one of the strongest
selling points: developers migrate without rebuilding their applications. There are
three compatibility layers. The compatibility layer **translates** requests into EIP's internal message model; it
does not duplicate the email engine.

**Layer A: API compatibility.** A dedicated namespace, `/api/resend/v1`.

| Capability | Compatibility target | Notes |
|------------|----------------------|-------|
| Send email | Yes | The prototype's `/v1/emails` body already uses the same field names |
| Retrieve email | Yes | |
| Batch email | Yes | |
| Schedule email | Yes | |
| Cancel scheduled email | Where supported | |
| Manage domains | Yes | DNS records returned in Resend's shape |
| Manage API keys | Platform-native equivalent | EIP's permission model (full, sending-only, domain-scoped) mapped onto it |
| Manage templates | Yes | |
| Webhooks | Yes | Event names and payloads mapped; signature scheme documented |
| Idempotency | Yes | `Idempotency-Key` header |
| Error responses | Compatible response structure | |

**Layer B: SDK compatibility.**

- EIP's own SDKs: `@<brand>/sdk` (Node.js/TypeScript), Python, PHP, Go, Ruby, Java, .NET and Rust, generated from one
  OpenAPI specification and released in that order unless `D-13` decides otherwise.
- A compatibility adapter: applications using the official Resend SDK point it at `/api/resend/v1`, where the SDK
  supports a configurable base URL.
- **No "drop-in compatible" claim until a formal compatibility test suite passes.** The suite runs each supported
  official Resend SDK version against both Resend (reference, `A-09`) and EIP and compares behaviour. It runs in CI.

**Layer C: migration toolkit.**

- API key migration (issue EIP keys mapped to the customer's existing key names and permissions)
- Domain configuration import (domains, plus the DNS changes needed for EIP's DKIM/SPF)
- Template import
- Sending-history import, where the data is available through Resend's API
- Environment variable conversion (for example `RESEND_API_KEY` → EIP key and base URL)
- Code examples for common frameworks (Next.js, Express, NestJS, Laravel, Django, Rails, Spring, ASP.NET)
- Migration validation and test sending (a checklist that sends a test through every migrated domain and template)

**Example: developer migration** (from Blueprint B §4, kept as given):

Existing integration:

```typescript
const resend = new Resend(process.env.RESEND_API_KEY);
```

↓ Your platform's compatibility adapter

```typescript
const client = new YourEmailClient({
  apiKey: process.env.EMAIL_API_KEY,
  baseURL: process.env.EMAIL_API_URL
});
```

*Illustrative SDK design. The final adapter should preserve the supported request and response contracts.*

**The advantage:** customers can move from an existing provider without having to redesign their messaging
architecture. Acceptance for WP 2.9/2.10 therefore includes: the official Resend SDK pointed at `/api/resend/v1`
(where its base URL is configurable) and EIP's own SDK (`apiKey` + `baseURL`) both send the same message with the same
request and response contracts.

The toolkit reads from the customer's Resend account with **their** read-only key, supplied by them for that
migration only and never stored after the import.

### 3.7 Hybrid email delivery infrastructure (Blueprint B §5)

Source: [Blueprint B §5](./source/B-blueprint.md#5-hybrid-email-delivery-infrastructure). *"This is where you should
be particularly careful."*

**Provider-independent transport abstraction.** The email engine must not know whether an email is sent through
Amazon SES, Postmark, another SMTP provider or the own SMTP cluster.

**Provider architecture** (source diagram):

```
Delivery router

                    Transport selection engine
        Policy · Availability · Cost · Reputation · Capacity

  ┌──────────────────────────────┐   ┌──────────────────────────────────────┐
  │ Amazon SES                   │   │ Postmark / other providers           │
  │ [Initial provider]           │   │ Alternative provider integration     │
  │ Managed transactional        │   │                                      │
  │ delivery                     │   │                                      │
  └──────────────────────────────┘   └──────────────────────────────────────┘
  ┌──────────────────────────────┐   ┌──────────────────────────────────────┐
  │ Own SMTP cluster             │   │ Customer SMTP                        │
  │ [Progressive rollout]        │   │ External customer relay credentials  │
  │ Direct outbound delivery     │   │                                      │
  └──────────────────────────────┘   └──────────────────────────────────────┘
```

| Transport | Role (source) | Prototype | Work package |
|-----------|---------------|-----------|--------------|
| Amazon SES | Initial provider; managed transactional delivery | `ses` adapter (SES SMTP interface) | 1.5 |
| Postmark / other providers | Alternative provider integration | Generic `smtp` adapter only; no Postmark adapter | 2.6 |
| Own SMTP cluster | Progressive rollout; direct outbound delivery | `mx` adapter (direct-to-MX from the app process; not a cluster) | 5.1–5.2 |
| Customer SMTP | External customer relay credentials | ⬜ not built | 4.8 |

**Provider adapter interface** (source, conceptual):

```typescript
interface EmailTransport {
  send(message: OutboundMessage): Promise<TransportResult>;
  verify(): Promise<TransportHealth>;
  getCapabilities(): TransportCapabilities;
  getUsage?(): Promise<TransportUsage>;
}
```

*"Every provider adapter should normalize its response into your internal event model."*

| Interface member | Prototype (`Provider` in `src/services/providers.ts`) | Production requirement |
|------------------|--------------------------------------------------------|------------------------|
| `send(message)` → `TransportResult` | `deliver(msg)` → `DeliveryResult` with per-recipient `accepted` / `bounced` / `deferred` | Rename to the source contract. `TransportResult` must also carry the **failure stage** and **acceptance status** (see the duplicate rule below) and the provider's message id for reconciliation |
| `verify()` → `TransportHealth` | ⬜ none | Health checks (connect + auth, quota left, recent error rate) feed the router's "availability" input |
| `getCapabilities()` → `TransportCapabilities` | ⬜ none | Declares: max message size, max recipients per call, attachments, scheduled send, custom headers, tracking, regions, delivery-event feedback (webhook/SNS/none), permitted message types |
| `getUsage?()` → `TransportUsage` (optional) | ⬜ none | Sends and quota used in the period; feeds "capacity and throttling" and "cost policy" |
| Normalise into the internal event model | ✅ Results map to `email.sent` / `email.delivered` / `email.bounced` / `email.delivery_delayed`; SES SNS feedback maps the same way | Keep; add a normaliser per provider for asynchronous feedback (Postmark webhooks, customer SMTP DSNs) |

**Delivery selection logic.** The router evaluates, in this order:

1. Customer's configured delivery policy.
2. Provider availability.
3. Message type and permitted route.
4. Domain and IP reputation.
5. Provider capacity and throttling.
6. Geographic or regulatory requirements.
7. Customer's cost policy.
8. Delivery history.

| # | Input | Data it needs | Source in EIP |
|---|-------|---------------|---------------|
| 1 | Customer's delivery policy | Per-tenant policy: allowed transports, preferred order, mode (below) | Control plane, Configuration (`D-14`) |
| 2 | Provider availability | `verify()` health, recent error rate, circuit-breaker state | Delivery Engine |
| 3 | Message type and permitted route | Message classified as transactional, marketing or system; a route allow-list per type (for example marketing never on the transactional SES pool) | Email Engine (classification), Configuration (`D-14`) |
| 4 | Domain and IP reputation | Bounce and complaint rates per sending domain and IP; Postmaster/SNDS data | Reputation engine (WP 4.2) |
| 5 | Provider capacity and throttling | `getUsage()`, provider quotas, per-recipient-provider rate limits | Delivery Engine |
| 6 | Geographic or regulatory requirements | Tenant data-residency setting; provider regions from `getCapabilities()` | Configuration (`D-05`) |
| 7 | Customer's cost policy | Price per 1,000 per transport; tenant rule (cheapest, balanced, best deliverability) | Configuration (`D-14`) |
| 8 | Delivery history | Per-transport outcomes for this tenant, domain and recipient provider | Analytics (WP 4.1) |

**The duplicate rule (mandatory).** *"Do not blindly resend an email through a second provider if the first provider
may already have accepted it. That can generate duplicate messages. Retry decisions must consider the stage of
failure and provider acceptance status."* Production retry decisions:

| Failure stage | May the first transport have accepted it? | Allowed action |
|---------------|-------------------------------------------|----------------|
| Before connect / TLS / auth, or an error on `MAIL FROM` | No | Fail over to the next transport immediately |
| `RCPT TO` rejected (4xx / 5xx) for some recipients | No, for those recipients | 4xx: retry those recipients (the same or another transport). 5xx: bounce and suppress. Never resend to accepted recipients |
| `DATA` command refused before the body was sent | No | Fail over |
| Body sent, then a 4xx/5xx reply to end-of-data | No (an explicit refusal) | 4xx: retry; 5xx: bounce |
| **Body sent, then timeout or dropped connection before the reply** | **Maybe** | **No failover.** Mark the message `delivery_uncertain`. Reconcile through that provider's delivery events (by Message-ID or provider message id) for a fixed window. Only if the provider confirms non-acceptance, retry on the same transport, keeping the same Message-ID so receivers can de-duplicate. Alert if this happens often |
| HTTP API provider: timeout after the request was sent | Maybe | Same as above, unless the provider supports idempotency keys. Then retry the same provider with the same key |

**Three delivery modes** (source):

| Mode | Description | What EIP must build |
|------|-------------|---------------------|
| Managed | Your platform selects and operates approved delivery routes | The router with approved SES / Postmark / own-cluster routes (WPs 1.5, 2.6, 4.3, 5.x) |
| Customer-managed | Customer provides their own provider or SMTP credentials | Customer transport configuration, credentials encrypted at rest (`S-08`), `verify()` on save, the same normalisation, suppression and abuse controls (WP 4.8) |
| Private | Dedicated sending infrastructure for an enterprise | Dedicated MTA nodes and IPs per customer via DeployPro (WP 5.4) |

The delivery modes are separate from the three *operating models* (§1.1). For example, a self-hosted installation can
use the Managed mode against its own transports, or the Customer-managed mode.

**Self-hosted SMTP.** Own delivery uses a dedicated outbound MTA layer, **initially based on Postfix**. It must
include:

| Required capability (source) | Design note | Prototype |
|------------------------------|-------------|-----------|
| Per-tenant sending policies | Tenant → IP pool and transport policy; enforced before handing off to Postfix | ⬜ |
| Dedicated sending IP management | IP pools (shared, dedicated); per-IP Postfix transports with their own `smtp_bind_address` and HELO | ⬜ |
| DKIM signing | Signed in the Email Engine before handoff (as now), so every transport carries the same signature | ✅ (in-app) |
| Queue management | Postfix queue per IP pool, visibility and flush controls from EIP; EIP's queue stays the source of truth | ⬜ |
| TLS | Opportunistic STARTTLS outbound; MTA-STS / DANE where the recipient publishes them | 🟡 opportunistic STARTTLS only |
| SMTP feedback handling | Parse the Postfix delivery log for per-recipient results | ⬜ |
| Bounce processing | DSN processing on `bounces.<domain>` (VERP return path already in place) | 🟡 VERP only |
| Rate limiting by recipient provider | Per-destination concurrency and rate (Gmail, Outlook, Yahoo, …) | ⬜ |
| Reputation monitoring | Per-IP bounce, complaint and deferral rates; blocklist checks; Postmaster/SNDS | ⬜ |
| IP warm-up controls | Daily volume ramp per new IP, by recipient provider | ⬜ |
| Abuse containment | Quarantine a tenant to a separate pool, or stop it, without affecting others | 🟡 account-level auto-suspend |

*"Direct delivery should be introduced progressively. Running an SMTP server does not automatically give you reliable
inbox placement."* ADR-001's migration gates apply. *"Amazon's own documentation emphasizes the importance of sender
reputation, bounce rates and complaint rates."*

## 4. Ecosystem integration

| Platform | Responsibility | Integration contract EIP needs |
|----------|----------------|--------------------------------------|
| **BAUTA** | Core backend, database, tenant management, API and storage | Tenant identity (how a BAUTA tenant maps to an EIP account); optional object storage for attachments and archived raw messages; optional SSO for the console. **Database boundary:** under the independence principle EIP owns its own Postgres database; whether BAUTA *hosts* it for the managed cloud is decision `D-11`. Self-hosted and private editions never need BAUTA. **Register: `C-01`–`C-04`, `D-11`** |
| **DEPLOYPRO** | Server provisioning, installation, upgrades, customer deployments | Deployment manifests for API, workers, MTA nodes, Redis and ClickHouse; secret injection; zero-downtime upgrade flow; dedicated per-customer deployments for Enterprise. **Register: `C-05`–`C-06`** |
| **OPALAVA** | Security monitoring, abuse detection, API protection, threat intelligence | Ingest endpoint for EIP security events (signed, implemented: `OPALAVA_WEBHOOK_URL`); action API so OPALAVA can suspend or reinstate an account or block a key; threat-intel feed (malicious URLs/domains, IPs). **Register: `C-07`–`C-09`** |
| **EIP** | Email APIs, delivery, campaigns, automation and analytics | Exposes: REST API, SMTP relay, webhooks, admin API, security event stream |

Each integration has a standalone default so EIP runs without it: local Postgres instead of BAUTA hosting, local
object storage (S3-compatible) instead of BAUTA storage, built-in auth instead of BAUTA SSO, a plain container or
Compose install instead of DEPLOYPRO, and built-in abuse rules instead of OPALAVA.

Group applications (OPALAVA, BAUTA, DEPLOYPRO, FlyttGo, Polished Pages, OpsCommand) become the first tenants: each gets a EIP account,
verifies its sending domain, and swaps its current email provider for the EIP API or SMTP relay.

## 5. Security architecture and abuse prevention (OPALAVA)

Source: [Blueprint B §7](./source/B-blueprint.md#7-security-architecture--opalava-integration) and Brief A §3.
*"I would make security one of the defining characteristics of this product."* EIP holds API credentials, domain
identities, customer data, message content, attachments and potentially sensitive business communications, so it
needs **multiple independent security layers**.

### 5.1 Security responsibility model (Blueprint B §7.1)

| Security layer | Implementation (source) | Prototype | Gap and work package |
|----------------|-------------------------|-----------|----------------------|
| Application security | Authentication, authorization and input validation | 🟡 API-key authentication; per-key permissions (full / sending-only / domain-scoped); input validation on addresses, headers (no CRLF), attachments, dates | Users, RBAC, MFA (WP 2.8) |
| API security | API scopes, rate limits and request signing | 🟡 two scopes plus domain restriction; per-key token-bucket rate limits | Fine-grained scopes; optional HMAC request signing for API clients (WP 2.12) |
| Data security | Encryption at rest and in transit | ⬜ the HTTP server speaks plain HTTP (TLS expected from a proxy); the database is unencrypted, including message bodies and attachments | TLS everywhere, encrypted storage and backups (WP 1.7, `S-09`) |
| Secret security | Encrypted provider credentials and key rotation | ⬜ DKIM private keys and webhook signing secrets are stored in plain text in the database; provider credentials come from environment variables | Envelope encryption with keys in KMS/the secret store; rotation for DKIM (WP 4.6), webhook secrets and provider credentials (WP 1.7, `S-08`, `S-09`) |
| Tenant isolation | Organization-level access boundaries | 🟡 every query is scoped by `account_id` in application code | Organisations (WP 2.8); Postgres row-level security as a second barrier (WP 1.7) |
| Delivery security | Sender verification and abuse prevention | ✅ DKIM/SPF domain verification before sending; content screening; auto-suspend | Per-stream containment (WP 2.11) |
| Infrastructure security | Hardened hosts, firewalls and network isolation | ⬜ (deployment not built) | Hardening baseline via DeployPro (`I-08`) |
| Threat intelligence | OPALAVA monitoring and enforcement | 🟡 signed security-event stream to OPALAVA | OPALAVA Email Security Intelligence (§5.2, WP 4.4) |
| Audit security | Immutable security and administrative event records | 🟡 `security_events` table, which can be modified | Append-only, tamper-evident audit log (hash chain; write-once storage) covering security **and** administrative actions (WP 4.10, `I-09`) |

### 5.2 OPALAVA Email Security Intelligence (Blueprint B §7.2)

A dedicated integration named **OPALAVA Email Security Intelligence**: *"an application-specific security
integration, not a replacement for OPALAVA's central security platform."*

```
                              OPALAVA
          Central threat intelligence and security enforcement
                                  ↓
  API protection                            Abuse intelligence
  Credential abuse and anomalous access     Spam and suspicious sending patterns

  Threat detection                          Response control
  Malicious URLs and attachments            Account suspension and containment
                                  ↓
                   Email Platform Enforcement Layer
               Allow · Rate-limit · Quarantine · Block · Alert
```

| OPALAVA capability (source) | Signals EIP sends | Prototype |
|-----------------------------|-------------------|-----------|
| **API protection**: credential abuse and anomalous access | Failed authentications per IP, key use per IP/ASN/country, new-location key use, key creation and revocation | 🟡 `auth.credential_stuffing`, `api_key.created`, `api_key.revoked` |
| **Abuse intelligence**: spam and suspicious sending patterns | Volume against baseline, bounce and complaint rates, recipient-domain spread, new-domain sending, campaign content fingerprints | 🟡 volume, bounce and complaint thresholds (built in, not yet OPALAVA-driven) |
| **Threat detection**: malicious URLs and attachments | Link hosts and URLs, attachment hashes and types | 🟡 static link blocklist, executable/macro blocking, bare-IP link reports |
| **Response control**: account suspension and containment | — (OPALAVA sends decisions back) | 🟡 built-in auto-suspend only; no inbound decision API (`C-08`) |

**Email Platform Enforcement Layer.** EIP executes five actions, either from its own rules or on OPALAVA's
instruction (`C-08`). Every action is recorded in the immutable audit log (§5.1):

| Action (source) | Meaning in EIP | Scope it can target | Prototype |
|-----------------|----------------|---------------------|-----------|
| **Allow** | Continue normally; may carry a risk score for later decisions | Message, key, tenant | ✅ (default) |
| **Rate-limit** | Lower the sending or API rate below the plan limit, temporarily | Key, tenant, stream, domain | ⬜ (only static plan limits) |
| **Quarantine** | Hold messages for review without sending or dropping them; release or purge them | Message, campaign, stream, tenant | 🟡 account-level only: a suspended account's queued mail is held; admins can reinstate or purge |
| **Block** | Reject the request or message, or suspend the tenant or key | Message, key, domain, tenant | 🟡 rejects blocked attachments/links; suspends accounts · ⬜ block a single key or domain |
| **Alert** | Notify operators, OPALAVA and, where relevant, the customer | Any | 🟡 security events forwarded to OPALAVA · ⬜ customer notifications, operator paging |

### 5.3 Threat controls (Brief A §3)

Each threat named in Brief A has a control in EIP and a role for OPALAVA.

| Threat | EIP control | Status | OPALAVA role |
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
| SMTP transport | Postfix or provider adapters | Nodemailer adapters (SES, SMTP, direct MX) | Phase 5: dedicated outbound MTA layer, **initially Postfix** (Blueprint B §5), behind the transport interface of §3.7 |
| Analytics | ClickHouse (as volume grows) | SQL aggregates on the events table | Dual-write events to ClickHouse once events pass ~10M/month |
| File storage | BAUTA storage | Base64 in database | Attachments and raw `.eml` archive to object storage |
| Infrastructure | Hetzner + DeployPro | Single process | Separate API, worker and MTA roles (already supported: `ROLE=api|worker`) |
| Security | OPALAVA | Built-in rules + event forwarding | See §5 |
| Monitoring | OpenTelemetry + Prometheus | Fastify logs | Traces per email id; metrics: queue depth, send latency, provider errors, bounce/complaint rates |

### 6.1 Requirements from the three operating models

- **Single codebase, three profiles.** Managed cloud (multi-tenant, full stack), self-hosted (single tenant, minimal
  dependencies) and private enterprise (single tenant, full stack on dedicated infrastructure).
- **Optional heavy dependencies.** ClickHouse, OPALAVA and SES must each be optional. A self-hosted install should run
  on Postgres + Redis alone, with its own MTA or the customer's relay.
- **Configuration over code.** Providers, domains, plans and limits come from configuration (already true in the
  prototype: `DELIVERY_PROVIDERS`, `PLANS`).
- **Packaging.** Signed container images, versioned releases with database migrations, and a DeployPro manifest for
  install and upgrade.
- **Licensing.** Licence key checked offline (a signed licence file with expiry, volume and feature entitlements), so
  installs without internet access still work.
- **Telemetry.** Opt-in only for self-hosted, and none for private enterprise unless contracted.

## 7. Deliverability requirements

Building the API is the easy part. Reliable inbox placement at Gmail, Outlook and Yahoo is the hard part, and it
gates the commercial launch.

| # | Requirement | How EIP meets it | Status |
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

**Delivery strategy:** start on Amazon SES behind the EIP API. This lets the group own the software and the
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
| 1.6 | First internal tenant (one group application) live on EIP | `B-03` |
| 1.7 | **Security baseline (§5.1):** TLS for every endpoint; encryption at rest for the database, backups and object storage; envelope encryption for DKIM private keys and webhook secrets; Postgres row-level security by tenant; input validation retained from the prototype | `S-09`, `I-08` |

**Acceptance:** an email sent through the API from a verified domain arrives in Gmail and Outlook inboxes with SPF, DKIM
and DMARC all `pass`. A hard bounce from SES suppresses the address within one minute. All prototype tests for these
features are ported and green.

### Phase 2 — SMTP relay, queues, retries, webhooks, logs
**Outcome:** production-grade transactional email.

| WP | Work | Depends on |
|----|------|-----------|
| 2.1 | BullMQ queues (send, webhook, scheduled, campaign fan-out); exponential backoff with jitter; dead-letter queues with replay; transactional outbox; message states and engineering requirements of §3.4; control/data plane split of §3.2 | `I-02` |
| 2.2 | Scheduled sending, reschedule and cancel | 2.1 |
| 2.3 | Signed webhooks with retries, delivery log and manual replay | 2.1 |
| 2.4 | SMTP relay on 587 (STARTTLS) and 465 (TLS) with a real certificate | `N-03`, `S-05` |
| 2.5 | Next.js console organised into the **six workspaces** of §2.1 (Sending, Templates, Audience, Automation, Analytics, Developers); email log and event timeline; search by recipient, tag, status | 0.1, `D-15` |
| 2.6 | **Transport abstraction and second provider:** implement the `EmailTransport` interface (§3.7: `send`, `verify`, `getCapabilities`, `getUsage?`) for SES and a Postmark (or other) adapter; normalise results into the event model; **stage-aware retry and failover with the duplicate rule** (fixes the prototype defect in §3.5); `delivery_uncertain` state and reconciliation | `A-03`, `S-03` |
| 2.8 | **Identity & Access:** organisations, users, invitations, RBAC roles (owner, admin, developer, billing, read-only), console login (built-in, or BAUTA SSO via `C-04`), MFA, audit log of user actions | `D-12` |
| 2.7 | **Resend compatibility, Layer A:** `/api/resend/v1` namespace per §3.6 (send, retrieve, batch, schedule, cancel, domains, API keys, templates, webhooks, idempotency, error shapes), translating into the internal message model; formal compatibility test suite against the official SDKs | `D-10`, `L-05`, `A-09` |
| 2.9 | **SDKs (Layer B):** OpenAPI spec; `@<brand>/sdk` for Node.js/TypeScript first, then Python, PHP, Go, Ruby, Java, .NET, Rust; compatibility adapter guide for official Resend SDKs | `D-10`, `D-13` |
| 2.11 | **Transactional/marketing isolation (§2.2):** message streams with separate queues, worker pools, routes/IP pools, reputation tracking, quotas and containment; tracking off for authentication email | 2.1, `D-14` |
| 2.12 | **API security (§5.1):** fine-grained API scopes; optional HMAC request signing; API key expiry and rotation reminders | 2.8 |
| 2.10 | **Migration toolkit (Layer C):** key, domain, template and history import; env-var conversion; framework examples; validation and test sending | 2.7, `A-09` |

**Acceptance (isolation):** while a 500,000-recipient broadcast is sending, and again while the marketing stream is
paused by containment, password-reset emails keep their normal p95 time from API acceptance to provider handoff
(under 10 seconds).

**Acceptance (duplicate rule):** fault-injection tests cut the connection at each SMTP stage (connect, auth, `MAIL FROM`,
`RCPT TO`, `DATA`, after the body, before the final reply). Only the pre-body stages trigger failover, and no test
produces a duplicate delivery.

**Acceptance:** the formal compatibility test suite passes for every Resend SDK version listed in `D-10`; only then
may marketing say "drop-in compatible". An application using the official Resend Node.js SDK sends, batches,
schedules and retrieves emails through `/api/resend/v1` by changing only the base URL and the API key. A sample
Resend customer completes the migration toolkit end to end. Under a one-million-email campaign the dashboard's p95
response time stays under 300 ms, and stopping the analytics consumer loses no messages or events (ADR-004). Killing the SES connection mid-run fails over to the fallback relay with no lost emails. Webhooks are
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
| 3.5 | **Template Studio visual builder (§2.3):** drag-and-drop components; headers, footers and buttons; responsive layouts; image and attachment support | `D-04`, `I-03` |
| 3.6 | **Campaign completion (§2.4):** A/B testing; campaign throttling (send rate per campaign); CSV upload with column mapping; campaign performance reporting (rates, link-level clicks, A/B results, export) | 3.2 |
| 3.7 | **Automation completion (§2.5):** conditions on later events and goal exits; step retries; rate limits; cancellation of a single run and cancellation by event; per-step execution history | 3.3 |
| 3.8 | **Template Studio developer builder (§2.3):** HTML and CSS editing with CSS inlining; test rendering and test sends of any version; preview across email clients | 1.4, `D-16` |

**Acceptance:** a 50,000-contact broadcast to a segment completes within 30 minutes, honours suppressions and
unsubscribes, and reports per-broadcast stats. A welcome sequence triggered by `POST /v1/events` sends its steps on
schedule.

### Phase 4 — Deliverability intelligence, multi-provider routing, OPALAVA protection
**Outcome:** advanced email infrastructure.

| WP | Work | Depends on |
|----|------|-----------|
| 4.1 | ClickHouse event pipeline; analytics by mailbox provider, domain, tag, campaign; **open/click signal quality** (machine opens and scanner clicks classified and reported separately, §2.7) | `I-05` |
| 4.2 | Google Postmaster Tools and Microsoft SNDS ingestion; DMARC aggregate (RUA) report parsing | `A-05`, `A-06`, `N-04` |
| 4.3 | **Transport selection engine:** a router that evaluates all eight inputs of §3.7 (customer policy, availability, message type and permitted route, domain/IP reputation, capacity and throttling, geographic/regulatory requirements, cost policy, delivery history), with an explainable decision log per message | 2.6, 4.1, 4.2, `D-14` |
| 4.4 | **OPALAVA Email Security Intelligence (§5.2):** API protection, abuse intelligence, threat detection and response-control signals to OPALAVA; the **Email Platform Enforcement Layer** with all five actions (Allow, Rate-limit, Quarantine, Block, Alert) at message, key, domain, campaign, stream and tenant scope; OPALAVA decision API | `C-07`–`C-09` |
| 4.5 | Abuse review console for operators; tenant risk score | 4.4 |
| 4.6 | DKIM key rotation | 1.2 |
| 4.10 | **Immutable audit log (§5.1):** append-only, hash-chained record of security and administrative actions (user, key, domain, plan, enforcement, admin operations), exported to write-once storage | `I-09` |
| 4.8 | **Customer-managed delivery mode:** tenants add their own provider or SMTP credentials (encrypted at rest), verified on save, routed through the same pipeline with the same suppression, abuse and event normalisation | 2.6, `S-08` |
| 4.7 | **Self-hosted edition v1:** single-tenant profile, licence files, signed images, DeployPro install/upgrade manifest, admin setup wizard | `D-09`, `C-10`, `I-07` |

**Acceptance:** an attacker scenario (compromised key, spam burst with phishing links) is detected and the account
suspended within 5 minutes, with no more than 1% of the burst delivered. Delivery dashboards show Gmail, Outlook and
Yahoo separately. A customer can install the self-hosted edition with DeployPro on a clean server, verify a domain and
send mail in under one hour, and upgrade it to the next release without data loss.

### Phase 5 — Dedicated IPs, self-hosted SMTP clusters, inbound email, enterprise
**Outcome:** an independent email infrastructure provider (ADR-001 Option B), and the private enterprise model.

| WP | Work | Depends on |
|----|------|-----------|
| 5.1 | **Dedicated outbound MTA layer, initially Postfix,** on Hetzner with port 25 egress, PTR records and TLS, behind the `EmailTransport` interface; per-tenant sending policies; queue management; SMTP feedback (delivery-log) handling | `I-04`, `A-08` |
| 5.2 | Dedicated sending IP management (pools, per-IP transports), IP warm-up controls, rate limiting by recipient provider, reputation monitoring, abuse containment (tenant quarantine to an isolated pool), per §3.7 | 5.1 |
| 5.3 | **Inbound Email Engine (§2.6):** bounce (DSN) and ARF feedback-loop processing on `bounces.*`; customer inbound on configured domains; routing to webhooks; header parsing; attachment extraction; sender/recipient identification with authentication results; support-ticket creation; reply processing for campaigns and applications; a **separate receiving pipeline and security boundary** | 5.1, `N-05`, `D-17` |
| 5.4 | Private enterprise: dedicated IPs, private deployments via DeployPro under the customer's own domains, custom sending capacity, SSO, team roles, audit log, SLAs | `C-06`, `B-04`, `B-06` |
| 5.5 | Gradual volume migration SES → own MTA by tenant and message type, gated by the ADR-001 criteria | 5.1–5.3 |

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

Beyond the cloud tiers, the two other operating models (§1.1) need their own pricing (`B-06`):
**self-hosted licences** (for example annual per installation, tiered by volume, with upgrades and support) and
**private enterprise contracts** (infrastructure, dedicated IPs, SLA and support).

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
| Resend changes its API, or objects to the "Resend-compatible" claim | Compatibility breaks; legal risk | Pin a tested SDK version range, run the SDK suite in CI, legal review of naming (`L-05`) |
| Self-hosted installs run old, vulnerable versions | Security incidents tied to the brand | Supported-version policy, signed releases, upgrade notices through DeployPro |
| Option B migration hurts inbox placement | Customer churn | ADR-001 gates; per-tenant rollback to SES; SES kept as fallback |

## 12. Open decisions

Tracked as `D-*` rows in the register. The most blocking:

1. **`D-01` Stack confirmation:** Blueprint B §3.3 now recommends a NestJS modular monolith for the first production release (plus Next.js, Postgres and BullMQ). Confirm, so Phase 0 can start the port.
2. **`D-03` Brand and domains:** final brand after trademark (`L-06`), domain and company-name (`B-07`) checks; until then *EIP*. Then API domain and platform SPF/bounce hostnames.
3. **`D-11` Database boundary:** own Postgres for EIP (recommended, given the independence principle), hosted on BAUTA infrastructure or separately?
4. **`C-01` BAUTA:** where it lives and what tenant identity it provides. No Supabase project named BAUTA is visible; an *Opalava* project exists (inactive).
5. **`D-05` SES region:** EU region for data residency, such as `eu-north-1` (Stockholm) or `eu-central-1`.
6. **`D-09` Self-hosted licensing:** model (annual per installation, volume tiers) and when the self-hosted edition ships (planned: Phase 4).
7. **`D-10` Resend compatibility scope:** which endpoints and SDKs, and at which version.

## 13. Pending input from the product owner

Brief A has been received in full (§1–9). Blueprint B has been received through §7.2, *"OPALAVA integration"*,
including its diagram.
Additions still expected:

- [ ] **Blueprint B: the rest of §7.2, if any, and the sections after it**
- [ ] Target launch dates per phase
- [ ] Which group applications become the first internal tenants and their monthly volume
- [ ] Answers to the open decisions (§12)

## 14. Change log

| Date | Change |
|------|--------|
| 2026-12-17 | v0.8: Blueprint B §6–7.2 added verbatim to `source/` and integrated. New §2.1–2.7: the six console workspaces, transactional email (with the stream-isolation design), Template Studio (visual and developer builders), campaign management, automation engine (examples expressed as workflows), inbound email (separate pipeline and boundary), analytics (with the opens/clicks signal caveat). Each source item has a status and a work package. §5 restructured: 5.1 security responsibility model (nine layers checked against the prototype), 5.2 OPALAVA Email Security Intelligence with the five-action enforcement layer, 5.3 threat controls. Recorded prototype gaps: no transactional/marketing isolation; DKIM keys and webhook secrets in plain text; mutable audit records. WPs 1.7, 2.11, 2.12, 3.6–3.8, 4.10 added; WPs 2.5, 3.5, 4.1, 4.4, 5.3 expanded; register `D-15`–`D-17`, `S-09`, `I-08`, `I-09`. |
| 2026-12-17 | v0.7: Blueprint B §5 added verbatim to `source/` and folded in as §3.7: the transport abstraction, the provider architecture diagram (SES, Postmark/others, own SMTP cluster, customer SMTP), the `EmailTransport` interface compared with the prototype, the eight router inputs, a stage-by-stage table for the duplicate rule, the three delivery modes, and the 11 Postfix MTA capabilities. Recorded a prototype defect that breaks the duplicate rule (§3.5). WPs 2.6, 4.3, 5.1 and 5.2 rewritten, WP 4.8 added, Phase 2 fault-injection acceptance added; register `D-14`, `S-08`; the stack row now says Postfix initially. |
| 2026-12-17 | v0.6: correction after product-owner feedback ("stop summarising and leaving behind important details"). Both source documents are now kept verbatim in `docs/source/` as the authoritative record; the plan links to them. Fixed the §3.4 lifecycle: "Update analytics" and "Send webhook" are parallel branches after "Record delivery events", not sequential steps. Added the omitted developer-migration example, its "illustrative SDK design" note and the "no redesign" advantage to §3.6. Input rule 1 now requires verbatim transcription before folding. |
| 2026-12-17 | v0.5: Blueprint B §3.2–4 added: ADR-004 control/data plane separation (§3.2), NestJS modular monolith with 17 named modules mapped to prototype code (§3.3), message lifecycle, state definitions and engineering requirements with a prototype gap check (§3.4: idempotency race, no jitter, no DLQ replay), Resend compatibility in three layers (§3.6) with `/api/resend/v1`, eight SDKs and a migration toolkit; WP 2.1/2.7/2.9 revised, WP 2.10 added; register `A-09`, `D-13`. |
| 2026-12-17 | v0.4: Blueprint B §3.1 added: three-plane target architecture (control, data and processing, delivery and intelligence) replacing the earlier diagram (§3.0), mapped to systems, prototype and gaps; new WP 2.8 Identity & Access (users, RBAC) and WP 2.9 SDKs; decision `D-12`. |
| 2026-12-17 | v0.3: Blueprint B §1–2 added: internal designation EIP with brand left open, positioning and identity, two markets with the named internal tenants, ADR-002 (four product decisions), independence principle with standalone defaults (§4), the 12 functional systems mapped to prototype modules (§3.1), ADR-003 modular monolith with extraction criteria, Inbound Email Engine row, new decisions `D-11`, `L-06`, `B-07`. |
| 2026-12-17 | v0.2: brief §8–9 added: three operating models (§1.1), Resend-compatible API mode (WP 2.7), ADR-001 "Option A first, then Option B" with migration gates (§1.2), operating-model requirements (§6.1), self-hosted edition (WP 4.7), private enterprise and gradual migration (WP 5.4–5.5), new risks and decisions. |
| 2026-12-17 | v0.1: plan created from the product brief (capabilities, architecture, ecosystem roles, OPALAVA controls, stack, deliverability, five-phase roadmap, tiers) and the prototype's status. |
