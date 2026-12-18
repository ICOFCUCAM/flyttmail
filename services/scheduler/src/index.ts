import type { Queue } from 'bullmq';
import type pg from 'pg';
import { sendQueue, STREAMS, streamOfTopic, type SendJob, type Stream } from '@flyttmail/queues';

// The data plane's bookkeeping (architecture spec §3, §4, §7). Everything here runs as flyttmail_service, which
// bypasses row-level security, so every statement names the organization of the row it touches. Each step takes its
// rows with FOR UPDATE SKIP LOCKED: several scheduler processes can run side by side without doing work twice.

export type SendQueues = Map<Stream, Queue<SendJob>>;

/** How long a published job is kept in Redis; the same outbox row published twice in that time is one job. */
const KEEP_COMPLETED_SECONDS = 24 * 3600;

async function transaction<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/**
 * Outbox relay (DD-06). Publishes unpublished outbox rows to their send queue and marks them published, in one
 * transaction: if Redis takes the jobs and the commit fails, the rows are published again under the same job ids,
 * which BullMQ ignores, and the worker is idempotent on the message anyway. An `accepted` message becomes `queued`.
 *
 * The status change happens before the jobs exist, while this transaction holds the message row: a worker that is
 * quick to take the job waits for the commit and then sees `queued`.
 */
export async function relayOutbox(pool: pg.Pool, queues: SendQueues, limit = 200): Promise<number> {
  return transaction(pool, async (c) => {
    const topics = STREAMS.map(sendQueue);
    const rows = (
      await c.query<{ id: string; organization_id: string; topic: string; payload: { message_id: string } }>(
        `SELECT id, organization_id, topic, payload FROM flyttmail.outbox
         WHERE published_at IS NULL AND topic = ANY($1) ORDER BY id LIMIT $2 FOR UPDATE SKIP LOCKED`,
        [topics, limit],
      )
    ).rows;
    if (rows.length === 0) return 0;
    const jobs = new Map<Stream, Parameters<Queue<SendJob>['addBulk']>[0]>();
    for (const r of rows) {
      const stream = streamOfTopic(r.topic)!;
      const queued = await c.query(
        `UPDATE flyttmail.messages SET message_status = 'queued', updated_at = now()
         WHERE id = $1 AND organization_id = $2 AND message_status = 'accepted' RETURNING id`,
        [r.payload.message_id, r.organization_id],
      );
      if (queued.rowCount) {
        await c.query("INSERT INTO flyttmail.email_events (organization_id, message_id, type) VALUES ($1, $2, 'queued')", [r.organization_id, r.payload.message_id]);
      }
      const list = jobs.get(stream) ?? [];
      list.push({
        name: 'send',
        data: { message_id: r.payload.message_id, organization_id: r.organization_id },
        // Infrastructure failures (database down) are retried by BullMQ; delivery retries are rows (retry_jobs).
        opts: { jobId: `outbox-${r.id}`, attempts: 10, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: { age: KEEP_COMPLETED_SECONDS }, removeOnFail: { age: 7 * 24 * 3600 } },
      });
      jobs.set(stream, list);
    }
    for (const [stream, list] of jobs) {
      const q = queues.get(stream);
      if (!q) throw new Error(`no queue for stream ${stream}`);
      await q.addBulk(list);
    }
    await c.query('UPDATE flyttmail.outbox SET published_at = now() WHERE id = ANY($1)', [rows.map((r) => r.id)]);
    return rows.length;
  });
}

/** Scheduled mail whose time has come: `scheduled` → `queued`, with an outbox row for the relay. */
export async function promoteScheduled(pool: pg.Pool, limit = 500): Promise<number> {
  return transaction(pool, async (c) => {
    const due = (
      await c.query<{ message_id: string; organization_id: string }>(
        `SELECT message_id, organization_id FROM flyttmail.scheduled_messages
         WHERE send_at <= now() AND enqueued_at IS NULL ORDER BY send_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      )
    ).rows;
    let promoted = 0;
    for (const d of due) {
      const m = await c.query<{ stream: Stream }>(
        `UPDATE flyttmail.messages SET message_status = 'queued', updated_at = now()
         WHERE id = $1 AND organization_id = $2 AND message_status = 'scheduled' RETURNING stream`,
        [d.message_id, d.organization_id],
      );
      await c.query('UPDATE flyttmail.scheduled_messages SET enqueued_at = now() WHERE message_id = $1', [d.message_id]);
      if (!m.rowCount) continue;
      await c.query("INSERT INTO flyttmail.email_events (organization_id, message_id, type) VALUES ($1, $2, 'queued')", [d.organization_id, d.message_id]);
      await c.query('INSERT INTO flyttmail.outbox (organization_id, topic, payload) VALUES ($1, $2, $3)', [d.organization_id, sendQueue(m.rows[0].stream), { message_id: d.message_id }]);
      promoted++;
    }
    return promoted;
  });
}

/** Deferred mail whose retry is due: an outbox row for the relay. The retry row goes; the worker writes the next. */
export async function promoteRetries(pool: pg.Pool, limit = 500): Promise<number> {
  return transaction(pool, async (c) => {
    const due = (
      await c.query<{ id: string; organization_id: string; ref_id: string }>(
        `SELECT id, organization_id, ref_id FROM flyttmail.retry_jobs
         WHERE kind = 'delivery' AND run_at <= now() ORDER BY run_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [limit],
      )
    ).rows;
    let promoted = 0;
    for (const d of due) {
      await c.query('DELETE FROM flyttmail.retry_jobs WHERE id = $1', [d.id]);
      const m = await c.query<{ stream: Stream }>("SELECT stream FROM flyttmail.messages WHERE id = $1 AND organization_id = $2 AND message_status = 'deferred'", [d.ref_id, d.organization_id]);
      if (!m.rowCount) continue;
      await c.query('INSERT INTO flyttmail.outbox (organization_id, topic, payload) VALUES ($1, $2, $3)', [d.organization_id, sendQueue(m.rows[0].stream), { message_id: d.ref_id }]);
      promoted++;
    }
    return promoted;
  });
}

/**
 * A message left in `sending` means a worker stopped mid-send. The body may have reached the server, so it is never
 * sent again: it becomes `delivery_uncertain` with a dead letter for an operator (plan §3.5, architecture spec §4).
 */
export async function sweepAbandoned(pool: pg.Pool, olderThanSeconds = 900): Promise<number> {
  return transaction(pool, async (c) => {
    const lost = (
      await c.query<{ id: string; organization_id: string }>(
        `UPDATE flyttmail.messages SET message_status = 'delivery_uncertain', updated_at = now()
         WHERE id IN (SELECT id FROM flyttmail.messages WHERE message_status = 'sending' AND updated_at < now() - make_interval(secs => $1)
                      FOR UPDATE SKIP LOCKED)
         RETURNING id, organization_id`,
        [olderThanSeconds],
      )
    ).rows;
    for (const m of lost) {
      await c.query("INSERT INTO flyttmail.email_events (organization_id, message_id, type, data) VALUES ($1, $2, 'delivery_uncertain', $3)", [m.organization_id, m.id, { reason: 'worker_stopped' }]);
      await c.query("INSERT INTO flyttmail.dead_letters (organization_id, kind, ref_id, reason) VALUES ($1, 'delivery', $2, 'delivery_uncertain: a worker stopped mid-send; reconcile before any resend')", [m.organization_id, m.id]);
    }
    return lost.length;
  });
}

/** One pass of everything, in the order that lets due work reach the queue in the same pass. */
export async function tick(pool: pg.Pool, queues: SendQueues): Promise<{ scheduled: number; retries: number; relayed: number }> {
  const scheduled = await promoteScheduled(pool);
  const retries = await promoteRetries(pool);
  let relayed = 0;
  for (let n = await relayOutbox(pool, queues); n > 0; n = await relayOutbox(pool, queues)) relayed += n;
  return { scheduled, retries, relayed };
}
