# services/scheduler/

Outbox relay and scheduler: publishes committed sends to the queues, promotes due scheduled mail and retries, and
finds sends a worker never finished.

- **Work packages:** WPs 1.9, 2.1, 2.2, and the domain re-check of WP 1.2 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md)); automation
  steps (WP 3.3) come later.
- **Ported from:** `prototype/src/worker.ts` (scheduled and retry promotion)
- **Status:** built and tested (2026-12-18); not deployed (needs PostgreSQL `I-01`/`D-11` and Redis `I-02`).

## What one pass (`tick`) does

All as `flyttmail_service`; every step takes its rows `FOR UPDATE SKIP LOCKED`, so several scheduler processes can
run side by side without doing work twice.

| Step | What |
|------|------|
| `promoteScheduled` | Scheduled mail whose `send_at` has come: `scheduled` → `queued`, a `queued` event and an outbox row. A canceled one is marked enqueued and skipped |
| `promoteRetries` | Due `retry_jobs` rows (written by the delivery worker): the row is deleted and, if the message is still `deferred`, an outbox row is written |
| `relayOutbox` | Unpublished outbox rows → BullMQ jobs on `send.<stream>` (job id `outbox-<row id>`), then the rows are marked published, in one transaction. An `accepted` message becomes `queued`. If the commit fails after Redis took the jobs, the rows are published again under the same job ids and BullMQ ignores them; the worker is idempotent on the message anyway (DD-06) |
| `checkDueDomains` | Every `DOMAIN_CHECK_MS` (60 s): sending domains due a DNS check ([`packages/domains`](../../packages/domains/README.md), WP 1.2): verified ones every 24 hours, new ones hourly for three days, unanswered ones after an hour. Claimed with `SKIP LOCKED` as a 5-minute lease |
| `sweepAbandoned` | Every 60 s: a message `sending` for longer than `ABANDONED_AFTER_SECONDS` (900) means a worker stopped mid-send. The body may have reached the server, so it becomes `delivery_uncertain` with a dead letter; it is never resent |

Delivery retries and scheduled sends are rows in PostgreSQL, not delayed BullMQ jobs (architecture DD-11): losing
Redis loses no mail, no retry and no schedule; the next pass publishes again.

## Run

```bash
DATABASE_URL=… REDIS_URL=redis://… npm start --workspace @flyttmail/scheduler
```

| Variable | Required | Meaning |
|----------|----------|---------|
| `DATABASE_URL` | yes | Must act as `flyttmail_service` (`DATABASE_ROLE` to `SET ROLE` on connect) |
| `REDIS_URL` | yes | `redis://` or `rediss://` |
| `POLL_MS` | no | Pause between passes when there was nothing to do; default 1000 |
| `ABANDONED_AFTER_SECONDS` | no | Default 900 |
| `DOMAIN_CHECK_MS`, `DNS_TIMEOUT_MS` | no | How often to look for domains due a check (default 60000), and each lookup's timeout (default 3000) |

## Test

Tested end to end with the API and the delivery worker in
[`apps/api/test/delivery.test.ts`](../../apps/api/test/delivery.test.ts) (PostgreSQL and Redis).
