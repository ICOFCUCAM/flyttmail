# packages/queues/

The send queues' names, the job shape and the Redis connection options, shared by the scheduler (producer) and the
delivery worker (consumer).

- **Work packages:** WPs 1.9, 2.1 ([Implementation Register](/docs/IMPLEMENTATION_REGISTER.md))

| Export | What |
|--------|------|
| `STREAMS`, `Stream` | `transactional`, `marketing`: one queue each, so marketing volume never delays transactional mail (plan §2.2) |
| `sendQueue(stream)` | `send.<stream>`, as the outbox topics and the architecture spec name them |
| `SendJob` | `{message_id, organization_id}`; the worker reads everything else from PostgreSQL |
| `redisOptions(url)` | BullMQ connection options from `redis://` / `rediss://` (TLS), with `maxRetriesPerRequest: null` as BullMQ workers need |

The queue is only a delivery mechanism: every job is backed by a PostgreSQL row (outbox, `scheduled_messages`,
`retry_jobs`).
