# services/delivery-worker/

Consumes the send queues, builds and DKIM-signs each message, hands it to a transport, and records what happened:
attempts, per-recipient outcomes, retries, suppressions and dead letters.

- **Work packages:** WPs 1.5 (delivery part), 1.9, 2.1 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))
- **Ported from:** `prototype/src/worker.ts` (`processEmail`, `buildMail`)
- **Status:** built and tested (2026-12-18); not deployed (needs PostgreSQL `I-01`/`D-11` and Redis `I-02`).

## What one job does

A job names a message (`{message_id, organization_id}`); everything else is read from PostgreSQL as
`flyttmail_service`, and every statement names the organization.

1. **Claim.** `SELECT … FOR UPDATE`, then `accepted`/`queued`/`deferred` → `sending`. Anything else (sent, canceled,
   `delivery_uncertain`, already `sending`) is left alone, so a job delivered twice sends once. A `deferred` message
   is claimed only once its retry row is gone (the scheduler takes it when due), so a stray job cannot cut the
   backoff short. A suspended organization's mail is **held**: the job is put back for 15 minutes (`HOLD_MS`) and the
   message stays queued. A closed organization's mail fails.
2. **Prepare.** The domain, the waiting recipients, suppressions (first attempt only; a suppression for another
   stream does not apply), the content document and attachments from the content store, and the DKIM keys through
   the secret store (`*_ref` columns, WP 0.4). Missing content or domain: the message fails with a dead letter. A
   domain that was deleted or is no longer `verified` (its records were removed, WP 1.2): the message fails with the
   reason `domain_deleted` or `domain_not_verified`, without a dead letter, and nothing is sent. Any
   other error (database, secret store) puts the message back as it was and BullMQ retries the job.
3. **Build** (`message.ts`). RFC 5322 with CRLF, `Message-ID: <id@domain>`, `X-Flyttmail-Id`,
   `Feedback-ID: <campaign|tx>:<org>:flyttmail` (both renamed by `HEADER_PREFIX`, see White label); Bcc only in the envelope, never a header. Signed with the
   customer's key first (DMARC alignment), then FlyttMail's own key if `PLATFORM_DKIM_*` is set (feedback loops);
   `Feedback-ID` is in the signed headers. Envelope sender: VERP `bounce+<id>@<return_path_subdomain>.<domain>`.
4. **Send** through the transport chain. **The duplicate rule** (plan §3.5, AC-2.02): the next transport is tried
   only if this one was *unavailable* before the body was sent (connect, TLS, auth, `MAIL FROM`, the `DATA` command).
   If the body was sent, or was being sent, and no final reply came, the message is `delivery_uncertain`, with an
   event and a dead letter: no other transport, and no later job, sends it again.
5. **Record**, in one transaction: a `delivery_attempts` row per transport tried (stage, outcome, reply, chain and
   position, and each recipient's answer for the message log, migration 0008), then per recipient: `sent`; `bounced` (5xx at `RCPT TO`; suppressed for every stream as
   `hard_bounce`); `failed` (the message refused after the body: not the address's fault, no suppression); or
   `deferred` (4xx, or every transport unavailable). Deferred recipients get a `retry_jobs` row with full jitter on
   the schedule 1m, 5m, 15m, 1h, 3h, 6h, 12h, 24h; after `MAX_ATTEMPTS` (8) they fail with a dead letter. The message
   ends `sent` (any recipient sent), `bounced`, `suppressed` (all suppressed) or `failed`.

A worker that dies mid-send leaves the message `sending`; the scheduler's sweep makes it `delivery_uncertain`.

## Transports

| Name | What |
|------|------|
| `smtp` | An SMTP relay: FlyttMail's own Postfix (ADR-006, `infrastructure/mta`). STARTTLS required unless `SMTP_REQUIRE_TLS=false`; DSNs asked for (ENVID = message id) with `SMTP_DSN=true`. The session's stage is followed from nodemailer's transaction log, reply by reply (PIPELINING sends `MAIL FROM`, `RCPT TO` and `DATA` together) |
| `relay` | A second SMTP relay (`RELAY_SMTP_*`, no DSNs) for mail that does not fit the own IPs' warm-up limits |
| `log` | Development: writes `<id>.eml` to `LOG_TRANSPORT_DIR` and accepts every recipient. Sends nothing |

`TRANSPORTS=smtp,relay` is a chain in priority order; a name given twice is refused. Choosing transports per message
(the router, WP 4.3) is not part of this worker yet.

## Warm-up and IP pools

The transports in `WARMUP_TRANSPORTS` (normally `smtp`, FlyttMail's own MTA) are limited by the warm-up rules of
[`packages/warmup`](../../packages/warmup/README.md). Before sending, the worker classifies the recipients' mailbox
providers and reserves room for the whole email in one pool; after the attempt, in the transaction that records it,
it gives back the room of every recipient the own MTA did not accept.

- **With room:** the chain is tried as configured. With IP pools, the raw message for a warm-up transport gets an
  unsigned `X-Flyttmail-Pool: <pool>` header in front of the signed headers; the MTA routes on it to that pool's
  IP and removes it (`infrastructure/mta`, `submission_header_checks`). The pool is recorded on the message
  (`messages.ip_pool`) and in the attempt's `routing_decision`.
- **Without room:** the warm-up transports are left out of the chain and the email overflows to the others (for
  example `relay`). If none is left, the email is held until the next UTC day (up to 20 minutes of jitter) with a
  `retry_jobs` row and a `deferred` event, reason `warmup_daily_limit`; this does not count as an attempt.
- **Production guard:** with `NODE_ENV=production`, the `smtp` transport and `SMTP_DSN=true` (the own MTA), the
  worker refuses to start unless `WARMUP_TRANSPORTS` is set: `smtp` while warming up, `none` once the IPs are warm.

The API reads the same `WARMUP_*` settings for `GET /admin/warmup` and `/admin/ip-pools`; they must match the
worker's.


## White label (self-hosted)

FlyttMail's own headers on outgoing mail take their name from one setting, so a self-hosted installation can send
under its own name. Set the same `HEADER_PREFIX` on the API, the delivery worker, the inbound worker and the MTA
(`infrastructure/mta`):

| Header | Default | With `HEADER_PREFIX=Acmemail` |
|--------|---------|-------------------------------|
| The email's id (bounce and complaint handling read it back) | `X-Flyttmail-Id` | `X-Acmemail-Id` |
| The sending IP pool (for the MTA only; removed before delivery) | `X-Flyttmail-Pool` | `X-Acmemail-Pool` |
| The last field of `Feedback-ID` (Gmail Postmaster Tools) | `…:flyttmail` | `…:acmemail` (or `FEEDBACK_ID_SENDER`) |

`HEADER_PREFIX` is 1 to 31 letters and digits, starting with a letter; `FEEDBACK_ID_SENDER` 1 to 40 letters, digits,
`.`, `_` or `-`. FlyttMail's own names keep working after a rename: complaints about mail sent before it are still
matched by `X-Flyttmail-Id`, the MTA still routes on `X-Flyttmail-Pool`, and customers may set neither namespace
(a customer's `X-…-Pool` would choose the sending IP). The other names on outgoing mail were already settings:
`HELO_HOSTNAME`, `PLATFORM_DKIM_DOMAIN`, `SPF_INCLUDE` and `BOUNCE_MX_HOST`; From, DKIM and the return path are the
customer's own domain.

## Run

```bash
DATABASE_URL=… REDIS_URL=redis://… TRANSPORTS=smtp SMTP_HOST=… HELO_HOSTNAME=… OPENBAO_ADDR=… OPENBAO_ROLE_ID=… OPENBAO_SECRET_ID=… npm start --workspace @flyttmail/delivery-worker
```

| Variable | Required | Meaning |
|----------|----------|---------|
| `DATABASE_URL` | yes | Must act as `flyttmail_service` (`DATABASE_ROLE` to `SET ROLE` on connect); `DATABASE_POOL` default 10 |
| `REDIS_URL` | yes | `redis://` or `rediss://` |
| `STREAMS` | no | `transactional,marketing` (default); one process per stream keeps the pools apart |
| `CONCURRENCY_TRANSACTIONAL`, `CONCURRENCY_MARKETING` | no | Default 10 and 5 |
| `OPENBAO_ADDR`, `OPENBAO_ROLE_ID`, `OPENBAO_SECRET_ID`, `OPENBAO_KV_MOUNT`, `OPENBAO_TRANSIT_MOUNT` | for keys in OpenBao | AppRole login |
| `LOCAL_SECRETS_FILE`, `LOCAL_SECRETS_KEY` | for the local store | Self-hosted fallback (WP 0.4) |
| `TRANSPORTS` | no | Default `log` |
| `SMTP_HOST`, `SMTP_PORT` (587), `SMTP_SECURE`, `SMTP_REQUIRE_TLS`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_DSN`, `SMTP_CA_FILE`, `HELO_HOSTNAME` | for `smtp` | The relay |
| `RELAY_SMTP_HOST`, `RELAY_SMTP_PORT` (587), `RELAY_SMTP_SECURE`, `RELAY_SMTP_REQUIRE_TLS`, `RELAY_SMTP_USER`, `RELAY_SMTP_PASSWORD` | for `relay` | The overflow relay |
| `WARMUP_TRANSPORTS` | in production with the own MTA | Transports limited by warm-up; empty or `none` = off |
| `WARMUP_SCHEDULE`, `WARMUP_GROWTH`, `WARMUP_TARGET_DAILY`, `WARMUP_BROADCAST_SHARE`, `WARMUP_MAX_BOUNCE_RATE`, `WARMUP_MAX_COMPLAINT_RATE`, `WARMUP_GROUPS`, `WARMUP_GROUP_SHARE`, `WARMUP_IP_POOLS` | no | See [`packages/warmup`](../../packages/warmup/README.md); defaults as in the prototype |
| `LOG_TRANSPORT_DIR` | no | Default `data/outbox` |
| `PLATFORM_DKIM_DOMAIN`, `PLATFORM_DKIM_SELECTOR`, `PLATFORM_DKIM_KEY_REF` | no | The second signature; the key by reference |
| `CONTENT_DIR` | no | The API's content store directory (local profile); default `data/content` |
| `MAX_ATTEMPTS` | no | Default 8 |
| `HEADER_PREFIX`, `FEEDBACK_ID_SENDER` | no | White label: `X-<prefix>-Id`, `X-<prefix>-Pool` and the `Feedback-ID` sender (below). Default `Flyttmail`, `flyttmail` |

Passwords and keys come from the deployment's secret injection; never from the repository.

## Test

```bash
npm test --workspace @flyttmail/delivery-worker
```

28 tests, no database needed: the SMTP transport against a scripted SMTP server (`test/smtp-script.ts`, exported as
`@flyttmail/delivery-worker/testing`) with and without PIPELINING — accepted, `RCPT TO` 5xx and 4xx per address,
every address refused, final reply 5xx and 4xx, a drop after the body and in the middle of it (uncertain), the `DATA`
command refused or dropped, `MAIL FROM` refused, nothing listening (unavailable), DSN parameters — and the built
message, with both DKIM signatures verified by mailauth — and the start-up checks (`test/main.test.ts`: the production
guard, invalid warm-up settings, a transport named twice). The end-to-end tests are in
[`apps/api/test/delivery.test.ts`](../../apps/api/test/delivery.test.ts) and, for warm-up,
[`apps/api/test/warmup.test.ts`](../../apps/api/test/warmup.test.ts).

## Known limits

- **Reports come from the inbound worker.** This worker records what the relay answered (`sent`, synchronous
  bounces). `delivered`, asynchronous `bounced` and `complained` come only from the MTA's reports, which
  [`services/inbound-worker`](../inbound-worker/README.md) ingests.
- **One transport chain for all mail**; the router (WP 4.3) picks per message later.
