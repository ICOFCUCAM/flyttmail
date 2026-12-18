# FlyttMail — Milestone Acceptance Criteria

> **Status:** v1.0, **approved by the product owner on 2026-12-18** (WP 0.11), including every criterion marked
> Proposed and the BW-1 benchmark workload, as drafted. Changes now follow rule 6 (§1).
> **Derives from:** [Execution Plan](./EXECUTION_PLAN.md) §8.2–8.8. Every acceptance sentence in the plan is quoted here
> word for word and then split into separately testable criteria. Criteria marked **Proposed** are additions that cover
> work packages the plan's acceptance text does not test; the product owner approves, changes or removes them.
> **Tracker:** stage status lives in the [Implementation Register](./IMPLEMENTATION_REGISTER.md); evidence records live
> in [`docs/evidence/`](./evidence/).

## 1. How acceptance works

1. **A stage is accepted** when (a) every work package in it is Done, (b) every criterion below for that stage has a
   passing evidence record, and (c) the release gates scheduled for that stage (§3) pass.
2. **Evidence, not assertion** (Blueprint B §15). A criterion passes only with an evidence record in `docs/evidence/`
   using the [template](./evidence/TEMPLATE.md): what was run, on which commit and environment, the result, and the
   artefacts (test output, screenshots of headers, reports). Code volume, generated files or a successful compilation
   are never evidence.
3. **Methods.**
   - `Auto`: an automated test that runs in CI on every change to the area it covers.
   - `Run`: a scripted test run against staging (load, fault injection, delivery), repeated before each release.
   - `Check`: a recorded manual check with artefacts.
   - `External`: a third-party report (penetration test, seed-list provider).
4. **A skipped test is not a pass.** Suites that need infrastructure say so when they skip (as the tenant-isolation
   suite does) and do not count.
5. **Regression.** Once a criterion has passed, its `Auto` test stays in CI. A later stage cannot be accepted while an
   earlier stage's `Auto` criteria fail.
6. **Changes** to an approved criterion need the product owner's approval and an entry in the change log (§8).

## 2. Environments and workloads

| Term | Definition |
|------|------------|
| **Staging** | The DEPLOYPRO-provisioned environment of WP 0.2, with production-like configuration and real SES (sandbox lifted, `A-02`) |
| **Seed list** | Test mailboxes at Gmail, Outlook and Yahoo owned by the platform, used to read delivery placement and authentication results |
| **BW-1 benchmark workload** (**Proposed**; plan §8.8 asks for "the agreed benchmark workload") | 80% transactional, 20% marketing; median message 20 KB, 95th percentile 100 KB; 5% of messages with one 200 KB attachment; 1–3 recipients per transactional message; recipient domains 40% Gmail, 25% Outlook, 10% Yahoo, 25% other; 10% of submissions with idempotency keys, 1% of them duplicates; traffic flat or as a stated burst profile |
| **Burst profile** (**Proposed**) | 10× the sustained rate for 60 seconds, then back to sustained |

Delivery tests that would send to real recipients use the seed list or the SES mailbox simulator only.

## 3. Release-gate schedule

The fifteen release gates of plan §8.8 apply to every commercial release. This is when each must first pass:

| Release gate (plan §8.8) | First required at | Criteria that prove it |
|--------------------------|-------------------|------------------------|
| API correctness | End of Stage 2 (managed-cloud API launch) | AC-2.16 |
| Compatibility | End of Stage 2 | AC-2.03, AC-2.04 |
| Reliability | End of Stage 2 | AC-1.07, AC-1.11, AC-2.07, AC-2.08 |
| Idempotency | End of Stage 2 | AC-1.08 |
| Tenant isolation | End of Stage 1, then every release | AC-1.06 |
| Authentication | End of Stage 2 | AC-2.14 |
| Domain security | End of Stage 1 | AC-1.03 |
| Deliverability | End of Stage 1 (internal), Stage 2 (commercial) | AC-1.03, AC-2.18 |
| Abuse protection | End of Stage 2 | AC-2.19 |
| Queue reliability | End of Stage 2 | AC-2.11 |
| Backup | End of Stage 2 | AC-2.20 |
| Disaster recovery | End of Stage 2 | AC-2.21 |
| Performance | End of Stage 2 | AC-2.06, AC-2.10 |
| Security | End of Stage 2 (managed cloud); again before the self-hosted release (Stage 5) | AC-2.22, AC-5.12 |
| Operations | End of Stage 2 | AC-2.23 |

The managed-cloud API is not offered commercially until every row above marked "End of Stage 2" passes. Internal tenants
(group applications) may use it from the end of Stage 1.

## 4. Criteria by stage

### Stage 1 — Core infrastructure (plan §8.2)

> **Plan, Phase 0 exit (verbatim):** *a "hello world" NestJS API and Next.js console deploy to staging from CI, and WPs
> 0.6–0.11 are signed off by the product owner.*
>
> **Plan, Phase 1 acceptance (verbatim):** *an email sent through the API from a verified domain arrives in Gmail and
> Outlook inboxes with SPF, DKIM and DMARC all `pass`. A hard bounce from SES suppresses the address within one
> minute. All prototype tests for these features are ported and green.*

| ID | Criterion | Measure | Method | Source |
|----|-----------|---------|--------|--------|
| AC-1.01 | The NestJS API and Next.js console deploy to staging from CI | A CI run from a commit on the main branch ends with both health endpoints returning 200 on staging, without manual steps | Check | Plan |
| AC-1.02 | WPs 0.6–0.11 signed off by the product owner | Sign-off recorded in the Implementation Register for each | Check | Plan |
| AC-1.03 | Mail from a verified domain reaches Gmail and Outlook **inboxes** with SPF, DKIM and DMARC `pass` | Seed messages land in the inbox (not spam) at both; saved `Authentication-Results` headers show `spf=pass`, `dkim=pass`, `dmarc=pass` | Run | Plan |
| AC-1.04 | An SES hard bounce suppresses the address within one minute | Send to the SES bounce simulator; the address appears in `suppressions` (reason `hard_bounce`) ≤ 60 s after the SES notification; a second send is `suppressed` | Run | Plan |
| AC-1.05 | Prototype tests for the Stage 1 features are ported and green | The prototype tests for auth, API keys, domains, sending, batch, idempotency, validation, templates, suppressions, bounces and quotas exist in `tests/integration` against the new stack and pass | Auto | Plan |
| AC-1.06 | Tenant isolation holds | `tests/security/tenant-isolation.test.ts` passes in CI against the full migration set (no skip) | Auto | Proposed (gate) |
| AC-1.07 | Persist before acknowledge | Killing the API process right after a 202 never loses the message; killing it before commit never yields a 202 for a message that does not exist (100 repetitions) | Run | Proposed (plan §3.4) |
| AC-1.08 | Idempotency | Concurrent requests with the same key create one message and return the same id; the same key with a different body returns 409; the window is 24 h | Auto | Proposed (gate) |
| AC-1.09 | Security baseline (WP 1.7) | No plaintext listener reachable from outside; database, backups and object storage encrypted at rest (configuration evidence); DKIM private keys and webhook secrets exist only in the secret store (database dump contains none) | Check | Proposed |
| AC-1.10 | Message logs (WP 1.8) | Every state change of a message, with timestamp, is retrievable through the API and searchable by recipient, tag and status | Auto | Proposed |
| AC-1.11 | Queue core (WP 1.9) | Restarting Redis during a 10,000-message run loses no accepted message and delivers none twice | Run | Proposed |
| AC-1.12 | First internal tenant live (WP 1.6) | One group application sends its production mail through FlyttMail for 7 consecutive days with hard-bounce rate < 2% and complaint rate < 0.1% | Check | Proposed |

### Stage 2 — Developer platform (plan §8.3)

> **Plan, acceptance (isolation), verbatim:** *while a 500,000-recipient broadcast is sending, and again while the
> marketing stream is paused by containment, password-reset emails keep their normal p95 time from API acceptance to
> provider handoff (under 10 seconds).*
>
> **Plan, acceptance (duplicate rule), verbatim:** *fault-injection tests cut the connection at each SMTP stage
> (connect, auth, `MAIL FROM`, `RCPT TO`, `DATA`, after the body, before the final reply). Only the pre-body stages
> trigger failover, and no test produces a duplicate delivery.*
>
> **Plan, acceptance, verbatim:** *the formal compatibility test suite passes for every Resend SDK version listed in
> `D-10`; only then may marketing say "drop-in compatible". An application using the official Resend Node.js SDK
> sends, batches, schedules and retrieves emails through `/api/resend/v1` by changing only the base URL and the API
> key. A sample Resend customer completes the migration toolkit end to end. Under a one-million-email campaign the
> dashboard's p95 response time stays under 300 ms, and stopping the analytics consumer loses no messages or events
> (ADR-004). Killing the SES connection mid-run fails over to the fallback relay with no lost emails. Webhooks are
> delivered at least once with valid signatures. Load test: sustained 100 emails/s for 1 hour, p95 API latency
> <150 ms, queue drains.*

| ID | Criterion | Measure | Method | Source |
|----|-----------|---------|--------|--------|
| AC-2.01 | Transactional mail is isolated from marketing load and marketing containment | Password-reset p95, API acceptance → provider handoff, < 10 s (a) during a 500,000-recipient broadcast and (b) while the marketing stream is paused by containment | Run | Plan |
| AC-2.02 | Duplicate rule | Fault injection at each of the 7 SMTP stages: failover only for connect, auth, `MAIL FROM`, `RCPT TO`, `DATA` (pre-body); after the body and before the final reply the message becomes `delivery_uncertain`; zero duplicate deliveries across all runs | Auto | Plan |
| AC-2.03 | Formal Resend compatibility suite | Passes for every SDK and version listed in `D-10`; marketing may not say "drop-in compatible" before this passes | Auto | Plan |
| AC-2.04 | Official Resend Node.js SDK works unchanged | Send, batch, schedule and retrieve through `/api/resend/v1` with only base URL and API key changed | Auto | Plan |
| AC-2.05 | Migration toolkit end to end | A sample Resend customer's keys, domains, templates and history are imported, validated and test-sent | Check | Plan |
| AC-2.06 | Dashboard stays fast under a large campaign | Dashboard p95 response time < 300 ms during a one-million-email campaign | Run | Plan |
| AC-2.07 | Analytics is not in the send path | Stopping the analytics consumer during a run loses no messages or events; they are processed after restart | Run | Plan |
| AC-2.08 | Provider failover | Killing the SES connection mid-run fails over to the fallback relay with no lost emails | Run | Plan |
| AC-2.09 | Webhooks | Delivered at least once with valid signatures (verified by a receiver using the documented algorithm) | Auto | Plan |
| AC-2.10 | Sustained load | 100 emails/s for 1 hour: p95 API latency < 150 ms, and the queue drains | Run | Plan |
| AC-2.11 | Dead letters | An exhausted delivery and an exhausted webhook land in their dead-letter queues; an operator replay delivers each exactly once | Auto | Proposed (gate Queue reliability) |
| AC-2.12 | Webhook replay protection (WP 2.3) | Unique delivery id per attempt; documented 5-minute timestamp window; a receiver test rejects a replay outside the window | Auto | Proposed (plan §5.6 #9) |
| AC-2.13 | Identity & access (WP 2.8) | Permission matrix test for the five roles; MFA required for owner and admin; console sessions expire | Auto | Proposed |
| AC-2.14 | API key scopes and revocation | Each scope allows only its operations; a revoked or expired key is refused within 60 s across all API instances | Auto | Proposed (gate Authentication) |
| AC-2.15 | Retention (WP 2.14) | After the configured period, body and attachments are purged from object storage while metadata and events remain; the purge is logged | Auto | Proposed |
| AC-2.16 | API contracts | Contract tests generated from `packages/api-contracts` pass for `/v1` and `/api/resend/v1`; the published documentation is generated from the same contracts | Auto | Proposed (gate API correctness) |
| AC-2.17 | SMTP relay (WP 2.4) | 587 with STARTTLS and 465 with TLS present a valid certificate; AUTH before TLS is refused; relay mail follows the same pipeline as API mail | Auto | Proposed |
| AC-2.18 | Deliverability across major providers | Seed-list sends reach the inbox at Gmail, Outlook and Yahoo with SPF, DKIM and DMARC `pass`, for both streams | Run | Proposed (gate Deliverability) |
| AC-2.19 | Abuse protection | Rate-limit and suspension tests pass at key and tenant scope | Auto | Proposed (gate Abuse protection) |
| AC-2.20 | Backup | Restore of the latest backup into a clean environment; row counts and a sample of messages match | Run | Proposed (gate Backup) |
| AC-2.21 | Disaster recovery | Timed drill meets the RTO and RPO set in `D-21`; runbook updated with the results | Run | Proposed (gate DR) |
| AC-2.22 | Penetration test | Independent test (`B-08`) completed; no open critical or high findings | External | Proposed (gate Security) |
| AC-2.23 | Operations | Alerts fire for queue age, provider error rate, bounce and complaint rates; on-call rota and incident runbook exist (`L-10`); one alert exercised end to end | Check | Proposed (gate Operations) |

### Stage 3 — Commercial email platform (plan §8.4)

> **Plan, acceptance (verbatim):** *a 50,000-contact broadcast to a segment completes within 30 minutes, honours
> suppressions and unsubscribes, and reports per-broadcast stats. A welcome sequence triggered by `POST /v1/events`
> sends its steps on schedule.*

| ID | Criterion | Measure | Method | Source |
|----|-----------|---------|--------|--------|
| AC-3.01 | Broadcast throughput | A 50,000-contact broadcast to a segment completes within 30 minutes | Run | Plan |
| AC-3.02 | Suppressions and unsubscribes honoured | Zero messages to suppressed or unsubscribed contacts in that broadcast (seeded with 1,000 of each) | Run | Plan |
| AC-3.03 | Per-broadcast stats | Sent, delivered, bounced, complained, opened, clicked and unsubscribed counts reported and reconciled with events | Auto | Plan |
| AC-3.04 | Automation on schedule | A welcome sequence triggered by `POST /v1/events` sends each step within 60 s of its scheduled time (**Proposed** tolerance) | Auto | Plan |
| AC-3.05 | Billing (WP 3.9) | Subscribe, upgrade, downgrade, failed payment → `past_due` → recovery, cancellation; invoices match the plan prices | Auto | Proposed |
| AC-3.06 | Customer onboarding (WP 3.10) | A new customer goes from signup to a verified domain and a first delivered email in under 15 minutes, unassisted | Check | Proposed |
| AC-3.07 | Usage metering (WP 3.11) | `usage_records` equal the counted sends; overage is metered, not blocked, where the plan allows | Auto | Proposed |
| AC-3.08 | Data subject rights (WP 3.12) | Export returns all data held for a contact; deletion removes it from contacts, recipients and stored content, and is recorded | Auto | Proposed |
| AC-3.09 | Consent | Double opt-in lists never send marketing to unconfirmed contacts; consent is never set from an open or click event (plan §7.1) | Auto | Proposed |
| AC-3.10 | One-click unsubscribe | `List-Unsubscribe` and `List-Unsubscribe-Post` present on marketing mail; a Gmail one-click unsubscribe takes effect before the next send | Run | Proposed |
| AC-3.11 | Privacy controls (WP 3.13) | Tracking off per domain and per stream is honoured; authentication email is never tracked | Auto | Proposed |

### Stage 4 — Security and intelligence (plan §8.5)

> **Plan, acceptance (verbatim):** *an attacker scenario (compromised key, spam burst with phishing links) is detected
> and the account suspended within 5 minutes, with no more than 1% of the burst delivered. Delivery dashboards show
> Gmail, Outlook and Yahoo separately.*

| ID | Criterion | Measure | Method | Source |
|----|-----------|---------|--------|--------|
| AC-4.01 | Attacker scenario contained | Compromised key + spam burst with phishing links: detected and suspended within 5 minutes; ≤ 1% of the burst delivered | Run | Plan |
| AC-4.02 | Per-provider dashboards | Delivery dashboards show Gmail, Outlook and Yahoo separately | Check | Plan |
| AC-4.03 | Key-scoped containment (plan §5.5) | In the AC-4.01 scenario the **key** is suspended first, with a reason code and expiry; other keys of the same tenant keep sending unless the policy escalates | Run | Proposed |
| AC-4.04 | Ten detectors (WP 4.11) | One scenario per detector emits its signal; an automated check confirms no payload contains subject, body or attachment content | Auto | Proposed |
| AC-4.05 | Enforcement rules | Every action has scope, reason code, expiry and override; expired actions lapse automatically; the OPALAVA decision API has no operation that alters or deletes messages (contract test) | Auto | Proposed |
| AC-4.06 | Immutable audit log (WP 4.10) | Altering or removing any record breaks hash-chain verification; exports reach write-once storage | Auto | Proposed |
| AC-4.07 | Attachment and URL inspection (WP 4.12) | The EICAR test file is blocked; a URL on the threat feed is blocked; fetching a remote attachment from a private or metadata IP is refused | Auto | Proposed |
| AC-4.08 | OPALAVA outage | With OPALAVA unreachable, sending continues, local rules enforce, and buffered events are delivered after recovery | Run | Proposed (plan §4.1) |
| AC-4.09 | Performance benchmarks (WP 4.14) | Load and burst results recorded for each sizing of plan §6.2.4 under BW-1; published limits do not exceed measured capacity | Run | Proposed |

### Stage 5 — Infrastructure independence (plan §8.6)

> **Plan, weeks 17–20 acceptance (verbatim):** *A customer can install the self-hosted edition with DeployPro on a
> clean server, verify a domain and send mail in under one hour, and upgrade it to the next release without data
> loss.*
>
> **Plan, weeks 21–24 acceptance (verbatim):** *at least 30% of group volume moved from SES to the own MTA, with inbox
> placement no worse than SES (seed-list tests) and complaint rate below 0.1%.*

| ID | Criterion | Measure | Method | Source |
|----|-----------|---------|--------|--------|
| AC-5.01 | Self-hosted install | On a clean server, DEPLOYPRO install, domain verification and first sent mail in under one hour | Check | Plan |
| AC-5.02 | Self-hosted upgrade | Upgrade to the next release without data loss (row counts and sample messages match before and after) | Run | Plan |
| AC-5.03 | Volume moved to own MTA | ≥ 30% of group volume sent through the own MTA | Check | Plan |
| AC-5.04 | Inbox placement | Own-MTA placement no worse than SES on seed-list tests (within 2 percentage points at Gmail, Outlook and Yahoo, per ADR-001) | External | Plan |
| AC-5.05 | Complaint rate | < 0.1% on own-MTA traffic | Check | Plan |
| AC-5.06 | Upgrade rollback | A deliberately failed upgrade rolls back to the previous release with data intact | Run | Proposed (plan §6.2.5) |
| AC-5.07 | Restricted deployment agent | The agent rejects any instruction not signed by the release key, and has no operation that reads message content, database contents or customer credentials | Auto | Proposed (plan §6.2.2) |
| AC-5.08 | Licence enforcement | Valid, expired and tampered licence files behave as `D-09` specifies, offline | Auto | Proposed |
| AC-5.09 | Transport selection (WP 4.3) | Every routing decision is logged with the inputs that decided it; customer policy is never overridden | Auto | Proposed |
| AC-5.10 | Customer-managed delivery (WP 4.8) | Credentials verified on save and stored only in the secret store; the same suppression and abuse rules apply | Auto | Proposed |
| AC-5.11 | Inbound email (WP 5.3) | Runs as a separate process; a test message is parsed, authenticated and routed to a webhook; DSN and ARF feedback update message state | Auto | Proposed |
| AC-5.12 | Self-hosted security review | Penetration test of the self-hosted package and agent; no open critical or high findings | External | Proposed (gate Security) |

### Stage 6 — Advanced capabilities (plan §8.7)

Not scheduled. Criteria are written when the stage is scheduled; each Phase 6 work package then gets at least one
measurable criterion before work starts.

## 5. Evidence records

One file per criterion run: `docs/evidence/<AC-id>-<yyyy-mm-dd>.md`, from [`evidence/TEMPLATE.md`](./evidence/TEMPLATE.md).
The Implementation Register links the record in the work package's evidence column.

## 6. Already available toward Stage 1

| Criterion | Status |
|-----------|--------|
| AC-1.06 Tenant isolation | Passes in CI on every push since 2026-12-18 (13/13, PostgreSQL 16, full migration set, no skip; CI fails on any skipped test): [first run](https://github.com/ICOFCUCAM/flyttmail/actions/runs/50355655944). Meets the criterion; acceptance is the PO's call |
| AC-1.08 Idempotency | 2026-12-18 (WP 1.3): `apps/api/test/emails.test.ts` runs 20 simultaneous sends with one key (one message, one `202`, the rest `200` with the same id), a different body with the same key (`409`), and reuse after 24 hours. Runs in CI; to be recorded as evidence when Stage 1 is checked |
| AC-2.02 Duplicate rule | 2026-12-18 (WPs 1.5, 1.9), toward the Stage 2 criterion: `services/delivery-worker/test/transports.test.ts` classifies every way an SMTP session can end against a scripted server, with and without PIPELINING (connect, `MAIL FROM`, `RCPT TO`, the `DATA` command → unavailable or per-address; a drop in or after the body → uncertain); `apps/api/test/delivery.test.ts` shows an uncertain attempt is never failed over and never resent, and that failover happens only when a transport was unavailable. Mutations of each rule caught. Not yet the full fault-injection run across all 7 stages with zero duplicates counted at a real receiving server; that run is the evidence when Stage 2 is checked |
| AC-1.05 Prototype tests | 18 prototype tests pass in `prototype/`; porting to the new stack is Stage 1 work. 2026-12-18: auth, API keys and quotas ported (WP 1.1): 12 tests in `apps/api/test/` against NestJS + PostgreSQL. They will move to or be mirrored in `tests/integration` when the criterion is checked |

## 7. Approval

| Role | Name | Decision | Date |
|------|------|----------|------|
| Product owner | Product owner (in the planning session) | Approved as drafted, including all Proposed criteria and BW-1 | 2026-12-18 |

## 8. Change log

| Date | Change |
|------|--------|
| 2026-12-18 | v1.0: approved by the product owner as drafted. "Proposed" now records only where a criterion came from. |
| 2026-12-18 | v0.1 drafted (WP 0.11): plan acceptance text split into 26 plan criteria; 41 proposed criteria; release-gate schedule; BW-1 benchmark workload proposal; evidence template. |
