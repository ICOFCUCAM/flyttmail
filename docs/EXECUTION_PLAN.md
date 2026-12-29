# Email Infrastructure Platform (EIP) — Execution Plan

> **Status:** Living document, v3.14 (2026-12-29).
> **Naming:** the product brand is **FlyttMail** (chosen by the product owner on 2026-12-18, `D-03`; it replaces the
> earlier choice NkongMail the same day). Trademark clearance (`L-06`) and the company-name and domain checks
> (`B-07`) are still to be done, and the brand is not used publicly until they pass. *EIP* remains the internal
> project designation in this plan. The prototype's existing identifiers (`X-Flyttmail-Id`, `fm_` key prefix) already
> match the brand.
> **Sources (authoritative, verbatim):** [`source/A-brief.md`](./source/A-brief.md) (Brief A, §1–9) and
> [`source/B-blueprint.md`](./source/B-blueprint.md) (Blueprint B, §1–19 and its closing recommendation;
> complete). This plan organises them
> into work; it does not replace them. Where they disagree, the source wins until the product owner decides.
> **Companion:** [`ONBOARDING_REGISTER.md`](./ONBOARDING_REGISTER.md) lists every account, credential, decision and
> piece of infrastructure this plan depends on. Work items here reference register IDs (for example `D-01`, `S-03`).
> A work item can start only when its register dependencies are marked **Ready**.
> **Tracker:** [`IMPLEMENTATION_REGISTER.md`](./IMPLEMENTATION_REGISTER.md) lists every work package by stage, with its
> onboarding dependencies, executor, status and evidence.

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
   verified by tests or a recorded check. *"No declaring features complete based on code volume, generated files, or
   successful compilation alone. Each capability needs tests, evidence and release gates"* (Blueprint B §15). A ✅ in
   this plan means exactly that, and nothing is offered commercially before the release gates of §8.8 pass.
4. **Track.** Every work package has a row in the [Implementation Register](./IMPLEMENTATION_REGISTER.md), with its
   onboarding dependencies, status and evidence. Claude updates it as work moves.
5. **Review.** At the end of each phase, update the [status table](#20-capability-map) and the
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

### 1.3 Recommended sequence and first step (Blueprint B §17 and closing recommendation)

Source: [Blueprint B §17](./source/B-blueprint.md#17-my-final-strategic-recommendation). The four-step sequence
the source recommends, with where each step sits in this plan:

| Step (source, verbatim) | What it means (source) | Plan phases |
|-------------------------|------------------------|-------------|
| **First: Become a reliable Resend alternative.** | Get the API, SDK, domain verification, message queues, webhooks and managed delivery working. | Phases 0–2 (Stages 1–2) |
| **Second: Become a complete email platform.** | Introduce templates, campaigns, automation, analytics and billing. | Phase 3 (Stage 3), analytics in Phase 4 |
| **Third: Become an independent infrastructure provider.** | Introduce your own SMTP delivery clusters, dedicated IPs, reputation intelligence and inbound mail. | Phase 5 (Stage 5), ADR-001 Option B |
| **Fourth: Become deployable infrastructure software.** | Sell managed cloud, self-hosted and private enterprise editions through your own commercial channels and DEPLOYPRO. | WP 4.7, WP 5.4, §6.2 |

*"The most important thing is not to rush into owning thousands of SMTP servers. Owning the software, API, customer
relationships, data model, delivery routing and security architecture gives you substantial product independence
from the beginning. Your own SMTP network can mature as your traffic, operational expertise and reputation grow."*
This is the same position as ADR-001 (§1.2).

> **Ordering conflict (decision `D-18`, decided 2026-12-18: self-hosted first).** §17 puts own SMTP (third) before
> the deployable editions (fourth). The §11 schedule puts the DEPLOYPRO self-hosted edition in weeks 17–20, *before*
> private SMTP in weeks 21–24, and Stage 5 lists both. **Decision:** follow the schedule. The self-hosted edition does not need own IPs: it
> ships with SES, the customer's SMTP or an external provider. Own SMTP is gated by IP warming (4–8 weeks) and the
> ADR-001 criteria, so request port 25 (`A-08`) and IPs (`I-04`) early so that warming can run alongside.

**What to do first (Blueprint B, closing recommendation).** Before implementation begins:

1. **Settle the product name** (`D-03`). Keep it distinct from BAUTA and OPALAVA: *"a recognizable independent brand,
   just as Resend is."*
2. **Then** establish the private repository (§3.9), the architecture specification, the API contracts, the database
   schema (§3.8) and the milestone acceptance criteria (§8.8) **before asking development agents to implement it**.
   These are Phase 0 work packages 0.6–0.11.

*"Build the first release as a production-capable, Resend-compatible managed email API, but design its internal
architecture from day one to support self-hosting and your own SMTP infrastructure. That avoids having to redesign
the product when you expand."* In this plan: the transport abstraction (§3.7), the single-tenant profile (§6.1) and
data-plane separation (ADR-004) are built in Phases 1–2, not retrofitted.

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

### 3.8 Database and data architecture (Blueprint B §8)

Source: [Blueprint B §8](./source/B-blueprint.md#8-database-and-data-architecture). *"Because the product serves
multiple customers, the database must be designed around strong tenant isolation from the beginning."* PostgreSQL is
the primary relational database.

#### 3.8.1 Main database entities

Every table the source names, checked against the prototype's SQLite schema (`src/db.ts`):

| Database area | Main tables (source) | Prototype today | Gap and work package |
|---------------|----------------------|-----------------|----------------------|
| Identity | users, organizations, memberships, roles | `accounts` (acts as the organisation) | users, memberships, roles (WP 2.8, `D-12`) |
| Billing | plans, subscriptions, invoices, usage_records | plans in code (`PLANS`, `src/config.ts`); `accounts.plan`; `usage_daily` | plans as data, subscriptions, invoices, usage_records for metering (WP 3.9, 3.11) |
| API | api_keys, api_scopes, api_requests | `api_keys` (hashed key, `permission`, optional `domain_id`, `last_used_at`, `revoked_at`) | api_scopes as data (WP 2.12); api_requests log for usage reporting (WP 2.13) |
| Domains | domains, domain_verifications, dns_records | `domains` (records computed on read; current verification state only) | verification history and stored dns_records (WP 1.2) |
| Email | messages, recipients, attachments | `emails` (recipients as JSON columns, attachments as base64 JSON) | per-recipient rows; attachments in object storage (WP 2.1, `I-03`) |
| Delivery | delivery_attempts, transports, provider_events | `emails.attempts`, `last_error`, `provider`; transports from env config | delivery_attempts per try and transport; transports as data; raw provider_events (WP 2.1, 2.6) |
| Queues | scheduled_messages, retry_jobs, dead_letters | database-backed queue on `emails.status` / `next_attempt_at` / `scheduled_at` | BullMQ plus durable scheduled_messages and dead_letters with replay (WP 2.1) |
| Templates | templates, template_versions | ✅ `templates`, `template_versions` | — |
| Campaigns | campaigns, campaign_recipients | `broadcasts` (fan-out creates `emails` rows) | campaign_recipients (WP 3.6) |
| Contacts | contacts, lists, segments, suppressions | `contacts`, `audiences` (= lists), `broadcasts.segment_json`, `suppressions` | saved segments (WP 3.2) |
| Automation | workflows, workflow_runs, workflow_steps | `automations` (steps as JSON), `automation_runs` | workflow_steps with per-step history (WP 3.7) |
| Webhooks | webhook_endpoints, webhook_deliveries | ✅ `webhooks`, `webhook_deliveries` | — |
| Analytics | email_events, delivery_metrics | `email_events`, `usage_daily` | delivery_metrics roll-ups; high volume in ClickHouse (WP 4.1) |
| Security | security_events, abuse_cases, policy_actions | `security_events` (mutable) | abuse_cases, policy_actions with reason codes and expiry (§5.5, WP 4.4, 4.5) |
| Inbound | inbound_messages, inbound_attachments, routes | ⬜ none (only SES feedback) | WP 5.3 |

The production schema (WP 0.10) uses the source's table names. The prototype's `account_id` becomes
`organization_id`. **Implemented:** [`database/migrations/0001_initial_schema.sql`](../database/migrations/0001_initial_schema.sql);
design notes in [`architecture/ARCHITECTURE.md`](./architecture/ARCHITECTURE.md) §5. It adds five supporting tables
not named in the source: `projects` (`D-22`), `list_contacts`, `workflow_run_steps` (per-step history), `outbox`
(§3.4) and `security_event_forwards`.

#### 3.8.2 Tenant isolation

*"Every customer-owned record should carry a tenant identifier."* Source example (as received; the source block is cut
off after `key_hash`, see §13):

```text
organizations
    id
    name
    plan_id
    status

domains
    id
    organization_id
    domain_name
    verification_status

messages
    id
    organization_id
    domain_id
    message_status

api_keys
    id
    organization_id
    key_hash
```

Requirements (source):

1. **Implement PostgreSQL Row-Level Security where appropriate, alongside application-level authorization.**
2. **RLS must be tested against pooled connections and privileged service roles.** In practice: a test proves that a
   pooled connection reused across tenants cannot read the previous tenant's rows (the tenant setting is applied per
   transaction with `SET LOCAL`, never per session), and that service roles which bypass RLS are used only by named
   workers. This test is the "Tenant isolation" release gate (§8.8).
3. **Do not rely on a frontend tenant identifier or a client-supplied organization ID as authorization.**

Prototype check: ✅ the account is always derived from the authenticated API key, never from the request body or
path. Child tables `template_versions` and `webhook_deliveries` have no `account_id` of their own and are reached
only through their parent. In the target schema they carry `organization_id`, so RLS can apply to them directly.

#### 3.8.3 Storage strategy

| Data | Storage (source) | Prototype today |
|------|------------------|-----------------|
| Customer and account records | PostgreSQL | SQLite |
| Email metadata | PostgreSQL | SQLite |
| High-volume event analytics | ClickHouse | SQLite `email_events` |
| Message attachments | S3-compatible object storage | base64 in the `emails` row |
| Temporary message jobs | Redis | SQLite (`emails` as the queue) |
| Audit records | Append-only storage with protected retention | `security_events`, mutable (WP 4.10, `I-09`) |
| Encryption keys | KMS or dedicated secrets manager | none: DKIM keys and secrets in plain text (WP 1.7, `S-09`) |

*"Do not store all raw email content indefinitely. Establish configurable retention policies, especially for
self-hosted enterprise customers."* The prototype has no retention: bodies, events and logs are kept forever. WP 2.14
adds retention policies configurable per plan and per installation (`D-07`).

### 3.9 Repository structure and engineering policy (Blueprint B §15)

Source: [Blueprint B §15](./source/B-blueprint.md#15-recommended-repository-structure). *"I would create a new
private GitHub repository for this product."* Example name in the source: `ICOFCUCAM/email-infrastructure`.
**Decision (`D-02`, 2026-12-18):** the product repository is the existing `ICOFCUCAM/flyttmail`, made private
(`A-10`), with this layout at its root and the prototype moved to `prototype/` until it is fully ported.

```
email-infrastructure/
│
├── apps/
│   ├── dashboard/
│   ├── api/
│   ├── admin-console/
│   └── documentation/
│
├── packages/
│   ├── email-core/
│   ├── email-renderer/
│   ├── api-contracts/
│   ├── sdk-typescript/
│   ├── sdk-python/
│   ├── provider-adapters/
│   ├── resend-compatibility/
│   └── shared-security/
│
├── services/
│   ├── delivery-worker/
│   ├── webhook-worker/
│   ├── campaign-worker/
│   ├── scheduler/
│   ├── inbound-worker/
│   └── analytics-worker/
│
├── infrastructure/
│   ├── docker/
│   ├── kubernetes/
│   ├── postfix/
│   ├── monitoring/
│   └── deploypro/
│
├── integrations/
│   ├── opalava/
│   ├── bauta/
│   └── external-providers/
│
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── compatibility/
│   ├── security/
│   ├── load/
│   └── deliverability/
│
├── database/
│   ├── migrations/
│   └── seeds/
│
├── docs/
│   ├── architecture/
│   ├── api/
│   ├── security/
│   └── deployment/
│
└── docker-compose.yml
```

Where the prototype's code goes when it is ported (WP 0.7):

| Prototype (`prototype/`) | Target location |
|-------------------------|-----------------|
| `src/server.ts`, `src/routes/*` | `apps/api/` (NestJS modules, §3.3) |
| `src/routes/admin.ts` | `apps/api/` admin module, used by `apps/admin-console/` |
| `public/index.html` | replaced by `apps/dashboard/` (Next.js) |
| `src/services/emails.ts`, `domains.ts`, `suppressions.ts`, `contacts.ts`, `segments.ts` | `packages/email-core/` |
| `src/services/templates.ts` | `packages/email-renderer/` (plus React Email) |
| `src/services/providers.ts` | `packages/provider-adapters/` (the `EmailTransport` interface, §3.7) |
| `src/auth.ts`, `src/services/security.ts` (screening), `src/lib/util.ts` (HMAC, hashing) | `packages/shared-security/` |
| `src/worker.ts` (send loop) | `services/delivery-worker/` |
| `src/worker.ts` (webhooks / broadcasts / due scheduling) | `services/webhook-worker/`, `services/campaign-worker/`, `services/scheduler/` |
| `src/services/automations.ts` | `services/scheduler/` and `services/campaign-worker/` (decided in WP 0.8) |
| `src/routes/public.ts` (SES feedback), `src/services/sns.ts` | `services/inbound-worker/` and `integrations/external-providers/` |
| `forwardSecurityEvents` | `integrations/opalava/` |
| `src/smtp-relay.ts` | `apps/api/` SMTP ingress (or its own service if extracted under ADR-003) |
| `test/api.test.ts` | `tests/integration/` |

**Engineering policy (source, mandatory):** *"no declaring features complete based on code volume, generated files,
or successful compilation alone. Each capability needs tests, evidence and release gates."* This is rule 3 of
[How to use this plan](#how-to-use-this-plan) and governs every status mark (✅) in this document.

## 4. Ecosystem integration

| Platform | Responsibility | Integration contract EIP needs |
|----------|----------------|--------------------------------------|
| **BAUTA** | Core backend, database, tenant management, API and storage | Tenant identity (how a BAUTA tenant maps to an EIP account); optional object storage for attachments and archived raw messages; optional SSO for the console. **Optional integration only** (Blueprint B §10, plan §6): shared identity federation, organization management, approved file storage, service-to-service authentication, enterprise application integration. EIP owns its Postgres database and storage by default; whether the managed-cloud database runs on BAUTA-operated infrastructure is `D-11`. Self-hosted and private editions never need BAUTA. **Register: `C-01`–`C-04`, `C-11`, `D-11`** |
| **DEPLOYPRO** | Server provisioning, installation, upgrades, customer deployments | Deployment manifests for API, workers, MTA nodes, Redis and ClickHouse; secret injection; zero-downtime upgrade flow; dedicated per-customer deployments for Enterprise. **Register: `C-05`–`C-06`** |
| **OPALAVA** | Security monitoring, abuse detection, API protection, threat intelligence | Ingest endpoint for EIP security events (signed, implemented: `OPALAVA_WEBHOOK_URL`); action API so OPALAVA can suspend or reinstate an account or block a key; threat-intel feed (malicious URLs/domains, IPs). **Register: `C-07`–`C-09`** |
| **EIP** | Email APIs, delivery, campaigns, automation and analytics | Exposes: REST API, SMTP relay, webhooks, admin API, security event stream |

Each integration has a standalone default so EIP runs without it: local Postgres instead of BAUTA hosting, local
object storage (S3-compatible) instead of BAUTA storage, built-in auth instead of BAUTA SSO, a plain container or
Compose install instead of DEPLOYPRO, and built-in abuse rules instead of OPALAVA.

Group applications (OPALAVA, BAUTA, DEPLOYPRO, FlyttGo, Polished Pages, OpsCommand, Arbeida) become the first tenants: each gets a EIP account,
verifies its sending domain, and swaps its current email provider for the EIP API or SMTP relay.

### 4.1 Group structure and integration relationships (Blueprint B §16)

```
                                WANKONG
        Technology group · Product ownership and commercialisation
                                   │
     ┌──────────────────┬──────────┴─────────┬─────────────────────────┐
  OPALAVA             BAUTA                DEPLOYPRO              EMAIL PLATFORM
  Cybersecurity       Backend              Deployment             New product
                      infrastructure       infrastructure         Communication infrastructure

  Other commercial products
  FlyttGo · Polished Pages · OpsCommand · Arbeida
```

Integration relationships (source):

- OPALAVA protects the email platform.
- BAUTA offers optional backend and identity integration.
- DEPLOYPRO provisions and manages installations.
- The email platform supplies communication services to all your products.
- Each product maintains independent customer data, billing and commercial ownership boundaries.

**Availability rule (source):** *"the email platform should be capable of operating even if BAUTA or OPALAVA is
temporarily unavailable. Security integrations should fail according to a defined security policy, and core message
persistence should not depend on a live call to another product."*

| Integration down | Required behaviour | Prototype |
|------------------|--------------------|-----------|
| OPALAVA | Accept and persist mail as normal; built-in rules (§5.3) keep enforcing; security events queue locally and are delivered once OPALAVA is back; any OPALAVA-dependent decision follows the failure policy in `D-19` | ✅ forwarding is asynchronous and retried (`forwarded = 0` until accepted); sending never waits for OPALAVA |
| BAUTA | Console sessions and API keys already issued keep working; message persistence does not depend on BAUTA; SSO login falls back per `D-12` | N/A (no BAUTA integration yet) |
| DEPLOYPRO | Running installations keep running; only installs and upgrades wait | N/A |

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

### 5.4 OPALAVA security detectors (Blueprint B §7.3)

The ten detectors the source specifies, with what EIP has to emit for each and what the prototype covers today.
Delivered in WP 4.11 unless stated.

| Detector | What it identifies (source) | Signals EIP emits | Prototype |
|----------|-----------------------------|-------------------|-----------|
| API Abuse Detector | Unusual API request volumes | Requests per key, IP and endpoint against baseline; 4xx/429 rates | 🟡 per-key rate limiting only; no request log (needs `api_requests`, §3.8) |
| Credential Abuse Detector | Stolen or misused API keys | Key use from new IPs/ASNs/countries; failed auth per IP; key created/revoked | 🟡 `auth.credential_stuffing` (≥20 failures per IP in 10 min); key create/revoke events |
| Spam Behaviour Detector | Suspicious sending patterns | Volume vs baseline, bounce and complaint rates, recipient-domain spread, list age | 🟡 volume spike, bounce and complaint thresholds with auto-suspend |
| Domain Integrity Detector | Unauthorized domain configuration changes | Domain add/delete, DNS drift on verified domains, DKIM key changes | ✅ domain events and `domain.dns_changed` |
| Account Takeover Detector | Unusual account access | Console logins (new device/location), MFA changes, key bursts after login | ⬜ no console users yet (WP 2.8 first) |
| Attachment Threat Detector | Malicious attachment indicators | File type, magic bytes, hash, scan verdict | 🟡 executables/scripts/macros blocked; no malware scanning (WP 4.12) |
| URL Threat Detector | Suspicious links in outbound messages | Link hosts, URL reputation verdicts | 🟡 static blocklist and bare-IP report; no reputation feed (`C-09`, WP 4.12) |
| Tenant Isolation Detector | Cross-tenant access attempts | Requests for resource IDs owned by another tenant; RLS denials | ⬜ cross-tenant lookups return 404 but are not recorded as events |
| SMTP Abuse Detector | Unauthorized relay usage | SMTP auth failures, relay attempts for unverified domains, per-connection volume | 🟡 relay requires an API key and a verified domain; failures not yet emitted as events |
| Billing Abuse Detector | Attempts to circumvent sending quotas | Repeated quota rejections, multi-account farming (shared payment, IP, domain) | 🟡 quotas reserved transactionally; no farming detection |

### 5.5 Security enforcement (Blueprint B §7.4)

*"Do not make OPALAVA simply a monitoring dashboard. It should have controlled enforcement capabilities."* The
source's example, step by step, mapped to EIP:

| # | Step (source) | EIP mechanism | Prototype |
|---|---------------|---------------|-----------|
| 1 | A customer API key suddenly generates abnormal sending volume. | Per-key volume baseline | 🟡 the baseline is per account, not per key |
| 2 | The email platform records the anomaly. | `security_events` → audit log (WP 4.10) | ✅ recorded (mutable store) |
| 3 | OPALAVA correlates the activity with account and infrastructure signals. | Event stream to OPALAVA (`C-07`) | 🟡 events are forwarded; correlation is on OPALAVA's side |
| 4 | The security policy engine evaluates severity. | Policy engine with severity rules (`D-19`) | ⬜ fixed thresholds in code |
| 5 | The system limits or temporarily suspends the sending key. | Enforcement layer: Rate-limit or Block **at key scope**, with expiry | ⬜ the prototype suspends the **whole account**, with no expiry |
| 6 | The administrator receives an alert. | Alert action: operator paging and customer notification | 🟡 event to OPALAVA only |
| 7 | The incident is recorded for investigation. | `abuse_cases` linked to events and actions (§3.8) | ⬜ |
| 8 | A controlled restoration process is available. | Restoration workflow: review, approve, restore, recorded | 🟡 admin reinstate/purge endpoints, no workflow or approval |

Rules every enforcement action follows (source): **scoped, authenticated actions, with reason codes, audit trails,
expiry times and administrator override**. *"OPALAVA should not be able to silently alter email content or delete
customer messages."* Therefore the OPALAVA decision API (`C-08`) can only invoke the five enforcement actions
(§5.2). It has no endpoint that edits message content or deletes messages. Purging quarantined mail stays an
administrator action, recorded in the audit log. Delivered in WP 4.4 (actions), WP 4.5 (case review) and
`policy_actions` (§3.8).

### 5.6 Additional security controls (Blueprint B §7.5)

| # | Control (source) | Prototype | Work package |
|---|------------------|-----------|--------------|
| 1 | MFA for administrators | ⬜ (admin uses a static token) | WP 2.8 |
| 2 | RBAC and least privilege | ⬜ | WP 2.8 |
| 3 | Scoped API keys | 🟡 full / sending-only / domain-scoped | WP 2.12 |
| 4 | Separate sending and administrative credentials | ✅ sending-only keys; `ADMIN_TOKEN` is separate from tenant keys | WP 2.8 (replace the token with admin users) |
| 5 | Short-lived access tokens | ⬜ API keys never expire; no console sessions | WP 2.8 (sessions), WP 2.12 (key expiry) |
| 6 | Encrypted DKIM private keys | ⬜ plain text | WP 1.7, `S-09` |
| 7 | KMS-backed encryption where available | ⬜ | WP 1.7, `D-06` |
| 8 | Signed webhook payloads | ✅ HMAC with timestamp | — |
| 9 | Webhook replay protection | 🟡 timestamp is signed; receivers are not told a tolerance window, and no event ID is guaranteed unique per delivery | WP 2.3: documented 5-minute window and unique delivery IDs |
| 10 | Attachment malware scanning | ⬜ type blocking only | WP 4.12 |
| 11 | SSRF protection when fetching remote attachments | N/A today (attachments must be inline base64) | WP 4.12: required before any URL-based attachment `path` is supported (Resend compatibility, WP 2.7) |
| 12 | HTML sanitization | 🟡 template variables HTML-escaped by default | WP 4.12: sanitise console previews and inbound HTML |
| 13 | Audit logging | 🟡 security events only, mutable | WP 4.10 |
| 14 | Backup encryption | ⬜ | WP 1.7 |
| 15 | Secrets rotation | ⬜ | WP 1.7, WP 4.6 (DKIM) |
| 16 | Rate limiting at multiple levels | 🟡 per key only | WP 2.12: per IP, per key, per tenant, per stream, per recipient domain |

**GDPR and European operations (source):** *"implement data minimization, retention controls, data export, deletion
workflows, data processing agreements and appropriate EU/EEA data residency options."* → WP 2.14 (retention), WP 3.12
(data export and deletion workflows, data subject rights), `L-03` (DPA), `D-05` (EU/EEA residency), `L-07`.

**Content stays out of security telemetry (source):** *"keep customer email content out of general security telemetry
unless the customer has explicitly enabled an appropriate inspection feature. Security metadata is often sufficient for
abuse detection."* Prototype check: ✅ security events carry metadata only (attachment filename, link host, email ID,
counts), never subject or body. This is now a design rule for every OPALAVA payload (`C-07`). Content inspection, if
offered, is an opt-in tenant setting.

## 6. Technology stack

Source: [Blueprint B §10](./source/B-blueprint.md#10-technology-stack-and-implementation-choices). *"This stack is
designed to fit your existing technology direction without making the email platform dependent on any one existing
application."*

| Layer | Recommended technology (source) | Role (source) | Prototype today | Migration note |
|-------|---------------------------------|---------------|-----------------|----------------|
| Dashboard | Next.js + React + TypeScript | Customer console | Single-file console (`public/index.html`) | `apps/dashboard/` against the same REST API (WP 2.5) |
| Styling | Tailwind CSS + shadcn/ui | Interface | Hand-written CSS | With the dashboard rebuild |
| Backend | NestJS | API and application logic | Fastify + TypeScript services | Framework-free services in `src/services/` wrapped as NestJS modules (§3.3) |
| Database | PostgreSQL | Transactional data | SQLite (`node:sqlite`) | Migrations in `database/migrations/`; RLS (§3.8). EIP's own database by default (BAUTA decision below) |
| Queue | Redis + BullMQ | Asynchronous processing | Database-backed queue | One queue per concern (send, webhook, campaign fan-out, automation); delayed jobs for scheduling |
| Rendering | React Email | Email templates | Mustache-style templates | React Email as a second engine; variable templates kept for the API |
| SMTP | Postfix | MTA and SMTP transport | Nodemailer adapters (SES, SMTP, direct MX) | Phase 5 MTA layer behind the transport interface (§3.7) |
| Provider integration | SES, Postmark, SMTP adapters | Managed delivery | SES (via SMTP), generic SMTP, direct MX, log | `EmailTransport` adapters (WP 2.6) |
| Analytics | ClickHouse | High-volume events | SQL aggregates on `email_events` | Dual-write once events pass ~10M/month (WP 4.1) |
| Object storage | S3-compatible storage | Attachments | Base64 in the database | EIP-owned bucket by default (`I-03`) |
| Authentication | Native identity integration | User access | API keys only | Built-in users, sessions and MFA (WP 2.8); optional BAUTA federation (`C-04`) |
| Monitoring | OpenTelemetry + Prometheus | Metrics and tracing | Fastify logs | Traces per email ID; queue depth, latency, provider errors, bounce/complaint rates (`I-06`) |
| Logging | Loki or compatible log system | Centralized logs | stdout | `I-10` |
| Infrastructure | Docker + Kubernetes when justified | Deployment | Single process with `ROLE=api|worker` | Docker images and Compose first; Kubernetes only when scale justifies it (`D-20`); hosting on Hetzner (`A-04`) |
| Provisioning | DEPLOYPRO | Installation and lifecycle | — | `email-platform-stack` package (§6.2) |
| Security | OPALAVA | Threat intelligence and enforcement | Built-in rules + signed event forwarding | §5 |

**Architectural decision: BAUTA compatibility (source).** *"I recommend making the email platform independently
deployable with its own PostgreSQL database and storage by default."* An optional BAUTA integration provides:

- Shared identity federation.
- Organization management.
- Approved file storage.
- Service-to-service authentication.
- Enterprise application integration.

*"Do not put every email message, delivery event and campaign record into BAUTA's core database. BAUTA should remain a
platform integration, not a mandatory dependency. This preserves product independence and makes the email platform
easier to sell and deploy."*

This replaces Brief A's "PostgreSQL through BAUTA" and "BAUTA storage" rows, and settles the recommended answer to
`D-11`: EIP owns its database and storage. What remains for the product owner is only whether the managed-cloud
Postgres *runs on* BAUTA-operated infrastructure. The five optional integrations are `C-01`–`C-04` and `C-11`.

### 6.0 ADR-005: baseline engineering decisions to freeze (Blueprint B §18)

*"I would record these as the baseline engineering decisions."* Status: **frozen** — all 16 rows
confirmed by the product owner on 2026-12-18 (`D-01`). A change to any row now needs a new ADR that supersedes it.

| Architecture decision | Baseline (source) | Consistent with | Open point |
|-----------------------|-------------------|-----------------|------------|
| Product | Independent proprietary email platform | ADR-002 | — |
| Primary backend | NestJS | §3.3 | `D-01` |
| Primary database | PostgreSQL | §3.8 | `D-11` (hosting only) |
| Queue | Redis + BullMQ | §6 | — |
| Frontend | Next.js | §2.1 | — |
| Email rendering | React Email | §2.3 | `D-04` (visual builder) |
| Initial delivery | ~~Amazon SES + provider abstraction~~ **Superseded by ADR-006 (§6.0.1):** own MTA on Hetzner from Stage 1; provider abstraction kept | ADR-001, §3.7 | `D-23` (fallback relay) |
| SMTP infrastructure | ~~Postfix, progressively introduced~~ **Superseded by ADR-006:** Postfix on Hetzner dedicated servers from Stage 1 | ADR-001 Option B, WP 1.5, WP 5.1 | `A-08`, `I-04` |
| Compatibility | Resend-compatible API | ADR-002, §3.6 | `D-10` |
| Security | OPALAVA integration | §5 | `D-19` |
| Backend integration | Optional BAUTA integration | §6 BAUTA decision | `C-01` |
| Deployment | DEPLOYPRO | §6.2 | `C-05`, `C-10` |
| Commercial model | SaaS + annual self-hosted + enterprise | §9 | `B-01`, `B-06` |
| Architecture | Modular monolith, independently scalable workers | ADR-003, ADR-004 | — |
| Data isolation | Tenant isolation and RLS | §3.8 | — |
| Ownership | Proprietary, closed-source | ADR-002 | — |

*"These decisions fit the broader architecture you have established for BAUTA, OPALAVA and DEPLOYPRO."*

### 6.0.1 ADR-006: own infrastructure on Hetzner, own sending from Stage 1 (supersedes two ADR-005 rows)

**Status:** accepted by the product owner on 2026-12-18. Supersedes the ADR-005 rows *Initial delivery* and *SMTP
infrastructure*; the other 14 rows stay frozen.

**Decision.**

1. **Hosting.** The managed cloud runs on servers FlyttMail operates on **Hetzner** in the EU: API, workers,
   PostgreSQL, Redis, object storage, monitoring and the MTA nodes. Location: **Helsinki proposed** as primary
   (closest to the Nordics), a German Hetzner location for backups and disaster recovery; confirm with `D-05`.
2. **Sending.** FlyttMail delivers mail **itself from Stage 1**, through Postfix MTA nodes on Hetzner with port 25
   egress, static IPs and PTR records. This brings the core of WP 5.1 forward into WP 1.5. The `EmailTransport`
   abstraction (§3.7) stays, so SES or another relay can still be configured, but none is required.
3. **Secrets.** **OpenBao** (open-source Vault fork) on a dedicated FlyttMail server holds DKIM keys, webhook
   secrets and credentials, with transit encryption for envelope keys. It replaces AWS KMS + Secrets Manager in
   `D-06` and is the same provider the self-hosted edition uses.

**Consequences and risks** (the product owner chose this knowing them):

- **Port 25.** Hetzner blocks outgoing ports 25 and 465 on new **cloud** servers; an unblock can be requested after
  a month and a paid invoice, and requests for bulk sending have been refused (reported by users, not confirmed
  with Hetzner). The MTA nodes should therefore be **dedicated servers**, and `A-08` must be raised now.
- **IP reputation starts at zero.** New IPs need weeks of warm-up before full volume (WP 5.2's warm-up controls move
  into Stage 1). Internal group tenants (`B-03`) are the warm-up traffic; commercial volume waits until the
  reputation gates of §8.8 pass.
- **Bounce and complaint handling** can no longer rely on SES notifications: DSN parsing on `bounces.*` (part of
  WP 5.3) and feedback-loop enrolment (`A-06` Microsoft SNDS/JMRP, `A-05` Google Postmaster Tools) move to Stage 1.
- **Recommended, not decided:** keep one relay (SES or another) configured as a fallback for the first weeks of
  warm-up, through the existing transport abstraction. Open as `D-23`.
- **No AWS dependency** remains for Phase 0. `A-01`/`A-02` are needed only if `D-23` keeps a relay.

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

### 6.2 Deployment editions and DEPLOYPRO (Blueprint B §9)

Source: [Blueprint B §9](./source/B-blueprint.md#9-deployment-architecture--deploypro-integration). *"This is where
your platform can distinguish itself commercially."* DEPLOYPRO already lets customers buy software and run it on their
own servers; the email platform uses that capability. Three deployment editions:

#### 6.2.1 Managed cloud edition — *Primary launch edition*

You host and manage everything.

```
Customer application
        ↓
Managed email API
        ↓
Your shared processing infrastructure
        ↓
Delivery providers and SMTP infrastructure
```

Benefits (source): centralized upgrades · shared infrastructure · centralized billing · lower customer operational
burden · easier onboarding.

*"Use tenant isolation and per-tenant quotas to prevent one customer from affecting another."* Prototype: ✅
per-account quotas and rate limits; 🟡 one shared queue and worker pool, so a large tenant can still delay others
(fixed by per-stream and per-tenant queue fairness, WP 2.1 and 2.11).

#### 6.2.2 Self-hosted edition — *Major product differentiator*

Customers purchase the software through your platform and deploy it on their own servers.

```
                 Customer purchases annual licence
                                ↓
                       DEPLOYPRO provisioning
                Installation, configuration and updates
                                ↓
  Customer server                        Email installation
  Hetzner, AWS, VPS or private cloud     API, workers, database, queues and dashboard
                                ↓
                    Optional delivery connection
           Customer SMTP · External provider · Own SMTP
```

*"The customer owns their server and controls their data. Your licence system controls the software entitlement."*

What must be provided (source), with the work that delivers it (all within WP 4.7 unless stated):

| # | Provision (source) | Delivered by |
|---|--------------------|--------------|
| 1 | Installation wizard | Setup wizard in the dashboard, first-run flow |
| 2 | Server compatibility checks | Pre-install checker (CPU, RAM, disk, ports 25/587/443, OS, Docker) against §6.2.4 sizes |
| 3 | Automated environment configuration | `email-platform-stack` generates `.env` and secrets on the server |
| 4 | Database setup and migrations | Migration runner with a check before every upgrade |
| 5 | SMTP configuration | Delivery connection step: customer SMTP, external provider or own SMTP (§3.7 delivery modes) |
| 6 | SSL certificates | ACME automation in the reverse proxy |
| 7 | DNS verification | Same domain verification as the cloud (WP 1.2), plus checks for the installation's own hostnames |
| 8 | Backup scheduling | Backup agent with encrypted, scheduled backups and a restore test (release gate "Backup") |
| 9 | Upgrade management | DEPLOYPRO upgrade channel with pre-upgrade backup and rollback |
| 10 | Licence validation | Signed offline licence file (§6.1), annual expiry (`D-09`) |
| 11 | Health monitoring | Monitoring agent, health endpoints, opt-in telemetry |
| 12 | Disaster recovery | Documented and tested restore-to-new-server procedure |

*"A customer should be able to deploy the platform without manually configuring every service."*

**Important distinction (source):** *"DEPLOYPRO should provision and manage installations. It should not need
unrestricted access to email content or customer credentials. Use a restricted deployment agent with signed deployment
instructions, scoped credentials and a clear permission model."* Requirements for that agent (`C-10`):

- It runs on the customer server and executes only instructions signed by DEPLOYPRO's release key.
- It can install, upgrade, back up, roll back and report health. It has no command that reads message bodies,
  attachments, the database contents or the customer's provider/SMTP credentials.
- Its credentials are scoped to one installation and can be revoked by the customer.
- Its permission model is documented and shown to the customer at install time.

#### 6.2.3 Private enterprise edition

For larger customers (source): dedicated application environment · dedicated database · dedicated Redis cluster ·
dedicated sending IPs where justified · private provider credentials · private network connectivity · custom retention
policies · enterprise SSO · advanced audit controls · optional customer-managed encryption keys · high-availability
deployment.

*"This could support banks, universities, government contractors, healthcare organizations and large software
companies, subject to the relevant compliance requirements."* (`L-08`). Delivered in WP 5.4; enterprise SSO and
customer-managed keys in Phase 6 (WP 6.4, WP 6.8).

#### 6.2.4 Infrastructure sizing

*"These are illustrative initial planning sizes, not guaranteed capacity figures."*

| Environment | Initial suggested resources |
|-------------|-----------------------------|
| Development | 2–4 vCPU, 4–8 GB RAM |
| Small production | 4–8 vCPU, 8–16 GB RAM |
| Medium production | 8–16 vCPU, 16–32 GB RAM |
| Enterprise | Independently sized clusters |

*"Email throughput depends on message size, provider throttling, recipient domains, queue configuration and worker
performance. Benchmark with realistic workloads before publishing sending limits."* No sending limit is published for
any edition until the performance release gate (§8.8) has run on that size (WP 4.14).

#### 6.2.5 DEPLOYPRO package: `email-platform-stack`

A dedicated deployment package containing (source), with the prototype role that maps to each:

| Component (source) | Prototype equivalent |
|--------------------|----------------------|
| API container | `ROLE=api` |
| Dashboard container | served by the API (`public/index.html`) |
| Queue worker container | `ROLE=worker` |
| Scheduler container | inside the worker loop |
| Webhook worker container | inside the worker loop |
| PostgreSQL configuration | SQLite file |
| Redis configuration | — |
| Reverse proxy | — |
| SMTP transport configuration | `DELIVERY_PROVIDERS`, `SMTP_*`, `SES_*` env vars |
| Monitoring agent | — |
| Backup agent | — |

*"Use versioned images and signed releases. Customer upgrades should support pre-upgrade backups, database migration
checks and rollback procedures."* (`I-07`, `C-10`, WP 4.7).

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

### 7.1 Legal, compliance and operational requirements (Blueprint B §13)

*"Because you will operate an email delivery service, this is a core part of the product rather than an afterthought."*
Compliance programme (source), with owners in the register:

| Area | Required work (source) | Register / WP |
|------|------------------------|---------------|
| GDPR | Data processing agreements, retention and data subject rights | `L-03`, `L-07`, `D-07`, WP 2.14, WP 3.12 |
| Sender authentication | SPF, DKIM and DMARC | §7 rows 1–3 |
| Marketing compliance | Consent, unsubscribe and suppression management | `L-02`, WP 3.2, 3.4 |
| Abuse prevention | Anti-spam policies and complaint response | `L-01`, §5, `B-05` |
| Privacy | Clear tracking and privacy controls | WP 3.13 (tracking opt-out per domain/stream, privacy notice text), `L-09` |
| Security | Incident response and security audit programme | `L-10`, release gate "Security" (§8.8) |
| Infrastructure | Data residency and subprocessor transparency | `D-05`, `L-03` (public sub-processor list) |
| Enterprise | Security questionnaires and contractual controls | `L-08`, `B-04` |

**Gmail bulk-sender requirements (source):** SPF, DKIM and DMARC, proper alignment, TLS, valid DNS and one-click
unsubscribe for applicable marketing messages; spam complaint threshold below 0.3%.

| Requirement | Prototype |
|-------------|-----------|
| SPF, DKIM, DMARC | ✅ generated and verified (§7) |
| Proper alignment | ✅ DKIM `d=` is the customer domain; 🟡 SPF alignment depends on the return-path domain (VERP subdomain on the customer domain, `N-03`) |
| TLS | 🟡 provided by SES/relays; own MTA must enforce opportunistic TLS (WP 5.1) |
| Valid DNS (forward and reverse) | 🟡 domain checks ✅; PTR for own IPs Phase 5 (`I-04`) |
| One-click unsubscribe (RFC 8058) | ✅ on broadcasts |
| Complaint rate below 0.3% | ✅ auto-suspend above 0.3% (≥300 sends); internal target below 0.1% |

**Operational addresses and processes (source):** `abuse@` and `postmaster@` on the platform domain (`B-05`, `N-06`);
a public acceptable-use policy (`L-01`); a published security contact (`L-09`, for example `security.txt`); a
documented incident response process (`L-10`); a process for investigating complaints and compromised accounts (WP
4.5).

*"Do not automatically equate an open or click event with proof of consent or genuine human engagement."* EIP never
uses open or click events as consent records. Consent is captured explicitly (double opt-in, WP 3.4), and opens and
clicks are reported with their signal-quality caveat (§2.7).

## 8. Roadmap

Each phase lists work packages (WP). The prototype already covers some of them; the production build reimplements
them on the target stack, carrying over the prototype's tests.

### 8.1 Programme structure: six stages and the 24-week schedule (Blueprint B §11)

Source: [Blueprint B §11](./source/B-blueprint.md#11-development-roadmap). *"I recommend a six-stage development
programme, with a working production release before attempting to build every advanced feature."* Brief A's five
phases remain the work-package numbering; §8.2–8.7 arrange them by stage. Each phase maps to a stage, and the items each stage names
are all assigned to work packages:

| Stage (source) | Weeks (source) | Stage contents (source, complete) | Plan phase and WPs |
|----------------|----------------|-----------------------------------|--------------------|
| **Stage 1 — Core infrastructure** *(Foundation)* | 1–4: *Core infrastructure and API* | Repository and project structure · Tenant management · Authentication and API keys · Email sending API · PostgreSQL schema · Redis queues · First delivery provider · Domain verification and DKIM · Message logs | Phase 0 (0.1–0.11) and Phase 1 (1.1–1.7); **Redis queues pulled forward** from WP 2.1 (queue core in Stage 1, DLQ replay and fairness in Stage 2); message logs = WP 1.8 |
| **Stage 2 — Developer platform** | 5–8: *Developer experience and compatibility* | Resend-compatible API · SDK and documentation · Idempotency · Batch and scheduled email · Webhooks · Template management · Developer dashboard · API usage reporting | Phase 2 (2.1–2.14), idempotency and batch hardened from WP 1.3, templates from WP 1.4; documentation site and API usage reporting = WP 2.13 |
| **Stage 3 — Commercial email platform** | 9–12: *Campaigns, templates and billing* | Campaign management · Contacts and segmentation · Visual template builder · Marketing automation · Subscription and billing · Customer onboarding · Sending quotas and usage metering | Phase 3 (3.1–3.13); billing = WP 3.9, customer onboarding = WP 3.10, quotas and metering = WP 3.11 |
| **Stage 4 — Security and intelligence** | 13–16: *OPALAVA security integration* | OPALAVA integration · Abuse detection · Reputation monitoring · Account protection · Attachment and URL inspection · Security event management · Automated containment | Phase 4: 4.1, 4.2, 4.4–4.6, 4.10–4.14 |
| **Stage 5 — Infrastructure independence** | 17–20: *DEPLOYPRO self-hosted edition*; 21–24: *Private SMTP and advanced infrastructure* | Own SMTP cluster · Dedicated sending IP management · Provider routing · Self-hosted deployment · DEPLOYPRO integration · Inbound email · Private enterprise deployments | WP 4.3 (provider routing), 4.7 (self-hosted), 4.8, and Phase 5 (5.1–5.5) |
| **Stage 6 — Advanced capabilities** | not scheduled | AI-assisted deliverability intelligence · Intelligent routing · Advanced workflow automation · Enterprise SSO · Advanced analytics · Multi-region deployment · Enterprise SLA and compliance programme | Phase 6 (6.1–6.8, new) |

*"These are planning estimates for an initial development programme, not a guarantee of production readiness.
Security, deliverability and integration testing may extend the schedule."* The schedule's start date (week 1) is
set when Phase 0's naming and specification work packages (0.6–0.11) are done (§13). A stage ends when its release
gates (§8.8) pass, not when its weeks run out (rule 3).

Two consequences of adopting the schedule:

- **Phase 4 is split.** Its security work runs in weeks 13–16 (Stage 4). Its routing, self-hosted and customer-managed
  delivery work (WPs 4.3, 4.7, 4.8) runs in weeks 17–20 (Stage 5).
- **Ordering inside Stage 5** follows the schedule: the self-hosted edition first, then private SMTP (decision `D-18`,
  §1.3).

### 8.2 Stage 1 — Core infrastructure *(Foundation)* — weeks 1–4

Phase 0 runs first: its naming and specification work packages (0.6–0.11) are the gate for week 1 (§1.3).
Every acceptance sentence in §8.2–8.6 is split into numbered, measurable criteria in
[`ACCEPTANCE_CRITERIA.md`](./ACCEPTANCE_CRITERIA.md) (AC-1.01 onward), which also schedules the §8.8 release gates by
stage.

#### Phase 0 — Foundations (prerequisite)
**Outcome:** the team can build and deploy the target stack.

| WP | Work | Depends on |
|----|------|-----------|
| 0.1 | Monorepo tooling (Nx or Turborepo) for the Blueprint B §15 layout (§3.9): `apps/`, `packages/`, `services/`, `infrastructure/`, `integrations/`, `tests/`, `database/`, `docs/` | `D-01`, `D-02` |
| 0.2 | Provision dev/staging/prod on Hetzner via DeployPro: Postgres (EIP-owned; hosting per `D-11`), Redis, S3-compatible object storage, Loki | `C-01`, `C-05`, `I-01`–`I-03` |
| 0.3 | CI: typecheck, tests, migrations, container build, deploy to staging | `A-07` |
| 0.4 | Secret management in place; no secrets in repo or register. **Per `D-06` as revised by ADR-006:** a pluggable secret-provider interface in `packages/shared-security`; OpenBao (KV v2 + transit for envelope encryption) on a FlyttMail server on Hetzner for the managed cloud; OpenBao or an encrypted local store for self-hosted installs | `D-06`, `A-04` |
| 0.5 | Observability baseline: OpenTelemetry, Prometheus, log aggregation | `I-06`, `I-10` |
| 0.6 | **Product name settled** before implementation (closing recommendation, §1.3): brand distinct from BAUTA and OPALAVA | `D-03`, `L-06`, `B-07` |
| 0.7 | **Private repository:** `ICOFCUCAM/flyttmail` made private and restructured to the §3.9 layout (prototype moved to `prototype/`) with the engineering policy; prototype code ported per the §3.9 mapping | 0.6, `A-10`, `D-02` |
| 0.8 | **Architecture specification** in `docs/architecture/`: planes (§3.0, ADR-004), NestJS modules (§3.3), worker services and their queues, ADR-001…005 | 0.7 |
| 0.9 | **API contracts** in `packages/api-contracts/`: OpenAPI for `/v1` and `/api/resend/v1`, webhook payloads, error shapes; contract tests generated from them | 0.8, `D-10` |
| 0.10 | **Database schema** in `database/migrations/`: the §3.8.1 entities with `organization_id` everywhere, RLS policies and their pooled-connection tests | 0.8 |
| 0.11 | **Milestone acceptance criteria:** per-stage acceptance (this section) and the release-gate evidence template (§8.8) agreed before agents start implementing | 0.8 |

**Exit:** a "hello world" NestJS API and Next.js console deploy to staging from CI, and WPs 0.6–0.11 are signed off by
the product owner.

#### Phase 1 — Email API, authentication, domains, templates, delivery
**Outcome:** a functional Resend alternative.

| WP | Work | Depends on |
|----|------|-----------|
| 1.1 | Port accounts, API keys, auth, rate limits and quotas to NestJS + Postgres | 0.x |
| 1.2 | Domains: DKIM generation, DNS records, verification job (re-check every 24h) | `N-01`, `N-02` |
| 1.3 | Send API: single, batch, idempotency, validation, content screening | 1.1 |
| 1.4 | Templates with versions and preview; React Email engine | `D-04` |
| 1.5 | **Own delivery (ADR-006, pulled forward from WP 5.1–5.3):** Postfix MTA on Hetzner dedicated servers behind the `EmailTransport` interface; static IPs with PTR = HELO; TLS; IP warm-up schedule and per-provider rate limits; DSN bounce parsing on `bounces.*`; feedback loops. SES adapter only if `D-23` keeps a relay | `A-04`, `A-08`, `I-04`, `N-01`, `D-23` |
| 1.6 | First internal tenant (one group application) live on EIP | `B-03` |
| 1.7 | **Security baseline (§5.1):** TLS for every endpoint; encryption at rest for the database, backups and object storage; envelope encryption for DKIM private keys and webhook secrets; Postgres row-level security by tenant; input validation retained from the prototype | `S-09`, `I-08` |
| 1.8 | **Message logs:** per-message record with status, recipients, provider, attempts and event timeline; list and search API (prototype: `GET /v1/emails/:id`, `/v1/activity`) | 1.3 |
| 1.9 | **Redis queue core** (pulled forward from WP 2.1 per Stage 1): BullMQ send queue with retries and jitter; durable acceptance (outbox) | `I-02` |

**Acceptance:** an email sent through the API from a verified domain arrives in Gmail and Outlook inboxes with SPF, DKIM
and DMARC all `pass`. A hard bounce from SES suppresses the address within one minute. All prototype tests for these
features are ported and green.

### 8.3 Stage 2 — Developer platform — weeks 5–8

#### Phase 2 — SMTP relay, queues, retries, webhooks, logs
**Outcome:** production-grade transactional email.

| WP | Work | Depends on |
|----|------|-----------|
| 2.1 | BullMQ queues (send, webhook, scheduled, campaign fan-out); exponential backoff with jitter; dead-letter queues with replay; transactional outbox; message states and engineering requirements of §3.4; control/data plane split of §3.2 | `I-02` |
| 2.2 | Scheduled sending, reschedule and cancel | 2.1 |
| 2.3 | Signed webhooks with retries, delivery log and manual replay | 2.1 |
| 2.4 | SMTP relay on 587 (STARTTLS) and 465 (TLS) with a real certificate | `N-03`, `S-05` |
| 2.5 | Next.js console organised into the **six workspaces** of §2.1 (Sending, Templates, Audience, Automation, Analytics, Developers); email log and event timeline; search by recipient, tag, status | 0.1, `D-15` |
| 2.6 | **Transport abstraction and second provider:** implement the `EmailTransport` interface (§3.7: `send`, `verify`, `getCapabilities`, `getUsage?`) for SES and a Postmark (or other) adapter; normalise results into the event model; **stage-aware retry and failover with the duplicate rule** (fixes the prototype defect in §3.5); `delivery_uncertain` state and reconciliation | `A-03`, `S-03` |
| 2.7 | **Resend compatibility, Layer A:** `/api/resend/v1` namespace per §3.6 (send, retrieve, batch, schedule, cancel, domains, API keys, templates, webhooks, idempotency, error shapes), translating into the internal message model; formal compatibility test suite against the official SDKs | `D-10`, `L-05`, `A-09` |
| 2.8 | **Identity & Access:** organisations, users, invitations, RBAC roles (owner, admin, developer, billing, read-only), console login (built-in, or BAUTA SSO via `C-04`), MFA, audit log of user actions | `D-12` |
| 2.9 | **SDKs (Layer B):** OpenAPI spec; `@<brand>/sdk` for Node.js/TypeScript first, then Python, PHP, Go, Ruby, Java, .NET, Rust; compatibility adapter guide for official Resend SDKs | `D-10`, `D-13` |
| 2.10 | **Migration toolkit (Layer C):** key, domain, template and history import; env-var conversion; framework examples; validation and test sending | 2.7, `A-09` |
| 2.11 | **Transactional/marketing isolation (§2.2):** message streams with separate queues, worker pools, routes/IP pools, reputation tracking, quotas and containment; tracking off for authentication email | 2.1, `D-14` |
| 2.12 | **API security (§5.1):** fine-grained API scopes; optional HMAC request signing; API key expiry and rotation reminders | 2.8 |
| 2.13 | **Documentation and API usage reporting:** `apps/documentation/` (API reference from the contracts, guides, SDK docs); `api_requests` log; per-key and per-tenant usage reports in the dashboard and API | 0.9, 2.5 |
| 2.14 | **Retention policies (§3.8.3):** configurable per plan and per installation for bodies, attachments, events and logs; automatic purge jobs; extended retention as a paid add-on (§9.3) | `D-07` |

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

### 8.4 Stage 3 — Commercial email platform — weeks 9–12

#### Phase 3 — Contacts, campaigns, segmentation, automation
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
| 3.9 | **Subscription and billing:** plans as data, subscriptions, invoices, payment provider, dunning, plan changes | `B-02`, `S-07` |
| 3.10 | **Customer onboarding:** self-service signup, email verification, KYC for paid tiers and higher limits, guided domain setup, first-send checklist | `L-04`, 3.9 |
| 3.11 | **Sending quotas and usage metering:** `usage_records`, separately metered overage, plan limits aligned with §9.1 (Scale tier, projects) | `B-01`, `D-22`, 3.9 |
| 3.12 | **Data subject rights (GDPR):** per-tenant data export; deletion workflows for a contact, a recipient address and a whole tenant, propagated to backups by retention | `L-07`, 2.14 |
| 3.13 | **Privacy controls:** open/click tracking switchable per domain and stream; tracking disclosure text; no tracking on authentication email (§2.2) | `L-09` |

**Acceptance:** a 50,000-contact broadcast to a segment completes within 30 minutes, honours suppressions and
unsubscribes, and reports per-broadcast stats. A welcome sequence triggered by `POST /v1/events` sends its steps on
schedule.

### 8.5 Stage 4 — Security and intelligence — weeks 13–16

#### Phase 4 — Deliverability intelligence, multi-provider routing, OPALAVA protection: security and intelligence track
**Outcome:** advanced email infrastructure.

| WP | Work | Depends on |
|----|------|-----------|
| 4.1 | ClickHouse event pipeline; analytics by mailbox provider, domain, tag, campaign; **open/click signal quality** (machine opens and scanner clicks classified and reported separately, §2.7) | `I-05` |
| 4.2 | Google Postmaster Tools and Microsoft SNDS ingestion; DMARC aggregate (RUA) report parsing | `A-05`, `A-06`, `N-04` |
| 4.4 | **OPALAVA Email Security Intelligence (§5.2):** API protection, abuse intelligence, threat detection and response-control signals to OPALAVA; the **Email Platform Enforcement Layer** with all five actions (Allow, Rate-limit, Quarantine, Block, Alert) at message, key, domain, campaign, stream and tenant scope; OPALAVA decision API; every action scoped and authenticated, with reason code, audit trail, expiry and administrator override; no content alteration or deletion by OPALAVA (§5.5); security policy engine (`D-19`) | `C-07`–`C-09`, `D-19` |
| 4.5 | **Security event management:** abuse review console for operators; `abuse_cases` linking events and `policy_actions`; tenant risk score; controlled restoration workflow (§5.5 step 8); complaint and compromised-account investigation process (§7.1) | 4.4 |
| 4.6 | DKIM key rotation | 1.2 |
| 4.10 | **Immutable audit log (§5.1):** append-only, hash-chained record of security and administrative actions (user, key, domain, plan, enforcement, admin operations), exported to write-once storage | `I-09` |
| 4.11 | **OPALAVA detectors (§5.4):** emit the signals for all ten detectors, including the new `api_requests`, tenant-isolation, SMTP-abuse and billing-abuse events; metadata only, never content | 4.4, 2.13 |
| 4.12 | **Attachment and URL inspection (§5.6):** malware scanning, URL reputation (`C-09`), SSRF-safe fetching for remote attachments, HTML sanitisation | `C-09` |
| 4.13 | **Account protection:** account-takeover signals (new device or location, MFA changes), forced re-authentication, key-scoped suspension, customer security notifications | 2.8, 4.4 |
| 4.14 | **Performance benchmarks:** load and burst tests on each §6.2.4 size with realistic workloads; sending limits published only from these results | 2.1 |

**Acceptance:** an attacker scenario (compromised key, spam burst with phishing links) is detected and the account
suspended within 5 minutes, with no more than 1% of the burst delivered. Delivery dashboards show Gmail, Outlook and Yahoo separately.

### 8.6 Stage 5 — Infrastructure independence — weeks 17–24

Weeks 17–20 (*DEPLOYPRO self-hosted edition*) carry Phase 4's routing, self-hosted and customer-managed delivery work.
Weeks 21–24 (*Private SMTP and advanced infrastructure*) carry Phase 5. Ordering per `D-18`.

#### Weeks 17–20 — Phase 4: routing and self-hosted track
**Outcome:** provider routing, customer-managed delivery and the self-hosted edition.

| WP | Work | Depends on |
|----|------|-----------|
| 4.3 | **Transport selection engine:** a router that evaluates all eight inputs of §3.7 (customer policy, availability, message type and permitted route, domain/IP reputation, capacity and throttling, geographic/regulatory requirements, cost policy, delivery history), with an explainable decision log per message | 2.6, 4.1, 4.2, `D-14` |
| 4.7 | **Self-hosted edition v1 (§6.2.2):** single-tenant profile; the 12 provisions (installation wizard through disaster recovery); annual licence files; `email-platform-stack` package with signed, versioned images; pre-upgrade backup, migration checks and rollback; restricted deployment agent | `D-09`, `C-10`, `I-07` |
| 4.8 | **Customer-managed delivery mode:** tenants add their own provider or SMTP credentials (encrypted at rest), verified on save, routed through the same pipeline with the same suppression, abuse and event normalisation | 2.6, `S-08` |

**Acceptance:** A customer can install the self-hosted edition with DeployPro on a clean server, verify a domain and
send mail in under one hour, and upgrade it to the next release without data loss.

#### Weeks 21–24 — Phase 5 — Dedicated IPs, self-hosted SMTP clusters, inbound email, enterprise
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

### 8.7 Stage 6 — Advanced capabilities — not scheduled

#### Phase 6 — Advanced capabilities (Blueprint B Stage 6)
**Outcome:** enterprise-grade and intelligent platform. Not scheduled in the 24-week plan.

| WP | Work | Depends on |
|----|------|-----------|
| 6.1 | **AI-assisted deliverability intelligence:** anomaly detection on bounce/complaint/deferral patterns per mailbox provider; content and authentication advice per tenant | 4.1, 4.2 |
| 6.2 | **Intelligent routing:** the transport selection engine (WP 4.3) learns from delivery history and reputation, within customer policy and the duplicate rule | 4.3, 5.2 |
| 6.3 | **Advanced workflow automation:** multi-branch workflows, goals, cross-channel triggers, versioned workflows | 3.7 |
| 6.4 | **Enterprise SSO:** SAML 2.0 and OIDC, SCIM provisioning, enforced MFA | 2.8, `C-04` |
| 6.5 | **Advanced analytics:** cohort, engagement-quality and revenue attribution reports; data export to customer warehouses | 4.1 |
| 6.6 | **Multi-region deployment:** EU and other regions with data residency per tenant; regional failover | `D-05`, `D-20` |
| 6.7 | **Enterprise SLA and compliance programme:** contractual SLAs, ISO 27001 / SOC 2 readiness, sector requirements | `L-08`, `L-10`, `B-04` |
| 6.8 | Optional customer-managed encryption keys (private enterprise, §6.2.3) | 1.7, `S-09` |

### 8.8 Production validation and release gates (Blueprint B §14)

*"I would not permit the platform to become commercially available simply because the dashboard and API work. Create
a mandatory release-gate programme."* No edition is offered commercially until every gate below passes, with recorded
evidence (test output, report or signed-off check). Gates apply per release, and the first time at the end of Stage 2
for the managed-cloud API.

| Validation area | Release requirement (source) | How it is verified in this plan | Prototype evidence |
|-----------------|------------------------------|--------------------------------|--------------------|
| API correctness | All supported API contract tests pass | Contract tests generated from `packages/api-contracts` (WP 0.9) | 🟡 18 end-to-end tests |
| Compatibility | Resend compatibility test suite passes | WP 2.7 suite, SDK versions per `D-10` | ⬜ |
| Reliability | No acknowledged message loss under tested failure scenarios | Kill API/worker/Redis/Postgres mid-run; every `202`-acknowledged message is delivered or reported failed | ⬜ |
| Idempotency | Duplicate requests do not produce duplicate sends within the supported window | Concurrent duplicate-key test; documented window (24 h) | 🟡 sequential duplicates ✅; concurrent race returns 500 (§3.4) |
| Tenant isolation | Cross-tenant access tests pass | §3.8.2 tests, including pooled connections and service roles | 🟡 app-level scoping tested; no RLS |
| Authentication | API key scope and revocation tests pass | Scope matrix and revocation tests | ✅ sending-only, domain-scoped and revoked keys tested |
| Domain security | SPF, DKIM and DMARC validation | Verification tests and live checks | ✅ DKIM signature verified in tests; DNS checks mocked |
| Deliverability | Verified test-domain delivery across major providers | Seed-list sends to Gmail, Outlook, Yahoo with `pass` results (Phase 1 acceptance) | ⬜ |
| Abuse protection | Rate-limit and suspension tests pass | Rate-limit and auto-suspend tests; attacker scenario (Phase 4 acceptance) | ✅ auto-suspend and rate limits tested |
| Queue reliability | Retry and dead-letter recovery verified | Retry schedule, DLQ and replay tests (WP 2.1) | 🟡 retries tested; no DLQ |
| Backup | Successful restoration test | Restore into a clean environment, data checked | ⬜ |
| Disaster recovery | Documented and tested recovery procedures | Runbook plus a timed drill against RTO/RPO (`D-21`) | ⬜ |
| Performance | Sustained load and burst tests pass | Load tests per §6.2.4 size (WP 4.14); Phase 2 load acceptance | ⬜ |
| Security | Independent penetration test and critical findings resolved | External pentest (`B-08`) | ⬜ |
| Operations | Monitoring, alerting and incident procedures operational | Alert rules, on-call rota, incident runbook (`L-10`) | ⬜ |

**Proposed initial service objectives** (source: *"engineering targets to validate, not existing service
guarantees"*):

- API availability: 99.9%.
- Message acceptance latency: p95 below 300 ms under the agreed benchmark workload.
- No acknowledged message loss during tested worker or process failures.
- Queue recovery following temporary provider outages.
- Documented recovery time and recovery point objectives (`D-21`).
- Delivery event processing monitored separately from SMTP acceptance.

*"Remember that you can control API availability and queue reliability much more directly than you can guarantee
inbox placement. Recipient mail providers ultimately control acceptance and filtering."* No SLA offered to customers
(`B-04`) covers inbox placement.

> Note: Phase 2 acceptance sets p95 API latency below 150 ms at 100 emails/s. That is stricter than the 300 ms
> objective and stays as an internal target. The 300 ms figure is the one that may be published.

## 9. Commercial model

Source: [Blueprint B §12](./source/B-blueprint.md#12-commercial-model) (supersedes the Brief A §7 tiers). *"I recommend
a combination of SaaS subscriptions, usage-based billing, annual software licences and enterprise contracts. You should
not rely exclusively on a per-email subscription."*

### 9.1 Managed cloud pricing (proposed)

| Plan | Price | Emails / month | Includes (source) |
|------|-------|---------------:|-------------------|
| **Free** *(Developer entry)* | $0 / month | 3,000 | One project · API access · Basic templates · Delivery logs |
| **Developer** | $19 / month | 20,000 | Multiple projects · Webhooks · Scheduling · API and SMTP access · Basic analytics |
| **Business** *(Recommended commercial tier)* | $79 / month | 100,000 | Advanced templates · Campaign management · Automation · Advanced analytics · Team management · Priority support |
| **Scale** | $249 / month | 500,000 | Advanced delivery routing · Higher throughput limits · Enhanced monitoring · Advanced integrations · Priority assistance |
| **Enterprise** | Custom | Custom | Dedicated infrastructure · Custom sending capacity · Private deployment options · Enterprise security · SLA agreements · Custom support |

*"Proposed prices and email allowances. These must be validated against actual provider, infrastructure, support,
payment and abuse-management costs before launch. Excess usage should be separately metered."* (`B-01`, WP 3.11).

**Differences from the prototype's `PLANS` (`src/config.ts`), to fix in WP 3.11 once `B-01` is decided:**

| Item | Prototype | Blueprint B |
|------|-----------|-------------|
| Plan names | starter, developer, business, enterprise | Free, Developer, Business, **Scale**, Enterprise |
| Developer allowance | 50,000 / month | 20,000 / month |
| Business allowance | 250,000 / month | 100,000 / month |
| Scale | — | $249, 500,000 / month |
| Unit of the free tier | 1 domain | **One project** (the prototype has no project concept: `D-22`) |
| Automation and broadcasts | from Developer | from Business (campaign management, automation) |
| Overage | hard stop at quota | separately metered excess usage |
| Daily caps | 100 / 5,000 / 50,000 | not specified |

### 9.2 Self-hosted licensing

*"This should be a separate revenue stream."*

| Licence | Suggested annual price |
|---------|------------------------|
| Self-hosted Starter | $499/year |
| Self-hosted Professional | $1,499/year |
| Self-hosted Business | $3,499/year |
| Enterprise Private | Custom |

Potential licence inclusions (source): software updates · security patches · deployment automation · documentation ·
backup and restoration tools · technical support based on tier. *"Customers should pay separately for their server
infrastructure and any external email delivery services."* The entitlement differences between the three paid tiers
(volume, domains, features, support level) are not specified yet (`D-09`, `B-06`).

### 9.3 Additional revenue

Chargeable add-ons (source): dedicated IP addresses · additional sending capacity · premium analytics · advanced
security modules · inbound email processing · extended retention · premium automation · managed migration · private
installation and support.

**Pricing principle (source):** *"Avoid charging customers simply to access basic security features such as
authentication, abuse protection and unsubscribe handling."* Feature gating (`requireFeature`) must never gate SPF/DKIM/
DMARC, API key scopes, abuse protection, suppression or unsubscribe handling. The prototype complies ✅.

### 9.4 Unit economics to confirm

SES costs USD 0.10 per 1,000 emails plus data transfer (`B-01`; confirm current pricing). A full Developer plan
(20,000 emails) therefore costs about USD 2 in delivery, and a full Scale plan (500,000) about USD 50, before
infrastructure, support, payment fees and abuse handling.

## 10. Prototype reference (what exists today)

- **Run it:** see [`prototype/README.md`](../prototype/README.md). `npm test` runs 18 end-to-end tests covering auth, domains, sending,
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
| The 24-week schedule (§8.1) is optimistic for this scope | Pressure to ship before gates pass | Stages end on release gates (§8.8), not dates; Stage 6 unscheduled; re-plan after Stage 1 with measured velocity |
| Free and low tiers priced below real cost, or abused | Losses; reputation damage | Validate §9.1 against costs (`B-01`); KYC for paid tiers (`L-04`); metered overage; abuse thresholds |
| OPALAVA or BAUTA unavailable | Sending stops if wired as a hard dependency | Availability rule (§4.1); local enforcement fallback (`D-19`); no live call on the persistence path |
| Deployment agent compromise on a customer server | Customer data or credentials exposed | Restricted agent with signed instructions and no content access (§6.2.2, `C-10`) |

## 12. Open decisions

Tracked as `D-*` rows in the register.

**Decided on 2026-12-18:**

- **`D-03` Product name: FlyttMail** (replaces NkongMail, chosen earlier the same day). Still needed before public
  use: trademark clearance (`L-06`) and the company-name and domain checks (`B-07`). Because the name sits next to
  FlyttGo, the brand guidelines must keep FlyttMail visibly a separate product and business unit (ADR-002).
- **`D-01` Baseline frozen:** all 16 rows of ADR-005 (§6.0).
- **`D-02` Repository:** the existing `ICOFCUCAM/flyttmail` becomes the product repository, **made private** and
  restructured into the §3.9 monorepo layout, with the prototype moved to `prototype/` (replaces the earlier choice
  of a new repository).
- **`D-18` Stage 5 ordering:** self-hosted edition first (weeks 17–20), then own SMTP (weeks 21–24).

- **`D-10` Resend compatibility scope:** the official **Node.js SDK, major version 6** (`resend` 6.48.0 current on
  npm on 2026-12-18) is certified for the Stage 2 launch; then Python, then PHP and the others, one per release.
- **`D-06` Secret store (revised the same day by ADR-006):** **OpenBao** on a FlyttMail server on Hetzner, behind a
  pluggable provider; self-hosted installs use OpenBao or an encrypted local store. Replaces AWS KMS + Secrets Manager.
- **ADR-006 Own infrastructure:** Hetzner hosting and own sending (Postfix) from Stage 1 (§6.0.1).
- **`D-05` Region and residency (location revised by ADR-006):** Hetzner EU, **Helsinki proposed** as primary and a
  German location for backups/DR (replaces `eu-north-1`). **EU/EEA only:** mail content, recipient data, logs, backups and the disaster-recovery copy
  stay in EU/EEA regions; a sub-processor outside the EU/EEA needs PO approval (input to the DPA, `L-03`).

**Still open, most blocking first:**

0. **`A-04` Hetzner account** and **`A-08` port 25 unblock / dedicated MTA servers**: now the first blockers of
   Stage 1 (ADR-006). Also confirm the Helsinki location (`D-05`) and decide `D-23` (keep a fallback relay during
   IP warm-up?).
1. **`A-10` Make `ICOFCUCAM/flyttmail` private.** It is **public** today, so the prototype and this plan (pricing,
   strategy, security design) are readable by anyone, which conflicts with the frozen "proprietary, closed-source"
   baseline. GitHub: Settings → General → Danger Zone → Change visibility. Unblocks WP 0.7.
2. **`L-06` / `B-07` Trademark, company-name and domain checks for FlyttMail** (closes `D-03` and WP 0.6).
3. **`A-07` CI access**, **`C-05` DEPLOYPRO manifest documentation** and **`A-01` the AWS account** (now needed in
   Phase 0 for secrets as well as SES) (Phase 0).
4. **`D-11` Database hosting:** Blueprint B §10 settles that EIP owns its Postgres and storage. Open: does the
   managed-cloud database run on BAUTA-operated infrastructure or separately?
5. **`D-19` Security policy engine:** which enforcement actions run automatically and which need human approval;
   behaviour while OPALAVA is unavailable.
6. **`D-09` / `B-06` Self-hosted licences:** prices proposed ($499 / $1,499 / $3,499 per year, Enterprise Private
   custom); the entitlements per tier are still undefined.
7. **`C-01` BAUTA:** where it lives. No Supabase project named BAUTA is visible; an *Opalava* project exists
   (inactive).

## 13. Pending input from the product owner

Brief A has been received in full (§1–9). Blueprint B has been received in full (§1–19 and the closing
recommendation).
Additions still expected:

- [ ] **Blueprint B §8.2: the rest of the tenant-isolation code block** (the screenshot ends after `key_hash` in
      `api_keys`)
- [ ] Start date for week 1 of the §8.1 schedule
- [ ] Which group applications become the first internal tenants and their monthly volume (now including Arbeida)
- [ ] Self-hosted licence entitlements per tier (§9.2)
- [ ] Answers to the open decisions (§12)

## 14. Change log

| Date | Change |
|------|--------|
| 2026-12-18 | v3.5: WP 1.9 started ahead of Redis hosting (`I-02`), with the delivery part of WP 1.5: the outbox relay and scheduler (`services/scheduler`) publish committed sends to one BullMQ queue per stream and promote due scheduled mail and retries from PostgreSQL rows, so a lost Redis loses nothing (architecture DD-11); the delivery worker (`services/delivery-worker`) claims, builds, signs twice and hands the message to the SMTP relay, and records per-recipient outcomes, hard-bounce suppressions, jittered retries and dead letters. The §3.5 duplicate rule is enforced and tested at every SMTP stage, with and without PIPELINING: fail over only before the body; after it, `delivery_uncertain`, never resent; a worker that stops mid-send is swept to `delivery_uncertain`. Warm-up, per-provider limits and IP pools are not yet ported to the new worker, so production volume from own IPs still goes through the prototype path until they are. WPs 2.1 and 2.2 in progress. |
| 2026-12-18 | v3.6: warm-up ported to the new stack (WP 1.5, with the dedicated-IP part of WP 5.4): `packages/warmup` keeps the prototype's rules (daily limit per IP pool and per mailbox provider that grows only on clean, fully used days; broadcasts capped at a share; dedicated pools only for their organization) on PostgreSQL rows locked per pool and group (architecture DD-13). The delivery worker reserves room before sending, sends through the pool's IP with the `X-Flyttmail-Pool` header, overflows to a relay or holds until the next UTC day, and refuses to start in production against the own MTA without warm-up settings. This replaces the v3.5 statement that own-IP volume goes through the prototype path: the new worker may send it once deployed. |
| 2026-12-29 | v3.14: brand applied to the prototype's homepage and console: direction A (Fjord) as the light theme, direction B (Signal) as the dark theme, with a theme switch, self-hosted fonts and a new logo mark; the console's layout faults fixed (Domains wider than the screen, no phone layout, the one-bar chart, file paths shown as delivery detail, raw event names and dates, the dead Cancel button). Nine template starters in the three directions (Fjord, Signal, Letterpress, the former direction C, renamed so it does not share a name with an existing email company) for welcome, receipt and password-reset emails. The public-name checks L-06 and B-07 still apply. |
| 2026-12-29 | v3.13: white label for self-hosted installations: one setting, `HEADER_PREFIX`, names the platform's own headers on outgoing mail (`X-<prefix>-Id`, `X-<prefix>-Pool`, and the `Feedback-ID` sender, or `FEEDBACK_ID_SENDER`) in the delivery worker, the inbound worker, the API's header check and the MTA. FlyttMail's names stay recognised and reserved. Together with `HELO_HOSTNAME`, `PLATFORM_DKIM_DOMAIN`, `SPF_INCLUDE` and `BOUNCE_MX_HOST`, no FlyttMail name has to appear in a self-hosted installation's mail. |
| 2026-12-18 | v3.12: a public homepage for the prototype (`prototype/public/home.html` at `/`; the console moves to `/console`): product, how it works, developer examples, cloud and self-hosted editions (self-hosted marked as coming), the proposed §9.1 prices marked as proposed, security, and early access. No testimonials, customer logos or invented figures. The brand is still subject to `L-06` and `B-07` before public use. |
| 2026-12-18 | v3.11: message logs on the new stack (WP 1.8) with API contract v1.2, approved by the product owner: customers search their emails by recipient, sender, tag, subject and time; each email shows every delivery attempt with the provider and each recipient's answer; and one activity feed lists every email's events, newest first. The feed is at `/v1/activity` (the prototype's path; `/v1/events` is product-event ingestion). Migration 0008 stores each recipient's answer with the attempt. A log view in the new dashboard is still to come. |
| 2026-12-18 | v3.10: sending domains on the new stack (WP 1.2): customers add a domain through `/v1/domains` and get a DKIM key (private key in the secret store) and the records to publish; the check is strict, runs on request and every 24 hours, keeps a verified domain sending through a DNS outage, and stops sending (and fails queued mail) when a verified domain's records are removed (§5.3 `domain.dns_changed`). Domain checks are announced to webhooks. Deletion keeps message history (architecture DD-16). |
| 2026-12-18 | v3.9: API contract v1.1 approved by the product owner: customers can replay one webhook delivery (`POST /v1/webhooks/{id}/deliveries/{delivery_id}/replay`), built with WP 2.3. Additive to v1.0 (CD-08). |
| 2026-12-18 | v3.8: signed webhooks on the new stack (WP 2.3): endpoints through `/v1/webhooks` (secrets written to the secret store and shown once, 24-hour rotation overlap, proposed), deliveries created by the database in each event's transaction and sent by `services/webhook-worker` signed with Standard Webhooks (contract CD-04, CD-05), retried for about 27 hours with jitter, guarded against requests into private networks, and kept as the delivery log; replay is an operator route until a customer replay operation is approved for contract v1.1. Deliveries are PostgreSQL rows, not jobs on the `webhooks` queue (architecture DD-15). |
| 2026-12-18 | v3.7: bounce and complaint ingestion on the new stack (WP 1.5): `services/inbound-worker` receives what the own MTA pipes (DSNs, ARF complaints) and records `delivered`, `bounced`, `delivery_delayed` and `complained` only on that evidence (§3.4 state table), with suppressions for hard bounces and complaints, and resolves `delivery_uncertain` messages when the MTA reports on them (architecture DD-14). The MTA accepts the new stack's message ids. With warm-up (v3.6), the own-MTA path no longer depends on the prototype; SES feedback waits on `D-23`. |
| 2026-12-18 | v3.4: WP 1.3 started: the send API on NestJS + PostgreSQL. A send is validated, its domain and template resolved, its content screened, its body written to the content store, and then message, recipients, attachments, events, outbox row and quota are committed in one transaction before the `202`. Batches are all-or-nothing. Idempotency keys last 24 hours and hold under concurrency (AC-1.08); they live in their own table (architecture DD-09) because a batch is one key for many messages. Scheduled emails can be rescheduled or canceled until a worker claims them; canceling on the day of acceptance gives the quota back. Delivery itself is the workers' (WPs 1.5, 1.9). Plan features (`scheduling` on paid plans) are proposed until `B-01`. |
| 2026-12-18 | v3.3: WP 1.1 started: the NestJS + PostgreSQL API in `apps/api/` (NestJS 12 on Fastify). Accounts, API keys, Bearer authentication by key hash, scopes, organization suspend and close, per-key rate limits from the plan, and daily and monthly quotas that hold under concurrent sends. Tenant isolation is enforced by row-level security on every request. Proposed plan limits (daily emails, requests per second, domains) in migration `0002` wait on `B-01`. The contract now documents `429 rate_limited` on every authenticated operation, not only sends: an additive correction, since every request is rate-limited. Rate limits are per process until Redis (WP 1.9). Not deployed yet: staging runs the prototype until PostgreSQL hosting (`I-01`). |
| 2026-12-18 | v3.2: Dedicated IPs (part of WP 5.4, ahead of Stage 5). An operator can dedicate an IP pool to an account on a plan with `dedicated_ip`. That account sends only from its own pools and no other account uses them; a full dedicated pool waits or overflows rather than spilling into the shared pools. Guarded: plan check, one owner per pool, the last shared pool stays shared, and no plan downgrade while assigned. The NestJS port carries `ip_pool_accounts`. |
| 2026-12-18 | v3.1: CI on GitHub Actions for every push and pull request (WP 0.3). All tests and type checks run against PostgreSQL 16 and OpenBao, and the run fails if any test is skipped, so AC-1.06 tenant isolation now has CI evidence. The mail-server end-to-end test and the staging image build run too. Deploy from CI waits on a DEPLOYPRO token (`A-07`). |
| 2026-12-18 | v3.0: Per-IP warm-up pools. Each sending IP has its own limits, including the Gmail/Microsoft/Yahoo ones, and is judged only on the mail it sent. The worker picks the pool with the most room; the MTA sends from that IP through a Postfix transport per IP, chosen by the `X-Flyttmail-Pool` header and removed before delivery. An unknown pool is deferred, never sent from another IP. The NestJS port also carries `emails.ip_pool`. Dedicated IPs for one customer stay in Stage 5. |
| 2026-12-18 | v2.9: Gmail, Microsoft and Yahoo each get their own warm-up limit besides the total: half the schedule each, judged on their own bounces and complaints. Business domains on Google Workspace or Microsoft 365 are recognised by MX lookup, cached in `mailbox_providers`. The NestJS port also carries that table to Postgres. |
| 2026-12-18 | v2.8: platform sending domain decided: `mail.flyttmail.com`, with MTA host `mta1.mail.flyttmail.com` and SPF include `_spf.mail.flyttmail.com`. Every record to publish is in [docs/dns/mail.flyttmail.com.md](./dns/mail.flyttmail.com.md). Staging signs with selector `stg1`; production uses `fm1` from OpenBao. Needs `flyttmail.com` registered (`B-07`). |
| 2026-12-18 | v2.7: every message gets a second DKIM signature with FlyttMail's own domain, after the customer's (which DMARC still aligns with). One registration with Yahoo's Complaint Feedback Loop and Gmail Postmaster Tools now covers all customers. The key is generated by `dkim-keygen` and kept in OpenBao. New secrets `S-10` (that key) and `S-11` (MTA submission password and feedback URL). |
| 2026-12-18 | v2.6: complaint handling (WP 1.5). Feedback-loop reports (ARF) sent to `fbl@<MTA host>` become `email.complained` events and suppressions; these also feed the existing 0.3 % account suspension and the warm-up limit. Every message carries a DKIM-signed `Feedback-ID` for Gmail Postmaster Tools. Open: Yahoo's feedback loop needs a second DKIM signature with FlyttMail's own domain. |
| 2026-12-18 | v2.5: IP warm-up limits in the workers (WP 1.5). Mail from FlyttMail's own IPs shares one daily limit, which grows only on clean, fully used days and holds or halves on high bounce or complaint rates. Broadcasts may use half of it at most. Over the limit, mail goes to the fallback relay (`D-23`) or waits a day. Production refuses own IPs without it. The NestJS port must carry the `warmup_days` table into the Postgres schema. |
| 2026-12-18 | v2.4: WP 1.5 (own delivery) in progress: `infrastructure/mta` provisions a Postfix host on a Hetzner dedicated server, and bounces and delivery reports (DSNs) return to the API through `POST /feedback/mta/:token`. Tested end to end with a real Postfix (20/20, DKIM intact). The production host waits for `A-04`, `A-08`, `I-04` and `N-01`. |
| 2026-12-18 | v2.3: staging slice of WP 0.2 live on DEPLOYPRO (`flyttmail-staging.deploypro.us`): the prototype from `prototype/Dockerfile`, SQLite on a persistent volume, delivery set to `log` so nothing is sent from DEPLOYPRO's IP. The MTA stays on its own Hetzner dedicated server (ADR-006). `C-05` in progress. |
| 2026-12-18 | v2.2: WP 0.4 code done: `packages/shared-security` with the secret-provider interface, `OpenBaoProvider` and `LocalSecretStore`, and a repository secret scan; 27/27 tests, the OpenBao ones against a real OpenBao 2.7.4 server. WP 0.4 text updated to ADR-006 (no AWS). Production OpenBao waits for `A-04`. |
| 2026-12-18 | v2.1: **ADR-006** (§6.0.1) accepted: FlyttMail runs on its own Hetzner servers and sends mail itself from Stage 1 (Postfix on dedicated servers), superseding the ADR-005 rows *Initial delivery* and *SMTP infrastructure*. `D-06` revised to OpenBao on Hetzner (no AWS); `D-05` location revised to Hetzner EU (Helsinki proposed), EU/EEA-only residency unchanged. WP 1.5 now builds own delivery (MTA, warm-up, DSN bounces); `A-04`/`A-08`/`I-04` move to Stage 1; `A-01`/`A-02` only if new item `D-23` keeps a fallback relay. Risks recorded: Hetzner port 25 policy, zero IP reputation. |
| 2026-12-18 | v2.0: `D-05` decided: `eu-north-1` (Stockholm) for every managed-cloud data service, with EU/EEA-only residency including backups and DR; sub-processors outside the EU/EEA need PO approval. WP 0.4 now waits only on `A-01`. |
| 2026-12-18 | v1.9: API contracts v1.0 and contract decisions CD-01–CD-08 approved by the product owner; WP 0.9 Done. |
| 2026-12-18 | v1.8: WP 0.9 drafted. API contracts v1.0 (draft) in `packages/api-contracts/`: native `/v1` (35 operations, the 13 message states of §3.4, `202 accepted`) and `/api/resend/v1` (29 operations covering every §3.6 Layer A capability). Both surfaces sign webhooks with Standard Webhooks, the scheme the Resend SDK verifies. The documents hold webhook payloads and error shapes; contract decisions CD-01–CD-08 await PO approval. The 487 generated contract tests pass, including the official Resend Node.js SDK 6.48.0 run unchanged against a contract-generated mock. They do not replace the reference run against Resend in WP 2.7 (`A-09`). The package README lists the prototype's differences from the contract, found by reading the code. |
| 2026-12-18 | v1.7: `D-10` decided (Resend Node.js SDK 6.x first, then Python, then the others); `D-06` decided (AWS KMS + Secrets Manager behind a pluggable provider; OpenBao or encrypted local store for self-hosted). WP 0.4 now also depends on `A-01` and `D-05`. |
| 2026-12-18 | v1.6: product owner approved the architecture specification (WP 0.8) and the acceptance criteria with BW-1 (WP 0.11). |
| 2026-12-18 | v1.5: WP 0.11 drafted: [`ACCEPTANCE_CRITERIA.md`](./ACCEPTANCE_CRITERIA.md) with measurable criteria per stage, the release-gate schedule, a proposed benchmark workload (BW-1) and the evidence template in `evidence/`. Awaiting product-owner approval. |
| 2026-12-18 | v1.4: WP 0.10 Done: PostgreSQL schema for all 15 §3.8 areas with forced RLS, composite tenant foreign keys, four database roles, migration runner and a 13-test isolation suite (pooled connections, service role, fail-closed, idempotency race) passing on PostgreSQL 16. WP 0.8: architecture specification v0.1 written for review. |
| 2026-12-18 | v1.3: repository restructured to the §3.9 layout: prototype moved to `prototype/` (18/18 tests pass there), placeholder READMEs for every folder, npm workspaces + Turborepo, local `docker-compose.yml`. WP 0.1 Done; WP 0.7 in progress (making the repository private is pending, `A-10`). |
| 2026-12-18 | v1.2: brand changed to **FlyttMail** (replaces NkongMail); `D-02` changed to use the existing `ICOFCUCAM/flyttmail` as the product repository, made private and restructured (replaces the new-repository choice). Found that the repository is public; `A-10` is now "make it private". |
| 2026-12-18 | v1.1: product-owner decisions recorded. `D-03` brand **NkongMail** (pending `L-06`, `B-07`); `D-01` ADR-005 baseline frozen; `D-02` new private repository (proposed `ICOFCUCAM/nkongmail`); `D-18` self-hosted edition before own SMTP. §12 rewritten into decided and open lists. |
| 2026-12-17 | v1.0: implementation outline rearranged by Blueprint B stage. §8.1 programme structure (was 8.0); §8.2–8.7 hold Stages 1–6 with the phases' work packages in numeric order; Phase 4 split into its security track (Stage 4, §8.5) and its routing and self-hosted track (Stage 5, weeks 17–20, §8.6), with the acceptance criteria split to match; release gates renumbered to §8.8. No work-package text changed. New [Implementation Register](./IMPLEMENTATION_REGISTER.md) tracks all 73 work packages; How-to step 4 added. |
| 2026-12-17 | v0.9: Blueprint B §7.3–19 and its closing recommendation added verbatim to `source/` (Blueprint B is now complete) and integrated. New: §1.3 recommended sequence, ordering conflict and "name first" step; §3.8 data architecture (15 entity areas mapped to the prototype schema, tenant isolation with RLS and pooled-connection tests, storage strategy, retention); §3.9 repository structure with a port map and the engineering policy (also How-to rule 3); §4.1 group structure (WANKONG, Arbeida) and the availability rule; §5.4 ten detectors, §5.5 enforcement flow (gap: the prototype suspends accounts, not keys, with no expiry), §5.6 sixteen controls, GDPR, and the content-out-of-telemetry rule (prototype complies); §6 stack table per §10 with the BAUTA decision; §6.0 ADR-005 baseline to freeze; §6.2 deployment editions, self-hosted provisions, restricted deployment agent, sizing and `email-platform-stack`; §7.1 compliance programme and Gmail requirements; §8.1 six stages and the 24-week schedule mapped to phases; Phase 6; §8.8 release gates and service objectives; §9 rewritten to the Blueprint B pricing with a diff against `src/config.ts`, self-hosted licences, add-ons; §15 references. WPs 0.6–0.11, 1.8, 1.9, 2.13, 2.14, 3.9–3.13, 4.11–4.14, 6.1–6.8 added; 0.1, 0.2, 4.4, 4.5, 4.7 expanded. Register: `D-18`–`D-22`, `A-10`, `I-10`, `N-06`, `C-11`, `L-07`–`L-10`, `B-08` added; `D-01`, `D-02`, `D-03`, `D-07`, `D-09`, `D-11`, `I-01`, `I-03`, `C-01`–`C-04`, `C-10`, `B-01`, `B-03`, `B-05`, `B-06` updated. |
| 2026-12-17 | v0.8: Blueprint B §6–7.2 added verbatim to `source/` and integrated. New §2.1–2.7: the six console workspaces, transactional email (with the stream-isolation design), Template Studio (visual and developer builders), campaign management, automation engine (examples expressed as workflows), inbound email (separate pipeline and boundary), analytics (with the opens/clicks signal caveat). Each source item has a status and a work package. §5 restructured: 5.1 security responsibility model (nine layers checked against the prototype), 5.2 OPALAVA Email Security Intelligence with the five-action enforcement layer, 5.3 threat controls. Recorded prototype gaps: no transactional/marketing isolation; DKIM keys and webhook secrets in plain text; mutable audit records. WPs 1.7, 2.11, 2.12, 3.6–3.8, 4.10 added; WPs 2.5, 3.5, 4.1, 4.4, 5.3 expanded; register `D-15`–`D-17`, `S-09`, `I-08`, `I-09`. |
| 2026-12-17 | v0.7: Blueprint B §5 added verbatim to `source/` and folded in as §3.7: the transport abstraction, the provider architecture diagram (SES, Postmark/others, own SMTP cluster, customer SMTP), the `EmailTransport` interface compared with the prototype, the eight router inputs, a stage-by-stage table for the duplicate rule, the three delivery modes, and the 11 Postfix MTA capabilities. Recorded a prototype defect that breaks the duplicate rule (§3.5). WPs 2.6, 4.3, 5.1 and 5.2 rewritten, WP 4.8 added, Phase 2 fault-injection acceptance added; register `D-14`, `S-08`; the stack row now says Postfix initially. |
| 2026-12-17 | v0.6: correction after product-owner feedback ("stop summarising and leaving behind important details"). Both source documents are now kept verbatim in `docs/source/` as the authoritative record; the plan links to them. Fixed the §3.4 lifecycle: "Update analytics" and "Send webhook" are parallel branches after "Record delivery events", not sequential steps. Added the omitted developer-migration example, its "illustrative SDK design" note and the "no redesign" advantage to §3.6. Input rule 1 now requires verbatim transcription before folding. |
| 2026-12-17 | v0.5: Blueprint B §3.2–4 added: ADR-004 control/data plane separation (§3.2), NestJS modular monolith with 17 named modules mapped to prototype code (§3.3), message lifecycle, state definitions and engineering requirements with a prototype gap check (§3.4: idempotency race, no jitter, no DLQ replay), Resend compatibility in three layers (§3.6) with `/api/resend/v1`, eight SDKs and a migration toolkit; WP 2.1/2.7/2.9 revised, WP 2.10 added; register `A-09`, `D-13`. |
| 2026-12-17 | v0.4: Blueprint B §3.1 added: three-plane target architecture (control, data and processing, delivery and intelligence) replacing the earlier diagram (§3.0), mapped to systems, prototype and gaps; new WP 2.8 Identity & Access (users, RBAC) and WP 2.9 SDKs; decision `D-12`. |
| 2026-12-17 | v0.3: Blueprint B §1–2 added: internal designation EIP with brand left open, positioning and identity, two markets with the named internal tenants, ADR-002 (four product decisions), independence principle with standalone defaults (§4), the 12 functional systems mapped to prototype modules (§3.1), ADR-003 modular monolith with extraction criteria, Inbound Email Engine row, new decisions `D-11`, `L-06`, `B-07`. |
| 2026-12-17 | v0.2: brief §8–9 added: three operating models (§1.1), Resend-compatible API mode (WP 2.7), ADR-001 "Option A first, then Option B" with migration gates (§1.2), operating-model requirements (§6.1), self-hosted edition (WP 4.7), private enterprise and gradual migration (WP 5.4–5.5), new risks and decisions. |
| 2026-12-17 | v0.1: plan created from the product brief (capabilities, architecture, ecosystem roles, OPALAVA controls, stack, deliverability, five-phase roadmap, tiers) and the prototype's status. |

## 15. Reference documentation (Blueprint B §19)

Primary technical references for implementation:

| Reference | Use |
|-----------|-----|
| [Resend API documentation](https://resend.com/docs/api-reference/introduction) | Compatibility target (WP 2.7) |
| [Amazon SES developer documentation](https://docs.aws.amazon.com/ses/latest/dg/Welcome.html) | Initial delivery provider (WP 1.5) |
| [Amazon SES deliverability](https://docs.aws.amazon.com/ses/latest/dg/send-email-concepts-deliverability.html) | Sender reputation (§7) |
| [Google email sender guidelines](https://support.google.com/mail/answer/81126) | Deliverability compliance (§7.1) |
| [Postfix documentation](https://www.postfix.org/documentation.html) | Self-managed SMTP infrastructure (WP 5.1) |
