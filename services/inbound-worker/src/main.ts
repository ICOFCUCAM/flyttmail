import pg from 'pg';
import { feedbackServer } from './index.ts';
import { idHeaderNames, mailBrandFromEnv } from '@flyttmail/shared-security';

// Inbound worker process: the MTA feedback endpoint. Configuration from the environment; the database password and
// MTA_FEEDBACK_TOKEN come from the deployment's secret injection, never from the repository.
const env = process.env;
const required = (k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const role = env.DATABASE_ROLE;
if (role && !/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error('DATABASE_ROLE is not a plain role name');
const token = required('MTA_FEEDBACK_TOKEN');
const pool = new pg.Pool({ connectionString: required('DATABASE_URL'), max: Number(env.DATABASE_POOL ?? 5), options: ['-c search_path=flyttmail,pg_temp', ...(role ? [`-c role=${role}`] : [])].join(' ') });
pool.on('error', (err) => console.warn(`idle database connection lost: ${err.message}`));

const server = feedbackServer({ pool, token, idHeaders: idHeaderNames(mailBrandFromEnv(env)), maxBytes: env.MAX_MESSAGE_BYTES ? Number(env.MAX_MESSAGE_BYTES) : undefined });
const port = Number(env.PORT ?? 3002);
server.listen(port, env.HOST ?? '0.0.0.0', () => console.log(`inbound worker listening on ${port}`));
const stop = () => server.close(() => void pool.end());
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, stop);
