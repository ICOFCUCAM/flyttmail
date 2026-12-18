# services/webhook-worker/

Signed webhook delivery with retries, a delivery log and replay (WP 2.3). Ported from the webhook part of the
prototype's `prototype/src/worker.ts`, onto PostgreSQL. It runs as `flyttmail_service`.

- **Work package:** WP 2.3 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md)). Endpoints are managed
  through the API (`/v1/webhooks`, [`apps/api`](../../apps/api/README.md)); this worker only delivers.
- **Contract:** the `WebhookEventPayload` and the signing scheme of
  [`packages/api-contracts`](../../packages/api-contracts/README.md) (CD-04, CD-05).

## How a delivery is made

1. **Created with the event.** A trigger on `email_events` (migration 0006, architecture DD-15) inserts one
   `webhook_deliveries` row for each enabled endpoint of the event's organization that subscribes to its type (or to
   `*`), in the transaction that records the event. An event that is rolled back announces nothing; an event that is
   committed is never lost, whether or not Redis or this worker is running. One delivery per endpoint and event
   (`UNIQUE (endpoint_id, event_id)`).
2. **Claimed.** The worker takes due deliveries of enabled endpoints with `FOR UPDATE … SKIP LOCKED` and, in the same
   statement, counts the attempt and moves `next_attempt_at` 60 seconds ahead. That is a lease: a worker that stops
   mid-request leaves the delivery to be taken again when the lease runs out. Several workers never send the same
   attempt; delivery is at least once, and receivers de-duplicate on `webhook-id`.
3. **Built once.** On its first attempt the payload is built from the event and its message and stored, as text, in
   `webhook_deliveries.payload`; every retry and replay sends exactly those bytes. (Not `jsonb`: it reorders keys,
   and the signature covers the bytes.)
4. **Signed.** Standard Webhooks: `webhook-id` (the event id, the same on every retry, CD-05), `webhook-timestamp`
   (Unix seconds, at this attempt) and `webhook-signature: v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`, keyed
   with the base64-decoded part of the `whsec_` secret. During a rotation both secrets sign, space-separated; a match on
   either is valid.
5. **Posted** (below), and the outcome recorded: any `2xx` is `succeeded`; anything else, a timeout or a connection
   error is a failed attempt.
6. **Retried** after attempts 1–7 with full jitter on the caps 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 10 h (about 27 hours
   in all); after attempt 8 the delivery is `failed`. The result is recorded only if the delivery was not replayed
   meanwhile (`attempts` still the claimed value): a replay wins over a stale result.

| Case | What happens |
|------|--------------|
| The secret store or the database fails before the request | FlyttMail's fault, not the receiver's: the attempt is not counted, `last_error` is `internal error; retrying`, and it goes again in 60 s |
| The message and its events were deleted before the first attempt | `failed`, `the event no longer exists` (nothing to send) |
| The endpoint is disabled | Its deliveries wait and go when it is enabled again; no new ones are created while it is disabled |
| The endpoint is deleted | Its deliveries are deleted with it (contract) |

## The request (server-side request forgery)

Webhook URLs are the customer's, so a request must not reach anything inside FlyttMail's networks.

- `https` only, no credentials in the URL; the API also refuses `localhost`, `*.localhost`, `*.internal`, `*.local`,
  dotless names and private addresses when an endpoint is created or changed.
- The host is resolved once; **every** address it resolves to must be public (loopback, RFC 1918, carrier-grade NAT,
  link-local including cloud metadata `169.254.169.254`, documentation, benchmarking, multicast, reserved, IPv6
  unique-local and link-local, NAT64, 6to4, Teredo, and IPv4-mapped IPv6 judged as the IPv4 address it carries). The
  connection then goes to that vetted address, with TLS checked against the host name: a DNS server that answers
  differently a second time (rebinding) is never asked again.
- Redirects are not followed (a `3xx` is a failed attempt); 10 s for the whole exchange; the response body is read and
  dropped.
- `WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` lifts the address check for development and tests; the process refuses to start
  with it when `NODE_ENV=production`.

## The payload

The contract's `WebhookEventPayload`: `{object: "event", id, type, created_at, data}`, where `data` has `email_id`,
`message_id` (`<id@domain>`, as sent), `recipient` (the address the event is about, or `""` for an event about the
whole message: scheduled, canceled, an uncertain hand-over, a redacted complaint), `to` (the To addresses, never Bcc),
`from`, `subject`, `stream`, `tags`, and the type's own object: `bounce` (`type` permanent, transient or undetermined,
`smtp_code`, `status`, `diagnostic`), `complaint`, `failure`, `delay`, `delivery`, `suppression`, `uncertain`,
`scheduled_at` or `click`. Internal details of an event (transport names, IP pools) are never sent.

| Stored event | Webhook type |
|--------------|--------------|
| `scheduled`, `sent`, `delivered`, `delivery_uncertain`, `bounced`, `complained`, `failed`, `suppressed`, `canceled`, `opened`, `clicked` | `email.<type>` |
| `deferred` | `email.delivery_delayed` |
| `accepted`, `queued` | Not announced (internal steps) |
| `unsubscribed` | Not announced here; `contact.unsubscribed` comes with contacts (WP 3.x) |

`domain.verified`, `domain.failed` and `domain.dns_changed` come from domain checks (WP 1.2, migration 0007): a check
that changes a domain's standing creates the deliveries in its transaction, as for email events. `data` is the domain
(`object: "domain"`, `id`, `name`, `status`, each record's `purpose`, `type`, `name` and `status`, `created_at`,
`verified_at`, `last_checked_at`); the record values are not repeated.

## Run

```bash
DATABASE_URL=… DATABASE_ROLE=flyttmail_service OPENBAO_ADDR=… OPENBAO_ROLE_ID=… OPENBAO_SECRET_ID=… npm start --workspace @flyttmail/webhook-worker
```

| Variable | Required | Meaning |
|----------|----------|---------|
| `DATABASE_URL` | yes | Must act as `flyttmail_service` (`DATABASE_ROLE` to `SET ROLE` on connect); `DATABASE_POOL` default 5 |
| `OPENBAO_ADDR`, `OPENBAO_ROLE_ID`, `OPENBAO_SECRET_ID` (`OPENBAO_KV_MOUNT`, `OPENBAO_TRANSIT_MOUNT`) | one store | Where the API writes the signing secrets; the worker only reads them. Kept in the deployment's secret injection, never in the repository |
| `LOCAL_SECRETS_FILE`, `LOCAL_SECRETS_KEY` | one store | The self-hosted encrypted file store instead (the API's must be the same file) |
| `WEBHOOK_BATCH` | no | Deliveries claimed per pass; default 20 (a full batch goes again at once) |
| `WEBHOOK_POLL_MS` | no | Wait between passes that found less than a batch; default 1000 |
| `WEBHOOK_MAX_ATTEMPTS` | no | Default 8 |
| `WEBHOOK_ALLOW_PRIVATE_NETWORKS` | no | `true` for development only; refused in production |

Several worker processes can run side by side.

## Test

```bash
npm test --workspace @flyttmail/webhook-worker
```

3 tests, no database: signatures checked with the `standardwebhooks` library (including two secrets), the private
address table, and the request itself against a local HTTPS receiver (`test/receiver.ts`, exported as
`@flyttmail/webhook-worker/testing`): `http` and credentials refused, private and mixed DNS answers refused without a
request, an untrusted certificate, a `302` returned and not followed, and a timeout. The end-to-end tests, from a send
through the API and the delivery worker to a signed delivery, retries, rotation and replay, are in
[`apps/api/test/webhooks.test.ts`](../../apps/api/test/webhooks.test.ts) (see the API README).

## Replay and what is not built yet

- Replay: customers replay one delivery with `POST /v1/webhooks/{id}/deliveries/{delivery_id}/replay` (contract v1.1,
  approved 2026-12-18); bulk replay of an endpoint's failed deliveries is an operator route on the API.
- Disabling an endpoint automatically after days of failures, and telling the customer, comes with notifications.
- The Resend-compatible webhook payloads (`/api/resend/v1`, WP 2.2) are built from the same deliveries when that
  surface is built.
