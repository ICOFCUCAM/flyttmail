# Blueprint B: Proprietary Email Infrastructure Platform — Architecture & Product Blueprint (verbatim)

[Editorial: received 2026-12-17 as typed text and screenshots. Received so far: §1 to the first line of §5.]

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

[Editorial: the source is cut off here. Awaiting the rest of §5 and the sections after it.]
