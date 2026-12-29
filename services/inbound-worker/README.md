# services/inbound-worker/

Bounce and complaint ingestion for FlyttMail's own MTA: the delivery status notifications (DSNs, RFC 3464) and
feedback-loop complaint reports (ARF, RFC 5965) that Postfix receives become events, recipient and message states and
suppressions. Ported from the prototype's `prototype/src/services/dsn.ts`, `arf.ts` and the `/feedback/mta` route of
`routes/public.ts`. It is a separate process and deployment boundary because it reads untrusted mail from the internet
(architecture spec §6); it runs as `flyttmail_service`.

- **Work package:** WP 1.5 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md)); customer inbound routes
  are WP 5.3 and not built here yet.

## Endpoint

`POST /feedback/mta/{MTA_FEEDBACK_TOKEN}?rcpt=<envelope recipient>`, `Content-Type: message/rfc822`, body the piped
message. The MTA's pipe ([`infrastructure/mta/files/dsn-forward`](../../infrastructure/mta/files/dsn-forward)) posts
every message for `bounce+<message id>@bounces.<domain>` and for `fbl@<MTA host>` here.

| Answer | When | The pipe |
|--------|------|----------|
| `200 {"outcome":"processed","events":n}` | Applied; `events` is 0 for a report applied before | Drops the message |
| `200 {"outcome":"ignored","reason":…}` | Not a FlyttMail report, or one that does not match its message | Drops it; mail to `fbl@` is forwarded to the ops mailbox |
| `400`, `413`, `415` | No `rcpt` or body, over `MAX_MESSAGE_BYTES` (10 MB), not `message/rfc822` | Drops it (logged) |
| `404` | Wrong token (or path) | Keeps it and retries: a configuration error loses no report |
| `503` | The database is unreachable, or anything else failed | Keeps it and retries |

`GET /health` answers `200`.

## Rules

| Report | Effect |
|--------|--------|
| DSN `delivered`, `relayed`, `expanded` | Event `delivered`; recipient `delivered` |
| DSN `delayed` | Event `deferred` (the API shows `email.delivery_delayed`) with `type: soft`. The recipient stays `sent` and the message is **not** made `deferred`: the MTA retries, not the worker, and a deferred message without a retry row could be claimed and sent again (architecture DD-12) |
| DSN `failed`, status 5.x.x | Event `bounced`, `type: hard`; recipient `bounced`; suppression `hard_bounce` for every stream, as the worker's hard bounces |
| DSN `failed`, status 4.x.x (expired in the queue) | Event `bounced`, `type: soft`; recipient `bounced`; no suppression |
| ARF `abuse`, `fraud`, `virus`, `other` | Event `complained`; recipient `complained`; suppression `complaint` for every stream. Other feedback types (`not-spam`) are ignored |

- **Matching.** A DSN is found from the VERP recipient. It must agree with its message: the return-path host is
  `<return_path_subdomain>.<domain>` of the message's domain, the envelope id (the worker sends the message id as
  `ENVID`), if present, is the message id, and each reported recipient is one the message went to. A complaint is
  found from the original's `X-Flyttmail-Id` (or `X-<HEADER_PREFIX>-Id`), else `Message-ID` (`<id@domain>`), else the VERP sender; its recipient
  from `Original-Rcpt-To`, else the original's `To`/`Cc`. Microsoft redacts recipients: a single-recipient message is
  still attributed; a multi-recipient one is recorded without a recipient (it counts toward the complaint rate of the
  organization and of the IP pool, but nobody is suppressed).
- **Only sent mail.** A report changes only a message that was handed over (`sent`, `delivered`, `bounced`,
  `complained`, `delivery_uncertain`) and only its recipients that were. A report about a `delivery_uncertain`
  message is the evidence that it went out: its recipients are updated, and once all are accounted for the message
  becomes `sent` or `delivered` (the dead letter stays for the record).
- **Message state** (plan §3.4, never more than the evidence shows): any complaint → `complained`; else any recipient
  delivered → `delivered`; else every recipient settled and one bounced → `bounced`. A complaint is the last word on a
  recipient: a later delivery report does not take it back.
- **Once.** The MTA retries a pipe that timed out, so a report repeated for the same recipient and kind adds nothing.
  Each report is applied in one transaction with the message row locked (`FOR UPDATE`), then its recipients.
- **Audit.** Every applied report is kept as a `provider_events` row (provider `own_mta`, `dsn` or `arf`) with its
  parsed fields, not the raw message.
- Bounces and complaints count toward the warm-up health of the IP pool the message left from (`messages.ip_pool`,
  [`packages/warmup`](../../packages/warmup/README.md)).

## Run

```bash
DATABASE_URL=… DATABASE_ROLE=flyttmail_service MTA_FEEDBACK_TOKEN=… PORT=3002 npm start --workspace @flyttmail/inbound-worker
```

| Variable | Required | Meaning |
|----------|----------|---------|
| `DATABASE_URL` | yes | Must act as `flyttmail_service` (`DATABASE_ROLE` to `SET ROLE` on connect); `DATABASE_POOL` default 5 |
| `MTA_FEEDBACK_TOKEN` | yes | The secret path segment, at least 32 characters. Kept in OpenBao and the deployment's encrypted env, never in the repository. The MTA hosts get `https://<this host>/feedback/mta/<token>` in `/etc/flyttmail/feedback-url` ([MTA README](../../infrastructure/mta/README.md) step 5) |
| `PORT`, `HOST` | no | Default `3002`, `0.0.0.0`; put TLS in front (the token is in the path) |
| `MAX_MESSAGE_BYTES` | no | Default 10 MB |
| `HEADER_PREFIX` | no | White label: a complaint's original is matched by `X-<prefix>-Id`, then by FlyttMail's `X-Flyttmail-Id` (mail sent before a rename). Default `Flyttmail` ([delivery worker](../delivery-worker/README.md#white-label-self-hosted)) |

## Test

```bash
npm test --workspace @flyttmail/inbound-worker
```

4 tests, no database: the DSN, VERP and ARF parsers with the prototype's fixtures (`test/fixtures.ts`, exported as
`@flyttmail/inbound-worker/testing`), and the start-up checks. The end-to-end tests, from a send through the API and
the delivery worker to the reports and what the customer then sees, are in
[`apps/api/test/feedback.test.ts`](../../apps/api/test/feedback.test.ts).

## Known limits

- **SES feedback (SNS) is not ported.** The prototype's `/feedback/ses` route waits on the SES decision (`D-23`).
- **No webhooks yet.** Events are recorded; sending them to customers is the webhook worker's (WP 2.3).
- **Customer inbound mail** (routes, parsing, attachments; WP 5.3) is not built.
- **One MTA reports to one system.** The pipe posts to one URL; an MTA used by both the prototype and the new stack
  must point at the one that sends through it (the other ignores the ids it does not know).
