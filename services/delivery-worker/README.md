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
   the secret store (`*_ref` columns, WP 0.4). Missing content or domain: the message fails with a dead letter. Any
   other error (database, secret store) puts the message back as it was and BullMQ retries the job.
3. **Build** (`message.ts`). RFC 5322 with CRLF, `Message-ID: <id@domain>`, `X-Flyttmail-Id`,
   `Feedback-ID: <campaign|tx>:<org>:flyttmail`; Bcc only in the envelope, never a header. Signed with the
   customer's key first (DMARC alignment), then FlyttMail's own key if `PLATFORM_DKIM_*` is set (feedback loops);
   `Feedback-ID` is in the signed headers. Envelope sender: VERP `bounce+<id>@<return_path_subdomain>.<domain>`.
4. **Send** through the transport chain. **The duplicate rule** (plan §3.5, AC-2.02): the next transport is tried
   only if this one was *unavailable* before the body was sent (connect, TLS, auth, `MAIL FROM`, the `DATA` command).
   If the body was sent, or was being sent, and no final reply came, the message is `delivery_uncertain`, with an
   event and a dead letter: no other transport, and no later job, sends it again.
5. **Record**, in one transaction: a `delivery_attempts` row per transport tried (stage, outcome, reply, chain and
   position), then per recipient: `sent`; `bounced` (5xx at `RCPT TO`; suppressed for every stream as
   `hard_bounce`); `failed` (the message refused after the body: not the address's fault, no suppression); or
   `deferred` (4xx, or every transport unavailable). Deferred recipients get a `retry_jobs` row with full jitter on
   the schedule 1m, 5m, 15m, 1h, 3h, 6h, 12h, 24h; after `MAX_ATTEMPTS` (8) they fail with a dead letter. The message
   ends `sent` (any recipient sent), `bounced`, `suppressed` (all suppressed) or `failed`.

A worker that dies mid-send leaves the message `sending`; the scheduler's sweep makes it `delivery_uncertain`.

## Transports

| Name | What |
|------|------|
| `smtp` | An SMTP relay: FlyttMail's own Postfix (ADR-006, `infrastructure/mta`). STARTTLS required unless `SMTP_REQUIRE_TLS=false`; DSNs asked for (ENVID = message id) with `SMTP_DSN=true`. The session's stage is followed from nodemailer's transaction log, reply by reply (PIPELINING sends `MAIL FROM`, `RCPT TO` and `DATA` together) |
| `log` | Development: writes `<id>.eml` to `LOG_TRANSPORT_DIR` and accepts every recipient. Sends nothing |

`TRANSPORTS=smtp,log` is a chain in priority order. Choosing transports per message (the router, WP 4.3) and
choosing a sending IP (warm-up pools) are not part of this worker yet; see Known limits.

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
| `LOG_TRANSPORT_DIR` | no | Default `data/outbox` |
| `PLATFORM_DKIM_DOMAIN`, `PLATFORM_DKIM_SELECTOR`, `PLATFORM_DKIM_KEY_REF` | no | The second signature; the key by reference |
| `CONTENT_DIR` | no | The API's content store directory (local profile); default `data/content` |
| `MAX_ATTEMPTS` | no | Default 8 |

Passwords and keys come from the deployment's secret injection; never from the repository.

## Test

```bash
npm test --workspace @flyttmail/delivery-worker
```

26 tests, no database needed: the SMTP transport against a scripted SMTP server (`test/smtp-script.ts`, exported as
`@flyttmail/delivery-worker/testing`) with and without PIPELINING — accepted, `RCPT TO` 5xx and 4xx per address,
every address refused, final reply 5xx and 4xx, a drop after the body and in the middle of it (uncertain), the `DATA`
command refused or dropped, `MAIL FROM` refused, nothing listening (unavailable), DSN parameters — and the built
message, with both DKIM signatures verified by mailauth. The end-to-end tests are in
[`apps/api/test/delivery.test.ts`](../../apps/api/test/delivery.test.ts).

## Known limits

- **Warm-up and IP pools are not ported yet.** The prototype's warm-up limits, per-provider limits, per-IP pools and
  dedicated IPs (WP 1.5, WP 5.4 part) still live in `prototype/`. Until they are ported, this worker must not send
  production volume from own IPs.
- **No DSN or bounce ingestion.** Asynchronous bounces and complaints are the inbound worker's (WP 1.5 part,
  `services/inbound-worker`): `delivered`, asynchronous `bounced` and `complained` come only from that evidence.
- **One transport chain for all mail**; the router (WP 4.3) picks per message later.
