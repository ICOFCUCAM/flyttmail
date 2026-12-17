# Blueprint B: Proprietary Email Infrastructure Platform — Architecture & Product Blueprint (verbatim)

[Editorial: received 2026-12-17 as typed text and screenshots. Received so far: §1–7.2.]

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

[Editorial: end of what has been received. Awaiting the rest of §7.2, if any, and the sections after it.]
