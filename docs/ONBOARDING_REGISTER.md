# Email Infrastructure Platform (EIP) — Onboarding Register

Everything the [Execution Plan](./EXECUTION_PLAN.md) needs before its work packages can run: decisions, accounts,
credentials, infrastructure, DNS, integration contracts, legal and business inputs.

## Rules

- **Never write a secret in this file** (passwords, API keys, private keys, tokens). Store secrets in the secret store
  chosen in `D-06`. Here, record only *that* the secret exists and *where* it is stored, for example
  "in vault: `flyttmail/prod/ses-smtp`".
- **Status values:** `Open` (nobody has started) · `In progress` · `Waiting` (on a third party, such as AWS
  approval) · `Ready` (usable by the plan) · `N/A`.
- **Owner:** the person who will provide or decide the item. `PO` = product owner. `Claude` = can be done in a coding
  session once its own dependencies are ready.
- **Needed by** is the first plan phase (§8) that is blocked without the item.
- When an item moves to `Ready`, fill in **Notes / where** and the date.

## Summary

| Category | Items | Ready |
|----------|------:|------:|
| D — Decisions | 17 | 0 |
| A — Accounts and access | 9 | 0 |
| S — Secrets and credentials | 9 | 0 |
| I — Infrastructure | 9 | 0 |
| N — DNS and domains | 5 | 0 |
| C — Ecosystem integration contracts | 10 | 0 |
| L — Legal and compliance | 6 | 0 |
| B — Business and commercial | 7 | 0 |

---

## D — Decisions

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| D-01 | Confirm target stack (NestJS, Next.js, Postgres via BAUTA, Redis + BullMQ, React Email, ClickHouse later), or keep the prototype stack for Phase 1 | Decides whether Phase 1 is a port or a continuation | Phase 0 | PO | Open | Blueprint B §3.3 recommends a NestJS modular monolith for the first production release (plan §3.3) |
| D-02 | Repository layout: monorepo in `flyttmail` (apps + packages), or separate repos | CI, deploys, code sharing | Phase 0 | PO | Open | |
| D-03 | Final brand name, then public domains (website, `api.`, console, docs) | DNS, TLS, SPF include host, emails to customers | Phase 1 (commercial) | PO | Open | Kept open until `L-06` and `B-07` clear; internal designation "EIP"; proposed tagline "The communication infrastructure for modern software" |
| D-04 | Template engines: React Email plus variable templates? Visual builder: build or license? | Template Studio scope | Phase 1 | PO | Open | |
| D-05 | Data residency and SES region (for example `eu-north-1` Stockholm or `eu-central-1`) | Where mail content and logs are processed; GDPR | Phase 1 | PO | Open | |
| D-06 | Secret store (for example DeployPro secrets, Vault, Doppler, cloud KMS) | Where every `S-*` item lives | Phase 0 | PO | Open | |
| D-07 | Data retention: how long to keep email bodies, events and logs per plan | Storage cost, GDPR | Phase 2 | PO | Open | Suggest 30 days of content, 13 months of events |
| D-08 | Launch order: which group applications move to EIP first | Phase 1 internal tenant | Phase 1 | PO | Open | See `B-03` |
| D-09 | Self-hosted edition: licensing model (annual per installation, volume tiers, perpetual plus support?), enforcement (signed offline licence file), release timing | Self-hosted operating model (WP 4.7) | Phase 4 | PO | Open | Plan §6.1 |
| D-11 | Database boundary: EIP owns its own Postgres (recommended by the independence principle). Is it hosted on BAUTA infrastructure for the managed cloud, or provisioned separately? | Independence of the business unit; self-hosted editions | Phase 0 | PO | Open | Replaces the earlier "Postgres through BAUTA" assumption |
| D-12 | RBAC role model and console login: roles (proposed: owner, admin, developer, billing, read-only); built-in login with MFA, BAUTA SSO, or both | Identity & Access (WP 2.8) | Phase 2 | PO | Open | |
| D-10 | Resend compatibility scope: which official Resend SDKs and version ranges the compatibility suite certifies | WP 2.7 | Phase 2 | PO | Open | Endpoint list fixed by Blueprint B §4 (plan §3.6); recommended first: the Node.js SDK |
| D-15 | Console navigation: do campaigns (broadcasts) live under the **Audience** or the **Automation** workspace? (Blueprint B §6 lists six workspaces but does not place campaigns) | Next.js console (WP 2.5) | Phase 2 | PO | Open | Plan §2.1 |
| D-16 | "Preview across email clients" (Blueprint B §6.2): build our own rendering farm, or license an inbox-preview API (for example Litmus or Email on Acid) | Template Studio (WP 3.8) | Phase 3 | PO | Open | Licensing is faster; building avoids per-preview cost |
| D-17 | Support-ticket targets for inbound email (Blueprint B §6.5): which helpdesk systems to connect first (for example Zendesk, Freshdesk, Jira Service Management, or a group product) | Inbound Email Engine (WP 5.3) | Phase 5 | PO | Open | |
| D-14 | Default delivery policies: message types (transactional, marketing, system) and the routes permitted for each; default transport order; cost policies offered to tenants (cheapest, balanced, best deliverability); geographic/regulatory rules | Transport selection engine (WP 4.3), plan §3.7 | Phase 4 | PO | Open | Recommended: keep marketing off the transactional SES pool from day one |
| D-13 | Order and staffing of EIP's own SDKs (Node.js/TypeScript, Python, PHP, Go, Ruby, Java, .NET, Rust) and the npm scope/package names once the brand is chosen | WP 2.9 | Phase 2 | PO | Open | Package names depend on `D-03` |

## A — Accounts and access

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| A-01 | AWS account (organisation account for EIP) with billing set up | Amazon SES as initial delivery | Phase 1 | PO | Open | |
| A-02 | SES production access (out of the sandbox) in the chosen region, with a sending-quota increase request | The sandbox only sends to verified addresses | Phase 1 | PO | Open | AWS review takes about 1 business day; it asks how bounces and complaints are handled (answer: plan §5 and §7) |
| A-03 | Second provider account; Blueprint B §5 names **Postmark** ("Postmark / other providers": alternative provider integration) | Transport abstraction and failover (WP 2.6) | Phase 2 | PO | Open | Alternatives: Mailgun, a second SES region |
| A-04 | Hetzner account (projects for staging and production) | Infrastructure | Phase 0 | PO | Open | |
| A-05 | Google Postmaster Tools, with the platform's sending domains verified | Gmail reputation monitoring | Phase 4 | PO | Open | |
| A-06 | Microsoft SNDS and JMRP enrolment (once own IPs exist) | Outlook reputation and complaints | Phase 4/5 | PO | Open | |
| A-07 | GitHub access for CI/CD (Actions secrets, environments), plus DeployPro access | Build and deploy pipeline | Phase 0 | PO | Open | Repo: `icofcucam/flyttmail` |
| A-09 | A Resend account (test plan is enough) with a verified test domain | Reference side of the compatibility test suite (record real Resend behaviour); testing the migration toolkit | Phase 2 | PO | Open | Test use only; key stored per `D-06` |
| A-08 | Hetzner port 25 egress unblock request for MTA servers | Own SMTP delivery | Phase 5 | PO | Open | Blocked by default on new cloud servers; request early |

## S — Secrets and credentials

*Record only the storage location, never the value.*

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| S-01 | SES SMTP credentials (`SES_SMTP_USER` / `SES_SMTP_PASS`) or an IAM role for the SES API | SES adapter | Phase 1 | PO | Open | |
| S-02 | `SIGNING_SECRET` (random, ≥32 bytes) | Signs tracking links, unsubscribe links and the SES feedback URL | Phase 1 | Claude | Open | Generated at deploy time |
| S-03 | Fallback relay credentials (`SMTP_HOST`/`USER`/`PASS`) | Failover chain | Phase 2 | PO | Open | |
| S-04 | `ADMIN_TOKEN` for the operator API (later replaced by BAUTA SSO) | Tenant provisioning, suspension review | Phase 1 | Claude | Open | |
| S-05 | TLS certificates for the SMTP relay hostname (or ACME automation) | SMTP relay on 587/465 | Phase 2 | Claude | Open | |
| S-06 | `OPALAVA_SECRET` shared with OPALAVA | Signs the security event stream | Phase 4 | PO + OPALAVA | Open | |
| S-07 | Billing provider API keys | Paid plans | Phase 3 | PO | Open | See `B-02` |
| S-09 | Encryption keys for data at rest: database/backup encryption and envelope encryption of DKIM private keys and webhook signing secrets, in KMS or the secret store (`D-06`), with a rotation schedule | Security baseline (WP 1.7); Blueprint B §7.1 data and secret security | Phase 1 | PO + Claude | Open | The prototype stores DKIM keys and webhook secrets in plain text |
| S-08 | Encryption key (KMS or a key in the secret store) for customers' own provider/SMTP credentials | Customer-managed delivery mode (WP 4.8): those credentials must be encrypted at rest | Phase 4 | PO + Claude | Open | |

## I — Infrastructure

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| I-01 | Postgres database for EIP (via BAUTA) for staging and production | Primary data store | Phase 0 | PO | Open | Depends on `C-01` |
| I-02 | Redis (managed or on Hetzner) for staging and production | BullMQ queues | Phase 0 | PO | Open | Persistence (AOF) enabled |
| I-03 | Object storage bucket (BAUTA storage) | Attachments, raw message archive | Phase 1 | PO | Open | |
| I-04 | Static IPv4 addresses for MTA nodes, with PTR records = HELO hostname | Own SMTP (deliverability requirement #4) | Phase 5 | PO | Open | |
| I-05 | ClickHouse (managed or self-hosted) | Analytics at volume | Phase 4 | PO | Open | |
| I-07 | Container registry and release signing for distributable images (self-hosted and private editions) | Customers install signed releases | Phase 4 | PO + Claude | Open | |
| I-08 | Host hardening baseline: hardened OS images, firewalls, private networks between planes, SSH policy, patching; applied by DeployPro | Blueprint B §7.1 infrastructure security (WP 1.7) | Phase 1 | PO | Open | |
| I-09 | Write-once (object-lock) storage for the immutable audit log | Blueprint B §7.1 audit security (WP 4.10) | Phase 4 | PO | Open | |
| I-06 | Monitoring stack: OpenTelemetry collector, Prometheus, Grafana, alert routing | Operations | Phase 0 | PO | Open | |

## N — DNS and domains

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| N-01 | DNS provider access for the platform domain (API-driven if possible) | Platform records, automation | Phase 1 | PO | Open | |
| N-02 | Platform SPF host (for example `_spf.<platform-domain>`, including SES and later own IPs); sets `SPF_INCLUDE` | Customers' SPF records include it | Phase 1 | Claude | Open | Depends on `D-03` |
| N-03 | Hostnames: `api.`, `smtp.` (relay), `console.`, tracking domain, `feedback.` (bounce MX) | Public endpoints; sets `PUBLIC_URL`, `HELO_HOSTNAME`, `BOUNCE_MX_HOST` | Phase 1 | Claude | Open | Depends on `D-03` |
| N-04 | DMARC reporting mailbox (`rua=`) for the platform's own domains | DMARC report ingestion | Phase 4 | Claude | Open | |
| N-05 | Inbound MX for `bounces.*` and customer inbound routes | Own-MTA bounce processing, inbound email | Phase 5 | Claude | Open | |

## C — Ecosystem integration contracts

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| C-01 | **BAUTA**: where it runs, its tenant-identity API, and (if `D-11` says so) how it hosts EIP's database | Tenant mapping and managed-cloud hosting; never required by self-hosted editions | Phase 1 | PO | Open | No Supabase project named BAUTA was found in the connected organisation; please confirm where BAUTA lives |
| C-02 | BAUTA tenant model: how a BAUTA tenant/organisation maps to a EIP account | Multi-tenancy, billing | Phase 1 | PO | Open | |
| C-03 | BAUTA storage API (buckets, signed URLs) | Attachments, archives | Phase 1 | PO | Open | |
| C-04 | BAUTA identity/SSO for console users (OIDC?) | Console login, team roles | Phase 2 | PO | Open | The prototype console uses API keys |
| C-05 | **DEPLOYPRO**: how a service is described and deployed (manifest format, environments, secrets, health checks) | All deployments | Phase 0 | PO | Open | A DeployPro host (`app.deploypro.us`) is connected to this workspace; its API docs are needed |
| C-06 | DEPLOYPRO dedicated customer deployments (Enterprise private infrastructure) | Phase 5 enterprise | Phase 5 | PO | Open | |
| C-07 | **OPALAVA Email Security Intelligence** (Blueprint B §7.2): ingest endpoint and payload format for API protection, abuse intelligence and threat detection signals; sets `OPALAVA_WEBHOOK_URL` | Security event stream (already implemented on EIP's side) | Phase 4 | PO | Open | An *Opalava* Supabase project exists (inactive) |
| C-08 | OPALAVA → EIP decision API for the Email Platform Enforcement Layer: the five actions (Allow, Rate-limit, Quarantine, Block, Alert), their scopes (message, key, domain, campaign, stream, tenant), authentication, and which actions need human approval | Automated response | Phase 4 | PO + Claude | Open | |
| C-09 | OPALAVA threat-intel feed (malicious URLs, domains, IPs) | Link screening | Phase 4 | PO | Open | Today: static `BLOCKED_LINK_DOMAINS` list |
| C-10 | DEPLOYPRO for customer-installed software: install on a customer's own server, upgrade channel, licence-file delivery, rollback | Self-hosted edition (WP 4.7) and private enterprise (WP 5.4) | Phase 4 | PO | Open | Extends `C-05` |

## L — Legal and compliance

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| L-01 | Terms of service and Acceptable Use Policy (no purchased lists, no phishing, consent required) | Basis for suspending abusers; SES requires it | Phase 1 | PO | Open | |
| L-02 | Marketing consent and unsubscribe rules per market (GDPR, ePrivacy, Norwegian Marketing Control Act, CAN-SPAM) | Campaign features | Phase 3 | PO | Open | |
| L-03 | Data Processing Agreement and sub-processor list (AWS, Hetzner, the fallback relay) | B2B customers in the EU | Phase 1 (commercial) | PO | Open | |
| L-04 | Customer verification (KYC) for paid plans and higher limits | Abuse prevention | Phase 2 | PO | Open | |
| L-06 | Trademark clearance for candidate brand names (EUIPO, Norway, USPTO, and the WIPO Madrid system if going international) | Choosing the final brand (`D-03`) | Phase 1 (commercial) | PO | Open | |
| L-05 | Legal review of marketing a "Resend-compatible" API (trademark use, nominative wording) | WP 2.7 launch | Phase 2 | PO | Open | |

## B — Business and commercial

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| B-01 | Final pricing and allowances from cost model (SES fees, infrastructure, support) | Plan limits in `src/config.ts` | Phase 2 | PO | Open | Current values are illustrative |
| B-02 | Billing provider (for example Stripe) and invoicing entity | Paid subscriptions | Phase 3 | PO | Open | |
| B-03 | First internal tenants: application name, sending domain, monthly volume, email types | Phase 1 go-live | Phase 1 | PO | Open | Candidates named in Blueprint B: OPALAVA, BAUTA, DEPLOYPRO, FlyttGo, Polished Pages, OpsCommand |
| B-04 | Enterprise offer: dedicated IP pricing, SLA terms | Phase 5 | Phase 5 | PO | Open | |
| B-05 | Support channel and abuse contact (`abuse@`, `postmaster@`) | Required by mailbox providers and SES | Phase 1 | PO | Open | |
| B-07 | Business unit setup: legal entity or division for EIP, company-name check, and domain acquisition for the chosen brand | Independent commercial business unit (ADR-002) | Phase 1 (commercial) | PO | Open | |
| B-06 | Pricing for the self-hosted licence and private enterprise contracts | Operating models two and three | Phase 4 | PO | Open | Plan §9 |
