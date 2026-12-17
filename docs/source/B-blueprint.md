# Blueprint B: Proprietary Email Infrastructure Platform — Architecture & Product Blueprint (verbatim)

[Editorial: received 2026-12-17 as typed text and screenshots. Received: complete, §1–19 plus closing recommendation (§8.2 code block cut off in source).]

**Architecture direction established**
Proprietary SaaS + Self-hosted

You should build this as an independent technology product: a complete email infrastructure platform that competes
with Resend, while offering something particularly valuable that Resend's standard managed service model does not
provide: the ability for customers to purchase and deploy your email platform on their own infrastructure.

The platform will serve two markets:

1. Your own technology ecosystem: OPALAVA, BAUTA, DEPLOYPRO, FlyttGo, Polished Pages, OpsCommand and future
   applications.
2. External customers: Software developers, SaaS companies, enterprises, agencies, NGOs and businesses that need
   reliable email infrastructure.

Your four decisions establish the product's direction:

| Decision | Selected architecture |
|----------|-----------------------|
| Customer market | Internal and external |
| Delivery | Hybrid |
| Compatibility | Resend-compatible |
| Product ownership | Independent proprietary product |

I recommend treating the product as a separate commercial business unit, with its own codebase, API, database
boundaries, pricing, documentation and deployment lifecycle.

It should integrate with your other platforms without becoming dependent on them.

## 1. Product identity and positioning

I recommend a product positioned as:

> A programmable, intelligent and deployable email infrastructure platform.

It should not be limited to sending emails. It should provide the infrastructure for businesses to communicate with
customers, developers to integrate messaging into applications, and organizations to operate their own email delivery
systems.

[Editorial: product identity card, received as an image.]

> **Proposed product identity**
> **Your Email Infrastructure**
> The communication infrastructure for modern software.
> API-first · Developer-focused · Self-hostable · Security-first
>
> [Editorial: illustration of an email envelope with an @ symbol, surrounded by SMTP, DNS, security-shield, padlock,
> server and analytics-dashboard icons; image credit "develust.com".]
>
> **Managed Cloud**: We operate the infrastructure.
> **Self-hosted**: Customers operate their own infrastructure.

I would keep the final brand name open until you have completed trademark, domain and company-name checks.

For now, call it the **Email Infrastructure Platform (EIP)** as an internal project designation.

[Editorial: in the typed paste, the sentence "I would keep the final brand name open…" was joined to the end of the
previous paragraph without a space. It appears once here, as in the screenshot.]

## 2. Complete product architecture

The platform should have 12 major functional systems.

| System | Main responsibility |
|--------|---------------------|
| 1. API Gateway | REST API, authentication, rate limits |
| 2. Email Engine | Message composition and processing |
| 3. Delivery Engine | SMTP and provider integrations |
| 4. Queue Engine | Scheduling, retries and throughput |
| 5. Template Studio | Visual and code-based email design |
| 6. Contact Management | Contacts, lists and segmentation |
| 7. Campaign Engine | Newsletters and bulk campaigns |
| 8. Automation Engine | Trigger-based communication |
| 9. Deliverability Intelligence | Reputation, bounces and complaints |
| 10. Analytics Engine | Logs, statistics and reporting |
| 11. Inbound Email Engine | Receiving, parsing and routing |
| 12. Developer Platform | SDKs, webhooks, API keys and documentation |

The important architectural decision is to separate these systems into independent services or modules with
explicit interfaces. You should not start with 12 microservices. Begin with a modular backend and extract services
when scale or operational isolation justifies it.

## 3. Detailed technical architecture

### 3.1 High-level infrastructure

The following is the target architecture. It supports managed cloud, self-hosted installations and private
enterprise deployments.

[Editorial: diagram received as an image; every label reproduced.]

```
EMAIL PLATFORM
Customer dashboard · API · SMTP · Developer SDKs
        ↓
Application and control plane
  Identity & Access ........ Tenants, users, RBAC, API keys
  Configuration ............ Domains, plans, quotas, policies
  Email API ................ REST, compatibility, SDKs
  Automation ............... Campaigns, triggers, scheduling
        ↓
Data and processing plane
  PostgreSQL ............... Transactional records and tenancy
  Redis / BullMQ ........... Queues and job scheduling
  Object storage ........... Attachments and templates
  Analytics ................ Events and ClickHouse
        ↓
Delivery and intelligence plane
  SMTP transport ........... Outbound delivery workers
  Provider router .......... SES and other relays
  Reputation engine ........ Bounces, complaints and health
  OPALAVA .................. Threat detection and enforcement
        ↓
External recipient mail systems
Gmail · Outlook · Yahoo · Corporate mail servers
```

### 3.2 Separate control plane and data plane

This is one of the most important architectural decisions.

**Control plane**

Manages:

- Organizations and users.
- Subscription plans and billing.
- Domains and verification.
- API key creation and revocation.
- Sending quotas.
- Provider configuration.
- Security policies.
- Deployment configuration.
- Customer administration.

**Data plane**

Processes:

- Email submissions.
- Message rendering.
- Queue management.
- SMTP delivery.
- Delivery retries.
- Webhook generation.
- Bounce and complaint events.
- Inbound email processing.

**Why separate them?**

If a campaign sends one million emails, the dashboard should remain responsive. Likewise, an analytics failure should
not cause the sending engine to lose messages.

For self-hosted customers, both planes can operate on one installation initially, with the option to separate them
later.

### 3.3 Core service design

I recommend a NestJS modular monolith for the first production release.

| Module | Suggested internal name |
|--------|-------------------------|
| Tenant management | tenant-service |
| Authentication | identity-service |
| API | email-api |
| Domain management | domain-service |
| Rendering | rendering-service |
| Message processing | message-service |
| Delivery | delivery-service |
| Queue processing | queue-service |
| Templates | template-service |
| Campaigns | campaign-service |
| Contacts | contact-service |
| Automation | automation-service |
| Webhooks | webhook-service |
| Analytics | analytics-service |
| Billing | billing-service |
| Inbound email | inbound-service |
| Security | security-service |

These should initially be modules within one deployable backend, with separate workers for long-running tasks.
Extract the delivery, analytics and campaign workers into independent services as workload requires.

### 3.4 Message lifecycle

Every outgoing message should follow a controlled lifecycle.

[Editorial: flowchart received as an image. The flow is linear until "Record delivery events", which branches into
two parallel paths.]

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
Persist message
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

Important engineering requirements:

- Persist before acknowledging accepted requests.
- Use idempotency keys to prevent accidental duplicate messages.
- Use a transactional outbox for reliable event publishing.
- Implement exponential backoff with jitter.
- Use dead-letter queues for messages that exhaust retries.
- Distinguish accepted, queued, sent, delivered, bounced and deferred states.
- Never label an email delivered merely because an SMTP provider accepted it.

An SMTP 250 acceptance is not the same as confirmed inbox delivery.

## 4. Resend compatibility architecture

This should be one of your strongest selling points.

You want existing developers to migrate without rebuilding their applications.

I recommend implementing three compatibility layers.

### Layer A: API compatibility

Create a dedicated `/api/resend/v1` compatibility namespace.

Implement the important endpoints and behaviours:

| Capability | Compatibility target |
|------------|----------------------|
| Send email | Yes |
| Retrieve email | Yes |
| Batch email | Yes |
| Schedule email | Yes |
| Cancel scheduled email | Where supported |
| Manage domains | Yes |
| Manage API keys | Platform-native equivalent |
| Manage templates | Yes |
| Webhooks | Yes |
| Idempotency | Yes |
| Error responses | Compatible response structure |

The compatibility layer should translate requests into your internal message model rather than duplicating your
entire email engine.

### Layer B: SDK compatibility

Develop your own SDK packages:

- @yourbrand/sdk
- Python SDK
- PHP SDK
- Go SDK
- Ruby SDK
- Java SDK
- .NET SDK
- Rust SDK

You should also offer a compatibility adapter that allows applications using the official Resend SDK to redirect
their API traffic to your endpoint where the SDK supports a configurable base URL.

Do not promise complete drop-in compatibility until you have passed a formal compatibility test suite.

### Layer C: Migration toolkit

Provide:

- API key migration.
- Domain configuration import.
- Template import.
- Sending history import where data is available.
- Environment variable conversion.
- Code examples for common frameworks.
- Migration validation and test sending.

**Example: Developer migration**

Existing integration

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

Your advantage is that customers can move from an existing provider without having to redesign their messaging
architecture.

## 5. Hybrid email delivery infrastructure

This is where you should be particularly careful.

I recommend a provider-independent transport abstraction.

Your email engine should not know whether an email is sent through Amazon SES, Postmark, another SMTP provider or
your own SMTP cluster.

[Editorial: in the screenshot, the "Provider architecture" diagram and the "Provider adapter interface" come next. The
typed paste skipped them and joined "Every provider adapter should normalize…" directly to the previous sentence.]

### Provider architecture

[Editorial: diagram received as an image; every label reproduced.]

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

### Provider adapter interface

A conceptual TypeScript interface:

```typescript
interface EmailTransport {
  send(message: OutboundMessage): Promise<TransportResult>;
  verify(): Promise<TransportHealth>;
  getCapabilities(): TransportCapabilities;
  getUsage?(): Promise<TransportUsage>;
}
```

Every provider adapter should normalize its response into your internal event model.

### Delivery selection logic

Your router should evaluate:

1. Customer's configured delivery policy.
2. Provider availability.
3. Message type and permitted route.
4. Domain and IP reputation.
5. Provider capacity and throttling.
6. Geographic or regulatory requirements.
7. Customer's cost policy.
8. Delivery history.

One important rule: do not blindly resend an email through a second provider if the first provider may already have
accepted it. That can generate duplicate messages. Retry decisions must consider the stage of failure and provider
acceptance status.

### Three delivery modes

| Mode | Description |
|------|-------------|
| Managed | Your platform selects and operates approved delivery routes |
| Customer-managed | Customer provides their own provider or SMTP credentials |
| Private | Dedicated sending infrastructure for an enterprise |

### Self-hosted SMTP

For your own delivery infrastructure, use a dedicated outbound MTA layer, initially based on Postfix.

It should include:

- Per-tenant sending policies.
- Dedicated sending IP management.
- DKIM signing.
- Queue management.
- TLS.
- SMTP feedback handling.
- Bounce processing.
- Rate limiting by recipient provider.
- Reputation monitoring.
- IP warm-up controls.
- Abuse containment.

Direct delivery should be introduced progressively. Running an SMTP server does not automatically give you reliable
inbox placement.

Amazon's own documentation emphasizes the importance of sender reputation, bounce rates and complaint rates.
[Editorial: the source cites "Amazon Simple Email Service+1" here.]

[Editorial: §5 above was re-sent with §6–7.2 and compared line by line; the re-sent text is identical.]

## 6. Complete functional product specification

The dashboard should be organized around six major workspaces.

[Editorial: diagram received as an image; every label reproduced.]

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

### 6.1 Transactional email

Support:

- Registration confirmation.
- Password resets.
- Two-factor authentication.
- Login alerts.
- Invoices and receipts.
- Order confirmations.
- Application notifications.
- Account changes.
- System alerts.

Transactional email must be isolated from marketing campaigns so that campaign problems cannot interrupt critical
password resets or security notifications.

### 6.2 Template Studio

I recommend supporting two editing experiences:

**Visual builder**

- Drag-and-drop components.
- Headers, footers and buttons.
- Responsive layouts.
- Image and attachment support.
- Preview across email clients.

**Developer builder**

- HTML and CSS editing.
- React Email rendering.
- Dynamic variables.
- Template versioning.
- Test rendering.
- Preview data.

### 6.3 Campaign management

- Contact imports.
- Audience groups.
- Segmentation.
- Campaign scheduling.
- A/B testing.
- Campaign throttling.
- Unsubscribe management.
- Suppression lists.
- Campaign performance reporting.

Do not let campaign sending bypass the transactional delivery safeguards.

### 6.4 Automation engine

I recommend an event-driven workflow engine.

Examples:

- User registers → send welcome email.
- Payment succeeds → send receipt.
- Subscription expires → send reminder.
- User abandons onboarding → send follow-up.
- Security alert generated → send notification.

The workflow engine should support delays, conditions, retries, rate limits, cancellation and execution history.

### 6.5 Inbound email

This is a valuable later differentiator.

Allow customers to:

- Receive emails on configured domains.
- Route incoming messages to webhooks.
- Parse message headers.
- Extract attachments.
- Identify sender and recipient.
- Create support tickets from incoming emails.
- Process replies to campaigns or applications.

Inbound mail should have a separate receiving pipeline and security boundary from outbound mail.

### 6.6 Analytics and observability

Provide message-level visibility:

- Accepted.
- Queued.
- Sent.
- Delivered.
- Deferred.
- Bounced.
- Complained.
- Opened.
- Clicked.
- Suppressed.

Opens and clicks are tracking signals, not proof that a human read or interacted with an email. Privacy features and
security scanners can distort those measurements.

## 7. Security architecture — OPALAVA integration

I would make security one of the defining characteristics of this product.

Your email platform will hold API credentials, domain identities, customer data, message content, attachments and
potentially sensitive business communications. It needs multiple independent security layers.

### 7.1 Security responsibility model

| Security layer | Implementation |
|----------------|----------------|
| Application security | Authentication, authorization and input validation |
| API security | API scopes, rate limits and request signing |
| Data security | Encryption at rest and in transit |
| Secret security | Encrypted provider credentials and key rotation |
| Tenant isolation | Organization-level access boundaries |
| Delivery security | Sender verification and abuse prevention |
| Infrastructure security | Hardened hosts, firewalls and network isolation |
| Threat intelligence | OPALAVA monitoring and enforcement |
| Audit security | Immutable security and administrative event records |

### 7.2 OPALAVA integration

I recommend creating a dedicated integration called:

**OPALAVA Email Security Intelligence**

This would be an application-specific security integration, not a replacement for OPALAVA's central security
platform.

[Editorial: diagram received as an image; every label reproduced.]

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

### 7.3 Specific OPALAVA capabilities

I would implement the following security detectors.

| Detector | What it identifies |
|----------|--------------------|
| API Abuse Detector | Unusual API request volumes |
| Credential Abuse Detector | Stolen or misused API keys |
| Spam Behaviour Detector | Suspicious sending patterns |
| Domain Integrity Detector | Unauthorized domain configuration changes |
| Account Takeover Detector | Unusual account access |
| Attachment Threat Detector | Malicious attachment indicators |
| URL Threat Detector | Suspicious links in outbound messages |
| Tenant Isolation Detector | Cross-tenant access attempts |
| SMTP Abuse Detector | Unauthorized relay usage |
| Billing Abuse Detector | Attempts to circumvent sending quotas |

### 7.4 Security enforcement

Do not make OPALAVA simply a monitoring dashboard.

It should have controlled enforcement capabilities.

For example:

1. A customer API key suddenly generates abnormal sending volume.
2. The email platform records the anomaly.
3. OPALAVA correlates the activity with account and infrastructure signals.
4. The security policy engine evaluates severity.
5. The system limits or temporarily suspends the sending key.
6. The administrator receives an alert.
7. The incident is recorded for investigation.
8. A controlled restoration process is available.

Enforcement should use scoped, authenticated actions, with reason codes, audit trails, expiry times and administrator
override. OPALAVA should not be able to silently alter email content or delete customer messages.

### 7.5 Additional security controls

I would require:

- MFA for administrators.
- RBAC and least privilege.
- Scoped API keys.
- Separate sending and administrative credentials.
- Short-lived access tokens.
- Encrypted DKIM private keys.
- KMS-backed encryption where available.
- Signed webhook payloads.
- Webhook replay protection.
- Attachment malware scanning.
- SSRF protection when fetching remote attachments.
- HTML sanitization.
- Audit logging.
- Backup encryption.
- Secrets rotation.
- Rate limiting at multiple levels.

For GDPR and European operations, implement data minimization, retention controls, data export, deletion workflows,
data processing agreements and appropriate EU/EEA data residency options.

One especially important control: keep customer email content out of general security telemetry unless the customer
has explicitly enabled an appropriate inspection feature. Security metadata is often sufficient for abuse detection.

## 8. Database and data architecture

Because the product serves multiple customers, the database must be designed around strong tenant isolation from the
beginning.

I recommend PostgreSQL as the primary relational database.

### 8.1 Main database entities

| Database area | Main tables |
|---------------|-------------|
| Identity | users, organizations, memberships, roles |
| Billing | plans, subscriptions, invoices, usage_records |
| API | api_keys, api_scopes, api_requests |
| Domains | domains, domain_verifications, dns_records |
| Email | messages, recipients, attachments |
| Delivery | delivery_attempts, transports, provider_events |
| Queues | scheduled_messages, retry_jobs, dead_letters |
| Templates | templates, template_versions |
| Campaigns | campaigns, campaign_recipients |
| Contacts | contacts, lists, segments, suppressions |
| Automation | workflows, workflow_runs, workflow_steps |
| Webhooks | webhook_endpoints, webhook_deliveries |
| Analytics | email_events, delivery_metrics |
| Security | security_events, abuse_cases, policy_actions |
| Inbound | inbound_messages, inbound_attachments, routes |

### 8.2 Tenant isolation

Every customer-owned record should carry a tenant identifier.

For example:

[Editorial: code block received only as a screenshot. It is cut off after the line `key_hash`; the rest of the block
has not been received.]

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

Implement PostgreSQL Row-Level Security where appropriate, alongside application-level authorization. RLS must be
tested against pooled connections and privileged service roles.

Do not rely on a frontend tenant identifier or a client-supplied organization ID as authorization.

[Editorial: in the typed paste, the text "The customer owns their server and controls their data…" through "A customer
should be able to deploy the platform without manually configuring every service." followed §8.2's first line. The
screenshots show that this text belongs to §9.2, where it appears below.]

### 8.3 Storage strategy

[Editorial: table received only as a screenshot.]

| Data | Storage |
|------|---------|
| Customer and account records | PostgreSQL |
| Email metadata | PostgreSQL |
| High-volume event analytics | ClickHouse |
| Message attachments | S3-compatible object storage |
| Temporary message jobs | Redis |
| Audit records | Append-only storage with protected retention |
| Encryption keys | KMS or dedicated secrets manager |

Do not store all raw email content indefinitely. Establish configurable retention policies, especially for
self-hosted enterprise customers.

## 9. Deployment architecture — DEPLOYPRO integration

[Editorial: the introduction to §9 was received only as a screenshot.]

This is where your platform can distinguish itself commercially.

You already have a deployment platform that allows customers to purchase software and operate it on their own
servers. The email platform should use that capability.

I recommend three deployment editions.

### 9.1 Managed cloud edition

*Primary launch edition*

You host and manage everything.

[Editorial: diagram received as an image; every label reproduced.]

```
Customer application
        ↓
Managed email API
        ↓
Your shared processing infrastructure
        ↓
Delivery providers and SMTP infrastructure
```

Benefits:

- Centralized upgrades.
- Shared infrastructure.
- Centralized billing.
- Lower customer operational burden.
- Easier onboarding.

Use tenant isolation and per-tenant quotas to prevent one customer from affecting another.

### 9.2 Self-hosted edition

*Major product differentiator*

Customers purchase the software through your platform and deploy it on their own servers.

[Editorial: diagram received as an image; every label reproduced.]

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

The customer owns their server and controls their data. Your licence system controls the software entitlement.

You should provide:

- Installation wizard.
- Server compatibility checks.
- Automated environment configuration.
- Database setup and migrations.
- SMTP configuration.
- SSL certificates.
- DNS verification.
- Backup scheduling.
- Upgrade management.
- Licence validation.
- Health monitoring.
- Disaster recovery.

A customer should be able to deploy the platform without manually configuring every service.

**Important distinction**

DEPLOYPRO should provision and manage installations. It should not need unrestricted access to email content or
customer credentials.

Use a restricted deployment agent with signed deployment instructions, scoped credentials and a clear permission
model.

### 9.3 Private enterprise edition

For larger customers:

- Dedicated application environment.
- Dedicated database.
- Dedicated Redis cluster.
- Dedicated sending IPs where justified.
- Private provider credentials.
- Private network connectivity.
- Custom retention policies.
- Enterprise SSO.
- Advanced audit controls.
- Optional customer-managed encryption keys.
- High-availability deployment.

This could support banks, universities, government contractors, healthcare organizations and large software
companies, subject to the relevant compliance requirements.

### 9.4 Infrastructure sizing

These are illustrative initial planning sizes, not guaranteed capacity figures.

| Environment | Initial suggested resources |
|-------------|-----------------------------|
| Development | 2–4 vCPU, 4–8 GB RAM |
| Small production | 4–8 vCPU, 8–16 GB RAM |
| Medium production | 8–16 vCPU, 16–32 GB RAM |
| Enterprise | Independently sized clusters |

Email throughput depends on message size, provider throttling, recipient domains, queue configuration and worker
performance. Benchmark with realistic workloads before publishing sending limits.

### DEPLOYPRO responsibilities

I would create a dedicated deployment package:

**email-platform-stack**

It should contain:

- API container.
- Dashboard container.
- Queue worker container.
- Scheduler container.
- Webhook worker container.
- PostgreSQL configuration.
- Redis configuration.
- Reverse proxy.
- SMTP transport configuration.
- Monitoring agent.
- Backup agent.

Use versioned images and signed releases. Customer upgrades should support pre-upgrade backups, database migration
checks and rollback procedures.

## 10. Technology stack and implementation choices

This stack is designed to fit your existing technology direction without making the email platform dependent on any
one existing application.

| Layer | Recommended technology | Role |
|-------|------------------------|------|
| Dashboard | Next.js + React + TypeScript | Customer console |
| Styling | Tailwind CSS + shadcn/ui | Interface |
| Backend | NestJS | API and application logic |
| Database | PostgreSQL | Transactional data |
| Queue | Redis + BullMQ | Asynchronous processing |
| Rendering | React Email | Email templates |
| SMTP | Postfix | MTA and SMTP transport |
| Provider integration | SES, Postmark, SMTP adapters | Managed delivery |
| Analytics | ClickHouse | High-volume events |
| Object storage | S3-compatible storage | Attachments |
| Authentication | Native identity integration | User access |
| Monitoring | OpenTelemetry + Prometheus | Metrics and tracing |
| Logging | Loki or compatible log system | Centralized logs |
| Infrastructure | Docker + Kubernetes when justified | Deployment |
| Provisioning | DEPLOYPRO | Installation and lifecycle |
| Security | OPALAVA | Threat intelligence and enforcement |

### Architectural decision: BAUTA compatibility

I recommend making the email platform independently deployable with its own PostgreSQL database and storage by
default.

Provide an optional BAUTA integration for:

- Shared identity federation.
- Organization management.
- Approved file storage.
- Service-to-service authentication.
- Enterprise application integration.

Do not put every email message, delivery event and campaign record into BAUTA's core database.

BAUTA should remain a platform integration, not a mandatory dependency. This preserves product independence and makes
the email platform easier to sell and deploy.

## 11. Development roadmap

I recommend a six-stage development programme, with a working production release before attempting to build every
advanced feature.

*Implementation programme*

1. **Stage 1 — Core infrastructure**

   *Foundation*

   - Repository and project structure.
   - Tenant management.
   - Authentication and API keys.
   - Email sending API.
   - PostgreSQL schema.
   - Redis queues.
   - First delivery provider.
   - Domain verification and DKIM.
   - Message logs.

2. **Stage 2 — Developer platform**

   - Resend-compatible API.
   - SDK and documentation.
   - Idempotency.
   - Batch and scheduled email.
   - Webhooks.
   - Template management.
   - Developer dashboard.
   - API usage reporting.

3. **Stage 3 — Commercial email platform**

   - Campaign management.
   - Contacts and segmentation.
   - Visual template builder.
   - Marketing automation.
   - Subscription and billing.
   - Customer onboarding.
   - Sending quotas and usage metering.

4. **Stage 4 — Security and intelligence**

   - OPALAVA integration.
   - Abuse detection.
   - Reputation monitoring.
   - Account protection.
   - Attachment and URL inspection.
   - Security event management.
   - Automated containment.

5. **Stage 5 — Infrastructure independence**

   - Own SMTP cluster.
   - Dedicated sending IP management.
   - Provider routing.
   - Self-hosted deployment.
   - DEPLOYPRO integration.
   - Inbound email.
   - Private enterprise deployments.

6. **Stage 6 — Advanced capabilities**

   - AI-assisted deliverability intelligence.
   - Intelligent routing.
   - Advanced workflow automation.
   - Enterprise SSO.
   - Advanced analytics.
   - Multi-region deployment.
   - Enterprise SLA and compliance programme.

*Suggested development schedule*

| Period | Target |
|--------|--------|
| Weeks 1–4 | Core infrastructure and API |
| Weeks 5–8 | Developer experience and compatibility |
| Weeks 9–12 | Campaigns, templates and billing |
| Weeks 13–16 | OPALAVA security integration |
| Weeks 17–20 | DEPLOYPRO self-hosted edition |
| Weeks 21–24 | Private SMTP and advanced infrastructure |

These are planning estimates for an initial development programme, not a guarantee of production readiness. Security,
deliverability and integration testing may extend the schedule.

## 12. Commercial model

I recommend a combination of SaaS subscriptions, usage-based billing, annual software licences and enterprise
contracts.

You should not rely exclusively on a per-email subscription.

### 12.1 Managed cloud pricing

The following is a proposed initial pricing structure.

[Editorial: pricing cards reproduced as lists; card badges kept in italics above the card they label.]

*Developer entry*

**Free** — $0 / month

- 3,000 emails/month
- One project
- API access
- Basic templates
- Delivery logs

**Developer** — $19 / month

- 20,000 emails/month
- Multiple projects
- Webhooks
- Scheduling
- API and SMTP access
- Basic analytics

*Recommended commercial tier*

**Business** — $79 / month

- 100,000 emails/month
- Advanced templates
- Campaign management
- Automation
- Advanced analytics
- Team management
- Priority support

**Scale** — $249 / month

- 500,000 emails/month
- Advanced delivery routing
- Higher throughput limits
- Enhanced monitoring
- Advanced integrations
- Priority assistance

**Enterprise** — Custom

- Dedicated infrastructure
- Custom sending capacity
- Private deployment options
- Enterprise security
- SLA agreements
- Custom support

Proposed prices and email allowances. These must be validated against actual provider, infrastructure, support,
payment and abuse-management costs before launch. Excess usage should be separately metered.

### 12.2 Self-hosted licensing

This should be a separate revenue stream.

| Licence | Suggested annual price |
|---------|------------------------|
| Self-hosted Starter | $499/year |
| Self-hosted Professional | $1,499/year |
| Self-hosted Business | $3,499/year |
| Enterprise Private | Custom |

Potential licence inclusions:

- Software updates.
- Security patches.
- Deployment automation.
- Documentation.
- Backup and restoration tools.
- Technical support based on tier.

Customers should pay separately for their server infrastructure and any external email delivery services.

### 12.3 Additional revenue

You could also charge for:

- Dedicated IP addresses.
- Additional sending capacity.
- Premium analytics.
- Advanced security modules.
- Inbound email processing.
- Extended retention.
- Premium automation.
- Managed migration.
- Private installation and support.

Avoid charging customers simply to access basic security features such as authentication, abuse protection and
unsubscribe handling.

## 13. Legal, compliance and operational requirements

Because you will operate an email delivery service, this is a core part of the product rather than an afterthought.

I would create a compliance programme covering:

| Area | Required work |
|------|---------------|
| GDPR | Data processing agreements, retention and data subject rights |
| Sender authentication | SPF, DKIM and DMARC |
| Marketing compliance | Consent, unsubscribe and suppression management |
| Abuse prevention | Anti-spam policies and complaint response |
| Privacy | Clear tracking and privacy controls |
| Security | Incident response and security audit programme |
| Infrastructure | Data residency and subprocessor transparency |
| Enterprise | Security questionnaires and contractual controls |

Gmail's current requirements are particularly important. Bulk senders need SPF, DKIM and DMARC, proper alignment, TLS,
valid DNS and one-click unsubscribe for applicable marketing messages. Google also specifies a spam complaint threshold
below 0.3%. Gmail Help+1

[Editorial: "Gmail Help+1" is a citation marker carried over from the pasted source; the cited page is the Google email
sender guidelines listed in §19.]

You should also establish:

- abuse@yourdomain
- postmaster@yourdomain
- A public acceptable-use policy.
- A published security contact.
- A documented incident response process.
- A process for investigating complaints and compromised accounts.

Do not automatically equate an open or click event with proof of consent or genuine human engagement.

## 14. Production validation and release gates

I would not permit the platform to become commercially available simply because the dashboard and API work.

Create a mandatory release-gate programme.

| Validation area | Release requirement |
|-----------------|---------------------|
| API correctness | All supported API contract tests pass |
| Compatibility | Resend compatibility test suite passes |
| Reliability | No acknowledged message loss under tested failure scenarios |
| Idempotency | Duplicate requests do not produce duplicate sends within the supported window |
| Tenant isolation | Cross-tenant access tests pass |
| Authentication | API key scope and revocation tests pass |
| Domain security | SPF, DKIM and DMARC validation |
| Deliverability | Verified test-domain delivery across major providers |
| Abuse protection | Rate-limit and suspension tests pass |
| Queue reliability | Retry and dead-letter recovery verified |
| Backup | Successful restoration test |
| Disaster recovery | Documented and tested recovery procedures |
| Performance | Sustained load and burst tests pass |
| Security | Independent penetration test and critical findings resolved |
| Operations | Monitoring, alerting and incident procedures operational |

*Proposed initial service objectives*

These are engineering targets to validate, not existing service guarantees.

- API availability: 99.9%.
- Message acceptance latency: p95 below 300 ms under the agreed benchmark workload.
- No acknowledged message loss during tested worker or process failures.
- Queue recovery following temporary provider outages.
- Documented recovery time and recovery point objectives.
- Delivery event processing monitored separately from SMTP acceptance.

Remember that you can control API availability and queue reliability much more directly than you can guarantee inbox
placement. Recipient mail providers ultimately control acceptance and filtering.

## 15. Recommended repository structure

I would create a new private GitHub repository for this product.

For example:

```
ICOFCUCAM/email-infrastructure
```

A possible structure:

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

The repository should have a strict engineering policy: no declaring features complete based on code volume, generated
files, or successful compilation alone. Each capability needs tests, evidence and release gates.

## 16. How the product fits into your technology group

The strategic architecture should look like this:

[Editorial: diagram reproduced; every label kept.]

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

The integration relationships should be:

- OPALAVA protects the email platform.
- BAUTA offers optional backend and identity integration.
- DEPLOYPRO provisions and manages installations.
- The email platform supplies communication services to all your products.
- Each product maintains independent customer data, billing and commercial ownership boundaries.

This is important: the email platform should be capable of operating even if BAUTA or OPALAVA is temporarily
unavailable. Security integrations should fail according to a defined security policy, and core message persistence
should not depend on a live call to another product.

## 17. My final strategic recommendation

I would build this in the following order:

*Recommended sequence*

**First: Become a reliable Resend alternative.**

Get the API, SDK, domain verification, message queues, webhooks and managed delivery working.

**Second: Become a complete email platform.**

Introduce templates, campaigns, automation, analytics and billing.

**Third: Become an independent infrastructure provider.**

Introduce your own SMTP delivery clusters, dedicated IPs, reputation intelligence and inbound mail.

**Fourth: Become deployable infrastructure software.**

Sell managed cloud, self-hosted and private enterprise editions through your own commercial channels and DEPLOYPRO.

The most important thing is not to rush into owning thousands of SMTP servers. Owning the software, API, customer
relationships, data model, delivery routing and security architecture gives you substantial product independence from
the beginning. Your own SMTP network can mature as your traffic, operational expertise and reputation grow.

## 18. Initial architecture decisions to freeze

I would record these as the baseline engineering decisions:

| Architecture decision | Baseline |
|-----------------------|----------|
| Product | Independent proprietary email platform |
| Primary backend | NestJS |
| Primary database | PostgreSQL |
| Queue | Redis + BullMQ |
| Frontend | Next.js |
| Email rendering | React Email |
| Initial delivery | Amazon SES + provider abstraction |
| SMTP infrastructure | Postfix, progressively introduced |
| Compatibility | Resend-compatible API |
| Security | OPALAVA integration |
| Backend integration | Optional BAUTA integration |
| Deployment | DEPLOYPRO |
| Commercial model | SaaS + annual self-hosted + enterprise |
| Architecture | Modular monolith, independently scalable workers |
| Data isolation | Tenant isolation and RLS |
| Ownership | Proprietary, closed-source |

These decisions fit the broader architecture you have established for BAUTA, OPALAVA and DEPLOYPRO.

## 19. Reference documentation

These are useful primary technical references for implementation:

- [Resend API documentation](https://resend.com/docs/api-reference/introduction?utm_source=chatgpt.com) — compatibility target.
- [Amazon SES developer documentation](https://docs.aws.amazon.com/ses/latest/dg/Welcome.html?utm_source=chatgpt.com) — initial delivery provider.
- [Amazon SES deliverability](https://docs.aws.amazon.com/ses/latest/dg/send-email-concepts-deliverability.html?utm_source=chatgpt.com) — sender reputation.
- [Google email sender guidelines](https://support.google.com/mail/answer/81126?utm_source=chatgpt.com) — deliverability compliance.
- [Postfix documentation](https://www.postfix.org/documentation.html?utm_source=chatgpt.com) — self-managed SMTP infrastructure.

## What I would do next: establish the product's identity

Before implementation begins, there is one decision I would settle: the actual product name.

I would keep it distinct from BAUTA and OPALAVA. It should be a recognizable independent brand, just as Resend is.

Then establish the private repository, architecture specification, API contracts, database schema and milestone
acceptance criteria before asking development agents to implement it.

My recommendation: build the first release as a production-capable, Resend-compatible managed email API, but design its
internal architecture from day one to support self-hosting and your own SMTP infrastructure. That avoids having to
redesign the product when you expand.

[Editorial: end of Blueprint B. The §8.2 code block is still cut off after `key_hash` (screenshot only).]
