# Email Infrastructure Platform (EIP) — Onboarding Register

Everything the [Execution Plan](./EXECUTION_PLAN.md) needs before its work packages can run: decisions, accounts,
credentials, infrastructure, DNS, integration contracts, legal and business inputs. The
[Implementation Register](./IMPLEMENTATION_REGISTER.md) shows which work packages each item unblocks.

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
| D — Decisions | 23 | 5 |
| A — Accounts and access | 10 | 0 |
| S — Secrets and credentials | 11 | 0 |
| I — Infrastructure | 10 | 0 |
| N — DNS and domains | 6 | 0 |
| C — Ecosystem integration contracts | 11 | 0 |
| L — Legal and compliance | 10 | 0 |
| B — Business and commercial | 8 | 0 |

---

## D — Decisions

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| D-01 | Freeze the baseline engineering decisions (ADR-005, plan §6.0: the 16 rows of Blueprint B §18: NestJS, PostgreSQL, Redis + BullMQ, Next.js, React Email, SES + provider abstraction, Postfix progressively, Resend-compatible API, OPALAVA, optional BAUTA, DEPLOYPRO, SaaS + annual self-hosted + enterprise, modular monolith with independently scalable workers, tenant isolation and RLS, proprietary closed-source) | Decides that Phase 1 is a port to the target stack | Phase 0 | PO | Ready | 2026-12-18: all 16 rows frozen by the PO (plan §6.0, ADR-005) |
| D-02 | Repository for production code | CI, deploys, code sharing | Phase 0 | PO | Ready | 2026-12-18: the existing `ICOFCUCAM/flyttmail`, made private (`A-10`) and restructured to the Blueprint B §15 layout; prototype moved to `prototype/` (replaces the earlier new-repository choice) |
| D-03 | Final brand name, then public domains (website, `api.`, console, docs) | DNS, TLS, SPF include host, emails to customers | Phase 1 (commercial) | PO | In progress | 2026-12-18: brand chosen: **FlyttMail** (replaces NkongMail). Not for public use until `L-06` and `B-07` pass; public domains (website, `api.`, console, docs) follow those checks |
| D-04 | Template engines: React Email plus variable templates? Visual builder: build or license? | Template Studio scope | Phase 1 | PO | Open | |
| D-05 | Data residency and SES region (for example `eu-north-1` Stockholm or `eu-central-1`) | Where mail content and logs are processed; GDPR | Phase 1 | PO | In progress | 2026-12-18, revised the same day by ADR-006: **Hetzner EU**, Helsinki **proposed** as primary and a German location for backups/DR (location to confirm); replaces `eu-north-1`. Earlier text: `eu-north-1` (Stockholm) for every managed-cloud data service. **Residency: EU/EEA only**: customer mail content, recipient data, logs, backups and the disaster-recovery copy stay in EU/EEA regions; any sub-processor outside the EU/EEA needs PO approval (feeds the DPA, `L-03`). The DR region is to be chosen within the EU/EEA (WP 5.x) |
| D-06 | Secret store (for example DeployPro secrets, Vault, Doppler, cloud KMS) | Where every `S-*` item lives | Phase 0 | PO | Ready | 2026-12-18, revised the same day by ADR-006: **OpenBao** on a FlyttMail server on Hetzner (transit engine for envelope encryption), behind a pluggable provider; self-hosted installs use OpenBao or an encrypted local store. Secrets are referenced as e.g. `openbao:flyttmail/prod/dkim/<domain>`. Replaces AWS KMS + Secrets Manager |
| D-07 | Data retention: how long to keep email bodies, events and logs per plan | Storage cost, GDPR | Phase 2 | PO | Open | Suggest 30 days of content, 13 months of events. Blueprint B §8.3: configurable retention, especially for self-hosted enterprise; never keep raw content indefinitely (WP 2.14) |
| D-08 | Launch order: which group applications move to EIP first | Phase 1 internal tenant | Phase 1 | PO | Open | See `B-03` |
| D-09 | Self-hosted edition: licensing model (annual per installation, volume tiers, perpetual plus support?), enforcement (signed offline licence file), release timing | Self-hosted operating model (WP 4.7) | Phase 4 | PO | Open | Blueprint B: **annual licence**; tiers Starter $499, Professional $1,499, Business $3,499 per year, Enterprise Private custom (plan §9.2); entitlements per tier still to define |
| D-11 | Database boundary: EIP owns its own Postgres (recommended by the independence principle). Is it hosted on BAUTA infrastructure for the managed cloud, or provisioned separately? | Independence of the business unit; self-hosted editions | Phase 0 | PO | Open | Blueprint B §10 decides that EIP has its own Postgres and storage by default, and BAUTA is optional. Open only: where the managed-cloud database runs |
| D-12 | RBAC role model and console login: roles (proposed: owner, admin, developer, billing, read-only); built-in login with MFA, BAUTA SSO, or both | Identity & Access (WP 2.8) | Phase 2 | PO | Open | |
| D-10 | Resend compatibility scope: which official Resend SDKs and version ranges the compatibility suite certifies | WP 2.7 | Phase 2 | PO | Ready | 2026-12-18: official **Node.js SDK `resend`, major version 6** (6.48.0 current on npm) certified for the Stage 2 launch; then Python, then PHP and the others, one per release. Suite pins the exact versions tested |
| D-15 | Console navigation: do campaigns (broadcasts) live under the **Audience** or the **Automation** workspace? (Blueprint B §6 lists six workspaces but does not place campaigns) | Next.js console (WP 2.5) | Phase 2 | PO | Open | Plan §2.1 |
| D-16 | "Preview across email clients" (Blueprint B §6.2): build our own rendering farm, or license an inbox-preview API (for example Litmus or Email on Acid) | Template Studio (WP 3.8) | Phase 3 | PO | Open | Licensing is faster; building avoids per-preview cost |
| D-17 | Support-ticket targets for inbound email (Blueprint B §6.5): which helpdesk systems to connect first (for example Zendesk, Freshdesk, Jira Service Management, or a group product) | Inbound Email Engine (WP 5.3) | Phase 5 | PO | Open | |
| D-14 | Default delivery policies: message types (transactional, marketing, system) and the routes permitted for each; default transport order; cost policies offered to tenants (cheapest, balanced, best deliverability); geographic/regulatory rules | Transport selection engine (WP 4.3), plan §3.7 | Phase 4 | PO | Open | Recommended: keep marketing off the transactional SES pool from day one |
| D-23 | Keep a fallback relay (SES or another provider) configured during own-IP warm-up? | Deliverability while new Hetzner IPs have no reputation (ADR-006) | Phase 1 | PO | Open | Recommended: yes, for the first weeks; needs `A-01`/`A-02` if SES |
| D-18 | Stage 5 ordering: DEPLOYPRO self-hosted edition (weeks 17–20) before private SMTP (weeks 21–24) as the Blueprint B §11 schedule says, or own SMTP first as §17's sequence says | Phase 4/5 sequencing | Phase 4 | PO | Ready | 2026-12-18: self-hosted edition first (weeks 17–20), then own SMTP (weeks 21–24). Start port 25 (`A-08`) and IPs (`I-04`) early |
| D-19 | Security policy engine: severity rules; which enforcement actions are automatic and which need human approval; reason codes and default expiry; failure policy while OPALAVA is unavailable | Enforcement (WP 4.4), availability rule (plan §4.1) | Phase 4 | PO + OPALAVA | Open | Recommended: key-scoped rate-limit/suspend automatic with expiry; tenant-wide block needs approval; local rules continue during an OPALAVA outage |
| D-20 | When Kubernetes is "justified" (Blueprint B §10): criteria for moving from Docker Compose to Kubernetes; multi-region timing | Infrastructure | Phase 4 | PO | Open | Suggest: when more than one worker node per role or multi-region is needed |
| D-21 | Recovery time and recovery point objectives (RTO/RPO) per edition | Release gates "Disaster recovery" (plan §8.8) | Phase 2 | PO | Open | |
| D-22 | What a "project" is in the pricing (Free: one project; Developer: multiple projects): a sub-unit of an organisation with its own keys, domains and logs? | Plan limits (WP 3.11) | Phase 3 | PO | Open | The prototype has no project concept |
| D-13 | Order and staffing of EIP's own SDKs (Node.js/TypeScript, Python, PHP, Go, Ruby, Java, .NET, Rust) and the npm scope/package names once the brand is chosen | WP 2.9 | Phase 2 | PO | Open | Package names now follow FlyttMail (for example `@flyttmail/sdk`), once `L-06` clears |

## A — Accounts and access

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| A-01 | AWS account (organisation account for EIP) with billing set up | Amazon SES as initial delivery | Only if `D-23` | PO | Open | Not needed since ADR-006 (own sending on Hetzner, OpenBao for secrets) unless `D-23` keeps SES as a fallback relay |
| A-02 | SES production access (out of the sandbox) in the chosen region, with a sending-quota increase request | The sandbox only sends to verified addresses | Phase 1 | PO | Open | AWS review takes about 1 business day; it asks how bounces and complaints are handled (answer: plan §5 and §7) |
| A-03 | Second provider account; Blueprint B §5 names **Postmark** ("Postmark / other providers": alternative provider integration) | Transport abstraction and failover (WP 2.6) | Phase 2 | PO | Open | Alternatives: Mailgun, a second SES region |
| A-04 | Hetzner account (projects for staging and production) | All managed-cloud infrastructure, incl. MTA nodes and OpenBao (ADR-006) | Phase 0 | PO | Open | First blocker of Stage 1. Port 25 is usually unblocked only after a month and a paid invoice, so open it now |
| A-05 | Google Postmaster Tools, with the platform's sending domains verified | Gmail reputation monitoring | Phase 4 | PO | Open | |
| A-06 | Microsoft SNDS and JMRP enrolment (once own IPs exist) | Outlook reputation and complaints | Phase 4/5 | PO | Open | |
| A-07 | GitHub access for CI/CD (Actions secrets, environments), plus DeployPro access | Build and deploy pipeline | Phase 0 | PO | In progress | Repo: `icofcucam/flyttmail`. 2026-12-18: GitHub Actions runs on every push with the session's repository access (no secrets needed). Still open: automatic deploy to staging from CI needs a DEPLOYPRO API token saved as an Actions secret by the PO; until then staging is redeployed by Claude after each push |
| A-09 | A Resend account (test plan is enough) with a verified test domain | Reference side of the compatibility test suite (record real Resend behaviour); testing the migration toolkit | Phase 2 | PO | Open | Test use only; key stored per `D-06` |
| A-10 | Make `ICOFCUCAM/flyttmail` private (it is public today), with access for CI and coding sessions | Blueprint B §15 (WP 0.7) | Phase 0 | PO | Open | GitHub: Settings → General → Danger Zone → Change visibility. Then Claude restructures the repo (WP 0.7) |
| A-08 | Hetzner port 25 egress for MTA servers: dedicated servers, or an unblock request for cloud servers | Own SMTP delivery from Stage 1 (ADR-006) | Phase 1 | PO | Open | Blocked by default on new cloud servers; unblock possible after a month and a paid invoice, and bulk-sending requests have been refused (user reports). Prefer dedicated servers for MTA nodes. Once the server exists, [`infrastructure/mta/README.md`](../infrastructure/mta/README.md) steps 1–8 set it up; first check port 25 with `nc -vz gmail-smtp-in.l.google.com 25`. |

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
| S-10 | FlyttMail's own DKIM private key (`PLATFORM_DKIM_*`), RSA 2048, for the second signature on every message | Yahoo Complaint Feedback Loop and Gmail Postmaster Tools register one FlyttMail domain instead of each customer's (WP 1.5) | Phase 1 | Claude + PO | Open | Generate with `npm run dkim-keygen -- <domain> <selector> <file>`, store at `openbao:flyttmail/<env>/dkim/platform`, give it to the app as `PLATFORM_DKIM_PRIVATE_KEY_FILE` (or DEPLOYPRO's encrypted env); publish the printed TXT record (needs `N-01`). 2026-12-18: staging key, selector `stg1`, is in DEPLOYPRO `flyttmail-staging` encrypted env only (the local copy was deleted); production `fm1` waits for production OpenBao |
| S-11 | MTA secrets: the submission password (`SMTP_PASS`, made on the MTA host in `/etc/flyttmail/submission-password`) and the MTA feedback URL (`/etc/flyttmail/feedback-url`, from `GET /admin/feedback-url`) | Own delivery (WP 1.5) | Phase 1 | Claude | Open | Store at `openbao:flyttmail/<env>/mta/submission`; never in the repository (MTA README steps 3, 5, 6) |

## I — Infrastructure

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| I-01 | Postgres database owned by EIP for staging and production | Primary data store | Phase 0 | PO | Open | Hosting per `D-11` (BAUTA-operated infrastructure is optional) |
| I-02 | Redis (managed or on Hetzner) for staging and production | BullMQ queues | Phase 0 | PO | Open | Persistence (AOF) enabled |
| I-03 | S3-compatible object storage bucket owned by EIP | Attachments, raw message archive | Phase 1 | PO | Open | BAUTA "approved file storage" is an optional integration (`C-03`) |
| I-04 | Static IPv4 addresses for MTA nodes, with PTR records = HELO hostname | Own SMTP (deliverability requirement #4) | Phase 1 | PO | Open | Moved to Stage 1 by ADR-006. The PTR must equal `MTA_HOSTNAME` (set in Robot → IPs → rDNS); also the `_spf` TXT record, see the MTA README step 2. |
| I-05 | ClickHouse (managed or self-hosted) | Analytics at volume | Phase 4 | PO | Open | |
| I-07 | Container registry and release signing for distributable images (self-hosted and private editions) | Customers install signed releases | Phase 4 | PO + Claude | Open | |
| I-08 | Host hardening baseline: hardened OS images, firewalls, private networks between planes, SSH policy, patching; applied by DeployPro | Blueprint B §7.1 infrastructure security (WP 1.7) | Phase 1 | PO | Open | |
| I-09 | Write-once (object-lock) storage for the immutable audit log | Blueprint B §7.1 audit security (WP 4.10) | Phase 4 | PO | Open | |
| I-10 | Centralized logging: Loki or a compatible log system (Blueprint B §10) | Operations, investigations | Phase 0 | PO | Open | |
| I-06 | Monitoring stack: OpenTelemetry collector, Prometheus, Grafana, alert routing | Operations | Phase 0 | PO | Open | |

## N — DNS and domains

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| N-01 | DNS provider access for the platform domain (API-driven if possible) | Platform records, automation | Phase 1 | PO | Open | 2026-12-18: platform sending domain decided: **`mail.flyttmail.com`**. Needs `flyttmail.com` registered (`B-07`) and DNS edit access; records to publish: [docs/dns/mail.flyttmail.com.md](./dns/mail.flyttmail.com.md) |
| N-02 | Platform SPF host (for example `_spf.<platform-domain>`, including SES and later own IPs); sets `SPF_INCLUDE` | Customers' SPF records include it | Phase 1 | Claude | In progress | 2026-12-18: `_spf.mail.flyttmail.com` (`SPF_INCLUDE=include:_spf.mail.flyttmail.com`, set on staging); the record needs the MTA IPv4 (`I-04`) |
| N-03 | Hostnames: `api.`, `smtp.` (relay), `console.`, tracking domain, `feedback.` (bounce MX) | Public endpoints; sets `PUBLIC_URL`, `HELO_HOSTNAME`, `BOUNCE_MX_HOST` | Phase 1 | Claude | In progress | 2026-12-18: MTA and bounce MX host `mta1.mail.flyttmail.com` (`MTA_HOSTNAME`, `BOUNCE_MX_HOST`, set on staging). `api.`, `console.`, tracking and `smtp.` relay names still open |
| N-04 | DMARC reporting mailbox (`rua=`) for the platform's own domains | DMARC report ingestion | Phase 4 | Claude | Open | |
| N-06 | `abuse@` and `postmaster@` mailboxes on the platform domain, monitored, with a published security contact (`security.txt`) | Blueprint B §13; mailbox providers expect them | Phase 1 | PO | Open | Process side in `B-05`, `L-09` |
| N-05 | Inbound MX for `bounces.*` and customer inbound routes | Own-MTA bounce processing, inbound email | Phase 5 | Claude | Open | |

## C — Ecosystem integration contracts

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| C-01 | **BAUTA**: where it runs, its tenant-identity API, and (if `D-11` says so) how it hosts EIP's database | Tenant mapping and managed-cloud hosting; never required by self-hosted editions | Phase 1 | PO | Open | No Supabase project named BAUTA was found in the connected organisation; please confirm where BAUTA lives |
| C-02 | BAUTA organization management (optional): how a BAUTA organisation maps to an EIP organisation | Multi-tenancy, billing | Phase 1 | PO | Open | Optional (Blueprint B §10) |
| C-03 | BAUTA approved file storage (optional): buckets, signed URLs | Attachments, archives | Phase 1 | PO | Open | Optional; default is EIP's own storage (`I-03`) |
| C-04 | BAUTA shared identity federation (optional) for console users (OIDC?) | Console login, team roles | Phase 2 | PO | Open | Optional; built-in login is the default (WP 2.8) |
| C-11 | BAUTA service-to-service authentication and enterprise application integration (optional) | Group applications calling EIP without static keys | Phase 3 | PO | Open | The remaining two of the five optional BAUTA integrations (Blueprint B §10) |
| C-05 | **DEPLOYPRO**: how a service is described and deployed (manifest format, environments, secrets, health checks) | All deployments | Phase 0 | PO | In progress | 2026-12-18: learned from DEPLOYPRO's own API (`/openapi.json`, v0.1.0) and used for staging: one project per service (repo, branch, port, memory; `dockerfile_path` set by PATCH), env vars per target `production`/`preview`/`all` (encrypted, write-only, applied at next build), named persistent volumes (mounted from the next production deploy), deploy by ref or SHA, health check = HTTP 200 on `/`, production routed to `<slug>.deploypro.us`, preview URL per deployment. Still needed from the PO: whether DEPLOYPRO's Hetzner servers can carry production (`A-04`), backups of volumes, and private-repo access (deploy key) once `A-10` is done |
| C-06 | DEPLOYPRO dedicated customer deployments (Enterprise private infrastructure) | Phase 5 enterprise | Phase 5 | PO | Open | |
| C-07 | **OPALAVA Email Security Intelligence** (Blueprint B §7.2): ingest endpoint and payload format for API protection, abuse intelligence and threat detection signals; sets `OPALAVA_WEBHOOK_URL` | Security event stream (already implemented on EIP's side) | Phase 4 | PO | Open | An *Opalava* Supabase project exists (inactive) |
| C-08 | OPALAVA → EIP decision API for the Email Platform Enforcement Layer: the five actions (Allow, Rate-limit, Quarantine, Block, Alert), their scopes (message, key, domain, campaign, stream, tenant), authentication, and which actions need human approval | Automated response | Phase 4 | PO + Claude | Open | |
| C-09 | OPALAVA threat-intel feed (malicious URLs, domains, IPs) | Link screening | Phase 4 | PO | Open | Today: static `BLOCKED_LINK_DOMAINS` list |
| C-10 | DEPLOYPRO for customer-installed software: the `email-platform-stack` package (API, dashboard, queue worker, scheduler and webhook worker containers; PostgreSQL and Redis configuration; reverse proxy; SMTP transport configuration; monitoring and backup agents), signed versioned releases, pre-upgrade backup, migration checks, rollback, licence-file delivery; a **restricted deployment agent** with signed instructions, scoped credentials and a clear permission model, with no access to email content or customer credentials | Self-hosted edition (WP 4.7) and private enterprise (WP 5.4) | Phase 4 | PO | Open | Extends `C-05`; plan §6.2 |

## L — Legal and compliance

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| L-01 | Terms of service and Acceptable Use Policy (no purchased lists, no phishing, consent required) | Basis for suspending abusers; SES requires it | Phase 1 | PO | Open | |
| L-02 | Marketing consent and unsubscribe rules per market (GDPR, ePrivacy, Norwegian Marketing Control Act, CAN-SPAM) | Campaign features | Phase 3 | PO | Open | |
| L-03 | Data Processing Agreement and sub-processor list (AWS, Hetzner, the fallback relay) | B2B customers in the EU | Phase 1 (commercial) | PO | Open | |
| L-04 | Customer verification (KYC) for paid plans and higher limits | Abuse prevention | Phase 2 | PO | Open | |
| L-06 | Trademark clearance for candidate brand names (EUIPO, Norway, USPTO, and the WIPO Madrid system if going international) | Choosing the final brand (`D-03`) | Phase 1 (commercial) | PO | Open | Candidate to clear: **FlyttMail** (word mark; classes 9, 38 and 42 suggested). "Flytt" is a common Norwegian word, so check distinctiveness in Norway |
| L-07 | GDPR data subject rights: export and deletion workflows, retention schedule, records of processing | Blueprint B §7.5 and §13 (WP 3.12, 2.14) | Phase 3 | PO | Open | |
| L-08 | Sector compliance for private enterprise (banks, universities, government contractors, healthcare): applicable requirements, security questionnaires, contractual controls | Blueprint B §9.3 and §13 | Phase 5 | PO | Open | |
| L-09 | Privacy: tracking disclosure and privacy notice; published security contact | Blueprint B §13 (WP 3.13) | Phase 1 (commercial) | PO | Open | |
| L-10 | Incident response process and security audit programme | Blueprint B §13; release gate "Operations" | Phase 2 | PO | Open | |
| L-05 | Legal review of marketing a "Resend-compatible" API (trademark use, nominative wording) | WP 2.7 launch | Phase 2 | PO | Open | |

## B — Business and commercial

| ID | Item | Why it is needed | Needed by | Owner | Status | Notes / where |
|----|------|------------------|-----------|-------|--------|---------------|
| B-01 | Final pricing and allowances from cost model (provider, infrastructure, support, payment and abuse-management costs) | Plan limits in `src/config.ts` | Phase 2 | PO | Open | Blueprint B §12.1 proposes Free $0 (3k), Developer $19 (20k), Business $79 (100k), Scale $249 (500k), Enterprise custom; differs from the prototype (plan §9.1) |
| B-02 | Billing provider (for example Stripe) and invoicing entity | Paid subscriptions | Phase 3 | PO | Open | |
| B-03 | First internal tenants: application name, sending domain, monthly volume, email types | Phase 1 go-live | Phase 1 | PO | Open | Candidates named in Blueprint B: OPALAVA, BAUTA, DEPLOYPRO, FlyttGo, Polished Pages, OpsCommand, Arbeida |
| B-04 | Enterprise offer: dedicated IP pricing, SLA terms | Phase 5 | Phase 5 | PO | Open | |
| B-05 | Support channel and abuse contact (`abuse@`, `postmaster@`), with the complaint-handling process | Required by mailbox providers and SES | Phase 1 | PO | Open | Mailboxes in `N-06` |
| B-07 | Business unit setup: legal entity or division for EIP, company-name check, and domain acquisition for the chosen brand | Independent commercial business unit (ADR-002) | Phase 1 (commercial) | PO | Open | Check the company name and domains for **FlyttMail** (for example `flyttmail.com`, `.io`, `.no`). 2026-12-18: `flyttmail.com` is **not yet owned**; `mail.flyttmail.com` is the chosen sending domain ([DNS plan](./dns/mail.flyttmail.com.md)), so registering `flyttmail.com` now blocks all DNS work |
| B-06 | Pricing for the self-hosted licence and private enterprise contracts | Operating models two and three | Phase 4 | PO | Open | Self-hosted prices proposed (plan §9.2); private enterprise custom |
| B-08 | Independent penetration test: vendor, scope, budget, timing | Release gate "Security" (plan §8.8) | Phase 2 | PO | Open | Critical findings must be resolved before commercial availability |
