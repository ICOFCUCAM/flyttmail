import pg from 'pg';
import { Queue } from 'bullmq';
import { checkDueDomains, systemResolver } from '@flyttmail/domains';
import { redisOptions, sendQueue, STREAMS, type SendJob } from '@flyttmail/queues';
import { sweepAbandoned, tick, type SendQueues } from './index.ts';

// Runs the relay and scheduler loop. DATABASE_URL acts as flyttmail_service (DATABASE_ROLE to switch to it).
const env = process.env;
const required = (k: string) => env[k] || (console.error(`${k} is not set`), process.exit(1));
const role = env.DATABASE_ROLE;
if (role && !/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error('DATABASE_ROLE is not a plain role name');
const pool = new pg.Pool({ connectionString: required('DATABASE_URL'), max: 4, options: ['-c search_path=flyttmail,pg_temp', ...(role ? [`-c role=${role}`] : [])].join(' ') });
pool.on('error', (err) => console.warn(`idle database connection lost: ${err.message}`));
const connection = redisOptions(required('REDIS_URL'));
const queues: SendQueues = new Map(STREAMS.map((s) => [s, new Queue<SendJob>(sendQueue(s), { connection })]));
const pollMs = Number(env.POLL_MS ?? 1000);
const abandonedAfter = Number(env.ABANDONED_AFTER_SECONDS ?? 900);
// Sending domains due a DNS check (WP 1.2): verified ones every 24 hours, new or unanswered ones hourly.
const domainCheckMs = Number(env.DOMAIN_CHECK_MS ?? 60_000);
const resolver = systemResolver(Number(env.DNS_TIMEOUT_MS ?? 3000));

let stopping = false;
let lastSweep = 0;
let lastDomainCheck = 0;
async function loop() {
  while (!stopping) {
    try {
      await tick(pool, queues);
      if (Date.now() - lastSweep > 60_000) {
        lastSweep = Date.now();
        const lost = await sweepAbandoned(pool, abandonedAfter);
        if (lost > 0) console.warn(`${lost} message(s) left mid-send are now delivery_uncertain`);
      }
      if (Date.now() - lastDomainCheck > domainCheckMs) {
        lastDomainCheck = Date.now();
        await checkDueDomains(pool, resolver);
      }
    } catch (err) {
      console.error(`scheduler pass failed: ${(err as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
  await Promise.all([...queues.values()].map((q) => q.close()));
  await pool.end();
}
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => (stopping = true));
void loop();
