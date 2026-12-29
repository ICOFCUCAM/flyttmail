# apps/api/

NestJS modular monolith: REST API `/v1`, Resend-compatible `/api/resend/v1`, SMTP ingress, admin module (plan §3.3).

- **Work package:** WPs 1.1–1.9, 2.7 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))
- **Prototype source to port:** `prototype/src/server.ts`, `prototype/src/routes/*`, `prototype/src/smtp-relay.ts`
- **Status:** WPs 1.1 and 1.3 in progress. Built and tested on NestJS 12 (Fastify) and PostgreSQL: accounts, API
  keys, authentication, rate limits and quotas (WP 1.1), and the send API (WP 1.3). Nothing is delivered yet: the
  outbox relay and delivery workers are WPs 1.5 and 1.9. Not deployed: staging still runs the prototype.

## What is built (WP 1.1, first slice)

| Area | Behaviour | Contract |
|------|-----------|----------|
| Health | `GET /health` checks the database; `503 service_unavailable` if it cannot be reached | — |
| Request ids | Every response, errors included, carries `X-Request-Id` (`req_…`). A client-supplied id is never used | all |
| Errors | Every error has the contract shape `{ error: { code, message, request_id, details? } }`. Internal errors are logged, never echoed. Unparseable JSON is `400 bad_request`; a body over the limit (`BODY_LIMIT_BYTES`, default 40 MB for attachments) is `413 payload_too_large`; unknown routes are `404 not_found` | `Error` |
| Authentication | `Authorization: Bearer fm_live_…` or `fm_test_…`. Only the SHA-256 hash of a key is looked up, through `flyttmail.authenticate_api_key()`. Revoked, expired, suspended keys and closed organizations get `401` | all |
| Scopes | A key has `full_access` or `emails:send` (the contract's `full` and `sending`). A sending key on another route gets `403 forbidden` with `reason_code: scope_required` | `createApiKey` |
| Organization status | `suspended`: reads (`GET`, `HEAD`) still work, writes get `403` with `reason_code: organization_suspended`. `closed`: `401` | — |
| Rate limits | The plan's requests per second, per API key, as a token bucket. Over the limit: `429 rate_limited` with `Retry-After` (seconds, at least 1) | every authenticated operation |
| Quotas | `QuotaService.reserve()` takes emails from the plan's daily and monthly quotas inside the caller's transaction, under a per-organization advisory lock, so concurrent sends never exceed the quota. Over: `429 quota_exceeded` with `reason_code: daily_quota` or `monthly_quota` and `Retry-After` until the UTC day or month ends. `release()` gives emails back. The send API (WP 1.3) calls it | `sendEmail`, `sendBatch` |
| API keys | `POST /v1/api-keys` (token shown once), `GET /v1/api-keys` (newest first; `limit`, `after`, `before`), `DELETE /v1/api-keys/{id}` (a key cannot revoke itself: `409 invalid_state`). Each create and revoke writes a security event | `createApiKey`, `listApiKeys`, `revokeApiKey` |
| Account | `GET /v1/account`: plan, status, limits and usage | `getAccount` |
| Operator | `POST /admin/organizations` (creates the organization and its first full-access key), `GET /admin/organizations`, `PATCH /admin/organizations/{id}` (plan, status, reason; suspend, reinstate and close write security events). Needs `Authorization: Bearer <ADMIN_TOKEN>`, compared in constant time | not public |

Tenant isolation is the database's job: every tenant request runs in a transaction as `flyttmail_app` with
`flyttmail.organization_id` set (`withTenant`), so row-level security hides other organizations' rows. Another
organization's key is `404`, never `403`. Key lookup goes through the security-definer function `authenticate_api_key()`, which returns only the key's own organization. Only the operator routes use `flyttmail_service`, because creating an organization is something RLS cannot allow.

## Sending domains (WP 1.2)

Contract operations `createDomain`, `listDomains`, `getDomain`, `updateDomain`, `deleteDomain` and `verifyDomain`,
ported from the prototype's `routes/platform.ts`. The records and the check are in
[`packages/domains`](../../packages/domains/README.md), shared with the scheduler's re-check.

| Operation | Behaviour |
|-----------|-----------|
| `POST /v1/domains` | `{name, return_path_subdomain?}` → `201` with the records to publish (DKIM, SPF and the bounce MX on `<return_path_subdomain>.<name>`, optional DMARC), all `pending`. The name is lower-cased, IDNs become punycode; `localhost`, `.local`, `.internal`, `.test`, `.invalid`, IP addresses and one-label names are `422`. A new 2048-bit DKIM key is generated; its private key goes to the secret store (`DKIM_SECRET_PREFIX/<organization>/<domain>/<selector>-<random>`) and only the reference is kept. The plan's domain allowance (`403 domain_limit`); a name the organization already has (`409 already_exists`, also for two requests at once); without a secret store `503`. A full-access key only |
| `GET /v1/domains`, `GET /v1/domains/{id}` | Newest first, `limit`/`after`/`before`; each with its records and their last status |
| `PATCH /v1/domains/{id}` | `open_tracking`, `click_tracking` (stored; tracking itself comes with WP 3.x) |
| `POST /v1/domains/{id}/verify` | Checks the records now (each lookup 3 s, 2 tries) and returns the domain after the check. Rules in the package README: all required records → `verified`; a missing one → `failed` (for a verified domain: `domain.dns_changed` security event, and sending stops); DNS not answering decides nothing (a verified domain keeps sending) |
| `DELETE /v1/domains/{id}` | The domain disappears from the API, sends from it are refused (`domain_not_found`), mail from it not yet handed over is failed (`domain_deleted`), its DKIM key is removed from the store, and a `domain.deleted` security event (warning) is written. The row stays, so emails sent from it keep their history; the name can be added again (with a new key) |

- **Sending** needs a `verified` domain (`403 domain_not_verified`, as before). The delivery worker checks again before
  it signs: mail accepted before a domain lost its records or was deleted is failed with `domain_not_verified` or
  `domain_deleted`, not sent.
- **Re-check.** The scheduler checks every domain again: verified ones every 24 hours, new ones hourly for three days,
  any whose DNS did not answer after an hour.
- **Webhooks.** A check that changes a domain's standing is sent to endpoints subscribed to `domain.verified`,
  `domain.failed` or `domain.dns_changed`; `data` is the domain and each record's status.
- **Several organizations** may add the same name; each must prove it in DNS with its own key.

## The send API (WP 1.3)

| Operation | Behaviour |
|-----------|-----------|
| `POST /v1/emails` | Validates the request (every problem at once), checks the sending domain, plan and enforcement, renders a template, screens the content, writes body and attachments to the content store, then commits message, recipients, attachments, `accepted` event, outbox row and quota in one transaction and answers `202`. A sending (`emails:send`) key may call it |
| `POST /v1/emails/batch` | 1–100 emails, all-or-nothing: any invalid email fails the whole batch with its `index` in the details; quota is reserved for the whole batch |
| `GET /v1/emails`, `GET /v1/emails/{id}` | Newest first, `limit`/`after`/`before`, filter by `status` and `stream` (and the message log's filters below). One email includes its body (from the content store), per-recipient state and its delivery attempts |
| `PATCH /v1/emails/{id}` | Moves a `scheduled` email to another future time (at most 30 days ahead) |
| `POST /v1/emails/{id}/cancel` | Cancels an email in `accepted`, `queued` or `scheduled`, before a worker claims it; on the day it was accepted, its quota is given back |
| `GET /v1/emails/{id}/events` | The email's timeline, oldest first |

| Rule | Detail |
|------|--------|
| Idempotency | `Idempotency-Key` (1–256 printable ASCII characters). The same key and body within 24 hours replays the first response with `200` and `Idempotency-Replayed: true`; a different body (or the same key on the other send operation) is `409 idempotency_conflict`. The key is the first row the send transaction writes, so concurrent duplicates wait and replay: one key, one send. Keys are per organization |
| Sending domain | The `from` domain must be one of the organization's domains and `verified`, else `403` (`domain_not_found`, `domain_not_verified`). A key restricted to a domain sends only from it (`domain_restricted`) |
| Recipients | `to` is one address or a list; `cc`, `bcc` lists; at most 50 in total. An address given twice is one recipient, delivered once. Addresses are lower-cased |
| Headers | Custom headers only: those FlyttMail sets (From, To, Subject, Message-ID, DKIM-Signature, Return-Path, Content-Type, …, and its own `X-Flyttmail-*`, or `X-<HEADER_PREFIX>-*` when white-labelled) are refused, as are line breaks |
| Attachments | At most 20, 10 MB decoded in total, strict base64, plain file names |
| Scheduling | `scheduled_at` up to 30 days ahead; a past time means now. Needs the plan feature `scheduling` (paid plans; `403 plan_feature`) |
| Templates | `template_id` (and optionally `template_version`) with `variables`: `{{ var }}` is HTML-escaped in HTML, `{{{ var }}}` is raw, `{{ var \| "fallback" }}` has a default. A given `subject` overrides the template's |
| Screening | Executables (by extension or content), macro-enabled Office files and links to `BLOCKED_LINK_DOMAINS` (and their subdomains) are refused with `422` and a reason code, and recorded as security events. Links to bare IP addresses are allowed and recorded |
| Enforcement | An active `block` in `policy_actions` on the organization, the key, the domain or the stream refuses the send with `403` and the action's reason code. Other actions (quarantine, rate limit) come with WP 4.x |

Delivery is not part of this API: the `outbox` row (topic `send.<stream>`) and `scheduled_messages` are picked up by
the outbox relay and scheduler ([`services/scheduler`](../../services/scheduler/README.md)) and the delivery worker
([`services/delivery-worker`](../../services/delivery-worker/README.md)), which also applies suppressions at send
time, as the prototype's worker does. The status and timeline this API shows are the ones they write.

## Message log (WP 1.8, contract v1.2)

| Operation | Behaviour |
|-----------|-----------|
| `GET /v1/emails` | Search, newest first; every filter combines with the others and with paging. `recipient`: an address among To, Cc or Bcc (whole address, case ignored). `from`: the address part of `from` (`Name <address>` matches `address`). `tag`: `name:value`, exact. `subject`: text the subject contains, case ignored (`%`, `_` and `\` are plain text). `accepted_after` (inclusive) and `accepted_before` (exclusive): ISO 8601 with a time zone. Bad filters are one `422` naming each |
| `GET /v1/emails/{id}` | `attempts`: every delivery attempt, failovers included (a failover is the same attempt number on the next provider), in order: `provider` (the transport's configured name), `outcome`, `smtp_stage`, `response_code`, `response`, start and finish, and each recipient's answer (`accepted`, `deferred`, `bounced`, `failed` and the server's reply; empty when the provider was not reached). The router's pool and chain stay internal |
| `GET /v1/activity` | Every email's events in one feed, newest first, `limit` with `after` or `before` (an event id); filter by `type` (as in the contract: `email.delivery_delayed` for a deferral), `email_id` and `recipient`. Each event carries its `email_id`. Unsubscribes are contact events and stay out, as in an email's timeline |

The feed is at `/v1/activity` (the prototype's path), not `/v1/events`: that path is the product-event ingestion
operation (`ingestEvent`). The delivery worker records each recipient's answer with the attempt (migration 0008);
attempts made before 0008 show no recipients.

## Warm-up and IP pools (WPs 1.5, 5.4 part)

Operator routes (`ADMIN_TOKEN`), ported from the prototype's `routes/admin.ts`. The API reads the same `WARMUP_*`
settings as the delivery worker ([`packages/warmup`](../../packages/warmup/README.md)); they must match.

| Operation | Behaviour |
|-----------|-----------|
| `GET /admin/warmup` | `{enabled: false}` without `WARMUP_TRANSPORTS`. With one IP: today's limit, used and broadcast use, per mailbox group, and the history. With IP pools: each pool (and whom it is dedicated to), the sum for today, and dedicated pools missing from `WARMUP_IP_POOLS` |
| `GET /admin/ip-pools` | The configured pools with the organization each is dedicated to, and assignments to pools no longer configured |
| `PUT /admin/ip-pools/{pool}` | `{organization_id}` dedicates a pool. `409 invalid_state` with `reason_code` `ip_pools_off`, `pool_taken` or `last_shared_pool` (at least one pool stays shared); `404` for an unknown pool or organization, `422` for a malformed id; `403 plan_feature` without the plan feature `dedicated_ip`. A security event `organization.dedicated_ip_assigned` is written |
| `DELETE /admin/ip-pools/{pool}` | Releases the pool (`organization.dedicated_ip_released`); `404` if it was not dedicated |
| `PATCH /admin/organizations/{id}` | A plan change to a plan without `dedicated_ip` while the organization owns pools is `409 invalid_state`, `reason_code` `dedicated_ip_assigned`: release the pools first |

## Webhooks (WP 2.3)

Contract operations `createWebhook`, `listWebhooks`, `getWebhook`, `updateWebhook`, `deleteWebhook`,
`rotateWebhookSecret`, `listWebhookDeliveries`, and `replayWebhookDelivery` (contract v1.1). Deliveries are created by the database with each event (migration
0006) and made by the webhook worker ([`services/webhook-worker`](../../services/webhook-worker/README.md)), which
signs them with Standard Webhooks, retries them for about 27 hours and keeps the delivery log this API shows.

| Operation | Behaviour |
|-----------|-----------|
| `POST /v1/webhooks` | `{url, events}` → `201` with `signing_secret` (`whsec_…`), shown this once. The secret is written to the secret store (`WEBHOOK_SECRET_PREFIX/<organization>/<endpoint>/<random>`); the database keeps only its reference. Needs the plan feature `webhooks` (`403 plan_feature`); at most 20 endpoints (`403 endpoint_limit`). Without a secret store: `503 service_unavailable`. A full-access key only |
| `GET /v1/webhooks`, `GET /v1/webhooks/{id}` | Newest first, `limit`/`after`/`before`. The secret is never shown again |
| `PATCH /v1/webhooks/{id}` | Any of `url`, `events`, `enabled`. A disabled endpoint gets no new deliveries; those already waiting go when it is enabled again |
| `DELETE /v1/webhooks/{id}` | Deletes the endpoint, its deliveries, then its secrets in the store |
| `POST /v1/webhooks/{id}/rotate-secret` | A new secret, shown once; the previous one keeps signing beside it for 24 hours (**proposed**, WP 2.4), so receivers can switch without a gap. Rotating again inside the overlap drops the oldest secret at once |
| `GET /v1/webhooks/{id}/deliveries` | The delivery log, newest first: event, type, status (`pending`, `retrying`, `succeeded`, `failed`), attempts, last status code and error, next attempt |
| `POST /v1/webhooks/{id}/deliveries/{delivery_id}/replay` | Contract v1.1. A `succeeded` or `failed` delivery goes again: back to `pending` with 0 attempts, the same body and `webhook-id`, signed afresh. One still `pending` or `retrying` is `409 invalid_state` (`reason_code` `delivery_in_progress`). A security event `webhook.replayed` with the previous status |

- **URLs.** `https` only, at most 2048 characters, no credentials or fragment, and not `localhost`, `*.localhost`,
  `*.internal`, `*.local`, a dotless name or a private or reserved address (`422`). The worker checks the resolved
  addresses again before every request.
- **Events.** The contract's event types, or `*`; not empty, not repeated.
- Creating, changing, deleting, rotating and replaying are security events (`webhook.created`, `webhook.updated`,
  `webhook.deleted`, `webhook.secret_rotated`, `webhook.replayed`); the secret is never in them.

Operator replay routes (`ADMIN_TOKEN`) remain for support; unlike the customer operation they also restart a delivery
that is still retrying.

| Operation | Behaviour |
|-----------|-----------|
| `POST /admin/webhook-deliveries/{id}/replay` | Sends one delivery again: back to `pending` with 0 attempts, the same body and `webhook-id`, signed afresh. A result still coming in from the earlier attempt is not recorded over it |
| `POST /admin/webhooks/{id}/replay-failed` | `{since?}`: every `failed` delivery of the endpoint (created at or after `since`) goes again; answers `{object: "list", replayed: n}` |

## Known limits

- **Rate limits are per process.** Two API replicas would each allow the full rate. They move to Redis with the
  queue core (WP 1.9, needs `I-02`).
- **Plan limits are proposed.** `database/migrations/0002_plan_limits.sql` fills in the daily limits, requests per
  second and domain counts the plans were missing. They wait on pricing (`B-01`).
- **Not deployed.** Running it on staging needs PostgreSQL hosting (`I-01`/`D-11`, WP 0.2).
- **Content on local disk, not encrypted at rest.** Bodies and attachments go to `CONTENT_DIR` (files `0600`) until
  object storage with encryption exists (`I-03`, AC-1.09). Retention purging is WP 2.14.
- **Domains are created by hand** until the domain module (WP 1.2, blocked on DNS `N-01`, `N-02`).
- **Delivery is built but not deployed:** the scheduler and delivery worker need Redis (`I-02`) as well.

## Run

```bash
npm run build --workspace @flyttmail/api
```

```bash
DATABASE_URL=postgres://flyttmail_app_login@db/flyttmail DATABASE_SERVICE_URL=postgres://flyttmail_service_login@db/flyttmail ADMIN_TOKEN=… npm start --workspace @flyttmail/api
```

| Variable | Required | Meaning |
|----------|----------|---------|
| `DATABASE_URL` | yes | Connection for tenant requests; must act as `flyttmail_app` (RLS applies) |
| `DATABASE_APP_ROLE` | no | Role to `SET ROLE` to on connect, when the login role is not `flyttmail_app` itself |
| `DATABASE_SERVICE_URL` | yes | Connection for the operator routes; acts as `flyttmail_service` |
| `DATABASE_SERVICE_ROLE` | no | As `DATABASE_APP_ROLE`, for the service connection |
| `ADMIN_TOKEN` | no | At least 32 characters. Without it the operator routes always answer `401` |
| `PORT`, `HOST` | no | Default `3000`, `0.0.0.0` |
| `BODY_LIMIT_BYTES` | no | Largest request body; default 40 MB |
| `NODE_ENV` | no | `production` issues `fm_live_` keys; anything else `fm_test_` |
| `CONTENT_DIR` | no | Where bodies and attachments are written; default `data/content`. Must be private to the API |
| `BLOCKED_LINK_DOMAINS` | no | Comma-separated domains whose links fail screening |
| `OPENBAO_ADDR`, `OPENBAO_ROLE_ID`, `OPENBAO_SECRET_ID` (`OPENBAO_KV_MOUNT`, `OPENBAO_TRANSIT_MOUNT`) | for webhooks and domains | The secret store the webhook signing secrets and DKIM private keys are written to; the webhook worker reads the same store. Or `LOCAL_SECRETS_FILE` and `LOCAL_SECRETS_KEY` for a self-hosted install. Without either, creating an endpoint or rotating a secret answers `503` |
| `SPF_INCLUDE` | in production | The SPF mechanism customers' records include, e.g. `include:_spf.mail.flyttmail.com` (register `N-02`). Outside production `include:_spf.flyttmail.local` |
| `BOUNCE_MX_HOST` | in production | Where customers' return-path MX points: the MTA that takes bounces, e.g. `mta1.mail.flyttmail.com`. Outside production `feedback.flyttmail.local` |
| `DKIM_SECRET_PREFIX` | no | Where DKIM private keys go; default `openbao:flyttmail/prod/dkim` (`…/dev/…` outside production) with OpenBao, `local:dkim` with the local store. The delivery worker reads the same store |
| `DNS_TIMEOUT_MS` | no | Per DNS lookup of a domain check; default 3000 (2 tries) |
| `WEBHOOK_SECRET_PREFIX` | no | Where in the store; default `openbao:flyttmail/prod/webhooks` (`…/dev/…` outside production) with OpenBao, `local:webhooks` with the local store |

Secrets come from the environment only; in production from OpenBao (WP 0.4). Never commit them.

## Test

```bash
DATABASE_ADMIN_URL=postgres://postgres:…@127.0.0.1:5432/postgres REDIS_URL=redis://127.0.0.1:6379 npm test --workspace @flyttmail/api
```

The tests need a PostgreSQL 16 superuser URL, and the delivery suite a Redis URL (`REDIS_URL`). Each run creates a
throwaway database and roles (`@flyttmail/database/testing`), applies all migrations, and drops them afterwards; the
delivery suite uses its own queue prefix and removes it. Without `DATABASE_ADMIN_URL` (or `REDIS_URL`) a suite is
skipped and says so; CI fails any run with a skipped suite. Every response is checked against the approved
contract (`packages/api-contracts`).

105 tests in eight suites.

- `api.test.ts` (WP 1.1, 12 tests): health and errors, authentication, operator provisioning, the API key lifecycle,
  validation, tenant isolation, paging, account limits, rate limits, organization status, expired and suspended keys,
  and quotas under 130 concurrent reservations. Mutation checks: running tenant requests with the `BYPASSRLS` role,
  removing the quota lock, ignoring the rate limit, and skipping the scope check each make tests fail.
- `emails.test.ts` (WP 1.3, 12 tests): a send end to end, validation, domains and restricted keys, idempotency
  (replay, conflict, expiry, 20 concurrent requests), batches and their quota, scheduling, content screening,
  templates, listing, tenant isolation and enforcement blocks. Mutation checks, each caught: no idempotency row in
  the transaction, no request-hash comparison, no domain restriction, unverified domains allowed, a batch reserving
  one email, no scheduling feature check, canceling in any state, replayed content left behind, no executable-content
  check, header line breaks allowed, no HTML escaping in templates.
- `delivery.test.ts` (WPs 1.5, 1.9, 14 tests): a send through the API, the outbox relay, the `send.transactional`
  queue and the delivery worker to a scripted SMTP server, signed twice (both signatures verified by mailauth), Bcc
  in the envelope only, VERP return path, published once and delivered once; stream isolation (marketing never on the
  transactional queue); suppressions (per stream) and an all-suppressed message; a hard bounce suppressed for every
  stream; a refused message failed but not suppressed; deferral with a durable, jittered retry row promoted when due
  (and no early retry from a stray job); retries exhausted with a dead letter; **the duplicate rule** (no final reply
  after the body: `delivery_uncertain`, no failover, never resent, shown to the customer as the contract says);
  failover only when a transport was unavailable; scheduled mail promoted when due; the sweep of a worker that
  stopped mid-send; suspended (held, the job delayed) and closed organizations; canceled, unknown and other tenants'
  messages; content gone and a secret-store outage. Mutation checks, together with the worker's own tests, each
  caught (19): failover after the body, `delivery_uncertain` claimable, the claim ignoring the organization,
  suppressions off, suppressions ignoring the stream, hard bounces not suppressed, one attempt too many, no jitter,
  a deferred claim ignoring its retry row, a failed preparation leaving the message `sending`, a drop after the body
  counted as unavailable, a refused envelope not counted as unavailable, a final 5xx counted as a bounce, a Bcc
  header, an unsigned `Feedback-ID`, the sweep requeuing, retries and scheduled mail promoted early, and marketing on
  the transactional queue.
- `feedback.test.ts` (WP 1.5, 18 tests): bounce and complaint ingestion through the inbound worker's endpoint, as the
  MTA's pipe posts them, after a send through the API and the delivery worker: the endpoint's answers (token, type,
  size, a database outage is `503` so the MTA retries); relayed → delivered, once when posted twice or 20 times at
  once, and the report waiting for the message row; an asynchronous bounce after delivery; a hard bounce suppressed
  for every stream and the next send to it suppressed; delayed (the message stays `sent`, no retry row) and a 4.x.x
  expiry (soft, not suppressed); several recipients in one report; forged and unrelated reports (domain, return-path
  subdomain, unknown id, prototype id, envelope id, not a DSN, a stranger); reports about unsent mail;
  `delivery_uncertain` reconciled; Yahoo- and Microsoft-style complaints, a redacted multi-recipient complaint, ignored
  feedback types and non-reports; and bounces and complaints counted against the message's IP pool. The customer's
  view is checked against the contract. Mutation checks, each caught (23): no domain or envelope id check, unsent
  recipients reportable, strangers attributed, no repeat check, no row lock, soft failures as hard, a delay making the
  message `deferred`, delivery not recorded on the recipient, a complaint taken back by a later report, complaints not
  suppressed, a redacted multi-recipient complaint attributed, `not-spam` counted, bounced while recipients are still
  out, `delivery_uncertain` not reconciled, complaints about unsent mail, no audit row, hard bounces suppressed for
  one stream only, no token check, an outage acknowledged as processed, no size limit, case-sensitive ids, and an
  `X-Flyttmail-Id` that is not a UUID trusted.
- `domains.test.ts` (WP 1.2, 9 tests): the records and the DKIM key (the private key in the secret store only, its
  public half the one published), list, get and paging; validation, duplicates (also two at once), another
  organization adding the same name, the plan limit, sending keys, other tenants and no secret store; verification
  from nothing published to verified, then a send signed with the stored key and checked by mailauth against the
  published record, on the return path the SPF and MX records are for; DKIM with another key, two SPF records, SPF
  without the include, the bounce MX elsewhere, and DNS timeouts (a verified domain keeps sending); records removed
  from a verified domain (`dns_changed`, the security event, sends refused, queued mail failed); domain webhooks once
  per change, also for two checks at once, in the contract's payload; checks waiting on a locked domain announcing
  once, and one live domain per name in the database; the scheduler (concurrent runs, not-due and deleted domains);
  tracking settings; and deletion (hidden, key removed, sends and queued mail stopped, history kept, restricted keys
  refused, the name added again). Mutation checks, together with the package's tests (36): 33 caught; the other 3
  are equivalent (the scheduler's claim waiting instead of skipping a locked row, which is still correct; a deleted
  domain's `next_check_at` is already NULL; the unique index answers a duplicate the pre-check misses). Caught:
  reserved, one-label and numeric names allowed, SPF on the domain itself, the return path optional, two SPF records
  or a substring include accepted, any DKIM key accepted, timeouts as missing, absent records as unknown, the MX host
  not compared, optional records required, no `dns_changed`, a timeout unverifying, no row lock, `verified_at` reset,
  no 24-hour re-check, no security event, unanswered records overwritten, not-due domains checked, no plan limit, the
  DKIM key kept on delete, deleted domains listed, visible or sending (API and worker), unverified domains sending from
  the worker, keys restricted to a deleted domain, repeated `domain.verified` or `domain.failed`, domain webhooks
  ignoring the subscription, no unique index, and record values in the payload.
- `logs.test.ts` (WP 1.8, 4 tests): the message log's search by recipient (To, Cc and Bcc, any case, whole address),
  sender address (formatted or bare), tag, subject text (LIKE's own characters as text), and acceptance time (both
  bounds), combined and paged both ways, other tenants never matching; every bad filter one `422`; an email's attempts
  after a real delivery with failover (an unavailable provider, then one answering accepted, bounced and deferred per
  recipient), in order, with no internal fields; the activity feed newest first, by type, email and recipient, paged
  both ways, unsubscribes and other tenants left out, foreign and unsubscribe cursors refused. Mutation checks, each caught (32):
  recipient matching case-sensitive, by substring or To only; sender matched on the whole formatted string, by
  substring or without the end anchor; tags matched by name only; subject matching case-sensitive or with LIKE's
  characters live; either time bound off by one or ignored; each filter's validation off and unknown filters allowed;
  attempts out of order, their recipients dropped, an internal field shown, and the worker not storing recipients;
  the feed including unsubscribes, oldest first, a `before` page not reversed, `after` paging the wrong way, the type
  not mapped, the email or recipient filter ignored or case-sensitive, any event accepted as a cursor, unchecked
  `email_id` and `type`, and no `email_id` on events.
- `webhooks.test.ts` (WP 2.3, 16 tests): endpoints conforming to the contract (the secret shown once, in the secret
  store and not the database, removed with the endpoint); URL and event validation (`http`, `localhost`, private,
  link-local and metadata addresses, `.internal`, dotless hosts, credentials, unknown and repeated events), the plan
  feature, the endpoint limit, sending keys, other tenants, and no secret store (`503`); fan-out only to subscribed,
  enabled endpoints, nothing for a rolled-back event, and events written under RLS by the API (scheduled, canceled);
  a delivery to an HTTPS receiver verified with the `standardwebhooks` library against the contract's payload schema
  (`webhook-id` the event id, To and Cc but never Bcc in `to`, no internal fields), the delivery log and its paging;
  bounce details and message-level events (`recipient` `""`); retries with jitter, the same bytes and `webhook-id`
  even after the message changed, failed after the last attempt, and both operator replays (one delivery, and every
  failed one of an endpoint, with `since`); the customer replay of contract v1.1 (succeeded and failed deliveries
  sent again with the same body and `webhook-id`, `409` while in progress, other endpoints and tenants `404`, sending
  keys `403`); timeouts, refused connections and redirects; hosts that resolve to private addresses
  never called; rotation (both signatures during the overlap, then the new one only; a second rotation removes the
  oldest secret); disabled and deleted endpoints; three workers at once delivering each once, and a lapsed lease taken
  again; a replay winning over a stale result; a secret-store outage not counted as an attempt, and a vanished event.
  Mutation checks, together with the worker's own tests, each caught (53): no `SKIP LOCKED`, disabled endpoints or
  deliveries not yet due claimed, no lease, no replay guard, the payload rebuilt on each attempt, internal errors
  counted, the previous secret ignored or still signing after it expired, the delivery id as `webhook-id`, `3xx` as
  success, no attempt limit, no jitter, the wrong backoff step, the address check off or only on the first address,
  `http` or credentials allowed, IPv4-mapped addresses or link-local IPv4 allowed, no pinned lookup, no timeout, the
  signature over the wrong content or with the undecoded secret, Bcc in `to`, the wrong bounce type, internal fields
  sent, the wrong `message_id`, `http`, private, dotless or `.internal` URLs accepted, unknown events accepted, no plan
  check, no endpoint limit, secrets left in the store on delete or on a second rotation, no overlap, the secret shown
  by `GET`, replay keeping the attempts, replay-failed ignoring `since` or replaying successes, fan-out ignoring the
  subscription, the enabled flag or the tenant, `accepted` announced, and the body stored as `jsonb`; and for the customer replay: any state replayable, the endpoint not checked, the
  attempts kept, `409` answered as `404`, no security event, and the service role used instead of the tenant's.
- `warmup.test.ts` (WPs 1.5, 5.4 part, 20 tests): the daily limit reserved and settled; 30 concurrent senders of 10
  recipients against a limit of 200 (exactly 20 sent); per-provider limits and health (Gmail, a Workspace domain by
  MX, the MX cache); IP pools by most room; per-pool health from bounce events (soft bounces not counted); the own
  MTA path with the pool header, DKIM still passing and `ip_pool` recorded; one IP without the header; overflow to
  the relay; the own MTA unavailable (relay, no header, room given back); the hold until the next day; only accepted
  recipients counted; the broadcast share for marketing; dedicated routing (the owner only on its pools, the others
  never); a dedicated pool missing from the settings; the operator rules, and the app role denied the warm-up tables.
  Mutation checks, each caught (22): the limit not enforced, no row lock, the broadcast share or group limits
  ignored, `settle` releasing nothing, the first pool always, a dedicated organization falling back to shared pools,
  others using dedicated pools, health ignoring the pool, soft bounces counted, group health counting everyone, no
  halving, a stale MX cache trusted, the pool header to every transport, every recipient counted, no overflow,
  `ip_pool` not recorded, marketing not a broadcast, the production guard off, the last shared pool assignable, the
  plan feature not checked, and a downgrade keeping a dedicated IP.
