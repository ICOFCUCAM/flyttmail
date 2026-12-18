// The send queues (architecture spec §3): one per stream, so marketing volume never delays transactional mail
// (plan §2.2). BullMQ on Redis. The queue is a delivery mechanism only: every job is backed by a Postgres row
// (outbox, scheduled_messages, retry_jobs), so losing Redis loses no mail; the relay publishes again.

export type Stream = 'transactional' | 'marketing';

export const STREAMS: readonly Stream[] = ['transactional', 'marketing'];

/** Queue names as in the architecture spec. `.` is fine in BullMQ names; `:` is not. */
export const sendQueue = (stream: Stream) => `send.${stream}`;

export function streamOfTopic(topic: string): Stream | undefined {
  return STREAMS.find((s) => sendQueue(s) === topic);
}

/** A send job names the message; the worker reads everything else from the database. */
export interface SendJob {
  message_id: string;
  organization_id: string;
}

/** BullMQ connection options from a redis:// or rediss:// URL. */
export function redisOptions(url: string) {
  const u = new URL(url);
  if (u.protocol !== 'redis:' && u.protocol !== 'rediss:') throw new Error('REDIS_URL must be redis:// or rediss://');
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username ? decodeURIComponent(u.username) : undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    db: u.pathname.length > 1 ? Number(u.pathname.slice(1)) : 0,
    tls: u.protocol === 'rediss:' ? {} : undefined,
    // BullMQ workers block on Redis; they must retry forever rather than give up on a request.
    maxRetriesPerRequest: null,
  };
}
