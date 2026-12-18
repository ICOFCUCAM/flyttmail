import { DelayedError, Worker, type ConnectionOptions } from 'bullmq';
import { sendQueue, type SendJob, type Stream } from '@flyttmail/queues';
import { deliverMessage, type DeliveryDeps } from './deliver.ts';

/** How long a suspended organization's mail waits before the job looks again. */
export const HOLD_MS = 15 * 60_000;

/**
 * One BullMQ worker per stream (plan §2.2: separate pools, so a broadcast never delays a password reset). A job that
 * throws (database or secret store unreachable) is retried by BullMQ; delivery retries are durable rows instead.
 */
export function startWorkers(deps: DeliveryDeps, opts: { connection: ConnectionOptions; streams: Stream[]; concurrency: Partial<Record<Stream, number>>; holdMs?: number; prefix?: string }): Worker<SendJob>[] {
  return opts.streams.map(
    (stream) =>
      new Worker<SendJob>(
        sendQueue(stream),
        async (job, token) => {
          const outcome = await deliverMessage(deps, job.data);
          if (outcome === 'held') {
            await job.moveToDelayed(Date.now() + (opts.holdMs ?? HOLD_MS), token);
            throw new DelayedError();
          }
          return outcome;
        },
        { connection: opts.connection, prefix: opts.prefix, concurrency: opts.concurrency[stream] ?? (stream === 'transactional' ? 10 : 5) },
      ),
  );
}
